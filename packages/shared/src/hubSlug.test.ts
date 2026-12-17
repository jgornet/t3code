import { describe, expect, it } from "vite-plus/test";

import { hubSlugFromEndpointUrl, hubSlugFromHostName, hubSlugFromPath } from "./hubSlug.ts";

describe("hubSlugFromHostName", () => {
  it.each([
    ["hal", "hal"],
    ["hal.local", "hal"],
    [" Hal-PC.tail1234.ts.net ", "hal-pc"],
    ["James's MacBook Pro", "james-s-macbook-pro"],
    ["--build__box--", "build-box"],
    ["a".repeat(40), "a".repeat(32)],
    [`${"a".repeat(31)}-b`, "a".repeat(31)],
  ])("gives %j the slug %j", (hostName, slug) => {
    expect(hubSlugFromHostName(hostName)).toBe(slug);
  });

  it.each(["", "...", "---", "api", "M", "health.local", "Pair"])(
    "gives no slug for %j",
    (hostName) => {
      expect(hubSlugFromHostName(hostName)).toBeNull();
    },
  );
});

describe("hubSlugFromPath", () => {
  it("reads the slug of a machine path and of a hub endpoint", () => {
    expect(hubSlugFromPath("/m/hal")).toBe("hal");
    expect(hubSlugFromPath("/m/hal/")).toBe("hal");
    expect(hubSlugFromEndpointUrl("https://hub.example.test/m/hal")).toBe("hal");
  });

  it.each(["/", "/m/", "/m/hal/api", "/m/API", "/m/api", "/x/hal"])(
    "gives no slug for the path %j",
    (pathname) => {
      expect(hubSlugFromPath(pathname)).toBeNull();
    },
  );

  it("gives no slug for a URL it cannot parse", () => {
    expect(hubSlugFromEndpointUrl("not a url")).toBeNull();
  });
});
