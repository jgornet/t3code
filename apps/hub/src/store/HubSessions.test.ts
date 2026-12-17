import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";

import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import * as HubSessions from "./HubSessions.ts";
import { sha256Utf8 } from "./schema.ts";

const owner = { googleSub: "google-sub-1", email: "owner@example.test" };

const makeSessions = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
  const sessions = yield* HubSessions.HubSessions.pipe(
    Effect.provide(
      HubSessions.layer.pipe(
        Layer.provide(hubDb.layer),
        Layer.provide(SecureRandom.layerWebCrypto),
      ),
    ),
  );
  return { sessions, pg: hubDb.pg };
});

describe("HubSessions", () => {
  it.effect("stores only the token digest and authenticates the token until it is revoked", () =>
    Effect.gen(function* () {
      const { sessions, pg } = yield* makeSessions;
      const refreshToken = yield* sessions.create(owner);

      const stored = yield* Effect.promise(() =>
        pg.query<{ digest: string; life: string }>(
          `SELECT encode(refresh_token_sha256, 'hex') AS digest,
                  (expires_at - created_at)::text AS life
             FROM hub_sessions`,
        ),
      );
      expect(stored.rows).toEqual([
        { digest: Hex.encode(sha256Utf8(refreshToken)), life: "90 days" },
      ]);
      expect(yield* sessions.authenticate(refreshToken)).toEqual(owner);
      expect(yield* sessions.authenticate(`${refreshToken}x`)).toBeNull();
      expect(yield* sessions.hasActiveSession(owner.googleSub)).toBe(true);

      yield* sessions.revoke(refreshToken);
      expect(yield* sessions.authenticate(refreshToken)).toBeNull();
      expect(yield* sessions.hasActiveSession(owner.googleSub)).toBe(false);
      expect(yield* sessions.pruneExpired).toBe(1);
    }),
  );

  it.effect("refuses an expired token and prunes only dead sessions", () =>
    Effect.gen(function* () {
      const { sessions, pg } = yield* makeSessions;
      const expired = yield* sessions.create(owner);
      const live = yield* sessions.create({ ...owner, googleSub: "google-sub-2" });
      yield* Effect.promise(() =>
        pg.query(
          `UPDATE hub_sessions SET expires_at = now() - interval '1 second'
            WHERE refresh_token_sha256 = decode($1, 'hex')`,
          [Hex.encode(sha256Utf8(expired))],
        ),
      );

      expect(yield* sessions.authenticate(expired)).toBeNull();
      expect(yield* sessions.hasActiveSession(owner.googleSub)).toBe(false);
      expect(yield* sessions.pruneExpired).toBe(1);
      expect(yield* sessions.authenticate(live)).toEqual({
        googleSub: "google-sub-2",
        email: owner.email,
      });
    }),
  );
});
