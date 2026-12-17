import { sha256 } from "@noble/hashes/sha2";
import type { EnvironmentId } from "@t3tools/contracts";
import { sql } from "drizzle-orm";
import { customType, pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import * as Hex from "effect/encoding/Hex";

/** The raw SHA-256 digest of the UTF-8 bytes, the key that `AgentBroker` also computes. */
export const sha256Utf8 = (value: string) => sha256(new TextEncoder().encode(value));

// Digests are only written and matched as SQL, so no driver has to map bytea values.
export const digestSql = (digest: Uint8Array) => sql`decode(${Hex.encode(digest)}, 'hex')`;

const sha256Digest = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});
const instant = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const hubSessions = pgTable("hub_sessions", {
  id: uuid("id").primaryKey(),
  googleSub: text("google_sub").notNull(),
  email: text("email").notNull(),
  refreshTokenSha256: sha256Digest("refresh_token_sha256").notNull().unique(),
  createdAt: instant("created_at").notNull(),
  lastUsedAt: instant("last_used_at").notNull(),
  expiresAt: instant("expires_at").notNull(),
  revokedAt: instant("revoked_at"),
});

export const hubMachines = pgTable("hub_machines", {
  environmentId: varchar("environment_id", { length: 191 }).primaryKey().$type<EnvironmentId>(),
  userId: varchar("user_id", { length: 255 }).notNull(),
  slug: varchar("slug", { length: 32 }).notNull().unique(),
  connectorTokenSha256: sha256Digest("connector_token_sha256").notNull().unique(),
  createdAt: instant("created_at").notNull(),
  updatedAt: instant("updated_at").notNull(),
});
