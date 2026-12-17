import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId } from "@t3tools/contracts";
import type { NotificationResponse } from "expo-notifications";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import {
  type ApprovalActionDependencies,
  approvalNotificationActions,
  createApprovalActionResponder,
} from "./approvalNotifications";

const SENT_AT = "2026-12-17T10:00:00.000Z";

function approval(
  requestId: string,
  overrides: Partial<ThreadPendingApproval> = {},
): ThreadPendingApproval {
  return {
    requestId: RuntimeRequestId.make(requestId),
    requestKind: "command",
    createdAt: "2026-12-17T09:59:00.000Z",
    responseCapability: "live",
    ...overrides,
  };
}

function actionResponse(
  actionIdentifier: string,
  data: Record<string, unknown> = {
    environmentId: "env-1",
    threadId: "thread-1",
    activityUpdatedAt: SENT_AT,
  },
  identifier = "notification-1",
) {
  return {
    actionIdentifier,
    notification: { request: { identifier, content: { data } } },
  } as unknown as NotificationResponse;
}

/** A thread whose detail has already loaded with `approvals`, and a record of what was sent. */
function setup(approvals: ReadonlyArray<ThreadPendingApproval>) {
  const sent: Array<Parameters<ApprovalActionDependencies["respond"]>[0]> = [];
  const watched: string[] = [];
  const respond = createApprovalActionResponder({
    watchApprovals: (ref, listener) => {
      watched.push(`${ref.environmentId}/${ref.threadId}`);
      listener(approvals);
      return () => undefined;
    },
    canOperate: () => true,
    respond: async (input) => {
      sent.push(input);
      return true;
    },
  });
  return { respond, sent, watched };
}

describe("approvalNotificationActions", () => {
  it("makes both actions unlock the phone and open the app", () => {
    const actions = approvalNotificationActions(mSource);
    expect(actions.map((action) => [action.identifier, action.buttonTitle])).toEqual([
      ["approve-once", "Approve Once"],
      ["deny", "Deny"],
    ]);
    for (const action of actions) {
      expect(action.options).toMatchObject({
        opensAppToForeground: true,
        isAuthenticationRequired: true,
      });
    }
  });
});

describe("createApprovalActionResponder", () => {
  it.each([
    ["approve-once", "accept"],
    ["deny", "decline"],
  ] as const)("sends %s as %s for the 1 approval that waited", async (action, decision) => {
    const { respond, sent } = setup([approval("request-1")]);
    await expect(respond(actionResponse(action))).resolves.toBe(true);
    expect(sent).toEqual([
      {
        environmentId: "env-1",
        input: { threadId: "thread-1", requestId: "request-1", decision },
      },
    ]);
  });

  it("sends one decision per alert, even when the live and the cold-start paths both see it", async () => {
    const { respond, sent } = setup([approval("request-1")]);
    await respond(actionResponse("approve-once"));
    await expect(respond(actionResponse("approve-once"))).resolves.toBe(false);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["2 approvals waited", [approval("request-1"), approval("request-2")]],
    [
      "the only approval came after the push",
      [approval("request-1", { createdAt: "2026-12-17T10:00:01.000Z" })],
    ],
    ["the approval is not live", [approval("request-1", { responseCapability: "not_resumable" })]],
    [
      "the request is an MCP elicitation",
      [approval("request-1", { requestKind: "mcp-elicitation" })],
    ],
    [
      "the approval does not offer the decision",
      [approval("request-1", { options: [{ decision: "decline", label: "Deny" }] })],
    ],
    ["no approval waits", []],
  ])("sends nothing when %s", async (_name, approvals) => {
    const { respond, sent } = setup(approvals);
    await expect(respond(actionResponse("approve-once"))).resolves.toBe(false);
    expect(sent).toEqual([]);
  });

  it.each([
    ["the activity time", { environmentId: "env-1", threadId: "thread-1" }],
    ["the thread", { environmentId: "env-1", activityUpdatedAt: SENT_AT }],
    ["the environment", { threadId: "thread-1", activityUpdatedAt: SENT_AT }],
  ])("sends nothing and watches no thread when the push has no %s", async (_name, data) => {
    const { respond, sent, watched } = setup([approval("request-1")]);
    await expect(respond(actionResponse("approve-once", data))).resolves.toBe(false);
    expect(sent).toEqual([]);
    expect(watched).toEqual([]);
  });

  it("only opens the thread for a plain tap", async () => {
    const { respond, sent, watched } = setup([approval("request-1")]);
    await expect(
      respond(actionResponse("expo.modules.notifications.actions.DEFAULT")),
    ).resolves.toBe(false);
    expect(sent).toEqual([]);
    expect(watched).toEqual([]);
  });
});
