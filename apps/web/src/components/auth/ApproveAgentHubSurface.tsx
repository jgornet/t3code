import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useHubAccount } from "../../cloud/hubAuth";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { connectTransport, Message, readEnvironmentId } from "./ApproveAgentSurface";
import { McpConsent, readAuthorizationRequest } from "./ConnectAgentSurface";

/** The consent screen of a hub build: the owner approves with the hub session, and no Clerk hook runs. */
export function ApproveAgentHubSurface() {
  const gt = useGT();
  const account = useHubAccount();
  const session = useAtomValue(managedRelaySessionAtom);
  const [environmentId] = useState(readEnvironmentId);
  const [authorization] = useState(readAuthorizationRequest);
  // Another site could frame this page and steer a click onto Approve.
  const [framed] = useState(() => window.top !== window.self);
  const [environmentLabel, setEnvironmentLabel] = useState<string>();
  const [transport] = useState(() =>
    environmentId === null
      ? null
      : connectTransport(environmentId, ({ label }) => setEnvironmentLabel(label)),
  );

  if (transport === null) {
    return (
      <Message
        title={gt`This sign-in link is incomplete`}
        description={gt`Close this page and start the sign-in again from your agent.`}
      />
    );
  }

  if (framed) {
    return (
      <Message
        title={gt`Open this page in its own window`}
        description={gt`For your safety, agent sign-ins cannot be approved inside another site.`}
      />
    );
  }

  if (session !== null) {
    return (
      <McpConsent
        authorization={authorization}
        transport={transport}
        requireLevelChoice
        environmentLabel={environmentLabel}
        footer={
          <div className="mt-6">
            <Button size="sm" variant="link" onClick={() => void account.signOut()} type="button">
              <T>Use another account</T>
            </Button>
          </div>
        }
      />
    );
  }

  if (account.status === "loading" || account.status === "signed-in") {
    return (
      <StandalonePage>
        <StandalonePageHeader
          context={gt`Agent sign-in`}
          title={gt`Checking the sign-in request`}
          description={gt`One moment while your account loads.`}
        />
        <Spinner className="mt-6" size="lg" tone="muted" />
      </StandalonePage>
    );
  }

  return (
    <Message
      title={gt`Sign in to approve`}
      description={
        account.error ?? (
          <T>
            Sign in to <Var>{account.hubUrl}</Var> with the account this machine is linked to.
          </T>
        )
      }
    >
      <div className="mt-6">
        <Button type="button" onClick={() => void account.signIn()}>
          <T>Sign in with Google</T>
        </Button>
      </div>
    </Message>
  );
}
