/**
 * Source and boundary contracts for the read-only console page, in the style
 * of `attempt-source.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  appendTailEvent,
  emptyTailBuffer,
  initialConsoleState,
  MAX_FRAME_BYTES,
  parseTailFrame,
  readConsoleTargets,
  reduceConsoleState,
} from "./console-view";

const CONSOLE_DIR = join(import.meta.dirname);
const SHELL_DIR = join(CONSOLE_DIR, "..", "..", "shell");

const read = (base: string, ...parts: string[]) =>
  readFileSync(join(base, ...parts), "utf8");

const MALFORMED = { ok: false, reason: "malformed" };

function tailData(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    source: { attemptId: "attempt-1", kind: "runner" },
    seq: 0,
    at: "2026-12-22T12:00:00.000Z",
    kind: "message",
    summary: {},
    redaction: "none",
    text: "hello",
    ...overrides,
  });
}

describe("Console page wiring", () => {
  const page = read(CONSOLE_DIR, "page.tsx");
  const client = read(CONSOLE_DIR, "console-client.tsx");
  const css = read(CONSOLE_DIR, "console.module.css");
  const viewNav = read(SHELL_DIR, "view-nav.tsx");
  const topbar = read(SHELL_DIR, "topbar.tsx");

  it("is a dynamic server page that decodes the query and configuration", () => {
    expect(page).toContain('export const dynamic = "force-dynamic";');
    expect(page).not.toContain('"use client"');
    expect(page).toContain("readConsoleTargets(params.attempt)");
    expect(page).toContain('configuredApiOrigin().status === "valid"');
    expect(page).toContain("<ConsoleClient configured={configured} targets={targets} />");
  });

  it("states why nothing is shown", () => {
    expect(client).toContain("const targets = targetResult.ok ? targetResult.targets : [];");
    expect(client).toContain("if (!configured || !targetResult.ok || targets.length === 0)");
    expect(client).toContain("if (!configured)");
    expect(client).toContain("API boundary is not configured");
    expect(client).toContain("if (!targetResult.ok)");
    expect(client).toContain("Attempt query refused");
    expect(client).toContain("The attempt query value was refused (${targetResult.reason})");
    expect(client).toContain("No attempt selected");
    expect(client).toContain("No stream is opened without a target.");
    const hook = client.indexOf("useConsoleStream({ targets, configured })");
    const guard = client.indexOf("if (!configured || !targetResult.ok || targets.length === 0)");
    expect(hook).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(hook);
  });

  it("connects through the hook and reads state, rows and setFollowing", () => {
    expect(client).toContain("useConsoleStream({ targets, configured })");
    expect(client).toContain("const { state, rows, setFollowing } = useConsoleStream");
    expect(client).not.toContain("new EventSource(");
    expect(client).not.toContain("addEventListener(\"tail\"");
    expect(client).toContain("state.malformedFrames !== 0");
    expect(client).toContain("malformed frame");
    expect(client.match(/aria-live=/g)).toHaveLength(1);
    expect(client).toContain('aria-live="polite"');
  });

  it("makes an incoming row available in a new snapshot while following", () => {
    const target = "attempt-1";
    const connecting = reduceConsoleState(initialConsoleState, { type: "connect" }, [target]);
    const open = reduceConsoleState(connecting, { type: "open" }, [target]);
    const afterRow = reduceConsoleState(open, { type: "tail-row" }, [target]);

    expect(afterRow).not.toBe(open);
    expect(afterRow).toMatchObject({ phase: "open", following: true, newLines: 0 });

    const parsed = parseTailFrame("tail", tailData());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      throw new Error("expected the row to decode");
    }
    const buffer = appendTailEvent(emptyTailBuffer, parsed.frame, [target]);
    expect(buffer.rows).toEqual([parsed.frame]);

    const snapshot = client.indexOf("const buffer = rows.kind");
    const visibleRowsAt = client.indexOf("const visible = buffer === null");
    const renderRowsAt = client.indexOf("{visible.map((row) => {");
    expect(snapshot).toBeGreaterThan(-1);
    expect(visibleRowsAt).toBeGreaterThan(snapshot);
    expect(renderRowsAt).toBeGreaterThan(visibleRowsAt);
    expect(client.slice(renderRowsAt)).toContain("<RowBody row={row}");
  });

  it("renders row text in pre with named state and absolute times", () => {
    expect(client).toContain("<pre className={styles.rowText}>{row.text}</pre>");
    expect(client).toContain("<time dateTime={row.at}>{row.at}</time>");
    expect(client).toContain("PHASE_WORDS[state.phase]");
    expect(client).toContain("connecting: \"Connecting\"");
    expect(client).toContain("ended: \"Ended\"");
    expect(client).not.toContain("dangerouslySetInnerHTML");
  });

  it("uses only internal attempt links", () => {
    const links = client.match(/href=\{`[^`]*`\}/g) ?? [];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toBe("href={`/attempt?id=${encodeURIComponent(id)}`}");
    }
    expect(client).not.toMatch(/<a\s/);
  });

  it("keeps the console read-only", () => {
    for (const source of [page, client]) {
      expect(source).not.toContain("dangerouslySetInnerHTML");
      expect(source).not.toContain("AlertBox");
      expect(source).not.toContain("fetch(");
      expect(source).not.toContain("new EventSource(");
      expect(source).not.toMatch(/\bconsole\.(log|warn|error|info|debug|trace)\(/);
    }
  });

  it("offers filters, follow, error jumps and copy as view controls", () => {
    expect(client).toContain("filterTailEvents(buffer,");
    expect(client).toContain("<Switch");
    expect(client).toContain("onChange={setFollowing}");
    expect(client).toContain("formatPlainTextCopy(row)");
    expect(client).toContain("setAttemptFilter(event.target.value)");
    expect(client).toContain("setKindFilter(event.target.value)");
    expect(client).toContain("scrollIntoView");
    expect(client).not.toContain("onConfirm");
  });

  it("jumps only to error rows that the active filters show", () => {
    const start = client.indexOf("function jumpError(");
    expect(start).toBeGreaterThan(-1);
    const end = client.indexOf("\n  function pauseOnScrollUp", start);
    expect(end).toBeGreaterThan(start);
    const jumpBody = client.slice(start, end);
    expect(jumpBody).toContain("findErrorJump(buffer.rows, visible, errorRow, forward)");
    expect(jumpBody).not.toContain("findNextError(buffer");
    expect(jumpBody).not.toContain("findPreviousError(buffer");
    expect(jumpBody).toContain("document.getElementById(rowDomId(rowKey(found)))");
  });

  it("marks and keys a row by the row itself, not by its position", () => {
    expect(client).toContain("setErrorRow(found)");
    expect(client).toContain("row === errorRow");
    expect(client).toContain("const [rowKey] = useState(createRowKeys);");
    expect(client).toContain("<li key={key} id={rowDomId(key)}");
    expect(client).not.toMatch(/\bindex\b/);
  });

  it("handles a refused clipboard", () => {
    const start = client.indexOf("async function copyRow(");
    expect(start).toBeGreaterThan(-1);
    const end = client.indexOf("\n  if (!configured", start);
    expect(end).toBeGreaterThan(start);
    const copyBody = client.slice(start, end);
    expect(copyBody).toContain("formatPlainTextCopy(row)");
    expect(copyBody).toContain("navigator.clipboard.writeText(text)");
    expect(copyBody).toContain("try {");
    expect(copyBody).toMatch(/catch\s*\{[\s\S]*setCopyNote\("Copy refused/);
    expect(client).toContain("{copyNote === \"\" ? null : <p className={styles.note}>{copyNote}</p>}");
  });

  it("keeps the stream keyboard reachable and reduced motion respected", () => {
    expect(client).toContain('role="region"');
    expect(client).toContain('aria-label="Live tail rows"');
    expect(client).toContain("tabIndex={0}");
    expect(client).toContain("onScroll={pauseOnScrollUp}");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("white-space: pre-wrap;");
  });

  it("links Console after Conductor in the rail and in the topbar routes", () => {
    const conductorIndex = viewNav.indexOf('href: "/conductor"');
    const consoleIndex = viewNav.indexOf('href: "/console"');
    const seatsIndex = viewNav.indexOf('href: "/seats"');
    expect(conductorIndex).toBeGreaterThan(-1);
    expect(consoleIndex).toBeGreaterThan(conductorIndex);
    expect(seatsIndex).toBeGreaterThan(consoleIndex);
    const entry = viewNav.slice(consoleIndex, viewNav.indexOf("},", consoleIndex));
    expect(entry).toContain('label: "Console"');
    expect(entry).toContain("sample: false");
    expect(topbar).toContain('{ href: "/console", label: "Console" }');
  });
});

describe("console input boundary", () => {
  it("refuses invalid, missing and wrong-typed target values as typed results", () => {
    expect(readConsoleTargets(undefined)).toEqual({ ok: true, targets: [] });
    expect(readConsoleTargets("attempt-1")).toEqual({
      ok: true,
      targets: ["attempt-1"],
    });
    expect(readConsoleTargets(["a", "b.c", "d-e_f"])).toEqual({
      ok: true,
      targets: ["a", "b.c", "d-e_f"],
    });
    expect(readConsoleTargets(null)).toEqual({ ok: false, reason: "not-a-list" });
    expect(readConsoleTargets(42)).toEqual({ ok: false, reason: "not-a-list" });
    expect(readConsoleTargets({})).toEqual({ ok: false, reason: "not-a-list" });
    expect(readConsoleTargets({ length: 2, 0: "a", 1: "b" })).toEqual({
      ok: false,
      reason: "not-a-list",
    });
    expect(readConsoleTargets([])).toEqual({ ok: false, reason: "not-a-list" });
    expect(readConsoleTargets(["a", "a"])).toEqual({
      ok: false,
      reason: "repeated-target",
    });
    for (const value of ["", ".", "..", "../escape", "has space", "a".repeat(129)]) {
      expect(readConsoleTargets(value), value).toEqual({
        ok: false,
        reason: "invalid-target",
      });
    }
    expect(readConsoleTargets(["ok", "bad id"])).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(
      readConsoleTargets(Array.from({ length: 17 }, (_, index) => `id-${index}`)),
    ).toEqual({ ok: false, reason: "too-many-targets" });
    expect(readConsoleTargets(["__proto__", "constructor", "prototype"])).toEqual({
      ok: true,
      targets: ["__proto__", "constructor", "prototype"],
    });
  });

  it("decodes valid frames and refuses malformed, reserved-key and over-bound frames", () => {
    expect(parseTailFrame("tail", tailData())).toEqual({
      ok: true,
      frame: {
        type: "tail",
        attemptId: "attempt-1",
        source: "runner",
        seq: 0,
        at: "2026-12-22T12:00:00.000Z",
        kind: "message",
        summary: {},
        redaction: "none",
        text: "hello",
      },
    });
    const valid = tailData();
    const malformed: readonly (readonly [string, string])[] = [
      ["tail", "{not json"],
      ["tail", "null"],
      ["tail", "[]"],
      ["tail", '{"seq":0}'],
      ["tail", tailData({ seq: null })],
      ["tail", tailData({ seq: "0" })],
      ["tail", tailData({ text: null })],
      ["tail", tailData({ extra: 1 })],
      ["tail", `${valid.slice(0, -1)},"__proto__":{}}`],
      ["tail", `${valid.slice(0, -1)},"constructor":{}}`],
      ["tail", `${valid.slice(0, -1)},"prototype":{}}`],
      ["tail", tailData({ text: "x".repeat(MAX_FRAME_BYTES) })],
      [
        "control",
        JSON.stringify({
          control: "ended",
          reason: "ended",
          target: { type: "attempt", id: "attempt-1" },
          extra: true,
        }),
      ],
    ];
    for (const [event, data] of malformed) {
      expect(parseTailFrame(event, data), data.slice(0, 60)).toEqual(MALFORMED);
    }
    expect(
      parseTailFrame(
        "control",
        JSON.stringify({
          control: "ended",
          reason: "ended",
          target: { type: "attempt", id: "attempt-1" },
        }),
      ).ok,
    ).toBe(true);
  });
});
