import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import * as Base64Url from "effect/encoding/Base64Url";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const HUB = "https://hub.example.test";
const HOST_KEY = "-----BEGIN PUBLIC KEY-----\nAAECAwQFBgcICQ==\n-----END PUBLIC KEY-----";

const unsignedJwt = (claims: Record<string, string>) =>
  [{ alg: "EdDSA", typ: "JWT" }, claims, "signature"]
    .map((part) => Base64Url.encode(typeof part === "string" ? part : JSON.stringify(part)))
    .join(".");

function stubEnv(values: Record<string, string>): Disposable {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  return { [Symbol.dispose]: () => vi.unstubAllEnvs() };
}

const linkedHal = {
  environmentId: "environment-hal-old",
  label: "hal",
  endpoint: {
    httpBaseUrl: `${HUB}/m/hal`,
    wsBaseUrl: "wss://hub.example.test/m/hal",
    providerKind: "t3_relay",
  },
  linkedAt: "2026-12-01T00:00:00.000Z",
};

const halRequest = {
  requestId: "hr_0123456789abcdefgh",
  status: "pending",
  environmentId: "environment-hal-new",
  environmentPublicKey: HOST_KEY,
  hostKeyThumbprint: hostKeyThumbprint(HOST_KEY),
  managedTunnelsEnabled: false,
  reported: { hostName: "hal.local", platform: "linux", arch: "x64", version: "0.1.16" },
  observed: null,
  createdAt: "2026-12-17T00:00:00.000Z",
  lastSeenAt: "2026-12-17T00:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  decidedAt: null,
};

it("a hub build shows the hub account, copies a machine's MCP URL and confirms a slug replace", async () => {
  using _env = stubEnv({ VITE_T3CODE_AUTH_PROVIDER: "hub", VITE_T3CODE_RELAY_URL: HUB });
  const accessToken = unsignedJwt({ sub: "google-sub-1", email: "owner@example.test" });
  const approvals: string[] = [];
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== HUB) return new Response(null, { status: 404 });
    if (url.pathname === "/api/hub/auth/token") {
      return Response.json({ accessToken, expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    if (url.pathname === "/v1/environments") return Response.json({ environments: [linkedHal] });
    if (url.pathname === "/v1/client/host-requests") {
      return Response.json({ requests: [halRequest] });
    }
    if (url.pathname.endsWith("/approve")) {
      approvals.push(url.pathname);
      return Response.json({ ...halRequest, status: "approved" });
    }
    return new Response(null, { status: 404 });
  });
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const confirm = vi.fn(() => false);
  using _confirm = vi.spyOn(window, "confirm").mockImplementation(confirm);
  // The app runtime reads the relay URL when it loads, so the app loads after the stub.
  const [{ AppAtomRegistryProvider }, { default: HubAuthShell }, { ConnectionsSettings }] =
    await Promise.all([
      import("../../rpc/atomRegistry"),
      import("../../cloud/hubAuth"),
      import("./ConnectionsSettings"),
    ]);

  await using screen = await render(
    <AppAtomRegistryProvider>
      <HubAuthShell>
        <ConnectionsSettings view="environments" />
      </HubAuthShell>
    </AppAtomRegistryProvider>,
  );

  await expect.element(screen.getByText("Hub account")).toBeVisible();
  await expect.element(screen.getByText(`Signed in as owner@example.test on ${HUB}`)).toBeVisible();
  await expect
    .element(
      screen.getByText(
        `t3 connect --hub ${HUB} --for owner@example.test --max-runtime-mode auto-accept-edits`,
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByText(/Hub route \/m\/hal · Offline/)).toBeVisible();

  await screen.getByRole("button", { name: "Copy MCP URL" }).click();
  expect(writeText).toHaveBeenCalledWith(`${HUB}/m/hal/mcp`);

  // The request takes the slug of the linked hal, so the approval asks first.
  const addMachine = screen.getByRole("button", { name: "Add machine" });
  await addMachine.click();
  await vi.waitFor(() =>
    expect(confirm).toHaveBeenCalledWith("This replaces hal.\nThe hub unlinks that machine."),
  );
  expect(approvals).toEqual([]);

  confirm.mockReturnValue(true);
  await addMachine.click();
  await vi.waitFor(() =>
    expect(approvals).toEqual([`/v1/client/host-requests/${halRequest.requestId}/approve`]),
  );
  await expect.element(page.getByText("Could not add machine")).not.toBeInTheDocument();
});
