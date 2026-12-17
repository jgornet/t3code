import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  hostRequestObservedLabel,
  verifiedHostRequestCode,
  type HostRequestDecision,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RelayClientEnvironmentRecord, RelayHostRequest } from "@t3tools/contracts/relay";
import { hubSlugFromEndpointUrl, hubSlugFromHostName } from "@t3tools/shared/hubSlug";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { useNowMinuteMs } from "../../lib/clock";
import { relativeTime } from "../../lib/time";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  decideManagedRelayHostRequestCommand,
  useManagedRelayEnvironments,
  useManagedRelayHostRequests,
} from "./managedRelayState";
import { isHubAuthProvider } from "./publicConfig";

/** The other linked machine whose slug the hub gives to this request on approval, if any. */
function replacedEnvironment(
  request: RelayHostRequest,
  linked: ReadonlyArray<RelayClientEnvironmentRecord>,
): RelayClientEnvironmentRecord | null {
  const slug = hubSlugFromHostName(request.reported.hostName);
  if (slug === null) return null;
  return (
    linked.find(
      (environment) =>
        environment.environmentId !== request.environmentId &&
        environment.endpoint.providerKind === "t3_relay" &&
        hubSlugFromEndpointUrl(environment.endpoint.httpBaseUrl) === slug,
    ) ?? null
  );
}

/** Machines asking to join this account through `t3 connect --for`. Hidden when there are none. */
export function HostRequestsSection() {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const requests = useManagedRelayHostRequests();
  const decide = useAtomCommand(decideManagedRelayHostRequestCommand, { reportFailure: false });
  const [pendingId, setPendingId] = useState<string | null>(null);
  const linked = useManagedRelayEnvironments();

  const list = requests.data ?? [];
  if (list.length === 0 && !requests.error) return null;

  const decideNow = async (request: RelayHostRequest, decision: HostRequestDecision) => {
    if (!requests.accountId || pendingId) return;
    setPendingId(request.requestId);
    const result = await decide({ accountId: requests.accountId, request, decision });
    setPendingId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    Dialog.alert(
      decision === "approve" ? gt`Could not add machine` : gt`Could not reject machine`,
      cause instanceof Error
        ? (errorDisplayMessage(cause, m) ?? cause.message)
        : gt`Try again in a moment.`,
    );
  };

  const run = (request: RelayHostRequest, decision: HostRequestDecision) => {
    if (decision !== "approve" || !isHubAuthProvider()) return decideNow(request, decision);
    if (linked.data === null) {
      Dialog.alert(gt`Could not check the linked machines`, gt`Try again in a moment.`);
      return;
    }
    const replaced = replacedEnvironment(request, linked.data);
    if (replaced === null) return decideNow(request, decision);
    void Dialog.confirm({
      title: gt`This replaces ${{ name: replaced.label }}`,
      message: gt`The hub unlinks ${{ name: replaced.label }} and closes its connection.`,
      confirmText: gt`Replace ${{ name: replaced.label }}`,
      destructive: true,
      onConfirm: () => void decideNow(request, decision),
    });
  };

  return (
    <>
      <Text className="min-h-4 border-b border-clerk-border px-6 pt-8 pb-4 text-xs font-medium tracking-[0.3px] text-clerk-foreground-muted uppercase">
        {gt`Machines waiting to join`}
      </Text>
      {requests.error ? (
        <View className="flex-row items-center gap-3 border-b border-clerk-border px-6 py-4">
          <Text className="min-w-0 flex-1 text-sm text-red-500">{requests.error}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={requests.refresh}
            className="min-h-[44px] min-w-[44px] items-center justify-center active:opacity-60"
          >
            <Text className="text-base font-semibold text-clerk-foreground">{gt`Retry`}</Text>
          </Pressable>
        </View>
      ) : null}
      {list.map((request) => {
        const code = verifiedHostRequestCode(request);
        const observed = hostRequestObservedLabel(request);
        const { hostName, platform, arch, version } = request.reported;
        const busy = pendingId !== null;
        return (
          <View
            key={request.requestId}
            collapsable={false}
            className="gap-1 border-b border-clerk-border px-6 py-4"
          >
            <Text className="text-base text-clerk-foreground" numberOfLines={1}>
              {hostName}
            </Text>
            <Text className="text-sm text-clerk-foreground-muted">
              {gt`Reported: ${{ platform }} ${{ arch }}, ${{ product: "T3 Code" }} ${{ version }}`}
            </Text>
            {observed ? (
              <Text className="text-sm text-clerk-foreground-muted">
                {gt`Seen from ${{ observed }}`}
              </Text>
            ) : null}
            <Text className="text-sm text-clerk-foreground-muted">
              {gt`Requested ${{ time: relativeTime(request.createdAt, now, m) }}`}
            </Text>
            {code ? (
              <>
                <Text selectable className="pt-1 font-mono text-base text-clerk-foreground">
                  {code}
                </Text>
                <Text className="text-sm text-clerk-foreground-muted">
                  {request.status === "pending" ? (
                    <T>Add it only if the machine shows this code.</T>
                  ) : (
                    <T>Waiting for the machine to connect</T>
                  )}
                </Text>
              </>
            ) : (
              <Text className="pt-1 text-sm text-red-500">
                <T>This request's key does not match. Reject it.</T>
              </Text>
            )}
            <View className="flex-row items-center justify-end gap-6">
              {pendingId === request.requestId ? (
                <AppActivityIndicator colorClassName="accent-clerk-foreground-muted" size="small" />
              ) : (
                <>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void run(request, "reject")}
                    className="min-h-[44px] min-w-[44px] items-center justify-center active:opacity-60 disabled:opacity-50"
                  >
                    <Text className="text-base text-clerk-foreground-muted">{gt`Reject`}</Text>
                  </Pressable>
                  {request.status === "pending" && code ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void run(request, "approve")}
                      className="min-h-[44px] min-w-[44px] items-center justify-center active:opacity-60 disabled:opacity-50"
                    >
                      <Text className="text-base font-semibold text-clerk-foreground">
                        {gt`Add machine`}
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              )}
            </View>
          </View>
        );
      })}
    </>
  );
}
