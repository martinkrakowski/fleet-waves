import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
  RETAINED_BACKUP_FILE_NAME,
  type RunnerMemory,
  type RunnerMemoryCancel,
  type RunnerMemoryGrant,
  type RunnerMemoryLateResult,
  type RunnerMemoryOutcome,
  type RunnerMemoryOutcomeBody,
  type RunnerMemoryOutcomeTooLarge,
} from "./runner-memory-file.js";

// Seams for simulated interruptions: a failing flush during save, a failing rename and a failing
// link, each of them the next call or the call at a counted position.
const seam = vi.hoisted(() => ({
  failNextFsync: false,
  failFsyncAt: 0,
  fsyncCalls: 0,
  failNextRename: false,
  failRenameAt: 0,
  renameCalls: 0,
  failLinkAt: 0,
  linkCalls: 0,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fsyncSync = ((fd: Parameters<typeof actual.fsyncSync>[0]) => {
    seam.fsyncCalls += 1;
    if (seam.failNextFsync || seam.fsyncCalls === seam.failFsyncAt) {
      seam.failNextFsync = false;
      seam.failFsyncAt = 0;
      throw new Error("simulated flush interruption");
    }
    return actual.fsyncSync(fd);
  }) as typeof actual.fsyncSync;
  const renameSync = ((
    from: Parameters<typeof actual.renameSync>[0],
    to: Parameters<typeof actual.renameSync>[1],
  ) => {
    seam.renameCalls += 1;
    if (seam.failNextRename || seam.renameCalls === seam.failRenameAt) {
      seam.failNextRename = false;
      seam.failRenameAt = 0;
      throw new Error("simulated rename interruption");
    }
    return actual.renameSync(from, to);
  }) as typeof actual.renameSync;
  const linkSync = ((
    target: Parameters<typeof actual.linkSync>[0],
    path: Parameters<typeof actual.linkSync>[1],
  ) => {
    seam.linkCalls += 1;
    if (seam.linkCalls === seam.failLinkAt) {
      seam.failLinkAt = 0;
      throw new Error("simulated link interruption");
    }
    return actual.linkSync(target, path);
  }) as typeof actual.linkSync;
  return { ...actual, fsyncSync, renameSync, linkSync };
});

const CLOCK = 1_700_000_000_000;
const clock = (): number => CLOCK;

let dir: string;
const memoryDir = (): string => join(dir, "runner-state");
const memoryPath = (): string => join(memoryDir(), "memory.json");
const adapter = (now: () => number = clock) => createRunnerMemoryFile({ stateDir: dir, now });
const recoveredEmpty = { ok: true, memory: emptyRunnerMemory(), recovered: true } as const;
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-memory-"));
  seam.failNextFsync = false;
  seam.failFsyncAt = 0;
  seam.failNextRename = false;
  seam.failRenameAt = 0;
  seam.failLinkAt = 0;
  seam.fsyncCalls = 0;
  seam.renameCalls = 0;
  seam.linkCalls = 0;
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

  it("keeps the old file when a save fails", () => {
    const file = adapter();
    const initial = validFile();
    expect(file.save(initial)).toBe(true);
    const before = rawFile();

    // Over the limits: refused before any write.
    expect(file.save({ ...initial, grants: Array.from({ length: MAX_EPOCH_MARKS + 1 }, (_, i) => grant(`g-${i}`, CLOCK)) })).toBe(false);
    expect(rawFile()).toBe(before);

    // A failed rename leaves no temporary file and does not touch the old file.
    seam.failNextRename = true;
    expect(file.save({ ...emptyRunnerMemory(), cancels: [cancel("other", CLOCK)] })).toBe(false);
    expect(rawFile()).toBe(before);
    expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
    expect(file.load()).toEqual({ ok: true, memory: initial, recovered: false });
  });

  it("keeps the old file when a write is interrupted", () => {
    const file = adapter();
    const initial = validFile();
    expect(file.save(initial)).toBe(true);
    const before = rawFile();

    seam.failNextFsync = true;
    expect(file.save({ ...emptyRunnerMemory(), outcomes: [outcomeTooLarge("new-job", CLOCK)] })).toBe(false);
    expect(seam.fsyncCalls).toBeGreaterThan(0);
    expect(rawFile()).toBe(before);
    expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
    expect(file.load()).toEqual({ ok: true, memory: initial, recovered: false });
  });

  it("keeps the old file when the directory flush fails after the rename", () => {
    const file = adapter();
    const initial = validFile();
    expect(file.save(initial)).toBe(true);
    const before = rawFile();

    // The temporary file flush is the next call; the directory flush after the rename is the one after it.
    seam.failFsyncAt = seam.fsyncCalls + 2;
    expect(file.save({ ...emptyRunnerMemory(), outcomes: [outcomeTooLarge("new-job", CLOCK)] })).toBe(false);
    expect(rawFile()).toBe(before);
    expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
    expect(file.load()).toEqual({ ok: true, memory: initial, recovered: false });
  });

  it("keeps the old file when the backup cannot be renamed back", () => {
    const file = adapter();
    const initial = validFile();
    expect(file.save(initial)).toBe(true);
    const before = rawFile();

    // The directory flush after the rename fails, and so does the rename that puts the old file back.
    seam.failFsyncAt = seam.fsyncCalls + 2;
    seam.failRenameAt = seam.renameCalls + 2;
    expect(file.save({ ...emptyRunnerMemory(), outcomes: [outcomeTooLarge("new-job", CLOCK)] })).toBe(false);

    // The old file is whole at the canonical path, and the new one is not left there.
    expect(rawFile()).toBe(before);
    expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
    expect(file.load()).toEqual({ ok: true, memory: initial, recovered: false });
  });

  it("reads the old state from the retained backup when the old file cannot be put back", () => {
    const file = adapter();
    const initial = validFile();
    expect(file.save(initial)).toBe(true);
    const before = rawFile();

    // The directory flush after the rename fails, the rename that puts the old file back fails, and
    // so does the link that would put it back under the canonical name.
    seam.failFsyncAt = seam.fsyncCalls + 2;
    seam.failRenameAt = seam.renameCalls + 2;
    seam.failLinkAt = seam.linkCalls + 2;
    expect(file.save({ ...emptyRunnerMemory(), outcomes: [outcomeTooLarge("new-job", CLOCK)] })).toBe(false);

    // The canonical path holds no state the caller was told was not saved; the old state waits
    // under the retained backup name.
    expect(() => lstatSync(memoryPath())).toThrow();
    expect(readdirSync(memoryDir())).toEqual([RETAINED_BACKUP_FILE_NAME]);

    // The old state is what the caller gets, and it goes back to the canonical path.
    expect(file.load()).toEqual({ ok: true, memory: initial, recovered: true });
    expect(rawFile()).toBe(before);
    expect(readdirSync(memoryDir())).toEqual(["memory.json"]);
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
  });

  it("starts empty when the recovery rename fails", () => {
    put("damaged");
    seam.failNextRename = true;
    expect(adapter().load()).toEqual({ ok: false });
    expect(rawFile()).toBe("damaged");
    expect(asides()).toEqual([]);
  });

  it("drops entries past the memory time and clamps a time in the future", () => {
    const now = CLOCK;
    const old = now - JOB_MEMORY_MS;
    const fresh = old + 1;
    put({
      v: MEMORY_VERSION,
      grants: [grant("expired", old), grant("keep", fresh, 2), grant("future", now + 5_000, 3), grant("keep", now - 1, 4)],
      cancels: [cancel("expired-c", old), cancel("future-c", now + 9_000)],
      outcomes: [outcomeTooLarge("expired-o", old), outcomeBody("future-o", now + 7_000, '{"z":1}')],
      lateResults: [lateResult("expired-l", old), lateResult("future-l", now + 6_000, '{"z":2}')],
    });
    expect(adapter().load()).toEqual({
      ok: true,
      recovered: false,
      memory: {
        grants: [grant("future", now, 3), grant("keep", now - 1, 4)],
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

  it("saves and loads a memory that is at every limit", () => {
    const file = adapter();
    const memory: RunnerMemory = {
      grants: Array.from({ length: MAX_EPOCH_MARKS }, (_, i) => grant(`g-${i}`, CLOCK - MAX_EPOCH_MARKS + i, i)),
      cancels: Array.from({ length: MAX_CANCELLED_JOBS }, (_, i) => cancel(`c-${i}`, CLOCK - MAX_CANCELLED_JOBS + i)),
      outcomes: Array.from({ length: MAX_COMPLETED_OUTCOMES }, (_, i) =>
        i % 2 === 0
          ? outcomeBody(`o-${i}`, CLOCK - MAX_COMPLETED_OUTCOMES + i, "x".repeat(MAX_OUTCOME_BYTES))
          : outcomeTooLarge(`o-${i}`, CLOCK - MAX_COMPLETED_OUTCOMES + i)),
      lateResults: Array.from({ length: MAX_LATE_RESULTS }, (_, i) =>
        lateResult(`l-${i}`, CLOCK - MAX_LATE_RESULTS + i, "y".repeat(MAX_LATE_RESULT_BYTES))),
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
  });

  it("recovers a file whose version is not known", () => {
    const file = adapter();
    const valid = { v: MEMORY_VERSION, ...validFile() };
    for (const bad of [{ ...valid, v: MEMORY_VERSION + 1 }, { ...valid, v: "1" }, { ...valid, v: undefined }]) {
      put(bad);
      expect(file.load()).toEqual(recoveredEmpty);
    }
    put(valid);
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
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
    expect(file.load()).toEqual({ ok: true, memory: validFile(), recovered: false });
  });
});
