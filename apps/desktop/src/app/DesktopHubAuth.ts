import type { DesktopHubAccessToken } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export class DesktopHubAuthError extends Schema.TaggedError<DesktopHubAuthError>()(
  "DesktopHubAuthError",
  {
    operation: Schema.Literals(["sign-in", "exchange", "refresh", "sign-out", "keychain"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Hub sign-in failed during ${this.operation}: ${this.detail}`;
  }
}

export class DesktopHubAuth extends Context.Service<
  DesktopHubAuth,
  {
    /** Opens the system browser and waits at most 5 minutes for `t3code://auth/callback`. */
    readonly signIn: (hubUrl: string) => Effect.Effect<DesktopHubAccessToken, DesktopHubAuthError>;
    /** None when no refresh token is kept for `hubUrl`, or when the hub refused it. */
    readonly accessToken: (
      hubUrl: string,
    ) => Effect.Effect<Option.Option<DesktopHubAccessToken>, DesktopHubAuthError>;
    readonly signOut: (hubUrl: string) => Effect.Effect<void, DesktopHubAuthError>;
  }
>()("@t3tools/desktop/app/DesktopHubAuth") {}

// DesktopClerk routes deep links before this service exists, so waiting sign-ins live here.
const pendingCallbacks = new Map<string, Deferred.Deferred<URL>>();
const signInError = (detail: string) => new DesktopHubAuthError({ operation: "sign-in", detail });

/** Consumes every `t3code://auth/callback` link; only a waiting `state` gets the answer. */
export function deliverHubAuthCallback(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (
    !/^t3code(-dev)?:$/.test(url.protocol) ||
    url.host !== "auth" ||
    url.pathname !== "/callback"
  ) {
    return false;
  }
  const pending = pendingCallbacks.get(url.searchParams.get("state") ?? "");
  if (pending !== undefined) Deferred.doneUnsafe(pending, Effect.succeed(url));
  return true;
}

const sendHub = (
  httpClient: HttpClient.HttpClient,
  operation: DesktopHubAuthError["operation"],
  request: HttpClientRequest.HttpClientRequest,
) =>
  httpClient.execute(request).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopHubAuthError({ operation, detail: "The hub could not be reached.", cause }),
    ),
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () =>
        Effect.fail(
          new DesktopHubAuthError({ operation, detail: "The hub did not answer within 10 s." }),
        ),
    }),
  );

const HubAccessToken = Schema.Struct({ accessToken: Schema.String, expiresAt: Schema.String });
const HubExchange = Schema.Struct({ ...HubAccessToken.fields, refreshToken: Schema.String });
const HubTokenFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    hubUrl: Schema.String,
    encryptedRefreshToken: Schema.String,
  }),
);
const decodeHubTokenFile = Schema.decodeEffect(HubTokenFile);
const encodeHubTokenFile = Schema.encodeEffect(HubTokenFile);
const keychainError = (detail: string) => (cause?: unknown) =>
  new DesktopHubAuthError({ operation: "keychain", detail, cause });

// The file names its Hub URL, so a changed Hub URL override reads as signed out.
const makeRefreshTokenStore = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const tokenPath = path.join(environment.stateDir, "hub-auth.json");

  const read = Effect.fn("DesktopHubAuth.readRefreshToken")(function* (hubUrl: string) {
    const raw = yield* fileSystem.readFileString(tokenPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError(keychainError("Could not read the hub sign-in.")),
    );
    if (Option.isNone(raw)) return Option.none<string>();
    const file = yield* decodeHubTokenFile(raw.value).pipe(
      Effect.mapError(keychainError("The hub sign-in file is not valid.")),
    );
    if (file.hubUrl !== hubUrl) return Option.none<string>();
    const bytes = yield* Effect.fromResult(Base64.decode(file.encryptedRefreshToken)).pipe(
      Effect.mapError(keychainError("The hub sign-in file is not valid.")),
    );
    const token = yield* safeStorage
      .decryptString(bytes)
      .pipe(Effect.mapError(keychainError("The OS keychain could not decrypt the hub sign-in.")));
    return Option.some(token);
  });

  const write = Effect.fn("DesktopHubAuth.writeRefreshToken")(function* (
    hubUrl: string,
    token: string,
  ) {
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.mapError(keychainError("The OS keychain did not answer.")),
    );
    if (!available) return yield* keychainError("The OS keychain is not available.")();
    const encrypted = yield* safeStorage
      .encryptString(token)
      .pipe(Effect.mapError(keychainError("The OS keychain could not encrypt the hub sign-in.")));
    const contents = yield* encodeHubTokenFile({
      version: 1,
      hubUrl,
      encryptedRefreshToken: Base64.encode(encrypted),
    }).pipe(Effect.mapError(keychainError("Could not save the hub sign-in.")));
    const tempPath = `${tokenPath}.${process.pid}.tmp`;
    yield* fileSystem
      .makeDirectory(environment.stateDir, { recursive: true })
      .pipe(
        Effect.andThen(fileSystem.writeFileString(tempPath, contents, { mode: 0o600 })),
        Effect.andThen(fileSystem.rename(tempPath, tokenPath)),
        Effect.mapError(keychainError("Could not save the hub sign-in.")),
      );
  });

  const remove = fileSystem
    .remove(tokenPath, { force: true })
    .pipe(Effect.mapError(keychainError("Could not remove the hub sign-in.")));
  return { read, write, remove };
});

const decodeBody =
  <A, I>(operation: DesktopHubAuthError["operation"], schema: Schema.Codec<A, I>) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.mapError(
        (cause) =>
          new DesktopHubAuthError({
            operation,
            detail: `The hub answered ${response.status}.`,
            cause,
          }),
      ),
    );

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const shell = yield* ElectronShell.ElectronShell;
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const store = yield* makeRefreshTokenStore;
  const post = (hubUrl: string, path: string) => HttpClientRequest.post(new URL(path, hubUrl));
  return DesktopHubAuth.of({
    signIn: Effect.fn("DesktopHubAuth.signIn")(function* (hubUrl) {
      const state = Base64Url.encode(yield* random.randomBytes(16));
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier));
      const start = new URL("/api/hub/auth/google/start", hubUrl);
      start.searchParams.set(
        "redirect_uri",
        `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}://auth/callback`,
      );
      start.searchParams.set("code_challenge", Base64Url.encode(challenge));
      start.searchParams.set("state", state);
      const answer = yield* Deferred.make<URL>();
      pendingCallbacks.set(state, answer);
      const callback = yield* shell.openExternal(start.href).pipe(
        Effect.flatMap((opened) =>
          opened ? Deferred.await(answer) : Effect.fail(signInError("The browser did not open.")),
        ),
        Effect.timeoutOrElse({
          duration: Duration.minutes(5),
          orElse: () => Effect.fail(signInError("The browser sent no answer within 5 minutes.")),
        }),
        Effect.ensuring(Effect.sync(() => pendingCallbacks.delete(state))),
      );
      const code = callback.searchParams.get("code");
      if (code === null) {
        return yield* signInError(callback.searchParams.get("error") ?? "The hub sent no code.");
      }
      const request = post(hubUrl, "/api/hub/auth/exchange").pipe(
        HttpClientRequest.bodyJsonUnsafe({ code, codeVerifier: verifier }),
      );
      const { refreshToken, ...token } = yield* sendHub(httpClient, "exchange", request).pipe(
        Effect.flatMap(decodeBody("exchange", HubExchange)),
      );
      yield* store.write(hubUrl, refreshToken);
      return token;
    }),
    accessToken: Effect.fn("DesktopHubAuth.accessToken")(function* (hubUrl) {
      const refreshToken = yield* store.read(hubUrl);
      if (Option.isNone(refreshToken)) return Option.none();
      const request = post(hubUrl, "/api/hub/auth/token").pipe(
        HttpClientRequest.bearerToken(refreshToken.value),
      );
      const response = yield* sendHub(httpClient, "refresh", request);
      if (response.status === 401) return yield* store.remove.pipe(Effect.as(Option.none()));
      return Option.some(yield* decodeBody("refresh", HubAccessToken)(response));
    }),
    // The local token goes first, so a failed revoke never leaves the desktop signed in.
    signOut: Effect.fn("DesktopHubAuth.signOut")(function* (hubUrl) {
      const refreshToken = yield* store
        .read(hubUrl)
        .pipe(Effect.orElseSucceed(() => Option.none<string>()));
      yield* store.remove;
      if (Option.isNone(refreshToken)) return;
      const request = post(hubUrl, "/api/hub/auth/logout").pipe(
        HttpClientRequest.bearerToken(refreshToken.value),
      );
      yield* sendHub(httpClient, "sign-out", request).pipe(
        Effect.catch((error) => Effect.logWarning("Could not revoke the hub session.", { error })),
      );
    }),
  });
});

export const layer = Layer.effect(DesktopHubAuth, make);
