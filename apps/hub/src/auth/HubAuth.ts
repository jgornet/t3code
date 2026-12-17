import { decodeRelayJwt, normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as CloudMintSigner from "t3code-relay/src/auth/CloudMintSigner.ts";

import * as HubConfig from "../HubConfig.ts";
import * as HubSessions from "../store/HubSessions.ts";
import { sha256Utf8 } from "../store/schema.ts";
import {
  HUB_ACCESS_TOKEN_AUDIENCE,
  HUB_ACCESS_TOKEN_TTL_SECONDS,
  HUB_ACCESS_TOKEN_TYP,
} from "./HubIdentityProvider.ts";

export const HUB_NATIVE_REDIRECT_URIS: ReadonlySet<string> = new Set(
  ["t3code", "t3code-dev", "t3code-preview"].map((scheme) => `${scheme}://auth/callback`),
);
const GOOGLE = {
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
};
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/u;
const MAX_GRANTS = 64;
export class HubAuthError extends Schema.TaggedError<HubAuthError>()("HubAuthError", {
  reason: Schema.Literals([
    "invalid_request",
    "invalid_state",
    "google_failed",
    "email_not_allowed",
    "invalid_code",
    "invalid_refresh_token",
    "unavailable",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Hub sign-in failed: ${this.reason}`;
  }
}
export interface HubAccessToken {
  readonly accessToken: string;
  readonly expiresAt: string;
}
type Fails<A> = Effect.Effect<A, HubAuthError>;
export class HubAuth extends Context.Service<
  HubAuth,
  {
    readonly start: (input: {
      readonly redirectUri: string;
      readonly codeChallenge: string;
      readonly state: string;
    }) => Fails<string>;
    /** The URL for the browser: the client redirect URI with a one-time hub code or an `error`. */
    readonly callback: (input: {
      readonly code?: string | undefined;
      readonly state?: string | undefined;
      readonly error?: string | undefined;
    }) => Fails<string>;
    /** `webCookie` is true for a hub-origin redirect URI: the token then goes only into the cookie. */
    readonly exchange: (input: {
      readonly code: string;
      readonly codeVerifier: string;
    }) => Fails<HubAccessToken & { readonly refreshToken: string; readonly webCookie: boolean }>;
    readonly refresh: (refreshToken: string) => Fails<HubAccessToken>;
    readonly logout: (refreshToken: string) => Fails<void>;
  }
>()("@t3tools/hub/auth/HubAuth") {}
const pkceChallenge = (verifier: string) => Base64Url.encode(sha256Utf8(verifier));
// One replica holds sign-ins in progress (consideration 24). Each grant is single-use and short-lived.
const makeGrantStore = <A>(ttlMs: number) => {
  const grants = new Map<string, { readonly value: A; readonly expiresAtMs: number }>();
  return {
    put: (key: string, value: A) =>
      Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
        for (const [k, grant] of grants) if (grant.expiresAtMs <= nowMs) grants.delete(k);
        if (grants.size >= MAX_GRANTS)
          return Effect.fail(new HubAuthError({ reason: "unavailable" }));
        grants.set(key, { value, expiresAtMs: nowMs + ttlMs });
        return Effect.void;
      }),
    take: (key: string) =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => {
        const grant = grants.get(key);
        grants.delete(key);
        return grant !== undefined && grant.expiresAtMs > nowMs ? grant.value : null;
      }),
  };
};

const GoogleTokenResponse = Schema.Struct({ id_token: Schema.String });
const GoogleIdTokenClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.String,
  sub: Schema.String,
  exp: Schema.Number,
  email: Schema.String,
  email_verified: Schema.Boolean,
});

const make = Effect.gen(function* () {
  const hub = yield* HubConfig.HubConfig;
  const sessions = yield* HubSessions.HubSessions;
  const signer = yield* CloudMintSigner.CloudMintSigner;
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const issuer = normalizeRelayIssuer(hub.publicOrigin);
  const googleRedirectUri = `${hub.publicOrigin}/api/hub/auth/google/callback`;
  const signIns = makeGrantStore<{
    readonly googleVerifier: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly state: string;
  }>(10 * 60_000);
  const hubCodes = makeGrantStore<{
    readonly owner: HubSessions.HubOwner;
    readonly redirectUri: string;
    readonly codeChallenge: string;
  }>(60_000);
  const randomToken = Effect.map(random.randomBytes(32), Base64Url.encode);
  const isHubOrigin = (uri: string) =>
    URL.canParse(uri) && new URL(uri).origin === hub.publicOrigin;
  const withParams = (uri: string, params: Record<string, string>) => {
    const url = new URL(uri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.toString();
  };

  const start: HubAuth["Service"]["start"] = Effect.fn("HubAuth.start")(function* (input) {
    if (
      !(HUB_NATIVE_REDIRECT_URIS.has(input.redirectUri) || isHubOrigin(input.redirectUri)) ||
      !PKCE_CHALLENGE.test(input.codeChallenge) ||
      input.state.length === 0 ||
      input.state.length > 512
    ) {
      return yield* new HubAuthError({ reason: "invalid_request" });
    }
    const googleState = yield* randomToken;
    const googleVerifier = yield* randomToken;
    yield* signIns.put(googleState, { ...input, googleVerifier });
    return withParams(GOOGLE.authorizeUrl, {
      client_id: hub.googleClientId,
      redirect_uri: googleRedirectUri,
      response_type: "code",
      scope: "openid email",
      state: googleState,
      code_challenge: pkceChallenge(googleVerifier),
      code_challenge_method: "S256",
      prompt: "select_account",
    });
  });

  const verifiedOwner = Effect.fn("HubAuth.verifiedOwner")(function* (
    code: string,
    codeVerifier: string,
  ) {
    const googleFailed = (cause: unknown) => new HubAuthError({ reason: "google_failed", cause });
    const tokens = yield* httpClient
      .execute(
        HttpClientRequest.post(GOOGLE.tokenUrl).pipe(
          HttpClientRequest.bodyUrlParams({
            code,
            code_verifier: codeVerifier,
            grant_type: "authorization_code",
            redirect_uri: googleRedirectUri,
            client_id: hub.googleClientId,
            client_secret: Redacted.value(hub.googleClientSecret),
          }),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.flatMap(Schema.decodeUnknownEffect(GoogleTokenResponse)),
        Effect.timeout("10 seconds"),
        Effect.mapError(googleFailed),
      );
    // Read over TLS straight from Google's token endpoint, so no JWKS check (OIDC Core 3.1.3.7).
    const claims = yield* decodeRelayJwt(tokens.id_token).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(GoogleIdTokenClaims)),
      Effect.mapError(googleFailed),
    );
    if (
      !GOOGLE_ISSUERS.has(claims.iss) ||
      claims.aud !== hub.googleClientId ||
      claims.exp * 1_000 <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* googleFailed("id token claims rejected");
    }
    if (!claims.email_verified || !hub.allowedEmails.includes(claims.email.toLowerCase())) {
      return yield* new HubAuthError({ reason: "email_not_allowed" });
    }
    return {
      googleSub: claims.sub,
      email: claims.email.toLowerCase(),
    } satisfies HubSessions.HubOwner;
  });

  const callback: HubAuth["Service"]["callback"] = Effect.fn("HubAuth.callback")(function* (input) {
    const signIn = input.state === undefined ? null : yield* signIns.take(input.state);
    if (signIn === null) return yield* new HubAuthError({ reason: "invalid_state" });
    if (input.error !== undefined || input.code === undefined) {
      return withParams(signIn.redirectUri, { error: "access_denied", state: signIn.state });
    }
    const owner = yield* Effect.result(verifiedOwner(input.code, signIn.googleVerifier));
    if (Result.isFailure(owner)) {
      yield* Effect.logWarning("Hub sign-in refused", { reason: owner.failure.reason });
      const error = owner.failure.reason === "email_not_allowed" ? "access_denied" : "server_error";
      return withParams(signIn.redirectUri, { error, state: signIn.state });
    }
    const code = yield* randomToken;
    yield* hubCodes.put(code, {
      owner: owner.success,
      redirectUri: signIn.redirectUri,
      codeChallenge: signIn.codeChallenge,
    });
    return withParams(signIn.redirectUri, { code, state: signIn.state });
  });

  const issueAccessToken = Effect.fn("HubAuth.issueAccessToken")(function* ({
    googleSub,
    email,
  }: HubSessions.HubOwner) {
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const exp = iat + HUB_ACCESS_TOKEN_TTL_SECONDS;
    const accessToken = yield* signer
      .sign({
        typ: HUB_ACCESS_TOKEN_TYP,
        payload: {
          iss: issuer,
          aud: HUB_ACCESS_TOKEN_AUDIENCE,
          sub: googleSub,
          email,
          jti: yield* random.uuidV4(),
          iat,
          exp,
        },
      })
      .pipe(Effect.mapError((cause) => new HubAuthError({ reason: "unavailable", cause })));
    return { accessToken, expiresAt: DateTime.formatIso(DateTime.makeUnsafe(exp * 1_000)) };
  });
  const sessionsUnavailable = Effect.mapError(
    (cause: HubSessions.HubSessionPersistenceError) =>
      new HubAuthError({ reason: "unavailable", cause }),
  );

  return HubAuth.of({
    start,
    callback,
    exchange: Effect.fn("HubAuth.exchange")(function* (input) {
      const grant = yield* hubCodes.take(input.code);
      if (grant === null || pkceChallenge(input.codeVerifier) !== grant.codeChallenge) {
        return yield* new HubAuthError({ reason: "invalid_code" });
      }
      const refreshToken = yield* sessions.create(grant.owner).pipe(sessionsUnavailable);
      return {
        ...(yield* issueAccessToken(grant.owner)),
        refreshToken,
        webCookie: isHubOrigin(grant.redirectUri),
      };
    }),
    refresh: Effect.fn("HubAuth.refresh")(function* (refreshToken) {
      const owner = yield* sessions.authenticate(refreshToken).pipe(sessionsUnavailable);
      if (owner === null) return yield* new HubAuthError({ reason: "invalid_refresh_token" });
      return yield* issueAccessToken(owner);
    }),
    logout: Effect.fn("HubAuth.logout")(function* (refreshToken) {
      yield* sessions.revoke(refreshToken).pipe(sessionsUnavailable);
    }),
  });
});

export const layer = Layer.effect(HubAuth, make);
