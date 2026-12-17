import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  decodeHubTunnelBinary,
  encodeHubTunnelBinary,
  HUB_TUNNEL_CHUNK_BYTES,
  HUB_TUNNEL_CREDIT_WINDOW,
  HUB_TUNNEL_MAX_STREAMS,
  HUB_TUNNEL_PROTOCOL,
  HubTunnelBinaryKind,
  HubTunnelCloseCode,
  type HubTunnelFrame,
  HubTunnelFrameJson,
} from "@t3tools/contracts/hubTunnel";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AgentBroker from "./AgentBroker.ts";

const env = EnvironmentId.make("env-hal");
const encodeFrame = Schema.encodeSync(HubTunnelFrameJson);
const decodeFrame = Schema.decodeUnknownSync(HubTunnelFrameJson);
const closed = (code: number) =>
  new Socket.SocketError({ reason: new Socket.SocketCloseError({ code }) });

/** An in-memory agent socket: a hub close event also ends the hub reader, as `ws` does. */
const makeAgent = Effect.gen(function* () {
  const toHub = yield* Queue.unbounded<string | Uint8Array, Socket.SocketError>();
  const toAgent = yield* Queue.unbounded<string | Uint8Array | Socket.CloseEvent>();
  const write = (chunk: string | Uint8Array | Socket.CloseEvent) =>
    Queue.offer(toAgent, chunk).pipe(
      Effect.andThen(
        Socket.isCloseEvent(chunk) ? Queue.fail(toHub, closed(chunk.code)) : Effect.void,
      ),
      Effect.asVoid,
    );
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Effect.map(Queue.take(toHub), (message) => [message] as const),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write,
      writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
    }),
  });
  const next = Queue.take(toAgent);
  return {
    socket,
    send: (frame: HubTunnelFrame) => Queue.offer(toHub, encodeFrame(frame)),
    sendBinary: (message: Uint8Array) => Queue.offer(toHub, message),
    disconnect: Queue.fail(toHub, closed(1006)),
    next,
    nextFrame: Effect.map(next, (message) => decodeFrame(message)),
    pending: Queue.size(toAgent),
  };
});
type Agent = Effect.Success<typeof makeAgent>;

const makeBroker = AgentBroker.AgentBroker.pipe(Effect.provide(AgentBroker.layer));

const attach = (broker: AgentBroker.AgentBroker["Service"], agent: Agent, environmentId = env) =>
  broker
    .attach({ environmentId, slug: "hal", socket: agent.socket })
    .pipe(Effect.scoped, Effect.forkChild);

/** The `pong` proves that the hub took the `hello` and reads the socket. */
const connect = Effect.fn(function* (broker: AgentBroker.AgentBroker["Service"], agent: Agent) {
  yield* attach(broker, agent);
  yield* agent.send({ type: "hello", protocol: HUB_TUNNEL_PROTOCOL, environmentId: env });
  yield* agent.send({ type: "ping", t: 1 });
  expect(yield* agent.nextFrame).toEqual({ type: "pong", t: 1 });
});

const closeCode = (message: string | Uint8Array | Socket.CloseEvent) =>
  Socket.isCloseEvent(message) ? message.code : undefined;

describe("AgentBroker", () => {
  it.effect("closes a socket without a hello for its environment within 10 s with 1002", () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const silent = yield* makeAgent;
      yield* attach(broker, silent);
      yield* TestClock.adjust("10 seconds");
      expect(closeCode(yield* silent.next)).toBe(HubTunnelCloseCode.protocolError);

      const other = yield* makeAgent;
      yield* attach(broker, other);
      yield* other.send({
        type: "hello",
        protocol: HUB_TUNNEL_PROTOCOL,
        environmentId: EnvironmentId.make("x"),
      });
      expect(closeCode(yield* other.next)).toBe(HubTunnelCloseCode.protocolError);
      expect(yield* broker.isOnline(env)).toBe(false);
    }),
  );

  it.effect("replaces an older socket with 1008 and a kick ends presence", () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const first = yield* makeAgent;
      yield* connect(broker, first);
      expect(yield* broker.findOnlineBySlug("hal")).toEqual(Option.some(env));

      const second = yield* makeAgent;
      yield* connect(broker, second);
      expect(closeCode(yield* first.next)).toBe(HubTunnelCloseCode.unlinked);
      expect(yield* broker.isOnline(env)).toBe(true);

      expect(yield* broker.kick(env, HubTunnelCloseCode.unlinked)).toBe(true);
      expect(yield* broker.findOnlineBySlug("hal")).toEqual(Option.none());
      expect(closeCode(yield* second.next)).toBe(HubTunnelCloseCode.unlinked);
      expect(yield* broker.kick(env, HubTunnelCloseCode.unlinked)).toBe(false);
    }),
  );

  it.effect("pings each 20 s and closes a socket with no pong for 45 s with 4408", () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const agent = yield* makeAgent;
      yield* connect(broker, agent);
      yield* TestClock.adjust("20 seconds");
      const ping = yield* agent.nextFrame;
      expect(ping).toEqual({ type: "ping", t: 20_000 });
      yield* agent.send({ type: "pong", t: 20_000 });
      // 40 s and 60 s are within 45 s of the pong at 20 s.
      yield* TestClock.adjust("20 seconds");
      expect(yield* agent.nextFrame).toEqual({ type: "ping", t: 40_000 });
      yield* TestClock.adjust("20 seconds");
      expect(yield* agent.nextFrame).toEqual({ type: "ping", t: 60_000 });
      yield* TestClock.adjust("20 seconds");
      expect(closeCode(yield* agent.next)).toBe(HubTunnelCloseCode.pongTimeout);
      expect(yield* broker.isOnline(env)).toBe(false);
    }),
  );

  it.effect("refuses the 257th stream and fails the open streams on disconnect", () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const agent = yield* makeAgent;
      yield* connect(broker, agent);
      const request = { method: "GET", path: "/api/x", headers: [], body: undefined };
      const fibers = yield* Effect.forEach(Array.from({ length: HUB_TUNNEL_MAX_STREAMS }), () =>
        Effect.forkChild(broker.requestHttp(env, request)),
      );
      const streamIds = new Set<number>();
      for (let index = 0; index < HUB_TUNNEL_MAX_STREAMS; index += 1) {
        const frame = yield* agent.nextFrame;
        if (frame.type === "http_req_start") streamIds.add(frame.streamId);
      }
      expect(streamIds.size).toBe(HUB_TUNNEL_MAX_STREAMS);

      const busy = yield* Effect.flip(broker.requestHttp(env, request));
      expect(busy._tag).toBe("HubTunnelBusyError");

      yield* agent.disconnect;
      const lost = yield* Effect.flip(Fiber.join(fibers[0]!));
      expect(lost).toMatchObject({ _tag: "HubTunnelStreamError", reason: "disconnected" });
    }),
  );

  it.effect("sends a 10 MiB body in chunks of at most 64 KiB and 8 chunks ahead of credit", () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const agent = yield* makeAgent;
      yield* connect(broker, agent);
      const total = 10 * 1024 * 1024;
      const body = Uint8Array.from({ length: total }, (_, index) => index % 251);
      const pieces = Array.from({ length: Math.ceil(total / 100_000) }, (_, index) =>
        body.subarray(index * 100_000, (index + 1) * 100_000),
      );
      const fiber = yield* Effect.forkChild(
        broker.requestHttp(env, {
          method: "POST",
          path: "/api/upload",
          headers: [["content-type", "application/octet-stream"]],
          body: Stream.fromIterable(pieces),
        }),
      );
      const start = yield* agent.nextFrame;
      expect(start).toMatchObject({ type: "http_req_start", path: "/api/upload", hasBody: true });
      const streamId = start.type === "http_req_start" ? start.streamId : 0;

      const received: Uint8Array[] = [];
      let receivedBytes = 0;
      const receiveChunk = Effect.gen(function* () {
        const message = yield* agent.next;
        const decoded = message instanceof Uint8Array ? decodeHubTunnelBinary(message) : undefined;
        expect(decoded?.streamId).toBe(streamId);
        expect(decoded!.payload.byteLength).toBeLessThanOrEqual(HUB_TUNNEL_CHUNK_BYTES);
        received.push(decoded!.payload);
        receivedBytes += decoded!.payload.byteLength;
      });
      for (let index = 0; index < HUB_TUNNEL_CREDIT_WINDOW; index += 1) yield* receiveChunk;
      expect(yield* agent.pending).toBe(0);
      while (receivedBytes < total) {
        yield* agent.send({ type: "credit", streamId, chunks: 1 });
        yield* receiveChunk;
        if (receivedBytes < total) expect(yield* agent.pending).toBe(0);
      }
      expect(Buffer.concat(received).equals(body)).toBe(true);
      expect(yield* agent.nextFrame).toEqual({ type: "body_end", streamId });

      yield* agent.send({
        type: "http_res_start",
        streamId,
        status: 201,
        headers: [["content-type", "text/plain"]],
        hasBody: true,
      });
      yield* agent.sendBinary(
        encodeHubTunnelBinary(streamId, HubTunnelBinaryKind.httpBody, Buffer.from("stored")),
      );
      yield* agent.send({ type: "body_end", streamId });
      const response = yield* Fiber.join(fiber);
      expect(response.status).toBe(201);
      const chunks = yield* Stream.runCollect(response.body!);
      expect(Buffer.concat(chunks).toString()).toBe("stored");
    }),
  );
});
