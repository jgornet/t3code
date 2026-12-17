import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopHubAuth from "./DesktopHubAuth.ts";

const HUB = "https://hub.example.test";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const TOKEN = { accessToken: "access-1", expiresAt: "2026-12-17T01:00:00.000Z" };

type HubRoute = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<Response, HttpClientError.HttpClientError>;

const layerSafeStorage = Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
  isEncryptionAvailable: Effect.succeed(true),
  encryptString: (value) => Effect.succeed(textEncoder.encode(`encrypted:${value}`)),
  decryptString: (value) => Effect.succeed(textDecoder.decode(value).replace(/^encrypted:/, "")),
  selectedStorageBackend: Effect.succeedNone,
} satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);

/** A browser that follows the sign-in page at once and lands on `callback(start)`. */
const answeringBrowser = (callback: (start: URL) => string) =>
  Layer.succeed(ElectronShell.ElectronShell, {
    ...ElectronShell.make,
    openExternal: (url) =>
      Effect.sync(() => DesktopHubAuth.deliverHubAuthCallback(callback(new URL(String(url))))),
  });

const requestBody = (request: HttpClientRequest.HttpClientRequest): unknown =>
  request.body._tag === "Uint8Array" ? JSON.parse(textDecoder.decode(request.body.body)) : null;

function layerFor(baseDir: string, hub: HubRoute, shell: Layer.Layer<ElectronShell.ElectronShell>) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  const layerHttpClient = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      hub(request).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
    ),
  );
  return DesktopHubAuth.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerEnvironment,
        layerSafeStorage,
        layerHttpClient,
        shell,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
}

const withHubAuth = <A, E>(
  hub: HubRoute,
  shell: Layer.Layer<ElectronShell.ElectronShell>,
  effect: Effect.Effect<
    A,
    E,
    | DesktopHubAuth.DesktopHubAuth
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-desktop-hub-auth-" });
    return yield* effect.pipe(Effect.provide(layerFor(baseDir, hub, shell)));
  }).pipe(Effect.provide(NodeServices.layer));

const tokenPath = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  return path.join(environment.stateDir, "hub-auth.json");
});

const unexpectedRequest: HubRoute = (request) => Effect.die(`unexpected ${request.url}`);

describe("DesktopHubAuth", () => {
  it("consumes only t3code auth callback links", () => {
    assert.isFalse(DesktopHubAuth.deliverHubAuthCallback("t3code://app/threads"));
    assert.isFalse(DesktopHubAuth.deliverHubAuthCallback("https://hub.example.test/auth/callback"));
    assert.isFalse(DesktopHubAuth.deliverHubAuthCallback("not a url"));
    assert.isTrue(DesktopHubAuth.deliverHubAuthCallback("t3code://auth/callback?state=unknown"));
    assert.isTrue(DesktopHubAuth.deliverHubAuthCallback("t3code-dev://auth/callback?code=c"));
  });

  it.effect(
    "signs in with PKCE through the deep link and keeps the refresh token encrypted",
    () => {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const opened: Array<URL> = [];
      const hub: HubRoute = (request) =>
        Effect.sync(() => {
          requests.push(request);
          const { pathname } = new URL(request.url);
          if (pathname === "/api/hub/auth/exchange") {
            return Response.json({ ...TOKEN, refreshToken: "refresh-1" });
          }
          if (pathname === "/api/hub/auth/token") return Response.json(TOKEN);
          return new Response(null, { status: 404 });
        });
      const shell = answeringBrowser((start) => {
        opened.push(start);
        return `t3code://auth/callback?code=code-1&state=${start.searchParams.get("state")}`;
      });
      return withHubAuth(
        hub,
        shell,
        Effect.gen(function* () {
          const hubAuth = yield* DesktopHubAuth.DesktopHubAuth;
          const fileSystem = yield* FileSystem.FileSystem;

          assert.deepStrictEqual(yield* hubAuth.signIn(HUB), TOKEN);
          const exchange = requests[0];
          assert.strictEqual(exchange?.url, `${HUB}/api/hub/auth/exchange`);
          const { code, codeVerifier } = requestBody(exchange!) as Record<string, string>;
          assert.strictEqual(code, "code-1");
          const start = opened[0]!;
          assert.strictEqual(start.pathname, "/api/hub/auth/google/start");
          assert.strictEqual(start.searchParams.get("redirect_uri"), "t3code://auth/callback");
          const challenge = yield* Effect.promise(() =>
            crypto.subtle.digest("SHA-256", textEncoder.encode(codeVerifier)),
          );
          assert.strictEqual(
            start.searchParams.get("code_challenge"),
            Base64Url.encode(new Uint8Array(challenge)),
          );

          const file = JSON.parse(yield* fileSystem.readFileString(yield* tokenPath));
          assert.strictEqual(file.hubUrl, HUB);
          const encrypted = Result.getOrThrow(Base64.decode(file.encryptedRefreshToken));
          assert.strictEqual(textDecoder.decode(encrypted), "encrypted:refresh-1");

          assert.deepStrictEqual(
            yield* hubAuth.accessToken("https://other.example.test"),
            Option.none(),
          );
          assert.deepStrictEqual(yield* hubAuth.accessToken(HUB), Option.some(TOKEN));
          assert.strictEqual(requests[1]?.headers.authorization, "Bearer refresh-1");
        }),
      );
    },
  );

  it.effect("a refused refresh token and a failed revoke both leave the desktop signed out", () => {
    let tokenStatus = 401;
    const hub: HubRoute = (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/hub/auth/exchange") {
        return Effect.succeed(Response.json({ ...TOKEN, refreshToken: "refresh-1" }));
      }
      if (pathname === "/api/hub/auth/token") {
        return Effect.succeed(new Response(null, { status: tokenStatus }));
      }
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      );
    };
    const shell = answeringBrowser(
      (start) => `t3code://auth/callback?code=c&state=${start.searchParams.get("state")}`,
    );
    return withHubAuth(
      hub,
      shell,
      Effect.gen(function* () {
        const hubAuth = yield* DesktopHubAuth.DesktopHubAuth;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* tokenPath;

        yield* hubAuth.signIn(HUB);
        assert.deepStrictEqual(yield* hubAuth.accessToken(HUB), Option.none());
        assert.isFalse(yield* fileSystem.exists(path));

        tokenStatus = 200;
        yield* hubAuth.signIn(HUB);
        yield* hubAuth.signOut(HUB);
        assert.isFalse(yield* fileSystem.exists(path));
        assert.deepStrictEqual(yield* hubAuth.accessToken(HUB), Option.none());
      }),
    );
  });

  it.effect("gives up after 5 minutes and forgets the waiting sign-in", () => {
    const states: Array<string> = [];
    return Effect.gen(function* () {
      const opened = yield* Deferred.make<string>();
      const shell = Layer.succeed(ElectronShell.ElectronShell, {
        ...ElectronShell.make,
        openExternal: (url) => {
          const state = new URL(String(url)).searchParams.get("state") ?? "";
          states.push(state);
          return Deferred.succeed(opened, state).pipe(Effect.as(true));
        },
      });
      yield* withHubAuth(
        unexpectedRequest,
        shell,
        Effect.gen(function* () {
          const hubAuth = yield* DesktopHubAuth.DesktopHubAuth;
          const signIn = yield* Effect.forkChild(hubAuth.signIn(HUB));
          const state = yield* Deferred.await(opened);
          yield* TestClock.adjust("5 minutes");
          const exit = yield* Fiber.await(signIn);
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "within 5 minutes");
          // A late answer is consumed and reaches no exchange request.
          assert.isTrue(
            DesktopHubAuth.deliverHubAuthCallback(`t3code://auth/callback?code=c&state=${state}`),
          );
        }),
      );
      assert.strictEqual(states.length, 1);
    });
  });
});
