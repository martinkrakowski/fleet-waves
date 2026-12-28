"use client";

/**
 * The sign-out control for this tab's web session. It appears only in the
 * browser when a stored web session id is present, and never writes on click
 * alone: the button opens an `AlertBox` whose confirmation calls
 * `logoutWebSession`. That function forgets the stored id before contacting the
 * server, so a failed or unanswered route is shown as an error and never as
 * success, even after the control itself has nothing left to sign out of.
 */

import { useEffect, useState } from "react";
import { AlertBox, Banner, Button } from "@fleet/ui";
import { logoutWebSession, readStoredWebSessionId } from "../lib/web-session";
import type { LogoutWebSessionResult } from "../lib/web-session";

export interface LogoutConfirmCopy {
  readonly title: string;
  readonly does: string;
  readonly doesNot: string;
  readonly routeNote: string;
}

/** Pure decision: only a non-empty stored web session id merits a sign-out. */
export function shouldRenderLogoutControl(storedSessionId: string | null): boolean {
  return typeof storedSessionId === "string" && storedSessionId.length > 0;
}

/** Pure copy: what signing out does, what it does not do, and the live route. */
export function logoutConfirmCopy(): LogoutConfirmCopy {
  return {
    title: "Sign out of this tab?",
    does: "Ends this tab's web session and forgets the stored session id.",
    doesNot: "It revokes no API token and stops no running work.",
    routeNote: "Live route: POST /api/logout.",
  };
}

/** Pure outcome decision: a failed logout route is reported, never as success. */
export function logoutErrorMessage(result: LogoutWebSessionResult): string | null {
  if (result.ok) {
    return null;
  }
  const detail = result.error.trim();
  if (detail.length === 0) {
    return "Sign-out could not be confirmed: the logout route gave no error detail";
  }
  return `Sign-out could not be confirmed: ${detail}`;
}

export function LogoutControl() {
  const [storedSessionId, setStoredSessionId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // `sessionStorage` is browser-only; reading it after mount keeps the server
  // render and the first client render identical (nothing rendered). The login
  // exchange can store a session later without a reload, and storage writes do
  // not notify the same tab, so keep re-reading while mounted.
  useEffect(() => {
    function syncStoredSession(): void {
      setStoredSessionId(readStoredWebSessionId());
    }
    syncStoredSession();
    const timer = window.setInterval(syncStoredSession, 500);
    window.addEventListener("focus", syncStoredSession);
    window.addEventListener("storage", syncStoredSession);
    document.addEventListener("visibilitychange", syncStoredSession);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", syncStoredSession);
      window.removeEventListener("storage", syncStoredSession);
      document.removeEventListener("visibilitychange", syncStoredSession);
    };
  }, []);

  async function onConfirm(): Promise<void> {
    setBusy(true);
    let result: LogoutWebSessionResult;
    try {
      result = await logoutWebSession();
    } catch {
      result = { ok: false, error: "the logout route failed unexpectedly" };
    } finally {
      setBusy(false);
      setOpen(false);
    }
    setErrorMessage(logoutErrorMessage(result));
    setStoredSessionId(null);
  }

  const error =
    errorMessage === null ? null : (
      <Banner tone="danger" title="Sign-out could not be confirmed">
        <p role="alert">{errorMessage}</p>
      </Banner>
    );

  if (!shouldRenderLogoutControl(storedSessionId)) {
    return error;
  }

  const copy = logoutConfirmCopy();
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Sign out
      </Button>
      <AlertBox
        open={open}
        tone="neutral"
        title={copy.title}
        confirmLabel="Sign out"
        busy={busy}
        confirmDisabled={busy}
        onConfirm={() => void onConfirm()}
        onCancel={() => {
          if (!busy) {
            setOpen(false);
          }
        }}
      >
        <p>{copy.does}</p>
        <p>{copy.doesNot}</p>
        <p>{copy.routeNote}</p>
      </AlertBox>
      {error}
    </>
  );
}
