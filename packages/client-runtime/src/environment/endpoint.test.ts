import { describe, expect, it } from "vite-plus/test";

import {
  deriveWsBaseUrl,
  environmentAddressKey,
  environmentEndpointUrl,
  normalizeHttpBaseUrl,
  resolveEnvironmentUrl,
} from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("normalizes HTTP and WebSocket base URLs and keeps their path", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe(
      "https://example.com/path/",
    );
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/socket/");
    expect(normalizeHttpBaseUrl("https://example.com")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("https://h/m/hal/")).toBe("https://h/m/hal/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/api/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });

  it("puts server paths under the base path of an environment", () => {
    for (const base of ["https://h/m/hal", "https://h/m/hal/"]) {
      expect(environmentEndpointUrl(base, "/oauth/token")).toBe("https://h/m/hal/oauth/token");
      expect(resolveEnvironmentUrl(base, "/api/assets/a?sig=1").href).toBe(
        "https://h/m/hal/api/assets/a?sig=1",
      );
      expect(environmentAddressKey(base)).toBe("https://h/m/hal");
    }
    expect(environmentEndpointUrl("https://h/?x=1#y", "/oauth/token")).toBe(
      "https://h/oauth/token",
    );
    expect(resolveEnvironmentUrl("https://h/m/hal/", "https://cdn.test/a").href).toBe(
      "https://cdn.test/a",
    );
    expect(resolveEnvironmentUrl("https://h/m/hal/", "//cdn.test/a").href).toBe(
      "https://cdn.test/a",
    );
    expect(environmentAddressKey("https://h/")).toBe("https://h");
    expect(environmentAddressKey("https://h/m/other/")).not.toBe(
      environmentAddressKey("https://h/m/hal/"),
    );
  });
});
