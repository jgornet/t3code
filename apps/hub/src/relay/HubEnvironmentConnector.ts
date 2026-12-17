import { makeEnvironmentHttpApiClient } from "@t3tools/client-runtime/rpc";
import {
  type RelayCloudEnvironmentHealthProofPayload,
  type RelayCloudMintCredentialProofPayload,
  type RelayEnvironmentConnectNotAuthorizedReason,
  RelayEnvironmentHealthResponseProofPayload,
  RelayEnvironmentMintResponseProofPayload,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as CloudMintSigner from "t3code-relay/src/auth/CloudMintSigner.ts";
import * as RelayConfiguration from "t3code-relay/src/Config.ts";
import { diagnoseEndpointFailure } from "t3code-relay/src/environments/endpointFailure.ts";
import * as EnvironmentConnector from "t3code-relay/src/environments/EnvironmentConnector.ts";
import * as EnvironmentLinks from "t3code-relay/src/environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "t3code-relay/src/environments/ManagedEndpointAllocations.ts";

import * as HubConfig from "../HubConfig.ts";
import * as HubMachines from "../store/HubMachines.ts";
import { hubEndpointForSlug } from "./HubManagedEndpointProvider.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const HEALTH_CLOCK_SKEW_MS = 60_000;
type Link = EnvironmentLinks.RelayLinkedEnvironmentRecord;
type Operation = "connect" | "status";

// The relay connector accepts only `cloudflare_tunnel` links, so the hub keeps its checks and swaps the endpoint rule.
const make = Effect.gen(function* () {
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const machines = yield* HubMachines.HubMachines;
  const hub = yield* HubConfig.HubConfig;
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const signature = yield* Signature.Signature;
  const mint = yield* CloudMintSigner.CloudMintSigner;
  const relayIssuer = normalizeRelayIssuer(
    (yield* RelayConfiguration.RelayConfiguration).relayIssuer,
  );

  const resolveLink = Effect.fn("HubEnvironmentConnector.resolveLink")(function* (
    operation: Operation,
    input: { readonly userId: string; readonly environmentId: string },
  ) {
    const refuse = (reason: RelayEnvironmentConnectNotAuthorizedReason) =>
      new EnvironmentConnector.EnvironmentConnectNotAuthorized({
        environmentId: input.environmentId,
        operation,
        reason,
      });
    const link = yield* links.getForUser(input);
    if (link === null) return yield* refuse("environment_link_not_found");
    if (link.endpoint.providerKind !== "t3_relay") {
      return yield* refuse("endpoint_provider_not_managed");
    }
    const found = yield* machines.findByEnvironment(link.environmentId).pipe(
      Effect.mapError(
        (cause) =>
          new ManagedEndpointAllocations.ManagedEndpointAllocationPersistenceError({
            operation: "get",
            stage: "database-request",
            ...input,
            cause,
          }),
      ),
    );
    const machine = Option.filter(found, (row) => row.userId === input.userId);
    if (Option.isNone(machine)) return yield* refuse("managed_endpoint_allocation_not_found");
    if (
      hubEndpointForSlug(hub.publicOrigin, machine.value.slug).httpBaseUrl !==
      link.endpoint.httpBaseUrl
    ) {
      return yield* refuse("managed_endpoint_mismatch");
    }
    return link;
  });
  // Shares the span of the status or connect call that builds the request.
  const requestClaims = Effect.fnUntraced(function* (userId: string, link: Link) {
    const now = yield* DateTime.now;
    const iat = Math.floor(now.epochMilliseconds / 1_000);
    const claims = {
      iss: relayIssuer,
      aud: `t3-env:${link.environmentId}`,
      sub: userId,
      jti: yield* random.uuidV4(),
      iat,
      exp: iat + 120,
      environmentId: link.environmentId,
    };
    return { now, nonce: yield* random.uuidV4(), claims };
  });
  const signRequest = (
    operation: Operation,
    link: Link,
    typ: string,
    payload: Readonly<Record<string, unknown>>,
  ) =>
    mint.sign({ typ, payload }).pipe(
      Effect.mapError(
        (cause) =>
          new EnvironmentConnector.EnvironmentMintRequestFailed({
            environmentId: link.environmentId,
            operation,
            cause,
          }),
      ),
    );
  const verifyEnvironmentProof = <A>(
    schema: Schema.ConstraintDecoder<A>,
    link: Link,
    typ: string,
    token: string,
  ) =>
    verifyRelayJwt(schema, {
      publicKey: link.environmentPublicKey,
      token,
      typ,
      issuer: `t3-env:${link.environmentId}`,
      audience: relayIssuer,
    }).pipe(Effect.provideService(Signature.Signature, signature), Effect.option);
  const environmentClient = (link: Link) =>
    makeEnvironmentHttpApiClient(link.endpoint.httpBaseUrl).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const status = Effect.fn("HubEnvironmentConnector.status")(function* (input: {
    readonly userId: string;
    readonly environmentId: string;
  }) {
    const link = yield* resolveLink("status", input);
    const { now, nonce, claims } = yield* requestClaims(input.userId, link);
    const proof = yield* signRequest("status", link, RELAY_HEALTH_REQUEST_TYP, {
      ...claims,
      nonce,
      scope: ["environment:status"],
    } satisfies RelayCloudEnvironmentHealthProofPayload);
    const answer = yield* (yield* environmentClient(link)).connect
      .health({ payload: { proof } })
      .pipe(
        EnvironmentConnector.withoutRedirects,
        Effect.result,
        Effect.timeoutOption(REQUEST_TIMEOUT_MS),
      );
    const offline = {
      environmentId: link.environmentId,
      endpoint: link.endpoint,
      status: "offline" as const,
      checkedAt: DateTime.formatIso(now),
    };
    if (Option.isNone(answer)) {
      return {
        ...offline,
        error: "Managed endpoint health request timed out.",
        endpointFailure: "timeout" as const,
      };
    }
    if (Result.isFailure(answer.value)) {
      return {
        ...offline,
        error: "Managed endpoint health request failed.",
        ...(yield* diagnoseEndpointFailure(answer.value.failure)),
      };
    }
    const response = answer.value.success;
    const proofClaims = yield* verifyEnvironmentProof(
      RelayEnvironmentHealthResponseProofPayload,
      link,
      RELAY_HEALTH_RESPONSE_TYP,
      response.proof,
    );
    const checkedAtMs = Option.map(DateTime.make(response.checkedAt), (at) => at.epochMilliseconds);
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const valid =
      Option.isSome(proofClaims) &&
      Option.isSome(checkedAtMs) &&
      response.environmentId === link.environmentId &&
      proofClaims.value.environmentId === link.environmentId &&
      proofClaims.value.requestNonce === nonce &&
      proofClaims.value.status === response.status &&
      proofClaims.value.checkedAt === response.checkedAt &&
      stableStringify(proofClaims.value.descriptor) === stableStringify(response.descriptor) &&
      checkedAtMs.value >= now.epochMilliseconds - HEALTH_CLOCK_SKEW_MS &&
      checkedAtMs.value <= nowMs + HEALTH_CLOCK_SKEW_MS;
    if (!valid) {
      return yield* new EnvironmentConnector.EnvironmentMintResponseInvalid({
        environmentId: input.environmentId,
        operation: "status",
      });
    }
    return {
      environmentId: link.environmentId,
      endpoint: link.endpoint,
      status: "online" as const,
      checkedAt: response.checkedAt,
      descriptor: response.descriptor,
    };
  });

  const connect = Effect.fn("HubEnvironmentConnector.connect")(function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly clientProofKeyThumbprint: string;
    readonly deviceId?: string;
  }) {
    if (input.clientProofKeyThumbprint.trim().length === 0) {
      return yield* new EnvironmentConnector.EnvironmentConnectNotAuthorized({
        environmentId: input.environmentId,
        operation: "connect",
        reason: "client_proof_key_thumbprint_missing",
      });
    }
    const link = yield* resolveLink("connect", input);
    const { nonce, claims } = yield* requestClaims(input.userId, link);
    const thumbprint = input.clientProofKeyThumbprint;
    const proof = yield* signRequest("connect", link, RELAY_MINT_REQUEST_TYP, {
      ...claims,
      nonce,
      clientProofKeyThumbprint: thumbprint,
      cnf: { jkt: thumbprint },
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      scope: ["environment:connect"],
    } satisfies RelayCloudMintCredentialProofPayload);
    const response = yield* (yield* environmentClient(link)).connect
      .t3MintCredential({ payload: { proof } })
      .pipe(
        EnvironmentConnector.withoutRedirects,
        Effect.catch((cause) =>
          Effect.flatMap(diagnoseEndpointFailure(cause), (diagnosis) =>
            Effect.fail(
              new EnvironmentConnector.EnvironmentMintRequestFailed({
                environmentId: input.environmentId,
                operation: "connect",
                cause,
                ...diagnosis,
              }),
            ),
          ),
        ),
        Effect.timeoutOption(REQUEST_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new EnvironmentConnector.EnvironmentMintRequestTimedOut({
                  environmentId: input.environmentId,
                  timeoutMs: REQUEST_TIMEOUT_MS,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
    const proofClaims = yield* verifyEnvironmentProof(
      RelayEnvironmentMintResponseProofPayload,
      link,
      RELAY_MINT_RESPONSE_TYP,
      response.proof,
    );
    const expiresAt = Option.map(DateTime.make(response.expiresAt), (at) =>
      Math.floor(at.epochMilliseconds / 1_000),
    );
    if (
      Option.isNone(proofClaims) ||
      proofClaims.value.environmentId !== link.environmentId ||
      proofClaims.value.requestNonce !== nonce ||
      proofClaims.value.clientProofKeyThumbprint !== thumbprint ||
      proofClaims.value.credential !== response.credential ||
      Option.getOrUndefined(expiresAt) !== proofClaims.value.exp
    ) {
      return yield* new EnvironmentConnector.EnvironmentMintResponseInvalid({
        environmentId: input.environmentId,
        operation: "connect",
      });
    }
    return {
      environmentId: link.environmentId,
      endpoint: link.endpoint,
      credential: response.credential,
      expiresAt: response.expiresAt,
    };
  });

  return EnvironmentConnector.EnvironmentConnector.of({ status, connect });
});

export const layer = Layer.effect(EnvironmentConnector.EnvironmentConnector, make);
