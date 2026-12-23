import * as Base64Url from "effect/encoding/Base64Url";
import { Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const HUB = "https://hub.example.test";
const ENVIRONMENT_ID = "environment-hal";

const unsignedJwt = (claims: Record<string, string>) =>
  [{ alg: "EdDSA", typ: "JWT" }, claims, "signature"]
    .map((part) => Base64Url.encode(typeof part === "string" ? part : JSON.stringify(part)))
    .join(".");

function stubEnv(values: Record<string, string>): Disposable {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  return { [Symbol.dispose]: () => vi.unstubAllEnvs() };
}

const endpoint = {
  httpBaseUrl: `${HUB}/m/hal`,
  wsBaseUrl: "wss://hub.example.test/m/hal",
  providerKind: "t3_relay",
};

it("a hub build approves an agent sign-in with the hub session, and never above its ceiling", async () => {
  using _env = stubEnv({
    VITE_T3CODE_AUTH_PROVIDER: "hub",
    VITE_T3CODE_RELAY_URL: HUB,
    VITE_HOSTED_APP_URL: window.location.origin,
  });
  const accessToken = unsignedJwt({ sub: "google-sub-1", email: "owner@example.test" });
  const decisions: unknown[] = [];
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    const { origin, pathname } = new URL(request.url);
    if (origin !== HUB) return new Response(null, { status: 404 });
    switch (pathname) {
      case "/api/hub/auth/token":
        return Response.json({ accessToken, expiresAt: "2099-01-01T00:00:00.000Z" });
      case "/v1/client/dpop-token":
        return Response.json({
          access_token: "relay-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 600,
          scope: new URLSearchParams(await request.text()).get("scope"),
        });
      case `/v1/environments/${ENVIRONMENT_ID}/connect`:
        return Response.json({
          environmentId: ENVIRONMENT_ID,
          endpoint,
          credential: "boot-1",
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
      case "/m/hal/.well-known/t3/environment":
        return Response.json({
          environmentId: ENVIRONMENT_ID,
          label: "hal",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.16",
          capabilities: { repositoryIdentity: true },
        });
      case "/m/hal/oauth/token":
        return Response.json({
          access_token: "session-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 3600,
          scope: "access:write orchestration:read orchestration:operate",
        });
      case "/m/hal/oauth/mcp/approval":
        return Response.json({
          clientName: "Cursor",
          redirectHost: "www.cursor.com",
          environmentHost: "hub.example.test",
          csrfToken: "csrf-1",
          oneClickAccess: ["read-only", "approval-required", "auto-accept-edits"],
        });
      case "/m/hal/oauth/mcp/decision":
        decisions.push(await request.json());
        // The page refuses this address, so the test keeps its window.
        return Response.json({ redirectTo: "javascript:void 0" });
      default:
        return new Response(null, { status: 404 });
    }
  });
  // The test runner frames this page, and the page refuses to approve in a frame.
  using _self = vi.spyOn(window, "self", "get").mockReturnValue(window.top as typeof window.self);
  const returnUrl = window.location.href;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "client-1",
    state: "agent-state",
    environment: ENVIRONMENT_ID,
  });
  window.history.replaceState(null, "", `/approve-agent?${query}`);
  // The app runtime reads the relay URL when it loads, so the app loads after the stub.
  const [{ AppAtomRegistryProvider }, { default: HubAuthShell }, { Route }] = await Promise.all([
    import("../../rpc/atomRegistry"),
    import("../../cloud/hubAuth"),
    import("../../routes/approve-agent"),
  ]);
  const ApprovePage = Route.options.component!;
  expect(() => Route.options.beforeLoad?.({} as never)).not.toThrow();

  await using screen = await render(
    <AppAtomRegistryProvider>
      <HubAuthShell>
        <Suspense>
          <ApprovePage />
        </Suspense>
      </HubAuthShell>
    </AppAtomRegistryProvider>,
  );

  await expect.element(screen.getByRole("heading", { name: "Connect Cursor" })).toBeVisible();
  window.history.replaceState(null, "", returnUrl);
  await expect.element(screen.getByRole("radio", { name: /Full access/ })).toBeDisabled();
  await screen.getByRole("radio", { name: /Auto-accept edits/ }).click();
  await screen.getByRole("button", { name: "Approve Auto-accept edits" }).click();
  await vi.waitFor(() =>
    expect(decisions).toEqual([
      {
        authorization: { response_type: "code", client_id: "client-1", state: "agent-state" },
        decision: { _tag: "browser-session", access: "auto-accept-edits", csrfToken: "csrf-1" },
      },
    ]),
  );
});
