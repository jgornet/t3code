import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as AccountEmails from "t3code-relay/src/accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "t3code-relay/src/agentActivity/AgentActivityPublisher.ts";
import * as HostRequests from "t3code-relay/src/environments/HostRequests.ts";
import * as HookForwarder from "t3code-relay/src/hooks/HookForwarder.ts";
import * as HookInbox from "t3code-relay/src/hooks/HookInbox.ts";
import * as MobileTelemetry from "t3code-relay/src/mobileTelemetry/MobileTelemetry.ts";

const noInbox =
  (operation: HookInbox.HookInboxError["operation"]) =>
  ({ endpointKey }: { readonly endpointKey: string }) =>
    Effect.fail(
      new HookInbox.HookInboxError({ operation, endpointKey, cause: "t3-hub holds no webhooks" }),
    );
export const layerHookInbox = Layer.succeed(
  HookInbox.HookInbox,
  HookInbox.HookInbox.of({ hold: noInbox("hold"), wake: noInbox("wake"), clear: noInbox("clear") }),
);

export const layerAccountEmails = Layer.succeed(
  AccountEmails.AccountEmails,
  AccountEmails.AccountEmails.of({
    sendDeletionNotice: Effect.fn("HubAccountEmails.sendDeletionNotice")(function* () {
      return yield* new AccountEmails.AccountEmailFailed({
        cause: "t3-hub sends no account email",
      });
    }),
  }),
);

// The Design table: mobile telemetry is accepted and dropped.
export const layerMobileTelemetry = Layer.succeed(
  MobileTelemetry.MobileTelemetry,
  MobileTelemetry.MobileTelemetry.of({
    handle: Effect.fn("HubMobileTelemetry.handle")(() =>
      Effect.succeed(HttpServerResponse.empty({ status: 202 })),
    ),
  }),
);

const MAX_TRACKED_KEYS = 10_000;
// One replica (consideration 24), so a fixed window per key in memory replaces Cloudflare RateLimit.
const makeWindowLimiter = (rule: { readonly limit: number; readonly periodSeconds: number }) => {
  const windows = new Map<string, { readonly startedAtMs: number; count: number }>();
  const periodMs = rule.periodSeconds * 1_000;
  return (key: string) =>
    Effect.map(Clock.currentTimeMillis, (nowMs) => {
      if (windows.size >= MAX_TRACKED_KEYS) {
        for (const [tracked, entry] of windows) {
          if (nowMs - entry.startedAtMs >= periodMs) windows.delete(tracked);
        }
      }
      const entry = windows.get(key);
      if (entry !== undefined && nowMs - entry.startedAtMs < periodMs) {
        entry.count += 1;
        return entry.count <= rule.limit;
      }
      if (windows.size >= MAX_TRACKED_KEYS) return false;
      windows.set(key, { startedAtMs: nowMs, count: 1 });
      return true;
    });
};

export const layerHostRequestRateLimiter = Layer.sync(HostRequests.HostRequestRateLimiter, () => ({
  allowCreate: makeWindowLimiter(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT),
}));
export const layerAgentActivityPublishRateLimiter = Layer.sync(
  AgentActivityPublisher.AgentActivityPublishRateLimiter,
  () => ({ allow: makeWindowLimiter(AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT) }),
);
// With no managed endpoint namespace no hook endpoint resolves, so every hook gets 404 anyway.
export const layerHookRateLimiter = Layer.succeed(HookForwarder.HookRateLimiter, {
  allowHook: Effect.fn("HubHookRateLimiter.allowHook")(() => Effect.succeed(true)),
  allowEndpoint: Effect.fn("HubHookRateLimiter.allowEndpoint")(() => Effect.succeed(true)),
});
