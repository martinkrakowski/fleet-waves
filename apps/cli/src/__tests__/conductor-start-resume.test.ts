/**
 * `conductor start` salvage-resume flags through the real composition: the
 * live driver, the real git workspace adapter over a temporary bare origin and
 * clone, and the real file-backed state stores.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import {
  LaneRun,
  laneRunConductEntry,
  laneRunJournalState,
  MAX_HANDOVER_BRIEF_BYTES,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand } from '../conductor.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';
import type { CliIo } from '../index.js';
import { seedProfile } from './capability-grant-fixture.js';

const NOW = '2026-10-28T10:00:00.000Z';
const OLD_RUN_ID = 'run-01JB0000000000000000000001';
const NEW_RUN_ID = 'run-01JB0000000000000000000002';
const LIVE_RUN_ID = 'run-01JB0000000000000000000003';
const NEW_ATTEMPT_ID = 'attempt-01JB0000000000000000000010';
const CRASHED_ATTEMPT_ID = 'attempt-01JB0000000000000000000011';
const PROJECT_ID = 'project-resume-1';
const WO_ID = 'wo-resume-1';
const WO_SECOND_ID = 'wo-resume-2';
const POLICY_REVISION = 'policy-resume-1';
const LANE_ID = 'lane-resume-1';
const TASK_ID = 'task-resume-1';
const ENTRY_1 = '01JB0000000000000000000001';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface CapturedIo extends CliIo {
  readonly out: string[];
  readonly err: string[];
}

function captureIo(): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (text) => void out.push(text),
    stderr: (text) => void err.push(text),
  };
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function gitSucceeds(args: readonly string[], cwd: string): boolean {
  const run = spawnSync('git', [...args], { cwd, encoding: 'utf8' });
  return run.status === 0;
}

function installationOf(worktreeRoot: string, salvageResume?: boolean): FleetInstallation {
  const conductor: Record<string, unknown> = { enabled: true };
  if (salvageResume !== undefined) {
    conductor.salvageResume = salvageResume;
  }
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot,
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
    forge: { mode: 'none' },
    policy: { conductor },
  } as unknown as FleetInstallation;
}

function runRecordOf(overrides: Partial<LaneRunRecord> & { readonly runId: string; readonly workOrderId: string }): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-old-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: POLICY_REVISION,
    ...overrides,
  });
  if (!result.success) {
    throw new Error('fixture run record must be valid');
  }
  return result.value.toRecord();
}

function briefRequestOf(input: {
  readonly repository: string;
  readonly baseCommit: string;
  readonly workOrderId?: string;
}): Record<string, unknown> {
  return {
    workOrderId: input.workOrderId ?? WO_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    laneId: LANE_ID,
    repository: input.repository,
    baseCommit: input.baseCommit,
    policyRevision: POLICY_REVISION,
    modelAssignment: {
      model: 'example/model-1',
      variant: 'default',
      fallbackModel: 'example/model-1',
      seatTool: 'opencode',
    },
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp-1', model: 'example/model-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'example/model-1', tool: 'opencode' }],
      review: [],
    },
    independentReviewer: 'example/reviewer-1',
    ownedPaths: ['packages/example'],
    allowedPathPrefixes: ['packages/example'],
    permissions: [],
    acceptanceChecks: [],
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
    },
    stepLimit: 40,
    timeLimitSeconds: 2700,
    resourceBounds: {},
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
    prNotes: {
      hardToUndo: 'None',
      assumptions: 'The base is main',
      challengeThis: 'The checks',
    },
    proseMarkdown: '# Salvage task\n\nContinue the lane work.\n',
  };
}

interface FixtureOptions {
  readonly salvageResume?: boolean;
  readonly withStoppedRun?: boolean;
  readonly withSecondWorkOrder?: boolean;
}

async function fixture(options: FixtureOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-v2-start-resume-')));
  dirs.push(root);
  const stateDir = join(root, 'state');
  const worktreeRoot = join(root, 'worktrees');
  mkdirSync(stateDir);
  mkdirSync(worktreeRoot);
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  git(['init', '--bare', '--initial-branch=main', origin], root);
  git(['clone', origin, clone], root);
  git(['config', 'user.email', 'fixture@example.com'], clone);
  git(['config', 'user.name', 'Fixture'], clone);
  writeFileSync(join(clone, '.gitignore'), '.lane/\n', 'utf8');
  mkdirSync(join(clone, 'packages', 'example'), { recursive: true });
  writeFileSync(join(clone, 'packages', 'example', 'README.md'), '# example\n', 'utf8');
  mkdirSync(join(clone, 'packages', 'second'), { recursive: true });
  writeFileSync(join(clone, 'packages', 'second', 'README.md'), '# second\n', 'utf8');
  git(['add', '-A'], clone);
  git(['commit', '-m', 'seed'], clone);
  git(['push', 'origin', 'main'], clone);
  const baseCommit = git(['rev-parse', 'HEAD'], clone);

  const fromBranch = `fleet/${OLD_RUN_ID}`;
  git(['checkout', '-b', fromBranch], clone);
  writeFileSync(join(clone, 'packages', 'example', 'change.txt'), 'lane change\n', 'utf8');
  git(['add', '-A'], clone);
  git(['commit', '-m', 'lane work'], clone);
  const fromHead = git(['rev-parse', 'HEAD'], clone);
  git(['checkout', 'main'], clone);

  const runtime = createFleetCliRuntime({
    stateDir,
    installation: installationOf(worktreeRoot, options.salvageResume),
    env: {},
  });
  const profile = await seedProfile(runtime, {
    projectId: PROJECT_ID,
    displayName: 'Resume Project',
    repository: origin,
    designatedDispatcherHost: 'local',
    policyRevision: POLICY_REVISION,
    maxConcurrentLanes: 2,
    allowFreeSeats: false,
    runnerCapabilities: {
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      filesystemScope: 'scoped-worktree',
    },
    clones: { local: { path: clone, worktreeRoot } },
  });
  expect(profile.outcome).toBe('registered');
  const workOrder = await runtime.execution.registerWorkOrder.execute({
    workOrderId: WO_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    laneId: LANE_ID,
    repository: origin,
    baseCommit,
    policyRevision: POLICY_REVISION,
    ownedPaths: ['packages/example'],
  });
  expect(workOrder.outcome).toBe('registered');
  if (options.withSecondWorkOrder === true) {
    const second = await runtime.execution.registerWorkOrder.execute({
      workOrderId: WO_SECOND_ID,
      projectId: PROJECT_ID,
      taskId: 'task-resume-2',
      laneId: 'lane-resume-2',
      repository: origin,
      baseCommit,
      policyRevision: POLICY_REVISION,
      ownedPaths: ['packages/second'],
    });
    expect(second.outcome).toBe('registered');
  }
  if (options.withStoppedRun !== false) {
    const stopped = await runtime.conductor.laneRunRepository.create(
      runRecordOf({
        runId: OLD_RUN_ID,
        workOrderId: WO_ID,
        branchName: fromBranch,
        baseBranch: 'main',
      }),
    );
    expect(stopped.outcome).toBe('saved');
    const entry: LaneRunJournalEntryRecord = laneRunConductEntry(ENTRY_1, OLD_RUN_ID, 'stopped', NOW);
    expect((await runtime.conductor.laneRunJournal.append(entry)).outcome).toBe('appended');
  }

  const briefPath = join(root, 'brief-request.json');
  writeFileSync(briefPath, JSON.stringify(briefRequestOf({ repository: origin, baseCommit })), 'utf8');
  const handoverPath = join(root, 'handover.md');
  writeFileSync(handoverPath, '# Handover\n\nContinue from the failed gate.\n', 'utf8');

  const runStart = async (args: readonly string[]) => {
    const io = captureIo();
    const code = await conductorCommand(args, io, runtime, { now: () => NOW, stateDir });
    return { code, out: io.out, err: io.err, text: [...io.out, ...io.err].join('') };
  };

  const resumeArgs = (overrides: {
    readonly runId?: string;
    readonly attemptId?: string;
    readonly brief?: string;
    readonly branch?: string;
    readonly head?: string;
    readonly handover?: string;
    readonly extra?: readonly string[];
  } = {}) => [
    'start',
    '--brief-request',
    overrides.brief ?? briefPath,
    '--tier',
    '2',
    '--run-id',
    overrides.runId ?? NEW_RUN_ID,
    '--attempt-id',
    overrides.attemptId ?? NEW_ATTEMPT_ID,
    '--from-branch',
    overrides.branch ?? fromBranch,
    '--from-head',
    overrides.head ?? fromHead,
    '--handover',
    overrides.handover ?? handoverPath,
    ...(overrides.extra ?? []),
  ];

  const reservationsFor = async (attemptId: string) =>
    (await runtime.execution.executionJournal.listActiveReservations()).filter(
      (reservation) => reservation.attemptId === attemptId,
    );

  return {
    root,
    stateDir,
    worktreeRoot,
    origin,
    clone,
    baseCommit,
    fromBranch,
    fromHead,
    runtime,
    briefPath,
    handoverPath,
    runStart,
    resumeArgs,
    reservationsFor,
  };
}

function parseDocument(lines: readonly string[]): Record<string, unknown> {
  const jsonLine = lines.find((line) => line.startsWith('{'));
  expect(jsonLine).toBeDefined();
  return JSON.parse(jsonLine!) as Record<string, unknown>;
}

async function expectZeroHeldAndNoRun(runtime: FleetCliRuntime, attemptId: string, runId: string) {
  const held = (await runtime.execution.executionJournal.listActiveReservations()).filter(
    (reservation) => reservation.attemptId === attemptId,
  );
  expect(held).toEqual([]);
  expect(await runtime.conductor.laneRunRepository.get(runId)).toBeNull();
}

describe('conductor start salvage resume', () => {
  it(
    'refuses salvage resume when policy.conductor.salvageResume is absent or false',
    async () => {
      for (const salvageResume of [undefined, false]) {
        const f = await fixture({ salvageResume });
        const reservedAtIso = new Date(Date.parse(NOW) - 61 * 60 * 1000).toISOString();
        await f.runtime.execution.executionJournal.saveCapacityReservation({
          id: 'reservation-crashed-1',
          attemptId: CRASHED_ATTEMPT_ID,
          hostId: 'local',
          slotIndex: 0,
          held: true,
          seatTool: 'opencode',
          hostName: 'local',
          workOrderId: WO_ID,
          reservedAtIso,
          releasedAtIso: null,
        });
        const before = await f.runtime.execution.executionJournal.listActiveReservations();
        const missingBrief = join(f.root, 'missing-brief.json');
        const missingHandover = join(f.root, 'missing-handover.md');
        const result = await f.runStart(
          f.resumeArgs({ brief: missingBrief, handover: missingHandover }),
        );
        expect(result.code).toBe(1);
        expect(parseDocument(result.out)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
        expect(result.text).not.toContain(missingBrief);
        expect(result.text).not.toContain(missingHandover);
        expect(await f.reservationsFor(NEW_ATTEMPT_ID)).toEqual([]);
        expect(await f.runtime.execution.executionJournal.listActiveReservations()).toEqual(before);
        expect(await f.runtime.conductor.laneRunRepository.get(NEW_RUN_ID)).toBeNull();
        expect(
          await f.runtime.coordination.attentionItemRepository.list({ projectId: PROJECT_ID }),
        ).toEqual([]);

        const driver = buildLiveConductorDriver(f.runtime, {
          maxActiveRuns: 1,
          stateDir: f.stateDir,
        });
        expect(driver.start).not.toBeNull();
        const direct = await driver.start!.startLaneRun({
          runId: NEW_RUN_ID,
          attemptId: NEW_ATTEMPT_ID,
          tier: 2,
          runPolicyRevision: driver.runPolicyRevision,
          brief: {
            ...briefRequestOf({ repository: f.origin, baseCommit: f.baseCommit }),
          },
          nowIso: NOW,
          resume: {
            fromBranch: f.fromBranch,
            fromHead: f.fromHead,
            handover: { status: 'read', markdown: '# Handover\n\nContinue.\n' },
          },
        } as never);
        expect(direct).toEqual({ outcome: 'refused', reason: 'invalid-request' });
        await expectZeroHeldAndNoRun(f.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
        expect(
          await f.runtime.coordination.attentionItemRepository.list({ projectId: PROJECT_ID }),
        ).toEqual([]);
      }
    },
    30_000,
  );

  it(
    'starts a salvage run from a stopped run branch at exact head in a real git repo',
    async () => {
      const f = await fixture({ salvageResume: true });
      const result = await f.runStart(f.resumeArgs());
      expect(result.code, result.text).toBe(0);
      const document = parseDocument(result.out);
      expect(document).toMatchObject({
        outcome: 'started',
        runId: NEW_RUN_ID,
        attemptId: NEW_ATTEMPT_ID,
      });
      const run = await f.runtime.conductor.laneRunRepository.get(NEW_RUN_ID);
      expect(run).toMatchObject({
        branchName: f.fromBranch,
        resumedFromRunId: OLD_RUN_ID,
      });
      const stopped = await f.runtime.conductor.laneRunRepository.get(OLD_RUN_ID);
      expect(stopped?.branchName).toBe(f.fromBranch);
      const stoppedEntries = await f.runtime.conductor.laneRunJournal.listForRun(OLD_RUN_ID);
      expect(laneRunJournalState(stoppedEntries, OLD_RUN_ID)).toBe('stopped');
      const worktreePath = String(document.worktreePath);
      expect(git(['rev-parse', 'HEAD'], worktreePath)).toBe(f.fromHead);
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)).toBe(f.fromBranch);
      expect(gitSucceeds(['rev-parse', '--verify', '--quiet', `refs/heads/fleet/${NEW_RUN_ID}`], f.clone)).toBe(false);
      expect(git(['rev-parse', '--verify', `refs/heads/${f.fromBranch}`], f.clone)).toBe(f.fromHead);
      const attempt = await f.runtime.execution.attemptRepository.findAttemptById(NEW_ATTEMPT_ID);
      expect(attempt).toMatchObject({
        kind: 'fix',
        fixNumber: 1,
        resumedFromHead: f.fromHead,
      });
      expect(await f.reservationsFor(NEW_ATTEMPT_ID)).toHaveLength(1);
    },
    30_000,
  );

  it(
    'exits 2 on partial resume flags or combining --abandon with resume flags',
    async () => {
      const f = await fixture({ salvageResume: true });
      const partialCases = [
        [
          'start',
          '--brief-request',
          f.briefPath,
          '--tier',
          '2',
          '--from-branch',
          f.fromBranch,
          '--handover',
          f.handoverPath,
        ],
        [
          'start',
          '--brief-request',
          f.briefPath,
          '--tier',
          '2',
          '--from-head',
          f.fromHead,
          '--handover',
          f.handoverPath,
        ],
        [
          'start',
          '--brief-request',
          f.briefPath,
          '--tier',
          '2',
          '--from-branch',
          f.fromBranch,
          '--from-head',
          f.fromHead,
        ],
        [
          'start',
          '--abandon',
          '--run-id',
          NEW_RUN_ID,
          '--attempt-id',
          NEW_ATTEMPT_ID,
          '--from-branch',
          f.fromBranch,
          '--from-head',
          f.fromHead,
          '--handover',
          f.handoverPath,
        ],
        [
          'start',
          '--brief-request',
          f.briefPath,
          '--tier',
          '2',
          '--from-branch',
          f.fromBranch,
          '--from-head',
          f.fromHead,
          '--handover=',
        ],
      ];
      for (const args of partialCases) {
        const result = await f.runStart(args);
        expect(result.code, args.join(' ')).toBe(2);
        expect(result.err.join('')).toContain('conductor start');
        await expectZeroHeldAndNoRun(f.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
      }
    },
    30_000,
  );

  it(
    'refuses missing, symlinked, empty, and oversized handover files without echoing paths',
    async () => {
      const f = await fixture({ salvageResume: true });
      const missing = join(f.root, 'missing-handover.md');
      const target = join(f.root, 'target-handover.md');
      writeFileSync(target, '# Handover\n\nContinue.\n', 'utf8');
      const link = join(f.root, 'linked-handover.md');
      symlinkSync(target, link);
      const empty = join(f.root, 'empty-handover.md');
      writeFileSync(empty, '', 'utf8');
      const oversized = join(f.root, 'oversized-handover.md');
      writeFileSync(oversized, 'a'.repeat(MAX_HANDOVER_BRIEF_BYTES + 1), 'utf8');
      const cases = [
        { path: missing, echo: [missing] },
        { path: link, echo: [link] },
        { path: empty, echo: [empty] },
        { path: oversized, echo: [oversized] },
      ];
      for (const { path, echo } of cases) {
        const result = await f.runStart(f.resumeArgs({ handover: path }));
        expect(result.code, path).toBe(1);
        expect(parseDocument(result.out)).toEqual({
          outcome: 'refused',
          reason: 'handover-unreadable',
        });
        for (const value of echo) {
          expect(result.text).not.toContain(value);
        }
        await expectZeroHeldAndNoRun(f.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
      }
    },
    30_000,
  );

  it(
    'refuses a FIFO handover path without blocking or echoing the path',
    async () => {
      const f = await fixture({ salvageResume: true });
      const fifo = join(f.root, 'handover.fifo');
      execFileSync('mkfifo', [fifo]);
      const built = pathToFileURL(
        fileURLToPath(new URL('../../dist/conductor.js', import.meta.url)),
      ).href;
      const code =
        `const { readHandoverFile } = await import(${JSON.stringify(built)});` +
        `process.stdout.write(JSON.stringify(readHandoverFile(${JSON.stringify(fifo)})));`;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        timeout: 20_000,
        encoding: 'utf8',
      });
      expect(child.error, child.stderr).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ status: 'unreadable' });

      const startedAt = Date.now();
      const result = await f.runStart(f.resumeArgs({ handover: fifo }));
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(result.code).toBe(1);
      expect(parseDocument(result.out)).toEqual({
        outcome: 'refused',
        reason: 'handover-unreadable',
      });
      expect(result.text).not.toContain(fifo);
      await expectZeroHeldAndNoRun(f.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
    },
    30_000,
  );

  it(
    'refuses secret-shaped handover files with codes only',
    async () => {
      const f = await fixture({ salvageResume: true });
      const secret = ['sk', 'x'.repeat(24)].join('-');
      const secretPath = join(f.root, 'secret-handover.md');
      writeFileSync(secretPath, `# Handover\n\n${secret}\n`, 'utf8');
      const result = await f.runStart(f.resumeArgs({ handover: secretPath }));
      expect(result.code).toBe(1);
      expect(parseDocument(result.out)).toEqual({
        outcome: 'refused',
        reason: 'handover-secret-shaped',
      });
      expect(result.text).not.toContain(secret);
      expect(result.text).not.toContain(secretPath);
      await expectZeroHeldAndNoRun(f.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
    },
    30_000,
  );

  it(
    'refuses dirty worktree and moved head with zero held reservations',
    async () => {
      const dirty = await fixture({ salvageResume: true });
      const oldWorktree = join(dirty.worktreeRoot, 'old-worktree');
      git(['worktree', 'add', oldWorktree, dirty.fromBranch], dirty.clone);
      writeFileSync(join(oldWorktree, 'packages', 'example', 'README.md'), '# dirty\n', 'utf8');
      const dirtyResult = await dirty.runStart(dirty.resumeArgs());
      expect(dirtyResult.code, dirtyResult.text).toBe(1);
      expect(parseDocument(dirtyResult.out)).toEqual({
        outcome: 'refused',
        reason: 'worktree-dirty',
      });
      await expectZeroHeldAndNoRun(dirty.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);

      const moved = await fixture({ salvageResume: true });
      git(['checkout', moved.fromBranch], moved.clone);
      writeFileSync(join(moved.clone, 'packages', 'example', 'later.txt'), 'moved\n', 'utf8');
      git(['add', '-A'], moved.clone);
      git(['commit', '-m', 'later commit'], moved.clone);
      git(['checkout', 'main'], moved.clone);
      expect(git(['rev-parse', 'HEAD'], moved.clone)).not.toBe(moved.fromHead);
      const movedResult = await moved.runStart(moved.resumeArgs());
      expect(movedResult.code, movedResult.text).toBe(1);
      expect(parseDocument(movedResult.out)).toEqual({
        outcome: 'refused',
        reason: 'head-mismatch',
      });
      await expectZeroHeldAndNoRun(moved.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
    },
    30_000,
  );

  it(
    'refuses branch-held for a live run and branch-not-conductor for a non-fleet branch',
    async () => {
      const branchHeld = await fixture({ salvageResume: true, withSecondWorkOrder: true });
      const live = await branchHeld.runtime.conductor.laneRunRepository.create(
        runRecordOf({
          runId: LIVE_RUN_ID,
          workOrderId: WO_SECOND_ID,
          branchName: branchHeld.fromBranch,
          baseBranch: 'main',
        }),
      );
      expect(live.outcome).toBe('saved');
      const liveEntry = laneRunConductEntry(
        '01JB0000000000000000000002',
        LIVE_RUN_ID,
        'fixing',
        NOW,
      );
      expect((await branchHeld.runtime.conductor.laneRunJournal.append(liveEntry)).outcome).toBe(
        'appended',
      );
      const heldResult = await branchHeld.runStart(branchHeld.resumeArgs());
      expect(heldResult.code, heldResult.text).toBe(1);
      expect(parseDocument(heldResult.out)).toEqual({ outcome: 'refused', reason: 'branch-held' });
      await expectZeroHeldAndNoRun(branchHeld.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);

      const sameOrder = await fixture({ salvageResume: true });
      const active = await sameOrder.runtime.conductor.laneRunRepository.create(
        runRecordOf({
          runId: LIVE_RUN_ID,
          workOrderId: WO_ID,
          branchName: sameOrder.fromBranch,
          baseBranch: 'main',
        }),
      );
      expect(active.outcome).toBe('saved');
      const activeEntry = laneRunConductEntry(
        '01JB0000000000000000000003',
        LIVE_RUN_ID,
        'fixing',
        NOW,
      );
      expect((await sameOrder.runtime.conductor.laneRunJournal.append(activeEntry)).outcome).toBe(
        'appended',
      );
      const activeResult = await sameOrder.runStart(sameOrder.resumeArgs());
      expect(activeResult.code, activeResult.text).toBe(1);
      expect(parseDocument(activeResult.out)).toEqual({
        outcome: 'refused',
        reason: 'run-active-for-work-order',
      });
      await expectZeroHeldAndNoRun(sameOrder.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);

      const nonFleet = await fixture({ salvageResume: true });
      const notConductor = await nonFleet.runStart(
        nonFleet.resumeArgs({ branch: 'feature/topic-one' }),
      );
      expect(notConductor.code, notConductor.text).toBe(1);
      expect(parseDocument(notConductor.out)).toEqual({
        outcome: 'refused',
        reason: 'branch-not-conductor',
      });
      await expectZeroHeldAndNoRun(nonFleet.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
    },
    30_000,
  );

  it(
    'refuses missing or wrongly typed brief request fields and reserved keys as usage errors',
    async () => {
      const f = await fixture({ salvageResume: true });
      const valid = briefRequestOf({ repository: f.origin, baseCommit: f.baseCommit });
      const missing = { ...valid };
      delete (missing as Record<string, unknown>).workOrderId;
      const wrongType = { ...valid, workOrderId: 7 };
      const nullField = { ...valid, workOrderId: null };
      const arrayLike = { ...valid, ownedPaths: { 0: 'packages/example', length: 1 } };
      const unknown = { ...valid, unexpected: true };
      const payloads: readonly string[] = [
        JSON.stringify(missing),
        JSON.stringify(wrongType),
        JSON.stringify(nullField),
        JSON.stringify(arrayLike),
        JSON.stringify(unknown),
        `{"__proto__":{"polluted":true},${JSON.stringify(valid).slice(1)}`,
        `{"constructor":{"polluted":true},${JSON.stringify(valid).slice(1)}`,
      ];
      for (const [index, payload] of payloads.entries()) {
        const briefPath = join(f.root, `bad-brief-${index}.json`);
        writeFileSync(briefPath, payload, 'utf8');
        const result = await f.runStart(f.resumeArgs({ brief: briefPath }));
        expect(result.code, payload).toBe(2);
        expect(result.err.join('')).toContain('--brief-request');
        await expectZeroHeldAndNoRun(f.runtime, NEW_ATTEMPT_ID, NEW_RUN_ID);
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    },
    30_000,
  );
});
