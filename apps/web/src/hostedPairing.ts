import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { hubSlugFromPath } from "@t3tools/shared/hubSlug";

import { getPairingTokenFromUrl, setPairingTokenOnUrl } from "@t3tools/shared/remote";

import { isHubAuthProvider } from "./cloud/hubConfig";

export interface HostedPairingRequest {
  readonly host: string;
  readonly token: string;
  readonly label: string;
}

export type HostedAppChannel = "latest" | "nightly";

export function configuredHostedAppUrl(): string {
  return import.meta.env.VITE_HOSTED_APP_URL?.trim() || DEFAULT_HOSTED_APP_URL;
}

function configuredBackendUrl(): string {
  return import.meta.env.VITE_HTTP_URL?.trim() || import.meta.env.VITE_WS_URL?.trim() || "";
}

function configuredHostedAppChannel(): HostedAppChannel | null {
  const channel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();
  return channel === "latest" || channel === "nightly" ? channel : null;
}

function originFromUrl(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function isHostedStaticApp(url?: URL): boolean {
  if (configuredBackendUrl()) {
    return false;
  }

  if (configuredHostedAppChannel()) {
    return true;
  }

  if (url === undefined && (typeof window === "undefined" || window.location === undefined)) {
    return false;
  }

  const hostedOrigin = originFromUrl(configuredHostedAppUrl());
  return hostedOrigin !== null && (url ?? new URL(window.location.href)).origin === hostedOrigin;
}

// The hub sends `/m/<slug>/pair#token=...` here as `/pair?base=/m/<slug>`. The machine is on this origin.
function hubPairingHost(url: URL): { readonly host: string; readonly slug: string } | null {
  if (!isHubAuthProvider()) return null;
  const base = url.searchParams.get("base")?.trim() ?? "";
  const slug = hubSlugFromPath(base);
  return slug === null ? null : { host: `${url.origin}/m/${slug}`, slug };
}

export function readHostedPairingRequest(url: URL = new URL(window.location.href)) {
  const explicitHost = url.searchParams.get("host")?.trim() ?? "";
  const hub = explicitHost ? null : hubPairingHost(url);
  const host = explicitHost || hub?.host || "";
  const token = getPairingTokenFromUrl(url)?.trim() ?? "";
  const label = url.searchParams.get("label")?.trim() || hub?.slug || "";

  if (!host || !token) {
    return null;
  }

  return {
    host,
    token,
    label,
  } satisfies HostedPairingRequest;
}

export function hasHostedPairingRequest(url: URL = new URL(window.location.href)): boolean {
  return readHostedPairingRequest(url) !== null;
}

export function buildHostedPairingUrl(input: {
  readonly host: string;
  readonly token: string;
  readonly label?: string | null;
}): string {
  const url = new URL("/pair", configuredHostedAppUrl());
  url.searchParams.set("host", input.host);

  const label = input.label?.trim();
  if (label) {
    url.searchParams.set("label", label);
  }

  return setPairingTokenOnUrl(url, input.token).toString();
}

export function buildHostedChannelSelectionUrl(input: {
  readonly channel: HostedAppChannel;
}): string {
  const url = new URL("/__t3code/channel", configuredHostedAppUrl());
  url.searchParams.set("channel", input.channel);
  return url.toString();
}
