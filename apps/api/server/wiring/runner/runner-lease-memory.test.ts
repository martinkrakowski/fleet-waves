// The lease store with a memory in a real directory. A second store on the same directory stands for
// the process after a restart; `flaky` makes a save fail before or after it reached the disk.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  JOB_MEMORY_MS,
  LeaseStore,
  MAX_LATE_RESULTS_PER_RUNNER,
  OUTCOME_ARTIFACT_NAME,
  type LateResultClaim,
  type LeaseMemory,
  type LeaseSpec,
  type RunnerTarget,
} from "./runner-leases.js";
import { createRunnerMemoryFile, type RunnerMemory } from "./runner-memory-file.js";

const A: RunnerTarget = { runnerId: "runner-a", hostScope: "host-1" };
const JOB = "attempt-1.p1";
const START = { outcome: "started", sessionId: "session-1", reason: null };
const RESERVED = ["__proto__", "constructor", "prototype"];

let clock = 0;
let counter = 0;
let dir: string;

const spec = (over: Partial<LeaseSpec> = {}): LeaseSpec => ({ jobId: JOB, leaseId: "lease-1", epoch: 1, ttlMs: 60_000, trailing: [], ...over });
const RETRY = spec({ epoch: 2, leaseId: "lease-2" });
const claim = (over: Partial<LateResultClaim> = {}): LateResultClaim => ({ jobId: JOB, leaseId: "lease-1", epoch: 1, result: START, ...over });
const RETRY_CLAIM = claim({ epoch: 2, leaseId: "lease-2" });
const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const STARTED = { state: "complete", bytes: bytesOf({ ok: true, result: START }) };

const make = (memory?: LeaseMemory): LeaseStore =>
  new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}`, ...(memory === undefined ? {} : { memory }) });
const fileMemory = (): LeaseMemory => createRunnerMemoryFile({ stateDir: dir, now: () => clock });
/** The store of the process that starts on the directory as it is now. */
const restart = (): LeaseStore => make(fileMemory());

/** `lost`: the save fails and the old file stays. `unconfirmed`: the new file is in place, but the save answers false. */
type Fault = "none" | "lost" | "unconfirmed";
function flaky(): LeaseMemory & { fault: Fault; saves: number } {
  const file = fileMemory();
  const memory = {
    fault: "none" as Fault,
    saves: 0,
    load: () => file.load(),
    save: (value: RunnerMemory): boolean => {
      memory.saves += 1;
      return memory.fault === "lost" ? false : file.save(value) && memory.fault === "none";
    },
  };
  return memory;
}

const grantOf = (frames: ReturnType<LeaseStore["take"]>) => {
  const grant = frames?.find((frame) => frame.type === "lease.grant");
  if (grant?.type !== "lease.grant") throw new Error("no grant");
  return grant;
};
/** Queue the job's first epoch and take it. */
const granted = (store: LeaseStore) => {
  expect(store.enqueue(A, spec())).toEqual({ ok: true });
  return grantOf(store.take(A));
};
const post = (store: LeaseStore, jobToken: string, data: Uint8Array): void => {
  const chunk = { type: "artifact", name: OUTCOME_ARTIFACT_NAME, offset: 0, final: true, data } as const;
  expect(store.applyBatch(JOB, jobToken, [{ kind: "chunk", frame: { jobId: JOB, leaseId: "lease-1", epoch: 1 }, chunk }])).toBe("ok");
};

const memoryDir = (): string => join(dir, "runner-state");
const memoryPath = (): string => join(memoryDir(), "memory.json");
const saved = (): RunnerMemory => JSON.parse(readFileSync(memoryPath(), "utf8")) as RunnerMemory;
const damage = (): void => {
  mkdirSync(memoryDir(), { recursive: true, mode: 0o700 });
  writeFileSync(memoryPath(), "{not json", { mode: 0o600 });
};

beforeEach(() => {
  // Later than every real file time: those date a loss too.
  clock = 4_000_000_000_000;
  counter = 0;
  dir = mkdtempSync(join(tmpdir(), "lease-memory-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("LeaseStore grants with a memory", () => {
  it("gives no grant when the memory cannot be saved and keeps the job queued", () => {
    for (const fault of ["lost", "unconfirmed"] as const) {
      const memory = flaky();
      const store = make(memory);
      const jobId = `attempt-${fault}.p1`;
      expect(store.enqueue(A, spec({ jobId }))).toEqual({ ok: true });
      memory.fault = fault;
      expect(store.take(A)).toBeNull();
      expect(store.isLive(jobId, "lease-1", 1)).toBe(false);
      expect(store.enqueue(A, spec({ jobId }))).toEqual({ ok: false, reason: "duplicate" });
      memory.fault = "none";
      expect(grantOf(store.take(A)).jobId).toBe(jobId);
      expect(restart().enqueue(A, spec({ jobId }))).toEqual({ ok: false, reason: "stale-epoch" });
    }
  });

  it("refuses an epoch that was granted before the restart", () => {
    granted(restart());
    const second = restart();
    expect(second.durable).toBe(true);
    expect(second.recovered).toBe(false);
    expect(second.enqueue(A, spec())).toEqual({ ok: false, reason: "stale-epoch" });
    expect(second.take(A)).toBeNull();
    // Only the used epoch is refused: the next one is granted.
    expect(second.enqueue(A, RETRY)).toEqual({ ok: true });
    expect(grantOf(second.take(A)).epoch).toBe(2);
    expect(restart().acceptLateResult(A, claim())).toBe("stale");
  });

  it("refuses an epoch whose grant reached the disk although the process ended before it was given", () => {
    const memory = flaky();
    const store = make(memory);
    expect(store.enqueue(A, spec())).toEqual({ ok: true });
    memory.fault = "unconfirmed";
    expect(store.take(A)).toBeNull();
    expect(restart().enqueue(A, spec())).toEqual({ ok: false, reason: "stale-epoch" });
  });

  it("keeps no lease over a restart, renewed or not", () => {
    const store = restart();
    const { jobToken } = granted(store);
    const renewal = { v: 1, type: "lease.renew", jobId: JOB, leaseId: "lease-1", epoch: 1, jobToken, requestedTtlMs: 60_000 } as const;
    expect(store.renew(renewal)).toBe("ok");
    const second = restart();
    expect(second.renew(renewal)).toBe("unknown");
    expect(second.verifyToken(jobToken, JOB)).toBe(false);
    expect(second.take(A)).toBeNull();
  });

  it("stores no token and no digest of a token", () => {
    const { jobToken } = granted(restart());
    const digest = createHash("sha256").update(jobToken, "utf8").digest();
    const text = readFileSync(memoryPath(), "utf8");
    expect(text).toContain(JOB);
    for (const secret of [jobToken, digest.toString("hex"), digest.toString("base64"), digest.toString("base64url")]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("LeaseStore retries with a memory", () => {
  it("saves that an epoch is replaced before it accepts the newer one", () => {
    granted(restart());
    const first = restart();
    expect(first.acceptLateResult(A, claim())).toBe("ok");
    expect(first.enqueue(A, RETRY)).toEqual({ ok: true });
    // A later save for another job keeps that, and the process ends before the newer epoch is granted.
    expect(first.enqueue(A, spec({ jobId: "attempt-3.p1" }))).toEqual({ ok: true });
    expect(first.cancel("attempt-3.p1", "operator")).toBe(true);
    const second = restart();
    expect(second.outcomeOf(JOB)).toEqual({ state: "absent" });
    expect(second.acceptLateResult(A, claim())).toBe("unknown");
    expect(second.enqueue(A, spec())).toEqual({ ok: false, reason: "stale-epoch" });
    expect(second.enqueue(A, RETRY)).toEqual({ ok: false, reason: "stale-epoch" });
    // What was loaded is saved as it was: one more change and restart alter none of it.
    expect(second.enqueue(A, spec({ jobId: "attempt-2.p1" }))).toEqual({ ok: true });
    grantOf(second.take(A));
    expect(saved().grants.find((entry) => entry.jobId === JOB)).toEqual({ jobId: JOB, epoch: 2, at: clock, pending: true });
    expect(restart().acceptLateResult(A, claim())).toBe("unknown");
  });

  it("accepts no newer epoch that cannot be saved and changes nothing", () => {
    for (const fault of ["lost", "unconfirmed"] as const) {
      rmSync(memoryDir(), { recursive: true, force: true });
      const memory = flaky();
      const store = make(memory);
      granted(store);
      memory.fault = fault;
      expect(store.enqueue(A, RETRY)).toEqual({ ok: false, reason: "queue-full" });
      // The lease goes on and was told nothing; after it, its result still counts.
      expect(store.isLive(JOB, "lease-1", 1)).toBe(true);
      expect(store.take(A)).toBeNull();
      memory.fault = "none";
      expect(store.take(A)).toBeNull();
      // Whatever the refused save left on disk, the grant is what is saved now.
      expect(saved().grants).toMatchObject([{ jobId: JOB, leaseId: "lease-1", epoch: 1 }]);
      clock += 60_000;
      expect(store.acceptLateResult(A, claim())).toBe("ok");
      expect(restart().outcomeOf(JOB)).toEqual(STARTED);
      expect(store.enqueue(A, RETRY)).toEqual({ ok: true });
    }
  });

  it("refuses a result for an epoch that was accepted but never granted, whatever the claim says", () => {
    const first = restart();
    granted(first);
    expect(first.enqueue(A, RETRY)).toEqual({ ok: true });
    const second = restart();
    for (const leaseId of ["lease-2", "lease-1", "pending", "true", "null", "undefined"]) {
      expect(second.acceptLateResult(A, { ...RETRY_CLAIM, leaseId })).toBe("unknown");
    }
    expect(second.outcomeOf(JOB)).toEqual({ state: "absent" });
    // The same claim counts once the epoch was granted.
    expect(first.take(A)).toMatchObject([{ type: "cancel", reason: "superseded" }]);
    expect(grantOf(first.take(A)).epoch).toBe(2);
    expect(restart().acceptLateResult(A, RETRY_CLAIM)).toBe("ok");
  });

  it("drops the result of a job whose grant is forgotten before it accepts a new epoch", () => {
    const store = restart();
    const { jobToken } = granted(store);
    clock += 1_000;
    post(store, jobToken, bytesOf({ ok: true, result: START }));
    clock += JOB_MEMORY_MS - 1_000;
    expect(restart().outcomeOf(JOB)).toEqual(STARTED);
    expect(store.enqueue(A, RETRY)).toEqual({ ok: true });
    expect(restart().outcomeOf(JOB)).toEqual({ state: "absent" });
  });

  it("preserves cleared epochMarks.newer across store reload after live-lease cancel", () => {
    const first = restart();
    const grant = granted(first);
    expect(first.enqueue(A, RETRY)).toEqual({ ok: true });
    expect(first.cancel(JOB, "operator")).toBe(true);
    expect(first.isLive(JOB, "lease-1", 1)).toBe(true);
    clock = grant.expiresAt;
    expect(first.acceptLateResult(A, claim())).toBe("ok");
    expect(restart().outcomeOf(JOB)).toEqual(STARTED);

    first.clear();
    const second = restart();
    const live = granted(second);
    expect(second.enqueue(A, RETRY)).toEqual({ ok: true });
    expect(second.cancel(JOB, "operator")).toBe(true);
    clock = live.expiresAt;
    const reloaded = restart();
    expect(reloaded.enqueue(A, RETRY)).toEqual({ ok: false, reason: "cancelled" });
    expect(reloaded.acceptLateResult(A, claim())).toBe("ok");
    expect(reloaded.outcomeOf(JOB)).toEqual(STARTED);
    expect(saved().grants).toMatchObject([{ jobId: JOB, leaseId: "lease-1", epoch: 1 }]);
  });
});

describe("LeaseStore results and cancels with a memory", () => {
  it("answers unsaved for a late result that cannot be saved", () => {
    const memory = flaky();
    const store = make(memory);
    clock = granted(store).expiresAt;
    memory.fault = "lost";
    expect(store.acceptLateResult(A, claim())).toBe("unsaved");
    expect(store.outcomeOf(JOB)).toEqual(STARTED);
    expect(restart().outcomeOf(JOB)).toEqual({ state: "absent" });
  });

  it("answers unsaved again while the save still fails", () => {
    const memory = flaky();
    const store = make(memory);
    clock = granted(store).expiresAt;
    memory.fault = "lost";
    expect(store.acceptLateResult(A, claim())).toBe("unsaved");
    const { saves } = memory;
    expect(store.acceptLateResult(A, claim())).toBe("unsaved");
    expect(memory.saves).toBe(saves + 1);
  });

  it("answers ok to a repeated result once the save works again", () => {
    const memory = flaky();
    const store = make(memory);
    clock = granted(store).expiresAt;
    memory.fault = "lost";
    expect(store.acceptLateResult(A, claim())).toBe("unsaved");
    memory.fault = "none";
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(restart().outcomeOf(JOB)).toEqual(STARTED);
  });

  it("answers unsaved to a late result equal to a posted outcome that is not saved, and keeps no copy", () => {
    const memory = flaky();
    const store = make(memory);
    const { jobToken } = granted(store);
    memory.fault = "lost";
    post(store, jobToken, bytesOf({ ok: true, result: START }));
    expect(store.acceptLateResult(A, claim())).toBe("unsaved");
    memory.fault = "none";
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(saved().lateResults).toEqual([]);
    expect(restart().outcomeOf(JOB)).toEqual(STARTED);
  });

  it("accepts a late result for a grant made before the restart", () => {
    granted(restart());
    const second = restart();
    expect(second.acceptLateResult({ ...A, runnerId: "runner-b" }, claim())).toBe("unknown");
    expect(second.acceptLateResult(A, claim())).toBe("ok");
    const third = restart();
    expect(third.outcomeOf(JOB)).toEqual(STARTED);
    expect(third.acceptLateResult(A, claim())).toBe("ok");
    expect(third.acceptLateResult(A, claim({ result: { ...START, sessionId: "session-2" } }))).toBe("stale");
  });

  it("counts loaded late results against the room of their runner", () => {
    const store = restart();
    for (let i = 0; i <= MAX_LATE_RESULTS_PER_RUNNER; i += 1) {
      expect(store.enqueue(A, spec({ jobId: `attempt-${i}.p1` }))).toEqual({ ok: true });
      grantOf(store.take(A));
    }
    const second = restart();
    for (let i = 0; i < MAX_LATE_RESULTS_PER_RUNNER; i += 1) {
      expect(second.acceptLateResult(A, claim({ jobId: `attempt-${i}.p1` }))).toBe("ok");
    }
    expect(restart().acceptLateResult(A, claim({ jobId: `attempt-${MAX_LATE_RESULTS_PER_RUNNER}.p1` }))).toBe("full");
  });

  it("reports a result recorded before the restart", () => {
    const first = restart();
    post(first, granted(first).jobToken, bytesOf({ ok: true, result: START }));
    const second = restart();
    expect(second.outcomeOf(JOB)).toEqual(STARTED);
    // A start that is known stays known: another result for the same grant is refused.
    expect(second.acceptLateResult(A, claim({ result: { ...START, sessionId: "session-2" } }))).toBe("stale");
  });

  it("keeps an outcome that is not text until the restart, and saves everything else", () => {
    const store = restart();
    const binary = new Uint8Array([0xff, 0xfe, 0x00]);
    post(store, granted(store).jobToken, binary);
    expect(store.outcomeOf(JOB)).toEqual({ state: "complete", bytes: binary });
    expect(store.enqueue(A, spec({ jobId: "attempt-2.p1" }))).toEqual({ ok: true });
    grantOf(store.take(A));
    expect(saved().outcomes).toEqual([]);
    const second = restart();
    expect(second.recovered).toBe(false);
    expect(second.outcomeOf(JOB)).toEqual({ state: "absent" });
    for (const jobId of [JOB, "attempt-2.p1"]) {
      expect(second.enqueue(A, spec({ jobId }))).toEqual({ ok: false, reason: "stale-epoch" });
    }
  });

  it("refuses a job cancelled before the restart", () => {
    const first = restart();
    granted(first);
    expect(first.cancel(JOB, "operator")).toBe(true);
    const second = restart();
    expect(second.enqueue(A, RETRY)).toEqual({ ok: false, reason: "cancelled" });
    expect(second.take(A)).toBeNull();
  });

  it("saves an unsaved change again at the next pull", () => {
    const memory = flaky();
    const store = make(memory);
    granted(store);
    memory.fault = "lost";
    expect(store.cancel(JOB, "operator")).toBe(true);
    expect(saved().cancels).toEqual([]);
    memory.fault = "none";
    expect(store.take(A)?.map((frame) => frame.type)).toEqual(["cancel"]);
    expect(saved().cancels).toEqual([{ jobId: JOB, at: clock }]);
    const { saves } = memory;
    expect(store.take(A)).toBeNull();
    expect(memory.saves).toBe(saves);
  });

  it("forgets a job over a restart when its memory time has passed", () => {
    granted(restart());
    clock += JOB_MEMORY_MS - 1;
    expect(restart().enqueue(A, spec())).toEqual({ ok: false, reason: "stale-epoch" });
    clock += 1;
    expect(restart().enqueue(A, spec())).toEqual({ ok: true });
  });
});

describe("LeaseStore whose memory is missing or unreadable", () => {
  it("queues no job of unknown age after an unreadable memory, over every restart, until the memory time has passed", () => {
    granted(restart());
    damage();
    // No store saves anything here: the file set aside alone carries the knowledge.
    for (let i = 0; i < 3; i += 1) {
      const store = restart();
      expect(store.durable).toBe(true);
      expect(store.recovered).toBe(true);
      expect(store.enqueue(A, spec())).toEqual({ ok: false, reason: "recovering" });
      expect(store.enqueue(A, RETRY)).toEqual({ ok: false, reason: "recovering" });
      expect(store.take(A)).toBeNull();
      expect(store.outcomeOf(JOB)).toEqual({ state: "unknown" });
      expect(store.acceptLateResult(A, claim())).toBe("unknown");
      expect(existsSync(memoryPath())).toBe(false);
    }
    const store = restart();
    clock += JOB_MEMORY_MS;
    for (const later of [store, restart()]) {
      expect(later.recovered).toBe(false);
      expect(later.outcomeOf(JOB)).toEqual({ state: "absent" });
      expect(later.enqueue(A, spec())).toEqual({ ok: true });
    }
  });

  it("accepts jobs a memory time after the file was set aside, however late the store was built", () => {
    damage();
    expect(restart().recovered).toBe(true);
    clock += 23 * 3_600_000;
    const store = restart();
    expect(store.enqueue(A, spec())).toEqual({ ok: false, reason: "recovering" });
    clock += 3_600_000 - 1;
    expect(store.enqueue(A, spec())).toEqual({ ok: false, reason: "recovering" });
    clock += 1;
    expect(store.recovered).toBe(false);
    expect(granted(store).epoch).toBe(1);
  });

  it("queues a job created after the memory was lost and refuses one created before, at that moment or in the future", () => {
    damage();
    const lostAt = clock;
    expect(restart().recovered).toBe(true);
    clock += 5_000;
    const store = restart();
    for (const createdAt of [lostAt - 1, lostAt, clock + 1, Number.NaN, -1, undefined, "1800000000000" as unknown as number]) {
      expect(store.enqueue(A, spec({ createdAt })), String(createdAt)).toEqual({ ok: false, reason: "recovering" });
    }
    expect(store.enqueue(A, spec({ createdAt: lostAt + 1 }))).toEqual({ ok: true });
    expect(grantOf(store.take(A)).epoch).toBe(1);
    // Once it was granted, its epoch is known to be used, whatever its age.
    for (const createdAt of [lostAt + 1, lostAt - 1]) {
      expect(restart().enqueue(A, spec({ createdAt }))).toEqual({ ok: false, reason: "stale-epoch" });
    }
    clock += 60_000;
    expect(store.acceptLateResult(A, claim())).toBe("ok");
  });

  it("is not durable and saves nothing when the memory cannot be loaded", () => {
    granted(restart());
    chmodSync(memoryDir(), 0o750);
    const memory = flaky();
    const store = make(memory);
    expect(store.durable).toBe(false);
    expect(store.recovered).toBe(false);
    // It behaves as a store without a memory: whoever needs one checks `durable` first.
    clock = granted(store).expiresAt;
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(memory.saves).toBe(0);
  });

  it("starts fresh in a directory that never held a memory", () => {
    const store = restart();
    expect(store.durable).toBe(true);
    expect(store.recovered).toBe(false);
    expect(store.outcomeOf(JOB)).toEqual({ state: "absent" });
    expect(granted(store).epoch).toBe(1);
  });

  it("refuses a reserved job name with a memory and holds up no other job", () => {
    const store = restart();
    for (const jobId of RESERVED) {
      expect(store.enqueue(A, spec({ jobId }))).toEqual({ ok: false, reason: "invalid" });
    }
    expect(granted(store).jobId).toBe(JOB);
  });
});

describe("LeaseStore without a memory", () => {
  it("touches no file without a memory", () => {
    const store = make();
    clock = granted(store).expiresAt;
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(store.enqueue(A, RETRY)).toEqual({ ok: true });
    expect(store.cancel(JOB, "operator")).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    granted(restart());
    expect(readdirSync(dir)).toEqual(["runner-state"]);
  });

  it("answers as before without a memory", () => {
    const store = make();
    expect(store.durable).toBe(false);
    expect(store.recovered).toBe(false);
    granted(store);
    expect(store.enqueue(A, RETRY)).toEqual({ ok: true });
    expect(store.take(A)).toMatchObject([{ type: "cancel", reason: "superseded" }]);
    expect(grantOf(store.take(A)).epoch).toBe(2);
    clock += 60_000;
    expect(store.acceptLateResult(A, claim())).toBe("stale");
    expect(store.acceptLateResult(A, RETRY_CLAIM)).toBe("ok");
    expect(store.acceptLateResult(A, RETRY_CLAIM)).toBe("ok");
    expect(store.outcomeOf("attempt-9.p1")).toEqual({ state: "absent" });
    // Reserved names are ordinary keys of its maps, except the one that is no id at all.
    expect(store.enqueue(A, spec({ jobId: "__proto__" }))).toEqual({ ok: false, reason: "invalid" });
    for (const jobId of ["constructor", "prototype"]) {
      expect(store.enqueue(A, spec({ jobId }))).toEqual({ ok: true });
      expect(grantOf(store.take(A)).jobId).toBe(jobId);
      expect(store.outcomeOf(jobId)).toEqual({ state: "pending" });
    }
    // A new store knows nothing of the old one.
    expect(make().enqueue(A, spec())).toEqual({ ok: true });
  });
});
