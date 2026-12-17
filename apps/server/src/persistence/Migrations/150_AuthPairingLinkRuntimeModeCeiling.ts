import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(auth_pairing_links)`;
  if (!columns.some((column) => column.name === "runtime_mode_ceiling")) {
    yield* sql`ALTER TABLE auth_pairing_links ADD COLUMN runtime_mode_ceiling TEXT`;
  }
});
