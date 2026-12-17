// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as CloudMintSigner from "t3code-relay/src/auth/CloudMintSigner.ts";
import * as IdentityProvider from "t3code-relay/src/auth/IdentityProvider.ts";
import * as RelayConfiguration from "t3code-relay/src/Config.ts";
import { verifyRelayClientBearerToken } from "t3code-relay/src/http/Api.ts";

import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import * as HubConfig from "../HubConfig.ts";
import * as HubSessions from "../store/HubSessions.ts";
import { sha256Utf8 } from "../store/schema.ts";
import * as HubAuth from "./HubAuth.ts";
import * as HubIdentityProvider from "./HubIdentityProvider.ts";

const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const HUB_ORIGIN = "https://hub.example.test";
const GOOGLE_CLIENT_ID = "google-client-id";
const NATIVE_REDIRECT = "t3code://auth/callback";

const relayConfig = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: HUB_ORIGIN,
  apns: null,
  apnsDeliveryJobSigningSecret: Redacted.make("unused"),
  clerkSecretKey: Redacted.make("unused"),
  clerkPublishableKey: "unused",
  clerkJwtAudience: HubIdentityProvider.HUB_ACCESS_TOKEN_AUDIENCE,
  cloudMintPrivateKey: Redacted.make(keyPair.privateKey),
  cloudMintPublicKey: keyPair.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});

// Google answers each authorization code with the id token of one test account.
const GOOGLE_ACCOUNTS: Record<string, { readonly email: string; readonly verified: boolean }> = {
  "code-owner": { email: "Owner@Example.test", verified: true },
  "code-stranger": { email: "stranger@example.test", verified: true },
  "code-unverified": { email: "owner@example.test", verified: false },
};
const encodeJson = (value: unknown) =>
  Base64Url.encode(new TextEncoder().encode(JSON.stringify(value)));
const unsignedIdToken = (claims: Record<string, unknown>) =>
  `${encodeJson({ alg: "RS256", typ: "JWT" })}.${encodeJson(claims)}.c2lnbmF0dXJl`;

const makeAuth = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
  const googleRequests: Array<URLSearchParams> = [];
  const google = HttpClient.make((request) => {
    const body =
      request.body instanceof HttpBody.Uint8Array
        ? new URLSearchParams(new TextDecoder().decode(request.body.body))
        : new URLSearchParams();
    googleRequests.push(body);
    const account = GOOGLE_ACCOUNTS[body.get("code") ?? ""];
    const response =
      account === undefined
        ? new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
        : Response.json({
            id_token: unsignedIdToken({
              iss: "https://accounts.google.com",
              aud: GOOGLE_CLIENT_ID,
              sub: `google-${account.email.toLowerCase()}`,
              exp: 3_600,
              email: account.email,
              email_verified: account.verified,
            }),
          });
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  const base = Layer.mergeAll(
    CloudMintSigner.layer.pipe(
      Layer.provide(RelayConfiguration.layer(relayConfig)),
      Layer.provide(Signature.layerWebCrypto),
    ),
    Layer.succeed(
      HubConfig.HubConfig,
      HubConfig.HubConfig.of({
        publicOrigin: HUB_ORIGIN,
        port: 8080,
        allowedEmails: ["owner@example.test"],
        googleClientId: GOOGLE_CLIENT_ID,
        googleClientSecret: Redacted.make("google-client-secret"),
        webRoot: "/unused",
      }),
    ),
    Layer.succeed(HttpClient.HttpClient, google),
  ).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
  const services = yield* Effect.all({
    auth: HubAuth.HubAuth,
    provider: IdentityProvider.IdentityProvider,
  }).pipe(
    Effect.provide(
      Layer.merge(HubAuth.layer, HubIdentityProvider.layer).pipe(
        Layer.provideMerge(HubSessions.layer.pipe(Layer.provide(hubDb.layer))),
        Layer.provideMerge(base),
      ),
    ),
  );
  return { ...services, googleRequests };
});

const clientVerifier = (name: string) => `${name}-verifier-`.padEnd(64, "x");
const challengeOf = (verifier: string) => Base64Url.encode(sha256Utf8(verifier));

/** Runs start and the Google callback, and gives the URL the browser goes back to. */
const signIn = (
  auth: HubAuth.HubAuth["Service"],
  input: { readonly googleCode: string; readonly verifier: string; readonly redirectUri?: string },
) =>
  Effect.gen(function* () {
    const googleUrl = new URL(
      yield* auth.start({
        redirectUri: input.redirectUri ?? NATIVE_REDIRECT,
        codeChallenge: challengeOf(input.verifier),
        state: "client-state",
      }),
    );
    const returned = new URL(
      yield* auth.callback({
        code: input.googleCode,
        state: googleUrl.searchParams.get("state") ?? undefined,
      }),
    );
    return { googleUrl, returned };
  });

const failureReason = <A>(effect: Effect.Effect<A, HubAuth.HubAuthError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("HubAuth", () => {
  it.effect("signs in with PKCE, gives a one-time code and a token the relay accepts", () =>
    Effect.gen(function* () {
      const { auth, provider, googleRequests } = yield* makeAuth;
      const verifier = clientVerifier("owner");
      const { googleUrl, returned } = yield* signIn(auth, { googleCode: "code-owner", verifier });

      expect(googleUrl.origin + googleUrl.pathname).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth",
      );
      expect(googleUrl.searchParams.get("redirect_uri")).toBe(
        `${HUB_ORIGIN}/api/hub/auth/google/callback`,
      );
      expect(googleUrl.searchParams.get("code_challenge_method")).toBe("S256");
      // The hub keeps its own Google verifier and proves it on the token request.
      expect(challengeOf(googleRequests[0]?.get("code_verifier") ?? "")).toBe(
        googleUrl.searchParams.get("code_challenge"),
      );
      expect(returned.protocol + returned.host + returned.pathname).toBe("t3code:auth/callback");
      expect(returned.searchParams.get("state")).toBe("client-state");
      const code = returned.searchParams.get("code") ?? "";

      const session = yield* auth.exchange({ code, codeVerifier: verifier });
      expect(session.webCookie).toBe(false);
      expect(
        yield* verifyRelayClientBearerToken(relayConfig, provider, session.accessToken),
      ).toEqual({ sub: "google-owner@example.test", mode: "clerk_session_bearer" });
      expect(yield* failureReason(auth.exchange({ code, codeVerifier: verifier }))).toBe(
        "invalid_code",
      );

      const refreshed = yield* auth.refresh(session.refreshToken);
      expect(
        yield* verifyRelayClientBearerToken(relayConfig, provider, refreshed.accessToken),
      ).toMatchObject({ sub: "google-owner@example.test" });
      yield* auth.logout(session.refreshToken);
      expect(yield* failureReason(auth.refresh(session.refreshToken))).toBe(
        "invalid_refresh_token",
      );
    }),
  );

  it.effect("refuses a code presented with the wrong verifier", () =>
    Effect.gen(function* () {
      const { auth } = yield* makeAuth;
      const { returned } = yield* signIn(auth, {
        googleCode: "code-owner",
        verifier: clientVerifier("owner"),
      });
      expect(
        yield* failureReason(
          auth.exchange({
            code: returned.searchParams.get("code") ?? "",
            codeVerifier: clientVerifier("attacker"),
          }),
        ),
      ).toBe("invalid_code");
    }),
  );

  it.effect("sends access_denied for an address outside ALLOWED_EMAILS or unverified", () =>
    Effect.gen(function* () {
      const { auth } = yield* makeAuth;
      for (const googleCode of ["code-stranger", "code-unverified"]) {
        const { returned } = yield* signIn(auth, { googleCode, verifier: clientVerifier("x") });
        expect(Object.fromEntries(returned.searchParams)).toEqual({
          error: "access_denied",
          state: "client-state",
        });
      }
      const { returned } = yield* signIn(auth, {
        googleCode: "code-google-refuses",
        verifier: clientVerifier("x"),
      });
      expect(returned.searchParams.get("error")).toBe("server_error");
    }),
  );

  it.effect("checks the redirect URI, the challenge and the state", () =>
    Effect.gen(function* () {
      const { auth } = yield* makeAuth;
      const challenge = challengeOf(clientVerifier("x"));
      for (const input of [
        { redirectUri: "https://evil.example.test/callback", codeChallenge: challenge },
        { redirectUri: "evil://auth/callback", codeChallenge: challenge },
        { redirectUri: NATIVE_REDIRECT, codeChallenge: "short" },
      ]) {
        expect(yield* failureReason(auth.start({ ...input, state: "s" }))).toBe("invalid_request");
      }
      expect(yield* failureReason(auth.callback({ code: "code-owner", state: "unknown" }))).toBe(
        "invalid_state",
      );

      const web = yield* signIn(auth, {
        googleCode: "code-owner",
        verifier: clientVerifier("web"),
        redirectUri: `${HUB_ORIGIN}/auth/callback`,
      });
      expect(web.returned.origin).toBe(HUB_ORIGIN);
      const session = yield* auth.exchange({
        code: web.returned.searchParams.get("code") ?? "",
        codeVerifier: clientVerifier("web"),
      });
      expect(session.webCookie).toBe(true);
    }),
  );
});
