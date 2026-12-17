import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and base URL, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test");
      expect(yield* metadataClient(first, "https://a.test/?x=1")).toBe(client);
      const prefixed = yield* metadataClient(first, "https://a.test/m/hal");
      expect(prefixed).not.toBe(client);
      expect(yield* metadataClient(first, "https://a.test/m/hal/")).toBe(prefixed);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore(prefixed.descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual([
        "https://b.test/.well-known/t3/environment",
        "https://a.test/m/hal/.well-known/t3/environment",
      ]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/m/hal").metadata.descriptor()).toBe(
        "https://b.test/m/hal/.well-known/t3/environment",
      );
    }),
  );
});
