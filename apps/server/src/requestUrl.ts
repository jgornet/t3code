import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

import { hasHubTunnelMarker } from "./hub/HubTunnelMarker.ts";

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https`. Effect 4.1
 * stopped reading it, but TLS-terminating proxies in front of the server
 * (Tailscale Serve, tunnels) rely on it for OAuth, DPoP and pairing URLs.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  );

const FORWARDED_PREFIX = /^(?:\/[a-z0-9-]+)+$/u;

/** The prefix the hub removed (`/m/<slug>`). Empty with no marker or a malformed value. */
export const forwardedPrefix = (request: HttpServerRequest.HttpServerRequest): string => {
  const prefix = request.headers["x-forwarded-prefix"];
  return hasHubTunnelMarker(request.headers) &&
    prefix !== undefined &&
    prefix.length <= 64 &&
    FORWARDED_PREFIX.test(prefix)
    ? prefix
    : "";
};

/** The URL that the client used. Routing keeps `requestUrl`, which has no prefix. */
export const publicRequestUrl = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<URL> =>
  Option.map(requestUrl(request), (url) => {
    const prefix = forwardedPrefix(request);
    if (prefix === "") return url;
    const published = new URL(url);
    published.pathname = `${prefix}${url.pathname}`;
    return published;
  });

/** Origin plus hub prefix: the base of each absolute URL that this server gives out. */
export const publicBaseUrl = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<string> =>
  Option.map(requestUrl(request), (url) => `${url.origin}${forwardedPrefix(request)}`);
