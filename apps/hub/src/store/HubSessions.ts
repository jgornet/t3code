import { and, eq, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as RelayDb from "t3code-relay/src/db.ts";

import { digestSql, hubSessions as t, sha256Utf8 } from "./schema.ts";

export class HubSessionPersistenceError extends Schema.TaggedError<HubSessionPersistenceError>()(
  "HubSessionPersistenceError",
  {
    operation: Schema.Literals(["create", "authenticate", "revoke", "has-active", "prune"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Hub session ${this.operation} failed`;
  }
}

type Fails<A> = Effect.Effect<A, HubSessionPersistenceError>;
export interface HubOwner {
  readonly googleSub: string;
  readonly email: string;
}
export class HubSessions extends Context.Service<
  HubSessions,
  {
    /** Returns a new refresh token. Only its digest is stored. */
    readonly create: (owner: HubOwner) => Fails<string>;
    /** The owner of a live, unrevoked token. Null for every other token. */
    readonly authenticate: (refreshToken: string) => Fails<HubOwner | null>;
    readonly revoke: (refreshToken: string) => Fails<void>;
    readonly hasActiveSession: (googleSub: string) => Fails<boolean>;
    readonly pruneExpired: Fails<number>;
  }
>()("@t3tools/hub/store/HubSessions") {}

const persistence =
  (operation: HubSessionPersistenceError["operation"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new HubSessionPersistenceError({ operation, cause })));
const live = and(isNull(t.revokedAt), gt(t.expiresAt, sql`now()`));
const byToken = (refreshToken: string) =>
  eq(t.refreshTokenSha256, digestSql(sha256Utf8(refreshToken)));

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const random = yield* SecureRandom.SecureRandom;
  return HubSessions.of({
    create: Effect.fn("HubSessions.create")(function* ({ googleSub, email }) {
      const refreshToken = Base64Url.encode(yield* random.randomBytes(32));
      yield* db
        .insert(t)
        .values({
          id: yield* random.uuidV4(),
          googleSub,
          email,
          refreshTokenSha256: digestSql(sha256Utf8(refreshToken)),
          createdAt: sql`now()`,
          lastUsedAt: sql`now()`,
          expiresAt: sql`now() + interval '90 days'`,
        })
        .pipe(persistence("create"));
      return refreshToken;
    }),
    authenticate: Effect.fn("HubSessions.authenticate")(function* (refreshToken) {
      const [row] = yield* db
        .update(t)
        .set({ lastUsedAt: sql`now()` })
        .where(and(byToken(refreshToken), live))
        .returning({ googleSub: t.googleSub, email: t.email })
        .pipe(persistence("authenticate"));
      return row ?? null;
    }),
    revoke: Effect.fn("HubSessions.revoke")(function* (refreshToken) {
      yield* db
        .update(t)
        .set({ revokedAt: sql`now()` })
        .where(and(byToken(refreshToken), isNull(t.revokedAt)))
        .pipe(persistence("revoke"));
    }),
    hasActiveSession: Effect.fn("HubSessions.hasActiveSession")(function* (googleSub) {
      const rows = yield* db
        .select({ id: t.id })
        .from(t)
        .where(and(eq(t.googleSub, googleSub), live))
        .limit(1)
        .pipe(persistence("has-active"));
      return rows.length > 0;
    }),
    pruneExpired: db
      .delete(t)
      .where(or(lt(t.expiresAt, sql`now()`), isNotNull(t.revokedAt)))
      .returning({ id: t.id })
      .pipe(
        Effect.map((rows) => rows.length),
        persistence("prune"),
        Effect.withSpan("HubSessions.pruneExpired"),
      ),
  });
});

export const layer = Layer.effect(HubSessions, make);
