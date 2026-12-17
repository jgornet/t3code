import { EnvironmentId } from "@t3tools/contracts";
import type { RelayHostRequestStatus } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { relayHostRequests } from "t3code-relay/src/persistence/schema.ts";

import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import { fallbackHubSlug } from "./hubSlug.ts";
import * as HubMachines from "./HubMachines.ts";
import { sha256Utf8 } from "./schema.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const envD = EnvironmentId.make("env-d");

const makeMachines = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
  const machines = yield* HubMachines.HubMachines.pipe(
    Effect.provide(HubMachines.layer.pipe(Layer.provide(hubDb.layer))),
  );
  let requests = 0;
  const hostRequest = (input: {
    readonly environmentId: EnvironmentId;
    readonly hostName: string;
    readonly approverUserId: string;
    readonly status: RelayHostRequestStatus;
  }) => {
    requests += 1;
    return Effect.promise(() =>
      hubDb.db.insert(relayHostRequests).values({
        requestId: `hr_request_${String(requests).padStart(8, "0")}`,
        environmentId: input.environmentId,
        environmentPublicKey: "public-key",
        hostKeyThumbprint: `thumbprint-${requests}`,
        addressDigest: "address-digest",
        managedTunnelsEnabled: false,
        reportedJson: { hostName: input.hostName, platform: "linux", arch: "x64", version: "1" },
        status: input.status,
        approverUserId: input.approverUserId,
        createdAt: "2026-12-01T00:00:00.000Z",
        lastSeenAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2026-12-01T00:10:00.000Z",
        decidedAt: `2026-12-01T00:0${requests}:00.000Z`,
      }),
    );
  };
  return { machines, hostRequest };
});

const token = (value: string) => sha256Utf8(value);

describe("HubMachines", () => {
  it.effect(
    "takes the host-name slug, keeps it on relink and replaces the same user's machine",
    () =>
      Effect.gen(function* () {
        const { machines, hostRequest } = yield* makeMachines;
        yield* hostRequest({
          environmentId: envA,
          hostName: "hal.local",
          approverUserId: "user-1",
          status: "linked",
        });

        const first = yield* machines.assign({
          userId: "user-1",
          environmentId: envA,
          connectorTokenSha256: token("token-a1"),
        });
        expect(first.machine).toEqual({ environmentId: envA, userId: "user-1", slug: "hal" });
        expect(first.replaced).toEqual(Option.none());

        const relinked = yield* machines.assign({
          userId: "user-1",
          environmentId: envA,
          connectorTokenSha256: token("token-a2"),
        });
        expect(relinked.machine.slug).toBe("hal");
        expect(yield* machines.findByConnectorTokenHash(token("token-a1"))).toEqual(Option.none());
        expect(yield* machines.findByConnectorTokenHash(token("token-a2"))).toEqual(
          Option.some(first.machine),
        );

        // A reinstall: a new environment of the same user reports the same host name.
        yield* hostRequest({
          environmentId: envB,
          hostName: "HAL",
          approverUserId: "user-1",
          status: "approved",
        });
        const replacement = yield* machines.assign({
          userId: "user-1",
          environmentId: envB,
          connectorTokenSha256: token("token-b"),
        });
        expect(replacement.machine).toEqual({ environmentId: envB, userId: "user-1", slug: "hal" });
        expect(replacement.replaced).toEqual(Option.some(first.machine));
        expect(yield* machines.findByEnvironment(envA)).toEqual(Option.none());
        expect(yield* machines.findBySlug("hal")).toEqual(Option.some(replacement.machine));
      }),
  );

  it.effect("gives env-<8 hex> when the slug is taken by another user, reserved or unknown", () =>
    Effect.gen(function* () {
      const { machines, hostRequest } = yield* makeMachines;
      yield* hostRequest({
        environmentId: envA,
        hostName: "hal",
        approverUserId: "user-1",
        status: "linked",
      });
      yield* machines.assign({
        userId: "user-1",
        environmentId: envA,
        connectorTokenSha256: token("token-a"),
      });

      yield* hostRequest({
        environmentId: envB,
        hostName: "hal",
        approverUserId: "user-2",
        status: "linked",
      });
      // Approved by another account, so it does not name the machine of user-2.
      yield* hostRequest({
        environmentId: envC,
        hostName: "build-box",
        approverUserId: "user-1",
        status: "linked",
      });
      yield* hostRequest({
        environmentId: envD,
        hostName: "api.local",
        approverUserId: "user-2",
        status: "linked",
      });

      for (const environmentId of [envB, envC, envD]) {
        const assigned = yield* machines.assign({
          userId: "user-2",
          environmentId,
          connectorTokenSha256: token(`token-${environmentId}`),
        });
        expect(assigned.machine.slug).toBe(fallbackHubSlug(environmentId));
        expect(assigned.machine.slug).toMatch(/^env-[0-9a-f]{8}$/u);
        expect(assigned.replaced).toEqual(Option.none());
      }
      expect(yield* machines.findBySlug("hal")).toEqual(
        Option.some({ environmentId: envA, userId: "user-1", slug: "hal" }),
      );
    }),
  );

  it.effect("removes a machine only for its own user", () =>
    Effect.gen(function* () {
      const { machines } = yield* makeMachines;
      const { machine } = yield* machines.assign({
        userId: "user-1",
        environmentId: envA,
        connectorTokenSha256: token("token-a"),
      });

      expect(yield* machines.remove({ userId: "user-2", environmentId: envA })).toEqual(
        Option.none(),
      );
      expect(yield* machines.remove({ userId: "user-1", environmentId: envA })).toEqual(
        Option.some(machine),
      );
      expect(yield* machines.findByConnectorTokenHash(token("token-a"))).toEqual(Option.none());
    }),
  );
});
