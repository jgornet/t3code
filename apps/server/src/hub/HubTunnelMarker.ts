import { HUB_TUNNEL_MARKER_HEADER } from "@t3tools/contracts/hubTunnel";
import * as Mac from "effect/crypto/Mac";
import * as Base64Url from "effect/encoding/Base64Url";

// Made once per process and never stored. Only the in-process connector knows it, so a tailnet
// peer behind `tailscale serve`, which also arrives on loopback, cannot send it (decision 53).
const marker = Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(32)));
const markerBytes = new TextEncoder().encode(marker);

export const hubTunnelMarker = (): string => marker;

/** True only for a request that carries the marker of this process. Constant time in the value. */
export const hasHubTunnelMarker = (
  headers: Readonly<Record<string, string | undefined>>,
): boolean => {
  const presented = headers[HUB_TUNNEL_MARKER_HEADER];
  if (presented === undefined) return false;
  const presentedBytes = new TextEncoder().encode(presented);
  return (
    presentedBytes.byteLength === markerBytes.byteLength &&
    Mac.timingSafeEqual(presentedBytes, markerBytes)
  );
};
