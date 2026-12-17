import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { makeCloudCliOAuthConfig, resolveHasCloudPublicConfig } from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("enables T3 Connect in a hub build with only a relay URL, and never without Clerk upstream", () => {
  const build = {
    relayUrl: "https://t3.example.com",
    clerkPublishableKey: "",
    clerkCliOAuthClientId: "",
    authProvider: "",
  };
  assert.isTrue(resolveHasCloudPublicConfig({}, { ...build, authProvider: "hub" }));
  assert.isTrue(resolveHasCloudPublicConfig({ T3CODE_AUTH_PROVIDER: "hub" }, build));
  assert.isFalse(resolveHasCloudPublicConfig({}, build));
  assert.isFalse(resolveHasCloudPublicConfig({}, { ...build, relayUrl: "", authProvider: "hub" }));
  assert.isTrue(
    resolveHasCloudPublicConfig(
      {},
      { ...build, clerkPublishableKey: "pk_test_key", clerkCliOAuthClientId: "oauth_client" },
    ),
  );
});
