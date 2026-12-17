import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makePgliteRelayDb } from "t3code-relay/testkit/PGliteRelayDb.ts";

/**
 * `makePgliteRelayDb` (every relay migration, cached snapshot) plus each `apps/hub/migrations`
 * file in name order. `layer` provides `RelayDb` and `RelayTransactions`.
 */
export const makePgliteHubDb = Effect.gen(function* () {
  const relayDb = yield* makePgliteRelayDb;
  const hubMigrations = yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* path.fromFileUrl(new URL("../migrations/", import.meta.url));
    const names = (yield* fs.readDirectory(dir)).filter((name) => name.endsWith(".sql")).toSorted();
    return yield* Effect.forEach(names, (name) => fs.readFileString(path.join(dir, name)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
  for (const migration of hubMigrations) {
    yield* Effect.promise(() => relayDb.pg.exec(migration));
  }
  return relayDb;
});
