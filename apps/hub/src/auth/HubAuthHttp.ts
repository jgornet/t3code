import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as HubConfig from "../HubConfig.ts";
import * as HubAuth from "./HubAuth.ts";

export const HUB_REFRESH_COOKIE = "t3_hub_refresh";
const COOKIE = { httpOnly: true, secure: true, sameSite: "lax", path: "/api/hub/auth" } as const;
// Wildcard and no credentials, like the relay API: the desktop renderer calls these with a bearer.
const HEADERS = { "cache-control": "no-store", "access-control-allow-origin": "*" };
const STATUS = {
  invalid_request: 400,
  invalid_state: 400,
  invalid_code: 400,
  invalid_refresh_token: 401,
  email_not_allowed: 403,
  google_failed: 502,
  unavailable: 503,
} as const;
const ExchangeRequest = Schema.Struct({ code: Schema.String, codeVerifier: Schema.String });

const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: HEADERS });
const catchAuth = <R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, HubAuth.HubAuthError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      HubAuthError: (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: error.reason },
            { status: STATUS[error.reason], headers: HEADERS },
          ),
        ),
    }),
  );
const query = (request: HttpServerRequest.HttpServerRequest, name: string) =>
  new URL(request.url, "http://hub.invalid").searchParams.get(name) ?? undefined;

/** A bearer from desktop and mobile. The cookie only from a same-origin browser request. */
export const presentedRefreshToken = (
  request: HttpServerRequest.HttpServerRequest,
  publicOrigin: string,
) => {
  const bearer = /^Bearer +(\S+)$/iu.exec(request.headers.authorization ?? "")?.[1];
  if (bearer !== undefined) return bearer;
  const cookie = request.cookies[HUB_REFRESH_COOKIE];
  return cookie !== undefined && request.headers.origin === publicOrigin ? cookie : null;
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* HubAuth.HubAuth;
    const hub = yield* HubConfig.HubConfig;
    const withToken = <A>(
      request: HttpServerRequest.HttpServerRequest,
      use: (token: string) => Effect.Effect<A, HubAuth.HubAuthError>,
    ) => {
      const token = presentedRefreshToken(request, hub.publicOrigin);
      return token === null
        ? Effect.fail(new HubAuth.HubAuthError({ reason: "invalid_refresh_token" }))
        : use(token);
    };
    const redirect = (url: string) =>
      HttpServerResponse.redirect(url, { headers: { "cache-control": "no-store" } });
    return Layer.mergeAll(
      HttpRouter.add("GET", "/api/hub/auth/google/start", (request) =>
        auth
          .start({
            redirectUri: query(request, "redirect_uri") ?? "",
            codeChallenge: query(request, "code_challenge") ?? "",
            state: query(request, "state") ?? "",
          })
          .pipe(Effect.map(redirect), catchAuth),
      ),
      HttpRouter.add("GET", "/api/hub/auth/google/callback", (request) =>
        auth
          .callback({
            code: query(request, "code"),
            state: query(request, "state"),
            error: query(request, "error"),
          })
          .pipe(Effect.map(redirect), catchAuth),
      ),
      HttpRouter.add(
        "POST",
        "/api/hub/auth/exchange",
        HttpServerRequest.schemaBodyJson(ExchangeRequest).pipe(
          Effect.mapError(
            (cause) => new HubAuth.HubAuthError({ reason: "invalid_request", cause }),
          ),
          Effect.flatMap(auth.exchange),
          Effect.map(({ refreshToken, webCookie, ...access }) =>
            webCookie
              ? HttpServerResponse.setCookieUnsafe(json(access), HUB_REFRESH_COOKIE, refreshToken, {
                  ...COOKIE,
                  maxAge: "90 days",
                })
              : json({ ...access, refreshToken }),
          ),
          catchAuth,
        ),
      ),
      HttpRouter.add("POST", "/api/hub/auth/token", (request) =>
        withToken(request, auth.refresh).pipe(Effect.map(json), catchAuth),
      ),
      HttpRouter.add("POST", "/api/hub/auth/logout", (request) =>
        withToken(request, auth.logout).pipe(
          Effect.catchTags({ HubAuthError: () => Effect.void }),
          Effect.as(
            HttpServerResponse.setCookieUnsafe(
              HttpServerResponse.empty({ status: 204, headers: HEADERS }),
              HUB_REFRESH_COOKIE,
              "",
              { ...COOKIE, maxAge: 0 },
            ),
          ),
        ),
      ),
      HttpRouter.add(
        "OPTIONS",
        "/api/hub/auth/*",
        HttpServerResponse.empty({
          status: 204,
          headers: {
            ...HEADERS,
            "access-control-allow-methods": "POST",
            "access-control-allow-headers": "authorization, content-type",
          },
        }),
      ),
    );
  }),
);
