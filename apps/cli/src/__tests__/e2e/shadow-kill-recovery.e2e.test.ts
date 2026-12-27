/**
 * S10 (shadow one-time criterion): three kill-9 mid-pass recovery e2e tests.
 * Cutover plan §3.2 (S10): "Three kill-9 tests mid-pass: lease takeover, no
 * duplicate action", referencing daemon-tick plan §4.3(2).
 *
 * Every test runs end to end through the CLI composition
 * (`createFleetCliRuntime` + `runCli(['daemon', 'tick'], ...)`) with real
 * file-backed stores under a temporary state directory and fakes only at the
 * port boundary (the `gh` runner and the `daemonNow` clock). No network, no
 * real host, no real daemon, and no sleeps on the real clock: the injected
 * `daemonNow` returns a fixed base instant plus a test-controlled offset, so
 * lease expiries advance deterministically.
 *
 * A kill is simulated by snapshotting the state directory (a real `cpSync`)
 * at a named point of a real `daemon tick`, driven by the same fake clock the
 * tick itself reads — never by hand-writing lease or journal rows. Recovery
 * then runs `daemon tick` on a fresh composition over the copied directory.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  sha256HexDigest,
  type DaemonStatusRecord,
  type GhInvocationResult,
} from '@fleet/work-execution';
import type { FleetInstallation } from '@fleet/installation';

import { createFleetCliRuntime, type FleetCliRuntime, type FleetCliRuntimeOptions } from '../../composition.js';
import { runCli, type CliIo } from '../../index.js';

/**
 * The composed notifier fails closed (`MergeNotificationAdapter` refuses with
 * `not-implemented`), which would leave every park transition unwritten: the
 * pass refuses to record a transition it could not announce. The notification
 * contract lets the pass write its transition once the answer is `notified`,
 * so this file's fake accepts: a park is announced once and then persisted by
 * `recordPark` (see `RunMergePassUseCase.persist`). No other export changes.
 */
vi.mock('@fleet/work-execution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/work-execution')>();
  class AcceptingMergeNotificationAdapter {
    async notifyMergeEvent(): Promise<{ readonly outcome: 'notified' }> {
      return { outcome: 'notified' };
    }
  }
  return { ...actual, MergeNotificationAdapter: AcceptingMergeNotificationAdapter };
});

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD12 = HEAD.slice(0, 12);
const OWNER = 'fleet-org';
const REPO_A = 'alpha';

/**
 * The base instant every clock read in a test answers, re-taken from the wall
 * clock before each test. The forge read adapter and the merge queue measure
 * what is left of a budget with `Date.now()`, so that answers the injected
 * clock too: a 5 s tick budget is then never used up by a slow host. For the
 * same reason no `setTimeout` fires in this file: the tick gives the release of
 * a lease two real seconds, which a slow disk could otherwise use up.
 */
let T0 = new Date().toISOString();

let clockOffsetMs = 0;

function clockIso(): string {
  return new Date(Date.parse(T0) + clockOffsetMs).toISOString();
}

/** Advance the injected clock without any real sleep. */
function advance(ms: number): void {
  clockOffsetMs += ms;
}

function clockIsoPlus(ms: number): string {
  return new Date(Date.parse(clockIso()) + ms).toISOString();
}

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// CO-WD9a: no test in this file may ever start a real speech program, even when
// a developer has FLEET_AUDIBLE_ALERT set in their own shell.
beforeEach(() => {
  T0 = new Date().toISOString();
  clockOffsetMs = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => Date.parse(T0) + clockOffsetMs);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv('FLEET_AUDIBLE_ALERT', '');
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-sht2-'));
  tempDirs.push(dir);
  return dir;
}

function digestOf(repo: string): string {
  return sha256HexDigest(`${OWNER}/${repo}`).slice(0, 12);
}

function leaseScope(repo: string): string {
  return `merge/${digestOf(repo)}`;
}

function mergePassJobId(repo: string): string {
  return `merge-pass:${digestOf(repo)}`;
}

function journalKey(repo: string, pullRequest = 1): string {
  return `merge/${digestOf(repo)}/${pullRequest}/${HEAD12}/merge-pr`;
}

/** A minimal valid v2 installation with a github forge and the named merge repositories. */
function installation(repos: readonly string[]): FleetInstallation {
  const merge: Record<string, unknown> = {};
  for (const repo of repos) {
    merge[`${OWNER}/${repo}`] = {
      projectId: `proj-${repo}`,
      shadow: true,
      unattended: true,
      requiredContexts: ['gate'],
      checksGraceMinutes: 5,
    };
  }
  return {
    schemaVersion: 2,
    hosts: {
      'lane-host': {
        transport: 'local',
        worktreeRoot: '/srv/fleet/worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode',
          port: 46000,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          maxLanes: 2,
        },
      },
    },
    tools: ['opencode'],
    seats: [
      {
        id: 'implementer',
        tool: 'opencode',
        model: 'example-provider/example-model',
        roles: ['implementer'],
        costClass: 'plan-quota',
      },
    ],
    chains: { implementer: [{ seatId: 'implementer' }] },
    policy: { merge: { repos: merge } },
    shelf: { provider: 'local' },
    forge: { mode: 'github', owner: OWNER, repo: REPO_A },
    verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
  } as unknown as FleetInstallation;
}

function pullRequestAnswer(conclusion = 'SUCCESS', unresolvedThreads = 0): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: 'OPEN',
          headRefOid: HEAD,
          mergeStateStatus: 'CLEAN',
          baseRefName: 'main',
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion }],
            },
          },
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: Array.from({ length: unresolvedThreads }, () => ({ isResolved: false })),
          },
        },
      },
    },
  });
}

interface GhStub {
  readonly calls: Array<{ readonly args: readonly string[]; readonly timeoutMs: number | undefined }>;
  run: NonNullable<FleetCliRuntimeOptions['forgeGhRunner']>;
}

function ghStub(conclusion = 'SUCCESS', unresolvedThreads = 0): GhStub {
  const stub: GhStub = {
    calls: [],
    run: async (args, timeoutMs) => {
      stub.calls.push({ args: [...args], timeoutMs });
      if (args[0] === 'api' && args[1] === 'rate_limit') {
        return { exitCode: 0, stdout: '{"resources":{}}', stderr: '' };
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        return { exitCode: 0, stdout: pullRequestAnswer(conclusion, unresolvedThreads), stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected gh call' };
    },
  };
  return stub;
}

async function run(
  runtime: FleetCliRuntime,
  argv: readonly string[],
): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
  const code = await runCli(argv, io, runtime);
  return { code, out: out.join(''), err: err.join('') };
}

function lastJson(out: string): Record<string, unknown> {
  const lines = out.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
}

function jobOf(json: Record<string, unknown>, jobId: string): Record<string, unknown> | undefined {
  const jobs = json.jobs as Array<Record<string, unknown>> | undefined;
  return jobs?.find((job) => job.jobId === jobId);
}

/** The enqueue stamps derive from the injected clock, never `new Date()`. */
async function enqueue(runtime: FleetCliRuntime, repo: string, pullRequest = 1): Promise<void> {
  const decision = await runtime.execution.enqueueMerge.enqueue({
    repository: { owner: OWNER, repo },
    pullRequest,
    headOid: HEAD,
    tier: 0,
    enqueuedBy: 'conductor',
    runId: null,
    entryId: runtime.conductor.newUlid(),
    successorEntryId: runtime.conductor.newUlid(),
    enqueuedAtIso: clockIso(),
    deadlineIso: clockIsoPlus(3_600_000),
  });
  expect(decision.outcome).toBe('created');
}

/** A JSON-array state file's records (an absent or non-array file reads as empty). */
function recordsOf(stateDir: string, fileName: string): Array<Record<string, unknown>> {
  if (!existsSync(path.join(stateDir, fileName))) {
    return [];
  }
  const parsed: unknown = JSON.parse(readFileSync(path.join(stateDir, fileName), 'utf8'));
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((record): record is Record<string, unknown> => typeof record === 'object' && record !== null);
}

function journalEntriesFor(stateDir: string, key: string): Array<Record<string, unknown>> {
  return recordsOf(stateDir, 'run-journal.json').filter((entry) => entry.key === key);
}

function readStatus(stateDir: string): DaemonStatusRecord {
  return JSON.parse(readFileSync(path.join(stateDir, 'daemon', 'status.json'), 'utf8')) as DaemonStatusRecord;
}

/** True once the run journal for the key holds entries of exactly these kinds. */
function journalHasKinds(stateDir: string, key: string, kinds: readonly string[]): boolean {
  const observed = journalEntriesFor(stateDir, key).map((entry) => entry.kind);
  return observed.length === kinds.length && kinds.every((kind, index) => observed[index] === kind);
}

/** True once the merge-queue store holds an entry PARKED with the given reason. */
function queueHasParkedEntry(stateDir: string, reason: string): boolean {
  return recordsOf(stateDir, 'merge-queue.json').some((entry) => entry.state === 'parked' && entry.reason === reason);
}

/** A fresh composition over an existing (often copied) state directory. */
function runtimeOver(stateDir: string, gh = ghStub()): FleetCliRuntime {
  return createFleetCliRuntime({
    stateDir,
    installation: installation([REPO_A]),
    forgeGhRunner: gh.run,
    daemonNow: () => clockIso(),
  });
}

/**
 * A harness whose clock snapshots the state directory (a real recursive copy)
 * the first time a clock read observes `when()` — the named mid-pass moment of
 * a real `daemon tick`. Recovery runs against the copy on fresh compositions.
 */
function killingHarness(
  when: (stateDir: string) => boolean,
  gh = ghStub(),
): { readonly stateDir: string; readonly killDir: string; readonly runtime: FleetCliRuntime } {
  const stateDir = tempDir();
  const killDir = path.join(tempDir(), 'state');
  let copied = false;
  const runtime = createFleetCliRuntime({
    stateDir,
    installation: installation([REPO_A]),
    forgeGhRunner: gh.run,
    daemonNow: () => {
      if (!copied && when(stateDir)) {
        cpSync(stateDir, killDir, { recursive: true });
        copied = true;
      }
      return clockIso();
    },
  });
  return { stateDir, killDir, runtime };
}

describe('S10: shadow kill-9 mid-pass recovery', () => {
  it('S10 kill-9 #1: lease takeover completes open shadow intent without duplicate intent', async () => {
    // The kill lands between the `intent` append and the `result` append: the
    // copy is taken at the clock read that stamps the result, before the
    // result itself is journalled.
    const h = killingHarness((stateDir) => journalHasKinds(stateDir, journalKey(REPO_A), ['intent']));
    await enqueue(h.runtime, REPO_A);

    const first = await run(h.runtime, ['daemon', 'tick']);
    expect(first.code, `${first.out}\n${first.err}`).toBe(0);
    expect(existsSync(h.killDir), readFileSync(path.join(h.stateDir, 'run-journal.json'), 'utf8')).toBe(true);
    // typed `lease-held` skip and journals nothing new.
    advance(10_000);
    const whileHeld = runtimeOver(h.killDir);
    const held = await run(whileHeld, ['daemon', 'tick']);
    expect(held.code).toBe(0);
    expect(jobOf(lastJson(held.out), mergePassJobId(REPO_A))).toMatchObject({
      outcome: 'skipped',
      reasonCode: 'lease-held',
    });
    expect((await whileHeld.conductor.laneRunJournal.listForKey(journalKey(REPO_A))).map((e) => e.kind)).toEqual([
      'intent',
    ]);

    // Past the lease expiry the fresh tick takes over the lease (fence 2) and
    // completes the open intent without a second one.
    advance(110_000); // clock now T0 + 120_000 ms, past leaseUntil (T0 + 55 s)
    const recovery = runtimeOver(h.killDir);
    const result = await run(recovery, ['daemon', 'tick']);
    expect(result.code).toBe(0);
    expect(lastJson(result.out)).toMatchObject({ outcome: 'completed', exitCode: 0 });
    expect(jobOf(lastJson(result.out), mergePassJobId(REPO_A))).toMatchObject({ outcome: 'completed' });
    const status = readStatus(h.killDir);
    expect(status.jobs.find((job) => job.jobId === mergePassJobId(REPO_A))).toMatchObject({
      outcome: 'completed',
      leaseFence: 2,
    });
    const journal = await recovery.conductor.laneRunJournal.listForKey(journalKey(REPO_A));
    expect(journal.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    expect(journal[1]).toMatchObject({ outcome: 'dry-run', reasonCode: 'would-merge' });
    const lease = await recovery.daemon.lease.read(leaseScope(REPO_A));
    expect(lease === null || Date.parse(lease.leaseUntilIso) <= Date.parse(clockIso())).toBe(true);
    expect(existsSync(path.join(h.killDir, 'daemon', 'status.json'))).toBe(true);
    expect(existsSync(path.join(h.killDir, 'daemon', 'events.jsonl'))).toBe(true);
  });

  it('S10 kill-9 #2: lease takeover after journalled result does not duplicate action', async () => {
    // The kill lands after both `intent` and `result` are journalled but
    // before the lease release and the tick's status write: the copy is taken
    // at the release-lease clock read, with the lease file still on disk.
    const h = killingHarness((stateDir) => journalHasKinds(stateDir, journalKey(REPO_A), ['intent', 'result']));
    await enqueue(h.runtime, REPO_A);

    const first = await run(h.runtime, ['daemon', 'tick']);
    expect(first.code).toBe(0);
    expect(existsSync(h.killDir)).toBe(true);

    // Before the lease expires: refused takeover, no new journal rows.
    advance(10_000);
    const whileHeld = runtimeOver(h.killDir);
    const held = await run(whileHeld, ['daemon', 'tick']);
    expect(held.code).toBe(0);
    expect(jobOf(lastJson(held.out), mergePassJobId(REPO_A))).toMatchObject({
      outcome: 'skipped',
      reasonCode: 'lease-held',
    });
    expect((await whileHeld.conductor.laneRunJournal.listForKey(journalKey(REPO_A))).map((e) => e.kind)).toEqual([
      'intent',
      'result',
    ]);

    // Past the expiry: lease takeover at fence 2, the journalled result is
    // never acted on twice, and the tick reports a clean exit.
    advance(110_000);
    const recovery = runtimeOver(h.killDir);
    const result = await run(recovery, ['daemon', 'tick']);
    expect(result.code).toBe(0);
    expect(lastJson(result.out)).toMatchObject({ outcome: 'completed', exitCode: 0 });
    const status = readStatus(h.killDir);
    expect(status.jobs.find((job) => job.jobId === mergePassJobId(REPO_A))).toMatchObject({
      leaseFence: 2,
    });
    expect(status.exitCode).toBe(0);
    const journal = await recovery.conductor.laneRunJournal.listForKey(journalKey(REPO_A));
    expect(journal.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    expect(journal[1]).toMatchObject({ outcome: 'dry-run', reasonCode: 'would-merge' });
    const lease = await recovery.daemon.lease.read(leaseScope(REPO_A));
    expect(lease === null || Date.parse(lease.leaseUntilIso) <= Date.parse(clockIso())).toBe(true);
  });

  it('S10 kill-9 #3: lease takeover preserves park transition without incrementing attempt or revision', async () => {
    // A failing `gate` check decides a `checks` park; the notifier fake of
    // this file accepts, so `recordPark` PERSISTS the parked transition. The
    // kill lands AFTER that persistence and BEFORE the lease release: the copy
    // is taken at the first clock read that observes the parked entry in
    // `merge-queue.json` — the lease-release clock read of the killed tick —
    // with the lease file still on disk and no `status.json` for that tick.
    const h = killingHarness((stateDir) => queueHasParkedEntry(stateDir, 'checks'), ghStub('FAILURE'));
    await enqueue(h.runtime, REPO_A);

    // `--budget-seconds 5` keeps the killed tick's lease short (15 s), so the
    // recovery tick can take over inside the 30 s park backoff window the
    // killed park recorded: the takeover must then leave the entry untouched.
    const first = await run(h.runtime, ['daemon', 'tick', '--budget-seconds', '5']);
    expect(first.code, `${first.out}\n${first.err}`).toBe(0);
    expect(existsSync(h.killDir), readFileSync(path.join(h.stateDir, 'merge-queue.json'), 'utf8')).toBe(true);

    // The killed state really is a persisted park: if the park had not been
    // written, no copy would exist at all, so this scenario cannot pass
    // vacuously.
    const killedRecords = recordsOf(h.killDir, 'merge-queue.json');
    expect(killedRecords).toHaveLength(1);
    expect(killedRecords[0]).toMatchObject({ state: 'parked', reason: 'checks' });
    const query = { repository: { owner: OWNER, repo: REPO_A }, deadlineIso: clockIsoPlus(60_000) };
    const beforeRecovery = await runtimeOver(h.killDir, ghStub('FAILURE')).execution.mergeQueueRepository.listMergeEntries(query);
    expect(beforeRecovery).toHaveLength(1);
    const killedEntry = beforeRecovery[0];
    expect(killedEntry).toMatchObject({ state: 'parked', reason: 'checks' });

    // Before the lease expires: refused takeover.
    advance(10_000);
    const whileHeld = runtimeOver(h.killDir, ghStub('FAILURE'));
    const held = await run(whileHeld, ['daemon', 'tick']);
    expect(held.code).toBe(0);
    expect(jobOf(lastJson(held.out), mergePassJobId(REPO_A))).toMatchObject({
      outcome: 'skipped',
      reasonCode: 'lease-held',
    });

    // Past the expiry but still inside the backoff: lease takeover at fence 2,
    // and the persisted park is preserved untouched: still parked with the
    // same reason, same attempt, same revision. Note this unchanged-entry tick
    // runs INSIDE the recorded backoff (`notBeforeIso` T0 + 30 s), so the
    // decider defers the parked entry before any park step: `recordPark` is
    // never reached, and this assertion alone cannot kill an always-false
    // `sameMergeEntryContent`. The guard itself is pinned at the call site
    // where it answers true — the `S10 kill-9 #3 guard pin` test below.
    advance(10_000); // clock now T0 + 20_000 ms: past the 15 s lease, before the 30 s backoff
    const recovery = runtimeOver(h.killDir, ghStub('FAILURE'));
    const result = await run(recovery, ['daemon', 'tick']);
    expect(result.code).toBe(0);
    expect(lastJson(result.out)).toMatchObject({ outcome: 'completed', exitCode: 0 });
    const status = readStatus(h.killDir);
    expect(status.jobs.find((job) => job.jobId === mergePassJobId(REPO_A))).toMatchObject({
      leaseFence: 2,
    });
    const after = await recovery.execution.mergeQueueRepository.listMergeEntries(query);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      state: 'parked',
      reason: 'checks',
      attempt: killedEntry.attempt,
      revision: killedEntry.revision,
    });
    const lease = await recovery.daemon.lease.read(leaseScope(REPO_A));
    expect(lease === null || Date.parse(lease.leaseUntilIso) <= Date.parse(clockIso())).toBe(true);

    // One more tick over the same unchanged facts, still inside the killed
    // park's backoff window. The entry is byte-identical: same attempt, same
    // revision, same park reason, same recorded backoff — no extra journal row
    // was appended, and the queue file's revision did not advance. This pins
    // the unchanged-entry half of the takeover across a second full tick.
    const journalKindsAfterTakeover = journalEntriesFor(h.killDir, journalKey(REPO_A)).map((entry) => entry.kind);
    const stationary = await run(runtimeOver(h.killDir, ghStub('FAILURE')), ['daemon', 'tick']);
    expect(stationary.code).toBe(0);
    expect(lastJson(stationary.out)).toMatchObject({ outcome: 'completed', exitCode: 0 });
    const afterStationary = await runtimeOver(h.killDir, ghStub('FAILURE')).execution.mergeQueueRepository.listMergeEntries(query);
    expect(afterStationary).toHaveLength(1);
    expect(afterStationary[0]).toEqual(after[0]); // byte-identical: attempt, revision, park reason unchanged
    expect(afterStationary[0]).toMatchObject({ state: 'parked', reason: 'checks', revision: killedEntry.revision });
    expect(journalEntriesFor(h.killDir, journalKey(REPO_A)).map((entry) => entry.kind)).toEqual(journalKindsAfterTakeover);

    // One more tick over the same unchanged facts, now PAST the killed park's
    // backoff window. This tick reaches `recordPark` with the entry parked, so
    // the re-park guard `sameMergeEntryContent` actually runs: the built park
    // record carries the next attempt and a fresh backoff, the guard answers
    // "not the same content", and the update IS written. An always-true
    // mutation of the guard would freeze the entry at the killed park's
    // attempt and revision instead.
    advance(20_000); // clock now T0 + 40_000 ms: past the killed park's T0 + 30 s backoff
    const reparked = await run(runtimeOver(h.killDir, ghStub('FAILURE')), ['daemon', 'tick']);
    expect(reparked.code).toBe(0);
    expect(lastJson(reparked.out)).toMatchObject({ outcome: 'completed', exitCode: 0 });
    const afterRepark = await runtimeOver(h.killDir, ghStub('FAILURE')).execution.mergeQueueRepository.listMergeEntries(query);
    expect(afterRepark).toHaveLength(1);
    expect(afterRepark[0]).toMatchObject({
      state: 'parked',
      reason: 'checks',
      attempt: killedEntry.attempt + 1,
      revision: killedEntry.revision + 1,
    });
    expect(Date.parse(afterRepark[0].notBeforeIso as string)).toBeGreaterThan(Date.parse(after[0].notBeforeIso as string));
    expect(journalEntriesFor(h.killDir, journalKey(REPO_A)).map((entry) => entry.kind)).toEqual(journalKindsAfterTakeover);
    // This re-park past the backoff legitimately bumps `attempt`
    // (`parkOrDrop` answers `nextAttempt: entry.attempt + 1`,
    // `merge-queue-decider.ts:274`), so the re-park guard
    // `sameMergeEntryContent` (`RunMergePassUseCase.use-case.ts:570`) does NOT
    // apply here — the update above is the always-true kill, not the guard's
    // no-write half. The call site where the guard DOES apply — a no-backoff
    // re-park with the same reason, which keeps `nextAttempt: entry.attempt`
    // (`parkNoBackoff`, `merge-queue-decider.ts:248`) — is pinned next.
  });

  it('S10 kill-9 #3 guard pin: a re-park with identical content writes nothing (sameMergeEntryContent)', async () => {
    // The guard's no-write half, driven at the input where the built park
    // record equals the stored one apart from the revision: a `threads` park
    // is a `parkNoBackoff` decision (`merge-queue-decider.ts:791`), so the
    // first tick stores `attempt` unchanged with `notBeforeIso: null`, and the
    // second tick over the same unresolved threads re-parks with the same
    // reason and the same attempt — `recordPark` answers no-action at
    // `RunMergePassUseCase.use-case.ts:570-571` without persisting anything.
    // Byte-comparing the queue file and the journal before and after the
    // second tick kills an always-false mutation of the guard.
    const h = killingHarness(() => false, ghStub('SUCCESS', 1));
    await enqueue(h.runtime, REPO_A);

    const first = await run(h.runtime, ['daemon', 'tick']);
    expect(first.code, `${first.out}\n${first.err}`).toBe(0);
    const parked = recordsOf(h.stateDir, 'merge-queue.json');
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ state: 'parked', reason: 'threads' });

    // The input the guard answers true at: same failing facts, same reason,
    // no backoff window to wait out (`notBeforeIso: null`).
    const queueBefore = readFileSync(path.join(h.stateDir, 'merge-queue.json'));
    const journalPath = path.join(h.stateDir, 'run-journal.json');
    const journalBefore = existsSync(journalPath) ? readFileSync(journalPath) : null;

    advance(10_000);
    const second = await run(h.runtime, ['daemon', 'tick']);
    expect(second.code, `${second.out}\n${second.err}`).toBe(0);
    expect(lastJson(second.out)).toMatchObject({ outcome: 'completed', exitCode: 0 });

    // Byte-identical: no queue write, no journal append (or still no journal).
    expect(readFileSync(path.join(h.stateDir, 'merge-queue.json'))).toEqual(queueBefore);
    expect(existsSync(journalPath) ? readFileSync(journalPath) : null).toEqual(journalBefore);
    const after = recordsOf(h.stateDir, 'merge-queue.json');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ state: 'parked', reason: 'threads', attempt: parked[0].attempt, revision: parked[0].revision });
  });

  it('S10 kill-9 #3b: the facts changing after takeover updates the parked entry with an advanced revision', async () => {
    // The same killed checks park as kill-9 #3, but after the takeover the
    // facts DO change: the `gate` check goes green. The parked entry is then
    // NOT frozen: the decider re-enters it ready, the entry is updated with
    // its revision advanced, and the shadow merge act is journalled. This is
    // the update half that the takeover's unchanged-entry half must be weighed
    // against: the entry's revision advance here proves a parked entry still
    // moves when the facts move, while the re-park phase of kill-9 #3 is the
    // direct kill of an always-true `sameMergeEntryContent` guard.
    const h = killingHarness((stateDir) => queueHasParkedEntry(stateDir, 'checks'), ghStub('FAILURE'));
    await enqueue(h.runtime, REPO_A);

    const first = await run(h.runtime, ['daemon', 'tick', '--budget-seconds', '5']);
    expect(first.code, `${first.out}\n${first.err}`).toBe(0);
    expect(existsSync(h.killDir)).toBe(true);
    const query = { repository: { owner: OWNER, repo: REPO_A }, deadlineIso: clockIsoPlus(60_000) };
    const beforeRecovery = await runtimeOver(h.killDir, ghStub('FAILURE')).execution.mergeQueueRepository.listMergeEntries(query);
    expect(beforeRecovery).toHaveLength(1);
    const killedEntry = beforeRecovery[0];
    expect(killedEntry).toMatchObject({ state: 'parked', reason: 'checks', attempt: 1 });

    // Before the lease expires: refused takeover.
    advance(10_000);
    const whileHeld = runtimeOver(h.killDir, ghStub('FAILURE'));
    const held = await run(whileHeld, ['daemon', 'tick']);
    expect(held.code).toBe(0);
    expect(jobOf(lastJson(held.out), mergePassJobId(REPO_A))).toMatchObject({
      outcome: 'skipped',
      reasonCode: 'lease-held',
    });

    // Past the expiry, still inside the backoff: the takeover leaves the park
    // untouched (the unchanged-entry half, pinned by kill-9 #3).
    advance(10_000); // clock now T0 + 20_000 ms: past the 15 s lease, before the 30 s backoff
    const recovery = runtimeOver(h.killDir, ghStub('FAILURE'));
    const takeover = await run(recovery, ['daemon', 'tick']);
    expect(takeover.code).toBe(0);
    const afterTakeover = await recovery.execution.mergeQueueRepository.listMergeEntries(query);
    expect(afterTakeover).toHaveLength(1);
    expect(afterTakeover[0]).toMatchObject({
      state: 'parked',
      reason: 'checks',
      attempt: killedEntry.attempt,
      revision: killedEntry.revision,
    });

    // The facts change: the `gate` check goes green. Past the killed park's
    // backoff window the decider re-enters the parked entry ready, and the
    // entry IS updated with its revision advanced.
    advance(20_000); // clock now T0 + 40_000 ms: past the killed park's T0 + 30 s backoff
    const recovered = runtimeOver(h.killDir, ghStub('SUCCESS'));
    const green = await run(recovered, ['daemon', 'tick']);
    expect(green.code).toBe(0);
    expect(lastJson(green.out)).toMatchObject({ outcome: 'completed', exitCode: 0 });
    const afterGreen = await recovered.execution.mergeQueueRepository.listMergeEntries(query);
    expect(afterGreen).toHaveLength(1);
    expect(afterGreen[0]).toMatchObject({
      state: 'ready',
      reason: null,
      verifiedHeadOid: HEAD,
      verifiedBy: 'contexts',
      revision: killedEntry.revision + 1,
    });
    // The shadow merge act is journalled for the ready entry: exactly one
    // intent and one `dry-run` result, no duplicate.
    const journal = await recovered.conductor.laneRunJournal.listForKey(journalKey(REPO_A));
    expect(journal.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    expect(journal[1]).toMatchObject({ outcome: 'dry-run', reasonCode: 'would-merge' });
    const status = readStatus(h.killDir);
    expect(status.jobs.find((job) => job.jobId === mergePassJobId(REPO_A))).toMatchObject({
      outcome: 'completed',
      leaseFence: 3,
    });
    const lease = await recovered.daemon.lease.read(leaseScope(REPO_A));
    expect(lease === null || Date.parse(lease.leaseUntilIso) <= Date.parse(clockIso())).toBe(true);
  });
});

describe('S10 refusals', () => {
  it('refuses takeover while lease is still held (lease-held)', async () => {
    // The killed state comes from a real tick: its `gh` fake never answers the
    // graphql read, so the tick holds the lease with nothing journalled.
    const stateDir = tempDir();
    const gh = ghStub();
    let resolveGraphql: (result: GhInvocationResult) => void = () => undefined;
    const graphqlEntered = new Promise<void>((resolveEntered) => {
      const base = gh.run;
      gh.run = (args, timeoutMs) => {
        if (args[0] === 'api' && args[1] === 'graphql') {
          resolveEntered();
          return new Promise<GhInvocationResult>((resolveAnswer) => {
            resolveGraphql = resolveAnswer;
          });
        }
        return base(args, timeoutMs);
      };
    });
    const runtime = createFleetCliRuntime({
      stateDir,
      installation: installation([REPO_A]),
      forgeGhRunner: gh.run,
      daemonNow: () => clockIso(),
    });
    await enqueue(runtime, REPO_A);

    const killed = run(runtime, ['daemon', 'tick']);
    await graphqlEntered; // the merge lease is already taken and held here

    // A fresh tick over the same state directory is refused while the lease is
    // live, and the journal is unchanged.
    const whileHeld = runtimeOver(stateDir);
    const held = await run(whileHeld, ['daemon', 'tick']);
    expect(held.code).toBe(0);
    expect(jobOf(lastJson(held.out), mergePassJobId(REPO_A))).toMatchObject({
      outcome: 'skipped',
      reasonCode: 'lease-held',
    });
    expect(await whileHeld.conductor.laneRunJournal.listForKey(journalKey(REPO_A))).toHaveLength(0);

    // Let the killed tick finish its own pass: the recovery tick wrote nothing,
    // so the journal ends with exactly one intent and one result.
    resolveGraphql({ exitCode: 0, stdout: pullRequestAnswer(), stderr: '' });
    const settled = await killed;
    expect(settled.code).toBe(0);
    expect((await whileHeld.conductor.laneRunJournal.listForKey(journalKey(REPO_A))).map((e) => e.kind)).toEqual([
      'intent',
      'result',
    ]);
  });

  it('refuses pass when lease file is unreadable or malformed (lease-unreadable)', async () => {
    const stateDir = tempDir();
    const runtime = runtimeOver(stateDir);
    await enqueue(runtime, REPO_A);
    const leaseFile = path.join(stateDir, 'daemon', 'leases', 'merge', `${digestOf(REPO_A)}.json`);
    const held = await runtime.daemon.lease.acquire({
      scope: leaseScope(REPO_A),
      holderId: `tick-${runtime.conductor.newUlid()}`,
      observedFence: 0,
      leaseUntilIso: clockIsoPlus(60_000),
      nowIso: clockIso(),
    });
    expect(held.outcome, JSON.stringify(held)).toBe('ok');

    const variants: Array<[string, string]> = [
      ['invalid json', '{ not json'],
      ['null', 'null'],
      ['array', '[]'],
      ['malformed record', JSON.stringify({ version: 1, scope: leaseScope(REPO_A), holderId: 'x' })],
    ];
    for (const [label, bytes] of variants) {
      writeFileSync(leaseFile, bytes, 'utf8');
      const result = await run(runtime, ['daemon', 'tick']);
      expect(result.code, label).toBe(1);
      expect(jobOf(lastJson(result.out), mergePassJobId(REPO_A)), label).toMatchObject({
        outcome: 'refused',
        reasonCode: 'lease-unreadable',
      });
      expect(await runtime.conductor.laneRunJournal.listForKey(journalKey(REPO_A)), label).toHaveLength(0);
    }
  });
});
