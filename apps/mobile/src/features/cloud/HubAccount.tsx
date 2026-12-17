import { useAuth, useUser } from "@clerk/expo";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import {
  readHubAccessToken,
  readHubState,
  signInWithHub,
  signOutOfHub,
  subscribeHubState,
} from "./hubAuth";
import { isHubAuthProvider } from "./publicConfig";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

type ClerkGetTokenOptions = Parameters<ReturnType<typeof useAuth>["getToken"]>[0];

function useHubAuth(_options?: { readonly treatPendingAsSignedOut?: boolean }) {
  const state = useSyncExternalStore(subscribeHubState, readHubState);
  return {
    isLoaded: state._tag !== "Loading",
    isSignedIn: state._tag === "Loading" ? undefined : state._tag === "SignedIn",
    userId:
      state._tag === "SignedIn" ? state.session.sub : state._tag === "Loading" ? undefined : null,
    getToken: (_options?: ClerkGetTokenOptions) => readHubAccessToken(),
  };
}
const useHubUserEmail = (): string | null => {
  const state = useSyncExternalStore(subscribeHubState, readHubState);
  return state._tag === "SignedIn" ? state.session.email : null;
};
const useClerkUserEmail = (): string | null =>
  useUser().user?.primaryEmailAddress?.emailAddress ?? null;

// The build fixes the choice, so the order of hooks never changes.
export const useCloudAuth: typeof useHubAuth = isHubAuthProvider() ? useHubAuth : useAuth;
export const useCloudUserEmail = isHubAuthProvider() ? useHubUserEmail : useClerkUserEmail;

/** Sign-in with Google, or the machines of the hub and sign-out. A finished sign-in closes the sheet. */
export function HubAccountView(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const { isSignedIn } = useHubAuth();
  const email = useHubUserEmail();
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>, failureTitle: string) => {
    setBusy(true);
    const result = await settlePromise(action);
    setBusy(false);
    if (result._tag === "Failure") Dialog.alert(failureTitle, gt`Try again in a moment.`);
  };
  const signIn = async () => (await signInWithHub()) && props.onClose();
  return (
    <View collapsable={false} className="flex-1 gap-4 bg-sheet p-4">
      {isSignedIn ? (
        <>
          <AppText className="text-foreground">{gt`Signed in as ${{ email: email ?? "" }}`}</AppText>
          <T3ConnectProfilePage />
          <Button
            label={gt`Sign out`}
            tone="danger"
            loading={busy}
            onPress={() => void run(signOutOfHub, gt`Could not sign out`)}
          />
        </>
      ) : (
        <Button
          label={gt`Sign in with Google`}
          tone="primary"
          loading={busy}
          onPress={() => void run(signIn, gt`Could not sign in`)}
        />
      )}
    </View>
  );
}
