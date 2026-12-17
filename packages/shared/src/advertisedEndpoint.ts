import type {
  AdvertisedEndpoint,
  AdvertisedEndpointHostedHttpsCompatibility,
  AdvertisedEndpointProvider,
  AdvertisedEndpointReachability,
  AdvertisedEndpointSource,
  AdvertisedEndpointStatus,
} from "@t3tools/contracts";

export interface CreateAdvertisedEndpointInput {
  readonly id: string;
  readonly label: string;
  readonly provider: AdvertisedEndpointProvider;
  readonly httpBaseUrl: string;
  readonly reachability: AdvertisedEndpointReachability;
  readonly hostedHttpsCompatibility?: AdvertisedEndpointHostedHttpsCompatibility;
  readonly source: AdvertisedEndpointSource;
  readonly status?: AdvertisedEndpointStatus;
  readonly isDefault?: boolean;
  readonly description?: string;
}

export function normalizeHttpBaseUrl(rawValue: string): string {
  const url = new URL(rawValue);
  if (url.protocol === "ws:") {
    url.protocol = "http:";
  } else if (url.protocol === "wss:") {
    url.protocol = "https:";
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Endpoint must use HTTP or HTTPS. Received ${url.protocol}`);
  }

  // A path prefix such as `/m/<name>` selects one machine behind a shared origin.
  url.pathname = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Puts an absolute server path, with an optional query, under the base path of an environment:
 * `https://h/m/a/` and `/api/x` give `https://h/m/a/api/x`. A root base gives `https://h/api/x`.
 * Throws a `TypeError` when `httpBaseUrl` is not a URL.
 */
export function environmentUrl(httpBaseUrl: string, pathAndQuery: string): URL {
  const url = new URL(httpBaseUrl);
  const relative = new URL(pathAndQuery, "http://path.invalid");
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${relative.pathname}`;
  url.search = relative.search;
  url.hash = relative.hash;
  return url;
}

/** Resolves a URL that a server sent: a server path keeps the base path, other values resolve as usual. */
export function resolveEnvironmentUrl(httpBaseUrl: string, value: string): URL {
  return value.startsWith("/") && !value.startsWith("//")
    ? environmentUrl(httpBaseUrl, value)
    : new URL(value, httpBaseUrl);
}

/** One key per machine: the origin and the base path, with no final slash. A root base gives the origin. */
export function environmentAddressKey(httpBaseUrl: string | URL): string {
  const url = typeof httpBaseUrl === "string" ? new URL(httpBaseUrl) : httpBaseUrl;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

export function deriveWsBaseUrl(httpBaseUrl: string): string {
  const url = new URL(normalizeHttpBaseUrl(httpBaseUrl));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function classifyHostedHttpsCompatibility(
  httpBaseUrl: string,
  fallback: AdvertisedEndpointHostedHttpsCompatibility = "unknown",
): AdvertisedEndpointHostedHttpsCompatibility {
  const url = new URL(normalizeHttpBaseUrl(httpBaseUrl));
  if (url.protocol === "http:") {
    return "mixed-content-blocked";
  }
  return fallback === "mixed-content-blocked" ? "unknown" : fallback;
}

export function createAdvertisedEndpoint(input: CreateAdvertisedEndpointInput): AdvertisedEndpoint {
  const httpBaseUrl = normalizeHttpBaseUrl(input.httpBaseUrl);
  return {
    id: input.id,
    label: input.label,
    provider: input.provider,
    httpBaseUrl,
    wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    reachability: input.reachability,
    compatibility: {
      hostedHttpsApp:
        input.hostedHttpsCompatibility ?? classifyHostedHttpsCompatibility(httpBaseUrl),
      desktopApp: "compatible",
    },
    source: input.source,
    status: input.status ?? "available",
    ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault }),
    ...(input.description === undefined ? {} : { description: input.description }),
  };
}
