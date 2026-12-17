import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { makeHubServer } from "../testkit/HubTestServer.ts";

// The SPA fallback answers only a request that accepts HTML, as a browser navigation does.
const HTML = { accept: "text/html" };

describe("server", () => {
  it.live("serves the relay, the hub routes and the web bundle, each with noindex", () =>
    Effect.gen(function* () {
      const hub = yield* makeHubServer;
      const cases = [
        [HttpClientRequest.get("/health"), 200],
        [HttpClientRequest.get("/v1/no-such-route"), 404],
        [HttpClientRequest.post("/api/hub/auth/token"), 401],
        [HttpClientRequest.get("/m/hal/api/things"), 503],
        // No route serves these, and the SPA fallback must not answer them.
        [HttpClientRequest.get("/api/no-such-route", HTML), 404],
        [HttpClientRequest.get("/.well-known/openid-configuration", HTML), 404],
        [HttpClientRequest.get("/"), 200],
        [HttpClientRequest.get("/settings/hub", HTML), 200],
      ] as const;
      for (const [request, status] of cases) {
        const response = yield* hub.call(request);
        expect({ url: request.url, status: response.status }).toEqual({ url: request.url, status });
        expect(response.headers["x-robots-tag"]).toBe("noindex");
      }
      const spa = yield* hub.call(HttpClientRequest.get("/settings/hub", HTML));
      expect(yield* Effect.orDie(spa.text)).toContain("<title>t3</title>");
      const machine = yield* hub.call(HttpClientRequest.get("/m/hal/api/things"));
      expect(yield* Effect.orDie(machine.json)).toEqual({ code: "machine_offline" });
    }).pipe(Effect.scoped),
  );

  it.live("keys the host-request limit on X-Real-IP, not on a client cf-connecting-ip", () =>
    Effect.gen(function* () {
      const hub = yield* makeHubServer;
      const create = (realIp: string, forgedIp: string) =>
        hub.call(
          HttpClientRequest.post("/v1/host-requests").pipe(
            HttpClientRequest.setHeaders({ "x-real-ip": realIp, "cf-connecting-ip": forgedIp }),
            HttpClientRequest.bodyJsonUnsafe({ proof: "not-a-proof" }),
          ),
        );
      for (let attempt = 0; attempt < 20; attempt++) {
        expect((yield* create("203.0.113.7", `198.51.100.${attempt}`)).status).not.toBe(429);
      }
      const limited = yield* create("203.0.113.7", "198.51.100.99");
      expect(limited.status).toBe(429);
      expect(limited.headers["retry-after"]).toBe("60");
      expect((yield* create("203.0.113.8", "198.51.100.99")).status).not.toBe(429);
    }).pipe(Effect.scoped),
  );
});
