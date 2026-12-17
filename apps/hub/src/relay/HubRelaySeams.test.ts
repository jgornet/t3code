import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as HostRequests from "t3code-relay/src/environments/HostRequests.ts";

import * as HubRelaySeams from "./HubRelaySeams.ts";

const LIMIT = HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT;

describe("HubRelaySeams", () => {
  it.effect("limits each key to the relay rule in a fixed window", () =>
    Effect.gen(function* () {
      const limiter = yield* HostRequests.HostRequestRateLimiter;
      for (let attempt = 0; attempt < LIMIT.limit; attempt++) {
        expect(yield* limiter.allowCreate("203.0.113.7")).toBe(true);
      }
      expect(yield* limiter.allowCreate("203.0.113.7")).toBe(false);
      expect(yield* limiter.allowCreate("203.0.113.8")).toBe(true);
      yield* TestClock.adjust(`${LIMIT.periodSeconds} seconds`);
      expect(yield* limiter.allowCreate("203.0.113.7")).toBe(true);
    }).pipe(Effect.provide(HubRelaySeams.layerHostRequestRateLimiter)),
  );

  it.effect("refuses new keys while 10,000 windows are open, and frees them when they end", () =>
    Effect.gen(function* () {
      const limiter = yield* HostRequests.HostRequestRateLimiter;
      for (let key = 0; key < 10_000; key++) yield* limiter.allowCreate(`key-${key}`);
      expect(yield* limiter.allowCreate("one-more")).toBe(false);
      expect(yield* limiter.allowCreate("key-0")).toBe(true);
      yield* TestClock.adjust(`${LIMIT.periodSeconds} seconds`);
      expect(yield* limiter.allowCreate("one-more")).toBe(true);
    }).pipe(Effect.provide(HubRelaySeams.layerHostRequestRateLimiter)),
  );
});
