import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_MEMORY_MS, MAX_CANCELLED_JOBS, MAX_EPOCH_MARKS } from "./runner-leases.js";
import { MAX_COMPLETED_OUTCOMES, MAX_OUTCOME_BYTES } from "./runner-limits.js";
import {
  createRunnerMemoryFile,
  emptyRunnerMemory,
  MAX_LATE_RESULT_BYTES,
  MAX_LATE_RESULTS,
  MAX_MEMORY_FILE_BYTES,
  MEMORY_VERSION,
  type RunnerMemory,
  type RunnerMemoryCancel,
  type RunnerMemoryGrant,
  type RunnerMemoryLateResult,
  type RunnerMemoryOutcome,
  type RunnerMemoryOutcomeBody,
  type RunnerMemoryOutcomeTooLarge,
} from "./runner-memory-file.js";

// The calls a save makes that change or flush something, in order. `failAt` makes the call at that
// position fail; `before` runs ahead of each call, to look at the directory as a crash would leave it.
type Step = "mode" | "write" | "flush" | "close" | "rename";
const seam = vi.hoisted(() => ({
  steps: [] as string[],
  chmodCalls: [] as Array<{ path: string; mode: number }>,
  failAt: 0,
  before: null as (() => void) | null,
  /** The error that opening or reading the memory file itself meets. */
  openError: null as string | null,
  readError: null as string | null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const step = (name: Step): void => {
    const hook = seam.before;
    if (hook !== null) {
      seam.before = null;
      hook();
      seam.before = hook;
    }
    seam.steps.push(name);
    if (seam.steps.length === seam.failAt) {
      throw new Error(`simulated failure of ${name}`);
    }
  };
  const fchmodSync = (fd: number, mode: number): void => {
    step("mode");
    actual.fchmodSync(fd, mode);
  };
  const writeSync = ((fd: number, bytes: Buffer, offset: number, length: number) => {
    step("write");
    return actual.writeSync(fd, bytes, offset, length);
  }) as typeof actual.writeSync;
  const fsyncSync = (fd: number): void => {
    step("flush");
    actual.fsyncSync(fd);
  };
  const closeSync = (fd: number): void => {
    // As the system does: the handle is gone also when the close reports an error.
    actual.closeSync(fd);
    step("close");
  };
  const renameSync: typeof actual.renameSync = (from, to) => {
    step("rename");
    actual.renameSync(from, to);
  };
  const refuse = (code: string): never => {
    throw Object.assign(new Error(`simulated ${code}`), { code });
  };
  const openSync: typeof actual.openSync = (path, flags, mode) =>
    seam.openError !== null && String(path).endsWith("memory.json") ? refuse(seam.openError) : actual.openSync(path, flags, mode);
  const readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) =>
    seam.readError === null ? actual.readSync(fd, buffer, offset, length, position) : refuse(seam.readError)) as typeof actual.readSync;
  const chmodSync: typeof actual.chmodSync = (path, mode) => {
    seam.chmodCalls.push({ path: String(path), mode: Number(mode) });
    actual.chmodSync(path, mode);
  };
  return { ...actual, openSync, readSync, chmodSync, fchmodSync, writeSync, fsyncSync, closeSync, renameSync };
});

/** What a save does once its directory is prepared. */
const SAVE_STEPS: readonly Step[] = ["mode", "write", "flush", "close", "rename", "flush", "close"];
const RENAME_AT = 5;
const LAST_FLUSH_AT = 6;

// Later than every real file time, so that only a test which sets one dates a loss by it.
const CLOCK = 4_000_000_000_000;
const HOUR = 3_600_000;
const clock = (): number => CLOCK;

let dir: string;
const memoryDir = (): string => join(dir, "runner-state");
const memoryPath = (): string => join(memoryDir(), "memory.json");
const adapter = (now: () => number = clock) => createRunnerMemoryFile({ stateDir: dir, now });
const recoveredEmpty = { ok: true, memory: emptyRunnerMemory(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS } as const;
const emptyLoad = { ok: true, memory: emptyRunnerMemory(), recovered: false } as const;

function grant(jobId: string, at: number, epoch = 1): RunnerMemoryGrant {
  return { jobId, leaseId: `lease-${jobId}`, epoch, runnerId: "runner-1", hostScope: "host-1", at };
}
function cancel(jobId: string, at: number): RunnerMemoryCancel {
  return { jobId, at };
}
function outcomeBody(jobId: string, at: number, body = '{"ok":true}'): RunnerMemoryOutcomeBody {
  return { jobId, at, body };
}
function outcomeTooLarge(jobId: string, at: number): RunnerMemoryOutcomeTooLarge {
  return { jobId, at, tooLarge: true };
}
function lateResult(jobId: string, at: number, body = '{"late":1}'): RunnerMemoryLateResult {
  return { jobId, at, body };
}
function put(value: unknown): void {
  mkdirSync(memoryDir(), { recursive: true, mode: 0o700 });
  const text = typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value);
  writeFileSync(memoryPath(), text, { mode: 0o600 });
  chmodSync(memoryPath(), 0o600);
}
function rawFile(): string {
  return readFileSync(memoryPath(), "utf8");
}
function asides(): string[] {
  return readdirSync(memoryDir()).filter((name) => name.startsWith("memory.json.unreadable-")).sort();
}
function validFile(): RunnerMemory {
  return {
    grants: [grant("job-1", CLOCK - 10), grant("job-2", CLOCK - 5, 3)],
    cancels: [cancel("job-3", CLOCK - 4)],
    outcomes: [outcomeBody("job-4", CLOCK - 3), outcomeTooLarge("job-5", CLOCK - 2)],
    lateResults: [lateResult("job-6", CLOCK - 1)],
  };
}

/** Run one call with the step at `position` failing. */
function failing<T>(position: number, run: () => T): T {
  seam.steps = [];
  seam.failAt = position;
  try {
    return run();
  } finally {
    seam.failAt = 0;
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-memory-"));
  seam.steps = [];
  seam.chmodCalls = [];
  seam.failAt = 0;
  seam.before = null;
  seam.openError = null;
  seam.readError = null;
});
afterEach(() => {
  try {
    chmodSync(memoryDir(), 0o700);
  } catch {
    // the directory may not exist
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("createRunnerMemoryFile", () => {
  it("starts empty when there is no file", () => {
    const file = adapter();
    expect(file.load()).toEqual(emptyLoad);
    // Not a constant empty store: the same adapter reports the memory it was given afterwards.
    expect(file.save({ ...emptyRunnerMemory(), cancels: [cancel("j1", CLOCK)] })).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory: { ...emptyRunnerMemory(), cancels: [cancel("j1", CLOCK)] }, recovered: false });
  });

  it("loads what was saved, in the same order", () => {
    const file = adapter();
    const memory: RunnerMemory = {
      grants: [grant("j2", CLOCK - 20, 2), grant("j1", CLOCK - 10, 1), grant("j3", CLOCK - 5, 4)],
      cancels: [cancel("c2", CLOCK - 15), cancel("c1", CLOCK - 3)],
      outcomes: [outcomeBody("o1", CLOCK - 12, '{"a":1}'), outcomeTooLarge("o2", CLOCK - 8), outcomeBody("o3", CLOCK - 2, '{"é":"\n"}')],
      lateResults: [lateResult("l2", CLOCK - 9, '{"x":2}'), lateResult("l1", CLOCK - 1, '{"y":"ü"}')],
    };
    expect(file.save(memory)).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory, recovered: false });
    expect(JSON.parse(rawFile())).toEqual({ v: MEMORY_VERSION, ...memory });
  });

  it("writes a private file in a private directory", () => {
    const file = adapter();
    expect(file.save(validFile())).toBe(true);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    expect(lstatSync(memoryDir()).mode & 0o777).toBe(0o700);
    expect(lstatSync(memoryDir()).uid).toBe(uid);
    expect(lstatSync(memoryPath()).mode & 0o777).toBe(0o600);
    expect(lstatSync(memoryPath()).uid).toBe(uid);
    expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
  });

  it("writes a file the owner can read under a umask that takes that right away", () => {
    const file = adapter();
    expect(file.save(emptyRunnerMemory())).toBe(true);
    const umask = process.umask(0o477);
    try {
      expect(file.save(validFile())).toBe(true);
    } finally {
      process.umask(umask);
    }
    expect(lstatSync(memoryPath()).mode & 0o777).toBe(0o600);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
    expect(asides()).toEqual([]);
  });

  it("keeps the old file when a save fails", () => {
    const file = adapter();
    const initial = validFile();
    expect(file.save(initial)).toBe(true);
    const before = rawFile();

    // Over the limits: refused before any write.
    expect(file.save({ ...initial, grants: Array.from({ length: MAX_EPOCH_MARKS + 1 }, (_, i) => grant(`g-${i}`, CLOCK)) })).toBe(false);
    expect(rawFile()).toBe(before);

    // Every step up to and including the rename: no temporary file, and the old file untouched.
    const next = { ...emptyRunnerMemory(), cancels: [cancel("other", CLOCK)] };
    for (let position = 1; position <= RENAME_AT; position += 1) {
      expect(failing(position, () => file.save(next))).toBe(false);
      expect(seam.steps[position - 1]).toBe(SAVE_STEPS[position - 1]);
      expect(rawFile()).toBe(before);
      expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
      expect(file.load()).toEqual({ ok: true, memory: initial, recovered: false });
    }

    // Not a constant refusal: the same save works once nothing fails, in exactly these steps.
    seam.steps = [];
    expect(file.save(next)).toBe(true);
    expect(seam.steps).toEqual(SAVE_STEPS);
    expect(file.load()).toEqual({ ok: true, memory: next, recovered: false });
  });

  it("answers false with the new file whole in place when only the last directory flush fails", () => {
    const file = adapter();
    const initial = validFile();
    const next = { ...emptyRunnerMemory(), outcomes: [outcomeTooLarge("new-job", CLOCK)] };
    expect(file.save(initial)).toBe(true);

    expect(failing(LAST_FLUSH_AT, () => file.save(next))).toBe(false);
    expect(seam.steps).toEqual(SAVE_STEPS);
    expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
    expect(file.load()).toEqual({ ok: true, memory: next, recovered: false });

    // The caller still holds the old memory; its next save puts that in place.
    expect(file.save(initial)).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory: initial, recovered: false });
  });

  it("gives no epoch twice whichever memory a failed save leaves on disk", () => {
    // The rule for a caller, in its smallest form: save first, and give only when the save answers true.
    const caller = () => {
      const file = adapter();
      const loaded = file.load();
      let known = loaded.ok ? loaded.memory : emptyRunnerMemory();
      return (epoch: number): "given" | "stale" | "unsaved" => {
        if (known.grants.some((entry) => entry.jobId === "job" && entry.epoch >= epoch)) {
          return "stale";
        }
        const next = { ...known, grants: [grant("job", CLOCK, epoch)] };
        if (!file.save(next)) {
          return "unsaved";
        }
        known = next;
        return "given";
      };
    };
    const first = caller();
    expect(first(1)).toBe("given");

    // Old content on disk: after a restart the epoch that was not given is still free, and is given once.
    expect(failing(RENAME_AT, () => first(2))).toBe("unsaved");
    const second = caller();
    expect(second(1)).toBe("stale");
    expect(second(2)).toBe("given");

    // New content on disk: the same process may still give the epoch; a restarted one refuses it.
    expect(failing(LAST_FLUSH_AT, () => second(3))).toBe("unsaved");
    const restarted = caller();
    expect(restarted(3)).toBe("stale");
    expect(restarted(4)).toBe("given");
    expect(failing(LAST_FLUSH_AT, () => restarted(5))).toBe("unsaved");
    expect(restarted(5)).toBe("given");
    expect(caller()(5)).toBe("stale");
  });

  it("holds the whole old or the whole new memory when the process ends at any step of a save", () => {
    const file = adapter();
    const initial = validFile();
    const next = { ...emptyRunnerMemory(), cancels: [cancel("next", CLOCK)] };
    expect(file.save(initial)).toBe(true);

    const seen: unknown[] = [];
    seam.steps = [];
    seam.before = () => {
      const copy = mkdtempSync(join(dir, "crash-"));
      mkdirSync(join(copy, "runner-state"), { mode: 0o700 });
      for (const name of readdirSync(memoryDir())) {
        copyFileSync(join(memoryDir(), name), join(copy, "runner-state", name));
      }
      const steps = seam.steps;
      seam.steps = [];
      const after = createRunnerMemoryFile({ stateDir: copy, now: clock });
      seen.push(after.load());
      // The next process saves as usual, and the temporary file of the ended one is gone.
      expect(after.save(initial)).toBe(true);
      expect(readdirSync(join(copy, "runner-state"))).toEqual(["memory.json"]);
      seam.steps = steps;
    };
    expect(file.save(next)).toBe(true);
    seam.before = null;

    const old = { ok: true, memory: initial, recovered: false };
    const fresh = { ok: true, memory: next, recovered: false };
    expect(seen).toEqual([old, old, old, old, old, fresh, fresh]);
  });

  it("removes only its own leftover temporary files", () => {
    put({ v: MEMORY_VERSION, ...validFile() });
    const leftover = "memory.json.123-0123456789abcdef.tmp";
    const others = ["memory.json.123-0123456789abcdef.tmp.keep", "memory.json.unreadable-1-abc", "other.tmp"];
    for (const name of [leftover, ...others]) {
      writeFileSync(join(memoryDir(), name), "x", { mode: 0o600 });
    }
    const file = adapter();
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
    expect(existsSync(join(memoryDir(), leftover))).toBe(true);
    expect(file.save(validFile())).toBe(true);
    expect(readdirSync(memoryDir()).sort()).toEqual(["memory.json", ...others].sort());
  });

  it("saves nothing until the entry of a new directory is flushed", () => {
    const file = adapter();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // The handle that checked the directory is closed first; the flush of the parent comes next.
      expect(failing(2, () => file.save(validFile()))).toBe(false);
      expect(seam.steps.slice(0, 2)).toEqual(["close", "flush"]);
      expect(readdirSync(memoryDir())).toEqual([]);
    }
    expect(file.save(validFile())).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
  });

  it("creates runner-state with mode 0o700 under a restrictive umask without altering existing directories", () => {
    const file = adapter();
    const umask = process.umask(0o477);
    try {
      expect(file.save(validFile())).toBe(true);
    } finally {
      process.umask(umask);
    }
    expect(lstatSync(memoryDir()).mode & 0o777).toBe(0o700);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });

    const before = rawFile();
    for (const mode of [0o750, 0o701]) {
      chmodSync(memoryDir(), mode);
      seam.chmodCalls = [];
      expect(adapter().load()).toEqual({ ok: false });
      expect(adapter().save(emptyRunnerMemory())).toBe(false);
      expect(seam.chmodCalls.filter((call) => call.path === memoryDir())).toEqual([]);
      expect(lstatSync(memoryDir()).mode & 0o777).toBe(mode);
      expect(rawFile()).toBe(before);
    }

    rmSync(memoryDir(), { recursive: true, force: true });
    const outside = join(dir, "outside");
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(join(outside, "keep"), "x", { mode: 0o600 });
    symlinkSync(outside, memoryDir());
    seam.chmodCalls = [];
    expect(adapter().load()).toEqual({ ok: false });
    expect(adapter().save(emptyRunnerMemory())).toBe(false);
    expect(seam.chmodCalls.filter((call) => call.path === memoryDir() || call.path === outside)).toEqual([]);
    expect(lstatSync(memoryDir()).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual(["keep"]);

    rmSync(memoryDir());
    mkdirSync(memoryDir(), { mode: 0o700 });
    chmodSync(memoryDir(), 0o700);
  });

  it("uses no directory that is a link or that others can enter", () => {
    const outside = join(dir, "outside");
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(join(outside, "memory.json"), "damaged", { mode: 0o600 });
    symlinkSync(outside, memoryDir());
    expect(adapter().load()).toEqual({ ok: false });
    expect(adapter().save(validFile())).toBe(false);
    expect(readdirSync(outside)).toEqual(["memory.json"]);
    expect(readFileSync(join(outside, "memory.json"), "utf8")).toBe("damaged");

    rmSync(memoryDir());
    put({ v: MEMORY_VERSION, ...validFile() });
    const before = rawFile();
    for (const mode of [0o750, 0o701]) {
      chmodSync(memoryDir(), mode);
      expect(adapter().load()).toEqual({ ok: false });
      expect(adapter().save(emptyRunnerMemory())).toBe(false);
      expect(rawFile()).toBe(before);
    }
    chmodSync(memoryDir(), 0o700);
    expect(adapter().load()).toEqual({ ok: true, memory: validFile(), recovered: false });
  });

  it("does not read through a link or a file others can read", () => {
    const file = adapter();
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify({ v: MEMORY_VERSION, ...validFile() }), { mode: 0o600 });
    expect(file.save(validFile())).toBe(true);

    // A symlink at the memory path is moved aside, never followed.
    rmSync(memoryPath());
    symlinkSync(outside, memoryPath());
    expect(file.load()).toEqual(recoveredEmpty);
    expect(lstatSync(outside).isFile()).toBe(true);
    expect(asides().length).toBe(1);
    expect(lstatSync(join(memoryDir(), asides()[0]!)).isSymbolicLink()).toBe(true);

    // A group- or other-readable file is refused and moved aside.
    for (const mode of [0o644, 0o640, 0o604, 0o700]) {
      writeFileSync(memoryPath(), JSON.stringify({ v: MEMORY_VERSION, ...validFile() }), { mode });
      chmodSync(memoryPath(), mode);
      expect(file.load()).toEqual(recoveredEmpty);
    }

    // A directory at the memory path is not a regular file.
    mkdirSync(memoryPath(), { mode: 0o700 });
    expect(file.load()).toEqual(recoveredEmpty);

    // The adapter still works once a valid file is written again.
    expect(file.save(validFile())).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("moves a damaged file aside and starts empty", () => {
    const file = adapter();
    put("{not json");
    expect(file.load()).toEqual(recoveredEmpty);
    expect(asides().length).toBe(1);
    expect(readFileSync(join(memoryDir(), asides()[0]!), "utf8")).toBe("{not json");
    expect(() => lstatSync(memoryPath())).toThrow();
    // Not a constant empty store: a subsequent save is readable.
    expect(file.save(validFile())).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("answers not ok and leaves the damaged file when it cannot be moved aside", () => {
    put("damaged");
    // Two handles are closed first, the directory and the file; the rename is the third step.
    expect(failing(3, () => adapter().load())).toEqual({ ok: false });
    expect(seam.steps).toEqual(["close", "close", "rename"]);
    expect(rawFile()).toBe("damaged");
    expect(asides()).toEqual([]);
  });

  it("drops entries past the memory time and clamps a time in the future", () => {
    const now = CLOCK;
    const old = now - JOB_MEMORY_MS;
    const fresh = old + 1;
    put({
      v: MEMORY_VERSION,
      grants: [grant("expired", old), grant("fresh", fresh, 5), grant("keep", now - 2, 2), grant("future", now + 5_000, 3), grant("keep", now - 1, 4)],
      cancels: [cancel("expired-c", old), cancel("future-c", now + 9_000)],
      outcomes: [outcomeTooLarge("expired-o", old), outcomeBody("future-o", now + 7_000, '{"z":1}')],
      lateResults: [lateResult("expired-l", old), lateResult("future-l", now + 6_000, '{"z":2}')],
    });
    expect(adapter().load()).toEqual({
      ok: true,
      recovered: false,
      memory: {
        grants: [grant("fresh", fresh, 5), grant("future", now, 3), grant("keep", now - 1, 4)],
        cancels: [cancel("future-c", now)],
        outcomes: [outcomeBody("future-o", now, '{"z":1}')],
        lateResults: [lateResult("future-l", now, '{"z":2}')],
      },
    });
  });

  it("refuses a memory over its limits", () => {
    const file = adapter();
    const over: Array<RunnerMemory> = [
      { ...emptyRunnerMemory(), grants: Array.from({ length: MAX_EPOCH_MARKS + 1 }, (_, i) => grant(`g-${i}`, CLOCK)) },
      { ...emptyRunnerMemory(), cancels: Array.from({ length: MAX_CANCELLED_JOBS + 1 }, (_, i) => cancel(`c-${i}`, CLOCK)) },
      { ...emptyRunnerMemory(), outcomes: Array.from({ length: MAX_COMPLETED_OUTCOMES + 1 }, (_, i) => outcomeTooLarge(`o-${i}`, CLOCK)) },
      { ...emptyRunnerMemory(), outcomes: [outcomeBody("o1", CLOCK, "x".repeat(MAX_OUTCOME_BYTES + 1))] },
      { ...emptyRunnerMemory(), lateResults: Array.from({ length: MAX_LATE_RESULTS + 1 }, (_, i) => lateResult(`l-${i}`, CLOCK)) },
      { ...emptyRunnerMemory(), lateResults: [lateResult("l1", CLOCK, "x".repeat(MAX_LATE_RESULT_BYTES + 1))] },
      { ...emptyRunnerMemory(), grants: [{ ...grant("j1", CLOCK), jobId: "constructor" }] },
      { ...emptyRunnerMemory(), grants: [{ ...grant("j1", CLOCK), at: -1 }] },
      { ...emptyRunnerMemory(), outcomes: [{ jobId: "o1", at: CLOCK, body: "{}", tooLarge: true } as unknown as RunnerMemoryOutcome] },
    ];
    for (const memory of over) {
      expect(file.save(memory)).toBe(false);
    }
    expect(file.save(validFile())).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
  });

  it("saves and loads a memory that is at every limit, with bodies of quotes that take twice their size in the file", () => {
    const file = adapter();
    // Ids of the full length, and bodies of quotes: each is written as two bytes, the most JSON text needs.
    const id = (prefix: string, index: number): string => `${prefix}-${index}-`.padEnd(128, "x");
    const memory: RunnerMemory = {
      grants: Array.from({ length: MAX_EPOCH_MARKS }, (_, i) => ({
        jobId: id("g", i),
        leaseId: id("lease", i),
        epoch: Number.MAX_SAFE_INTEGER,
        runnerId: id("runner", i),
        hostScope: id("host", i),
        at: CLOCK - MAX_EPOCH_MARKS + i,
      })),
      cancels: Array.from({ length: MAX_CANCELLED_JOBS }, (_, i) => cancel(id("c", i), CLOCK - MAX_CANCELLED_JOBS + i)),
      outcomes: Array.from({ length: MAX_COMPLETED_OUTCOMES }, (_, i) =>
        outcomeBody(id("o", i), CLOCK - MAX_COMPLETED_OUTCOMES + i, '"'.repeat(MAX_OUTCOME_BYTES))),
      lateResults: Array.from({ length: MAX_LATE_RESULTS }, (_, i) =>
        lateResult(id("l", i), CLOCK - MAX_LATE_RESULTS + i, '"'.repeat(MAX_LATE_RESULT_BYTES))),
    };
    expect(file.save(memory)).toBe(true);
    expect(Buffer.byteLength(rawFile(), "utf8")).toBeLessThanOrEqual(MAX_MEMORY_FILE_BYTES);
    expect(file.load()).toEqual({ ok: true, memory, recovered: false });
  });

  it("recovers a file over the byte ceiling and keeps its contents aside", () => {
    const file = adapter();
    const big = `"${"x".repeat(MAX_MEMORY_FILE_BYTES)}"`;
    put(big);
    expect(file.load()).toEqual(recoveredEmpty);
    expect(asides().length).toBe(1);
    expect(readFileSync(join(memoryDir(), asides()[0]!), "utf8").length).toBe(big.length);
    expect(file.save(validFile())).toBe(true);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("recovers the whole file when text does not parse, a field is missing or a value has a wrong type", () => {
    const file = adapter();
    const valid = { v: MEMORY_VERSION, ...validFile() };
    const missingField = { ...valid };
    delete (missingField as Record<string, unknown>).cancels;
    const cases: unknown[] = [
      "{not json",
      "",
      Buffer.from([0xff, 0xfe]),
      null,
      [],
      missingField,
      { ...valid, grants: null },
      { ...valid, grants: [grant("good", CLOCK), { jobId: 42, at: CLOCK }] },
      { ...valid, cancels: [{ jobId: "c1", at: "1" }] },
      { ...valid, outcomes: [outcomeTooLarge("o1", -1)] },
      { ...valid, lateResults: [{ jobId: "l1", at: 1.5, body: "{}" }] },
      { ...valid, outcomes: [{ jobId: "o1", at: CLOCK, tooLarge: 1 }] },
    ];
    for (const bad of cases) {
      put(bad);
      expect(file.load()).toEqual(recoveredEmpty);
      expect(asides().length).toBeGreaterThan(0);
    }
    put(valid);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("recovers a file with an unknown key at any level", () => {
    const file = adapter();
    const valid = { v: MEMORY_VERSION, ...validFile() };
    const cases: unknown[] = [
      { ...valid, extra: 1 },
      { ...valid, grants: [{ ...grant("g1", CLOCK), extra: 1 }] },
      { ...valid, cancels: [{ ...cancel("c1", CLOCK), extra: 1 }] },
      { ...valid, outcomes: [{ ...outcomeBody("o1", CLOCK), extra: 1 }] },
      { ...valid, outcomes: [{ ...outcomeTooLarge("o2", CLOCK), extra: 1 }] },
      { ...valid, lateResults: [{ ...lateResult("l1", CLOCK), extra: 1 }] },
    ];
    for (const bad of cases) {
      put(bad);
      expect(file.load()).toEqual(recoveredEmpty);
    }
    put(valid);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("recovers reserved keys as keys and as job ids", () => {
    const file = adapter();
    const valid = { v: MEMORY_VERSION, ...validFile() };
    const reserved = ["__proto__", "constructor", "prototype"];
    const cases: unknown[] = [];
    for (const key of reserved) {
      cases.push(JSON.parse(`{"v":1,"grants":[],"cancels":[],"outcomes":[],"lateResults":[],"${key}":1}`));
      cases.push(JSON.parse(`{"v":1,"grants":[{"jobId":"j1","leaseId":"l1","epoch":1,"runnerId":"r1","hostScope":"h1","at":1,"${key}":1}],"cancels":[],"outcomes":[],"lateResults":[]}`));
      cases.push({ ...valid, grants: [{ ...grant("g1", CLOCK), jobId: key }] });
      cases.push({ ...valid, cancels: [{ ...cancel("c1", CLOCK), jobId: key }] });
      cases.push({ ...valid, outcomes: [{ ...outcomeTooLarge("o1", CLOCK), jobId: key }] });
      cases.push({ ...valid, lateResults: [{ ...lateResult("l1", CLOCK), jobId: key }] });
    }
    for (const bad of cases) {
      put(bad);
      expect(file.load()).toEqual(recoveredEmpty);
    }
    put(valid);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("recovers an array-like object where a list belongs", () => {
    const file = adapter();
    const valid = { v: MEMORY_VERSION, ...validFile() };
    const cases: unknown[] = [];
    for (const list of ["grants", "cancels", "outcomes", "lateResults"] as const) {
      cases.push({ ...valid, [list]: { length: 0 } });
      cases.push({ ...valid, [list]: { 0: validFile()[list][0], length: 1 } });
    }
    for (const bad of cases) {
      put(bad);
      expect(file.load()).toEqual(recoveredEmpty);
    }
    put(valid);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("recovers a file whose version is not known", () => {
    const file = adapter();
    const valid = { v: MEMORY_VERSION, ...validFile() };
    for (const bad of [{ ...valid, v: MEMORY_VERSION + 1 }, { ...valid, v: "1" }, { ...valid, v: undefined }]) {
      put(bad);
      expect(file.load()).toEqual(recoveredEmpty);
    }
    put(valid);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("recovers a file with an entry past the entry limits", () => {
    const file = adapter();
    const cases: unknown[] = [
      { v: MEMORY_VERSION, ...emptyRunnerMemory(), grants: Array.from({ length: MAX_EPOCH_MARKS + 1 }, (_, i) => grant(`g-${i}`, CLOCK)) },
      { v: MEMORY_VERSION, ...emptyRunnerMemory(), cancels: Array.from({ length: MAX_CANCELLED_JOBS + 1 }, (_, i) => cancel(`c-${i}`, CLOCK)) },
      { v: MEMORY_VERSION, ...emptyRunnerMemory(), outcomes: Array.from({ length: MAX_COMPLETED_OUTCOMES + 1 }, (_, i) => outcomeTooLarge(`o-${i}`, CLOCK)) },
      { v: MEMORY_VERSION, ...emptyRunnerMemory(), outcomes: [outcomeBody("o1", CLOCK, "x".repeat(MAX_OUTCOME_BYTES + 1))] },
      { v: MEMORY_VERSION, ...emptyRunnerMemory(), lateResults: Array.from({ length: MAX_LATE_RESULTS + 1 }, (_, i) => lateResult(`l-${i}`, CLOCK)) },
      { v: MEMORY_VERSION, ...emptyRunnerMemory(), lateResults: [lateResult("l1", CLOCK, "y".repeat(MAX_LATE_RESULT_BYTES + 1))] },
    ];
    for (const bad of cases) {
      put(bad);
      expect(file.load()).toEqual(recoveredEmpty);
    }
    put({ v: MEMORY_VERSION, ...validFile() });
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
  });

  it("answers recovered while a file set aside is recent, with or without a new file", () => {
    put("damaged");
    expect(adapter().load()).toEqual(recoveredEmpty);
    const [aside] = asides();
    const later = (ms: number) => adapter(() => CLOCK + ms);
    // The process ended before it saved anything: the file set aside is all there is.
    expect(existsSync(memoryPath())).toBe(false);
    expect(later(JOB_MEMORY_MS - 1).load()).toEqual(recoveredEmpty);
    expect(later(JOB_MEMORY_MS).load()).toEqual(emptyLoad);
    expect(later(1).save(validFile())).toBe(true);
    expect(later(1).load()).toEqual({ ok: true, memory: validFile(), recovered: true, recoveredUntil: CLOCK + JOB_MEMORY_MS });
    expect(later(JOB_MEMORY_MS).load()).toMatchObject({ ok: true, recovered: false });
    expect(asides()).toEqual([aside]);
  });

  it("takes the time from the name of a file set aside, else its change time, and a future time as a loss", () => {
    const load = (name: string, now: number): boolean => {
      rmSync(memoryDir(), { recursive: true, force: true });
      mkdirSync(memoryDir(), { mode: 0o700 });
      writeFileSync(join(memoryDir(), name), "x", { mode: 0o600 });
      const loaded = adapter(() => now).load();
      return loaded.ok && loaded.recovered;
    };
    expect(load(`memory.json.unreadable-${CLOCK - JOB_MEMORY_MS}-ab`, CLOCK)).toBe(false);
    expect(load(`memory.json.unreadable-${CLOCK - JOB_MEMORY_MS + 1}`, CLOCK)).toBe(true);
    expect(load(`memory.json.unreadable-${CLOCK + 10 * JOB_MEMORY_MS}-ab`, CLOCK)).toBe(true);
    expect(load(`memory.json.unreadable-${"9".repeat(200)}-ab`, CLOCK)).toBe(true);
    expect(load("memory.json.unreadable-by-hand", Date.now())).toBe(true);
    expect(load("memory.json.unreadable-by-hand", Date.now() + 2 * JOB_MEMORY_MS)).toBe(false);
    expect(load("memory.json.other", Date.now())).toBe(false);
  });

  it("counts the memory time from the youngest file set aside", () => {
    mkdirSync(memoryDir(), { mode: 0o700 });
    for (const age of [23, 5, 30]) {
      writeFileSync(join(memoryDir(), `memory.json.unreadable-${CLOCK - age * HOUR}-ab`), "x", { mode: 0o600 });
    }
    expect(adapter().load()).toEqual({ ...recoveredEmpty, recoveredUntil: CLOCK - 5 * HOUR + JOB_MEMORY_MS });
    // A time in the future is kept, but no more than the memory time ahead of the clock.
    writeFileSync(join(memoryDir(), `memory.json.unreadable-${CLOCK + HOUR}-ab`), "x", { mode: 0o600 });
    expect(adapter().load()).toEqual({ ...recoveredEmpty, recoveredUntil: CLOCK + HOUR + JOB_MEMORY_MS });
    writeFileSync(join(memoryDir(), `memory.json.unreadable-${CLOCK + 9 * JOB_MEMORY_MS}-ab`), "x", { mode: 0o600 });
    expect(adapter().load()).toEqual({ ...recoveredEmpty, recoveredUntil: CLOCK + 2 * JOB_MEMORY_MS });
  });

  it.each(["damaged", "gone"])("dates the loss of a %s file by the newest file time when the clock was set back", (kind) => {
    expect(adapter().save(emptyRunnerMemory())).toBe(true);
    const saved = CLOCK + HOUR;
    if (kind === "damaged") {
      writeFileSync(memoryPath(), "{", { mode: 0o600 });
      utimesSync(memoryPath(), saved / 1000, saved / 1000);
    } else {
      rmSync(memoryPath());
      writeFileSync(join(memoryDir(), "owner.db"), "x", { mode: 0o600 });
      utimesSync(join(memoryDir(), "owner.db"), saved / 1000, saved / 1000);
    }
    const lost = { ...recoveredEmpty, recoveredUntil: saved + JOB_MEMORY_MS };
    expect(createRunnerMemoryFile({ stateDir: dir, now: clock, usedBefore: true }).load()).toEqual(lost);
    // The corrected clock reads the same loss from the sign that was left.
    const later = createRunnerMemoryFile({ stateDir: dir, now: () => saved + HOUR });
    expect(later.save(emptyRunnerMemory())).toBe(true);
    expect(later.load()).toEqual(lost);
  });

  it("answers recovered when the file of a directory used before is gone, and not in a new one", () => {
    const stateDir = dir;
    const at = CLOCK;
    expect(createRunnerMemoryFile({ stateDir, now: () => at }).save(emptyRunnerMemory())).toBe(true);
    rmSync(memoryPath());
    expect(createRunnerMemoryFile({ stateDir, now: () => at }).load()).toEqual({ ok: true, memory: emptyRunnerMemory(), recovered: false });
    const until = at + JOB_MEMORY_MS;
    const lost = { ok: true, memory: emptyRunnerMemory(), recovered: true, recoveredUntil: until };
    expect(createRunnerMemoryFile({ stateDir, now: () => at, usedBefore: true }).load()).toEqual(lost);
    // The loss stays known without the hint and with a new file, and that new file does not extend it.
    const later = createRunnerMemoryFile({ stateDir, now: () => at + 60_000 });
    expect(later.save(emptyRunnerMemory())).toBe(true);
    expect(later.load()).toEqual(lost);
    expect(createRunnerMemoryFile({ stateDir, now: () => at + 60_000, usedBefore: true }).load()).toEqual(lost);
  });

  it("answers not ok and leaves the file when an error tells nothing about its content", () => {
    expect(adapter().save(validFile())).toBe(true);
    for (const at of ["openError", "readError"] as const) {
      for (const code of ["EMFILE", "ENFILE", "EIO", "EACCES", "EAGAIN", "EPERM"]) {
        seam[at] = code;
        expect(adapter().load(), `${at} ${code}`).toEqual({ ok: false });
        seam[at] = null;
        expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
        expect(adapter().load()).toEqual({ ok: true, memory: validFile(), recovered: false });
      }
    }
  });

  it("answers not ok when the move aside is not flushed, and recovered at the next load", () => {
    put("damaged");
    expect(failing(4, () => adapter().load())).toEqual({ ok: false });
    expect(seam.steps).toEqual(["close", "close", "rename", "flush", "close"]);
    expect(asides().length).toBe(1);
    expect(adapter().load()).toEqual(recoveredEmpty);
  });

  it("keeps an accepted epoch apart from a grant and refuses a mix of both", () => {
    const pending = { jobId: "job-1", epoch: 2, at: CLOCK, pending: true } as const;
    const memory: RunnerMemory = { ...emptyRunnerMemory(), grants: [pending, grant("job-2", CLOCK)] };
    expect(adapter().save(memory)).toBe(true);
    expect(adapter().load()).toEqual({ ok: true, memory, recovered: false });
    for (const bad of [{ ...pending, leaseId: "l1" }, { ...pending, pending: false }, { ...grant("job-1", CLOCK), pending: true }]) {
      expect(adapter().save({ ...memory, grants: [bad as unknown as RunnerMemoryGrant] })).toBe(false);
      put({ v: MEMORY_VERSION, ...emptyRunnerMemory(), grants: [bad] });
      expect(adapter().load()).toEqual(recoveredEmpty);
    }
  });
});
