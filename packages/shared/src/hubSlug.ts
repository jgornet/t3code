/** Words that name hub routes. A machine can never take one as its slug. */
const HUB_RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "hosted",
  "api",
  "relay",
  "hub",
  "m",
  "pair",
  "auth",
  "assets",
  "v1",
  "v2",
  "health",
  "oauth",
  "mcp",
]);

const HUB_SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/u;
const HUB_PATH_PATTERN = /^\/m\/([^/]+)\/?$/u;

const isHubSlug = (value: string): boolean =>
  HUB_SLUG_PATTERN.test(value) && !HUB_RESERVED_SLUGS.has(value);

/**
 * The slug the hub gives a machine from the host name that `t3 connect` reports, or null when
 * the name gives no valid slug. Only the first DNS label counts: `hal.local` is `hal`.
 */
export function hubSlugFromHostName(hostName: string): string | null {
  const firstLabel = hostName.trim().split(".")[0] ?? "";
  const slug = firstLabel
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+/u, "")
    .slice(0, 32)
    .replace(/-+$/u, "");
  return isHubSlug(slug) ? slug : null;
}

/** The slug of a path `/m/<slug>`, or null for any other path. */
export function hubSlugFromPath(pathname: string): string | null {
  const slug = HUB_PATH_PATTERN.exec(pathname)?.[1];
  return slug !== undefined && isHubSlug(slug) ? slug : null;
}

/** The slug of a hub endpoint `https://<hub>/m/<slug>`, or null for any other URL. */
export function hubSlugFromEndpointUrl(httpBaseUrl: string): string | null {
  try {
    return hubSlugFromPath(new URL(httpBaseUrl).pathname);
  } catch {
    return null;
  }
}
