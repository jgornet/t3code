import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as AccountDeletion from "t3code-relay/src/accounts/AccountDeletion.ts";
import * as AgentActivityPublisher from "t3code-relay/src/agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "t3code-relay/src/agentActivity/AgentActivityRows.ts";
import * as ApnsDeliveries from "t3code-relay/src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "t3code-relay/src/agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "t3code-relay/src/agentActivity/ApnsProviderTokens.ts";
import * as DeliveryAttempts from "t3code-relay/src/agentActivity/DeliveryAttempts.ts";
import * as Devices from "t3code-relay/src/agentActivity/Devices.ts";
import * as FcmAssertionSigner from "t3code-relay/src/agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "t3code-relay/src/agentActivity/FcmClient.ts";
import * as FcmDeliveries from "t3code-relay/src/agentActivity/FcmDeliveries.ts";
import * as LiveActivities from "t3code-relay/src/agentActivity/LiveActivities.ts";
import * as MobileRegistrations from "t3code-relay/src/agentActivity/MobileRegistrations.ts";
import * as CloudMintSigner from "t3code-relay/src/auth/CloudMintSigner.ts";
import * as DpopProofs from "t3code-relay/src/auth/DpopProofs.ts";
import * as RelayTokens from "t3code-relay/src/auth/RelayTokens.ts";
import * as RelayDb from "t3code-relay/src/db.ts";
import * as EnvironmentCredentials from "t3code-relay/src/environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "t3code-relay/src/environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "t3code-relay/src/environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "t3code-relay/src/environments/EnvironmentPublishSignatures.ts";
import * as HostRequests from "t3code-relay/src/environments/HostRequests.ts";
import * as ManagedEndpointAllocations from "t3code-relay/src/environments/ManagedEndpointAllocations.ts";
import * as ManagedTunnelLimits from "t3code-relay/src/environments/ManagedTunnelLimits.ts";
import * as HeldHooks from "t3code-relay/src/hooks/HeldHooks.ts";
import * as RelayRuntime from "t3code-relay/src/runtime.ts";
import * as T3ChatAccounts from "t3code-relay/src/t3chat/T3ChatAccounts.ts";
import * as WebCrypto from "t3code-relay/src/WebCrypto.ts";

import * as HubAuth from "./auth/HubAuth.ts";
import * as HubIdentityProvider from "./auth/HubIdentityProvider.ts";
import * as AgentBroker from "./broker/AgentBroker.ts";
import * as HubConfig from "./HubConfig.ts";
import * as PathPrefixMachineProxy from "./proxy/PathPrefixMachineProxy.ts";
import * as HubApnsClient from "./relay/HubApnsClient.ts";
import * as HubDeliveryQueues from "./relay/HubDeliveryQueues.ts";
import * as HubEnvironmentConnector from "./relay/HubEnvironmentConnector.ts";
import * as HubHttpClient from "./relay/HubHttpClient.ts";
import * as HubManagedEndpointProvider from "./relay/HubManagedEndpointProvider.ts";
import * as HubRelayConfig from "./relay/HubRelayConfig.ts";
import * as HubRelaySeams from "./relay/HubRelaySeams.ts";
import * as HubDb from "./store/HubDb.ts";
import * as HubMachines from "./store/HubMachines.ts";
import * as HubSessions from "./store/HubSessions.ts";

// `RelayRuntime.layerRelayRuntime` with the endpoint provider and the connector swapped.
// `ManagedEndpointReaper` and `CloudflareApiPause` are left out: they need the Cloudflare API.
const layerHubRelayRuntime = Layer.empty.pipe(
  Layer.provideMerge(MobileRegistrations.layer),
  Layer.provideMerge(AgentActivityPublisher.layer),
  Layer.provideMerge(HubEnvironmentConnector.layer),
  Layer.provideMerge(
    HostRequests.layer.pipe(
      Layer.provideMerge(EnvironmentLinker.layer),
      Layer.provideMerge(
        Layer.mergeAll(HostRequests.layerStore, HostRequests.layerAccountAddresses),
      ),
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(EnvironmentPublishSignatures.layer, HeldHooks.layer, AccountDeletion.layer),
  ),
  Layer.provideMerge(HubManagedEndpointProvider.layer),
  Layer.provideMerge(DpopProofs.layer),
  Layer.provideMerge(ApnsDeliveries.layer),
  Layer.provideMerge(
    FcmDeliveries.layer.pipe(
      Layer.provideMerge(
        FcmClient.layer.pipe(
          Layer.provide(FcmAssertionSigner.layer),
          Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
        ),
      ),
    ),
  ),
  Layer.provideMerge(HubApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
  Layer.provideMerge(ApnsDeliveryQueue.layer),
  Layer.provideMerge(Layer.mergeAll(AgentActivityRows.layer, Devices.layer)),
  Layer.provideMerge(EnvironmentCredentials.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      EnvironmentLinks.layer,
      ManagedEndpointAllocations.layer,
      ManagedTunnelLimits.layer,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
  Layer.provideMerge(DeliveryAttempts.layer),
  Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
  Layer.provideMerge(RelayDb.RelayTransactions.layer),
  Layer.provideMerge(RelayRuntime.layerWebcrypto),
);

const pruneHubSessions = Effect.gen(function* () {
  const sessions = yield* HubSessions.HubSessions;
  return yield* sessions.pruneExpired;
}).pipe(
  Effect.catchTags({
    HubSessionPersistenceError: (error) =>
      Effect.logWarning("Failed to prune hub sessions", { operation: error.operation }),
  }),
);

// The Worker cron minus the tunnel reaper, account deletions (no Clerk webhook) and PlanetScale health.
const runCronSweep = Effect.all(
  [RelayRuntime.runRelayCronPrune, RelayRuntime.runRelayCronIdleLiveActivities, pruneHubSessions],
  { concurrency: 3, discard: true },
).pipe(
  Effect.timeout("4 minutes"),
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.interrupt
      : Effect.logWarning("Hub cron sweep failed", { cause }),
  ),
  Effect.withSpan("hub.cron.prune_expired_state"),
);
const layerCron = Layer.effectDiscard(
  Effect.forkScoped(Effect.repeat(runCronSweep, Schedule.spaced("5 minutes"))),
);

const layerSeams = Layer.mergeAll(
  HubRelaySeams.layerHookInbox,
  HubRelaySeams.layerAccountEmails,
  HubDeliveryQueues.layerApnsSender,
  HubDeliveryQueues.layerFcmSender,
  HubIdentityProvider.layer.pipe(Layer.provide(CloudMintSigner.layer)),
  HubHttpClient.layer,
);

const layerProxy = Layer.unwrap(
  Effect.map(HubConfig.HubConfig, (hub) =>
    PathPrefixMachineProxy.layer({ publicHost: new URL(hub.publicOrigin).host }),
  ),
);

/**
 * Every hub service over `RelayDb`, `HubConfig` and `RelayConfiguration`. Tests provide those 3
 * with PGlite and fixed settings.
 */
export const layerServices = Layer.mergeAll(
  HubDeliveryQueues.layerApnsWorker,
  layerCron,
  HubAuth.layer,
).pipe(
  Layer.provideMerge(layerHubRelayRuntime),
  Layer.provideMerge(layerSeams),
  Layer.provideMerge(layerProxy),
  Layer.provideMerge(AgentBroker.layer),
  Layer.provideMerge(
    Layer.mergeAll(HubMachines.layer, HubSessions.layer, HubDeliveryQueues.layerJobs),
  ),
  Layer.provideMerge(RelayRuntime.layerWebcrypto),
);

/** Every hub service, built once: `server.ts` provides it a single time. */
export const layer = layerServices.pipe(
  Layer.provideMerge(HubDb.layer),
  Layer.provideMerge(HubRelayConfig.layer),
  Layer.provideMerge(Layer.mergeAll(HubConfig.layer, NodeServices.layer)),
);

export const layerRelayHttpApp = RelayRuntime.layerRelayHttpApp.pipe(
  Layer.provide(
    Layer.mergeAll(
      HubRelaySeams.layerHostRequestRateLimiter,
      HubRelaySeams.layerAgentActivityPublishRateLimiter,
      HubRelaySeams.layerHookRateLimiter,
      HubRelaySeams.layerMobileTelemetry,
    ),
  ),
);
