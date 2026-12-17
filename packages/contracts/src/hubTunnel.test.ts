import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  decodeHubTunnelBinary,
  encodeHubTunnelBinary,
  HUB_TUNNEL_CHUNK_BYTES,
  HUB_TUNNEL_PROTOCOL,
  HubTunnelBinaryKind,
  HubTunnelFrameJson,
} from "./hubTunnel.ts";

const decodeFrame = Schema.decodeUnknownOption(HubTunnelFrameJson);

describe("hubTunnel binary header", () => {
  it("round-trips the stream id, the kind and a full 64 KiB payload", () => {
    const payload = new Uint8Array(HUB_TUNNEL_CHUNK_BYTES).fill(7);
    const message = encodeHubTunnelBinary(0xffff_fffe, HubTunnelBinaryKind.wsBinary, payload);
    expect(Array.from(message.subarray(0, 5))).toEqual([0xff, 0xff, 0xff, 0xfe, 1]);
    // A view into a larger buffer, as a socket delivers it.
    const framed = new Uint8Array(message.byteLength + 3);
    framed.set(message, 3);
    const decoded = decodeHubTunnelBinary(framed.subarray(3));
    expect(decoded?.streamId).toBe(0xffff_fffe);
    expect(decoded?.kind).toBe(HubTunnelBinaryKind.wsBinary);
    expect(decoded?.payload).toEqual(payload);
  });

  it("refuses a message that breaks the format", () => {
    const valid = encodeHubTunnelBinary(1, HubTunnelBinaryKind.httpBody, new Uint8Array([1]));
    const badKind = valid.slice();
    badKind[4] = 2;
    const tooLong = new Uint8Array(5 + HUB_TUNNEL_CHUNK_BYTES + 1);
    tooLong[3] = 1;
    for (const message of [
      new Uint8Array(4),
      encodeHubTunnelBinary(0, HubTunnelBinaryKind.httpBody, new Uint8Array()),
      badKind,
      tooLong,
    ]) {
      expect(decodeHubTunnelBinary(message)).toBeUndefined();
    }
    expect(() =>
      encodeHubTunnelBinary(
        1,
        HubTunnelBinaryKind.httpBody,
        new Uint8Array(HUB_TUNNEL_CHUNK_BYTES + 1),
      ),
    ).toThrow(RangeError);
  });
});

describe("HubTunnelFrameJson", () => {
  it("decodes the frames of the protocol and refuses frames outside it", () => {
    expect(
      decodeFrame(
        JSON.stringify({ type: "hello", protocol: HUB_TUNNEL_PROTOCOL, environmentId: "env-a" }),
      ),
    ).toEqual(
      Option.some({ type: "hello", protocol: HUB_TUNNEL_PROTOCOL, environmentId: "env-a" }),
    );
    expect(decodeFrame(JSON.stringify({ type: "ws_ack", streamId: 3, protocol: null }))).toEqual(
      Option.some({ type: "ws_ack", streamId: 3, protocol: null }),
    );
    for (const frame of [
      { type: "hello", protocol: 2, environmentId: "env-a" },
      { type: "credit", streamId: 1, chunks: 9 },
      { type: "credit", streamId: 1, chunks: 0 },
      { type: "body_end", streamId: 0 },
      { type: "body_end", streamId: 0x1_0000_0000 },
      { type: "stream_error", streamId: 1, code: "overflow", message: "" },
      { type: "http_res_start", streamId: 1, status: 600, headers: [], hasBody: false },
      { type: "http_req_start", streamId: 1, method: "GET", path: "/", headers: [["a"]] },
      { type: "unknown" },
    ]) {
      expect(decodeFrame(JSON.stringify(frame))).toEqual(Option.none());
    }
    expect(decodeFrame("{not json")).toEqual(Option.none());
  });
});
