import type { EnvironmentId } from "@t3tools/contracts";
import {
  decodeHubTunnelBinary,
  encodeHubTunnelBinary,
  HUB_TUNNEL_AGENT_PATH,
  HUB_TUNNEL_CHUNK_BYTES,
  HUB_TUNNEL_CREDIT_WINDOW,
  HUB_TUNNEL_MAX_STREAM_ID,
  HUB_TUNNEL_MAX_STREAMS,
  HUB_TUNNEL_PING_INTERVAL_MS,
  HUB_TUNNEL_PONG_TIMEOUT_MS,
  HubTunnelBinaryKind,
  HubTunnelCloseCode,
  type HubTunnelFrame,
  HubTunnelFrameJson,
} from "@t3tools/contracts/hubTunnel";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import * as HubMachines from "../store/HubMachines.ts";
import { sha256Utf8 } from "../store/schema.ts";

export class HubMachineOfflineError extends Schema.TaggedError<HubMachineOfflineError>()(
  "HubMachineOfflineError",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Machine ${this.environmentId} has no open agent socket.`;
  }
}

export class HubTunnelBusyError extends Schema.TaggedError<HubTunnelBusyError>()(
  "HubTunnelBusyError",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Machine ${this.environmentId} already has ${HUB_TUNNEL_MAX_STREAMS} open streams.`;
  }
}

export class HubTunnelStreamError extends Schema.TaggedError<HubTunnelStreamError>()(
  "HubTunnelStreamError",
  {
    environmentId: Schema.String,
    streamId: Schema.Number,
    reason: Schema.Literals([
      "aborted",
      "loopback_failed",
      "too_large",
      "overflow",
      "timeout",
      "disconnected",
    ]),
  },
) {
  override get message(): string {
    return `Tunnel stream ${this.streamId} to machine ${this.environmentId} ended: ${this.reason}.`;
  }
}

export class HubTunnelWebSocketRejectedError extends Schema.TaggedError<HubTunnelWebSocketRejectedError>()(
  "HubTunnelWebSocketRejectedError",
  { environmentId: Schema.String, status: Schema.Int },
) {
  override get message(): string {
    return `Machine ${this.environmentId} refused the WebSocket with HTTP ${this.status}.`;
  }
}

class HubTunnelProtocolError extends Schema.TaggedError<HubTunnelProtocolError>()(
  "HubTunnelProtocolError",
  { frame: Schema.String },
) {
  override get message(): string {
    return `The agent sent an invalid ${this.frame} frame.`;
  }
}

const encodeFrame = Schema.encodeSync(HubTunnelFrameJson);
const decodeFrame = Schema.decodeUnknownOption(HubTunnelFrameJson);

export type HubTunnelHeaders = ReadonlyArray<readonly [string, string]>;

export interface HubTunnelHttpRequest {
  readonly method: string;
  /** No `/m/<slug>` prefix; keeps the query. */
  readonly path: string;
  readonly headers: HubTunnelHeaders;
  readonly body: Stream.Stream<Uint8Array, HttpServerError.HttpServerError> | undefined;
}

export interface HubTunnelHttpResponse {
  readonly status: number;
  readonly headers: HubTunnelHeaders;
  readonly body: Stream.Stream<Uint8Array, HubTunnelStreamError> | undefined;
}

export type HubTunnelWsMessage = string | Uint8Array | Socket.CloseEvent;

export interface HubTunnelWebSocket {
  readonly protocol: string | null;
  /** Ends after the `CloseEvent` of the machine. */
  readonly incoming: Stream.Stream<HubTunnelWsMessage, HubTunnelStreamError>;
  readonly send: (message: string | Uint8Array) => Effect.Effect<void, HubTunnelStreamError>;
  readonly close: (code: number, reason: string) => Effect.Effect<void>;
}

export class AgentBroker extends Context.Service<
  AgentBroker,
  {
    /** Serves one authenticated agent socket until it closes. */
    readonly attach: (input: {
      readonly environmentId: EnvironmentId;
      readonly slug: string;
      readonly socket: Socket.Socket;
    }) => Effect.Effect<void, never, Scope.Scope>;
    readonly isOnline: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    readonly findOnlineBySlug: (slug: string) => Effect.Effect<Option.Option<EnvironmentId>>;
    /** Closes the agent socket with `code`. `false` when the machine had no socket. */
    readonly kick: (environmentId: EnvironmentId, code: number) => Effect.Effect<boolean>;
    readonly requestHttp: (
      environmentId: EnvironmentId,
      request: HubTunnelHttpRequest,
    ) => Effect.Effect<
      HubTunnelHttpResponse,
      HubMachineOfflineError | HubTunnelBusyError | HubTunnelStreamError
    >;
    readonly openWebSocket: (
      environmentId: EnvironmentId,
      request: {
        readonly path: string;
        readonly headers: HubTunnelHeaders;
        readonly protocols: ReadonlyArray<string>;
      },
    ) => Effect.Effect<
      HubTunnelWebSocket,
      | HubMachineOfflineError
      | HubTunnelBusyError
      | HubTunnelStreamError
      | HubTunnelWebSocketRejectedError,
      Scope.Scope
    >;
  }
>()("@t3tools/hub/broker/AgentBroker") {}

type Head = {
  readonly status: number;
  readonly headers: HubTunnelHeaders;
  readonly hasBody: boolean;
};
type HttpEntry = {
  readonly _tag: "http";
  readonly id: number;
  readonly ended: Deferred.Deferred<void>;
  readonly head: Deferred.Deferred<Head, HubTunnelStreamError>;
  readonly body: Queue.Queue<Uint8Array, HubTunnelStreamError | Cause.Done>;
  readonly credit: Semaphore.Semaphore;
  unacked: number;
};
type WsEntry = {
  readonly _tag: "ws";
  readonly id: number;
  readonly ended: Deferred.Deferred<void>;
  readonly opened: Deferred.Deferred<
    string | null,
    HubTunnelStreamError | HubTunnelWebSocketRejectedError
  >;
  readonly incoming: Queue.Queue<HubTunnelWsMessage, HubTunnelStreamError | Cause.Done>;
};
type Entry = HttpEntry | WsEntry;
type Connection = {
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly writer: Socket.Writer;
  readonly scope: Scope.Scope;
  readonly kicked: Deferred.Deferred<number>;
  readonly streams: Map<number, Entry>;
  nextStreamId: number;
  lastPongAt: number;
};

const streamError = (c: Connection, entry: Entry, reason: HubTunnelStreamError["reason"]) =>
  new HubTunnelStreamError({ environmentId: c.environmentId, streamId: entry.id, reason });
const send = (c: Connection, entry: Entry, message: HubTunnelFrame | Uint8Array) =>
  c.writer
    .write(message instanceof Uint8Array ? message : encodeFrame(message))
    .pipe(Effect.mapError(() => streamError(c, entry, "disconnected")));

const register = <T extends Entry>(c: Connection, build: (id: number) => T) =>
  Effect.suspend(() => {
    if (c.streams.size >= HUB_TUNNEL_MAX_STREAMS) {
      return Effect.fail(new HubTunnelBusyError({ environmentId: c.environmentId }));
    }
    let id = c.nextStreamId;
    // At most HUB_TUNNEL_MAX_STREAMS ids are taken, so the wrap search ends within that many steps.
    while (c.streams.has(id)) id = id >= HUB_TUNNEL_MAX_STREAM_ID ? 1 : id + 1;
    c.nextStreamId = id >= HUB_TUNNEL_MAX_STREAM_ID ? 1 : id + 1;
    const entry = build(id);
    c.streams.set(id, entry);
    return Effect.succeed(entry);
  });

const forget = (c: Connection, entry: Entry) =>
  c.streams.get(entry.id) === entry && c.streams.delete(entry.id);
/** Safe to repeat: a completed deferred or a closed queue ignores it. */
const failEntry = (entry: Entry, error: HubTunnelStreamError) =>
  (entry._tag === "http"
    ? Deferred.fail(entry.head, error).pipe(Effect.andThen(Queue.fail(entry.body, error)))
    : Deferred.fail(entry.opened, error).pipe(Effect.andThen(Queue.fail(entry.incoming, error)))
  ).pipe(Effect.andThen(Deferred.succeed(entry.ended, undefined)));
const finish = (c: Connection, entry: Entry) =>
  Effect.suspend(() => {
    forget(c, entry);
    return Queue.end(entry._tag === "http" ? entry.body : entry.incoming);
  }).pipe(Effect.andThen(Deferred.succeed(entry.ended, undefined)));
const abort = (c: Connection, entry: Entry, reason: HubTunnelStreamError["reason"]) =>
  Effect.suspend(() =>
    !forget(c, entry)
      ? Effect.void
      : failEntry(entry, streamError(c, entry, reason)).pipe(
          Effect.andThen(
            send(c, entry, {
              type: "stream_error",
              streamId: entry.id,
              code: "aborted",
              message: reason,
            }),
          ),
          Effect.ignore,
        ),
  );

const deliver = (c: Connection, entry: WsEntry, message: HubTunnelWsMessage) =>
  Effect.suspend(() =>
    Queue.offerUnsafe(entry.incoming, message) ? Effect.void : abort(c, entry, "overflow"),
  );

// Per frame on a long-lived socket: the attach span covers it.
const onText = Effect.fnUntraced(function* (c: Connection, text: string) {
  const decoded = decodeFrame(text);
  if (Option.isNone(decoded)) return yield* new HubTunnelProtocolError({ frame: "text" });
  const frame = decoded.value;
  if (frame.type === "ping") {
    return yield* Effect.ignore(c.writer.write(encodeFrame({ type: "pong", t: frame.t })));
  }
  if (frame.type === "pong") {
    c.lastPongAt = yield* Clock.currentTimeMillis;
    return;
  }
  if (frame.type === "hello") return yield* new HubTunnelProtocolError({ frame: frame.type });
  const entry = c.streams.get(frame.streamId);
  // The hub can end a stream while a frame of it is in flight. The agent never opens one, so
  // its `http_req_start` and `ws_open` frames fall through to the protocol error.
  if (entry === undefined) return;
  if (frame.type === "stream_error") {
    forget(c, entry);
    return yield* failEntry(entry, streamError(c, entry, frame.code));
  }
  if (entry._tag === "http" && frame.type === "http_res_start") {
    yield* Deferred.succeed(entry.head, frame);
    return frame.hasBody ? undefined : yield* finish(c, entry);
  }
  if (entry._tag === "http" && frame.type === "body_end") return yield* finish(c, entry);
  if (entry._tag === "http" && frame.type === "credit") {
    const granted = Math.min(frame.chunks, entry.unacked);
    entry.unacked -= granted;
    return yield* Effect.asVoid(Semaphore.release(entry.credit, granted));
  }
  if (entry._tag === "ws" && frame.type === "ws_ack") {
    return yield* Effect.asVoid(Deferred.succeed(entry.opened, frame.protocol));
  }
  if (entry._tag === "ws" && frame.type === "ws_reject") {
    forget(c, entry);
    yield* Deferred.fail(
      entry.opened,
      new HubTunnelWebSocketRejectedError({ environmentId: c.environmentId, status: frame.status }),
    );
    return yield* failEntry(entry, streamError(c, entry, "aborted"));
  }
  if (entry._tag === "ws" && frame.type === "ws_text") return yield* deliver(c, entry, frame.data);
  if (entry._tag === "ws" && frame.type === "ws_close") {
    yield* deliver(c, entry, new Socket.CloseEvent(frame.code, frame.reason));
    return yield* finish(c, entry);
  }
  return yield* new HubTunnelProtocolError({ frame: frame.type });
});

const onBinary = Effect.fnUntraced(function* (c: Connection, message: Uint8Array) {
  const decoded = decodeHubTunnelBinary(message);
  if (decoded === undefined) return yield* new HubTunnelProtocolError({ frame: "binary" });
  const entry = c.streams.get(decoded.streamId);
  if (entry === undefined) return;
  if (entry._tag === "http" && decoded.kind === HubTunnelBinaryKind.httpBody) {
    // The queue holds HUB_TUNNEL_CREDIT_WINDOW chunks: a full queue means the agent ignored credit.
    return Queue.offerUnsafe(entry.body, decoded.payload)
      ? undefined
      : yield* abort(c, entry, "overflow");
  }
  if (entry._tag === "ws" && decoded.kind === HubTunnelBinaryKind.wsBinary) {
    return yield* deliver(c, entry, decoded.payload);
  }
  return yield* new HubTunnelProtocolError({ frame: "binary" });
});

const HELLO_TIMEOUT = "10 seconds";

// Both loops end with the socket: the reader fails on close, and the race stops the other one.
const readLoop = Effect.fnUntraced(
  function* (c: Connection, reader: Socket.Reader, first: ReadonlyArray<string | Uint8Array>) {
    let batch = first;
    while (true) {
      for (const message of batch) {
        yield* typeof message === "string" ? onText(c, message) : onBinary(c, message);
      }
      batch = yield* reader.pull;
    }
  },
  (effect) =>
    effect.pipe(
      Effect.catchTags({
        SocketError: () => Effect.undefined,
        HubTunnelProtocolError: () => Effect.succeed(HubTunnelCloseCode.protocolError),
      }),
    ),
);
const heartbeat = Effect.fnUntraced(function* (c: Connection) {
  while (true) {
    yield* Effect.sleep(HUB_TUNNEL_PING_INTERVAL_MS);
    const now = yield* Clock.currentTimeMillis;
    if (now - c.lastPongAt > HUB_TUNNEL_PONG_TIMEOUT_MS) return HubTunnelCloseCode.pongTimeout;
    yield* Effect.ignore(c.writer.write(encodeFrame({ type: "ping", t: now })));
  }
});
const detach = (connections: Map<EnvironmentId, Connection>, c: Connection) =>
  Effect.suspend(() => {
    if (connections.get(c.environmentId) === c) connections.delete(c.environmentId);
    const entries = [...c.streams.values()];
    c.streams.clear();
    return Effect.forEach(
      entries,
      (entry) => failEntry(entry, streamError(c, entry, "disconnected")),
      { discard: true },
    );
  });

const makeAttach = (connections: Map<EnvironmentId, Connection>) =>
  Effect.fn("AgentBroker.attach")(
    function* (input: Parameters<AgentBroker["Service"]["attach"]>[0]) {
      yield* Effect.annotateCurrentSpan({ environmentId: input.environmentId });
      const reader = yield* input.socket.reader;
      const writer = yield* input.socket.writer;
      const first = Option.getOrElse(
        yield* Effect.timeoutOption(reader.pull, HELLO_TIMEOUT),
        (): ReadonlyArray<string | Uint8Array> => [],
      );
      const hello = typeof first[0] === "string" ? decodeFrame(first[0]) : Option.none();
      if (
        Option.isNone(hello) ||
        hello.value.type !== "hello" ||
        hello.value.environmentId !== input.environmentId
      ) {
        return yield* writer.write(
          new Socket.CloseEvent(HubTunnelCloseCode.protocolError, "expected hello"),
        );
      }
      const c: Connection = {
        environmentId: input.environmentId,
        slug: input.slug,
        writer,
        scope: yield* Effect.scope,
        kicked: yield* Deferred.make<number>(),
        streams: new Map(),
        nextStreamId: 1,
        lastPongAt: yield* Clock.currentTimeMillis,
      };
      const previous = connections.get(input.environmentId);
      connections.set(input.environmentId, c);
      if (previous !== undefined) {
        yield* Deferred.succeed(previous.kicked, HubTunnelCloseCode.unlinked);
      }
      const code = yield* Effect.raceFirst(
        readLoop(c, reader, first.slice(1)),
        Effect.raceFirst(heartbeat(c), Deferred.await(c.kicked)),
      ).pipe(Effect.ensuring(detach(connections, c)));
      if (code !== undefined) yield* writer.write(new Socket.CloseEvent(code));
    },
    (effect) => Effect.ignore(effect),
  );

const RESPONSE_START_TIMEOUT = "2 minutes";

const sendChunks = Effect.fnUntraced(function* (
  c: Connection,
  entry: HttpEntry,
  chunk: Uint8Array,
) {
  // ceil(chunk.byteLength / HUB_TUNNEL_CHUNK_BYTES) steps, each after one credit.
  for (let offset = 0; offset < chunk.byteLength; offset += HUB_TUNNEL_CHUNK_BYTES) {
    yield* Semaphore.take(entry.credit, 1);
    entry.unacked += 1;
    const part = chunk.subarray(offset, offset + HUB_TUNNEL_CHUNK_BYTES);
    yield* send(c, entry, encodeHubTunnelBinary(entry.id, HubTunnelBinaryKind.httpBody, part));
  }
});
const upload = Effect.fnUntraced(
  function* (c: Connection, entry: HttpEntry, body: HubTunnelHttpRequest["body"]) {
    if (body === undefined) return;
    yield* Stream.runForEach(body, (chunk) => sendChunks(c, entry, chunk));
    yield* send(c, entry, { type: "body_end", streamId: entry.id });
  },
  (effect, c, entry) => effect.pipe(Effect.catch(() => abort(c, entry, "aborted"))),
);

const makeRequestHttp = (connections: Map<EnvironmentId, Connection>) =>
  Effect.fn("AgentBroker.requestHttp")(function* (
    environmentId: EnvironmentId,
    request: HubTunnelHttpRequest,
  ) {
    const c = connections.get(environmentId);
    if (c === undefined) return yield* new HubMachineOfflineError({ environmentId });
    const body = yield* Queue.bounded<Uint8Array, HubTunnelStreamError | Cause.Done>(
      HUB_TUNNEL_CREDIT_WINDOW,
    );
    const entry = yield* register(c, (id): HttpEntry => ({
      _tag: "http",
      id,
      ended: Deferred.makeUnsafe(),
      head: Deferred.makeUnsafe(),
      body,
      credit: Semaphore.makeUnsafe(HUB_TUNNEL_CREDIT_WINDOW),
      unacked: 0,
    }));
    yield* Effect.annotateCurrentSpan({ environmentId, streamId: entry.id });
    const head = yield* Effect.gen(function* () {
      const { method, path, headers } = request;
      const hasBody = request.body !== undefined;
      yield* send(c, entry, {
        type: "http_req_start",
        streamId: entry.id,
        method,
        path,
        headers,
        hasBody,
      });
      const bodySent = yield* Deferred.make<void>();
      yield* upload(c, entry, request.body).pipe(
        Effect.ensuring(Deferred.succeed(bodySent, undefined)),
        Effect.raceFirst(Deferred.await(entry.ended)),
        Effect.forkIn(c.scope),
      );
      const timedOut = Deferred.await(bodySent).pipe(
        Effect.andThen(Effect.sleep(RESPONSE_START_TIMEOUT)),
        Effect.andThen(Effect.fail(streamError(c, entry, "timeout"))),
      );
      return yield* Effect.raceFirst(Deferred.await(entry.head), timedOut);
    }).pipe(Effect.onError(() => abort(c, entry, "aborted")));
    if (!head.hasBody) return { status: head.status, headers: head.headers, body: undefined };
    const grantCredit = Effect.suspend(() =>
      c.streams.get(entry.id) === entry
        ? send(c, entry, { type: "credit", streamId: entry.id, chunks: 1 })
        : Effect.void,
    );
    const responseBody = Stream.fromQueue(body).pipe(
      Stream.tap(() => grantCredit),
      Stream.ensuring(abort(c, entry, "aborted")),
    );
    return { status: head.status, headers: head.headers, body: responseBody };
  });

const WS_OPEN_TIMEOUT = "15 seconds";
const WS_INCOMING_MESSAGES = 256;

const makeOpenWebSocket = (connections: Map<EnvironmentId, Connection>) =>
  Effect.fn("AgentBroker.openWebSocket")(function* (
    environmentId: EnvironmentId,
    request: Parameters<AgentBroker["Service"]["openWebSocket"]>[1],
  ) {
    const c = connections.get(environmentId);
    if (c === undefined) return yield* new HubMachineOfflineError({ environmentId });
    const incoming = yield* Queue.bounded<HubTunnelWsMessage, HubTunnelStreamError | Cause.Done>(
      WS_INCOMING_MESSAGES,
    );
    const entry = yield* register(c, (id): WsEntry => ({
      _tag: "ws",
      id,
      ended: Deferred.makeUnsafe(),
      opened: Deferred.makeUnsafe(),
      incoming,
    }));
    yield* Effect.annotateCurrentSpan({ environmentId, streamId: entry.id });
    const close = (code: number, reason: string) =>
      Effect.suspend(() =>
        !forget(c, entry)
          ? Effect.void
          : Effect.ignore(
              send(c, entry, { type: "ws_close", streamId: entry.id, code, reason }),
            ).pipe(
              Effect.andThen(Queue.end(incoming)),
              Effect.andThen(Deferred.succeed(entry.ended, undefined)),
            ),
      );
    yield* Effect.addFinalizer(() => close(1001, "client gone"));
    yield* send(c, entry, { type: "ws_open", streamId: entry.id, ...request });
    const protocol = yield* Deferred.await(entry.opened).pipe(
      Effect.timeoutOrElse({
        duration: WS_OPEN_TIMEOUT,
        orElse: () => Effect.fail(streamError(c, entry, "timeout")),
      }),
    );
    const socket: HubTunnelWebSocket = {
      protocol,
      incoming: Stream.fromQueue(incoming),
      send: (message) => {
        if (typeof message === "string") {
          return send(c, entry, { type: "ws_text", streamId: entry.id, data: message });
        }
        if (message.byteLength > HUB_TUNNEL_CHUNK_BYTES) {
          return Effect.fail(streamError(c, entry, "too_large"));
        }
        return send(
          c,
          entry,
          encodeHubTunnelBinary(entry.id, HubTunnelBinaryKind.wsBinary, message),
        );
      },
      close,
    };
    return socket;
  });

const makeKick = (connections: Map<EnvironmentId, Connection>) =>
  Effect.fn("AgentBroker.kick")(function* (environmentId: EnvironmentId, code: number) {
    const c = connections.get(environmentId);
    if (c === undefined) return false;
    // Presence ends now, before the socket finishes closing.
    connections.delete(environmentId);
    return yield* Deferred.succeed(c.kicked, code);
  });

export const layer = Layer.sync(AgentBroker, () => {
  const connections = new Map<EnvironmentId, Connection>();
  return AgentBroker.of({
    attach: makeAttach(connections),
    isOnline: Effect.fn("AgentBroker.isOnline")((environmentId) =>
      Effect.sync(() => connections.has(environmentId)),
    ),
    findOnlineBySlug: Effect.fn("AgentBroker.findOnlineBySlug")((slug) =>
      Effect.sync(() => {
        // One record per online machine of the 1 owner.
        for (const c of connections.values()) {
          if (c.slug === slug) return Option.some(c.environmentId);
        }
        return Option.none<EnvironmentId>();
      }),
    ),
    kick: makeKick(connections),
    requestHttp: makeRequestHttp(connections),
    openWebSocket: makeOpenWebSocket(connections),
  });
});

const BEARER = /^Bearer ([A-Za-z0-9._~+/=-]{16,512})$/;

const agentSocketHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("Upgrade Required", { status: 426 });
  }
  const machines = yield* HubMachines.HubMachines;
  const broker = yield* AgentBroker;
  const token = BEARER.exec(request.headers.authorization ?? "")?.[1];
  const lookup =
    token === undefined
      ? undefined
      : yield* Effect.result(machines.findByConnectorTokenHash(sha256Utf8(token)));
  return yield* Effect.gen(function* () {
    const socket = yield* request.upgrade;
    const closeWith = (code: number, reason: string) =>
      // Effect sends the 101 response when the reader is acquired.
      Effect.andThen(socket.reader, socket.writer).pipe(
        Effect.flatMap((writer) => writer.write(new Socket.CloseEvent(code, reason))),
      );
    if (lookup?._tag === "Failure") {
      yield* Effect.logWarning("hub machine lookup failed", { cause: lookup.failure });
      return yield* closeWith(HubTunnelCloseCode.storeUnavailable, "store unavailable");
    }
    if (lookup === undefined || Option.isNone(lookup.success)) {
      return yield* closeWith(HubTunnelCloseCode.badToken, "bad connector token");
    }
    const { environmentId, slug } = lookup.success.value;
    yield* broker.attach({ environmentId, slug, socket });
  }).pipe(
    Effect.scoped,
    Effect.as(HttpServerResponse.empty()),
    Effect.catchTags({
      HttpServerError: () =>
        Effect.succeed(HttpServerResponse.text("Bad Request", { status: 400 })),
      SocketError: () => Effect.succeed(HttpServerResponse.empty()),
    }),
  );
});

export const routeLayer = HttpRouter.add("GET", HUB_TUNNEL_AGENT_PATH, agentSocketHandler);
