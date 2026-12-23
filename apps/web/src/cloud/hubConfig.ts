import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

const HUB_URL_OVERRIDE_KEY = "t3code:hub-url";
const HUB_CALLBACK_MARKER = "hub_auth";
const RETURN_TO_KEY = "t3code:hub-auth:return-to";

export const isHubAuthProvider = (): boolean => import.meta.env.VITE_T3CODE_AUTH_PROVIDER === "hub";

/** The Hub URL that the owner set on desktop, or null. A web build uses its build-time URL. */
export function readHubUrlOverride(): string | null {
  if (!isHubAuthProvider() || typeof window === "undefined" || !window.desktopBridge) return null;
  try {
    return normalizeSecureRelayUrl(window.localStorage.getItem(HUB_URL_OVERRIDE_KEY) ?? "");
  } catch {
    return null;
  }
}

/** Saves an https origin, or clears the override for null. False when the value or storage fails. */
export function writeHubUrlOverride(value: string | null): boolean {
  const normalized = value === null ? null : normalizeSecureRelayUrl(value);
  if (value !== null && normalized === null) return false;
  try {
    if (normalized === null) window.localStorage.removeItem(HUB_URL_OVERRIDE_KEY);
    else window.localStorage.setItem(HUB_URL_OVERRIDE_KEY, normalized);
    return true;
  } catch {
    return false;
  }
}

export const hubAuthRedirectUri = (): string =>
  `${window.location.origin}/?${HUB_CALLBACK_MARKER}=1`;

export interface HubAuthCallback {
  readonly code: string | null;
  readonly state: string | null;
  readonly error: string | null;
}

let pendingCallback: HubAuthCallback | null = null;

/** The web sign-in leaves this page, so its answer comes back to it. A hash can hold a pairing token, so it stays out of storage. */
export function rememberHubAuthReturn(): void {
  const { pathname, search } = window.location;
  window.sessionStorage.setItem(RETURN_TO_KEY, `${pathname}${search}`);
}

/** Takes the web sign-in answer out of the address before the router reads it. */
export function takeHubAuthCallback(): void {
  if (!isHubAuthProvider() || typeof window === "undefined" || window.desktopBridge) return;
  const url = new URL(window.location.href);
  if (url.searchParams.get(HUB_CALLBACK_MARKER) !== "1") return;
  const read = (name: string) => url.searchParams.get(name);
  pendingCallback = { code: read("code"), state: read("state"), error: read("error") };
  for (const name of [HUB_CALLBACK_MARKER, "code", "state", "error"]) url.searchParams.delete(name);
  const returnTo = window.sessionStorage.getItem(RETURN_TO_KEY);
  window.sessionStorage.removeItem(RETURN_TO_KEY);
  window.history.replaceState(window.history.state, "", returnTo ?? url);
}

export function consumeHubAuthCallback(): HubAuthCallback | null {
  const callback = pendingCallback;
  pendingCallback = null;
  return callback;
}
