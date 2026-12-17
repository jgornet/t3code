import type * as NodeNet from "node:net";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { type EnvironmentId, ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";
import {
  HUB_TUNNEL_MARKER_HEADER,
  HUB_TUNNEL_MAX_HEADER_BYTES,
  hubTunnelHeaderBytes,
} from "@t3tools/contracts/hubTunnel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import * as AgentBroker from "../broker/AgentBroker.ts";

interface MachineTarget {
  readonly slug: string;
  /** Path on the machine, with no `/m/<slug>` prefix. */
  readonly path: string;
  readonly query: string;
}

const SLUG = "([a-z0-9-]{1,32})";
const TARGETS: ReadonlyArray<readonly [RegExp, (rest: string) => string]> = [
  [new RegExp(`^/m/${SLUG}(/.*)$`), (rest) => rest],
  [
    new RegExp(`^/\\.well-known/oauth-protected-resource/m/${SLUG}(/mcp)$`),
    (rest) => `/.well-known/oauth-protected-resource${rest}`,
  ],
  [
    new RegExp(`^/\\.well-known/oauth-authorization-server/m/${SLUG}()$`),
    () => "/.well-known/oauth-authorization-server",
  ],
];
const ALLOWED_PREFIXES = ["/.well-known/", "/api/", "/oauth/", "/mcp/up/"];
const ALLOWED_PATHS = new Set(["/mcp", "/ws", "/ws/voice"]);
// The machine can normalize a path after this check, so dot segments and encoded separators
// could reach its static files.
const UNSAFE_PATH = /(^|\/)\.\.?(\/|$)|\/\/|\\|%2e|%2f|%5c/i;

const parseTarget = (url: string): MachineTarget | undefined => {
  const queryStart = url.indexOf("?");
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart);
  const query = queryStart === -1 ? "" : url.slice(queryStart);
  for (const [pattern, toPath] of TARGETS) {
    const [, slug, rest] = pattern.exec(pathname) ?? [];
    if (slug !== undefined && rest !== undefined) return { slug, path: toPath(rest), query };
  }
  return undefined;
};

const isAllowedPath = (path: string) =>
  !UNSAFE_PATH.test(path) &&
  (ALLOWED_PATHS.has(path) || ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix)));

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-prefix",
  "x-real-ip",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  HUB_TUNNEL_MARKER_HEADER,
]);

const forwardedHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  slug: string,
  publicHost: string,
) => {
  const headers: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(request.headers)) {
    if (!DROPPED_REQUEST_HEADERS.has(name)) headers.push([name, value]);
  }
  // ingress-nginx appends the address of its peer last.
  const client =
    request.headers["x-forwarded-for"]?.split(",").at(-1)?.trim() ||
    Option.getOrUndefined(request.remoteAddress);
  headers.push(["host", publicHost], ["x-forwarded-host", publicHost]);
  headers.push(["x-forwarded-proto", "https"], ["x-forwarded-prefix", `/m/${slug}`]);
  if (client) headers.push(["x-forwarded-for", client]);
  return headers;
};

// The wildcard CORS that apps/server/src/http.ts layerBrowserApiCors gives a packaged server.
const hubCors = HttpMiddleware.cors({
  allowedMethods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: [
    "authorization",
    "b3",
    "traceparent",
    "content-type",
    "content-encoding",
    "dpop",
    "if-none-match",
    "if-modified-since",
    ORCHESTRATION_PROTOCOL_HEADER,
  ],
  exposedHeaders: ["etag"],
  maxAge: 600,
});
const hubResponse = (
  request: HttpServerRequest.HttpServerRequest,
  response: HttpServerResponse.HttpServerResponse,
) =>
  hubCors(Effect.succeed(response)).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
  );
const hubError = (
  request: HttpServerRequest.HttpServerRequest,
  status: number,
  code: string,
  headers: Record<string, string> = {},
) => hubResponse(request, HttpServerResponse.jsonUnsafe({ code }, { status, headers }));

const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "trailer",
  "upgrade",
  "content-length",
  "set-cookie",
]);

const proxiedResponse = (response: AgentBroker.HubTunnelHttpResponse) => {
  const headers: Record<string, string> = {};
  let contentLength: number | undefined;
  for (const [rawName, value] of response.headers) {
    const name = rawName.toLowerCase();
    if (name === "content-length" && /^\d{1,15}$/.test(value)) contentLength = Number(value);
    if (DROPPED_RESPONSE_HEADERS.has(name)) continue;
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  headers["content-security-policy"] = "sandbox";
  headers["x-content-type-options"] = "nosniff";
  return response.body === undefined
    ? HttpServerResponse.empty({ status: response.status, headers })
    : HttpServerResponse.stream(response.body, {
        status: response.status,
        headers,
        contentLength,
      });
};

interface Forward {
  readonly broker: AgentBroker.AgentBroker["Service"];
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly environmentId: EnvironmentId;
  /** Machine path with the query. */
  readonly path: string;
  readonly headers: AgentBroker.HubTunnelHeaders;
}

const proxyHttp = ({ broker, request, environmentId, path, headers }: Forward) => {
  const { method } = request;
  const hasBody =
    method !== "GET" && method !== "HEAD" && request.headers["content-length"] !== "0";
  return broker
    .requestHttp(environmentId, {
      method,
      path,
      headers,
      body: hasBody ? request.stream : undefined,
    })
    .pipe(Effect.map(proxiedResponse));
};

const SEND_HIGH_WATER_BYTES = 1024 * 1024;
const unavailable = () => new Socket.CloseEvent(1013, "machine unavailable");
const sendableCode = (code: number) =>
  (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
  (code >= 3000 && code <= 4999)
    ? code
    : 1000;

// Effect's WebSocket writer does not wait for the send buffer of `ws`, so wait on the TCP socket.
const drained = (transport: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (transport.writableLength <= SEND_HIGH_WATER_BYTES || transport.destroyed) {
      return resume(Effect.void);
    }
    const stop = () => transport.off("drain", done).off("close", done);
    function done() {
      stop();
      resume(Effect.void);
    }
    transport.on("drain", done).on("close", done);
    return Effect.sync(stop);
  });

// Frame pumps run for the life of the socket; a span per frame adds nothing.
const toClient = Effect.fnUntraced(
  function* (
    machine: AgentBroker.HubTunnelWebSocket,
    client: Socket.Writer,
    transport: NodeNet.Socket,
  ) {
    yield* Stream.runForEach(machine.incoming, (message) =>
      client
        .write(
          Socket.isCloseEvent(message)
            ? new Socket.CloseEvent(sendableCode(message.code), message.reason)
            : message,
        )
        .pipe(Effect.andThen(drained(transport))),
    );
  },
  (effect, _machine, client) =>
    effect.pipe(Effect.catchTags({ HubTunnelStreamError: () => client.write(unavailable()) })),
);
const toMachine = Effect.fnUntraced(
  function* (
    reader: Socket.Reader,
    machine: AgentBroker.HubTunnelWebSocket,
    _client: Socket.Writer,
  ) {
    while (true) for (const message of yield* reader.pull) yield* machine.send(message);
  },
  (effect, _reader, machine, client) =>
    effect.pipe(
      Effect.catchTags({
        SocketError: ({ reason }) =>
          reason._tag === "SocketCloseError"
            ? machine.close(sendableCode(reason.code), reason.closeReason ?? "")
            : machine.close(1001, "client socket failed"),
        HubTunnelStreamError: ({ reason }) =>
          reason !== "too_large"
            ? client.write(unavailable())
            : Effect.andThen(
                machine.close(1009, "message too big"),
                client.write(new Socket.CloseEvent(1009)),
              ),
      }),
    ),
);

const proxyWebSocket = Effect.fn("PathPrefixMachineProxy.proxyWebSocket")(function* (f: Forward) {
  const offered = f.request.headers["sec-websocket-protocol"]?.split(",") ?? [];
  const protocols = offered
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol !== "");
  const machine = yield* f.broker.openWebSocket(f.environmentId, {
    path: f.path,
    headers: f.headers,
    protocols,
  });
  // `ws` answers with the first offered protocol, and Effect's upgrade takes no other header.
  if (machine.protocol !== (protocols[0] ?? null)) return HttpServerResponse.empty({ status: 502 });
  const transport = NodeHttpServerRequest.toIncomingMessage(f.request).socket;
  const client = yield* f.request.upgrade;
  const [reader, writer] = [yield* client.reader, yield* client.writer];
  yield* Effect.ignoreCause(
    Effect.raceFirst(toClient(machine, writer, transport), toMachine(reader, machine, writer)),
  );
  return HttpServerResponse.empty();
}, Effect.scoped);

export class PathPrefixMachineProxy extends Context.Service<
  PathPrefixMachineProxy,
  {
    /** Serves `/m/<slug>/*` and the 2 machine well-known routes. Every failure is a response. */
    readonly handle: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("@t3tools/hub/proxy/PathPrefixMachineProxy") {}

const make = Effect.fn("PathPrefixMachineProxy.make")(function* (options: {
  readonly publicHost: string;
}) {
  const broker = yield* AgentBroker.AgentBroker;
  const handle = Effect.fn("PathPrefixMachineProxy.handle")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const target = parseTarget(request.url);
    if (target === undefined) return yield* hubError(request, 404, "not_found");
    yield* Effect.annotateCurrentSpan({ slug: target.slug });
    if (request.method === "GET" && target.path === "/pair") {
      const query = new URLSearchParams(target.query);
      query.set("base", `/m/${target.slug}`);
      return HttpServerResponse.redirect(`/pair?${query.toString()}`, { status: 302 });
    }
    if (!isAllowedPath(target.path)) return yield* hubError(request, 404, "not_found");
    // apps/server keeps CORS off MCP, so MCP answers its own preflight.
    const isMcp = target.path === "/mcp" || target.path.startsWith("/mcp/up/");
    if (request.method === "OPTIONS" && !isMcp) {
      return yield* hubResponse(request, HttpServerResponse.empty());
    }
    const online = yield* broker.findOnlineBySlug(target.slug);
    if (Option.isNone(online)) return yield* hubError(request, 503, "machine_offline");
    const headers = forwardedHeaders(request, target.slug, options.publicHost);
    if (hubTunnelHeaderBytes(headers) > HUB_TUNNEL_MAX_HEADER_BYTES) {
      return yield* hubError(request, 431, "headers_too_large");
    }
    const forward: Forward = {
      broker,
      request,
      environmentId: online.value,
      path: `${target.path}${target.query}`,
      headers,
    };
    const proxied: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Effect.Error<ReturnType<typeof proxyWebSocket>> | Effect.Error<ReturnType<typeof proxyHttp>>
    > =
      request.headers.upgrade?.toLowerCase() === "websocket"
        ? proxyWebSocket(forward)
        : proxyHttp(forward);
    return yield* proxied.pipe(
      Effect.catchTags({
        HubMachineOfflineError: () => hubError(request, 503, "machine_offline"),
        HubTunnelBusyError: () => hubError(request, 503, "machine_busy", { "retry-after": "1" }),
        HubTunnelStreamError: (error) =>
          hubError(request, error.reason === "timeout" ? 504 : 502, "machine_unreachable"),
        HubTunnelWebSocketRejectedError: (error) =>
          Effect.succeed(HttpServerResponse.empty({ status: error.status })),
        HttpServerError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
        SocketError: () => Effect.succeed(HttpServerResponse.empty()),
      }),
    );
  });
  return PathPrefixMachineProxy.of({ handle });
});

export const layer = (options: { readonly publicHost: string }) =>
  Layer.effect(PathPrefixMachineProxy, make(options));

const routeHandler = Effect.flatMap(PathPrefixMachineProxy, (proxy) =>
  Effect.flatMap(HttpServerRequest.HttpServerRequest, proxy.handle),
);
export const routeLayer = Layer.mergeAll(
  HttpRouter.add("*", "/m/*", routeHandler),
  HttpRouter.add("*", "/.well-known/oauth-protected-resource/m/*", routeHandler),
  HttpRouter.add("*", "/.well-known/oauth-authorization-server/m/*", routeHandler),
);
