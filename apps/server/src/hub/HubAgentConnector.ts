import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeWS from "@effect/platform-node/NodeWS";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  decodeHubTunnelBinary,
  encodeHubTunnelBinary,
  HUB_TUNNEL_AGENT_PATH,
  HUB_TUNNEL_CHUNK_BYTES,
  HUB_TUNNEL_CREDIT_WINDOW,
  HUB_TUNNEL_MARKER_HEADER,
  HUB_TUNNEL_MAX_HEADER_BYTES,
  HUB_TUNNEL_MAX_STREAMS,
  HUB_TUNNEL_PONG_TIMEOUT_MS,
  HUB_TUNNEL_PROTOCOL,
  HubTunnelBinaryKind,
  HubTunnelCloseCode,
  type HubTunnelFrame,
  HubTunnelFrameJson,
  hubTunnelHeaderBytes,
} from "@t3tools/contracts/hubTunnel";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as HttpServer from "effect/http/HttpServer";
import { HttpClient, HttpClientRequest, HttpMethod } from "effect/http";
import type * as HttpClientError from "effect/http/HttpClientError";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import { hubTunnelMarker } from "./HubTunnelMarker.ts";

export class HubAgentConnectorUnavailableError extends Schema.TaggedError<HubAgentConnectorUnavailableError>()(
  "HubAgentConnectorUnavailableError",
  { reason: Schema.Literals(["hub-url-invalid", "listener-unavailable"]) },
) {
  override get message(): string {
    return this.reason === "hub-url-invalid"
      ? "The hub URL is not an https origin."
      : "This server has no TCP listener for the hub connector.";
  }
}

export type HubAgentConnectorStatus = "stopped" | "connecting" | "online";

export class HubAgentConnector extends Context.Service<
  HubAgentConnector,
  {
    /** Dials the hub, and again after each drop, until `stop` or a close that ends the link. */
    readonly start: (input: {
      readonly hubUrl: string;
      readonly connectorToken: string;
    }) => Effect.Effect<void, HubAgentConnectorUnavailableError>;
    readonly stop: Effect.Effect<void>;
    readonly status: Effect.Effect<HubAgentConnectorStatus>;
  }
>()("t3/hub/HubAgentConnector") {}

interface Target {
  readonly url: string;
  readonly connectorToken: string;
  readonly httpOrigin: string;
  readonly wsOrigin: string;
}

const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 30_000;
const STABLE_SESSION_MS = 60_000;
const OPEN_TIMEOUT = Duration.seconds(10);
// Unlinked or replaced, or a token the hub does not know. Every other close dials again.
const TERMINAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  HubTunnelCloseCode.unlinked,
  HubTunnelCloseCode.badToken,
]);
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
]);
const WATCHDOG_INTERVAL = Duration.seconds(5);
const closeCodeOf = (error: Socket.SocketError): number | null =>
  error.reason._tag === "SocketCloseError" ? error.reason.code : null;

const encodeTextFrame = Schema.encodeSync(HubTunnelFrameJson);
const decodeTextFrame = Schema.decodeUnknownOption(HubTunnelFrameJson);

export const agentSocketUrl = (hubUrl: string): string | null => {
  const origin = normalizeSecureRelayUrl(hubUrl);
  return origin === null ? null : `wss://${new URL(origin).host}${HUB_TUNNEL_AGENT_PATH}`;
};

/**
 * Headers for a loopback call. `host` and `x-forwarded-*` from the hub stay, so the server builds
 * the public URL. The length goes separately, and only this process sets the marker.
 */
export const loopbackHeaders = (
  headers: ReadonlyArray<readonly [string, string]>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || key === "content-length" || key === HUB_TUNNEL_MARKER_HEADER) {
      continue;
    }
    if (key.startsWith("sec-websocket-")) continue;
    out[key] = out[key] === undefined ? value : `${out[key]}, ${value}`;
  }
  out[HUB_TUNNEL_MARKER_HEADER] = hubTunnelMarker();
  return out;
};

/** Headers for `http_res_start`, or null when they pass the frame limit. */
export const hubResponseHeaders = (
  headers: Readonly<Record<string, string | undefined>>,
): Array<[string, string]> | null => {
  const out: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name)) out.push([name, value]);
  }
  return hubTunnelHeaderBytes(out) > HUB_TUNNEL_MAX_HEADER_BYTES ? null : out;
};

export const tunnelChunks = (bytes: Uint8Array): Array<Uint8Array> => {
  const out: Array<Uint8Array> = [];
  for (let offset = 0; offset < bytes.byteLength; offset += HUB_TUNNEL_CHUNK_BYTES) {
    out.push(bytes.subarray(offset, offset + HUB_TUNNEL_CHUNK_BYTES));
  }
  return out;
};

/** 500 ms to 1 s after the first drop, doubling to 15 s to 30 s. `unit` is in [0, 1). */
export const reconnectDelayMillis = (failures: number, unit: number): number => {
  const ceiling = Math.min(BACKOFF_MAX_MS, 1_000 * 2 ** Math.min(failures, 5));
  return Math.max(BACKOFF_MIN_MS, Math.round(ceiling * (0.5 + unit / 2)));
};

// Effect drops its listeners before it closes a socket that still connects, and `ws` then emits
// an `error` that nobody handles, which ends the server (see DeviceHubProxy.ts).
const quiet =
  (make: Socket.WebSocketConstructor["Service"]): Socket.WebSocketConstructor["Service"] =>
  (url, options) => {
    const socket = make(url, options);
    socket.addEventListener("error", () => undefined);
    return socket;
  };

interface SessionContext {
  readonly environmentId: EnvironmentId;
  readonly loopbackClient: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>;
  readonly makeWebSocket: Socket.WebSocketConstructor["Service"];
  readonly status: Ref.Ref<HubAgentConnectorStatus>;
}

interface Tunnel extends SessionContext {
  readonly target: Target;
  readonly scope: Scope.Scope;
  readonly streams: Map<number, AgentStream>;
  readonly sendText: (frame: HubTunnelFrame) => Effect.Effect<void, Socket.SocketError>;
  readonly sendBinary: (
    streamId: number,
    kind: HubTunnelBinaryKind,
    payload: Uint8Array,
  ) => Effect.Effect<void, Socket.SocketError>;
}

type HttpStream = {
  readonly kind: "http";
  readonly body: Queue.Queue<Uint8Array, Cause.Done>;
  readonly credit: Semaphore.Semaphore;
  fiber?: Fiber.Fiber<void>;
};
type WsStream = {
  readonly kind: "ws";
  readonly frames: Queue.Queue<Uint8Array | string | Socket.CloseEvent>;
  fiber?: Fiber.Fiber<void>;
};
type AgentStream = HttpStream | WsStream;
type HttpReqStart = Extract<HubTunnelFrame, { readonly type: "http_req_start" }>;
type WsOpen = Extract<HubTunnelFrame, { readonly type: "ws_open" }>;

const WS_FRAME_QUEUE = 1024;
const LOOPBACK_HEAD_TIMEOUT = Duration.minutes(5);

// Per frame on a long-lived socket: the session has no span to nest under.
const abortStream = Effect.fnUntraced(function* (
  tunnel: Tunnel,
  streamId: number,
  message: string,
) {
  const fiber = tunnel.streams.get(streamId)?.fiber;
  tunnel.streams.delete(streamId);
  if (fiber !== undefined) yield* Effect.forkIn(Fiber.interrupt(fiber), tunnel.scope);
  yield* tunnel.sendText({ type: "stream_error", streamId, code: "aborted", message });
});

// Per stream on a long-lived socket: the stream ends inside the session, which has no span.
const serveHttp = Effect.fnUntraced(
  function* (tunnel: Tunnel, frame: HttpReqStart, stream: HttpStream) {
    const refuse = (code: "loopback_failed" | "too_large", message: string) =>
      tunnel.sendText({ type: "stream_error", streamId: frame.streamId, code, message });
    // A path such as `@evil.example/` would change the host of the loopback URL.
    if (!frame.path.startsWith("/") || !HttpMethod.isHttpMethod(frame.method)) {
      return yield* refuse("loopback_failed", "Bad method or path.");
    }
    const headers = loopbackHeaders(frame.headers);
    const declared = Number(
      frame.headers.find(([name]) => name.toLowerCase() === "content-length")?.[1],
    );
    const body = Stream.fromQueue(stream.body).pipe(
      Stream.tap(() => tunnel.sendText({ type: "credit", streamId: frame.streamId, chunks: 1 })),
    );
    const request = HttpClientRequest.make(frame.method)(
      `${tunnel.target.httpOrigin}${frame.path}`,
    ).pipe(
      HttpClientRequest.setHeaders(headers),
      frame.hasBody
        ? HttpClientRequest.bodyStream(body, {
            ...(headers["content-type"] === undefined
              ? {}
              : { contentType: headers["content-type"] }),
            ...(Number.isSafeInteger(declared) && declared >= 0 ? { contentLength: declared } : {}),
          })
        : (self) => self,
    );
    const response = yield* tunnel.loopbackClient
      .execute(request)
      .pipe(Effect.timeout(LOOPBACK_HEAD_TIMEOUT), Effect.option);
    if (Option.isNone(response)) {
      return yield* refuse("loopback_failed", "The local server did not answer.");
    }
    const responseHeaders = hubResponseHeaders(response.value.headers);
    if (responseHeaders === null) {
      return yield* refuse("too_large", "The response headers pass the limit.");
    }
    const hasBody =
      frame.method !== "HEAD" && response.value.status !== 204 && response.value.status !== 304;
    yield* tunnel.sendText({
      type: "http_res_start",
      streamId: frame.streamId,
      status: response.value.status,
      headers: responseHeaders,
      hasBody,
    });
    if (hasBody) {
      yield* response.value.stream.pipe(
        Stream.runForEach((bytes) =>
          Effect.forEach(
            tunnelChunks(bytes),
            (chunk) =>
              stream.credit
                .take(1)
                .pipe(
                  Effect.andThen(
                    tunnel.sendBinary(frame.streamId, HubTunnelBinaryKind.httpBody, chunk),
                  ),
                ),
            { discard: true },
          ),
        ),
      );
    }
    yield* tunnel.sendText({ type: "body_end", streamId: frame.streamId });
  },
  (effect, tunnel, frame) =>
    effect.pipe(
      Effect.scoped,
      Effect.catch(() =>
        tunnel.sendText({
          type: "stream_error",
          streamId: frame.streamId,
          code: "aborted",
          message: "The stream failed.",
        }),
      ),
      Effect.ignore,
    ),
);

const wireCloseCode = (code: number): number =>
  code === 1005 ? 1000 : code === 1006 ? 1011 : code;

// Per stream on a long-lived socket, as for `serveHttp`.
const serveWebSocket = Effect.fnUntraced(
  function* (tunnel: Tunnel, frame: WsOpen, stream: WsStream) {
    const reject = (status: number) =>
      tunnel.sendText({ type: "ws_reject", streamId: frame.streamId, status });
    if (!frame.path.startsWith("/")) return yield* reject(400);
    const opened: { socket?: Socket.WebSocketLike } = {};
    const upstream = yield* Socket.makeWebSocket(`${tunnel.target.wsOrigin}${frame.path}`, {
      openTimeout: OPEN_TIMEOUT,
      ...(frame.protocols.length > 0 ? { protocols: [...frame.protocols] } : {}),
      headers: loopbackHeaders(frame.headers),
    }).pipe(
      Effect.provideService(Socket.WebSocketConstructor, (url, options) => {
        const socket = quiet(tunnel.makeWebSocket)(url, options);
        opened.socket = socket;
        return socket;
      }),
    );
    const reader = yield* upstream.reader.pipe(Effect.option);
    if (Option.isNone(reader)) return yield* reject(502);
    const writer = yield* upstream.writer;
    // `ws` exposes the chosen subprotocol; `WebSocketLike` does not declare it.
    const protocol =
      opened.socket !== undefined &&
      "protocol" in opened.socket &&
      typeof opened.socket.protocol === "string" &&
      opened.socket.protocol !== ""
        ? opened.socket.protocol
        : null;
    yield* tunnel.sendText({ type: "ws_ack", streamId: frame.streamId, protocol });
    const toHub = Effect.forever(
      reader.value.pull.pipe(
        Effect.flatMap((messages) =>
          Effect.forEach(
            messages,
            (message) =>
              typeof message === "string"
                ? tunnel.sendText({ type: "ws_text", streamId: frame.streamId, data: message })
                : message.byteLength > HUB_TUNNEL_CHUNK_BYTES
                  ? writer.write(new Socket.CloseEvent(1009, "Frame too large for the hub tunnel"))
                  : tunnel.sendBinary(frame.streamId, HubTunnelBinaryKind.wsBinary, message),
            { discard: true },
          ),
        ),
      ),
    );
    const toLoopback = Effect.forever(
      Queue.take(stream.frames).pipe(Effect.flatMap((message) => writer.write(message))),
    );
    const ended = yield* Effect.raceFirst(toHub, toLoopback).pipe(Effect.flip);
    const closed = ended.reason._tag === "SocketCloseError" ? ended.reason : null;
    yield* tunnel.sendText({
      type: "ws_close",
      streamId: frame.streamId,
      code: wireCloseCode(closed?.code ?? 1006),
      reason: closed?.closeReason ?? "",
    });
  },
  (effect) => effect.pipe(Effect.scoped, Effect.ignore),
);

// Per frame on a long-lived socket, as for `serveHttp`.
const openStream = Effect.fnUntraced(function* (tunnel: Tunnel, frame: HttpReqStart | WsOpen) {
  if (tunnel.streams.has(frame.streamId) || tunnel.streams.size >= HUB_TUNNEL_MAX_STREAMS) {
    return yield* tunnel.sendText({
      type: "stream_error",
      streamId: frame.streamId,
      code: "aborted",
      message: "Stream id in use or too many streams.",
    });
  }
  const forget = Effect.sync(() => tunnel.streams.delete(frame.streamId));
  if (frame.type === "http_req_start") {
    const stream: HttpStream = {
      kind: "http",
      body: yield* Queue.bounded<Uint8Array, Cause.Done>(HUB_TUNNEL_CREDIT_WINDOW),
      credit: yield* Semaphore.make(HUB_TUNNEL_CREDIT_WINDOW),
    };
    tunnel.streams.set(frame.streamId, stream);
    stream.fiber = yield* serveHttp(tunnel, frame, stream).pipe(
      Effect.ensuring(forget),
      Effect.forkIn(tunnel.scope),
    );
  } else {
    const stream: WsStream = {
      kind: "ws",
      frames: yield* Queue.bounded<Uint8Array | string | Socket.CloseEvent>(WS_FRAME_QUEUE),
    };
    tunnel.streams.set(frame.streamId, stream);
    stream.fiber = yield* serveWebSocket(tunnel, frame, stream).pipe(
      Effect.ensuring(forget),
      Effect.forkIn(tunnel.scope),
    );
  }
});

// Runs for each message on the socket; the session owns the span.
const onHubMessage = Effect.fnUntraced(function* (tunnel: Tunnel, message: Uint8Array | string) {
  if (typeof message !== "string") {
    const frame = decodeHubTunnelBinary(message);
    const stream = frame === undefined ? undefined : tunnel.streams.get(frame.streamId);
    if (frame === undefined || stream === undefined) return;
    const accepted =
      stream.kind === "http"
        ? frame.kind === HubTunnelBinaryKind.httpBody &&
          Queue.offerUnsafe(stream.body, frame.payload)
        : frame.kind === HubTunnelBinaryKind.wsBinary &&
          Queue.offerUnsafe(stream.frames, frame.payload);
    if (!accepted) yield* abortStream(tunnel, frame.streamId, "The hub sent past the window.");
    return;
  }
  const decoded = decodeTextFrame(message);
  if (Option.isNone(decoded)) return yield* Effect.logDebug("hub connector: unreadable frame");
  const frame = decoded.value;
  if (frame.type === "ping") return yield* tunnel.sendText({ type: "pong", t: frame.t });
  if (frame.type === "http_req_start" || frame.type === "ws_open") {
    return yield* openStream(tunnel, frame);
  }
  if (!("streamId" in frame)) return;
  const stream = tunnel.streams.get(frame.streamId);
  if (frame.type === "stream_error") {
    if (stream?.fiber === undefined) return;
    return yield* Effect.asVoid(Fiber.interrupt(stream.fiber).pipe(Effect.forkIn(tunnel.scope)));
  }
  if (stream?.kind === "http" && frame.type === "body_end") {
    return yield* Effect.asVoid(Queue.end(stream.body));
  }
  if (stream?.kind === "http" && frame.type === "credit") {
    return yield* Effect.asVoid(
      stream.credit.release(Math.min(frame.chunks, HUB_TUNNEL_CREDIT_WINDOW)),
    );
  }
  if (stream?.kind === "ws" && (frame.type === "ws_text" || frame.type === "ws_close")) {
    const next =
      frame.type === "ws_text" ? frame.data : new Socket.CloseEvent(frame.code, frame.reason);
    if (!Queue.offerUnsafe(stream.frames, next)) {
      yield* abortStream(tunnel, frame.streamId, "Too many queued frames.");
    }
  }
});

// One session can last hours; a span over it would wrap every frame (as for `connectLoop`).
const runSession = Effect.fnUntraced(
  function* (context: SessionContext, target: Target) {
    const socket = yield* Socket.makeWebSocket(target.url, {
      openTimeout: OPEN_TIMEOUT,
      headers: { authorization: `Bearer ${target.connectorToken}` },
    }).pipe(Effect.provideService(Socket.WebSocketConstructor, quiet(context.makeWebSocket)));
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    const tunnel: Tunnel = {
      ...context,
      target,
      scope: yield* Effect.scope,
      streams: new Map(),
      sendText: (frame) => writer.write(encodeTextFrame(frame)),
      sendBinary: (streamId, kind, payload) =>
        writer.write(encodeHubTunnelBinary(streamId, kind, payload)),
    };
    yield* tunnel.sendText({
      type: "hello",
      protocol: HUB_TUNNEL_PROTOCOL,
      environmentId: context.environmentId,
    });
    yield* Ref.set(context.status, "online");
    const lastFrameAt = yield* Ref.make(yield* Clock.currentTimeMillis);
    const readLoop = Effect.forever(
      reader.pull.pipe(
        Effect.tap(() =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => Ref.set(lastFrameAt, now)),
        ),
        Effect.flatMap((messages) =>
          Effect.forEach(messages, (message) => onHubMessage(tunnel, message), { discard: true }),
        ),
      ),
    );
    // The hub pings each 20 s. Past the pong timeout the path is dead, so dial again.
    const watchdog = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(WATCHDOG_INTERVAL);
        const silentFor = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastFrameAt));
        if (silentFor > HUB_TUNNEL_PONG_TIMEOUT_MS) return null;
      }
    });
    return yield* Effect.raceFirst(readLoop, watchdog);
  },
  Effect.scoped,
  Effect.catchTags({ SocketError: (error) => Effect.succeed(closeCodeOf(error)) }),
);

/** @public Tests build it with their own socket and HTTP clients. */
export const make = Effect.gen(function* () {
  const httpServer = yield* HttpServer.HttpServer;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const loopbackClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const makeWebSocket = yield* Socket.WebSocketConstructor;
  const scope = yield* Effect.scope;
  const status = yield* Ref.make<HubAgentConnectorStatus>("stopped");
  const running = yield* Ref.make<{
    readonly key: string;
    readonly fiber: Fiber.Fiber<void>;
  } | null>(null);
  const context: SessionContext = { environmentId, loopbackClient, makeWebSocket, status };

  const stop = Ref.getAndSet(running, null).pipe(
    Effect.flatMap((current) => (current === null ? Effect.void : Fiber.interrupt(current.fiber))),
    Effect.andThen(Ref.set(status, "stopped")),
  );
  // Lives as long as the link; one span per session would wrap hours of frames.
  const connectLoop = Effect.fnUntraced(function* (target: Target) {
    let failures = 0;
    while (true) {
      const startedAt = yield* Clock.currentTimeMillis;
      const closeCode = yield* runSession(context, target);
      if (closeCode !== null && TERMINAL_CLOSE_CODES.has(closeCode)) {
        yield* Effect.logWarning("hub connector: the hub ended the link", { closeCode });
        return yield* Ref.set(status, "stopped");
      }
      yield* Ref.set(status, "connecting");
      failures =
        (yield* Clock.currentTimeMillis) - startedAt >= STABLE_SESSION_MS ? 0 : failures + 1;
      yield* Effect.sleep(Duration.millis(reconnectDelayMillis(failures, yield* Random.next)));
    }
  });

  const start: HubAgentConnector["Service"]["start"] = Effect.fn("HubAgentConnector.start")(
    function* (input) {
      const url = agentSocketUrl(input.hubUrl);
      if (url === null) {
        return yield* new HubAgentConnectorUnavailableError({ reason: "hub-url-invalid" });
      }
      const address = httpServer.address;
      if (typeof address === "string" || !("port" in address)) {
        return yield* new HubAgentConnectorUnavailableError({ reason: "listener-unavailable" });
      }
      const key = `${url}\n${input.connectorToken}`;
      if ((yield* Ref.get(running))?.key === key) return;
      yield* stop;
      yield* Ref.set(status, "connecting");
      const host = `${loopbackUrlHostForAddress(address)}:${address.port}`;
      const fiber = yield* connectLoop({
        url,
        connectorToken: input.connectorToken,
        httpOrigin: `http://${host}`,
        wsOrigin: `ws://${host}`,
      }).pipe(Effect.forkIn(scope));
      yield* Ref.set(running, { key, fiber });
    },
  );

  yield* Effect.addFinalizer(() => stop);
  return HubAgentConnector.of({ start, stop, status: Ref.get(status) });
});

/**
 * `ws`, because Node's own `WebSocket` ignores a `Host` header. The server then sees its loopback
 * origin and refuses every DPoP proof, which the client signs for the public URL of the hub.
 * @public The hub end-to-end test dials with it.
 */
export const layerWebSocketConstructor = NodeWS.layerWebSocketConstructor;

export const layer = Layer.effect(HubAgentConnector, make).pipe(
  Layer.provide(NodeHttpClient.layerNodeHttp),
  Layer.provide(layerWebSocketConstructor),
);
