import type { EnvironmentId } from "@t3tools/contracts";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as RelayDb from "t3code-relay/src/db.ts";
import { relayHostRequests } from "t3code-relay/src/persistence/schema.ts";

import { fallbackHubSlug, slugFromHostName } from "./hubSlug.ts";
import { digestSql, hubMachines as t } from "./schema.ts";

export interface HubMachine {
  readonly environmentId: EnvironmentId;
  readonly userId: string;
  readonly slug: string;
}

export class HubMachinePersistenceError extends Schema.TaggedError<HubMachinePersistenceError>()(
  "HubMachinePersistenceError",
  { operation: Schema.Literals(["find", "assign", "remove"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Hub machine ${this.operation} failed`;
  }
}

type Fails<A> = Effect.Effect<A, HubMachinePersistenceError>;
type MachineKey = { readonly userId: string; readonly environmentId: EnvironmentId };
export class HubMachines extends Context.Service<
  HubMachines,
  {
    /** Keyed by the raw SHA-256 digest of the UTF-8 connector token. */
    readonly findByConnectorTokenHash: (hash: Uint8Array) => Fails<Option.Option<HubMachine>>;
    readonly findBySlug: (slug: string) => Fails<Option.Option<HubMachine>>;
    readonly findByEnvironment: (environmentId: EnvironmentId) => Fails<Option.Option<HubMachine>>;
    /**
     * Binds the environment to a slug and a new token digest (decision 55). `replaced` is
     * the machine of the same user that lost the slug. Its agent socket must be kicked.
     */
    readonly assign: (input: MachineKey & { readonly connectorTokenSha256: Uint8Array }) => Fails<{
      readonly machine: HubMachine;
      readonly replaced: Option.Option<HubMachine>;
    }>;
    readonly remove: (input: MachineKey) => Fails<Option.Option<HubMachine>>;
  }
>()("@t3tools/hub/store/HubMachines") {}

const columns = { environmentId: t.environmentId, userId: t.userId, slug: t.slug };
const persistence =
  (operation: HubMachinePersistenceError["operation"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new HubMachinePersistenceError({ operation, cause })));

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const findOne = (where: SQL | undefined) =>
    db
      .select(columns)
      .from(t)
      .where(where)
      .limit(1)
      .pipe(Effect.map(([row]) => Option.fromNullishOr(row)));

  // `HostRequests.link` marks the request `linked` before it calls the linker, so both states count.
  const derivedSlug = Effect.fnUntraced(function* (input: MachineKey) {
    const [request] = yield* db
      .select({ reported: relayHostRequests.reportedJson })
      .from(relayHostRequests)
      .where(
        and(
          eq(relayHostRequests.environmentId, input.environmentId),
          eq(relayHostRequests.approverUserId, input.userId),
          inArray(relayHostRequests.status, ["approved", "linked"]),
        ),
      )
      .orderBy(desc(relayHostRequests.decidedAt))
      .limit(1);
    return (
      (request ? slugFromHostName(request.reported.hostName) : null) ??
      fallbackHubSlug(input.environmentId)
    );
  });

  const assign: HubMachines["Service"]["assign"] = Effect.fn("HubMachines.assign")(
    function* (input) {
      const tokenDigest = digestSql(input.connectorTokenSha256);
      return yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            yield* db.execute(sql`select pg_advisory_xact_lock(3, hashtext('hub_machines'))`);
            const existing = yield* findOne(eq(t.environmentId, input.environmentId));
            if (Option.isSome(existing)) {
              yield* db
                .update(t)
                .set({
                  userId: input.userId,
                  connectorTokenSha256: tokenDigest,
                  updatedAt: sql`now()`,
                })
                .where(eq(t.environmentId, input.environmentId));
              return {
                machine: { ...existing.value, userId: input.userId },
                replaced: Option.none<HubMachine>(),
              };
            }
            let slug = yield* derivedSlug(input);
            const holder = yield* findOne(eq(t.slug, slug));
            const replaced = Option.filter(holder, (machine) => machine.userId === input.userId);
            if (Option.isSome(replaced)) {
              yield* db.delete(t).where(eq(t.environmentId, replaced.value.environmentId));
            } else if (Option.isSome(holder)) {
              slug = fallbackHubSlug(input.environmentId);
            }
            yield* db.insert(t).values({
              environmentId: input.environmentId,
              userId: input.userId,
              slug,
              connectorTokenSha256: tokenDigest,
              createdAt: sql`now()`,
              updatedAt: sql`now()`,
            });
            return {
              machine: { environmentId: input.environmentId, userId: input.userId, slug },
              replaced,
            };
          }),
        )
        .pipe(persistence("assign"));
    },
  );

  return HubMachines.of({
    findByConnectorTokenHash: Effect.fn("HubMachines.findByConnectorTokenHash")(function* (hash) {
      return yield* findOne(eq(t.connectorTokenSha256, digestSql(hash))).pipe(persistence("find"));
    }),
    findBySlug: Effect.fn("HubMachines.findBySlug")(function* (slug) {
      return yield* findOne(eq(t.slug, slug)).pipe(persistence("find"));
    }),
    findByEnvironment: Effect.fn("HubMachines.findByEnvironment")(function* (environmentId) {
      return yield* findOne(eq(t.environmentId, environmentId)).pipe(persistence("find"));
    }),
    assign,
    remove: Effect.fn("HubMachines.remove")(function* (input) {
      const [row] = yield* db
        .delete(t)
        .where(and(eq(t.environmentId, input.environmentId), eq(t.userId, input.userId)))
        .returning(columns)
        .pipe(persistence("remove"));
      return Option.fromNullishOr(row);
    }),
  });
});

export const layer = Layer.effect(HubMachines, make);
