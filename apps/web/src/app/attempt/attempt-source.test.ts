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

  it("closes each dialog at the start, and only when the store took the write", () => {
    expect(between("function confirmAction", "async function sendAction")).toMatch(
      /const started = attemptWrites\.start\(data\.attemptId, op, ACTION_SPECS\[op\]\.label, send, Date\.now\(\)\);\s*if \(started === null\) return;\s*setPendingOp\(null\);\s*ignoreSecondClick\(window\);\s*\}/,
    );
    expect(between("function confirmAcceptance", "async function sendAcceptance")).toMatch(
      /const started = attemptWrites\.start\(data\.attemptId, "acceptance", "Request acceptance", send, Date\.now\(\)\);\s*if \(started === null\) return;\s*setAcceptanceOpen\(false\);\s*ignoreSecondClick\(window\);\s*\}/,
    );
    expect(operations).not.toContain("await attemptWrites");
    expect(operations.match(/confirmDisabled=\{[^}]*running !== null/g)).toHaveLength(1);
    expect(operations).toMatch(/confirmDisabled=\{\s*acceptancePending \|\|/);
  });

  it("keeps the action note and the record state apart in the one live region", () => {
    expect(client).toMatch(
      /aria-live="polite">\s*<span>\{copied \?\? actionNote\}<\/span>\s*<span>\{announcementFor\(data\)\}<\/span>\s*<\/p>/,
    );
  });

  it("clears only the copy note on a record load, the action note for another attempt or a copy", () => {
    expect(client).toMatch(/useEffect\(\(\) => \{\s*setCopied\(null\);\s*\}, \[data\]\);/);
    expect(client).toMatch(/useEffect\(\(\) => \{\s*setActionNote\(null\);\s*\}, \[data\.attemptId\]\);/);
    expect(client).toMatch(/const onCopied = \(message: string\) => \{\s*setActionNote\(null\);\s*setCopied\(message\);/);
    expect(client.match(/setActionNote\(null\)/g)).toHaveLength(2);
    expect(client).toContain("renderSidebar(data, context, onCopied)");
    expect(client).toContain("renderRecord(data, context, onCopied)");
  });

  it("does not make the running line a live region", () => {
    expect(operations).toContain("<RunningLine");
    expect(operations).not.toContain("aria-live");
  });

  it("describes the four buttons, while a write runs, by the part of the line that does not tick", () => {
    expect(operations.match(/aria-describedby=\{running !== null \? reasonId : undefined\}/g)).toHaveLength(2);
    expect(operations).toContain("<span id={reasonId}>{WAITING_REASON}</span>");
    expect(operations.match(/id=\{reasonId\}/g)).toHaveLength(1);
  });

  it("ticks only inside the running line, which is there only while a write runs", () => {
    expect(operations.match(/startTicking\(/g)).toHaveLength(1);
    expect(operations).toMatch(/useEffect\(\s*\(\) =>\s*startTicking\(/);
    expect(operations).toMatch(/\{running !== null && startedAtMs !== null \? \(\s*<RunningLine/);
    expect(operations).not.toContain("setInterval");
    expect(client).not.toContain("startTicking");
  });

  it("advances the running line from the clock, each tick of each write", () => {
    expect(operations).toMatch(
      /useEffect\(\s*\(\) =>\s*startTicking\(\(\) => \{\s*const now = Date\.now\(\);\s*setNowMs\(now\);\s*attemptWrites\.noteSlow\(attemptId, writeLabel\(write\), WRITE_LIMIT_MS\[write\], now\);\s*\}, document\),\s*\[attemptId, write, startedAtMs\],\s*\);/,
    );
    expect(operations).toContain("runningLine(writeLabel(write), startedAtMs, nowMs, WRITE_LIMIT_MS[write])");
  });

  it("says after how long an answer came, counted from the start of the write", () => {
    expect(operations).toContain(
      "elapsedText(Date.now() - (attemptWrites.get(data.attemptId).startedAtMs ?? Date.now()))",
    );
    expect(operations.match(/ after \$\{elapsed\(\)\}\./g)).toHaveLength(2);
  });

  it("titles an unknown outcome by whether any answer arrived", () => {
    expect(operations).toContain("title: unknownTitle(op, noAnswerArrived(result)),");
    expect(operations).toContain('title: unknownTitle("acceptance", result.noAnswer === true),');
  });

  it("gives each write the limit its texts name", () => {
    expect(operations).toContain("timeoutMs: WRITE_LIMIT_MS[input.operationId]");
  });

  it("clears the copy note when a result arrives, and watches the attempt it shows", () => {
    expect(client).toMatch(/onResult\(\(writtenId, text\) => \{\s*setCopied\(null\);/);
    expect(client).toContain("useAttemptWrite(data.attemptId)");
    expect(client).toContain("attemptWrites.takeReload(data.attemptId)");
    expect(client).not.toMatch(/useAttemptWrite\(["'`]/);
  });

  it("dims a button that is not natively disabled, also under the pointer", () => {
    const css = read("attempt.module.css");
    expect(css).toMatch(/\.actionRow button\[aria-disabled="true"\] \{\s*opacity: 0\.55;\s*cursor: not-allowed;/);
    expect(css).toMatch(/\.actionRow button\[aria-disabled="true"\]:hover \{\s*background: var\(--bg-surface\);/);
  });

  it("shows which write is running and ends each with its banner", () => {
    expect(operations).toMatch(
      /write === "acceptance" \? "Request acceptance" : ACTION_SPECS\[write\]\.label/,
    );
    expect(operations).toContain("attemptWrites.setBanner(data.attemptId, bannerState);\n    attemptWrites.finish(data.attemptId, spokenResult(bannerState), reload);");
  });

  it("loads the record again after a completed or unknown write, not after a refused (second) or failed (last) one", () => {
    const cases = between("switch (outcome.status)", "function confirmAcceptance").split(/\n\s*(?=case |default:)/);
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

  it("holds no dialog open as busy and warns on an acceptance timeout", () => {
    // The dialog is closed once the write starts, so it is never held open.
    expect(operations).not.toContain("busy=");
    expect(operations).toMatch(
      /result\.kind === "timeout" \|\| result\.kind === "unknown"\)\s*\) \{\s*banner = \{\s*tone: "warn",\s*title: unknownTitle\("acceptance", result\.noAnswer === true\),/,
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
