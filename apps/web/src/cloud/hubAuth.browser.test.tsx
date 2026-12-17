import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import HubAuthShell, { useHubAccount } from "./hubAuth";
import { takeHubAuthCallback } from "./hubConfig";

const HUB = "https://hub.example.test";

const unsignedJwt = (claims: Record<string, string>) =>
  [{ alg: "EdDSA", typ: "JWT" }, claims, "signature"]
    .map((part) => Base64Url.encode(typeof part === "string" ? part : JSON.stringify(part)))
    .join(".");

function stubEnv(values: Record<string, string>): Disposable {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  return { [Symbol.dispose]: () => vi.unstubAllEnvs() };
}

function HubAccountRow() {
  const account = useHubAccount();
  return (
    <p>
      {account.status} {account.email ?? "-"} {account.hubUrl}
    </p>
  );
}

const readRelayToken = () =>
  Effect.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)).pipe(
    Effect.flatMap((session) => session.readClerkToken()),
    Effect.runPromise,
  );

describe("HubAuthShell", () => {
  it("signs in from the web callback, gives the relay a token getter, and signs out on 401", async () => {
    using _env = stubEnv({ VITE_T3CODE_AUTH_PROVIDER: "hub", VITE_T3CODE_RELAY_URL: HUB });
    const accessToken = unsignedJwt({ sub: "google-sub-1", email: "owner@example.test" });
    let tokenStatus = 200;
    using fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/hub/auth/exchange") return Response.json({});
      if (pathname === "/api/hub/auth/token") {
        return tokenStatus === 200
          ? Response.json({ accessToken, expiresAt: "2026-12-17T01:00:00.000Z" })
          : new Response(null, { status: tokenStatus });
      }
      return new Response(null, { status: 404 });
    });
    window.sessionStorage.setItem(
      "t3code:hub-auth:pkce",
      JSON.stringify({ state: "state-1", verifier: "verifier-1" }),
    );
    const returnUrl = window.location.href;
    window.history.replaceState(null, "", "/?hub_auth=1&code=code-1&state=state-1");
    takeHubAuthCallback();
    expect(window.location.search).toBe("");
    window.history.replaceState(null, "", returnUrl);

    // No ClerkProvider wraps the shell: a Clerk hook below it would throw.
    await using screen = await render(
      <AppAtomRegistryProvider>
        <HubAuthShell>
          <HubAccountRow />
        </HubAuthShell>
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(screen.getByText(`signed-in owner@example.test ${HUB}`))
      .toBeInTheDocument();
    const exchange = fetchSpy.mock.calls.find(([input]) => String(input).endsWith("/exchange"));
    expect(exchange?.[1]).toMatchObject({ method: "POST", credentials: "include" });
    expect(JSON.parse(String(exchange?.[1]?.body))).toEqual({
      code: "code-1",
      codeVerifier: "verifier-1",
    });
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("google-sub-1"),
    );
    await expect(readRelayToken()).resolves.toBe(accessToken);

    tokenStatus = 401;
    await expect(readRelayToken()).resolves.toBeNull();
    await expect.element(screen.getByText(`signed-out - ${HUB}`)).toBeInTheDocument();
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
  });
});
