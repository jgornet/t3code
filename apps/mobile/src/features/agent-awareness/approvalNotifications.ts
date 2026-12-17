import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  ThreadId,
  type ProviderApprovalDecision,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { NotificationAction, NotificationResponse } from "expo-notifications";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

/** The hub sets this `aps.category` on an approval push. */
export const APPROVAL_CATEGORY = "APPROVAL_CATEGORY";
const ACTION_DECISIONS: Partial<Record<string, ProviderApprovalDecision>> = {
  "approve-once": "accept",
  deny: "decline",
};
// After this the app only shows the thread. A late tap never answers for the user.
const APPROVAL_ACTION_WAIT_MS = 30_000;

/** Both actions unlock the phone and open the app, so the decision goes from the app's own session. */
export function approvalNotificationActions(m: MessageResolver): NotificationAction[] {
  const options = { opensAppToForeground: true, isAuthenticationRequired: true };
  return [
    { identifier: "approve-once", buttonTitle: m(msg("Approve Once")), options },
    {
      identifier: "deny",
      buttonTitle: m(msg("Deny")),
      options: { ...options, isDestructive: true },
    },
  ];
}

export interface ApprovalActionDependencies {
  /** Calls `listener` with the pending approvals of the thread, or null until its detail loads. */
  readonly watchApprovals: (
    ref: ScopedThreadRef,
    listener: (approvals: ReadonlyArray<ThreadPendingApproval> | null) => void,
  ) => () => void;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
  /** Resolves true when the orchestrator took the decision. */
  readonly respond: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly requestId: ThreadPendingApproval["requestId"];
      readonly decision: ProviderApprovalDecision;
    };
  }) => Promise<boolean>;
}

function waitForApproval(
  watchApprovals: ApprovalActionDependencies["watchApprovals"],
  ref: ScopedThreadRef,
  pick: (approvals: ReadonlyArray<ThreadPendingApproval>) => ThreadPendingApproval | null,
) {
  return new Promise<ThreadPendingApproval | null>((resolve) => {
    let done = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (value: ThreadPendingApproval | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), APPROVAL_ACTION_WAIT_MS);
    // The first loaded value decides; later changes never answer.
    unsubscribe = watchApprovals(ref, (approvals) => {
      if (approvals !== null) finish(pick(approvals));
    });
    if (done) unsubscribe();
  });
}

/**
 * The push carries no request id, only the thread and the `updatedAt` of its activity. The app
 * answers only when exactly 1 live approval of the thread existed at that time. A later request,
 * an `mcp-elicitation`, a resolved request and a missing field send nothing; the opened thread
 * shows the state. `Approve Once` is "accept", never "acceptForSession".
 */
export function createApprovalActionResponder(dependencies: ApprovalActionDependencies) {
  const answeredNotificationIds = new Set<string>();
  return async (response: NotificationResponse): Promise<boolean> => {
    const decision = ACTION_DECISIONS[response.actionIdentifier];
    const { identifier, content } = response.notification.request;
    if (decision === undefined || answeredNotificationIds.has(identifier)) return false;
    answeredNotificationIds.add(identifier);
    const { environmentId, threadId, activityUpdatedAt } = content.data ?? {};
    const sentAt =
      typeof activityUpdatedAt === "string" ? Date.parse(activityUpdatedAt) : Number.NaN;
    if (typeof environmentId !== "string" || typeof threadId !== "string" || Number.isNaN(sentAt)) {
      return false;
    }
    const ref = {
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    };
    const approval = await waitForApproval(dependencies.watchApprovals, ref, (approvals) => {
      const atSend = approvals.filter((candidate) => Date.parse(candidate.createdAt) <= sentAt);
      const only = atSend.length === 1 ? atSend[0] : undefined;
      return only !== undefined &&
        only.responseCapability === "live" &&
        only.requestKind !== "mcp-elicitation" &&
        (only.options?.some((option) => option.decision === decision) ?? true)
        ? only
        : null;
    });
    if (approval === null || !dependencies.canOperate(ref.environmentId)) return false;
    return dependencies.respond({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId: approval.requestId, decision },
    });
  };
}
