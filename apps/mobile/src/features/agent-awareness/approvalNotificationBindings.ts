import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { getMessages } from "gt-react-native";
import { Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import {
  APPROVAL_CATEGORY,
  approvalNotificationActions,
  createApprovalActionResponder,
} from "./approvalNotifications";

/** Only the hub's APNs pushes carry the category, so Android registers nothing. */
export async function registerApprovalNotificationCategory(): Promise<void> {
  if (Platform.OS !== "ios") return;
  await Notifications.setNotificationCategoryAsync(
    APPROVAL_CATEGORY,
    approvalNotificationActions(await getMessages()),
  );
}

/** Resolves true when the orchestrator took the decision of the action. Resolves false in every other case. */
export const respondToApprovalAction = createApprovalActionResponder({
  watchApprovals: (ref, listener) =>
    appAtomRegistry.subscribe(
      environmentThreadDetails.pendingRequestsAtom(ref),
      (requests) => listener(requests?.approvals ?? null),
      { immediate: true },
    ),
  canOperate: (environmentId) => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
  respond: async (input) =>
    (
      await runAtomCommand(appAtomRegistry, threadEnvironment.respondToApproval, input, {
        reportFailure: false,
      })
    )._tag === "Success",
});
