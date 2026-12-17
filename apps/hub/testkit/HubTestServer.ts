import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  RelayCloudEnvironmentHealthProofPayload,
  RelayCloudMintCredentialProofPayload,
} from "@t3tools/contracts/relay";
import {
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as RelayConfiguration from "t3code-relay/src/Config.ts";
import * as RelayRuntime from "t3code-relay/src/runtime.ts";
import {
  getTestKeys,
  TEST_RELAY_ISSUER,
  type TestHostIdentity,
} from "t3code-relay/testkit/story/Crypto.ts";

import { HUB_ACCESS_TOKEN_AUDIENCE } from "../src/auth/HubIdentityProvider.ts";
import * as HubConfig from "../src/HubConfig.ts";
import * as HubRuntime from "../src/runtime.ts";
import * as HubServer from "../src/server.ts";
import { makePgliteHubDb } from "./PGliteHubDb.ts";

/** The relay story signers put this issuer in every host proof, so the test hub serves it. */
export const HUB_ORIGIN = TEST_RELAY_ISSUER;
export const OWNER_EMAIL = "owner@example.test";

export const hubConfig = (webRoot: string) =>
  HubConfig.HubConfig.of({
    publicOrigin: HUB_ORIGIN,
    port: 0,
    allowedEmails: [OWNER_EMAIL],
    googleClientId: "google-client-id",
    googleClientSecret: Redacted.make("google-client-secret"),
    webRoot,
  });

export const relayConfiguration = () => {
  const keys = getTestKeys();
  return RelayConfiguration.RelayConfiguration.of({
    relayIssuer: HUB_ORIGIN,
    apns: null,
    clerkSecretKey: Redacted.make("unused"),
    clerkPublishableKey: "unused",
    clerkJwtAudience: HUB_ACCESS_TOKEN_AUDIENCE,
    apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-job-signing-secret"),
    cloudMintPrivateKey: Redacted.make(keys.cloudMintPrivateKey),
    cloudMintPublicKey: keys.cloudMintPublicKey,
    managedEndpointBaseDomain: undefined,
    managedEndpointNamespace: undefined,
  });
};

const DESCRIPTOR = {
  label: "Story Host",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-story",
  capabilities: { repositoryIdentity: true },
} as const;

const decodeProofBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ proof: Schema.String })),
);

/**
 * What `apps/server` answers on `/api/t3-connect/health` and `/api/t3-connect/mint-credential`:
 * it checks the relay request proof and signs its answer with the host key.
 */
export const answerConnectRequest = Effect.fn("HubTestServer.answerConnectRequest")(function* (
  host: TestHostIdentity,
  path: string,
  body: string,
) {
  const proof = Option.match(decodeProofBody(body), {
    onNone: () => "",
    onSome: (request) => request.proof,
  });
  const verify = { token: proof, publicKey: getTestKeys().cloudMintPublicKey, issuer: HUB_ORIGIN };
  const audience = `t3-env:${host.environmentId}`;
  const now = yield* DateTime.now;
  const iat = Math.floor(now.epochMilliseconds / 1_000);
  const registered = {
    iss: audience,
    sub: host.environmentId,
    aud: HUB_ORIGIN,
    jti: yield* Effect.orDie((yield* SecureRandom.SecureRandom).uuidV4()),
  };
  if (path === "/api/t3-connect/health") {
    const request = yield* verifyRelayJwt(RelayCloudEnvironmentHealthProofPayload, {
      ...verify,
      typ: RELAY_HEALTH_REQUEST_TYP,
      audience,
    }).pipe(Effect.provide(RelayRuntime.layerWebcrypto), Effect.result);
    if (Result.isFailure(request)) return { status: 401, body: { error: "invalid_relay_jwt" } };
    const checkedAt = DateTime.formatIso(now);
    const descriptor = { environmentId: host.environmentId, ...DESCRIPTOR };
    const signed = yield* host.signJwt(
      {
        ...registered,
        iat,
        exp: iat + 60,
        environmentId: host.environmentId,
        requestNonce: request.success.nonce,
        status: "online",
        descriptor,
        checkedAt,
      },
      { typ: RELAY_HEALTH_RESPONSE_TYP },
    );
    return {
      status: 200,
      body: {
        environmentId: host.environmentId,
        status: "online",
        descriptor,
        checkedAt,
        proof: signed,
      },
    };
  }
  if (path === "/api/t3-connect/mint-credential") {
    const request = yield* verifyRelayJwt(RelayCloudMintCredentialProofPayload, {
      ...verify,
      typ: RELAY_MINT_REQUEST_TYP,
      audience,
    }).pipe(Effect.provide(RelayRuntime.layerWebcrypto), Effect.result);
    if (Result.isFailure(request)) return { status: 401, body: { error: "invalid_relay_jwt" } };
    const credential = `boot-${request.success.nonce}`;
    const exp = iat + 300;
    const signed = yield* host.signJwt(
      {
        ...registered,
        iat,
        exp,
        environmentId: host.environmentId,
        clientProofKeyThumbprint: request.success.clientProofKeyThumbprint,
        requestNonce: request.success.nonce,
        credential,
      },
      { typ: RELAY_MINT_RESPONSE_TYP },
    );
    return {
      status: 200,
      body: {
        credential,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(exp * 1_000)),
        proof: signed,
      },
    };
  }
  return { status: 404, body: { error: "not_found" } };
}, Effect.provide(RelayRuntime.layerWebcrypto));

/**
 * `server.ts` with every hub service on PGlite, the test settings and a web bundle of one
 * `index.html`, on an ephemeral port behind the Node server that sets `X-Robots-Tag`.
 */
export const makeHubServer = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
  const webRoot = yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(dir, "index.html"), "<!doctype html><title>t3</title>");
    return dir;
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
  const context = yield* Layer.build(
    HubServer.layerHttp.pipe(
      Layer.provideMerge(HubRuntime.layerServices),
      Layer.provideMerge(
        Layer.mergeAll(
          hubDb.layer,
          Layer.succeed(HubConfig.HubConfig, hubConfig(webRoot)),
          RelayConfiguration.layer(relayConfiguration()),
        ),
      ),
      Layer.provideMerge(
        NodeHttpServer.layer(HubServer.makeNodeServer, { port: 0, host: "127.0.0.1" }),
      ),
    ),
  );
  const origin = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address);
  const client = yield* HttpClient.HttpClient.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { keepalive: false, redirect: "manual" }),
  );
  return {
    origin,
    context,
    call: (request: HttpClientRequest.HttpClientRequest) =>
      client.execute(HttpClientRequest.prependUrl(request, origin)).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          keepalive: false,
          redirect: "manual",
        }),
        Effect.orDie,
      ),
  };
});
