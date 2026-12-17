import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  decodeHubTunnelBinary,
  encodeHubTunnelBinary,
  HUB_TUNNEL_AGENT_PATH,
  HUB_TUNNEL_PROTOCOL,
  HubTunnelBinaryKind,
  type HubTunnelFrame,
  HubTunnelFrameJson,
} from "@t3tools/contracts/hubTunnel";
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
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import {
  makeTestDpopKey,
  makeTestHost,
  signHostActionProof,
  signHostCreateProof,
  signLinkProof,
  type TestHostIdentity,
} from "t3code-relay/testkit/story/Crypto.ts";

import {
  answerConnectRequest,
  HUB_ORIGIN,
  makeHubServer,
  OWNER_EMAIL,
} from "../../testkit/HubTestServer.ts";
import * as HubAuth from "../auth/HubAuth.ts";
import * as HubSessions from "../store/HubSessions.ts";

const encodeFrame = Schema.encodeSync(HubTunnelFrameJson);
const decodeFrame = Schema.decodeUnknownSync(HubTunnelFrameJson);
const text = new TextDecoder();
const bytes = new TextEncoder();
const jsonBody = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.orDie(response.json) as Effect.Effect<Record<string, unknown>>;

/** The agent side of `t3 connect`: one hub socket that answers each request as `apps/server`. */
const connectMachine = Effect.fn(function* (origin: string, token: string, host: TestHostIdentity) {
  const events = yield* Queue.unbounded<string | Uint8Array>();
  const opened = yield* Deferred.make<void>();
  const socket = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new WebSocket(`${origin.replace(/^http/, "ws")}${HUB_TUNNEL_AGENT_PATH}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
    ),
    (socket) => Effect.sync(() => socket.close()),
  );
  socket.binaryType = "arraybuffer";
  socket.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.void));
  socket.addEventListener("message", (event) => {
    const data = event.data as string | ArrayBuffer;
    Queue.offerUnsafe(events, typeof data === "string" ? data : new Uint8Array(data));
  });
  yield* Deferred.await(opened);
  const send = (frame: HubTunnelFrame) => Effect.sync(() => socket.send(encodeFrame(frame)));
  yield* send({ type: "hello", protocol: HUB_TUNNEL_PROTOCOL, environmentId: host.environmentId });
  yield* send({ type: "ping", t: 1 });
  expect(decodeFrame(yield* Queue.take(events))).toEqual({ type: "pong", t: 1 });

  const paths: Array<string> = [];
  const readBody = (streamId: number, chunks: string): Effect.Effect<string> =>
    Effect.flatMap(Queue.take(events), (event) => {
      if (typeof event !== "string") {
        const chunk = decodeHubTunnelBinary(event);
        return readBody(streamId, chunks + text.decode(chunk?.payload));
      }
      const frame = decodeFrame(event);
      return frame.type === "body_end" && frame.streamId === streamId
        ? Effect.succeed(chunks)
        : readBody(streamId, chunks);
    });
  const serveOne = Effect.gen(function* () {
    const event = yield* Queue.take(events);
    const frame = typeof event === "string" ? decodeFrame(event) : undefined;
    if (frame?.type !== "http_req_start") return;
    paths.push(frame.path);
    const body = frame.hasBody ? yield* readBody(frame.streamId, "") : "{}";
    const answer = yield* answerConnectRequest(host, frame.path, body);
    const payload = bytes.encode(JSON.stringify(answer.body));
    yield* send({
      type: "http_res_start",
      streamId: frame.streamId,
      status: answer.status,
      headers: [
        ["content-type", "application/json"],
        ["content-length", String(payload.byteLength)],
      ],
      hasBody: true,
    });
    socket.send(encodeHubTunnelBinary(frame.streamId, HubTunnelBinaryKind.httpBody, payload));
    yield* send({ type: "body_end", streamId: frame.streamId });
  });
  yield* Effect.forkScoped(Effect.forever(serveOne));
  return { paths };
});

describe("relay link through t3-hub", () => {
  it.live("approves a host request, links it at /m/<slug>/ and connects through the machine", () =>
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

      const created = yield* postJson("/v1/host-requests", {
        proof: yield* signHostCreateProof({ host, nowSeconds, address: OWNER_EMAIL }),
      });
      expect(created.status).toBe(200);
      const requestId = String((yield* jsonBody(created)).requestId);

      const approved = yield* postJson(
        `/v1/client/host-requests/${requestId}/approve`,
        { hostKeyThumbprint: hostKeyThumbprint(host.publicKeyPem) },
        { authorization: `Bearer ${hubToken}` },
      );
      expect(approved.status).toBe(200);

      const polled = yield* postJson(`/v1/host-requests/${requestId}/poll`, {
        proof: yield* signHostActionProof({ host, requestId, action: "poll", nowSeconds }),
      });
      const challenge = String((yield* jsonBody(polled)).challenge);

      const linked = yield* postJson(`/v1/host-requests/${requestId}/link`, {
        proof: yield* signLinkProof({ host, challenge, nowSeconds }),
      });
      expect(linked.status).toBe(200);
      const link = (yield* jsonBody(linked)) as {
        readonly endpoint: Record<string, string>;
        readonly endpointRuntime: {
          readonly providerKind: string;
          readonly connectorToken: string;
        };
      };
      // The host request reported the host name `build-box`.
      expect(link.endpoint).toEqual({
        httpBaseUrl: `${HUB_ORIGIN}/m/build-box/`,
        wsBaseUrl: `${HUB_ORIGIN.replace(/^https:/, "wss:")}/m/build-box/ws`,
        providerKind: "t3_relay",
      });
      expect(link.endpointRuntime.providerKind).toBe("t3_relay");

      const machine = yield* connectMachine(hub.origin, link.endpointRuntime.connectorToken, host);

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
      expect(exchanged.status).toBe(200);
      const accessToken = String((yield* jsonBody(exchanged)).access_token);
      const dpopPost = (path: string, body?: unknown) =>
        Effect.flatMap(dpopProof(path, accessToken), (proof) =>
          postJson(path, body ?? {}, { authorization: `DPoP ${accessToken}`, dpop: proof }),
        );

      const connected = yield* dpopPost(`/v1/environments/${host.environmentId}/connect`, {
        clientProofKeyThumbprint: dpop.thumbprint,
      });
      expect(connected.status).toBe(200);
      expect(yield* jsonBody(connected)).toMatchObject({
        environmentId: host.environmentId,
        endpoint: link.endpoint,
        credential: expect.stringMatching(/^boot-/),
      });

      const status = yield* dpopPost(`/v1/environments/${host.environmentId}/status`);
      expect(yield* jsonBody(status)).toMatchObject({ status: "online" });
      expect(machine.paths).toEqual(["/api/t3-connect/mint-credential", "/api/t3-connect/health"]);
    }).pipe(Effect.scoped),
  );
});
