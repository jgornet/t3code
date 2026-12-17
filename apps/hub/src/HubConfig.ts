import * as NodeURL from "node:url";

import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export class HubConfigInvalid extends Schema.TaggedError<HubConfigInvalid>()("HubConfigInvalid", {
  setting: Schema.Literals(["HUB_PUBLIC_URL", "ALLOWED_EMAILS"]),
}) {
  override get message(): string {
    return `t3-hub setting ${this.setting} is invalid`;
  }
}

export class HubConfig extends Context.Service<
  HubConfig,
  {
    /** `https://<host>`, no path and no trailing slash. The relay issuer and the cookie origin. */
    readonly publicOrigin: string;
    readonly port: number;
    /** Lowercased. Only these addresses can sign in. */
    readonly allowedEmails: ReadonlyArray<string>;
    readonly googleClientId: string;
    readonly googleClientSecret: Redacted.Redacted<string>;
    readonly webRoot: string;
  }
>()("@t3tools/hub/HubConfig") {}

const make = Effect.gen(function* () {
  const rawOrigin = yield* Config.String("HUB_PUBLIC_URL");
  const origin = URL.canParse(rawOrigin) ? new URL(rawOrigin) : null;
  if (origin?.protocol !== "https:" || origin.pathname !== "/" || origin.search !== "") {
    return yield* new HubConfigInvalid({ setting: "HUB_PUBLIC_URL" });
  }
  const allowedEmails = (yield* Config.String("ALLOWED_EMAILS"))
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email.length > 0);
  if (allowedEmails.length === 0) {
    return yield* new HubConfigInvalid({ setting: "ALLOWED_EMAILS" });
  }
  return HubConfig.of({
    publicOrigin: origin.origin,
    port: yield* Config.Port("HUB_PORT").pipe(Config.withDefault(8080)),
    allowedEmails,
    googleClientId: yield* Config.String("GOOGLE_CLIENT_ID"),
    googleClientSecret: yield* Config.Redacted("GOOGLE_CLIENT_SECRET"),
    webRoot: yield* Config.String("HUB_WEB_DIST").pipe(
      Config.withDefault(NodeURL.fileURLToPath(new URL("../../web/dist/", import.meta.url))),
    ),
  });
});

export const layer = Layer.effect(HubConfig, make);
