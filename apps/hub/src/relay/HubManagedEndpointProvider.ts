import type { EnvironmentId } from "@t3tools/contracts";
import { HubTunnelCloseCode } from "@t3tools/contracts/hubTunnel";
import type { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ManagedEndpointProvider from "t3code-relay/src/environments/ManagedEndpointProvider.ts";

import * as AgentBroker from "../broker/AgentBroker.ts";
import * as HubConfig from "../HubConfig.ts";
import * as HubMachines from "../store/HubMachines.ts";
import { sha256Utf8 } from "../store/schema.ts";

/** The shape of `managedEndpointForHostname`: a trailing-slash HTTP base and `/ws` below it. */
export const hubEndpointForSlug = (publicOrigin: string, slug: string): RelayManagedEndpoint => ({
  httpBaseUrl: `${publicOrigin}/m/${slug}/`,
  wsBaseUrl: `${publicOrigin.replace(/^https:/u, "wss:")}/m/${slug}/ws`,
  providerKind: "t3_relay",
});

type Key = { readonly userId: string; readonly environmentId: string };
// The relay passes environment ids as plain strings. They are the branded ids the link stored.
const key = (input: Key) => ({
  userId: input.userId,
  environmentId: input.environmentId as EnvironmentId,
});

const make = Effect.gen(function* () {
  const machines = yield* HubMachines.HubMachines;
  const broker = yield* AgentBroker.AgentBroker;
  const hub = yield* HubConfig.HubConfig;
  const random = yield* SecureRandom.SecureRandom;

  // `EnvironmentLinker` needs `true` when nothing is left, so a missing row is a success.
  const removeMachine = Effect.fn("HubManagedEndpointProvider.removeMachine")(function* (
    input: Key,
  ) {
    const removed = yield* machines.remove(key(input)).pipe(
      Effect.mapError(
        (cause) =>
          new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
            stage: "remove-allocation",
            ...key(input),
            cause,
          }),
      ),
    );
    if (Option.isSome(removed)) {
      yield* broker.kick(removed.value.environmentId, HubTunnelCloseCode.unlinked);
    }
    return true;
  });

  return ManagedEndpointProvider.ManagedEndpointProvider.of({
    provision: Effect.fn("HubManagedEndpointProvider.provision")(function* (input) {
      const connectorToken = Base64Url.encode(yield* random.randomBytes(32));
      const { machine, replaced } = yield* machines
        .assign({ ...key(input), connectorTokenSha256: sha256Utf8(connectorToken) })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ManagedEndpointProvider.ManagedEndpointProvisioningFailed({
                stage: "reserve-allocation",
                ...key(input),
                cause,
              }),
          ),
        );
      if (Option.isSome(replaced)) {
        yield* broker.kick(replaced.value.environmentId, HubTunnelCloseCode.unlinked);
      }
      return {
        endpoint: hubEndpointForSlug(hub.publicOrigin, machine.slug),
        runtime: { providerKind: "t3_relay" as const, connectorToken },
      };
    }),
    // `Api.ts` calls the next 2 only for `cloudflare_tunnel` links, and the hub makes none.
    reconcileOrigin: Effect.fn("HubManagedEndpointProvider.reconcileOrigin")(() =>
      Effect.succeed("recovery_required" as const),
    ),
    prepareDeprovision: Effect.fn("HubManagedEndpointProvider.prepareDeprovision")(() =>
      Effect.succeed(null),
    ),
    deprovision: removeMachine,
    release: removeMachine,
  });
});

export const layer = Layer.effect(ManagedEndpointProvider.ManagedEndpointProvider, make);
