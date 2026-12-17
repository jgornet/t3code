import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useHubAccount } from "../../cloud/hubAuth";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { T3ConnectUserProfilePage } from "../clerk/T3ConnectUserProfilePage";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";

/** Settings -> Connections in a hub build: the Google account and the machines of the hub. */
export function HubAccountSettings() {
  const gt = useGT();
  const account = useHubAccount();
  const [signingOut, setSigningOut] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const command = account.email
    ? `t3 connect --hub ${account.hubUrl} --for ${account.email} --max-runtime-mode auto-accept-edits`
    : null;
  const signOut = async () => {
    setSigningOut(true);
    await account.signOut().catch((error: unknown) => {
      console.error("[hub] sign-out failed", error);
      toastManager.add({
        type: "error",
        title: gt`Could not sign out`,
        description: gt`Try again in a moment.`,
      });
    });
    setSigningOut(false);
  };
  const description = account.email ? (
    <T>
      Signed in as <Var>{account.email}</Var> on <Var>{account.hubUrl}</Var>
    </T>
  ) : (
    <T>
      Sign in to <Var>{account.hubUrl}</Var> to add and reach your machines.
    </T>
  );
  const action = account.email ? (
    <Button size="xs" variant="ghost" disabled={signingOut} onClick={() => void signOut()}>
      <T>Sign out</T>
    </Button>
  ) : (
    <Button size="xs" onClick={() => void account.signIn()}>
      <T>Sign in with Google</T>
    </Button>
  );
  return (
    <SettingsSection
      id="hub-account"
      title={gt`Hub account`}
      description={description}
      headerAction={action}
    >
      {command ? (
        <div className="space-y-3 px-3 py-3 sm:px-4">
          <div className="flex items-start gap-2">
            <code className="min-w-0 flex-1 rounded-md bg-muted px-2 py-1.5 font-mono text-xs break-all">
              {command}
            </code>
            <Button size="xs" variant="outline" onClick={() => copyToClipboard(command)}>
              {isCopied ? gt`Copied` : gt`Copy command`}
            </Button>
          </div>
          <T3ConnectUserProfilePage />
        </div>
      ) : null}
    </SettingsSection>
  );
}
