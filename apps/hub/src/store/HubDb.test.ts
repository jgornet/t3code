import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { PGlite } from "@electric-sql/pglite";
import * as Effect from "effect/Effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlConnection from "effect/sql/SqlConnection";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import * as HubDb from "./HubDb.ts";

const RELAY_TABLES = [
  "relay_account_deletions",
  "relay_agent_activity_rows",
  "relay_delivery_attempts",
  "relay_dpop_proofs",
  "relay_environment_credentials",
  "relay_environment_links",
  "relay_host_requests",
  "relay_live_activities",
  "relay_managed_endpoint_allocations",
  "relay_managed_tunnel_limits",
  "relay_mobile_devices",
  "relay_upstream_api_pauses",
];
const HUB_TABLES = ["hub_machines", "hub_sessions"];

const publicTables = (pg: PGlite) =>
  Effect.promise(() =>
    pg.query<{ name: string }>(
      "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    ),
  ).pipe(Effect.map((result) => result.rows.map((row) => row.name)));

// `migrate` only needs plain statements and transactions, so one PGlite handle stands in for Postgres.
const pgliteSqlClient = (pg: PGlite) => {
  const run = (sql: string, params: ReadonlyArray<unknown>) =>
    Effect.tryPromise({
      try: async (): Promise<ReadonlyArray<object>> =>
        params.length === 0
          ? ((await pg.exec(sql)).at(-1)?.rows ?? [])
          : (await pg.query<object>(sql, [...params])).rows,
      catch: (cause) =>
        new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause, message: "PGlite" }) }),
    });
  const execute: SqlConnection.Connection["execute"] = (sql, params, transformRows) =>
    Effect.map(run(sql, params), (rows) => (transformRows ? transformRows(rows) : rows));
  const values = (sql: string, params: ReadonlyArray<unknown>) =>
    Effect.map(run(sql, params), (rows) => rows.map((row) => Object.values(row)));
  const connection: SqlConnection.Connection = {
    execute,
    executeRaw: run,
    executeStream: () => Stream.die("PGlite test client has no streams"),
    executeValues: values,
    executeValuesUnprepared: values,
    executeUnprepared: execute,
  };
  return SqlClient.make({
    acquirer: Effect.succeed(connection),
    compiler: PgClient.makeCompiler(),
    driver: "pglite",
    spanAttributes: [],
  }).pipe(Effect.provide(Reactivity.layer));
};

describe("HubDb.migrate", () => {
  it.effect("applies the 12 relay tables and the 2 hub tables once, like the test database", () =>
    Effect.gen(function* () {
      const pg = yield* Effect.acquireRelease(
        Effect.promise(() => PGlite.create()),
        (client) => Effect.promise(() => client.close()),
      );
      const client = yield* pgliteSqlClient(pg);
      const runMigrate = HubDb.migrate.pipe(
        // The PgClient methods past SqlClient (listen, notify, json) are never called by `migrate`.
        Effect.provideService(PgClient.PgClient, client as PgClient.PgClient & SqlClient.SqlClient),
        Effect.provide(NodeServices.layer),
      );

      yield* runMigrate;
      expect(yield* publicTables(pg)).toEqual(
        [...RELAY_TABLES, ...HUB_TABLES, "hub_schema_migrations"].toSorted(),
      );
      const applied = yield* Effect.promise(() =>
        pg.query<{ key: string }>("SELECT key FROM hub_schema_migrations ORDER BY key"),
      );
      expect(applied.rows.at(0)?.key).toBe("hub/0001_hub.sql");
      expect(applied.rows.filter((row) => row.key.startsWith("relay/")).length).toBeGreaterThan(0);

      yield* runMigrate;
      const reapplied = yield* Effect.promise(() =>
        pg.query<{ count: number }>("SELECT count(*)::int AS count FROM hub_schema_migrations"),
      );
      expect(reapplied.rows[0]?.count).toBe(applied.rows.length);

      const testDb = yield* makePgliteHubDb;
      expect(yield* publicTables(testDb.pg)).toEqual([...RELAY_TABLES, ...HUB_TABLES].toSorted());
    }),
  );
});
