// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as CloudMintSigner from "t3code-relay/src/auth/CloudMintSigner.ts";
import * as IdentityProvider from "t3code-relay/src/auth/IdentityProvider.ts";
import * as RelayConfiguration from "t3code-relay/src/Config.ts";
import { verifyRelayClientBearerToken } from "t3code-relay/src/http/Api.ts";

import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import * as HubConfig from "../HubConfig.ts";
import * as HubSessions from "../store/HubSessions.ts";
import * as HubIdentityProvider from "./HubIdentityProvider.ts";

const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const HUB_ORIGIN = "https://hub.example.test";
const ALLOWED_EMAILS = ["owner@example.test", "second@example.test"];

// The relay settings `t3-hub` gives the relay API: its audience is the hub access token audience.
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

const makeProvider = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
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
        allowedEmails: ALLOWED_EMAILS,
        googleClientId: "google-client-id",
        googleClientSecret: Redacted.make("google-client-secret"),
        webRoot: "/unused",
      }),
    ),
  ).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
  return yield* Effect.all({
    provider: IdentityProvider.IdentityProvider,
    signer: CloudMintSigner.CloudMintSigner,
    sessions: HubSessions.HubSessions,
  }).pipe(
    Effect.provide(
      HubIdentityProvider.layer.pipe(
        Layer.provideMerge(HubSessions.layer.pipe(Layer.provide(hubDb.layer))),
        Layer.provideMerge(base),
      ),
    ),
  );
});

const hubAccessToken = (
  signer: CloudMintSigner.CloudMintSigner["Service"],
  overrides: { readonly aud?: string; readonly typ?: string } = {},
) =>
  signer.sign({
    typ: overrides.typ ?? HubIdentityProvider.HUB_ACCESS_TOKEN_TYP,
    payload: {
      iss: HUB_ORIGIN,
      aud: overrides.aud ?? HubIdentityProvider.HUB_ACCESS_TOKEN_AUDIENCE,
      sub: "google-sub-1",
      email: "owner@example.test",
      jti: "jti-1",
      iat: 0,
      exp: HubIdentityProvider.HUB_ACCESS_TOKEN_TTL_SECONDS,
    },
  });

describe("HubIdentityProvider", () => {
  it.effect("lets the relay accept a hub access token until it expires", () =>
    Effect.gen(function* () {
      const { provider, signer } = yield* makeProvider;
      const token = yield* hubAccessToken(signer);

      expect(yield* verifyRelayClientBearerToken(relayConfig, provider, token)).toEqual({
        sub: "google-sub-1",
        mode: "clerk_session_bearer",
      });

      for (const refused of [
        yield* hubAccessToken(signer, { aud: "t3-code-relay" }),
        yield* hubAccessToken(signer, { typ: "t3-env-link+jwt" }),
      ]) {
        const exit = yield* Effect.exit(
          verifyRelayClientBearerToken(relayConfig, provider, refused),
        );
        expect(exit._tag).toBe("Failure");
      }

      yield* TestClock.adjust("10 minutes");
      const expired = yield* Effect.exit(
        verifyRelayClientBearerToken(relayConfig, provider, token),
      );
      expect(expired._tag).toBe("Failure");
    }),
  );

  it.effect("gives the allowed addresses only to a subject with a live hub session", () =>
    Effect.gen(function* () {
      const { provider, sessions } = yield* makeProvider;
      expect(yield* provider.getUserEmails("google-sub-1")).toEqual({
        primaryEmail: null,
        verifiedEmails: [],
      });

      yield* sessions.create({ googleSub: "google-sub-1", email: "owner@example.test" });
      expect(yield* provider.getUserEmails("google-sub-1")).toEqual({
        primaryEmail: "owner@example.test",
        verifiedEmails: ALLOWED_EMAILS,
      });
    }),
  );
});
