import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  decodeHubTunnelBinary,
  encodeHubTunnelBinary,
  HUB_TUNNEL_AGENT_PATH,
  HUB_TUNNEL_PROTOCOL,
  HubTunnelBinaryKind,
  HubTunnelCloseCode,
  type HubTunnelFrame,
  HubTunnelFrameJson,
} from "@t3tools/contracts/hubTunnel";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import * as AgentBroker from "../broker/AgentBroker.ts";
import * as HubMachines from "../store/HubMachines.ts";
import { sha256Utf8 } from "../store/schema.ts";
import * as PathPrefixMachineProxy from "./PathPrefixMachineProxy.ts";

const PUBLIC_HOST = "t3.example.test";
const TOKEN = "connector-token-0123456789";
const env = EnvironmentId.make("env-hal");
const encodeFrame = Schema.encodeSync(HubTunnelFrameJson);
const decodeFrame = Schema.decodeUnknownSync(HubTunnelFrameJson);

const makeHub = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
  const services = yield* Layer.build(
    HttpRouter.serve(Layer.mergeAll(AgentBroker.routeLayer, PathPrefixMachineProxy.routeLayer), {
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(PathPrefixMachineProxy.layer({ publicHost: PUBLIC_HOST })),
      Layer.provideMerge(AgentBroker.layer),
      Layer.provideMerge(HubMachines.layer.pipe(Layer.provide(hubDb.layer))),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const client = Context.get(services, HttpClient.HttpClient);
  const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
  const { machine } = yield* Context.get(services, HubMachines.HubMachines).assign({
    userId: "user-1",
    environmentId: env,
    connectorTokenSha256: sha256Utf8(TOKEN),
  });
  return {
    origin,
    slug: machine.slug,
    broker: Context.get(services, AgentBroker.AgentBroker),
    call: (request: HttpClientRequest.HttpClientRequest) =>
      client.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          keepalive: false,
          redirect: "manual",
        }),
        Effect.orDie,
      ),
  };
});

type SocketEvent = string | Uint8Array | { readonly code: number; readonly reason: string };

/** A real WebSocket client whose messages and close land in one queue. */
const openSocket = (url: string, init?: { readonly headers: Record<string, string> }) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<SocketEvent>();
    const opened = yield* Deferred.make<void>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(url, init)),
      (socket) => Effect.sync(() => socket.close()),
    );
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.void));
    socket.addEventListener("message", (event) => {
      const data = event.data as string | ArrayBuffer;
      Queue.offerUnsafe(events, typeof data === "string" ? data : new Uint8Array(data));
    });
    socket.addEventListener("close", (event) => {
      Queue.offerUnsafe(events, { code: event.code, reason: event.reason });
    });
    return { socket, opened: Deferred.await(opened), next: Queue.take(events) };
  });

const connectAgent = Effect.fn(function* (origin: string) {
  const agent = yield* openSocket(`${origin.replace(/^http/, "ws")}${HUB_TUNNEL_AGENT_PATH}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  yield* agent.opened;
  const send = (frame: HubTunnelFrame) => Effect.sync(() => agent.socket.send(encodeFrame(frame)));
  const nextFrame = Effect.map(agent.next, (event) => decodeFrame(event));
  yield* send({ type: "hello", protocol: HUB_TUNNEL_PROTOCOL, environmentId: env });
  // The pong proves that the broker took the hello.
  yield* send({ type: "ping", t: 1 });
  expect(yield* nextFrame).toEqual({ type: "pong", t: 1 });
  return {
    send,
    sendBinary: (message: Uint8Array) => Effect.sync(() => agent.socket.send(message)),
    next: agent.next,
    nextFrame,
  };
});

const headerOf = (frame: HubTunnelFrame, name: string) =>
  "headers" in frame ? frame.headers.filter(([key]) => key === name).map(([, v]) => v) : [];

describe("PathPrefixMachineProxy", () => {
  it.effect("closes an agent socket with a bad connector token with 4401", () =>
    Effect.gen(function* () {
      const hub = yield* makeHub;
      const agent = yield* openSocket(
        `${hub.origin.replace(/^http/, "ws")}${HUB_TUNNEL_AGENT_PATH}`,
        { headers: { authorization: "Bearer wrong-connector-token" } },
      );
      expect(yield* agent.next).toEqual({
        code: HubTunnelCloseCode.badToken,
        reason: "bad connector token",
      });
      expect(yield* hub.broker.isOnline(env)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("forwards /m/<slug> to the agent with the hub host and prefix, and sandboxes it", () =>
    Effect.gen(function* () {
      const hub = yield* makeHub;
      const agent = yield* connectAgent(hub.origin);
      const fiber = yield* hub
        .call(
          HttpClientRequest.post(`/m/${hub.slug}/api/things?x=1`).pipe(
            HttpClientRequest.setHeaders({
              cookie: "t3_hub_refresh=secret",
              "x-forwarded-for": "198.51.100.1, 203.0.113.9",
              "x-t3-hub-marker": "forged",
            }),
            HttpClientRequest.bodyText("hello"),
          ),
        )
        .pipe(Effect.forkChild);

      const start = yield* agent.nextFrame;
      expect(start).toMatchObject({
        type: "http_req_start",
        method: "POST",
        path: "/api/things?x=1",
        hasBody: true,
      });
      expect(headerOf(start, "host")).toEqual([PUBLIC_HOST]);
      expect(headerOf(start, "x-forwarded-host")).toEqual([PUBLIC_HOST]);
      expect(headerOf(start, "x-forwarded-proto")).toEqual(["https"]);
      expect(headerOf(start, "x-forwarded-prefix")).toEqual([`/m/${hub.slug}`]);
      expect(headerOf(start, "x-forwarded-for")).toEqual(["203.0.113.9"]);
      expect(headerOf(start, "cookie")).toEqual([]);
      expect(headerOf(start, "x-t3-hub-marker")).toEqual([]);
      const streamId = start.type === "http_req_start" ? start.streamId : 0;
      const chunk = decodeHubTunnelBinary((yield* agent.next) as Uint8Array);
      expect(Buffer.from(chunk!.payload).toString()).toBe("hello");
      expect(yield* agent.nextFrame).toEqual({ type: "body_end", streamId });

      yield* agent.send({
        type: "http_res_start",
        streamId,
        status: 200,
        headers: [
          ["content-type", "text/plain"],
          ["set-cookie", "machine=1"],
          ["content-length", "2"],
        ],
        hasBody: true,
      });
      yield* agent.sendBinary(
        encodeHubTunnelBinary(streamId, HubTunnelBinaryKind.httpBody, Buffer.from("ok")),
      );
      yield* agent.send({ type: "body_end", streamId });
      const response = yield* Fiber.join(fiber);
      expect(response.status).toBe(200);
      expect(response.headers["content-security-policy"]).toBe("sandbox");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(yield* Effect.orDie(response.text)).toBe("ok");

      // The 2 machine well-known routes outside /m/<slug>.
      for (const [hubPath, machinePath] of [
        [
          `/.well-known/oauth-protected-resource/m/${hub.slug}/mcp`,
          "/.well-known/oauth-protected-resource/mcp",
        ],
        [
          `/.well-known/oauth-authorization-server/m/${hub.slug}`,
          "/.well-known/oauth-authorization-server",
        ],
      ] as const) {
        const known = yield* Effect.forkChild(hub.call(HttpClientRequest.get(hubPath)));
        const frame = yield* agent.nextFrame;
        expect(frame).toMatchObject({ type: "http_req_start", path: machinePath, hasBody: false });
        const id = frame.type === "http_req_start" ? frame.streamId : 0;
        yield* agent.send({
          type: "http_res_start",
          streamId: id,
          status: 204,
          headers: [],
          hasBody: false,
        });
        expect((yield* Fiber.join(known)).status).toBe(204);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("carries a client WebSocket to the agent and back", () =>
    Effect.gen(function* () {
      const hub = yield* makeHub;
      const agent = yield* connectAgent(hub.origin);
      const client = yield* openSocket(`${hub.origin.replace(/^http/, "ws")}/m/${hub.slug}/ws?t=1`);
      const open = yield* agent.nextFrame;
      expect(open).toMatchObject({ type: "ws_open", path: "/ws?t=1", protocols: [] });
      const streamId = open.type === "ws_open" ? open.streamId : 0;
      yield* agent.send({ type: "ws_ack", streamId, protocol: null });
      yield* client.opened;

      client.socket.send("from client");
      expect(yield* agent.nextFrame).toEqual({ type: "ws_text", streamId, data: "from client" });
      yield* agent.send({ type: "ws_text", streamId, data: "from machine" });
      yield* agent.sendBinary(
        encodeHubTunnelBinary(streamId, HubTunnelBinaryKind.wsBinary, new Uint8Array([1, 2])),
      );
      yield* agent.send({ type: "ws_close", streamId, code: 4000, reason: "done" });
      expect(yield* client.next).toBe("from machine");
      expect(yield* client.next).toEqual(new Uint8Array([1, 2]));
      expect(yield* client.next).toEqual({ code: 4000, reason: "done" });
    }).pipe(Effect.scoped),
  );

  it.effect("answers outside the allowlist, /pair, preflight and offline machines itself", () =>
    Effect.gen(function* () {
      const hub = yield* makeHub;
      const get = (path: string) =>
        hub.call(
          HttpClientRequest.get(path).pipe(
            HttpClientRequest.setHeader("origin", "https://app.example.test"),
          ),
        );
      const m = `/m/${hub.slug}`;

      for (const path of [
        `${m}/index.html`,
        `${m}/`,
        `${m}/api/%2e%2e%2findex.html`,
        `${m}/api/x%5c..%5cindex.html`,
        `${m}/api//x`,
        `${m}/api/%2Fx`,
        `${m}/mcpx`,
        "/m/Bad_Slug/api/x",
      ]) {
        const response = yield* get(path);
        expect([path, response.status]).toEqual([path, 404]);
        expect(yield* Effect.orDie(response.json)).toEqual({ code: "not_found" });
        expect(response.headers["access-control-allow-origin"]).toBe("*");
      }

      const pair = yield* get(`${m}/pair?x=1`);
      expect(pair.status).toBe(302);
      expect(pair.headers.location).toBe(`/pair?x=1&base=%2Fm%2F${hub.slug}`);

      const preflight = yield* hub.call(
        HttpClientRequest.options(`${m}/api/orchestration`).pipe(
          HttpClientRequest.setHeaders({
            origin: "https://app.example.test",
            "access-control-request-method": "POST",
            "access-control-request-headers": "authorization, dpop",
          }),
        ),
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe("*");
      expect(preflight.headers["access-control-allow-headers"]).toContain("dpop");

      for (const path of [`${m}/api/orchestration`, "/m/unknown/ws"]) {
        const offline = yield* get(path);
        expect(offline.status).toBe(503);
        expect(yield* Effect.orDie(offline.json)).toEqual({ code: "machine_offline" });
        expect(offline.headers["access-control-allow-origin"]).toBe("*");
      }
    }).pipe(Effect.scoped),
  );
});
