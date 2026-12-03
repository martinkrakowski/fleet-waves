"use client";

import { useEffect, useState } from "react";
import { Card, CardBody, Chip, PageHeader, RouteChip } from "@fleet/ui";
import { bootstrapWebSession } from "../../lib/web-session";

type SessionView =
  | { readonly phase: "checking" }
  | { readonly phase: "authenticated"; readonly actor: string; readonly scopes: readonly string[] }
  | { readonly phase: "existing" }
  | { readonly phase: "unauthenticated"; readonly reason: string };

/**
 * The `/session` status view. It runs the fragment-token exchange once per
 * mount and shows only non-secret state: the actor, the granted scopes, and a
 * host-free refusal reason. The login code and the web session id are never
 * rendered, stored anywhere new, or logged.
 */
export function SessionClient() {
  const [view, setView] = useState<SessionView>({ phase: "checking" });

  useEffect(() => {
    let cancelled = false;
    bootstrapWebSession()
      .then((result) => {
        if (cancelled) {
          return;
        }
        if (result.status === "authenticated") {
          setView({ phase: "authenticated", actor: result.actor, scopes: result.scopes });
        } else if (result.status === "existing") {
          setView({ phase: "existing" });
        } else {
          setView({ phase: "unauthenticated", reason: result.reason });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setView({ phase: "unauthenticated", reason: "the session exchange failed" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div>
      <PageHeader
        title="Session"
        description="The interactive session of this browser tab, exchanged from the login fragment. The session id is kept in this tab's sessionStorage only; it is never shown."
        actions={<RouteChip>same-origin · POST /api/session</RouteChip>}
      />
      <Card>
        <CardBody>
          {view.phase === "checking" ? <p>Checking this tab&rsquo;s session&hellip;</p> : null}
          {view.phase === "authenticated" ? (
            <div>
              <p>
                Authenticated as <b>{view.actor}</b>. The session is bound to this tab and
                disappears when the tab closes.
              </p>
              <p>Granted scopes:</p>
              {view.scopes.map((scope) => (
                <Chip key={scope}>{scope}</Chip>
              ))}
            </div>
          ) : null}
          {view.phase === "existing" ? (
            <p>
              This tab already holds a session. Reload with a fresh login fragment to replace it.
            </p>
          ) : null}
          {view.phase === "unauthenticated" ? (
            <p>
              No session was established for this tab: {view.reason}. Paste the login url from
              the operator host to sign in.
            </p>
          ) : null}
        </CardBody>
      </Card>
    </div>
  );
}
