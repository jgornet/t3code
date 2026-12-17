import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import type { ExpoConfig } from "expo/config";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials. app.config.ts
// copies this env into process.env, so an unset name stays out instead of becoming "undefined".
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      [
        "APP_VARIANT",
        "T3CODE_IOS_BUNDLE_ID",
        "T3CODE_IOS_TEAM_ID",
        "T3CODE_AUTH_PROVIDER",
        "T3CODE_IOS_PERSONAL_TEAM",
        "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID",
      ].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, env: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("./app.config.ts")).default;
}

function pluginOptions(config: ExpoConfig, name: string): Record<string, unknown> | undefined {
  const entry = config.plugins?.find((plugin) => Array.isArray(plugin) && plugin[0] === name);
  return Array.isArray(entry) ? (entry[1] as Record<string, unknown>) : undefined;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("signs a fork with its own bundle id and team and keeps push, widgets and the App Group", async () => {
  const config = await loadConfig("production", {
    T3CODE_IOS_BUNDLE_ID: "com.jamesgornet.t3code",
    T3CODE_IOS_TEAM_ID: "TEAM123456",
    T3CODE_AUTH_PROVIDER: "hub",
  });
  expect(config.ios?.bundleIdentifier).toBe("com.jamesgornet.t3code");
  expect(config.ios?.appleTeamId).toBe("TEAM123456");
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.jamesgornet.t3code",
  ]);
  expect(pluginOptions(config, "expo-widgets")).toMatchObject({
    bundleIdentifier: "com.jamesgornet.t3code.widgets",
    groupIdentifier: "group.com.jamesgornet.t3code",
    enablePushNotifications: true,
  });
  expect(pluginOptions(config, "expo-notifications")).toMatchObject({ mode: "production" });
  expect(pluginOptions(config, "@clerk/expo")).toMatchObject({ appleSignIn: false });
  expect(config.extra?.auth).toEqual({ provider: "hub" });
});

it("keeps the upstream team and Clerk without a fork override", async () => {
  const config = await loadConfig("production");
  expect(config.ios?.appleTeamId).toBe("ARK85ZXQ4Z");
  expect(pluginOptions(config, "@clerk/expo")).toMatchObject({ appleSignIn: true });
  expect(config.extra?.auth).toEqual({ provider: "clerk" });
});

it.each([
  [{ T3CODE_IOS_BUNDLE_ID: "not a bundle id" }],
  [
    {
      T3CODE_IOS_BUNDLE_ID: "com.jamesgornet.t3code",
      T3CODE_IOS_PERSONAL_TEAM: "1",
      T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.t3code",
    },
  ],
])("rejects the fork bundle id %j", async (env) => {
  await expect(loadConfig("production", env)).rejects.toThrow(
    "T3CODE_IOS_BUNDLE_ID must be a reverse-DNS identifier",
  );
});
