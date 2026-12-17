import { HUB_TUNNEL_CHUNK_BYTES, HUB_TUNNEL_MAX_HEADER_BYTES } from "@t3tools/contracts/hubTunnel";
import { describe, expect, it } from "vite-plus/test";

import {
  agentSocketUrl,
  hubResponseHeaders,
  loopbackHeaders,
  reconnectDelayMillis,
  tunnelChunks,
} from "./HubAgentConnector.ts";
import { hasHubTunnelMarker } from "./HubTunnelMarker.ts";

describe("HubAgentConnector frames", () => {
  it.each([
    { hubUrl: "https://t3.example.com", url: "wss://t3.example.com/api/hub/agent/ws" },
    { hubUrl: "https://t3.example.com:8443/", url: "wss://t3.example.com:8443/api/hub/agent/ws" },
    { hubUrl: "http://t3.example.com", url: null },
    { hubUrl: "https://t3.example.com/m/hal", url: null },
  ])("dials $url for $hubUrl", ({ hubUrl, url }) => {
    expect(agentSocketUrl(hubUrl)).toBe(url);
  });

  it("calls loopback with the hub's host and only this process's marker", () => {
    const headers = loopbackHeaders([
      ["Host", "t3.example.com"],
      ["X-Forwarded-Prefix", "/m/hal"],
      ["x-t3-hub-marker", "forged"],
      ["connection", "keep-alive"],
      ["content-length", "12"],
      ["sec-websocket-key", "abc"],
      ["accept", "text/plain"],
      ["accept", "application/json"],
    ]);
    expect(headers).toMatchObject({
      host: "t3.example.com",
      "x-forwarded-prefix": "/m/hal",
      accept: "text/plain, application/json",
    });
    expect(Object.keys(headers)).not.toEqual(
      expect.arrayContaining(["connection", "content-length", "sec-websocket-key"]),
    );
    expect(headers["x-t3-hub-marker"]).not.toBe("forged");
    expect(hasHubTunnelMarker(headers)).toBe(true);
  });

  it("drops hop-by-hop response headers and refuses heads past the frame limit", () => {
    expect(
      hubResponseHeaders({ "content-type": "text/plain", "transfer-encoding": "chunked" }),
    ).toEqual([["content-type", "text/plain"]]);
    expect(hubResponseHeaders({ "x-big": "x".repeat(HUB_TUNNEL_MAX_HEADER_BYTES) })).toBeNull();
  });

  it("splits a body into tunnel chunks", () => {
    const chunks = tunnelChunks(new Uint8Array(HUB_TUNNEL_CHUNK_BYTES * 2 + 1));
    expect(chunks.map((chunk) => chunk.byteLength)).toEqual([
      HUB_TUNNEL_CHUNK_BYTES,
      HUB_TUNNEL_CHUNK_BYTES,
      1,
    ]);
  });

  it.each([
    { failures: 0, unit: 0, delay: 500 },
    { failures: 0, unit: 0.999, delay: 1_000 },
    { failures: 1, unit: 0, delay: 1_000 },
    { failures: 4, unit: 0.5, delay: 12_000 },
    { failures: 50, unit: 0, delay: 15_000 },
    { failures: 50, unit: 0.999, delay: 29_985 },
  ])("waits $delay ms after $failures failures", ({ failures, unit, delay }) => {
    expect(reconnectDelayMillis(failures, unit)).toBe(delay);
  });
});
