import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

import { HUB_ORIGIN, hubConfig } from "../../testkit/HubTestServer.ts";
import * as HubConfig from "../HubConfig.ts";
import * as PathPrefixMachineProxy from "../proxy/PathPrefixMachineProxy.ts";
import * as HubHttpClient from "./HubHttpClient.ts";

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly contentType: string | undefined;
  readonly body: string;
}

/** `HubHttpClient` over a proxy that records each request, beside a real server for the rest. */
const makeClient = Effect.gen(function* () {
  const seen: Array<Seen> = [];
  const proxy = PathPrefixMachineProxy.PathPrefixMachineProxy.of({
    handle: Effect.fn("TestProxy.handle")(function* (request) {
      const body = yield* Effect.orDie(request.text);
      seen.push({
        method: request.method,
        url: request.url,
        contentType: request.headers["content-type"],
        body,
      });
      return request.url.endsWith("/empty")
        ? HttpServerResponse.empty({ status: 204 })
        : HttpServerResponse.jsonUnsafe({ answered: body }, { status: 201 });
    }),
  });
  const outside = yield* Layer.build(
    HttpRouter.serve(HttpRouter.add("GET", "/m/hal/outside", HttpServerResponse.text("fetched")), {
      disableListenLog: true,
    }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
  );
  const client = yield* HttpClient.HttpClient.pipe(
    Effect.provide(
      HubHttpClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HubConfig.HubConfig, hubConfig("/unused")),
            Layer.succeed(PathPrefixMachineProxy.PathPrefixMachineProxy, proxy),
          ),
        ),
      ),
    ),
  );
  return {
    seen,
    client,
    outsideOrigin: HttpServer.formatAddress(Context.get(outside, HttpServer.HttpServer).address),
  };
});

describe("HubHttpClient", () => {
  it.live("sends a hub-origin /m/<slug> request into the proxy in process", () =>
    Effect.gen(function* () {
      const hub = yield* makeClient;
      const response = yield* hub.client.execute(
        HttpClientRequest.post(`${HUB_ORIGIN}/m/hal/api/t3-connect/health?x=1`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ proof: "p" }),
        ),
      );
      expect(response.status).toBe(201);
      expect(yield* response.json).toEqual({ answered: '{"proof":"p"}' });
      expect(hub.seen).toEqual([
        {
          method: "POST",
          url: "/m/hal/api/t3-connect/health?x=1",
          contentType: "application/json",
          body: '{"proof":"p"}',
        },
      ]);

      const empty = yield* hub.client.execute(HttpClientRequest.get(`${HUB_ORIGIN}/m/hal/empty`));
      expect(empty.status).toBe(204);
      expect(yield* empty.text).toBe("");
    }).pipe(Effect.scoped),
  );

  it.live("fetches every other origin over the network", () =>
    Effect.gen(function* () {
      const hub = yield* makeClient;
      const response = yield* hub.client.execute(
        HttpClientRequest.get(`${hub.outsideOrigin}/m/hal/outside`),
      );
      expect(yield* response.text).toBe("fetched");
      expect(hub.seen).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
