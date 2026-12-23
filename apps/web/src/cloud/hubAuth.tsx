import { useAtomValue } from "@effect/atom-react";
import { type CloudAccountSource, createCloudAccountService } from "@t3tools/client-runtime/relay";
import type { DesktopBridge, DesktopHubAccessToken } from "@t3tools/contracts";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useEffect, type ReactNode } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { consumeHubAuthCallback, hubAuthRedirectUri, rememberHubAuthReturn } from "./hubConfig";
import {
  activateManagedRelayAuthentication,
  cleanUpManagedRelayAccount,
  deactivateManagedRelayAuthentication,
} from "./managedAuth";
import { resolveCloudPublicConfig } from "./publicConfig";

const PKCE_STORAGE_KEY = "t3code:hub-auth:pkce";
const decodeAccessToken = Schema.decodeUnknownOption(
  Schema.Struct({ accessToken: Schema.String, expiresAt: Schema.String }),
);
const decodePkce = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ state: Schema.String, verifier: Schema.String })),
);

const hubUrl = (path: string): URL => {
  const { relayUrl } = resolveCloudPublicConfig();
  if (relayUrl === null) throw new Error("The hub URL is not configured.");
  return new URL(path, relayUrl);
};

// The hub serves the web client, so the refresh cookie travels with `credentials: "include"`.
const postHub = async (path: string, body?: unknown): Promise<Response | null> => {
  const json =
    body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const init = {
    method: "POST",
    credentials: "include",
    signal: AbortSignal.timeout(8_000),
    ...json,
  } as const;
  const response = await fetch(hubUrl(path), init);
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`The hub answered ${response.status} to ${path}.`);
  return response;
};

const randomBase64Url = (size: number) =>
  Base64Url.encode(crypto.getRandomValues(new Uint8Array(size)));

const browserClient = {
  finishSignIn: async () => {
    const callback = consumeHubAuthCallback();
    if (callback === null) return;
    const pkce = decodePkce(window.sessionStorage.getItem(PKCE_STORAGE_KEY) ?? "");
    window.sessionStorage.removeItem(PKCE_STORAGE_KEY);
    if (callback.error !== null) throw new Error(`Hub sign-in failed: ${callback.error}.`);
    if (Option.isNone(pkce) || callback.code === null || callback.state !== pkce.value.state) {
      throw new Error("The hub sign-in answer does not belong to this browser.");
    }
    // The exchange answer also carries the refresh token; the web keeps only its cookie.
    const body = { code: callback.code, codeVerifier: pkce.value.verifier };
    if ((await postHub("/api/hub/auth/exchange", body)) === null) {
      throw new Error("The hub refused the sign-in.");
    }
  },
  readToken: async (): Promise<DesktopHubAccessToken | null> => {
    const response = await postHub("/api/hub/auth/token");
    if (response === null) return null;
    const token = decodeAccessToken(await response.json());
    return Option.getOrThrowWith(token, () => new Error("The hub sent an invalid token."));
  },
  signIn: async (): Promise<DesktopHubAccessToken | null> => {
    const [state, verifier] = [randomBase64Url(16), randomBase64Url(32)];
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    window.sessionStorage.setItem(PKCE_STORAGE_KEY, JSON.stringify({ state, verifier }));
    const start = hubUrl("/api/hub/auth/google/start");
    start.searchParams.set("redirect_uri", hubAuthRedirectUri());
    start.searchParams.set("code_challenge", Base64Url.encode(new Uint8Array(hash)));
    start.searchParams.set("state", state);
    rememberHubAuthReturn();
    window.location.assign(start);
    return null;
  },
  signOut: async () => void (await postHub("/api/hub/auth/logout")),
};

const desktopClient = (bridge: NonNullable<DesktopBridge["hubAuth"]>) => ({
  finishSignIn: async () => {},
  readToken: () => bridge.accessToken(hubUrl("/").origin),
  signIn: () => bridge.signIn(hubUrl("/").origin),
  signOut: () => bridge.signOut(hubUrl("/").origin),
});

const client = window.desktopBridge?.hubAuth
  ? desktopClient(window.desktopBridge.hubAuth)
  : browserClient;

type AccountListener = Parameters<CloudAccountSource["addListener"]>[0];
interface HubAccount {
  readonly status: "loading" | "signed-out" | "signed-in" | "error";
  readonly accountId: string | null;
  readonly email: string | null;
  readonly error: string | null;
}
const hubAccountAtom = Atom.make<HubAccount>({
  status: "loading",
  accountId: null,
  email: null,
  error: null,
}).pipe(Atom.keepAlive, Atom.withLabel("hub-auth:account"));
const currentAccount = () => appAtomRegistry.get(hubAccountAtom);
const accountListeners = new Set<AccountListener>();

/** Tells the account service only what the hub confirmed: loading and error say nothing. */
const emitAccount = (listener: AccountListener) => {
  const { status, accountId } = currentAccount();
  if (status !== "signed-in" && status !== "signed-out") return;
  listener({ client: { id: "hub" }, user: accountId === null ? null : { id: accountId } });
};

const publish = (next: HubAccount) => {
  appAtomRegistry.set(hubAccountAtom, next);
  for (const listener of accountListeners) emitAccount(listener);
};

// Unverified: the hub verifies the token when the relay exchanges it.
const ownerOf = (accessToken: string) => {
  const claims = Effect.runSync(Effect.option(decodeRelayJwt(accessToken)));
  const sub = Option.isSome(claims) ? claims.value.sub : undefined;
  const email = Option.isSome(claims) ? claims.value.email : undefined;
  if (typeof sub !== "string" || sub.length === 0) return { accountId: null, email: null };
  return { accountId: sub, email: typeof email === "string" ? email : null };
};

// A failure keeps the last account, so an offline start does not remove relay environments.
const settle = async (operation: () => Promise<DesktopHubAccessToken | null>) => {
  try {
    const token = await operation();
    const owner = token === null ? { accountId: null, email: null } : ownerOf(token.accessToken);
    publish({
      status: owner.accountId === null ? "signed-out" : "signed-in",
      ...owner,
      error: null,
    });
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    publish({ ...currentAccount(), status: "error", error });
  }
};

const readAccessToken = async (): Promise<string | null> => {
  const token = await client.readToken();
  if (token === null && currentAccount().accountId !== null) {
    publish({ status: "signed-out", accountId: null, email: null, error: null });
  }
  return token?.accessToken ?? null;
};

const hubAccountSource: CloudAccountSource = {
  addListener: (listener) => {
    accountListeners.add(listener);
    emitAccount(listener);
    return () => void accountListeners.delete(listener);
  },
};

const hubRelayAccountService = createCloudAccountService<CloudAccountSource>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ accountId }) => activateManagedRelayAuthentication(accountId, readAccessToken),
});

/** The hub account for Settings -> Connections. `signIn` leaves the page on the web. */
export function useHubAccount() {
  const account = useAtomValue(hubAccountAtom);
  return {
    ...account,
    hubUrl: hubUrl("/").origin,
    signIn: () => settle(client.signIn),
    signOut: () => settle(() => client.signOut().then(() => null)),
  };
}

export default function HubAuthShell({ children }: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the hub session to the managed relay account service for the shell's lifetime
  useEffect(() => {
    const detach = hubRelayAccountService.attach(hubAccountSource);
    void settle(() => client.finishSignIn().then(() => client.readToken()));
    return detach;
  }, []);
  return children;
}
