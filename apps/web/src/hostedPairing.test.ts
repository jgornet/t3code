import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildHostedPairingUrl,
  hasHostedPairingRequest,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });

  it("prefers hash tokens so generated hosted links do not put credentials in search params", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    const url = new URL(
      buildHostedPairingUrl({
        host: "https://backend.example.com:3773",
        token: "pairing-token",
        label: "Workstation",
      }),
    );

    expect(url.origin).toBe("https://preview.t3.codes");
    expect(url.pathname).toBe("/pair");
    expect(url.searchParams.get("host")).toBe("https://backend.example.com:3773");
    expect(url.searchParams.get("label")).toBe("Workstation");
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.hash).toBe("#token=pairing-token");
  });

  it("pairs a hub build with the /m/<slug> machine on its own origin", () => {
    const hubPairUrl = new URL("https://t3.example.com/pair?base=/m/hal#token=pairing-token");
    expect(readHostedPairingRequest(hubPairUrl)).toBeNull();

    vi.stubEnv("VITE_T3CODE_AUTH_PROVIDER", "hub");
    expect(readHostedPairingRequest(hubPairUrl)).toEqual({
      host: "https://t3.example.com/m/hal",
      token: "pairing-token",
      label: "hal",
    });
    for (const base of ["https://evil.example.com/m/hal", "/m/api", "/m/hal/pair", "/x/hal"]) {
      const url = new URL("https://t3.example.com/pair#token=pairing-token");
      url.searchParams.set("base", base);
      expect(readHostedPairingRequest(url)).toBeNull();
    }
  });
});
