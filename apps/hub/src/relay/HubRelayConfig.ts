import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as RelayConfiguration from "t3code-relay/src/Config.ts";

import { HUB_ACCESS_TOKEN_AUDIENCE } from "../auth/HubIdentityProvider.ts";
import * as HubConfig from "../HubConfig.ts";

// Only `IdentityProvider.layerClerk` reads these 2, and the hub uses `HubIdentityProvider` instead.
const NO_CLERK = "t3-hub-has-no-clerk";

const make = Effect.gen(function* () {
  const hub = yield* HubConfig.HubConfig;
  const apnsPrivateKey = Option.filter(
    yield* Config.option(Config.Redacted("APNS_PRIVATE_KEY")),
    (key) => Redacted.value(key).trim().length > 0,
  );
  const apns = Option.isSome(apnsPrivateKey)
    ? {
        environment: yield* Config.schema(RelayConfiguration.ApnsEnvironment, "APNS_ENVIRONMENT"),
        teamId: yield* Config.String("APNS_TEAM_ID"),
        keyId: yield* Config.String("APNS_KEY_ID"),
        bundleId: yield* Config.String("APNS_BUNDLE_ID"),
        privateKey: apnsPrivateKey.value,
      }
    : null;
  return RelayConfiguration.RelayConfiguration.of({
    relayIssuer: hub.publicOrigin,
    apns,
    clerkSecretKey: Redacted.make(NO_CLERK),
    clerkPublishableKey: NO_CLERK,
    // Used: `Api.ts` accepts a client bearer and a subject token only with this `aud`.
    clerkJwtAudience: HUB_ACCESS_TOKEN_AUDIENCE,
    apnsDeliveryJobSigningSecret: yield* Config.Redacted("APNS_DELIVERY_JOB_SIGNING_SECRET"),
    // Stable across restarts: a linked environment pins the public key at approval.
    cloudMintPrivateKey: yield* Config.Redacted("CLOUD_MINT_PRIVATE_KEY"),
    cloudMintPublicKey: yield* Config.String("CLOUD_MINT_PUBLIC_KEY"),
    // No namespace: held hooks, the tunnel reaper and tunnel teardown on account deletion stay off.
    managedEndpointBaseDomain: undefined,
    managedEndpointNamespace: undefined,
  });
});

export const layer = Layer.effect(RelayConfiguration.RelayConfiguration, make);
