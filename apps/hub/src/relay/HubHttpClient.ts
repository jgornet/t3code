import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

import * as HubConfig from "../HubConfig.ts";
import * as PathPrefixMachineProxy from "../proxy/PathPrefixMachineProxy.ts";

/** Fetch, but no hairpin through the ingress for a request to one of this hub's machines. */
const make = Effect.gen(function* () {
  const hub = yield* HubConfig.HubConfig;
  const proxy = yield* PathPrefixMachineProxy.PathPrefixMachineProxy;
  const fetchClient = yield* HttpClient.HttpClient;
  return HttpClient.make((request, url, signal) => {
    if (url.origin !== hub.publicOrigin || !url.pathname.startsWith("/m/")) {
      return fetchClient.execute(request);
    }
    const transportError = (cause: unknown) =>
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, cause }),
      });
    // The relay sends JSON from `HttpApiClient`, so a buffered body covers every call.
    if (request.body._tag !== "Empty" && request.body._tag !== "Uint8Array") {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.EncodeError({
            request,
            description: "In-process machine requests need a buffered body",
          }),
        }),
      );
    }
    const body = request.body._tag === "Uint8Array" ? request.body.body : undefined;
    return Effect.gen(function* () {
      const webRequest = yield* Effect.try({
        try: () =>
          new Request(url, {
            method: request.method,
            headers: request.headers,
            signal,
            ...(body === undefined ? {} : { body }),
          }),
        catch: transportError,
      });
      const response = HttpServerResponse.toWeb(
        yield* proxy.handle(HttpServerRequest.fromWeb(webRequest)),
        { context: yield* Effect.context<never>() },
      );
      // A proxied body holds 1 of the 256 stream slots of the machine. Read it whole here, and
      // cancel it if the relay gives up first (its 10 s timeout interrupts this fiber).
      const bytes = yield* Effect.tryPromise({
        try: () => response.arrayBuffer(),
        catch: transportError,
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => void response.body?.cancel().catch(() => undefined)),
        ),
      );
      const nullBody = [204, 205, 304].includes(response.status);
      return HttpClientResponse.fromWeb(
        request,
        new Response(nullBody ? null : bytes, {
          status: response.status,
          headers: response.headers,
        }),
      );
    });
  });
});

export const layer = Layer.effect(HttpClient.HttpClient, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
