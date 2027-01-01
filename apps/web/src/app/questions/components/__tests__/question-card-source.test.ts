/**
 * Source-text assertions that the questions components follow the Web UI
 * action rules in AGENTS.md, plus refusal tests for the bounded source reader.
 */
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const COMPONENTS_DIR = join(import.meta.dirname, "..");
const QUESTIONS_DIR = join(import.meta.dirname, "..", "..");
const MAX_BYTES = 65_536;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OPTION_KEYS = new Set(["maxBytes"]);

type Refusal = { ok: false; reason: string };
type Snapshot = { ok: true; value: Record<string, unknown> } | Refusal;
type ReadResult = { ok: true; source: string } | Refusal;

const invalidOptions: Refusal = { ok: false, reason: "invalid-options" };
const unreadable: Refusal = { ok: false, reason: "unreadable-file" };
const tooLarge: Refusal = { ok: false, reason: "file-too-large" };

function snapshotPlainData(input: unknown): Snapshot {
  if (input === undefined) return { ok: true, value: {} };
  if (typeof input !== "object" || input === null) return invalidOptions;
  try {
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return invalidOptions;
    const value: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== "string" || RESERVED_KEYS.has(key)) return invalidOptions;
      const descriptor = Reflect.getOwnPropertyDescriptor(input, key);
      if (descriptor === undefined) return invalidOptions;
      if (!("value" in descriptor)) return { ok: false, reason: "getter-rejected" };
      value[key] = descriptor.value;
    }
    return { ok: true, value };
  } catch {
    return invalidOptions;
  }
}

function readOpened(fd: number, limit: number): ReadResult {
  const stat = fstatSync(fd);
  if (!stat.isFile()) return unreadable;
  if (stat.size > limit) return tooLarge;
  const buffer = Buffer.alloc(limit + 1);
  let total = 0;
  for (;;) {
    const count = readSync(fd, buffer, total, buffer.length - total, null);
    if (count === 0) break;
    total += count;
    if (total > limit) return tooLarge;
  }
  return { ok: true, source: buffer.toString("utf8", 0, total) };
}

function readBoundedSource(path: unknown, options?: unknown): ReadResult {
  if (typeof path !== "string" || path.length === 0) {
    return { ok: false, reason: "invalid-path" };
  }
  const snapshot = snapshotPlainData(options);
  if (!snapshot.ok) return snapshot;
  for (const key of Object.keys(snapshot.value)) {
    if (!OPTION_KEYS.has(key)) return invalidOptions;
  }
  const limit = snapshot.value.maxBytes ?? MAX_BYTES;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_BYTES
  ) {
    return invalidOptions;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    return readOpened(fd, limit);
  } catch {
    return unreadable;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The read already settled; a failed close has nothing left to refuse.
      }
    }
  }
}

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "question-card-source-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tagWindows(source: string, open: string, close: string): string[] {
  const windows: string[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(open, from);
    if (start === -1) return windows;
    const end = source.indexOf(close, start);
    windows.push(
      end === -1 ? source.slice(start) : source.slice(start, end + close.length),
    );
    from = start + open.length;
  }
}

describe("readBoundedSource refusals", () => {
  it("refuses null, undefined, non-string, and empty paths with invalid-path", () => {
    // Cost bound: O(1) calls per value, no filesystem access before refusal.
    for (const path of [null, undefined, 42, true, {}, [], ""]) {
      expect(readBoundedSource(path)).toEqual({ ok: false, reason: "invalid-path" });
    }
  });

  it("refuses non-plain options, getter properties without invoking them, reserved object-prototype keys, and throwing proxy traps", () => {
    // Cost bound: O(1) option inspections per case, one temp file per run.
    withTempDir((dir) => {
      const path = join(dir, "source.tsx");
      writeFileSync(path, "export {};\n");

      expect(readBoundedSource(path, [])).toEqual(invalidOptions);
      expect(readBoundedSource(path, new Date())).toEqual(invalidOptions);
      expect(readBoundedSource(path, new Map())).toEqual(invalidOptions);
      expect(readBoundedSource(path, "maxBytes")).toEqual(invalidOptions);

      let getterInvoked = false;
      const withGetter = {
        get maxBytes() {
          getterInvoked = true;
          return 10;
        },
      };
      expect(readBoundedSource(path, withGetter)).toEqual({
        ok: false,
        reason: "getter-rejected",
      });
      expect(getterInvoked).toBe(false);

      for (const raw of [
        '{"__proto__": {"maxBytes": 1}}',
        '{"constructor": 1}',
        '{"prototype": 1}',
      ]) {
        expect(readBoundedSource(path, JSON.parse(raw))).toEqual(invalidOptions);
      }

      expect(readBoundedSource(path, { maxBytes: 1, extra: true })).toEqual(
        invalidOptions,
      );
      for (const maxBytes of [0, 1.5, -1, MAX_BYTES + 1, "10"]) {
        expect(readBoundedSource(path, { maxBytes })).toEqual(invalidOptions);
      }

      const throwingOwnKeys = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("trap");
          },
        },
      );
      expect(readBoundedSource(path, throwingOwnKeys)).toEqual(invalidOptions);

      const throwingPrototype = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error("trap");
          },
        },
      );
      expect(readBoundedSource(path, throwingPrototype)).toEqual(invalidOptions);

      const throwingDescriptor = new Proxy(
        { maxBytes: 1 },
        {
          getOwnPropertyDescriptor() {
            throw new Error("trap");
          },
        },
      );
      expect(readBoundedSource(path, throwingDescriptor)).toEqual(invalidOptions);

      expect(readBoundedSource(path, { maxBytes: 1024 })).toEqual({
        ok: true,
        source: "export {};\n",
      });
    });
  });

  it("returns unreadable-file for missing or unreadable file paths", () => {
    // Cost bound: two open attempts (one missing path, one directory).
    withTempDir((dir) => {
      expect(readBoundedSource(join(dir, "missing.tsx"))).toEqual(unreadable);
      expect(readBoundedSource(dir)).toEqual(unreadable);
    });
  });

  it("returns file-too-large when file exceeds MAX_BYTES", () => {
    // Cost bound: two files of at most MAX_BYTES + 1 bytes, read at most once each.
    withTempDir((dir) => {
      const over = join(dir, "over.tsx");
      writeFileSync(over, "a".repeat(MAX_BYTES + 1));
      expect(readBoundedSource(over)).toEqual(tooLarge);

      const exact = join(dir, "exact.tsx");
      writeFileSync(exact, "a".repeat(MAX_BYTES));
      const result = readBoundedSource(exact);
      expect(result.ok).toBe(true);

      const small = join(dir, "small.tsx");
      writeFileSync(small, "0123456789A");
      expect(readBoundedSource(small, { maxBytes: 10 })).toEqual(tooLarge);
    });
  });
});

describe("questions components source contracts", () => {
  const card = readFileSync(join(COMPONENTS_DIR, "question-card.tsx"), "utf8");
  const client = readFileSync(join(QUESTIONS_DIR, "questions-client.tsx"), "utf8");
  const files = [
    ["question-card.tsx", card],
    ["questions-client.tsx", client],
  ] as const;

  it("reads non-empty source for both questions components", () => {
    // Cost bound: two fixed reads of source files under 200 lines each.
    for (const [file, source] of files) {
      expect(source, file).toBeTruthy();
    }
  });

  it("forbids button controls, click handlers, and confirm dialogs in both components", () => {
    // Cost bound: O(total source bytes) linear substring checks.
    for (const [file, source] of files) {
      for (const token of ["<Button", "<button", "onClick=", "AlertBox", "onConfirm"]) {
        expect(source, `${file} contains ${token}`).not.toContain(token);
      }
    }
  });

  it("pins the one-way door and CLI-boundary copy in question-card.tsx", () => {
    // Cost bound: two substring checks over one file.
    expect(card).toContain("One-way door: answered only by the owner's signed decision");
    expect(card).toContain("Or answer with the CLI:");
  });

  it("pins the read-only copy in questions-client.tsx", () => {
    // Cost bound: one substring check over one file.
    expect(client).toContain("An open two-way question can be answered here after a confirmation; an answer grants, merges and starts nothing.");
  });

  it("keeps each Select and Switch view control immediate with an onChange in its tag", () => {
    // Cost bound: linear scan of questions-client.tsx for two tag names.
    const selects = tagWindows(client, "<Select", "</Select>");
    const switches = tagWindows(client, "<Switch", "/>");
    expect(selects).toHaveLength(1);
    expect(switches).toHaveLength(2);
    for (const tag of [...selects, ...switches]) {
      expect(tag).toContain(" onChange=");
    }
  });
});
