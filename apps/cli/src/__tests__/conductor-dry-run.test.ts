// Conductor `run --dry-run` tests — K7-8.
/**
 * The dry-run copies the state directory's execution and conductor stores into
 * a scratch directory and drives them with recording fakes, printing what the
 * driver would do. Every test uses fakes only: no subprocess runs, no runner,
 * executor or forge adapter is composed, and the real state directory is never
 * opened for writing.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { copyFile as fsCopyFile } from 'node:fs/promises';

import type { AttemptRecord, BaseBranchValue } from '@fleet/work-execution';
import {
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  buildLaneRunStepKey,
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
} from '@fleet/work-execution';
import { parseInstallation, type FleetInstallation } from '@fleet/installation';

import { seedProductionJournal, seedRuns } from '../bench/conductor-pass-bench.js';
import { laneRunnerCandidateHosts } from '../conductor-wiring.js';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import type { ConductorCliOptions } from '../conductor.js';
import type { DryRunFakes } from '../conductor-dry-run.js';
import { DRY_RUN_BRIEF_PROSE, DRY_RUN_MANIFEST_JSON } from '../conductor-dry-run.js';

// Capture the dry-run fakes the CLI composes, so a test can read the recorder
// without the dry-run printing it (the scratch stores are removed on return).
const capturedFakes = vi.hoisted(() => ({ current: null as unknown, scenario: undefined as string | undefined }));
vi.mock('../conductor-dry-run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../conductor-dry-run.js')>();
  return {
    ...actual,
    createDryRunFakes: (
      ...args: Parameters<typeof actual.createDryRunFakes>
    ): ReturnType<typeof actual.createDryRunFakes> => {
      const [stores, nowIso, scenario] = args;
      const fakes = actual.createDryRunFakes(stores, nowIso, capturedFakes.scenario ?? scenario);
      capturedFakes.current = fakes;
      return fakes;
    },
  };
});

const NOW = '2026-10-27T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const WORKTREE = '/tmp/fleet-example/wt/run-01JB0000000000000000000000';

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [{ id: 'review-dry-run', model: 'example/dry-run-reviewer' }],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

const ATTEMPT: AttemptRecord = {
  id: ATTEMPT_ID,
  workOrderId: 'wo-example-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: WORKTREE,
  baseCommit: 'a'.repeat(40),
  state: 'intent-recorded',
  outcome: null,
  revision: 0,
  // SEC-5b-1: collect reads the frozen manifest digest-verified, so the seeded
  // attempt carries the digest of the dry-run fake's frozen prose and manifest.
  briefDigest: createHash('sha256').update(DRY_RUN_BRIEF_PROSE + '\n' + DRY_RUN_MANIFEST_JSON, 'utf8').digest('hex'),
  briefPackagePath: '.lane/brief.md',
  sessionId: null,
  completionReceipt: null,
  artifacts: null,
  seatPlan: SEAT_PLAN,
  seatSelection: SEAT_SELECTION,
  // Q2a-2: a conducted attempt always carries its runner host (KF-10 stamps it
  // at start), so the seeded start does too; without one the act guard parks.
  runner: {
    kind: 'opencode',
    remotePort: null,
    host: 'lane-example',
    hostName: 'lane-example',
    agent: null,
    model: null,
    variant: null,
  },
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const PREMERGE_READ = { kind: 'pre-merge', candidateHeadSha: 'd'.repeat(40) } as never as Parameters<
  DryRunFakes['reviewRequest']['findLatestReceiptOfKind']
>[0];

/** The unwrapped factory; these reads touch no store. */
async function actualFakes(scenario?: string): Promise<DryRunFakes> {
  const actual = await vi.importActual<typeof import('../conductor-dry-run.js')>('../conductor-dry-run.js');
  return actual.createDryRunFakes({} as never, () => NOW, scenario);
}

/** A spy runner: the dry-run must never dispatch a subprocess. */
function throwingRunSubprocess(): never {
  throw new Error('the conductor must never dispatch a subprocess');
}

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'fleet-v2-conductor-dry-run-test-'));
}

interface CapturedIo extends CliIo {
  readonly outLines: string[];
  readonly errLines: string[];
}

function captureIo(): CapturedIo {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text: string) => {
      outLines.push(text);
    },
    stderr: (text: string) => {
      errLines.push(text);
    },
  };
}

function runtimeOf(stateDir?: string, installation?: FleetInstallation): FleetCliRuntime {
  return createFleetCliRuntime({
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(installation !== undefined ? { installation } : {}),
    runSubprocess: throwingRunSubprocess,
  });
}

interface RunResult {
  readonly code: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

async function runConductor(
  runtime: FleetCliRuntime,
  args: readonly string[],
  cliOptions: Omit<ConductorCliOptions, 'now'> = {},
): Promise<RunResult> {
  const io = captureIo();
  const code = await runCli(
    ['conductor', ...args],
    io,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { now: () => NOW, ...cliOptions },
  );
  return { code, stdout: io.outLines, stderr: io.errLines };
}

/** A `sleep` that resolves at once, records each delay and aborts the stop signal. */
function recorderSleep(delays: number[], abortAfter: number, controller: AbortController) {
  return async (ms: number): Promise<void> => {
    delays.push(ms);
    if (delays.length >= abortAfter) {
      controller.abort();
    }
  };
}

/** What a completed `conductor start` leaves: a work order, a held reservation, the intent-recorded attempt, the run. */
async function seedCompletedStart(runtime: FleetCliRuntime, baseBranch?: BaseBranchValue): Promise<void> {
  await runtime.execution.workOrderRepository.saveWorkOrder({
    id: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: 'a'.repeat(40),
    ownedPaths: ['packages/example/src'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  });
  await runtime.execution.executionJournal.saveCapacityReservation({
    id: 'res-01JB0000000000000000000001',
    attemptId: ATTEMPT_ID,
    hostId: 'lane-example',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    hostName: 'lane-example',
    hostKind: 'opencode',
    transport: 'local',
    sshAlias: null,
    port: null,
    worktreePath: WORKTREE,
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
  await runtime.execution.attemptRepository.saveAttempt(ATTEMPT);
  const run = await runtime.conductor.laneRunRepository.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    branchName: 'fleet/' + RUN_ID,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
  });
  expect(run.outcome).toBe('saved');
}

/** The head commit the dry-run collect fake records, in 12-nibble form. */
const FIX_HEAD12 = 'd'.repeat(12);

/**
 * sha256 of the dry-run fake's frozen prose and manifest text — the digest the
 * conductor's `computeDigest` (sha256HexDigest) must compute for the fix
 * round's prepare to verify the prior's brief package (KF-21b).
 */
const FIX_BRIEF_DIGEST = createHash('sha256').update(DRY_RUN_BRIEF_PROSE + '\n' + DRY_RUN_MANIFEST_JSON, 'utf8').digest('hex');

/**
 * A run already in `fixing` after a gate failure at the collected head: a
 * collected round-0 attempt and the gate intent/result/conduct journal entries,
 * so the dry-run driver's first advance is the fix-round `act prepare`.
 */
async function seedFixRoundStart(
  runtime: FleetCliRuntime,
  runOverrides: { readonly round?: number; readonly attemptIds?: readonly string[] } = {},
): Promise<void> {
  await runtime.execution.workOrderRepository.saveWorkOrder({
    id: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: 'a'.repeat(40),
    ownedPaths: ['packages/example/src'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  });
  await runtime.execution.attemptRepository.saveAttempt({
    id: ATTEMPT_ID,
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: 'a'.repeat(40),
    state: 'collected',
    outcome: null,
    revision: 1,
    briefDigest: FIX_BRIEF_DIGEST,
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: {
      attemptId: ATTEMPT_ID,
      sessionId: 'session-example-1',
      endedAtIso: NOW,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: {
      headCommit: 'd'.repeat(40),
      commitsSinceBase: ['d'.repeat(40)],
      collectedArtifactPaths: [],
      notes: 'present',
    },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    // KF-9: the seed attempt records the lane-runner host the fix round's
    // brief package must be placed on.
    runner: {
      kind: 'opencode',
      remotePort: null,
      host: 'lane-example',
      hostName: 'lane-example',
      agent: 'agent-example',
      model: 'model-example-1',
      variant: null,
    },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  });
  const run = await runtime.conductor.laneRunRepository.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    ...runOverrides,
  });
  expect(run.outcome).toBe('saved');
  const gateKey = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'gate',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: FIX_HEAD12,
    retry: null,
  });
  expect(gateKey.ok).toBe(true);
  if (gateKey.ok) {
    const journal = runtime.conductor.laneRunJournal;
    await journal.append(laneRunIntentEntry(runtime.conductor.newUlid(), RUN_ID, gateKey.key, null, NOW));
    await journal.append(laneRunResultEntry(runtime.conductor.newUlid(), RUN_ID, gateKey.key, 'completed', 'gate-failed', NOW));
    await journal.append(laneRunConductEntry(runtime.conductor.newUlid(), RUN_ID, 'fixing', NOW));
  }
  // KF-21b: a gate-failed fix round names its failed gate check, so the seed
  // records the prior's stored failed predicate (an execution-journal accept row).
  await runtime.execution.executionJournal.appendJournalEntry({
    id: ATTEMPT_ID + ':accept:' + 'd'.repeat(40) + ':0',
    attemptId: ATTEMPT_ID,
    workOrderId: 'wo-example-1',
    action: 'accept',
    baseCommit: 'd'.repeat(40),
    recordedAtIso: NOW,
    status: 'refused',
    sessionId: null,
    detail: JSON.stringify({ predicate: 'command 1: example check', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'exit 1' }),
  });
}

/** sha256 of every file currently in `dir`, keyed by file name. */
function hashStateFiles(dir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const names = readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort();
  for (const name of names) {
    hashes[name] = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
  }
  return hashes;
}

/** Scratch directories of the dry-run currently present under the OS temp dir. */
function dryRunScratchDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-v2-conductor-dry-run-'));
}

/** The `would` lines of stdout, in order. */
function wouldLines(stdout: readonly string[]): Array<Record<string, unknown>> {
  return stdout
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((parsed): parsed is Record<string, unknown> => parsed !== null && 'would' in parsed);
}

/** The `entered` lines of stdout, in order. */
function enteredLines(stdout: readonly string[]): Array<Record<string, unknown>> {
  return stdout
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((parsed): parsed is Record<string, unknown> => parsed !== null && 'entered' in parsed);
}

/** A parsed pass line of stdout (the `{ pass, ...result }` document). */
interface PassLine {
  readonly pass: number;
  readonly outcome: string;
  readonly halted: boolean;
  readonly progressed: boolean;
  readonly runs: ReadonlyArray<{
    readonly runId: string;
    readonly outcome: string;
    readonly steps: ReadonlyArray<Record<string, unknown>>;
    readonly baseBranch?: string;
  }>;
  readonly attention: readonly unknown[];
}

/** The pass lines of stdout, in order. */
function passLines(stdout: readonly string[]): PassLine[] {
  return stdout
    .map((line) => {
      try {
        return JSON.parse(line) as PassLine;
      } catch {
        return null;
      }
    })
    .filter((parsed): parsed is PassLine => parsed !== null && typeof parsed.pass === 'number');
}

describe('conductor run --dry-run (K7-8)', () => {
  // Each test gets a private TMPDIR, so the scratch directories it counts are
  // its own: other test files creating dry-run or state directories in the
  // shared temp directory at the same time made the before/after listings
  // differ under full-suite load (seen on macOS). tmpdir() reads TMPDIR on
  // every call, and each test file runs in its own process.
  const savedTmpdir = process.env.TMPDIR;
  let privateTmp = '';
  beforeEach(() => {
    privateTmp = mkdtempSync(join(tmpdir(), 'fleet-v2-dry-run-scope-'));
    process.env.TMPDIR = privateTmp;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (savedTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = savedTmpdir;
    }
    rmSync(privateTmp, { recursive: true, force: true });
  });

  afterEach(() => {
    capturedFakes.scenario = undefined;
  });

  it('the default dry run waits in premerge-pending and does not merge', async () => {
    const dir = tempStateDir();
    await seedCompletedStart(runtimeOf(dir));
    const controller = new AbortController();
    const result = await runConductor(runtimeOf(dir), ['run', '--dry-run'], {
      stateDir: dir,
      stopSignal: controller.signal,
      sleep: recorderSleep([], 4, controller),
    });

    expect(result.code).toBe(0);
    const entered = enteredLines(result.stdout).map((line) => line.entered);
    expect(entered).not.toContain('merged');
    const steps = passLines(result.stdout).flatMap((pass) => pass.runs.flatMap((run) => run.steps));
    expect(steps.some((step) => step.outcome === 'waiting' && step.reason === 'premerge-pending')).toBe(true);
    expect(steps.some((step) => step.reasonCode === 'premerge-success')).toBe(false);
    const ports = (capturedFakes.current as DryRunFakes).recorder.calls.map((call) => call.port);
    expect(ports).not.toContain('enqueueMerge');
  });

  it('a dry run started in the receipt scenario posts premerge success and merges', async () => {
    capturedFakes.scenario = 'receipt';
    const dir = tempStateDir();
    const runSubprocess = vi.fn(throwingRunSubprocess);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess });
    await seedCompletedStart(runtime);
    const beforeHashes = hashStateFiles(dir);
    const beforeScratch = dryRunScratchDirs();

    const controller = new AbortController();
    const delays: number[] = [];
    const result = await runConductor(runtime, ['run', '--dry-run'], {
      stateDir: dir,
      stopSignal: controller.signal,
      sleep: recorderSleep(delays, 4, controller),
    });

    expect(result.code).toBe(0);
    const would = wouldLines(result.stdout);
    expect(would.map((line) => line.would)).toEqual([
      'dispatch', 'collect', 'gate', 'brief-check', 'code-review', 'accept', 'open-pr', 'premerge', 'merge-enqueue',
    ]);
    expect(would[0]).toMatchObject({ key: `${RUN_ID}/r0/dispatch/0/a1`, result: 'completed', reasonCode: 'dispatch-started' });
    expect(would[1]).toMatchObject({ key: `${RUN_ID}/r0/collect/0/a1`, result: 'completed', reasonCode: 'collected' });
    expect(would[2]).toMatchObject({ key: `${RUN_ID}/r0/gate/0@dddddddddddd`, result: 'completed', reasonCode: 'gate-passed' });
    expect(would[3]).toMatchObject({ key: `${RUN_ID}/r0/brief-check/0@dddddddddddd`, result: 'completed', reasonCode: 'review-passed' });
    expect(would[4]).toMatchObject({ key: `${RUN_ID}/r0/code-review/0@dddddddddddd`, result: 'completed', reasonCode: 'review-passed' });
    // K6-8: the seeded run then accepts the head, opens the PR through the
    // conductor grant, posts the premerge success (the merge hold) and hands it
    // to the merge queue fake.
    expect(would[5]).toMatchObject({ key: `${RUN_ID}/r0/accept/0@dddddddddddd`, result: 'completed', reasonCode: 'accepted' });
    expect(would[6]).toMatchObject({ key: `${RUN_ID}/r0/open-pr/0@dddddddddddd`, result: 'completed', reasonCode: 'pr-opened' });
    expect(would[7]).toMatchObject({ key: `${RUN_ID}/r0/premerge@dddddddddddd`, result: 'completed', reasonCode: 'premerge-success' });
    // KS7b: the hand-off is two-way. The dry-run queue merges at once and the
    // forge then reads the PR merged, so the run ends with the intent still open.
    expect(would[8]).toMatchObject({ would: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@dddddddddddd`, result: null, reasonCode: null });
    // The entered states the driver would enter, in order: dispatch, run,
    // collect, gate, both reviews, then the K6 acceptance → PR → CI → merge
    // window, all the way to merged.
    const entered = enteredLines(result.stdout);
    expect(entered.map((line) => line.entered)).toEqual([
      'dispatching',
      'running',
      'collecting',
      'gating',
      'brief-check',
      'code-review',
      'accepting',
      'opening-pr',
      'watching-ci',
      'merging',
      'merged',
    ]);
    expect(entered[entered.length - 1]).toMatchObject({ runId: RUN_ID });

    const passes = passLines(result.stdout);
    expect(passes.length >= 1).toBe(true);
    const firstPass = passes[0];
    expect(firstPass.runs).toHaveLength(1);
    expect(firstPass.runs[0].outcome).toBe('advanced');
    expect(firstPass.runs[0].baseBranch).toBe('main');
    // The seeded run is done: the run reached merged, and the decider's final
    // step is the pass's done marker — never a park.
    const allSteps = passes.flatMap((pass) => pass.runs.flatMap((run) => run.steps));
    expect(allSteps.some((step) => step.outcome === 'parked')).toBe(false);
    expect(allSteps[allSteps.length - 1]).toEqual({ outcome: 'done' });
    // The K6 journal results, in order somewhere across the passes: the head
    // accepted, the PR opened, the run merged.
    const acted = allSteps.filter((step) => step.outcome === 'acted');
    expect(acted.map((step) => step.step)).toEqual(
      expect.arrayContaining(['accept', 'open-pr', 'premerge']),
    );
    expect(acted.map((step) => step.reasonCode)).toEqual(
      expect.arrayContaining(['accepted', 'pr-opened', 'premerge-success']),
    );
    // KS7b: the merge hand-off waits on the queue (no result), then the forge
    // reads the PR merged and the run ends.
    expect(allSteps.some((step) => step.outcome === 'waiting' && step.reason === 'merge-train')).toBe(true);

    // Each review first inspects the worktree through the runner (RV4), then
    // opens the evidence assessment and issues its request, under a minted
    // request id the act journalled first.
    const fakes = capturedFakes.current as DryRunFakes | null;
    expect(fakes).not.toBeNull();
    const calls = fakes!.recorder.calls;
    const ports = calls.map((call) => call.port);
    const gateIndex = ports.indexOf('gate');
    expect(ports.slice(gateIndex + 1, gateIndex + 7)).toEqual([
      'runnerForAttempt',
      'reviewAssessment',
      'reviewRequest',
      'runnerForAttempt',
      'reviewAssessment',
      'reviewRequest',
    ]);
    const requestIds = calls
      .filter((call) => call.port === 'reviewRequest')
      .map((call) => call.requestId);
    expect(requestIds).toHaveLength(2);
    for (const requestId of requestIds) {
      expect(requestId).toMatch(/^review-/);
    }
    expect(requestIds[0]).not.toBe(requestIds[1]);
    // K6-8: after the reviews the conductor reads the facts, accepts the
    // head, grants its push, opens the PR and merges through the fakes —
    // every call recorded, none reaching a real port.
    expect(ports.slice(ports.lastIndexOf('reviewRequest') + 1)).toEqual([
      'acceptanceAssessment',
      'findLatestReceiptOfKind', 'ciState', 'forgeRead',
      // RV3: open-pr reads the pre-merge receipt to carry its minors into Challenge this.
      'findLatestReceiptOfKind',
      'acceptanceAssessment',
      'conductorForgeGrant', 'executeForgeAction',
      'findLatestReceiptOfKind', 'ciState', 'forgeRead',
      'findLatestReceiptOfKind', 'ciState', 'forgeRead',
      'findLatestReceiptOfKind', 'ciState', 'forgeRead',
      'findLatestReceiptOfKind',
      'acceptanceAssessment',
      'conductorForgeGrant', 'executeForgeAction',
      'findLatestReceiptOfKind', 'ciState', 'forgeRead',
      // The hand-off reads the queue once before its own enqueue; the fake queue answers.
      'listMergeQueue',
      'enqueueMerge',
      'findLatestReceiptOfKind', 'ciState', 'forgeRead',
    ]);

    // The real state is untouched, the scratch directory is gone, and no
    // subprocess ever ran.
    expect(hashStateFiles(dir)).toEqual(beforeHashes);
    expect(dryRunScratchDirs()).toEqual(beforeScratch);
    expect(runSubprocess).not.toHaveBeenCalled();
  });

  it('the default dry-run pre-merge read is not-found', async () => {
    const fakes = await actualFakes();
    expect(fakes.premergeScenario).toBe('wait');
    expect((await actualFakes('other')).premergeScenario).toBe('wait');
    await expect(fakes.reviewRequest.findLatestReceiptOfKind(PREMERGE_READ)).resolves.toEqual({ outcome: 'not-found' });
  });

  it('a receipt scenario returns a passed pre-merge receipt and nothing else', async () => {
    const fakes = await actualFakes('receipt');
    expect(fakes.premergeScenario).toBe('receipt');
    const other = { ...PREMERGE_READ, kind: 'code' } as never;
    for (const each of [fakes, await actualFakes()]) {
      await expect(each.reviewRequest.findLatestReceiptOfKind(other)).resolves.toEqual({ outcome: 'not-found' });
    }
    await expect(fakes.reviewRequest.findLatestReceiptOfKind(PREMERGE_READ)).resolves.toEqual({
      outcome: 'found',
      receipt: {
        receiptId: 'pm-dry-run-1',
        requestId: null,
        kind: 'pre-merge',
        reviewerModel: 'example/dry-run-reviewer',
        candidateHeadSha: 'd'.repeat(40),
        verdict: 'passed',
        findings: [],
      },
    });
  });

  it('a receipt scenario still returns not-found for a non-pre-merge kind and for an unreadable request', async () => {
    const fakes = await actualFakes('receipt');
    const hostile = Object.defineProperty({}, 'kind', {
      get: () => {
        throw new Error('getter');
      },
    });
    for (const request of [{ ...PREMERGE_READ, kind: 'code' }, { kind: 'pre-merge' }, { ...PREMERGE_READ, candidateHeadSha: 7 }, null, undefined, hostile]) {
      await expect(fakes.reviewRequest.findLatestReceiptOfKind(request as never)).resolves.toEqual({ outcome: 'not-found' });
    }
  });

  it('never dispatches for real: the composed execution ports are never called', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    await seedCompletedStart(runtime);

    const dispatchSpy = vi.spyOn(runtime.execution.dispatchAttempt, 'dispatchAttempt');
    const stopSpy = vi.spyOn(runtime.execution.stopAttempt, 'stopAttempt');
    const reconcileSpy = vi.spyOn(runtime.execution.reconcileAttempt, 'reconcileAttempt');
    const collectSpy = vi.spyOn(runtime.execution.collectAttemptArtifacts, 'collectAttemptArtifacts');

    const controller = new AbortController();
    const result = await runConductor(runtime, ['run', '--dry-run', '--once'], {
      stateDir: dir,
      stopSignal: controller.signal,
      sleep: async () => undefined,
    });

    expect(result.code).toBe(0);
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(collectSpy).not.toHaveBeenCalled();
  });

  it('a --once pass line carries the run base branch from the record', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    await seedCompletedStart(runtime, 'chain/example');

    const controller = new AbortController();
    const result = await runConductor(runtime, ['run', '--dry-run', '--once'], {
      stateDir: dir,
      stopSignal: controller.signal,
      sleep: async () => undefined,
    });

    expect(result.code).toBe(0);
    const passes = passLines(result.stdout);
    expect(passes).toHaveLength(1);
    expect(passes[0].runs[0].baseBranch).toBe('chain/example');
  });

  it('without a state directory runs over in-memory stores: exit 0, one pass line with no runs', async () => {
    const result = await runConductor(runtimeOf(), ['run', '--dry-run', '--once'], {
      sleep: async () => undefined,
    });
    expect(result.code).toBe(0);
    expect(wouldLines(result.stdout)).toEqual([]);
    expect(enteredLines(result.stdout)).toEqual([]);
    const passes = passLines(result.stdout);
    expect(passes).toHaveLength(1);
    expect(passes[0]).toMatchObject({ pass: 1, outcome: 'completed', runs: [] });
  });

  it('a halted state directory holds the run waiting before any dispatch (CB20)', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    await seedCompletedStart(runtime);
    await runtime.conductor.halt.set({ halted: true, nowIso: NOW });

    const controller = new AbortController();
    const result = await runConductor(runtime, ['run', '--dry-run', '--once'], {
      stateDir: dir,
      stopSignal: controller.signal,
      sleep: async () => undefined,
    });

    expect(result.code).toBe(0);
    expect(wouldLines(result.stdout)).toEqual([]);
    expect(enteredLines(result.stdout).map((line) => line.entered)).toEqual([]);
    const passes = passLines(result.stdout);
    expect(passes).toHaveLength(1);
    const steps = passes[0].runs[0].steps;
    expect(steps[steps.length - 1]).toEqual({ outcome: 'waiting', reason: 'halted' });
  });

  it('--dry-run with enabled absent is allowed; --dry-run --live stays a usage error', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    const allowed = await runConductor(runtime, ['run', '--dry-run', '--once'], {
      stateDir: dir,
      sleep: async () => undefined,
    });
    expect(allowed.code).toBe(0);
    const usage = await runConductor(runtime, ['run', '--dry-run', '--live']);
    expect(usage.code).toBe(2);
  });

  it('a failing scratch copy exits 1 with a fixed message naming no path, and leaves the real state untouched', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    await seedCompletedStart(runtime);
    const beforeHashes = hashStateFiles(dir);
    const beforeScratch = dryRunScratchDirs();

    const result = await runConductor(runtime, ['run', '--dry-run'], {
      stateDir: dir,
      copyFile: async () => {
        throw new Error('example copy failure');
      },
    });

    expect(result.code).toBe(1);
    const stderr = result.stderr.join('');
    expect(stderr).toContain('could not copy the state stores');
    expect(stderr).not.toContain(dir);
    expect(hashStateFiles(dir)).toEqual(beforeHashes);
    expect(dryRunScratchDirs()).toEqual(beforeScratch);
  });

  it(
    'reads the run journal once per scan for 800 runs, never once per run, and leaves the real state untouched',
    async () => {
      const dir = tempStateDir();
      await seedRuns(dir, 800);
      const runIds = (await new LaneRunRepositoryAdapter({ stateDir: dir }).list()).map((run) => run.runId);
      expect(runIds).toHaveLength(800);
      await seedProductionJournal(dir, runIds, 2 * 1024 * 1024);
      const runtime = runtimeOf(dir);
      const beforeHashes = hashStateFiles(dir);
      const beforeScratch = dryRunScratchDirs();
      const listForRuns = vi.spyOn(LaneRunJournalAdapter.prototype, 'listForRuns');
      const listForRun = vi.spyOn(LaneRunJournalAdapter.prototype, 'listForRun');

      const result = await runConductor(runtime, ['run', '--dry-run', '--once'], {
        stateDir: dir,
        sleep: async () => undefined,
      });

      expect(result.code).toBe(0);
      expect(passLines(result.stdout)).toHaveLength(1);
      expect(listForRun).not.toHaveBeenCalled();
      // The setup scan, the pass's own grouped read and the scan after the pass: three reads, not 800 per scan.
      expect(listForRuns).toHaveBeenCalledTimes(3);
      expect(hashStateFiles(dir)).toEqual(beforeHashes);
      expect(dryRunScratchDirs()).toEqual(beforeScratch);
    },
    300_000,
  );

  describe('SIGINT and SIGTERM', () => {
    const savedListeners = new Map<NodeJS.Signals, readonly ((...args: unknown[]) => void)[]>();
    beforeEach(() => {
      // Only the dry-run's own handlers may see the emitted signal, never the test runner's.
      for (const name of ['SIGINT', 'SIGTERM'] as const) {
        savedListeners.set(name, process.listeners(name) as ((...args: unknown[]) => void)[]);
        process.removeAllListeners(name);
      }
    });
    afterEach(() => {
      for (const [name, listeners] of savedListeners) {
        process.removeAllListeners(name);
        for (const listener of listeners) {
          process.on(name, listener);
        }
      }
      savedListeners.clear();
      vi.restoreAllMocks();
    });

    class ExitCalled extends Error {
      constructor(readonly code: number | undefined) {
        super('process.exit called');
      }
    }

    function mockExit(): ReturnType<typeof vi.spyOn> {
      return vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new ExitCalled(code);
      }) as never);
    }

    /** Runs the command, tolerating the sentinel that the mocked `process.exit` throws. */
    async function runIgnoringExit(
      runtime: FleetCliRuntime,
      args: readonly string[],
      cliOptions: Omit<ConductorCliOptions, 'now'>,
    ): Promise<void> {
      try {
        await runConductor(runtime, args, cliOptions);
      } catch (error) {
        if (!(error instanceof ExitCalled)) {
          throw error;
        }
      }
    }

    it('SIGTERM during the scratch copy removes the scratch directory and exits 143', async () => {
      const dir = tempStateDir();
      const runtime = runtimeOf(dir);
      await seedCompletedStart(runtime);
      const beforeHashes = hashStateFiles(dir);
      const beforeScratch = dryRunScratchDirs();
      const exit = mockExit();
      let copied = 0;

      await runIgnoringExit(runtime, ['run', '--dry-run', '--once'], {
        stateDir: dir,
        copyFile: async (source, destination) => {
          await fsCopyFile(source, destination);
          copied += 1;
          if (copied === 2) {
            expect(dryRunScratchDirs()).toHaveLength(beforeScratch.length + 1);
            process.emit('SIGTERM');
          }
        },
      });

      expect(exit).toHaveBeenCalledWith(143);
      expect(dryRunScratchDirs()).toEqual(beforeScratch);
      expect(hashStateFiles(dir)).toEqual(beforeHashes);
      expect(process.listenerCount('SIGTERM')).toBe(0);
      expect(process.listenerCount('SIGINT')).toBe(0);
    });

    it('SIGINT during the scratch copy exits 130', async () => {
      const dir = tempStateDir();
      const runtime = runtimeOf(dir);
      await seedCompletedStart(runtime);
      const beforeScratch = dryRunScratchDirs();
      const exit = mockExit();

      await runIgnoringExit(runtime, ['run', '--dry-run', '--once'], {
        stateDir: dir,
        copyFile: async () => {
          process.emit('SIGINT');
        },
      });

      expect(exit).toHaveBeenCalledWith(130);
      expect(dryRunScratchDirs()).toEqual(beforeScratch);
    });

    it('SIGTERM during a pass removes the scratch directory and exits 143', async () => {
      const dir = tempStateDir();
      const runtime = runtimeOf(dir);
      await seedCompletedStart(runtime);
      const beforeHashes = hashStateFiles(dir);
      const beforeScratch = dryRunScratchDirs();
      const exit = mockExit();
      // The mocked exit throws and the pass unwinds (releasing its lease into the scratch path); a real
      // exit ends the process there. So the scratch directory is checked when exit is called.
      let scratchAtExit: string[] | null = null;
      exit.mockImplementation(((code?: number) => {
        scratchAtExit ??= dryRunScratchDirs();
        throw new ExitCalled(code);
      }) as never);
      const original = LaneRunJournalAdapter.prototype.listForRuns;
      let reads = 0;
      // Read 1 is the setup scan; read 2 is the pass's own grouped read, inside runPass.
      vi.spyOn(LaneRunJournalAdapter.prototype, 'listForRuns').mockImplementation(function (this: LaneRunJournalAdapter, ids) {
        reads += 1;
        if (reads === 2) {
          process.emit('SIGTERM');
        }
        return original.call(this, ids);
      });

      await runIgnoringExit(runtime, ['run', '--dry-run', '--once'], { stateDir: dir, sleep: async () => undefined });

      expect(reads).toBe(2);
      expect(exit).toHaveBeenCalledWith(143);
      expect(scratchAtExit).toEqual(beforeScratch);
      expect(hashStateFiles(dir)).toEqual(beforeHashes);
    });

    it('SIGTERM between passes removes the scratch directory and exits 143', async () => {
      const dir = tempStateDir();
      const runtime = runtimeOf(dir);
      await seedCompletedStart(runtime);
      const beforeHashes = hashStateFiles(dir);
      const beforeScratch = dryRunScratchDirs();
      const exit = mockExit();

      await runIgnoringExit(runtime, ['run', '--dry-run'], {
        stateDir: dir,
        sleep: async () => {
          process.emit('SIGTERM');
        },
      });

      expect(exit).toHaveBeenCalledWith(143);
      expect(dryRunScratchDirs()).toEqual(beforeScratch);
      expect(hashStateFiles(dir)).toEqual(beforeHashes);
    });

    it('removes its handlers after a normal return', async () => {
      const dir = tempStateDir();
      const runtime = runtimeOf(dir);
      await seedCompletedStart(runtime);

      const result = await runConductor(runtime, ['run', '--dry-run', '--once'], { stateDir: dir, sleep: async () => undefined });

      expect(result.code).toBe(0);
      expect(process.listenerCount('SIGTERM')).toBe(0);
      expect(process.listenerCount('SIGINT')).toBe(0);
    });
  });

  it('drives a seeded fix round: the prepare brief fake is called and the fix attempt prepares (KF-6)', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    await seedFixRoundStart(runtime);

    const controller = new AbortController();
    const result = await runConductor(runtime, ['run', '--dry-run', '--once'], {
      stateDir: dir,
      stopSignal: controller.signal,
      sleep: async () => undefined,
    });

    expect(result.code).toBe(0);
    const would = wouldLines(result.stdout);
    const prepareLine = would.find((line) => line.would === 'prepare');
    expect(prepareLine).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
    expect(prepareLine?.key).toMatch(/\/r1\/prepare\//);

    const fakes = capturedFakes.current as DryRunFakes | null;
    expect(fakes).not.toBeNull();
    const calls = fakes!.recorder.calls;
    const briefCalls = calls.filter((call) => call.port === 'prepareBrief');
    expect(briefCalls.length).toBeGreaterThan(0);
    expect(briefCalls[0]?.attemptId).toMatch(/^attempt-/);
    // KF-9: the brief request was addressed to the seed attempt's reserved host.
    expect(briefCalls[0]?.recordedHostName).toBe('lane-example');
  });

  it('collects a fix round of a run that has already published', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    const fixAttemptId = 'attempt-example-2';
    await seedFixRoundStart(runtime, { round: 1, attemptIds: [ATTEMPT_ID, fixAttemptId] });
    const attempts = runtime.execution.attemptRepository;
    const prior = (await attempts.findAttemptById(ATTEMPT_ID))!;
    await attempts.saveAttempt({
      ...prior,
      id: fixAttemptId, kind: 'fix', fixNumber: 1, priorAttemptId: ATTEMPT_ID, state: 'ended', revision: 1, artifacts: null,
      completionReceipt: { ...prior.completionReceipt!, attemptId: fixAttemptId },
    });
    const { laneRunJournal: journal, newUlid } = runtime.conductor;
    for (const [key, mintedId, reasonCode] of [
      [`${RUN_ID}/r0/open-pr/0@${FIX_HEAD12}`, null, 'pr-opened'],
      [`${RUN_ID}/r1/dispatch/0/a2`, fixAttemptId, 'dispatch-started'],
    ] as const) {
      await journal.append(laneRunIntentEntry(newUlid(), RUN_ID, key, mintedId, NOW));
      await journal.append(laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', reasonCode, NOW));
    }
    await journal.append(laneRunConductEntry(newUlid(), RUN_ID, 'collecting', NOW));

    const controller = new AbortController();
    const result = await runConductor(runtime, ['run', '--dry-run', '--once'], {
      stateDir: dir,
      stopSignal: controller.signal,
      sleep: async () => undefined,
    });

    expect(wouldLines(result.stdout).find((line) => line.would === 'collect')).toMatchObject({
      result: 'completed', reasonCode: 'collected',
    });
    const calls = (capturedFakes.current as DryRunFakes).recorder.calls;
    expect(calls.filter((call) => call.port === 'publishedHead')).toHaveLength(1);
  });
});

describe('laneRunnerCandidateHosts review routes (KF-14b)', () => {
  function parseV2(file: unknown): FleetInstallation {
    const result = parseInstallation(file);
    if (!result.ok || result.installation === undefined) {
      throw new Error(
        `fixture failed to parse: ${result.ok ? 'missing installation' : JSON.stringify(result.errors)}`,
      );
    }
    return result.installation;
  }

  function installationWith(hosts: Record<string, unknown>): FleetInstallation {
    return parseV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: {
        hub: {
          transport: 'local',
          worktreeRoot: '/srv/fleet/worktrees',
          roles: ['orchestrator'],
        },
        ...hosts,
      },
    });
  }

  it('marks an ssh host without runner.authFile as no-auth-file', () => {
    const candidates = laneRunnerCandidateHosts(
      installationWith({
        remote: {
          transport: 'ssh',
          sshAlias: 'lane-ssh',
          worktreeRoot: '/srv/fleet/worktrees',
          roles: ['lane-runner'],
          runner: { kind: 'opencode', port: 46000 },
        },
      }),
    );
    expect(candidates).toEqual([
      {
        name: 'remote',
        kind: 'opencode',
        transport: 'ssh',
        sshAlias: 'lane-ssh',
        port: 46000,
        maxLanes: undefined,
        worktreeRoot: '/srv/fleet/worktrees',
        reviewRoute: 'no-auth-file',
      },
    ]);
  });

  it('marks an ssh host with a runner.authFile as available', () => {
    const candidates = laneRunnerCandidateHosts(
      installationWith({
        remote: {
          transport: 'ssh',
          sshAlias: 'lane-ssh',
          worktreeRoot: '/srv/fleet/worktrees',
          roles: ['lane-runner'],
          runner: {
            kind: 'opencode',
            port: 46000,
            authFile: '/run/fleet/opencode-auth',
          },
        },
      }),
    );
    expect(candidates).toEqual([
      expect.objectContaining({ name: 'remote', transport: 'ssh', reviewRoute: 'available' }),
    ]);
  });

  it('marks a local host as available, with or without an authFile', () => {
    const candidates = laneRunnerCandidateHosts(
      installationWith({
        here: {
          transport: 'local',
          worktreeRoot: '/srv/fleet/worktrees',
          roles: ['lane-runner'],
          runner: { kind: 'opencode', port: 46000 },
        },
      }),
    );
    expect(candidates).toEqual([
      expect.objectContaining({ name: 'here', transport: 'local', reviewRoute: 'available' }),
    ]);
  });
});
