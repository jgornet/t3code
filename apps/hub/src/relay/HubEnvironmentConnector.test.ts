import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as CloudMintSigner from "t3code-relay/src/auth/CloudMintSigner.ts";
import * as RelayConfiguration from "t3code-relay/src/Config.ts";
import * as EnvironmentConnector from "t3code-relay/src/environments/EnvironmentConnector.ts";
import * as EnvironmentLinks from "t3code-relay/src/environments/EnvironmentLinks.ts";
import * as RelayRuntime from "t3code-relay/src/runtime.ts";
import { makeTestHost, type TestHostIdentity } from "t3code-relay/testkit/story/Crypto.ts";

import {
  answerConnectRequest,
  HUB_ORIGIN,
  hubConfig,
  relayConfiguration,
} from "../../testkit/HubTestServer.ts";
import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import * as HubConfig from "../HubConfig.ts";
import * as HubMachines from "../store/HubMachines.ts";
import { sha256Utf8 } from "../store/schema.ts";
import * as HubEnvironmentConnector from "./HubEnvironmentConnector.ts";
import { hubEndpointForSlug } from "./HubManagedEndpointProvider.ts";

const OWNER = "google-owner";
const text = new TextDecoder();

/** A machine behind `/m/<slug>` that signs its answers with `machine.signer`. */
const makeConnector = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
  const machine: { signer: TestHostIdentity | undefined; readonly urls: Array<string> } = {
    signer: undefined,
    urls: [],
  };
  const machineClient = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      machine.urls.push(url.href);
      const body = request.body._tag === "Uint8Array" ? text.decode(request.body.body) : "{}";
      const path = url.pathname.replace(/^\/m\/[^/]+/, "");
      const answer = machine.signer
        ? yield* answerConnectRequest(machine.signer, path, body)
        : { status: 503, body: { code: "machine_offline" } };
      return HttpClientResponse.fromWeb(
        request,
        Response.json(answer.body, { status: answer.status }),
      );
    }),
  );
  const services = yield* Effect.all({
    connector: EnvironmentConnector.EnvironmentConnector,
    links: EnvironmentLinks.EnvironmentLinks,
    machines: HubMachines.HubMachines,
  }).pipe(
    Effect.provide(
      HubEnvironmentConnector.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(EnvironmentLinks.layer, HubMachines.layer)),
        Layer.provideMerge(CloudMintSigner.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            hubDb.layer,
            RelayConfiguration.layer(relayConfiguration()),
            Layer.succeed(HubConfig.HubConfig, hubConfig("/unused")),
            Layer.succeed(HttpClient.HttpClient, machineClient),
            RelayRuntime.layerWebcrypto,
          ),
        ),
      ),
    ),
  );
  const link = (host: TestHostIdentity, userId: string, endpoint: RelayManagedEndpoint) =>
    services.links.upsert({
      userId,
      request: {
        proof: "unused",
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        managedTunnelsEnabled: true,
      },
      proof: {
        iss: `t3-env:${host.environmentId}`,
        sub: host.environmentId,
        aud: HUB_ORIGIN,
        jti: `jti-${host.environmentId}-${userId}`,
        iat: 0,
        exp: 300,
        challenge: "challenge",
        descriptor: {
          environmentId: host.environmentId,
          label: "Story Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-story",
          capabilities: { repositoryIdentity: true },
        },
        environmentId: host.environmentId,
        environmentPublicKey: host.publicKeyPem,
        endpoint,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        scopes: ["managed_tunnels"],
      },
      endpoint,
    });
  /** A `t3_relay` link at the `/m/<slug>/` of a new machine row of `machineUserId`. */
  const linkMachine = Effect.fn(function* (host: TestHostIdentity, machineUserId = OWNER) {
    const { machine: row } = yield* services.machines.assign({
      userId: machineUserId,
      environmentId: host.environmentId,
      connectorTokenSha256: sha256Utf8(`token-${host.environmentId}`),
    });
    const endpoint = hubEndpointForSlug(HUB_ORIGIN, row.slug);
    yield* link(host, OWNER, endpoint);
    return endpoint;
  });
  return { ...services, machine, link, linkMachine };
});

const refusal = (
  environmentId: string,
  reason: EnvironmentConnector.EnvironmentConnectNotAuthorized["reason"],
) =>
  new EnvironmentConnector.EnvironmentConnectNotAuthorized({
    environmentId,
    operation: "connect",
    reason,
  });

describe("HubEnvironmentConnector", () => {
  it.effect("connects and checks status through the /m/<slug>/ of the linked machine", () =>
    Effect.gen(function* () {
      const hub = yield* makeConnector;
      const host = makeTestHost(EnvironmentId.make("env-hal"));
      const endpoint = yield* hub.linkMachine(host);
      hub.machine.signer = host;

      const connected = yield* hub.connector.connect({
        userId: OWNER,
        environmentId: host.environmentId,
        clientProofKeyThumbprint: "client-thumbprint",
      });
      expect(connected).toMatchObject({ environmentId: host.environmentId, endpoint });
      expect(connected.credential).toMatch(/^boot-/);
      const status = yield* hub.connector.status({
        userId: OWNER,
        environmentId: host.environmentId,
      });
      expect(status).toMatchObject({ status: "online", endpoint });
      expect(hub.machine.urls).toEqual([
        `${endpoint.httpBaseUrl}api/t3-connect/mint-credential`,
        `${endpoint.httpBaseUrl}api/t3-connect/health`,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a link that is not t3_relay or that its hub machine does not serve", () =>
    Effect.gen(function* () {
      const hub = yield* makeConnector;
      const connect = (host: TestHostIdentity) =>
        hub.connector
          .connect({
            userId: OWNER,
            environmentId: host.environmentId,
            clientProofKeyThumbprint: "client-thumbprint",
          })
          .pipe(Effect.flip);

      const tunnel = makeTestHost(EnvironmentId.make("env-tunnel"));
      yield* hub.link(tunnel, OWNER, {
        httpBaseUrl: "https://env-tunnel.tunnels.example.test/",
        wsBaseUrl: "wss://env-tunnel.tunnels.example.test/ws",
        providerKind: "cloudflare_tunnel",
      });
      expect(yield* connect(tunnel)).toEqual(
        refusal(tunnel.environmentId, "endpoint_provider_not_managed"),
      );

      const unassigned = makeTestHost(EnvironmentId.make("env-unassigned"));
      yield* hub.link(unassigned, OWNER, hubEndpointForSlug(HUB_ORIGIN, "unassigned"));
      expect(yield* connect(unassigned)).toEqual(
        refusal(unassigned.environmentId, "managed_endpoint_allocation_not_found"),
      );

      // The machine row belongs to another account.
      const foreign = makeTestHost(EnvironmentId.make("env-foreign"));
      yield* hub.linkMachine(foreign, "google-other");
      expect(yield* connect(foreign)).toEqual(
        refusal(foreign.environmentId, "managed_endpoint_allocation_not_found"),
      );

      // The link points at another slug than the one its machine holds.
      const moved = makeTestHost(EnvironmentId.make("env-moved"));
      yield* hub.linkMachine(moved);
      yield* hub.link(moved, OWNER, hubEndpointForSlug(HUB_ORIGIN, "hal"));
      expect(yield* connect(moved)).toEqual(
        refusal(moved.environmentId, "managed_endpoint_mismatch"),
      );
      expect(hub.machine.urls).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a mint answer that the linked host key did not sign", () =>
    Effect.gen(function* () {
      const hub = yield* makeConnector;
      const host = makeTestHost(EnvironmentId.make("env-hal"));
      yield* hub.linkMachine(host);
      hub.machine.signer = makeTestHost(host.environmentId);
      const error = yield* hub.connector
        .connect({
          userId: OWNER,
          environmentId: host.environmentId,
          clientProofKeyThumbprint: "client-thumbprint",
        })
        .pipe(Effect.flip);
      expect(error).toEqual(
        new EnvironmentConnector.EnvironmentMintResponseInvalid({
          environmentId: host.environmentId,
          operation: "connect",
        }),
      );
    }).pipe(Effect.scoped),
  );
});
