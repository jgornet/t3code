import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ApnsClient from "t3code-relay/src/agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "t3code-relay/src/agentActivity/ApnsProviderTokens.ts";
import type { ApnsNotificationPayload } from "t3code-relay/src/agentActivity/apnsDeliveryJobs.ts";
import * as FcmDeliveryQueueSender from "t3code-relay/src/agentActivity/FcmDeliveryQueueSender.ts";
import * as RelayConfiguration from "t3code-relay/src/Config.ts";

import { hubConfig } from "../../testkit/HubTestServer.ts";
import * as HubConfig from "../HubConfig.ts";
import * as HubApnsClient from "./HubApnsClient.ts";
import * as HubDeliveryQueues from "./HubDeliveryQueues.ts";
import * as HubRelayConfig from "./HubRelayConfig.ts";

const notification = (patch: Partial<ApnsNotificationPayload>): ApnsNotificationPayload => ({
  title: "Approval needed",
  body: "Claude wants to run a command",
  environmentId: "env-hal",
  threadId: "thread-1",
  deepLink: "t3code://threads/thread-1",
  ...patch,
});

const layerApnsClient = HubApnsClient.layer.pipe(
  Layer.provide(ApnsProviderTokens.layer),
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("makePushNotificationRequest sends nothing")),
    ),
  ),
);

const relaySettings = (env: Record<string, string>) =>
  RelayConfiguration.RelayConfiguration.pipe(
    Effect.provide(
      HubRelayConfig.layer.pipe(
        Layer.provide(Layer.succeed(HubConfig.HubConfig, hubConfig("/unused"))),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      ),
    ),
  );
const REQUIRED_SETTINGS = {
  APNS_DELIVERY_JOB_SIGNING_SECRET: "job-secret",
  CLOUD_MINT_PRIVATE_KEY: "mint-private-key",
  CLOUD_MINT_PUBLIC_KEY: "mint-public-key",
};

describe("HubApnsClient", () => {
  it.effect("adds the approval category and the activity time to an approval alert only", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const approval = apns.makePushNotificationRequest({
        token: "device-token",
        notification: notification({
          phase: "waiting_for_approval",
          updatedAt: "2026-12-17T10:00:00.000Z",
        }),
      });
      // Exactly these fields: the alert carries no command text beyond the relay title and body.
      expect(approval.payload).toEqual({
        aps: {
          alert: { title: "Approval needed", body: "Claude wants to run a command" },
          sound: "default",
          "thread-id": "env-hal/thread-1",
          category: HubApnsClient.APPROVAL_CATEGORY,
        },
        body: {
          environmentId: "env-hal",
          threadId: "thread-1",
          deepLink: "t3code://threads/thread-1",
          activityUpdatedAt: "2026-12-17T10:00:00.000Z",
        },
      });

      for (const other of [
        notification({ phase: "completed", updatedAt: "2026-12-17T10:00:00.000Z" }),
        notification({ phase: "waiting_for_input", updatedAt: "2026-12-17T10:00:00.000Z" }),
        // Without the activity time the app cannot find the approval, so the alert has no actions.
        notification({ phase: "waiting_for_approval" }),
      ]) {
        const request = { token: "device-token", notification: other };
        expect(apns.makePushNotificationRequest(request)).toEqual({
          token: "device-token",
          priority: "10",
          payload: {
            aps: {
              alert: { title: other.title, body: other.body },
              sound: "default",
              "thread-id": "env-hal/thread-1",
            },
            body: {
              environmentId: "env-hal",
              threadId: "thread-1",
              deepLink: "t3code://threads/thread-1",
            },
          },
        });
      }
    }).pipe(Effect.provide(layerApnsClient)),
  );

  it.effect("has no APNs credentials without APNS_PRIVATE_KEY, and drops Android jobs", () =>
    Effect.gen(function* () {
      expect((yield* relaySettings({ ...REQUIRED_SETTINGS, APNS_PRIVATE_KEY: " " })).apns).toBe(
        null,
      );
      expect((yield* relaySettings(REQUIRED_SETTINGS)).apns).toBe(null);
      const configured = yield* relaySettings({
        ...REQUIRED_SETTINGS,
        APNS_PRIVATE_KEY: "apns-private-key",
        APNS_ENVIRONMENT: "sandbox",
        APNS_TEAM_ID: "team",
        APNS_KEY_ID: "key",
        APNS_BUNDLE_ID: "com.example.t3",
      });
      expect(configured.apns).toMatchObject({
        environment: "sandbox",
        teamId: "team",
        keyId: "key",
        bundleId: "com.example.t3",
      });
      expect(Redacted.value(configured.apns!.privateKey)).toBe("apns-private-key");

      const fcm = yield* FcmDeliveryQueueSender.FcmDeliveryQueueSender.pipe(
        Effect.provide(HubDeliveryQueues.layerFcmSender),
      );
      // The sender has no FCM client: an Android job ends here.
      yield* fcm.send({
        userId: "google-owner",
        deviceId: "android-1",
        token: "fcm-token",
        state: null,
        queuedAt: 0,
      });
    }),
  );
});
