import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ApnsClient from "t3code-relay/src/agentActivity/ApnsClient.ts";

/** The category that `apps/mobile` registers with the actions `Approve Once` and `Deny`. */
export const APPROVAL_CATEGORY = "APPROVAL_CATEGORY";

interface PushPayload {
  readonly aps: Readonly<Record<string, unknown>>;
  readonly body: Readonly<Record<string, unknown>>;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPushPayload = (value: unknown): value is PushPayload =>
  isRecord(value) && isRecord(value.aps) && isRecord(value.body);

export const layer = Layer.effect(
  ApnsClient.ApnsClient,
  Effect.gen(function* () {
    const relay = yield* ApnsClient.ApnsClient;
    return ApnsClient.ApnsClient.of({
      ...relay,
      makePushNotificationRequest: (input) => {
        const request = relay.makePushNotificationRequest(input);
        const { phase, updatedAt } = input.notification;
        if (
          phase !== "waiting_for_approval" ||
          updatedAt === undefined ||
          !isPushPayload(request.payload)
        ) {
          return request;
        }
        return {
          ...request,
          payload: {
            aps: { ...request.payload.aps, category: APPROVAL_CATEGORY },
            body: { ...request.payload.body, activityUpdatedAt: updatedAt },
          },
        };
      },
    });
  }),
).pipe(Layer.provide(ApnsClient.layer));
