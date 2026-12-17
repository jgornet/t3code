import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cloudChangeReplacesLink, t3ConnectMcpUrl } from "./t3ConnectState";

function linkState(input: {
  readonly linked: boolean;
  readonly tunnel: boolean;
  readonly revoked?: boolean;
}): EnvironmentCloudLinkStateResult {
  return {
    linked: input.linked,
    cloudUserId: input.linked ? "user" : null,
    relayUrl: input.linked ? "https://relay.example.test" : null,
    relayIssuer: null,
    managedTunnelActive: input.tunnel,
    publishAgentActivity: input.linked,
    linkRevoked: input.revoked ?? false,
  };
}

describe("cloudChangeReplacesLink", () => {
  it.each([
    {
      name: "linking a tunnel",
      state: { linked: false, tunnel: false },
      tunnel: true,
      publish: false,
      expected: true,
    },
    {
      name: "repairing a revoked link",
      state: { linked: true, tunnel: true, revoked: true },
      tunnel: true,
      publish: true,
      expected: true,
    },
    {
      name: "dropping the tunnel but keeping publish",
      state: { linked: true, tunnel: true },
      tunnel: false,
      publish: true,
      expected: true,
    },
    {
      name: "unlinking",
      state: { linked: true, tunnel: true },
      tunnel: false,
      publish: false,
      expected: false,
    },
    {
      name: "toggling publish on a tunnel link",
      state: { linked: true, tunnel: true },
      tunnel: true,
      publish: false,
      expected: false,
    },
  ])("$name → $expected", ({ state, tunnel, publish, expected }) => {
    expect(
      cloudChangeReplacesLink(linkState(state), undefined, { managedTunnel: tunnel, publish }),
    ).toBe(expected);
  });
});

describe("t3ConnectMcpUrl", () => {
  it.each([
    ["cloudflare_tunnel", "https://a.t3.codes/", "https://a.t3.codes/mcp"],
    ["t3_relay", "https://h.example.com/m/hal/", "https://h.example.com/m/hal/mcp"],
    ["t3_relay", "https://h.example.com/m/hal", "https://h.example.com/m/hal/mcp"],
    ["manual", "https://h.example.com/", null],
  ] as const)("%s at %s → %s", (providerKind, httpBaseUrl, expected) => {
    expect(
      t3ConnectMcpUrl({
        thisMachine: false,
        tunnelHostname: undefined,
        relayEndpoint: { httpBaseUrl, wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"), providerKind },
      }),
    ).toBe(expected);
  });
});
