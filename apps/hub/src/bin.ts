import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Layer from "effect/Layer";

import * as HubServer from "./server.ts";

// Startup order is in the layers: `HubConfig` checks the settings, then `HubDb` migrates
// before any relay service gets `RelayDb`. A failure exits with code 1 and the pod restarts.
// `SIGTERM` interrupts the launch. The Node server then closes agent sockets with 1001.
Layer.launch(HubServer.layer).pipe(NodeRuntime.runMain);
