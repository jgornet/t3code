import { describe, expect, it } from "vite-plus/test";

import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
  lowerRuntimeModeToCeiling,
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeCeilingFallback,
  runtimeModeOptions,
} from "./runtimeModeConfig";

describe("draftSupportedRuntimeModes", () => {
  const supervisedOnly = {
    instanceId: "fx",
    supportedRuntimeModes: ["approval-required"],
  } as const;
  const noAuto = {
    instanceId: "muse",
    supportedRuntimeModes: ["approval-required", "full-access"],
  } as const;
  const everyMode = { instanceId: "codex" };
  const providers = [supervisedOnly, noAuto, everyMode];

  it.each([
    { label: "one provider that supports it", selections: [supervisedOnly, noAuto] },
    { label: "a provider that reports no modes", selections: [supervisedOnly, everyMode] },
  ])("shows Full access when a multi-model draft includes $label", ({ selections }) => {
    const modes = draftSupportedRuntimeModes(
      supervisedOnly.supportedRuntimeModes,
      selections,
      providers,
    );
    expect(resolveCompatibleRuntimeMode("full-access", modes).mode).toBe("full-access");
  });

  it("falls back only when no selected provider can run the mode", () => {
    const modes = draftSupportedRuntimeModes(undefined, [supervisedOnly, noAuto], providers);
    expect(resolveCompatibleRuntimeMode("auto", modes).mode).toBe("approval-required");
  });
});

describe("draftRuntimeModeLimitsInstance", () => {
  const claude = { instanceId: "claude" };
  const codex = { instanceId: "codex" };

  it.each([
    { label: "no multi-model selection", selections: null, expected: "active" },
    { label: "models that share one provider", selections: [claude, claude], expected: "claude" },
    { label: "models on different providers", selections: [claude, codex], expected: undefined },
  ])("checks the limits of the provider every thread uses: $label", ({ selections, expected }) => {
    expect(draftRuntimeModeLimitsInstance("active", selections)).toBe(expected);
  });
});

describe("session runtime mode ceiling", () => {
  it("disables each mode above the ceiling of this device's session", () => {
    const options = resolveRuntimeModeOptions(
      runtimeModeOptions,
      undefined,
      undefined,
      undefined,
      "auto-accept-edits",
    );
    expect(options.map((option) => [option.mode, option.disabledReason])).toEqual([
      ["approval-required", undefined],
      ["auto-accept-edits", undefined],
      ["auto", "The session of this device is limited to Auto-accept edits."],
      ["full-access", "The session of this device is limited to Auto-accept edits."],
    ]);
  });

  it("falls back to the broadest mode under both the administrator and the session ceiling", () => {
    const policy = {
      organization: "Acme",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto" as const },
    };
    expect(runtimeModeCeilingFallback(policy, undefined, runtimeModeOptions)).toBe("auto");
    expect(runtimeModeCeilingFallback(policy, "auto-accept-edits", runtimeModeOptions)).toBe(
      "auto-accept-edits",
    );
    expect(
      runtimeModeCeilingFallback(undefined, "auto", ["approval-required", "full-access"]),
    ).toBe("approval-required");
  });

  it("starts a new thread at the ceiling, never above it", () => {
    expect(lowerRuntimeModeToCeiling("full-access", "auto-accept-edits")).toBe("auto-accept-edits");
    expect(lowerRuntimeModeToCeiling("approval-required", "auto-accept-edits")).toBe(
      "approval-required",
    );
    expect(lowerRuntimeModeToCeiling("full-access", undefined)).toBe("full-access");
  });
});
