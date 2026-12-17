CREATE TABLE "hub_sessions" (
	"id" uuid PRIMARY KEY,
	"google_sub" text NOT NULL,
	"email" text NOT NULL,
	"refresh_token_sha256" bytea NOT NULL UNIQUE,
	"created_at" timestamptz NOT NULL,
	"last_used_at" timestamptz NOT NULL,
	"expires_at" timestamptz NOT NULL,
	"revoked_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "idx_hub_sessions_google_sub" ON "hub_sessions" ("google_sub")
	WHERE "revoked_at" IS NULL;
--> statement-breakpoint
CREATE TABLE "hub_machines" (
	"environment_id" varchar(191) PRIMARY KEY,
	"user_id" varchar(255) NOT NULL,
	"slug" varchar(32) NOT NULL UNIQUE
		CONSTRAINT "hub_machines_slug_format" CHECK ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$'),
	"connector_token_sha256" bytea NOT NULL UNIQUE,
	"created_at" timestamptz NOT NULL,
	"updated_at" timestamptz NOT NULL
);
