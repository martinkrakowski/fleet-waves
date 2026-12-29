/**
 * `conductor start` salvage-resume flags through the real composition: the
 * live driver, the real git workspace adapter over a temporary bare origin and
 * clone, and the real file-backed state stores.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import {
  LaneRun,
  laneRunConductEntry,
  laneRunJournalState,
  MAX_HANDOVER_BRIEF_BYTES,
  type StartLaneRunResult,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { CONDUCTOR_HELP, conductorCommand, readHandoverFile } from '../conductor.js';
import { buildLiveConductorDriver, type ConductorDriver } from '../conductor-wiring.js';
import { seedProfile } from './capability-grant-fixture.js';

/** Runs once, straight after the next size check of an opened file. */
const hooks = vi.hoisted(() => ({ afterSizeCheck: null as (() => void) | null }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const fstatSync = (fd: number) => {
    const stats = real.fstatSync(fd);
    const hook = hooks.afterSizeCheck;
    hooks.afterSizeCheck = null;
    hook?.();
    return stats;
  };
  return { ...real, fstatSync };
});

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
const CAPABILITIES = {
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  filesystemScope: 'scoped-worktree',
} as const;

// Every fixture is a real git repository.
vi.setConfig({ testTimeout: 30_000 });

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function installationOf(worktreeRoot: string, salvageResume: boolean | 'absent'): FleetInstallation {
  const conductor = { enabled: true, ...(salvageResume === 'absent' ? {} : { salvageResume }) };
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
          capabilities: CAPABILITIES,
          maxLanes: 2,
        },
      },
    },
    forge: { mode: 'none' },
    policy: { conductor },
  } as unknown as FleetInstallation;
}

/** Store a run of the order on the branch, with one journal entry in the given state. */
async function seedRun(
  runtime: FleetCliRuntime,
  run: { readonly runId: string; readonly workOrderId: string; readonly branchName: string },
  entryId: string,
  state: 'stopped' | 'fixing',
) {
  const record = LaneRun.create({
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
    baseBranch: 'main',
    ...run,
  });
  if (!record.success) {
    throw new Error('fixture run record must be valid');
  }
  expect((await runtime.conductor.laneRunRepository.create(record.value.toRecord())).outcome).toBe('saved');
  const entry = laneRunConductEntry(entryId, run.runId, state, NOW);
  expect((await runtime.conductor.laneRunJournal.append(entry)).outcome).toBe('appended');
}

function briefRequestOf(repository: string, baseCommit: string): Record<string, unknown> {
  return {
    workOrderId: WO_ID,
    projectId: PROJECT_ID,
    taskId: 'task-resume-1',
    laneId: 'lane-resume-1',
    repository,
    baseCommit,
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

async function fixture(salvageResume: boolean | 'absent' = true) {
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
    installation: installationOf(worktreeRoot, salvageResume),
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
    runnerCapabilities: CAPABILITIES,
    clones: { local: { path: clone, worktreeRoot } },
  });
  expect(profile.outcome).toBe('registered');
  for (const [workOrderId, name] of [[WO_ID, 'example'], [WO_SECOND_ID, 'second']] as const) {
    const suffix = workOrderId.slice('wo-'.length);
    const registered = await runtime.execution.registerWorkOrder.execute({
      workOrderId,
      projectId: PROJECT_ID,
      taskId: `task-${suffix}`,
      laneId: `lane-${suffix}`,
      repository: origin,
      baseCommit,
      policyRevision: POLICY_REVISION,
      ownedPaths: [`packages/${name}`],
    });
    expect(registered.outcome).toBe('registered');
  }
  await seedRun(
    runtime, { runId: OLD_RUN_ID, workOrderId: WO_ID, branchName: fromBranch }, '01JB0000000000000000000001', 'stopped',
  );

  const briefPath = join(root, 'brief-request.json');
  writeFileSync(briefPath, JSON.stringify(briefRequestOf(origin, baseCommit)), 'utf8');
  const handoverPath = join(root, 'handover.md');
  writeFileSync(handoverPath, '# Handover\n\nContinue from the failed gate.\n', 'utf8');

  const runStart = async (args: readonly string[], buildDriver?: () => ConductorDriver) => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (text: string) => void out.push(text), stderr: (text: string) => void err.push(text) };
    const code = await conductorCommand(args, io, runtime, {
      now: () => NOW,
      stateDir,
      ...(buildDriver === undefined ? {} : { buildDriver }),
    });
    return { code, out, err, text: [...out, ...err].join('') };
  };

  const startArgs = (brief = briefPath) => [
    'start', '--brief-request', brief, '--tier', '2', '--run-id', NEW_RUN_ID, '--attempt-id', NEW_ATTEMPT_ID,
  ];
  const resumeArgs = (
    overrides: { readonly brief?: string; readonly branch?: string; readonly handover?: string } = {},
  ) => [
    ...startArgs(overrides.brief),
    '--from-branch', overrides.branch ?? fromBranch,
    '--from-head', fromHead,
    '--handover', overrides.handover ?? handoverPath,
  ];

  return {
    root, stateDir, worktreeRoot, origin, clone, baseCommit, fromBranch, fromHead, runtime, handoverPath,
    runStart, startArgs, resumeArgs,
  };
}

function parseDocument(lines: readonly string[]): Record<string, unknown> {
  const jsonLine = lines.find((line) => line.startsWith('{'));
  expect(jsonLine).toBeDefined();
  return JSON.parse(jsonLine!) as Record<string, unknown>;
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The resume is refused with this code alone, names none of the hidden texts, holds no slot and records no run. */
async function expectRefused(
  f: Fixture,
  reason: string,
  overrides: Parameters<Fixture['resumeArgs']>[0] = {},
  hidden: readonly string[] = [],
) {
  const result = await f.runStart(f.resumeArgs(overrides));
  expect(result.code, result.text).toBe(1);
  expect(parseDocument(result.out), JSON.stringify(overrides)).toEqual({ outcome: 'refused', reason });
  for (const text of hidden) {
    expect(result.text).not.toContain(text);
  }
  expect(await f.runtime.execution.executionJournal.listActiveReservations()).toEqual([]);
  expect(await f.runtime.conductor.laneRunRepository.get(NEW_RUN_ID)).toBeNull();
}

const expectHandoverUnreadable = (f: Fixture, handover: string) =>
  expectRefused(f, 'handover-unreadable', { handover }, [handover]);

/** Usage errors come before the driver is built. */
const noDriver = (): ConductorDriver => {
  throw new Error('a usage error must not build the driver');
};

describe('conductor start salvage resume', () => {
  it('refuses salvage resume when policy.conductor.salvageResume is absent or false', async () => {
    for (const off of ['absent', false] as const) {
      const f = await fixture(off);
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
      const expectNothingWritten = async () => {
        expect(await f.runtime.execution.executionJournal.listActiveReservations()).toEqual(before);
        expect(await f.runtime.conductor.laneRunRepository.get(NEW_RUN_ID)).toBeNull();
        expect(await f.runtime.coordination.attentionItemRepository.list({ projectId: PROJECT_ID })).toEqual([]);
      };
      // Missing files show that nothing is read, valid ones that nothing is written.
      const missing = { brief: join(f.root, 'missing-brief.json'), handover: join(f.root, 'missing-handover.md') };
      for (const files of [missing, {}]) {
        expect(await f.runStart(f.resumeArgs(files))).toMatchObject({
          code: 1, out: ['{"outcome":"refused","reason":"invalid-request"}\n'], err: [],
        });
        await expectNothingWritten();
      }

      // The command's own check hides the wiring, so the wired use case is asked directly.
      const driver = buildLiveConductorDriver(f.runtime, { maxActiveRuns: 1, stateDir: f.stateDir });
      const direct = await driver.start!.startLaneRun({
        runId: NEW_RUN_ID,
        attemptId: NEW_ATTEMPT_ID,
        tier: 2,
        runPolicyRevision: driver.runPolicyRevision,
        brief: briefRequestOf(f.origin, f.baseCommit),
        nowIso: NOW,
        resume: { fromBranch: f.fromBranch, fromHead: f.fromHead, handover: { status: 'read', markdown: '# Notes\n' } },
      } as never);
      expect(direct).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      await expectNothingWritten();
    }

    // Positive control: the same wired call passes the switch gate when the policy enables salvage resume.
    const enabled = await fixture(true);
    const enabledDriver = buildLiveConductorDriver(enabled.runtime, { maxActiveRuns: 1, stateDir: enabled.stateDir });
    const passed = await enabledDriver.start!.startLaneRun({
      runId: NEW_RUN_ID,
      attemptId: NEW_ATTEMPT_ID,
      tier: 2,
      runPolicyRevision: enabledDriver.runPolicyRevision,
      brief: briefRequestOf(enabled.origin, enabled.baseCommit),
      nowIso: NOW,
      resume: { fromBranch: enabled.fromBranch, fromHead: enabled.fromHead, handover: { status: 'read', markdown: '# Notes\n' } },
    } as never);
    expect(passed).toMatchObject({ outcome: 'started', runId: NEW_RUN_ID, attemptId: NEW_ATTEMPT_ID });
  });

  it('starts a salvage run from a stopped run branch at exact head in a real git repo', async () => {
    const f = await fixture();
    const result = await f.runStart(f.resumeArgs());
    expect(result.code, result.text).toBe(0);
    const document = parseDocument(result.out);
    expect(document).toMatchObject({ outcome: 'started', runId: NEW_RUN_ID, attemptId: NEW_ATTEMPT_ID });
    expect(await f.runtime.conductor.laneRunRepository.get(NEW_RUN_ID)).toMatchObject({
      branchName: f.fromBranch,
      resumedFromRunId: OLD_RUN_ID,
    });
    const stoppedEntries = await f.runtime.conductor.laneRunJournal.listForRun(OLD_RUN_ID);
    expect(laneRunJournalState(stoppedEntries, OLD_RUN_ID)).toBe('stopped');
    const worktreePath = String(document.worktreePath);
    expect(git(['rev-parse', 'HEAD'], worktreePath)).toBe(f.fromHead);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)).toBe(f.fromBranch);
    expect(git(['branch', '--list', '--format=%(refname:short)', 'fleet/*'], f.clone)).toBe(f.fromBranch);
    expect(git(['rev-parse', '--verify', `refs/heads/${f.fromBranch}`], f.clone)).toBe(f.fromHead);
    const attempt = await f.runtime.execution.attemptRepository.findAttemptById(NEW_ATTEMPT_ID);
    expect(attempt).toMatchObject({ kind: 'fix', fixNumber: 1, resumedFromHead: f.fromHead });
    expect(await f.runtime.execution.executionJournal.listActiveReservations()).toMatchObject([
      { attemptId: NEW_ATTEMPT_ID },
    ]);
  });

  it('exits 2 on partial resume flags or combining --abandon with resume flags', async () => {
    const f = await fixture();
    const flags = [['--from-branch', f.fromBranch], ['--from-head', f.fromHead], ['--handover', f.handoverPath]];
    const subsets = [[0], [1], [2], [0, 1], [0, 2], [1, 2]].map((picked) => picked.flatMap((index) => flags[index]!));
    const cases = [
      ...subsets.map((given) => ({
        args: [...f.startArgs(), ...given],
        message: 'conductor start needs --from-branch, --from-head and --handover together',
      })),
      ...[...subsets, flags.flat()].map((given) => ({
        args: ['start', '--abandon', '--run-id', NEW_RUN_ID, '--attempt-id', NEW_ATTEMPT_ID, ...given],
        message: 'conductor start --abandon takes no --from-branch, --from-head or --handover',
      })),
    ];
    for (const { args, message } of cases) {
      expect(await f.runStart(args, noDriver), args.join(' ')).toMatchObject({
        code: 2, out: [], err: [`${message}\n${CONDUCTOR_HELP}\n`],
      });
    }
  });

  it('exits 2 on a repeated, empty, valueless or unknown resume flag', async () => {
    const f = await fixture();
    const cases: (readonly [readonly string[], string])[] = [
      [['--from-brunch', 'x'], 'Unknown conductor start flag: --from-brunch'],
      [['--constructor', 'x'], 'Unknown conductor start flag: --constructor'],
      [['--__proto__=x'], 'Unknown conductor start flag: --__proto__=x'],
    ];
    for (const flag of ['--from-branch', '--from-head', '--handover']) {
      cases.push(
        [[flag, 'one', `${flag}=two`], `Repeated flag: ${flag}`],
        [[`${flag}=`], `${flag} requires a value`],
        [[flag, ''], `${flag} requires a value`],
        [[flag], `${flag} requires a value`],
        [[flag, '--tier'], `${flag} requires a value`],
      );
    }
    for (const [given, message] of cases) {
      expect(await f.runStart([...f.startArgs(), ...given], noDriver), given.join(' ')).toMatchObject({
        code: 2, out: [], err: [`${message}\n${CONDUCTOR_HELP}\n`],
      });
    }
  });

  it('refuses missing, symlinked, empty, and oversized handover files without echoing paths', async () => {
    const f = await fixture();
    const link = join(f.root, 'linked-handover.md');
    symlinkSync(f.handoverPath, link);
    const empty = join(f.root, 'empty-handover.md');
    writeFileSync(empty, '');
    const oversized = join(f.root, 'oversized-handover.md');
    writeFileSync(oversized, 'a'.repeat(MAX_HANDOVER_BRIEF_BYTES + 1));
    for (const path of [join(f.root, 'missing-handover.md'), link, empty, oversized]) {
      await expectHandoverUnreadable(f, path);
    }
  });

  it('refuses a directory and invalid UTF-8 as a handover without echoing paths', async () => {
    const f = await fixture();
    const directory = join(f.root, 'handover-directory');
    mkdirSync(directory);
    const invalid = join(f.root, 'invalid-handover.md');
    writeFileSync(invalid, Buffer.from([0x23, 0x20, 0xc3, 0x28, 0x0a]));
    await expectHandoverUnreadable(f, directory);
    await expectHandoverUnreadable(f, invalid);
  });

  it('reads a handover of exactly the size limit and refuses one that grows past it after the size check', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-v2-handover-'));
    dirs.push(root);
    const path = join(root, 'handover.md');
    const markdown = 'a'.repeat(MAX_HANDOVER_BRIEF_BYTES);
    writeFileSync(path, markdown);
    expect(readHandoverFile(path)).toEqual({ status: 'read', markdown });
    hooks.afterSizeCheck = () => appendFileSync(path, 'b');
    expect(readHandoverFile(path)).toEqual({ status: 'unreadable' });
    expect(hooks.afterSizeCheck).toBeNull();
  });

  it('refuses a FIFO handover path without blocking or echoing the path', async () => {
    const f = await fixture();
    const fifo = join(f.root, 'handover.fifo');
    execFileSync('mkfifo', [fifo]);
    // The reader opens with O_NOFOLLOW | O_NONBLOCK, so a FIFO answers immediately
    // from source without importing a built artifact (the 30s test timeout is the guard).
    expect(readHandoverFile(fifo)).toEqual({ status: 'unreadable' });
    await expectHandoverUnreadable(f, fifo);
  });

  it('passes the resume on and repeats its three flags in the retry line, secret-shaped values as placeholders', async () => {
    const f = await fixture();
    const live = buildLiveConductorDriver(f.runtime, { maxActiveRuns: 1, stateDir: f.stateDir });
    const requests: unknown[] = [];
    const incomplete: StartLaneRunResult = {
      outcome: 'incomplete', runId: NEW_RUN_ID, attemptId: NEW_ATTEMPT_ID, step: 'brief', reason: 'brief-rejected',
    };
    const driver = (): ConductorDriver => ({
      ...live,
      start: {
        startLaneRun: async (request) => {
          requests.push(request);
          return incomplete;
        },
        abandonStart: async () => {
          throw new Error('no abandon is scripted');
        },
      },
    });
    const base = `conductor ${f.startArgs().join(' ')}`;
    const plain = await f.runStart(f.resumeArgs(), driver);
    expect(plain.code).toBe(1);
    expect(parseDocument(plain.out).retry).toBe(
      `${base} --from-branch ${f.fromBranch} --from-head ${f.fromHead} --handover ${f.handoverPath}`,
    );
    expect(requests[0]).toMatchObject({
      resume: {
        fromBranch: f.fromBranch,
        fromHead: f.fromHead,
        handover: { status: 'read', markdown: '# Handover\n\nContinue from the failed gate.\n' },
      },
    });

    const secret = ['sk', 'x'.repeat(24)].join('-');
    const hidden = await f.runStart(
      [...f.startArgs(), `--from-branch=${secret}`, `--from-head=${secret}`, `--handover=${secret}`],
      driver,
    );
    expect(parseDocument(hidden.out).retry).toBe(
      `${base} --from-branch <from-branch> --from-head <from-head> --handover <handover>`,
    );
    expect(hidden.text).not.toContain(secret);

    const normal = await f.runStart(f.startArgs(), driver);
    expect(parseDocument(normal.out).retry).toBe(base);
    expect(requests[2]).not.toHaveProperty('resume');
  });

  it('refuses secret-shaped handover files with codes only', async () => {
    const f = await fixture();
    const secret = ['sk', 'x'.repeat(24)].join('-');
    const secretPath = join(f.root, 'secret-handover.md');
    writeFileSync(secretPath, `# Handover\n\n${secret}\n`, 'utf8');
    await expectRefused(f, 'handover-secret-shaped', { handover: secretPath }, [secret, secretPath]);
  });

  it('refuses dirty worktree and moved head with zero held reservations', async () => {
    const dirty = await fixture();
    const oldWorktree = join(dirty.worktreeRoot, 'old-worktree');
    git(['worktree', 'add', oldWorktree, dirty.fromBranch], dirty.clone);
    writeFileSync(join(oldWorktree, 'packages', 'example', 'README.md'), '# dirty\n', 'utf8');
    await expectRefused(dirty, 'worktree-dirty');

    const moved = await fixture();
    git(['checkout', moved.fromBranch], moved.clone);
    writeFileSync(join(moved.clone, 'packages', 'example', 'later.txt'), 'moved\n', 'utf8');
    git(['add', '-A'], moved.clone);
    git(['commit', '-m', 'later commit'], moved.clone);
    git(['checkout', 'main'], moved.clone);
    await expectRefused(moved, 'head-mismatch');
  });

  it('refuses branch-held for a live run and branch-not-conductor for a non-fleet branch', async () => {
    const f = await fixture();
    await expectRefused(f, 'branch-not-conductor', { branch: 'feature/topic-one' });
    await seedRun(
      f.runtime, { runId: LIVE_RUN_ID, workOrderId: WO_SECOND_ID, branchName: f.fromBranch }, '01JB0000000000000000000002', 'fixing',
    );
    await expectRefused(f, 'branch-held');
  });
});
