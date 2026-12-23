import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { type HubTunnelFrame, HubTunnelFrameJson } from "@t3tools/contracts/hubTunnel";
import {
  RelayAccessTokenType,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  RelayMobileClientId,
} from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import {
  makeTestDpopKey,
  makeTestHost,
  signHostActionProof,
  signHostCreateProof,
  signLinkProof,
  type TestHostIdentity,
} from "t3code-relay/testkit/story/Crypto.ts";

import * as ServerEnvironment from "../../../server/src/environment/ServerEnvironment.ts";
import * as HubAgentConnector from "../../../server/src/hub/HubAgentConnector.ts";
import { hasHubTunnelMarker } from "../../../server/src/hub/HubTunnelMarker.ts";
import { publicRequestUrl } from "../../../server/src/requestUrl.ts";
import {
  answerConnectRequest,
  HUB_ORIGIN,
  makeHubServer,
  OWNER_EMAIL,
} from "../../testkit/HubTestServer.ts";
import * as HubAuth from "../auth/HubAuth.ts";
import { makeNodeServer } from "../server.ts";
import * as HubSessions from "../store/HubSessions.ts";

const encodeFrame = Schema.encodeSync(HubTunnelFrameJson);
const UPLOAD_BYTES = 25 * 1024 * 1024;
const TURN_DELTAS = 200;
const jsonBody = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.orDie(response.json) as Effect.Effect<Record<string, unknown>>;

interface SeenRequest {
  readonly path: string;
  readonly marked: boolean;
  readonly publicUrl: string;
}

/**
 * A loopback stand-in for `apps/server`: the two relay routes, an upload route and a `/ws` that
 * streams a turn. Each route records whether the request had the connector's marker and the
 * public URL that the server signs DPoP and OAuth URLs with.
 */
const machineRoutes = (host: TestHostIdentity, seen: Array<SeenRequest>) => {
  const record = Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
    const url = Option.getOrThrow(publicRequestUrl(request));
    seen.push({
      path: url.pathname,
      marked: hasHubTunnelMarker(request.headers),
      publicUrl: url.href,
    });
    return request;
  });
  const relayRoute = (path: `/${string}`) =>
    HttpRouter.add(
      "POST",
      path,
      Effect.gen(function* () {
        const request = yield* record;
        const body = yield* Effect.orDie(request.text);
        const answer = yield* answerConnectRequest(host, path, body);
        return HttpServerResponse.jsonUnsafe(answer.body, { status: answer.status });
      }),
    );
  return Layer.mergeAll(
    relayRoute("/api/t3-connect/mint-credential"),
    relayRoute("/api/t3-connect/health"),
    HttpRouter.add(
      "POST",
      "/api/upload",
      Effect.gen(function* () {
        const request = yield* record;
        const bytes = yield* Stream.runFold(
          request.stream,
          () => 0,
          (total, chunk) => total + chunk.byteLength,
        ).pipe(Effect.orDie);
        return HttpServerResponse.jsonUnsafe({ bytes });
      }),
    ),
    HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* record;
        const socket = yield* Effect.orDie(request.upgrade);
        const reader = yield* Effect.orDie(socket.reader);
        const writer = yield* socket.writer;
        // One message starts a turn of many deltas, as a provider stream does.
        yield* Effect.orDie(reader.pull);
        for (let delta = 0; delta < TURN_DELTAS; delta++) {
          yield* Effect.orDie(writer.write(`delta-${delta}`));
        }
        yield* Effect.orDie(writer.write("turn-done"));
        yield* Effect.ignore(reader.pull);
        return HttpServerResponse.empty();
      }).pipe(Effect.scoped),
    ),
  );
};

/**
 * Dials the test hub for the hub URL of the link, and tells the test when the hub has the
 * connector: a ping sent after `hello` gets its pong only after the hub reads `hello`.
 */
const hubSocketConstructor = (hubWsOrigin: string, registered: Deferred.Deferred<void>) =>
  Layer.effect(
    Socket.WebSocketConstructor,
    Effect.map(Socket.WebSocketConstructor, (make) => (url, options) => {
      const publicWs = `wss://${new URL(HUB_ORIGIN).host}`;
      if (!url.startsWith(publicWs)) return make(url, options);
      const socket = make(url.replace(publicWs, hubWsOrigin), options);
      const send = socket.send.bind(socket);
      let sentHello = false;
      socket.send = (data) => {
        send(data);
        if (sentHello) return;
        sentHello = true;
        send(encodeFrame({ type: "ping", t: 1 } satisfies HubTunnelFrame));
      };
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string" && event.data.includes('"type":"pong"')) {
          Deferred.doneUnsafe(registered, Effect.void);
        }
      });
      return socket;
    }),
  ).pipe(Layer.provide(HubAgentConnector.layerWebSocketConstructor));

describe("apps/server hub connector through t3-hub", () => {
  it.live(
    "links with t3_relay, mints through the connector, and streams a turn beside a 25 MiB upload",
    () =>
      Effect.gen(function* () {
        const hub = yield* makeHubServer;
        const refreshToken = yield* Context.get(hub.context, HubSessions.HubSessions).create({
          googleSub: "google-owner",
          email: OWNER_EMAIL,
        });
        const { accessToken: hubToken } = yield* Context.get(hub.context, HubAuth.HubAuth).refresh(
          refreshToken,
        );
        const host = makeTestHost(EnvironmentId.make("env-hal"));
        const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
        const postJson = (path: string, body: unknown, headers: Record<string, string> = {}) =>
          hub.call(
            HttpClientRequest.post(path).pipe(
              HttpClientRequest.setHeaders(headers),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          );

        // The host request, its approval and the link, as `t3 connect --hub` and the hub app do.
        const created = yield* postJson("/v1/host-requests", {
          proof: yield* signHostCreateProof({ host, nowSeconds, address: OWNER_EMAIL }),
        });
        const requestId = String((yield* jsonBody(created)).requestId);
        yield* postJson(
          `/v1/client/host-requests/${requestId}/approve`,
          { hostKeyThumbprint: hostKeyThumbprint(host.publicKeyPem) },
          { authorization: `Bearer ${hubToken}` },
        );
        const polled = yield* postJson(`/v1/host-requests/${requestId}/poll`, {
          proof: yield* signHostActionProof({ host, requestId, action: "poll", nowSeconds }),
        });
        const challenge = String((yield* jsonBody(polled)).challenge);
        const linked = yield* postJson(`/v1/host-requests/${requestId}/link`, {
          proof: yield* signLinkProof({ host, challenge, nowSeconds }),
        });
        const link = (yield* jsonBody(linked)) as {
          readonly endpoint: { readonly httpBaseUrl: string };
          readonly endpointRuntime: { readonly connectorToken: string };
        };
        const prefix = new URL(link.endpoint.httpBaseUrl).pathname.replace(/\/$/, "");

        // The machine: a loopback server, and the real connector on its port.
        const seen: Array<SeenRequest> = [];
        const machine = yield* Layer.build(
          HttpRouter.serve(machineRoutes(host, seen), { disableListenLog: true }).pipe(
            Layer.provideMerge(
              NodeHttpServer.layer(makeNodeServer, { port: 0, host: "127.0.0.1" }),
            ),
          ),
        );
        const registered = yield* Deferred.make<void>();
        const connector = yield* HubAgentConnector.make.pipe(
          Effect.provideService(HttpServer.HttpServer, Context.get(machine, HttpServer.HttpServer)),
          Effect.provideService(
            ServerEnvironment.ServerEnvironmentIdentity,
            ServerEnvironment.ServerEnvironmentIdentity.of({
              getEnvironmentId: Effect.succeed(host.environmentId),
            }),
          ),
          Effect.provide(
            Layer.mergeAll(
              NodeHttpClient.layerNodeHttp,
              hubSocketConstructor(hub.origin.replace(/^http/, "ws"), registered),
            ),
          ),
        );
        yield* connector.start({
          hubUrl: HUB_ORIGIN,
          connectorToken: link.endpointRuntime.connectorToken,
        });
        yield* Deferred.await(registered);
        expect(yield* connector.status).toBe("online");

        // A relay mint reaches the machine through the connector, marked and with the prefix.
        const dpop = makeTestDpopKey();
        const dpopProof = (path: string, accessToken?: string) =>
          Effect.map(Clock.currentTimeMillis, (ms) =>
            dpop.signProof({
              method: "POST",
              url: `${HUB_ORIGIN}${path}`,
              iat: Math.floor(ms / 1_000),
              ...(accessToken === undefined ? {} : { accessToken }),
            }),
          );
        const exchanged = yield* hub.call(
          HttpClientRequest.post("/v1/client/dpop-token").pipe(
            HttpClientRequest.setHeader("dpop", yield* dpopProof("/v1/client/dpop-token")),
            HttpClientRequest.bodyUrlParams({
              grant_type: RelayDpopTokenExchangeGrantType,
              subject_token: hubToken,
              subject_token_type: RelayJwtSubjectTokenType,
              requested_token_type: RelayAccessTokenType,
              resource: HUB_ORIGIN,
              scope: `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope}`,
              client_id: RelayMobileClientId,
            }),
          ),
        );
        const accessToken = String((yield* jsonBody(exchanged)).access_token);
        const connectPath = `/v1/environments/${host.environmentId}/connect`;
        const connected = yield* postJson(
          connectPath,
          { clientProofKeyThumbprint: dpop.thumbprint },
          {
            authorization: `DPoP ${accessToken}`,
            dpop: yield* dpopProof(connectPath, accessToken),
          },
        );
        expect(connected.status).toBe(200);
        expect(yield* jsonBody(connected)).toMatchObject({
          credential: expect.stringMatching(/^boot-/),
        });
        expect(seen).toEqual([
          {
            path: `${prefix}/api/t3-connect/mint-credential`,
            marked: true,
            publicUrl: `${HUB_ORIGIN}${prefix}/api/t3-connect/mint-credential`,
          },
        ]);

        // A turn streams on /ws while a 25 MiB upload goes through the same connector.
        const deltas = yield* Queue.unbounded<string>();
        const opened = yield* Deferred.make<void>();
        const client = yield* Effect.acquireRelease(
          Effect.sync(() => new WebSocket(`${hub.origin.replace(/^http/, "ws")}${prefix}/ws`)),
          (socket) => Effect.sync(() => socket.close()),
        );
        client.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.void));
        client.addEventListener("message", (event) =>
          Queue.offerUnsafe(deltas, String(event.data)),
        );
        yield* Deferred.await(opened);
        client.send("start turn");
        const upload = yield* hub
          .call(
            HttpClientRequest.post(`${prefix}/api/upload`).pipe(
              // The hub drops a client marker, so only the connector's reaches the machine.
              HttpClientRequest.setHeader("x-t3-hub-marker", "forged"),
              HttpClientRequest.bodyUint8Array(new Uint8Array(UPLOAD_BYTES)),
            ),
          )
          .pipe(Effect.flatMap(jsonBody), Effect.forkScoped);
        const streamed = yield* Stream.fromQueue(deltas).pipe(
          Stream.takeUntil((delta) => delta === "turn-done"),
          Stream.runCollect,
        );
        expect(streamed).toHaveLength(TURN_DELTAS + 1);
        expect(yield* Fiber.join(upload)).toEqual({ bytes: UPLOAD_BYTES });
        // The machine checks each DPoP proof against this URL, for the socket as for HTTP.
        expect(seen.slice(1)).toEqual(
          expect.arrayContaining(
            [`${prefix}/ws`, `${prefix}/api/upload`].map((path) => ({
              path,
              marked: true,
              publicUrl: `${HUB_ORIGIN}${path}`,
            })),
          ),
        );

        yield* connector.stop;
        expect(yield* connector.status).toBe("stopped");
      }).pipe(Effect.scoped),
  );
});
