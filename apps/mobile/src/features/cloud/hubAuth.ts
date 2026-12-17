import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AuthSession from "expo-auth-session";
import * as SecureStore from "expo-secure-store";

import { resolveCloudPublicConfig } from "./publicConfig";

const HUB_SESSION_KEY = "t3code.hub.session";
const HUB_REQUEST_TIMEOUT_MS = 15_000;
const HUB_TOKEN_EARLY_REFRESH_MS = 60_000;

// Only the refresh token and the 2 claims are stored. The access token stays in memory.
const HubSession = Schema.Struct({
  refreshToken: Schema.String,
  sub: Schema.String,
  email: Schema.NullOr(Schema.String),
});
export type HubSession = typeof HubSession.Type;
const decodeStoredSession = Schema.decodeUnknownOption(Schema.fromJsonString(HubSession));
const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ sub: Schema.String, email: Schema.optional(Schema.String) }),
  ),
);
const decodeHubTokens = Schema.decodeUnknownOption(
  Schema.Struct({
    accessToken: Schema.String,
    expiresAt: Schema.String,
    refreshToken: Schema.optional(Schema.String),
  }),
);

export type HubState =
  | { readonly _tag: "Loading" | "SignedOut" }
  | { readonly _tag: "SignedIn"; readonly session: HubSession };
let state: HubState = { _tag: "Loading" };
const listeners = new Set<() => void>();
export const readHubState = (): HubState => state;
export function subscribeHubState(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
function publish(session: HubSession | null) {
  state = session === null ? { _tag: "SignedOut" } : { _tag: "SignedIn", session };
  for (const listener of listeners) listener();
}

/** Stores the session in the keychain, or deletes it. Rejects when the keychain fails. */
async function saveHubSession(session: HubSession | null): Promise<void> {
  if (session === null) await SecureStore.deleteItemAsync(HUB_SESSION_KEY);
  else await SecureStore.setItemAsync(HUB_SESSION_KEY, JSON.stringify(session));
  publish(session);
}

/** Called once at launch in a hub build. A missing or unreadable entry is a signed-out device. */
export async function loadHubSession(): Promise<void> {
  const raw = await SecureStore.getItemAsync(HUB_SESSION_KEY).catch(() => null);
  publish(Option.getOrNull(decodeStoredSession(raw)));
}

/** The claims of a hub access JWT, or null when its payload does not decode. Never trusted. */
function hubClaims(accessToken: string) {
  const payload = (accessToken.split(".")[1] ?? "").replace(/-/gu, "+").replace(/_/gu, "/");
  try {
    return Option.getOrNull(
      decodeClaims(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="))),
    );
  } catch {
    return null;
  }
}

let access: { readonly token: string; readonly expiresAtMs: number } | null = null;
let refreshing: Promise<string | null> | null = null;

export class HubSignInError extends Schema.TaggedError<HubSignInError>()("HubSignInError", {
  stage: Schema.Literals(["authorize", "exchange"]),
  status: Schema.optional(Schema.Number),
}) {}

/** POST to the hub at the relay URL. Rejects on a network error, a missing URL or after 15 s. */
async function postHub(path: string, input: { readonly bearer?: string; readonly body?: unknown }) {
  const hubUrl = resolveCloudPublicConfig().relay.url;
  if (hubUrl === null) throw new Error("T3CODE_RELAY_URL is not configured.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HUB_REQUEST_TIMEOUT_MS);
  const headers = {
    "content-type": "application/json",
    ...(input.bearer ? { authorization: `Bearer ${input.bearer}` } : {}),
  };
  const init = {
    method: "POST",
    headers,
    body: JSON.stringify(input.body ?? {}),
    signal: controller.signal,
  };
  return fetch(new URL(path, hubUrl).toString(), init).finally(() => clearTimeout(timer));
}

async function readTokens(response: Response | null) {
  return response?.ok
    ? Option.getOrNull(decodeHubTokens(await response.json().catch(() => null)))
    : null;
}

/**
 * A hub access token for the relay, or null while signed out or offline. A 401 signs the device
 * out; any other failure keeps the account, so an offline start keeps the saved machines.
 */
export async function readHubAccessToken(): Promise<string | null> {
  const current = readHubState();
  if (current._tag !== "SignedIn") return null;
  if (access !== null && access.expiresAtMs - HUB_TOKEN_EARLY_REFRESH_MS > Date.now()) {
    return access.token;
  }
  refreshing ??= (async () => {
    const response = await postHub("/api/hub/auth/token", {
      bearer: current.session.refreshToken,
    }).catch(() => null);
    if (response?.status === 401) await saveHubSession(null).catch(() => undefined);
    const tokens = await readTokens(response);
    access =
      tokens === null
        ? access
        : { token: tokens.accessToken, expiresAtMs: Date.parse(tokens.expiresAt) };
    return tokens?.accessToken ?? null;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/** Resolves false when the user closes the browser. Rejects with `HubSignInError` on a failed step. */
export async function signInWithHub(): Promise<boolean> {
  // The hub accepts only `<scheme>://auth/callback` of the 3 app variants.
  const request = new AuthSession.AuthRequest({
    clientId: "t3-mobile",
    redirectUri: AuthSession.makeRedirectUri({ path: "auth/callback" }),
    usePKCE: true,
    codeChallengeMethod: AuthSession.CodeChallengeMethod.S256,
  });
  const hubUrl = resolveCloudPublicConfig().relay.url ?? "https://hub.invalid";
  const result = await request.promptAsync({
    authorizationEndpoint: new URL("/api/hub/auth/google/start", hubUrl).toString(),
  });
  if (result.type === "cancel" || result.type === "dismiss") return false;
  const code = result.type === "success" ? result.params.code : undefined;
  if (code === undefined || request.codeVerifier === undefined) {
    throw new HubSignInError({ stage: "authorize" });
  }
  const response = await postHub("/api/hub/auth/exchange", {
    body: { code, codeVerifier: request.codeVerifier },
  });
  const tokens = await readTokens(response);
  const claims = tokens === null ? null : hubClaims(tokens.accessToken);
  if (tokens?.refreshToken === undefined || claims === null) {
    throw new HubSignInError({ stage: "exchange", status: response.status });
  }
  access = { token: tokens.accessToken, expiresAtMs: Date.parse(tokens.expiresAt) };
  await saveHubSession({
    refreshToken: tokens.refreshToken,
    sub: claims.sub,
    email: claims.email ?? null,
  });
  return true;
}

/** Forgets the session on this device first, then asks the hub to revoke it. The revoke is best effort. */
export async function signOutOfHub(): Promise<void> {
  const current = readHubState();
  access = null;
  await saveHubSession(null);
  if (current._tag === "SignedIn") {
    await postHub("/api/hub/auth/logout", { bearer: current.session.refreshToken }).catch(
      () => undefined,
    );
  }
}
