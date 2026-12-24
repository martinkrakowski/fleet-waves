/**
 * Source-text assertions for the live attempt page, in the style of
 * `lanes/lanes-client.test.tsx`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ATTEMPT_DIR = join(import.meta.dirname);

const read = (...parts: string[]) =>
  readFileSync(join(ATTEMPT_DIR, ...parts), "utf8");

describe("AttemptPage live-source wiring", () => {
  const page = read("page.tsx");
  const client = read("attempt-client.tsx");
  const record = read("components", "live-attempt-record.tsx");
  const operations = read("components", "live-operations-card.tsx");
  const refresh = read("../lanes/use-auto-refresh.ts");

  it("is a dynamic server page that loads the live attempt", () => {
    expect(page).toContain('export const dynamic = "force-dynamic";');
    expect(page).toContain("loadAttemptPage(");
    expect(page).not.toContain("Suspense");
  });

  it("keeps the loader's values out of the client bundle", () => {
    expect(client).not.toMatch(/^import\s+(?!type)[^;]*from\s+"\.\/live"/m);
    expect(client).toContain(
      "useAutoRefresh(data.source, data.fallbackReason, ATTEMPT_REFRESH_MS)",
    );
    expect(client).not.toContain("useSearchParams");
  });

  it("labels the sample and unknown banners", () => {
    expect(client).toContain("Sample data, not this station");
    expect(client).toContain("Recorded host cannot be resolved: holds its slot");
  });

  it("keeps one live region across the page's mutating and read-only cards", () => {
    const all = [client, record, operations].join("\n");
    expect(all.match(/aria-live=/g)).toHaveLength(1);
    expect(operations).toContain("disabled=");
    expect(operations).toContain('aria-disabled={disabled ? "true" : undefined}');
    expect(operations).toContain("AlertBox");
    expect(operations).toContain("onConfirm");
    expect(operations).toContain("actionDisabledReason");
    expect(operations).toContain("buildActionRequest");
    expect(operations).toContain("parseActionResponse");
    expect(operations).toContain("Banner");
    expect(client).toContain("router.refresh()");
  });

  it("keeps the mutating paths out of the client and record components", () => {
    for (const part of [client, record]) {
      expect(part).not.toContain("AlertBox");
      expect(part).not.toContain("onConfirm");
      expect(part).not.toContain("fetch(");
    }
    const all = [client, record, operations].join("\n");
    expect(all).not.toContain("dangerouslySetInnerHTML");
    expect(all).not.toContain("remotePort");
    expect(all).not.toContain("hostName");
  });

  it("moves the attempt page to a 10-second visible-tab poll", () => {
    expect(refresh).toContain("ATTEMPT_REFRESH_MS = 10_000");
    expect(refresh).toContain("intervalMs = 30_000");
  });
});

describe("attempt write wiring", () => {
  const client = read("attempt-client.tsx");
  const operations = read("components", "live-operations-card.tsx");
  const between = (from: string, to: string) =>
    operations.slice(operations.indexOf(from), operations.indexOf(to));

  it("runs both confirmed writes through the store, acceptance under its own name", () => {
    expect(between("async function confirmAction", "async function sendAction")).toContain(
      "await attemptWrites.run(data.attemptId, op, ACTION_SPECS[op].label, send)",
    );
    expect(between("async function confirmAcceptance", "async function sendAcceptance")).toContain(
      'await attemptWrites.run(data.attemptId, "acceptance", "Request acceptance", send)',
    );
  });

  it("shows which write is running and ends each with its banner", () => {
    expect(operations).toMatch(
      /running !== null \? \(\s*<p>\s*\{running === "acceptance" \? "Request acceptance" : ACTION_SPECS\[running\]\.label\} is\s*running for this attempt\./,
    );
    expect(operations).toContain("setBanner(bannerState);\n    attemptWrites.finish(data.attemptId, outcome, reload);");
  });

  it("loads the record again after a completed or unknown write, not after a refused (second) or failed (last) one", () => {
    const cases = between("switch (outcome.status)", "async function confirmAcceptance").split(/\n\s*(?=case |default:)/);
    const reload = cases.slice(1).map((part) => /\},\s*(true|false),\s*\);/.exec(part)?.[1]);
    expect(reload).toEqual(["true", "false", "true", "false"]);
  });

  it("removes its result listener with the page or for another attempt", () => {
    expect(client).toMatch(
      /useEffect\(\s*\(\) =>\s*attemptWrites\.onResult\(\(writtenId, text\) => \{[^}]*\}\),\s*\[data\.attemptId\],\s*\);/,
    );
  });
});

describe("action dialog and select wiring", () => {
  const ui = (file: string) =>
    read("..", "..", "..", "..", "..", "packages", "ui", "src", file);
  const operations = read("components", "live-operations-card.tsx");
  const alertBox = ui("AlertBox.tsx");
  const select = ui("Select.tsx");

  it("passes busy to both confirmation dialogs and warns on an acceptance timeout", () => {
    expect(operations).toContain("busy={inFlightOp === op}");
    expect(operations).toContain("busy={acceptancePending}");
    expect(operations).toMatch(
      /result\.kind === "timeout" \|\| result\.kind === "unknown"\)\s*\) \{\s*setBanner\(\{\s*tone: "warn",\s*title: "Acceptance outcome unknown\."/,
    );
  });

  it("AlertBox ignores Escape, backdrop and Cancel while busy", () => {
    expect(alertBox).toContain("busy = false");
    expect(alertBox).toContain("if (!busy) onCancel();");
    expect(alertBox).toContain(
      "if (!busy && event.target === event.currentTarget) onCancel();",
    );
    expect(alertBox).toContain("disabled={busy} onClick={onCancel}");
    expect(alertBox).toContain("disabled={confirmDisabled || busy}");
    expect(alertBox).toContain("[open, onCancel, busy]");
  });

  it("AlertBox traps Tab across the dialog's focusable descendants and prevents default when none exist", () => {
    expect(alertBox).toContain("ref={dialogRef}");
    expect(alertBox).toContain("dialogRef.current");
    expect(alertBox).toContain("querySelectorAll<HTMLElement>(");
    expect(alertBox).toMatch(
      /focusable\.length === 0\) \{\s*event\.preventDefault\(\);\s*return;/,
    );
    expect(alertBox).not.toContain(
      "[cancelButtonRef.current, confirmButtonRef.current]",
    );
  });

  it("Select falls back to a generated id", () => {
    expect(select).toContain("const generatedId = useId();");
    expect(select).toContain("const selectId = id ?? generatedId;");
  });
});
