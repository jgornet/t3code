// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes a Node server, and only one can set a header before the router runs.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpStaticServer from "effect/http/HttpStaticServer";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RelayHttpApi from "t3code-relay/src/http/Api.ts";
import * as RelayRuntime from "t3code-relay/src/runtime.ts";

import * as HubAuthHttp from "./auth/HubAuthHttp.ts";
import * as AgentBroker from "./broker/AgentBroker.ts";
import * as HubConfig from "./HubConfig.ts";
import * as PathPrefixMachineProxy from "./proxy/PathPrefixMachineProxy.ts";
import * as HubRuntime from "./runtime.ts";

/**
 * The relay keys its host-request limit on `cf-connecting-ip`. A client must not choose it:
 * the hub overwrites it with the `X-Real-IP` that ingress-nginx sets, or the socket peer.
 * TLS ends at the ingress, so the request also gets the public origin: DPoP proofs sign it.
 */
const withTrustedClientIp =
  (publicOrigin: string) =>
  <E, R>(httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const clientIp =
        request.headers["x-real-ip"]?.trim() ||
        Option.getOrElse(request.remoteAddress, () => "unknown");
      const trusted = request.modify({
        protocol: "https",
        headers: Headers.setAll(request.headers, {
          host: new URL(publicOrigin).host,
          "cf-connecting-ip": clientIp,
        }),
      });
      return httpEffect.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, trusted));
    });

// `makeRelayRoutes` also adds `GET /` and a catch-all 404, so the hub mounts the built relay app by prefix.
const layerRelayRoutes = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const hub = yield* HubConfig.HubConfig;
    const relayHttp = withTrustedClientIp(hub.publicOrigin)(
      yield* RelayRuntime.makeRelayHttpEffect(HubRuntime.layerRelayHttpApp),
    );
    for (const path of ["/health", "/v1/*", "/v2/*"] as const) {
      yield* router.add("*", path, relayHttp);
    }
  }),
);

// The SPA fallback must not answer API or metadata paths that no route serves. The more
// specific routes of `HubAuthHttp`, `AgentBroker` and `PathPrefixMachineProxy` win over these.
const layerUnservedRoutes = Layer.mergeAll(
  HttpRouter.add("*", "/api/*", HttpServerResponse.empty({ status: 404 })),
  HttpRouter.add("*", "/.well-known/*", HttpServerResponse.empty({ status: 404 })),
);

const layerStatic = Layer.unwrap(
  Effect.map(HubConfig.HubConfig, (hub) =>
    HttpStaticServer.layer({ root: hub.webRoot, spa: true, cacheControl: "no-cache" }),
  ),
);

/**
 * Set on the Node response before any handler runs, so it also covers router errors and
 * 404s (decision 56). Node merges it with the headers the handler writes later.
 */
export const makeNodeServer = () => {
  const server = NodeHttp.createServer();
  server.prependListener("request", (_request, response) =>
    response.setHeader("x-robots-tag", "noindex"),
  );
  return server;
};

// NodeHttpServer closes open WebSockets with 1001 in its graceful shutdown, so each connector reconnects.
const layerNodeHttpServer = Layer.unwrap(
  Effect.map(HubConfig.HubConfig, (hub) =>
    NodeHttpServer.layer(makeNodeServer, {
      host: "0.0.0.0",
      port: hub.port,
      gracefulShutdownTimeout: "10 seconds",
    }),
  ),
);

/** The hub routes on an `HttpServer`, over the services of `HubRuntime`. */
export const layerHttp = HttpRouter.serve(
  Layer.mergeAll(
    layerRelayRoutes,
    HubAuthHttp.layer,
    AgentBroker.routeLayer,
    PathPrefixMachineProxy.routeLayer,
    layerUnservedRoutes,
    layerStatic,
  ),
  { routerConfig: RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG },
);

export const layer = layerHttp.pipe(
  Layer.provide(layerNodeHttpServer),
  Layer.provide(HubRuntime.layer),
);
