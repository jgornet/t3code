import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopHubAuth from "../../app/DesktopHubAuth.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const HubUrl = Schema.String.check(Schema.isMaxLength(2_048));
const HubAccessToken = Schema.Struct({ accessToken: Schema.String, expiresAt: Schema.String });

const requireHubUrl = (value: string) => {
  const hubUrl = normalizeSecureRelayUrl(value);
  return hubUrl === null
    ? Effect.fail(
        new DesktopHubAuth.DesktopHubAuthError({
          operation: "sign-in",
          detail: "The Hub URL must be an https origin.",
        }),
      )
    : Effect.succeed(hubUrl);
};

export const signInToHub = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HUB_AUTH_SIGN_IN_CHANNEL,
  payload: HubUrl,
  result: HubAccessToken,
  handler: Effect.fn("desktop.ipc.hubAuth.signIn")(function* (value) {
    const hubAuth = yield* DesktopHubAuth.DesktopHubAuth;
    const windows = yield* ElectronWindow.ElectronWindow;
    const token = yield* hubAuth.signIn(yield* requireHubUrl(value));
    const window = yield* windows.currentMainOrFirst;
    if (Option.isSome(window)) yield* windows.reveal(window.value);
    return token;
  }),
});

export const readHubAccessToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HUB_AUTH_ACCESS_TOKEN_CHANNEL,
  payload: HubUrl,
  result: Schema.NullOr(HubAccessToken),
  handler: Effect.fn("desktop.ipc.hubAuth.accessToken")(function* (value) {
    const hubAuth = yield* DesktopHubAuth.DesktopHubAuth;
    return Option.getOrNull(yield* hubAuth.accessToken(yield* requireHubUrl(value)));
  }),
});

export const signOutOfHub = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HUB_AUTH_SIGN_OUT_CHANNEL,
  payload: HubUrl,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.hubAuth.signOut")(function* (value) {
    const hubAuth = yield* DesktopHubAuth.DesktopHubAuth;
    yield* hubAuth.signOut(yield* requireHubUrl(value));
  }),
});
