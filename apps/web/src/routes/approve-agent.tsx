import { createFileRoute, redirect } from "@tanstack/react-router";

import { isHubAuthProvider } from "../cloud/hubConfig";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { ApproveAgentHubSurface } from "../components/auth/ApproveAgentHubSurface";
import { ApproveAgentSurface } from "../components/auth/ApproveAgentSurface";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/approve-agent")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !(isHubAuthProvider() || hasCloudPublicConfig())) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: isHubAuthProvider() ? ApproveAgentHubSurface : ApproveAgentSurface,
});
