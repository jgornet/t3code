import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";

export const HUB_TUNNEL_PROTOCOL = 1;
export const HUB_TUNNEL_CHUNK_BYTES = 65_536;
export const HUB_TUNNEL_CREDIT_WINDOW = 8;
export const HUB_TUNNEL_MAX_STREAMS = 256;
export const HUB_TUNNEL_MAX_HEADER_BYTES = 65_536;
export const HUB_TUNNEL_MAX_STREAM_ID = 0xffff_ffff;
export const HUB_TUNNEL_PING_INTERVAL_MS = 20_000;
export const HUB_TUNNEL_PONG_TIMEOUT_MS = 45_000;
export const HUB_TUNNEL_AGENT_PATH = "/api/hub/agent/ws";
/** Only the connector sets it, on loopback calls. The hub removes it from every client request. */
export const HUB_TUNNEL_MARKER_HEADER = "x-t3-hub-marker";

export const HubTunnelCloseCode = {
  shutdown: 1001,
  protocolError: 1002,
  unlinked: 1008,
  storeUnavailable: 1011,
  badToken: 4401,
  pongTimeout: 4408,
} as const;

export const HubTunnelBinaryKind = { httpBody: 0, wsBinary: 1 } as const;
export type HubTunnelBinaryKind = (typeof HubTunnelBinaryKind)[keyof typeof HubTunnelBinaryKind];

const BINARY_HEADER_BYTES = 5;

/** 4-byte big-endian stream id, 1 kind byte, then the payload. Throws `RangeError` on bad input. */
export function encodeHubTunnelBinary(
  streamId: number,
  kind: HubTunnelBinaryKind,
  payload: Uint8Array,
): Uint8Array {
  if (payload.byteLength > HUB_TUNNEL_CHUNK_BYTES) throw new RangeError("Tunnel chunk too large");
  const message = new Uint8Array(BINARY_HEADER_BYTES + payload.byteLength);
  new DataView(message.buffer).setUint32(0, streamId, false);
  message[4] = kind;
  message.set(payload, BINARY_HEADER_BYTES);
  return message;
}

/** `undefined` for a message that breaks the format; the receiver closes with `protocolError`. */
export function decodeHubTunnelBinary(message: Uint8Array) {
  if (message.byteLength < BINARY_HEADER_BYTES) return undefined;
  if (message.byteLength > BINARY_HEADER_BYTES + HUB_TUNNEL_CHUNK_BYTES) return undefined;
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  const streamId = view.getUint32(0, false);
  const kind = view.getUint8(4);
  if (
    streamId === 0 ||
    (kind !== HubTunnelBinaryKind.httpBody && kind !== HubTunnelBinaryKind.wsBinary)
  ) {
    return undefined;
  }
  return {
    streamId,
    kind: kind as HubTunnelBinaryKind,
    payload: message.subarray(BINARY_HEADER_BYTES),
  };
}

export const hubTunnelHeaderBytes = (headers: ReadonlyArray<readonly [string, string]>): number =>
  headers.reduce((total, [name, value]) => total + name.length + value.length + 4, 0);

const StreamId = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: HUB_TUNNEL_MAX_STREAM_ID }),
);
const HeaderList = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));
const Stream = { streamId: StreamId };

export const HubTunnelStreamErrorCode = Schema.Literals([
  "aborted",
  "loopback_failed",
  "too_large",
]);
export type HubTunnelStreamErrorCode = typeof HubTunnelStreamErrorCode.Type;

export const HubTunnelFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    protocol: Schema.Literal(HUB_TUNNEL_PROTOCOL),
    environmentId: EnvironmentId,
  }),
  Schema.Struct({ type: Schema.Literal("ping"), t: Schema.Finite }),
  Schema.Struct({ type: Schema.Literal("pong"), t: Schema.Finite }),
  /** `path` has no `/m/<slug>` prefix and keeps the query. Only the hub opens streams. */
  Schema.Struct({
    type: Schema.Literal("http_req_start"),
    ...Stream,
    method: Schema.String,
    path: Schema.String,
    headers: HeaderList,
    hasBody: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("http_res_start"),
    ...Stream,
    status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    headers: HeaderList,
    hasBody: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("body_end"), ...Stream }),
  Schema.Struct({
    type: Schema.Literal("credit"),
    ...Stream,
    chunks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: HUB_TUNNEL_CREDIT_WINDOW })),
  }),
  Schema.Struct({
    type: Schema.Literal("stream_error"),
    ...Stream,
    code: HubTunnelStreamErrorCode,
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("ws_open"),
    ...Stream,
    path: Schema.String,
    headers: HeaderList,
    protocols: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("ws_ack"),
    ...Stream,
    protocol: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("ws_reject"), ...Stream, status: Schema.Int }),
  Schema.Struct({ type: Schema.Literal("ws_text"), ...Stream, data: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("ws_close"),
    ...Stream,
    code: Schema.Int,
    reason: Schema.String,
  }),
]);
export type HubTunnelFrame = typeof HubTunnelFrame.Type;
export const HubTunnelFrameJson = Schema.fromJsonString(HubTunnelFrame);
