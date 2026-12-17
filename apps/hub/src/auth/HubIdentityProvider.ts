import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as CloudMintSigner from "t3code-relay/src/auth/CloudMintSigner.ts";
import * as IdentityProvider from "t3code-relay/src/auth/IdentityProvider.ts";

import * as HubConfig from "../HubConfig.ts";
import * as HubSessions from "../store/HubSessions.ts";

export const HUB_ACCESS_TOKEN_TYP = "t3-hub-access+jwt";
/** Also the relay `clerkJwtAudience`: `Api.ts` compares the token `aud` with it. */
export const HUB_ACCESS_TOKEN_AUDIENCE = "t3-hub";
// `verifyRelayJwt` refuses a token older than its max age, so the life and the age are one value.
export const HUB_ACCESS_TOKEN_TTL_SECONDS = 300;

const HubAccessTokenClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.String,
  sub: Schema.String,
  jti: Schema.String,
  iat: Schema.Int,
  exp: Schema.Int,
});

const make = Effect.gen(function* () {
  const signer = yield* CloudMintSigner.CloudMintSigner;
  const sessions = yield* HubSessions.HubSessions;
  const hub = yield* HubConfig.HubConfig;
  const issuer = normalizeRelayIssuer(hub.publicOrigin);
  return IdentityProvider.IdentityProvider.of({
    verifySessionToken: Effect.fn("HubIdentityProvider.verifySessionToken")(function* (token) {
      const claims = yield* signer
        .verify(HubAccessTokenClaims, {
          token,
          typ: HUB_ACCESS_TOKEN_TYP,
          issuer,
          audience: HUB_ACCESS_TOKEN_AUDIENCE,
          maxTokenAge: `${HUB_ACCESS_TOKEN_TTL_SECONDS} seconds`,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new IdentityProvider.IdentityProviderError({
                operation: "verify_session_token",
                cause,
              }),
          ),
        );
      return { sub: claims.sub, aud: claims.aud };
    }),
    // `verifyRelayClientBearerToken` tries this after a failed session check.
    verifyOAuthToken: Effect.fn("HubIdentityProvider.verifyOAuthToken")(function* () {
      return yield* new IdentityProvider.IdentityProviderError({
        operation: "verify_oauth_token",
        cause: "t3-hub issues no OAuth tokens",
      });
    }),
    // Host requests match these digests. A subject with no live hub session gets no address.
    getUserEmails: Effect.fn("HubIdentityProvider.getUserEmails")(function* (userId) {
      const active = yield* sessions
        .hasActiveSession(userId)
        .pipe(
          Effect.mapError(
            (cause) => new IdentityProvider.IdentityProviderError({ operation: "get_user", cause }),
          ),
        );
      return active
        ? { primaryEmail: hub.allowedEmails[0] ?? null, verifiedEmails: hub.allowedEmails }
        : { primaryEmail: null, verifiedEmails: [] };
    }),
  });
});

export const layer = Layer.effect(IdentityProvider.IdentityProvider, make);
