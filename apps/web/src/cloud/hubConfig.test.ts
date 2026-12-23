import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  consumeHubAuthCallback,
  hubAuthRedirectUri,
  readHubUrlOverride,
  rememberHubAuthReturn,
  takeHubAuthCallback,
  writeHubUrlOverride,
} from "./hubConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function stubWindow(href: string, desktopBridge?: object) {
  const storage = new Map<string, string>();
  const replaceState = vi.fn();
  const webStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  vi.stubGlobal("window", {
    location: new URL(href),
    history: { state: null, replaceState },
    localStorage: webStorage,
    sessionStorage: webStorage,
    ...(desktopBridge ? { desktopBridge } : {}),
  });
  return { storage, replaceState };
}

describe("hub URL override", () => {
  it("applies only to desktop hub builds and keeps only https origins", () => {
    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "hub");
    const { storage } = stubWindow("file:///app/index.html", {});

    expect(writeHubUrlOverride("http://hub.example.test")).toBe(false);
    expect(writeHubUrlOverride("https://hub.example.test/")).toBe(true);
    expect(storage.get("t3code:hub-url")).toBe("https://hub.example.test");
    expect(readHubUrlOverride()).toBe("https://hub.example.test");

    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "");
    expect(readHubUrlOverride()).toBeNull();

    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "hub");
    expect(writeHubUrlOverride(null)).toBe(true);
    expect(readHubUrlOverride()).toBeNull();
  });

  it("is ignored by a web build, which uses its build-time Hub URL", () => {
    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "hub");
    const { storage } = stubWindow("https://hub.example.test/");
    storage.set("t3code:hub-url", "https://other.example.test");

    expect(readHubUrlOverride()).toBeNull();
  });
});

describe("web sign-in callback", () => {
  it("takes the answer out of the address once, and only in a hub build", () => {
    const href = "https://hub.example.test/threads?hub_auth=1&code=c1&state=s1&keep=1";
    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "");
    const upstream = stubWindow(href);
    takeHubAuthCallback();
    expect(upstream.replaceState).not.toHaveBeenCalled();
    expect(consumeHubAuthCallback()).toBeNull();

    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "hub");
    const { replaceState } = stubWindow(href);
    expect(hubAuthRedirectUri()).toBe("https://hub.example.test/?hub_auth=1");
    takeHubAuthCallback();

    expect(String(replaceState.mock.calls[0]?.[2])).toBe("https://hub.example.test/threads?keep=1");
    expect(consumeHubAuthCallback()).toEqual({ code: "c1", state: "s1", error: null });
    expect(consumeHubAuthCallback()).toBeNull();
  });

  it("goes back to the page that started the sign-in, with that page's own state parameter", () => {
    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "hub");
    const page = "/approve-agent?client_id=c&state=agent-state&environment=env";
    const { storage, replaceState } = stubWindow(`https://hub.example.test${page}`);
    rememberHubAuthReturn();
    window.location.href = "https://hub.example.test/?hub_auth=1&code=c1&state=s1";
    takeHubAuthCallback();

    expect(replaceState.mock.calls[0]?.[2]).toBe(page);
    expect(consumeHubAuthCallback()).toEqual({ code: "c1", state: "s1", error: null });
    expect(storage.size).toBe(0);
  });
});
