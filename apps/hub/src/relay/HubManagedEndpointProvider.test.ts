import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { HubTunnelCloseCode } from "@t3tools/contracts/hubTunnel";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ManagedEndpointProvider from "t3code-relay/src/environments/ManagedEndpointProvider.ts";

import { HUB_ORIGIN, hubConfig } from "../../testkit/HubTestServer.ts";
import { makePgliteHubDb } from "../../testkit/PGliteHubDb.ts";
import * as AgentBroker from "../broker/AgentBroker.ts";
import * as HubConfig from "../HubConfig.ts";
import * as HubMachines from "../store/HubMachines.ts";
import { sha256Utf8 } from "../store/schema.ts";
import { hubEndpointForSlug } from "./HubManagedEndpointProvider.ts";
import * as HubManagedEndpointProvider from "./HubManagedEndpointProvider.ts";

const env = EnvironmentId.make("env-hal");
const key = { userId: "google-owner", environmentId: env };
const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };

const makeProvider = Effect.gen(function* () {
  const hubDb = yield* makePgliteHubDb;
  const kicks: Array<readonly [string, number]> = [];
  // The real broker, but every kick is recorded: no agent socket is open in these tests.
  const layerRecordingBroker = Layer.effect(
    AgentBroker.AgentBroker,
    Effect.map(AgentBroker.AgentBroker, (broker) =>
      AgentBroker.AgentBroker.of({
        ...broker,
        kick: (environmentId, code) =>
          Effect.sync(() => {
            kicks.push([environmentId, code]);
            return true;
          }),
      }),
    ),
  ).pipe(Layer.provide(AgentBroker.layer));
  const services = yield* Effect.all({
    provider: ManagedEndpointProvider.ManagedEndpointProvider,
    machines: HubMachines.HubMachines,
  }).pipe(
    Effect.provide(
      HubManagedEndpointProvider.layer.pipe(
        Layer.provideMerge(HubMachines.layer.pipe(Layer.provide(hubDb.layer))),
        Layer.provideMerge(
          Layer.mergeAll(
            layerRecordingBroker,
            Layer.succeed(HubConfig.HubConfig, hubConfig("/unused")),
            SecureRandom.layerWebCrypto,
          ),
        ),
      ),
    ),
  );
  return { ...services, kicks };
});

describe("HubManagedEndpointProvider", () => {
  it.effect("provisions a /m/<slug> endpoint with a connector token for the machine row", () =>
    Effect.gen(function* () {
      const hub = yield* makeProvider;
      const first = yield* hub.provider.provision({ ...key, origin });
      const machine = Option.getOrThrow(yield* hub.machines.findByEnvironment(env));
      expect(first.endpoint).toEqual(hubEndpointForSlug(HUB_ORIGIN, machine.slug));
      expect(first.endpoint.httpBaseUrl).toBe(`${HUB_ORIGIN}/m/${machine.slug}/`);
      expect(first.runtime.providerKind).toBe("t3_relay");
      expect(
        yield* hub.machines.findByConnectorTokenHash(sha256Utf8(first.runtime.connectorToken)),
      ).toEqual(Option.some(machine));

      // A relink keeps the slug and replaces the token.
      const second = yield* hub.provider.provision({ ...key, origin });
      expect(second.endpoint).toEqual(first.endpoint);
      expect(second.runtime.connectorToken).not.toBe(first.runtime.connectorToken);
      expect(
        yield* hub.machines.findByConnectorTokenHash(sha256Utf8(first.runtime.connectorToken)),
      ).toEqual(Option.none());
      expect(hub.kicks).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("deprovision removes the machine and kicks its socket, and a second one is done", () =>
    Effect.gen(function* () {
      const hub = yield* makeProvider;
      yield* hub.provider.provision({ ...key, origin });
      expect(yield* hub.provider.deprovision(key)).toBe(true);
      expect(yield* hub.machines.findByEnvironment(env)).toEqual(Option.none());
      expect(hub.kicks).toEqual([[env, HubTunnelCloseCode.unlinked]]);
      expect(yield* hub.provider.release(key)).toBe(true);
      expect(hub.kicks).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
