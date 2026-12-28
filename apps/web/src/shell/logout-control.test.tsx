/**
 * Contracts for the sign-out control. There is no DOM testing library in the
 * web suite: the visibility, copy and outcome decisions are tested as pure
 * functions, and the component wiring is pinned against the component source.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { logoutConfirmCopy, logoutErrorMessage, shouldRenderLogoutControl } from "./logout-control";
import { readStoredWebSessionId } from "../lib/web-session";

const SHELL_DIR = join(import.meta.dirname);
const read = (...parts: string[]) => readFileSync(join(SHELL_DIR, ...parts), "utf8");

function sliceBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  return start >= 0 && end > start ? source.slice(start, end) : "";
}

describe("LogoutControl decisions and wiring", () => {
  const control = read("logout-control.tsx");
  const topbar = read("topbar.tsx");

  it("renders nothing without a stored session", () => {
    expect(shouldRenderLogoutControl(null)).toBe(false);
    expect(shouldRenderLogoutControl("")).toBe(false);
    expect(shouldRenderLogoutControl("stored-tab-session")).toBe(true);

    // Unreadable storage: the real reader returns null and nothing is shown.
    const blockedStorage = {
      getItem() {
        throw new Error("storage blocked");
      },
      setItem() {},
      removeItem() {},
    };
    expect(shouldRenderLogoutControl(readStoredWebSessionId(blockedStorage))).toBe(false);

    expect(control).toContain("readStoredWebSessionId()");
    expect(control).toContain("errorMessage === null ? null : (");
    expect(control).toMatch(
      /if \(!shouldRenderLogoutControl\(storedSessionId\)\) \{\s*return error;\s*\}/,
    );
  });

  it("updates the control when a session is stored after mount", () => {
    expect(control).toContain("setInterval(syncStoredSession");
    expect(control).toContain('window.addEventListener("storage", syncStoredSession)');
    expect(control).toContain('window.addEventListener("focus", syncStoredSession)');
    expect(control).toContain("window.clearInterval(timer)");
  });

  it("calls nothing until confirmed", () => {
    const button = sliceBetween(control, "<Button", "</Button>");
    expect(button).toContain('onClick={() => setOpen(true)}');
    expect(button).not.toContain("logoutWebSession");
    expect(button).not.toContain("onConfirm");

    const confirmAt = control.indexOf("onConfirm");
    const callAt = control.indexOf("logoutWebSession(");
    expect(confirmAt).toBeGreaterThan(-1);
    expect(callAt).toBeGreaterThan(confirmAt);
    expect(control.split("logoutWebSession(").length - 1).toBe(1);

    const cancel = sliceBetween(control, "onCancel={() => {", "}}");
    expect(cancel).toContain("setOpen(false)");
    expect(cancel).not.toContain("logoutWebSession");
    expect(control).toContain("onConfirm={() => void onConfirm()}");

    // The topbar only renders the component; it holds no confirmation logic.
    expect(topbar).toContain("<LogoutControl />");
    expect(topbar).not.toContain("AlertBox");
    expect(topbar).not.toContain("logoutWebSession");
  });

  it("shows the error when the logout route fails", () => {
    expect(logoutErrorMessage({ ok: true })).toBeNull();
    expect(logoutErrorMessage({ ok: false, error: "the logout route answered 503" })).toContain(
      "the logout route answered 503",
    );
    expect(
      logoutErrorMessage({ ok: false, error: "the request timed out and the outcome is unknown" }),
    ).toContain("the request timed out and the outcome is unknown");
    expect(logoutErrorMessage({ ok: false, error: "   " })).toMatch(/could not be confirmed/);

    // logoutWebSession already cleared the stored id before contacting the
    // server: hiding the button must not hide the failure.
    expect(control).toContain("result = await logoutWebSession();");
    expect(control).toContain("logoutErrorMessage(result)");
    expect(control).toContain("setStoredSessionId(null)");
    expect(control).toContain('role="alert"');
  });

  it("states what signing out does and does not do", () => {
    const copy = logoutConfirmCopy();
    expect(copy.title.toLowerCase()).toContain("sign out");
    expect(copy.does.toLowerCase()).toContain("ends this tab's web session");
    expect(copy.does.toLowerCase()).toContain("forgets the stored");
    expect(copy.doesNot.toLowerCase()).toContain("revokes no api token");
    expect(copy.doesNot.toLowerCase()).toContain("stops no running work");
    expect(copy.routeNote.toLowerCase()).toContain("live route");
    expect(copy.routeNote).toContain("POST /api/logout");

    expect(control).toContain("title={copy.title}");
    expect(control).toContain("{copy.does}");
    expect(control).toContain("{copy.doesNot}");
    expect(control).toContain("{copy.routeNote}");
  });
});
