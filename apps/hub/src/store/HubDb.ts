import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as RelayDb from "t3code-relay/src/db.ts";

export class HubMigrationFailed extends Schema.TaggedError<HubMigrationFailed>()(
  "HubMigrationFailed",
  { stage: Schema.Literals(["read", "apply"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `t3-hub migrations failed during '${this.stage}'`;
  }
}

// Any fixed key works: it only stops 2 starting processes from migrating at once.
const MIGRATION_LOCK = "SELECT pg_advisory_xact_lock(7302612017)";

const readMigrations = Effect.fnUntraced(function* (source: "relay" | "hub", dirUrl: URL) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* path.fromFileUrl(dirUrl);
  const names = (yield* fs.readDirectory(dir)).toSorted();
  // Relay migrations are drizzle-kit folders. Hub migrations are flat `.sql` files.
  const files =
    source === "relay"
      ? names.map((name) => ({ name, file: path.join(dir, name, "migration.sql") }))
      : names
          .filter((name) => name.endsWith(".sql"))
          .map((name) => ({ name, file: path.join(dir, name) }));
  return yield* Effect.forEach(files, ({ name, file }) =>
    Effect.map(fs.readFileString(file), (text) => ({
      key: `${source}/${name}`,
      statements: text.split("--> statement-breakpoint").filter((s) => s.trim().length > 0),
    })),
  );
});

export const migrate = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  const migrations = yield* Effect.all([
    readMigrations(
      "relay",
      new URL("./migrations/postgres/", import.meta.resolve("t3code-relay/package.json")),
    ),
    readMigrations("hub", new URL("../../migrations/", import.meta.url)),
  ]).pipe(
    Effect.map((sets) => sets.flat()),
    Effect.mapError((cause) => new HubMigrationFailed({ stage: "read", cause })),
  );
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(MIGRATION_LOCK);
        yield* sql`CREATE TABLE IF NOT EXISTS hub_schema_migrations (key text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
        const applied = new Set(
          (yield* sql<{ readonly key: string }>`SELECT key FROM hub_schema_migrations`).map(
            (row) => row.key,
          ),
        );
        for (const migration of migrations.filter((m) => !applied.has(m.key))) {
          for (const statement of migration.statements) yield* sql.unsafe(statement);
          yield* sql`INSERT INTO hub_schema_migrations (key) VALUES (${migration.key})`;
          yield* Effect.logInfo("Applied migration", { key: migration.key });
        }
      }),
    )
    .pipe(
      Effect.timeout("2 minutes"),
      Effect.mapError((cause) => new HubMigrationFailed({ stage: "apply", cause })),
    );
}).pipe(Effect.withSpan("HubDb.migrate"));

const layerPgClient = Layer.unwrap(
  Effect.map(Config.Redacted("DATABASE_URL"), (url) =>
    PgClient.layer({
      url,
      applicationName: "t3-hub",
      maxConnections: 10,
      connectTimeout: "10 seconds",
      acquireTimeout: "10 seconds",
    }),
  ),
);

export const layer = Layer.effect(
  RelayDb.RelayDb,
  migrate.pipe(Effect.andThen(PgDrizzle.makeWithDefaults({}))),
).pipe(Layer.provide(layerPgClient));
