// EX-2b: `conductor reap --worktrees` — operator-opt-in removal of finished
// lanes' clean worktrees (branches kept). The flags are strict: --worktrees
// is required, --yes is required unless --dry-run is given, and a durable
// state directory is required like the other record-only commands.
// C2' adds --force-unsealed and the real-git end-to-end removal tests.
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';

import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  ActionAuthorizationAdapter,
  AttemptArtifactAdapter,
  LaneRun,
  laneRunConductEntry,
  LocalExecutor,
  ReapLaneWorktreesUseCase,
  consumptionId,
  unsealedWorktreeRemovalActionId,
  unsealedWorktreeRemovalScope,
  sha256HexDigest,
  unsealedRemovalRequestDigest,
  WorkspaceAdapter,
  type LaneRunRecord,
  type SubprocessRunner,
} from '@fleet/work-execution';
import type { FleetInstallation } from '@fleet/installation';
import { canonicalDecisionBytes } from '@fleet/operator-coordination';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { unsealedWorktreeRemovalAuthorizer } from '../composition/conductor.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import { seedProfile } from './capability-grant-fixture.js';

const RUN_ID = 'run-01JB000000000000000000000A';
const NOW = '2026-10-31T00:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const RECORDED_HOST = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: null,
  model: null,
  variant: null,
};

const tempStateDirs: string[] = [];

afterAll(() => {
  for (const dir of tempStateDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempStateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-v2-conductor-reap-'));
  tempStateDirs.push(dir);
  return dir;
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

/** Run one conductor invocation; `stateDir` null runs with no durable state directory. */
async function runConductor(
  runtime: FleetCliRuntime,
  args: readonly string[],
  stateDir: string | null = '/state-dir-example',
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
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
    stateDir === null ? { now: () => NOW } : { now: () => NOW, stateDir },
  );
  return { code, stdout: io.outLines, stderr: io.errLines };
}

async function registerProfile(runtime: FleetCliRuntime): Promise<void> {
  const result = await seedProfile(runtime, {
    projectId: 'example-project',
    displayName: 'Example Project',
    repository: 'https://example.com/example.git',
    designatedDispatcherHost: 'orchestrator-host',
    policyRevision: 'pol-1',
    maxConcurrentLanes: 2,
    runnerCapabilities: { networkEgressRestricted: true },
    clones: { 'lane-host': { path: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees' } },
  });
  expect(result.outcome).toBe('registered');
}

/** One merged run: merged journal, merged work order, one collected attempt on a recorded host. */
async function seedMergedRun(runtime: FleetCliRuntime): Promise<void> {
  await registerProfile(runtime);
  await runtime.execution.workOrderRepository.saveWorkOrder({
    id: 'wo-example-1',
    projectId: 'example-project',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'https://example.com/example.git',
    baseCommit: COMMIT,
    ownedPaths: ['packages/example'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    state: 'merged',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
  });
  await runtime.execution.attemptRepository.saveAttempt({
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/srv/fleet/worktrees/wt1',
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: RECORDED_HOST,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  });
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-example-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'pol-1',
    branchName: `fleet/${RUN_ID}`,
  });
  expect(created.success).toBe(true);
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  const record: LaneRunRecord = created.value.toRecord();
  expect(await runtime.conductor.laneRunRepository.create(record)).toMatchObject({ outcome: 'saved' });
  expect(
    await runtime.conductor.laneRunJournal.append(
      laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'merged', NOW),
    ),
  ).toMatchObject({ outcome: 'appended' });
}

const execGit = (args: readonly string[], cwd: string) =>
  promisify(execFile)('git', ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', ...args], { cwd });

function createOwnerKeyPair(): { publicKeyBase64: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw32 = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { publicKeyBase64: raw32.toString('base64'), privateKey };
}

function signDecision(
  fields: {
    requestId: string;
    projectId: string;
    actionScope: string;
    expectedHeadSha: string | null;
    decisionRevision: string | null;
    grantId: string | null;
    state: string;
  },
  privateKey: KeyObject,
): string {
  return sign(null, canonicalDecisionBytes(fields), privateKey).toString('base64');
}

/** A valid Ed25519-signed one-way owner decision scoped to attempt-example-1's worktree and head. */
async function seedSignedOwnerApproval(s: {
  runtime: FleetCliRuntime;
  worktreePath: string;
  head: string;
  privateKey: KeyObject;
  stateDir: string;
}): Promise<void> {
  const actionScope = unsealedWorktreeRemovalScope('attempt-example-1', sha256HexDigest(s.worktreePath));
  const requested = await s.runtime.coordination.requestScopedDecision.requestScopedDecision({
    requestId: 'req-unsealed-1',
    projectId: 'example-project',
    kind: 'action-decision',
    actionScope,
    expectedHeadSha: s.head,
    proposalDigest: 'd'.repeat(64),
    policyRevision: 'pol-1',
    attemptId: 'attempt-example-1',
  });
  expect(requested.outcome).toBe('requested');
  const asked = await s.runtime.coordination.askOwnerQuestion.askOwnerQuestion({
    questionId: 'oq-unsealed-1',
    askedBy: 'conductor',
    title: 'Remove the unsealed worktree?',
    body: 'The artifacts were never sealed.',
    options: [
      { id: 'accept', label: 'Remove', consequence: 'The worktree directory is removed; the branch is kept.' },
      { id: 'reject', label: 'Keep', consequence: 'Nothing is removed.' },
    ],
    recommendation: { optionId: 'reject', because: 'Destructive without a sealed manifest.' },
    doorKind: 'one-way',
    linkedRequestId: 'req-unsealed-1',
  });
  expect(asked.outcome).toBe('asked');
  const signature = signDecision(
    {
      requestId: 'req-unsealed-1',
      projectId: 'example-project',
      actionScope,
      expectedHeadSha: s.head,
      decisionRevision: 'rev-1',
      grantId: 'grant-1',
      state: 'approved',
    },
    s.privateKey,
  );
  const decisionsDir = path.join(s.stateDir, 'decisions');
  await fs.mkdir(decisionsDir, { recursive: true });
  await fs.writeFile(
    path.join(decisionsDir, 'req-unsealed-1.json'),
    JSON.stringify({ state: 'approved', decisionRevision: 'rev-1', grantId: 'grant-1', signature }),
    'utf8',
  );
}

describe('conductor reap --worktrees (EX-2b)', () => {
  it('requires --worktrees', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    const result = await runConductor(runtime, ['reap']);
    expect(result.code).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join('')).toContain('requires --worktrees');
  });

  it('requires --yes without --dry-run, and calls nothing', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    // A real candidate exists, so a removal attempted before the refusal would be observable.
    await seedMergedRun(runtime);
    const reap = vi.spyOn(runtime.conductor.reapLaneWorktrees, 'reapLaneWorktrees');
    const result = await runConductor(runtime, ['reap', '--worktrees']);
    expect(result.code).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join('')).toContain('--yes');
    expect(reap).not.toHaveBeenCalled();
  });

  it('rejects an unknown flag and a positional', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    for (const args of [
      ['reap', '--worktrees', '--force'],
      ['reap', '--worktrees', '--yes', 'run-01JB000000000000000000000A'],
    ]) {
      const result = await runConductor(runtime, args);
      expect(result.code).toBe(2);
      expect(result.stdout).toEqual([]);
    }
  });

  it('needs a durable state directory like the other record-only commands', async () => {
    const runtime = createFleetCliRuntime();
    const result = await runConductor(runtime, ['reap', '--worktrees', '--yes'], null);
    expect(result.code).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join('')).toContain('needs a durable state directory');
  });

  it('--dry-run lists the candidate, removes nothing and exits 0', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    await seedMergedRun(runtime);
    // A dry run now runs the real read-only checks, so the candidate must be one a real run would remove:
    // a clean, idle worktree on the run's branch, answered by a fake workspace and runner.
    const deps = (runtime.conductor.reapLaneWorktrees as unknown as { deps: Record<string, unknown> }).deps;
    const removeWorktree = vi.fn();
    deps['workspace'] = {
      inspectWorktreeForRemoval: async () => ({
        outcome: 'inspected',
        facts: {
          path: '/srv/fleet/worktrees/wt1',
          head: COMMIT,
          branch: `fleet/${RUN_ID}`,
          detached: false,
          headOnDefault: true,
          status: { tracked: 0, untracked: 0, unmerged: 0 },
          locked: false,
          inProgressOperations: [],
          processInside: false,
          lastActivity: { iso: NOW, unknown: false },
          sizeBytes: 1,
        },
      }),
      archiveWorktreeHead: async () => ({ outcome: 'published' }),
      removeWorktree,
    };
    deps['runnerForAttempt'] = {
      runnerForAttempt: () => ({ ok: true, runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } }),
    };
    const result = await runConductor(runtime, ['reap', '--worktrees', '--dry-run']);
    expect(result.code).toBe(0);
    expect(result.stdout).toHaveLength(1);
    const doc = JSON.parse(result.stdout[0]!) as {
      outcome: string;
      dryRun: boolean;
      removed: { runId: string; branchTip: string | null }[];
      alreadyRemoved: unknown[];
      refused: unknown[];
      skipped: unknown[];
    };
    expect(doc.outcome).toBe('reaped');
    expect(doc.dryRun).toBe(true);
    expect(doc.removed).toEqual([{ runId: RUN_ID, branchTip: null }]);
    expect(doc.alreadyRemoved).toEqual([]);
    expect(doc.refused).toEqual([]);
    expect(doc.skipped).toEqual([]);
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('--dry-run reports a candidate whose worktree cannot be inspected as refused, as a real run does, and exits 1', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    await seedMergedRun(runtime);
    const result = await runConductor(runtime, ['reap', '--worktrees', '--dry-run']);
    const doc = JSON.parse(result.stdout[0]!) as { removed: unknown[]; refused: { runId: string }[] };
    expect(doc.removed).toEqual([]);
    expect(doc.refused[0]!.runId).toBe(RUN_ID);
    expect(result.code).toBe(1);
  });

  it('--dry-run lists a non-terminal run as skipped', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    await seedMergedRun(runtime);
    // Move the run's conduct to a non-terminal state so it is not a candidate.
    expect(
      await runtime.conductor.laneRunJournal.append(
        laneRunConductEntry('01JB0000000000000000000002', RUN_ID, 'running', NOW),
      ),
    ).toMatchObject({ outcome: 'appended' });
    const result = await runConductor(runtime, ['reap', '--worktrees', '--dry-run']);
    expect(result.code).toBe(0);
    const doc = JSON.parse(result.stdout[0]!) as { removed: unknown[]; skipped: { runId: string; reason: string }[] };
    expect(doc.removed).toEqual([]);
    expect(doc.skipped).toEqual([{ runId: RUN_ID, reason: 'run-not-terminal' }]);
  });

  it('--yes attempts the removal and exits 1 when it is refused or unknown', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    await seedMergedRun(runtime);
    // The clone path does not exist and host 'lane-host' resolves to no
    // executor, so the removal is refused/unknown — never a silent pass.
    const result = await runConductor(runtime, ['reap', '--worktrees', '--yes']);
    expect(result.code).toBe(1);
    expect(result.stdout).toHaveLength(1);
    const doc = JSON.parse(result.stdout[0]!) as {
      outcome: string;
      removed: unknown[];
      refused: { runId: string; reason: string }[];
    };
    expect(doc.outcome).toBe('reaped');
    expect(doc.removed).toEqual([]);
    expect(doc.refused.length).toBeGreaterThan(0);
    expect(doc.refused[0]!.runId).toBe(RUN_ID);
  });

  it('--yes still runs the removal pass when the conductor halt and the kill-all halt are set', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    await seedMergedRun(runtime);
    expect((await runConductor(runtime, ['halt'])).code).toBe(0);
    vi.spyOn(runtime.conductor.killallHalt, 'read').mockResolvedValue({ state: 'halted' } as never);
    const reap = vi.spyOn(runtime.conductor.reapLaneWorktrees, 'reapLaneWorktrees').mockResolvedValue({
      outcome: 'reaped',
      dryRun: false,
      removed: [{ runId: RUN_ID, branchTip: COMMIT }],
      alreadyRemoved: [],
      refused: [],
      skipped: [],
      journalFailed: [],
    });
    const result = await runConductor(runtime, ['reap', '--worktrees', '--yes']);
    expect(result.code).toBe(0);
    expect(reap).toHaveBeenCalledTimes(1);
    const doc = JSON.parse(result.stdout[0]!) as { outcome: string; removed: unknown[] };
    expect(doc.outcome).toBe('reaped');
    expect(doc.removed).toHaveLength(1);
  });

  it('prints journalFailed and exits 1 when any journal append failed', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    await seedMergedRun(runtime);
    const reap = vi
      .spyOn(runtime.conductor.reapLaneWorktrees, 'reapLaneWorktrees')
      .mockResolvedValue({
        outcome: 'reaped',
        dryRun: false,
        removed: [{ runId: RUN_ID, branchTip: COMMIT }],
        alreadyRemoved: [],
        refused: [],
        skipped: [],
        journalFailed: [
          { runId: RUN_ID, attemptId: 'attempt-example-1', branchTip: COMMIT, reason: 'journal write failed' },
        ],
      });
    const result = await runConductor(runtime, ['reap', '--worktrees', '--yes']);
    expect(result.code).toBe(1);
    expect(result.stdout).toHaveLength(1);
    const doc = JSON.parse(result.stdout[0]!) as {
      journalFailed: { runId: string; attemptId: string; branchTip: string; reason: string }[];
    };
    expect(doc.journalFailed).toEqual([
      { runId: RUN_ID, attemptId: 'attempt-example-1', branchTip: COMMIT, reason: 'journal write failed' },
    ]);
    expect(reap).toHaveBeenCalledTimes(1);
  });

  it('help names reap', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    const result = await runConductor(runtime, ['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout.join('')).toContain('reap');
  });
});

// --- C2': --force-unsealed --------------------------------------------------

describe('conductor reap --force-unsealed (C2\')', () => {
  it('rejects --force-unsealed with --sessions and a duplicate --force-unsealed', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    const withSessions = await runConductor(runtime, ['reap', '--worktrees', '--sessions', '--force-unsealed']);
    expect(withSessions.code).toBe(2);
    expect(withSessions.stderr.join('')).toContain('applies only to --worktrees');
    // A secret-shaped or path-shaped unknown token is never echoed.
    const secretToken = `--gh${'p_'}${'x'.repeat(30)}`;
    const unknown = await runConductor(runtime, ['reap', '--worktrees', '--yes', secretToken]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr.join('')).not.toContain('ghp_');
    expect(unknown.stderr.join('')).not.toContain(secretToken);
    const duplicate = await runConductor(runtime, ['reap', '--worktrees', '--yes', '--force-unsealed', '--force-unsealed']);
    expect(duplicate.code).toBe(2);
    expect(duplicate.stderr.join('')).toContain('given more than once');
  });
});

describe('conductor reap --worktrees against real git (C2\')', { timeout: 60_000 }, () => {
  const tempRoots: string[] = [];
  const tempStateDirs2: string[] = [];

  afterAll(async () => {
    for (const dir of tempRoots) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    for (const dir of tempStateDirs2) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A real clone, a real linked worktree, and the reap rewired to real adapters. */
  async function setupReal(): Promise<{
    runtime: FleetCliRuntime;
    root: string;
    clonePath: string;
    worktreeRoot: string;
    worktreePath: string;
    head: string;
    privateKey: KeyObject;
  }> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-reap-e2e-'));
    tempRoots.push(root);
    const clonePath = path.join(root, 'clone');
    const worktreeRoot = path.join(root, 'worktrees');
    const worktreePath = path.join(worktreeRoot, 'wt1');
    await fs.mkdir(clonePath);
    await execGit(['init'], clonePath);
    await execGit(['config', 'user.name', 'Fleet Test'], clonePath);
    await execGit(['config', 'user.email', 'fleet-test@example.invalid'], clonePath);
    await fs.writeFile(path.join(clonePath, 'README.md'), '# fleet test\n', 'utf8');
    await execGit(['add', '.'], clonePath);
    await execGit(['commit', '-m', 'initial commit'], clonePath);
    const { stdout: headOut } = await execGit(['rev-parse', 'HEAD'], clonePath);
    const head = headOut.trim();
    await fs.mkdir(worktreeRoot);
    // The clone's default ref, as a fetched clone has it: the archive step compares against it.
    await execGit(['update-ref', 'refs/remotes/origin/main', head], clonePath);
    await execGit(['worktree', 'add', '-b', `fleet/${RUN_ID}`, worktreePath, head], clonePath);
    await fs.appendFile(path.join(clonePath, '.git', 'info', 'exclude'), '\n.lane/\n', 'utf8');

    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-v2-conductor-reap-e2e-'));
    tempStateDirs2.push(stateDir);
    const { publicKeyBase64, privateKey } = createOwnerKeyPair();
    const runtime = createFleetCliRuntime({ stateDir, ownerPublicKey: publicKeyBase64 });
    // The project profile points at the real clone and worktree root.
    const profile = await seedProfile(runtime, {
      projectId: 'example-project',
      displayName: 'Example Project',
      repository: 'https://example.com/example.git',
      designatedDispatcherHost: 'orchestrator-host',
      policyRevision: 'pol-1',
      maxConcurrentLanes: 2,
      runnerCapabilities: { networkEgressRestricted: true },
      clones: { 'lane-host': { path: clonePath, worktreeRoot } },
    });
    expect(profile.outcome).toBe('registered');
    // The merged run whose latest attempt recorded the real worktree path.
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'example-project',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/example.git',
      baseCommit: COMMIT,
      ownedPaths: ['packages/example'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'merged',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
      risk: 'standard',
    });
    await runtime.execution.attemptRepository.saveAttempt({
      id: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath,
      baseCommit: COMMIT,
      state: 'collected',
      outcome: null,
      briefDigest: 'b'.repeat(64),
      briefPackagePath: '.lane/brief-package',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      runner: RECORDED_HOST,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    const created = LaneRun.create({
      version: 1,
      runId: RUN_ID,
      workOrderId: 'wo-example-1',
      tier: 2,
      seatPlanRef: 'c'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null },
      round: 0,
      attemptIds: ['attempt-example-1'],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'pol-1',
      branchName: `fleet/${RUN_ID}`,
    });
    expect(created.success).toBe(true);
    if (!created.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    expect(
      await runtime.conductor.laneRunRepository.create(created.value.toRecord()),
    ).toMatchObject({ outcome: 'saved' });
    expect(
      await runtime.conductor.laneRunJournal.append(
        laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'merged', NOW),
      ),
    ).toMatchObject({ outcome: 'appended' });

    // Rewire the reap onto real adapters with a local executor: the recorded
    // host resolves to this machine's LocalExecutor, so the whole removal —
    // git list, status, manifest gate, `git worktree remove` — is real.
    const workspace = new WorkspaceAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }),
    });
    const attemptArtifact = new AttemptArtifactAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }),
    });
    const actionAuthorization = new ActionAuthorizationAdapter({
      authorizeUnsealedWorktreeRemoval: unsealedWorktreeRemovalAuthorizer({
        coordination: runtime.coordination,
        coordinationRequestRepository: runtime.coordination.coordinationRequestRepository,
      }),
    });
    (runtime.conductor as { reapLaneWorktrees: ReapLaneWorktreesUseCase }).reapLaneWorktrees =
      new ReapLaneWorktreesUseCase({
      workOrderRepo: runtime.execution.workOrderRepository,
      attemptRepo: runtime.execution.attemptRepository,
      runRepo: runtime.conductor.laneRunRepository,
      runJournal: runtime.conductor.laneRunJournal,
      executionJournal: runtime.execution.executionJournal,
      profileRead: runtime.conductor.profileRead,
      workspace,
      attemptArtifact,
      laneArchive: null,
      actionAuthorization,
      // The reap gate requires a runner resolver; this fixture's recorded host
      // has no real runner seat, so the resolver answers idle for any host.
      runnerForAttempt: {
        runnerForAttempt: () => ({
          ok: true,
          runner: {
            async inspectWorktreeRun() {
              return { state: 'idle' };
            },
          } as never,
        }),
      },
    });
    return { runtime, root, clonePath, worktreeRoot, worktreePath, head, privateKey };  }

  async function seedScopedApproval(
    s: Awaited<ReturnType<typeof setupReal>>,
  ): Promise<void> {
    await seedSignedOwnerApproval({
      runtime: s.runtime,
      worktreePath: s.worktreePath,
      head: s.head,
      privateKey: s.privateKey,
      stateDir: tempStateDirs2[tempStateDirs2.length - 1]!,
    });
  }

  it('refuses an uncollected attempt with artifacts not collected and keeps the worktree', async () => {
    const s = await setupReal();
    const result = await runConductor(s.runtime, ['reap', '--worktrees', '--yes']);
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.stdout[0]!) as {
      refused: { runId: string; reason: string }[];
    };
    expect(doc.refused).toEqual([{ runId: RUN_ID, reason: 'artifacts not collected' }]);
    await expect(fs.stat(s.worktreePath)).resolves.toBeTruthy();
  });

  it('refuses --force-unsealed without a signed owner decision and keeps the worktree', async () => {
    const s = await setupReal();
    const result = await runConductor(s.runtime, ['reap', '--worktrees', '--yes', '--force-unsealed']);
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.stdout[0]!) as {
      refused: { runId: string; reason: string }[];
    };
    expect(doc.refused).toEqual([{ runId: RUN_ID, reason: 'unapproved-force-unsealed' }]);
    await expect(fs.stat(s.worktreePath)).resolves.toBeTruthy();
  });

  it('removes a clean unsealed worktree with a signed owner decision, consumes the grant once, and journals approvalRef', async () => {
    const s = await setupReal();
    await seedScopedApproval(s);
    const result = await runConductor(s.runtime, ['reap', '--worktrees', '--yes', '--force-unsealed']);
    expect(result.code).toBe(0);
    const doc = JSON.parse(result.stdout[0]!) as {
      removed: { runId: string }[];
      refused: unknown[];
    };
    expect(doc.removed).toEqual([{ runId: RUN_ID, branchTip: expect.any(String) }]);
    expect(doc.refused).toEqual([]);
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    const request = await s.runtime.coordination.coordinationRequestRepository.findRequestById('req-unsealed-1');
    expect(request!.consumptions).toHaveLength(1);
    expect(request!.consumptions[0]!.attemptId).toBe('attempt-example-1');
    const entries = await s.runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
    const completed = entries.find((entry) => entry.status === 'completed');
    expect(completed!.detail).toContain('approvalRef=');
    expect(completed!.detail).not.toContain(s.worktreePath);
    // A second force-unsealed pass is idempotent and consumes nothing more.
    const again = await runConductor(s.runtime, ['reap', '--worktrees', '--yes', '--force-unsealed']);
    expect(again.code).toBe(0);
    const againDoc = JSON.parse(again.stdout[0]!) as { alreadyRemoved: { runId: string }[] };
    expect(againDoc.alreadyRemoved).toEqual([{ runId: RUN_ID }]);
    const requestAfter = await s.runtime.coordination.coordinationRequestRepository.findRequestById('req-unsealed-1');
    expect(requestAfter!.consumptions).toHaveLength(1);
  });

  it('recovers a crash after grant consumption: removes without a second signature or consumption', async () => {
    const s = await setupReal();
    await seedScopedApproval(s);
    // Simulate the crash: the grant was consumed for exactly this action id and
    // attempt, then the process died before the removal and its journal entry.
    const actionScope = unsealedWorktreeRemovalScope('attempt-example-1', sha256HexDigest(s.worktreePath));
    const actionId = unsealedWorktreeRemovalActionId(RUN_ID, 'attempt-example-1');
    await s.runtime.coordination.syncOneWayOwnerQuestions.syncOneWayOwnerQuestions();
    const resolved = await s.runtime.coordination.resolveActionAuthorization.resolveActionAuthorization({
      projectId: 'example-project',
      actionScope,
      expectedHeadSha: s.head,
      attemptId: 'attempt-example-1',
    });
    expect(resolved.outcome).toBe('authorized');
    const consumed = await s.runtime.coordination.recordAuthorizationConsumption.recordAuthorizationConsumption({
      consumptionId: consumptionId(actionId),
      grantId: (resolved as { grantId: string }).grantId,
      actionId,
      actionScope,
      attemptId: 'attempt-example-1',
      expectedHeadSha: s.head,
      nowIso: NOW,
    });
    expect(consumed.outcome).toBe('consumed');
    // KEY0c3: the signed answer file stays in place — the recovery replays
    // the verified consume (the signature is re-checked), it is never
    // bypassed by the stored consumption receipt alone.
    const result = await runConductor(s.runtime, ['reap', '--worktrees', '--yes', '--force-unsealed']);
    expect(result.code).toBe(0);
    const doc = JSON.parse(result.stdout[0]!) as { removed: { runId: string }[] };
    expect(doc.removed).toEqual([{ runId: RUN_ID, branchTip: expect.any(String) }]);
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    const request = await s.runtime.coordination.coordinationRequestRepository.findRequestById('req-unsealed-1');
    expect(request!.consumptions).toHaveLength(1);
  });

  it('refuses conductor crash recovery when signed answer is missing and keeps the worktree', async () => {
    const s = await setupReal();
    await seedScopedApproval(s);
    const actionScope = unsealedWorktreeRemovalScope('attempt-example-1', sha256HexDigest(s.worktreePath));
    const actionId = unsealedWorktreeRemovalActionId(RUN_ID, 'attempt-example-1');
    await s.runtime.coordination.syncOneWayOwnerQuestions.syncOneWayOwnerQuestions();
    const resolved = await s.runtime.coordination.resolveActionAuthorization.resolveActionAuthorization({
      projectId: 'example-project',
      actionScope,
      expectedHeadSha: s.head,
      attemptId: 'attempt-example-1',
    });
    expect(resolved.outcome).toBe('authorized');
    const consumed = await s.runtime.coordination.recordAuthorizationConsumption.recordAuthorizationConsumption({
      consumptionId: consumptionId(actionId),
      grantId: (resolved as { grantId: string }).grantId,
      actionId,
      actionScope,
      attemptId: 'attempt-example-1',
      expectedHeadSha: s.head,
      nowIso: NOW,
    });
    expect(consumed.outcome).toBe('consumed');
    // KEY0c3: the stored consumption receipt alone is never authority. With
    // the signed answer file gone the verified replay refuses, the recovery
    // never returns approved, and the worktree is kept.
    const decisionsDir = path.join(tempStateDirs2[tempStateDirs2.length - 1]!, 'decisions');
    await fs.rm(path.join(decisionsDir, 'req-unsealed-1.json'));
    const result = await runConductor(s.runtime, ['reap', '--worktrees', '--yes', '--force-unsealed']);
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.stdout[0]!) as {
      refused: { runId: string; reason: string }[];
    };
    expect(doc.refused).toEqual([{ runId: RUN_ID, reason: 'unapproved-force-unsealed' }]);
    await expect(fs.stat(s.worktreePath)).resolves.toBeTruthy();
    const request = await s.runtime.coordination.coordinationRequestRepository.findRequestById('req-unsealed-1');
    expect(request!.consumptions).toHaveLength(1);
  });

  it('refuses a dirty worktree under --force-unsealed without consuming the signed grant', async () => {
    const s = await setupReal();
    await seedScopedApproval(s);
    await fs.writeFile(path.join(s.worktreePath, 'untracked.txt'), 'x\n', 'utf8');
    const result = await runConductor(s.runtime, ['reap', '--worktrees', '--yes', '--force-unsealed']);
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.stdout[0]!) as {
      refused: { runId: string; reason: string }[];
    };
    expect(doc.refused).toEqual([{ runId: RUN_ID, reason: 'dirty' }]);
    await expect(fs.stat(s.worktreePath)).resolves.toBeTruthy();
    const request = await s.runtime.coordination.coordinationRequestRepository.findRequestById('req-unsealed-1');
    expect(request!.consumptions).toHaveLength(0);
  });

  // --- GCMERGE1a: a merged run's worktree goes at once (conductor gc only) ----

  /** Mark the seeded attempt `ended` (finished, artifacts never collected). */
  async function markAttemptEnded(s: Awaited<ReturnType<typeof setupReal>>): Promise<void> {
    const [attempt] = await s.runtime.execution.attemptRepository.listAttemptsByWorkOrder('wo-example-1');
    await s.runtime.execution.attemptRepository.saveAttempt({
      ...attempt!,
      state: 'ended',
      revision: (attempt!.revision ?? 0) + 1,
    });
  }

  const gcReap = (s: Awaited<ReturnType<typeof setupReal>>, extra: Record<string, unknown> = {}) =>
    s.runtime.conductor.reapLaneWorktrees.reapLaneWorktrees({
      dryRun: false,
      archiveUncollected: true,
      nowIso: NOW,
      ...extra,
    } as never);

  const patchFileFor = (s: Awaited<ReturnType<typeof setupReal>>): string => `${s.worktreePath}.attempt-example-1.patch`;

  async function removalDetail(s: Awaited<ReturnType<typeof setupReal>>): Promise<string> {
    const entries = await s.runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
    return entries.map((entry) => entry.detail).join('\n');
  }

  it('GCMERGE1a: an ended-uncollected merged run with a published head is removed at once, not after seven idle days', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID }], refused: [], skipped: [] });
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    // Nothing needed archiving and nothing was dirty, so the journal names neither a ref nor a patch.
    expect(await removalDetail(s)).not.toMatch(/archived|patch=/);
  });

  it('GCMERGE1a: the same run without archiveUncollected, or under forceUnsealed, keeps the idle window', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    const plain = await gcReap(s, { archiveUncollected: false });
    expect(plain).toMatchObject({ outcome: 'reaped', removed: [], skipped: [{ runId: RUN_ID, reason: 'attempt-uncollected' }] });
    const forced = await gcReap(s, { forceUnsealed: true });
    expect(forced).toMatchObject({ outcome: 'reaped', removed: [], skipped: [{ runId: RUN_ID, reason: 'attempt-uncollected' }] });
    await expect(fs.stat(s.worktreePath)).resolves.toBeTruthy();
  });

  it('GCMERGE1a: a single-commit squash whose patch is already on main (no archive needed) is removed without an archive ref', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'feature.txt'), 'feature\n', 'utf8');
    await execGit(['add', 'feature.txt'], s.worktreePath);
    await execGit(['commit', '-m', 'feature'], s.worktreePath);
    const { stdout: tip } = await execGit(['rev-parse', 'HEAD'], s.worktreePath);
    // The squash on main: the same change as a different commit.
    await execGit(['cherry-pick', '-x', tip.trim()], s.clonePath);
    const { stdout: main } = await execGit(['rev-parse', 'HEAD'], s.clonePath);
    await execGit(['update-ref', 'refs/remotes/origin/main', main.trim()], s.clonePath);
    expect(main.trim()).not.toBe(tip.trim());
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID, branchTip: tip.trim() }], refused: [] });
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    expect(await removalDetail(s)).not.toMatch(/archived|patch=/);
    await expect(execGit(['rev-parse', '--verify', `refs/archive/${RUN_ID}`], s.clonePath)).rejects.toBeTruthy();
  });

  it('GCMERGE1a: commits not in main are archived under refs/archive/<runId> before the worktree is removed', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    for (const name of ['one.txt', 'two.txt']) {
      await fs.writeFile(path.join(s.worktreePath, name), `${name}\n`, 'utf8');
      await execGit(['add', name], s.worktreePath);
      await execGit(['commit', '-m', name], s.worktreePath);
    }
    const { stdout: tip } = await execGit(['rev-parse', 'HEAD'], s.worktreePath);
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID }], refused: [] });
    const { stdout: archived } = await execGit(['rev-parse', `refs/archive/${RUN_ID}`], s.clonePath);
    expect(archived.trim()).toBe(tip.trim());
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    expect(await removalDetail(s)).toContain(`; archived refs/archive/${RUN_ID}`);
  });

  it('GCMERGE1a: a dirty tracked worktree is saved as a verified patch, reset, re-inspected and removed; only the patch name is journalled', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'README.md'), '# edited by the lane\n', 'utf8');
    const result = await gcReap(s);
    expect(result).toMatchObject({
      outcome: 'reaped',
      removed: [{ runId: RUN_ID, patchPath: patchFileFor(s) }],
      refused: [],
    });
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    const patch = await fs.readFile(patchFileFor(s), 'utf8');
    expect(patch).toContain('edited by the lane');
    const detail = await removalDetail(s);
    expect(detail).toContain('; patch=wt1.attempt-example-1.patch');
    expect(detail).not.toContain(s.root);
  });

  it('GCMERGE1a: an untracked-only worktree is saved to the patch before the clean, then removed', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'notes.txt'), 'only untracked\n', 'utf8');
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID, patchPath: patchFileFor(s) }], refused: [] });
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    expect(await fs.readFile(patchFileFor(s), 'utf8')).toContain('only untracked');
  });

  const siblingPatch = (s: Awaited<ReturnType<typeof setupReal>>, n: number): string =>
    `${s.worktreePath}.attempt-example-1.${String(n)}.patch`;

  /** A use case over the real adapter whose untracked-file clean can be made to fail. */
  function reapWithFailingClean(s: Awaited<ReturnType<typeof setupReal>>, failClean: () => boolean): ReapLaneWorktreesUseCase {
    const deps = (s.runtime.conductor.reapLaneWorktrees as unknown as { deps: NonNullable<ConstructorParameters<typeof ReapLaneWorktreesUseCase>[0]> }).deps;
    const real = deps.workspace as unknown as Record<string, (...a: unknown[]) => unknown>;
    const workspace = new Proxy(real, {
      get(target, prop: string) {
        if (prop === 'removeUntrackedFiles') {
          return async (req: unknown) => (failClean() ? { outcome: 'error', reason: 'injected' } : target[prop]!.call(target, req));
        }
        const member = target[prop];
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    return new ReapLaneWorktreesUseCase({ ...deps, workspace: workspace as never });
  }

  const reapRequest = { dryRun: false, archiveUncollected: true, nowIso: NOW } as never;

  it('GCMERGE1a: an unchanged worktree whose earlier verified patch still matches is removed with that patch intact and only the patch basename journalled', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'README.md'), '# edited twice\n', 'utf8');
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }) });
    const first = await adapter.preserveWorktreeEdits({ worktreePath: s.worktreePath, patchPath: patchFileFor(s), recordedHost: RECORDED_HOST });
    expect(first.outcome).toBe('preserved');
    const before = await fs.readFile(patchFileFor(s), 'utf8');
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID, patchPath: siblingPatch(s, 1) }], refused: [] });
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    expect(await fs.readFile(patchFileFor(s), 'utf8')).toBe(before);
    expect(await fs.readFile(siblingPatch(s, 1), 'utf8')).toContain('edited twice');
    const detail = await removalDetail(s);
    expect(detail).toContain('; patch=wt1.attempt-example-1.1.patch');
    expect(detail).not.toContain(s.root);
  });

  it('GCMERGE1c: an existing verified patch plus a new untracked file and a new tracked edit is not accepted; the re-saved patch holds both', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'README.md'), '# first edit\n', 'utf8');
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }) });
    expect((await adapter.preserveWorktreeEdits({ worktreePath: s.worktreePath, patchPath: patchFileFor(s), recordedHost: RECORDED_HOST })).outcome).toBe('preserved');
    // A second tracked change the old patch does not hold: the old patch still reverses cleanly.
    await fs.writeFile(path.join(s.worktreePath, 'second.txt'), 'second tracked edit\n', 'utf8');
    await execGit(['add', 'second.txt'], s.worktreePath);
    await fs.writeFile(path.join(s.worktreePath, 'late-file.txt'), 'late untracked content\n', 'utf8');
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID, patchPath: siblingPatch(s, 1) }], refused: [] });
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    const resaved = await fs.readFile(siblingPatch(s, 1), 'utf8');
    expect(resaved).toContain('second tracked edit');
    expect(resaved).toContain('late untracked content');
    expect(await fs.readFile(patchFileFor(s), 'utf8')).not.toContain('late untracked content');
  });

  it('GCMERGE1c: a readable non-patch file at the base patch name is skipped and the current state is saved to a sibling patch before the clean', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'README.md'), '# unsaved work\n', 'utf8');
    await fs.writeFile(patchFileFor(s), 'not a patch of this worktree\n', 'utf8');
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID, patchPath: siblingPatch(s, 1) }], refused: [] });
    expect(await fs.readFile(siblingPatch(s, 1), 'utf8')).toContain('unsaved work');
    expect(await fs.readFile(patchFileFor(s), 'utf8')).toBe('not a patch of this worktree\n');
  });

  it('GCMERGE1c: with the base patch and all eight sibling names taken the run is refused patch-names-exhausted, all nine patch files stay unchanged and the worktree keeps its edits', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'README.md'), '# unsaved work\n', 'utf8');
    await fs.writeFile(patchFileFor(s), 'taken base\n', 'utf8');
    for (let n = 1; n <= 8; n += 1) {
      await fs.writeFile(siblingPatch(s, n), `taken ${n}\n`, 'utf8');
    }
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [], refused: [{ runId: RUN_ID, reason: 'patch-names-exhausted' }] });
    expect(await fs.readFile(patchFileFor(s), 'utf8')).toBe('taken base\n');
    for (let n = 1; n <= 8; n += 1) {
      expect(await fs.readFile(siblingPatch(s, n), 'utf8')).toBe(`taken ${n}\n`);
    }
    expect(await fs.readFile(path.join(s.worktreePath, 'README.md'), 'utf8')).toBe('# unsaved work\n');
    await expect(fs.stat(`${s.worktreePath}.attempt-example-1.9.patch`)).rejects.toBeTruthy();
  });

  it('GCMERGE1c: a clean that fails after the reset is refused patch-clean-failed on the first sweep; the second sweep re-saves the current state, cleans and removes', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await fs.writeFile(path.join(s.worktreePath, 'README.md'), '# edited before the failure\n', 'utf8');
    await fs.writeFile(path.join(s.worktreePath, 'stuck.txt'), 'untracked survivor\n', 'utf8');
    let failing = true;
    const useCase = reapWithFailingClean(s, () => failing);
    const first = await useCase.reapLaneWorktrees(reapRequest);
    expect(first).toMatchObject({ outcome: 'reaped', removed: [], refused: [{ runId: RUN_ID, reason: 'patch-clean-failed' }] });
    // The reset already ran: the tracked edit is gone from the worktree, the untracked file stays.
    expect(await fs.readFile(path.join(s.worktreePath, 'README.md'), 'utf8')).toBe('# fleet test\n');
    expect(await fs.readFile(path.join(s.worktreePath, 'stuck.txt'), 'utf8')).toBe('untracked survivor\n');
    failing = false;
    const second = await useCase.reapLaneWorktrees(reapRequest);
    expect(second).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN_ID, patchPath: siblingPatch(s, 1) }], refused: [] });
    await expect(fs.stat(s.worktreePath)).rejects.toBeTruthy();
    expect(await fs.readFile(patchFileFor(s), 'utf8')).toContain('edited before the failure');
    expect(await fs.readFile(siblingPatch(s, 1), 'utf8')).toContain('untracked survivor');
  });

  it('GCMERGE1a: a merged worktree on another branch is still refused branch-mismatch', async () => {
    const s = await setupReal();
    await markAttemptEnded(s);
    await execGit(['checkout', '-b', 'other'], s.worktreePath);
    const result = await gcReap(s);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [], refused: [{ runId: RUN_ID, reason: 'branch-mismatch' }] });
    await expect(fs.stat(s.worktreePath)).resolves.toBeTruthy();
  });
});

// --- C2: production composition ---------------------------------------------

const RUN_B = 'run-01JB000000000000000000000B';
/** A local v2 host: the recorded runner names the host and carries no ssh alias. */
const PROD_RECORDED_HOST = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: null,
  hostName: 'lane-host',
  agent: null,
  model: null,
  variant: null,
};

function productionInstallation(worktreeRoot: string): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      'lane-host': {
        transport: 'local',
        worktreeRoot,
        roles: ['orchestrator', 'lane-runner'],
        runner: { kind: 'opencode', port: 4166 },
      },
    },
    forge: { mode: 'none' },
  };
}

function laneRunRecordFor(runId: string): LaneRunRecord {
  const created = LaneRun.create({
    version: 1,
    runId,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-example-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'pol-1',
    branchName: `fleet/${runId}`,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

describe('conductor reap --worktrees through production composition (C2)', () => {
  const roots: string[] = [];

  afterAll(async () => {
    for (const dir of roots) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  type RunnerCall = { command: string; args: readonly string[] };
  const idleRunner = (calls: RunnerCall[] = []): SubprocessRunner => async (command, args) => {
    calls.push({ command, args });
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  // `ocm-run --status` exits 3 and lists the active session under its header line.
  const activeRunner = (calls: RunnerCall[] = []): SubprocessRunner => async (command, args) => {
    calls.push({ command, args });
    return {
      exitCode: 3,
      stdout: `ocm-run: running in ${args[args.indexOf('--dir') + 1]}:\nses_active1\n`,
      stderr: '',
    };
  };

  /**
   * A real clone and linked worktree, a v2 local installation, and the
   * unmodified production `createFleetCliRuntime` composition: nothing is
   * rewired, so the reap runs the composed use case, workspace, artifact
   * adapter, runner resolver and authorizer.
   */
  async function setupProduction(options: { runSubprocess: SubprocessRunner; sealed: boolean }) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-reap-c2-'));
    roots.push(root);
    const clonePath = path.join(root, 'clone');
    const worktreeRoot = path.join(root, 'worktrees');
    const worktreePath = path.join(worktreeRoot, 'wt1');
    const stateDir = path.join(root, 'state');
    await fs.mkdir(clonePath);
    await fs.mkdir(stateDir);
    await execGit(['init'], clonePath);
    await fs.writeFile(path.join(clonePath, 'README.md'), '# fleet test\n', 'utf8');
    await execGit(['add', '.'], clonePath);
    await execGit(['commit', '-m', 'initial commit'], clonePath);
    const head = (await execGit(['rev-parse', 'HEAD'], clonePath)).stdout.trim();
    await fs.mkdir(worktreeRoot);
    // The clone's default ref, as a fetched clone has it: the archive step compares against it.
    await execGit(['update-ref', 'refs/remotes/origin/main', head], clonePath);
    await execGit(['worktree', 'add', '-b', `fleet/${RUN_ID}`, worktreePath, head], clonePath);
    await fs.appendFile(path.join(clonePath, '.git', 'info', 'exclude'), '\n.lane/\n', 'utf8');
    await fs.mkdir(path.join(worktreePath, '.lane'));
    await fs.writeFile(path.join(worktreePath, '.lane', 'notes.md'), 'notes\n', 'utf8');

    const { publicKeyBase64, privateKey } = createOwnerKeyPair();
    const runtime = createFleetCliRuntime({
      stateDir,
      ownerPublicKey: publicKeyBase64,
      installation: productionInstallation(worktreeRoot),
      runSubprocess: options.runSubprocess,
      env: {},
    });
    const profile = await seedProfile(runtime, {
      projectId: 'example-project',
      displayName: 'Example Project',
      repository: 'https://example.com/example.git',
      designatedDispatcherHost: 'lane-host',
      policyRevision: 'pol-1',
      maxConcurrentLanes: 2,
      runnerCapabilities: { networkEgressRestricted: true },
      clones: { 'lane-host': { path: clonePath, worktreeRoot } },
    });
    expect(profile).toMatchObject({ outcome: 'registered' });
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'example-project',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/example.git',
      baseCommit: COMMIT,
      ownedPaths: ['packages/example'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'merged',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
      risk: 'standard',
    });
    let artifacts = null;
    if (options.sealed) {
      const sealed = await runtime.execution.attemptArtifact.sealArtifactManifest({
        attemptId: 'attempt-example-1',
        worktreePath,
        artifactPaths: ['.lane/notes.md'],
        recordedHost: PROD_RECORDED_HOST,
      });
      if (sealed.outcome !== 'sealed') {
        throw new Error(`fixture must seal a manifest: ${sealed.reason}`);
      }
      artifacts = {
        headCommit: head,
        commitsSinceBase: [],
        collectedArtifactPaths: ['.lane/notes.md'],
        notes: 'present' as const,
        manifestPath: sealed.manifestPath,
        manifestSha256: sealed.manifestSha256,
      };
    }
    await runtime.execution.attemptRepository.saveAttempt({
      id: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath,
      baseCommit: COMMIT,
      state: 'collected',
      outcome: null,
      briefDigest: 'b'.repeat(64),
      briefPackagePath: '.lane/brief-package',
      sessionId: null,
      completionReceipt: null,
      artifacts,
      runner: PROD_RECORDED_HOST,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    expect(await runtime.conductor.laneRunRepository.create(laneRunRecordFor(RUN_ID))).toMatchObject({
      outcome: 'saved',
    });
    expect(
      await runtime.conductor.laneRunJournal.append(
        laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'merged', NOW),
      ),
    ).toMatchObject({ outcome: 'appended' });
    return { runtime, stateDir, root, clonePath, worktreeRoot, worktreePath, head, privateKey };
  }

  type Production = Awaited<ReturnType<typeof setupProduction>>;

  interface ReapDoc {
    outcome: string;
    removed: { runId: string; branchTip: string | null }[];
    alreadyRemoved: { runId: string }[];
    refused: { runId: string; reason: string }[];
  }

  async function reapDoc(s: Production, extraFlags: readonly string[] = []) {
    const result = await runConductor(s.runtime, ['reap', '--worktrees', '--yes', ...extraFlags], s.stateDir);
    return { code: result.code, doc: JSON.parse(result.stdout[0]!) as ReapDoc };
  }

  async function consumptionsOf(s: Production): Promise<number> {
    const request = await s.runtime.coordination.coordinationRequestRepository.findRequestById('req-unsealed-1');
    return request === null ? 0 : request.consumptions.length;
  }

  const exists = (target: string) =>
    fs.stat(target).then(
      () => true,
      () => false,
    );

  it('removes a real git worktree through production composition when its sealed artifact manifest verifies, and refuses when tampered', async () => {
    const runnerCalls: RunnerCall[] = [];
    const s = await setupProduction({ runSubprocess: idleRunner(runnerCalls), sealed: true });
    const notes = path.join(s.worktreePath, '.lane', 'notes.md');

    await fs.writeFile(notes, 'tampered\n', 'utf8');
    const tampered = await reapDoc(s);
    expect(tampered.code).toBe(1);
    expect(tampered.doc.removed).toEqual([]);
    expect(tampered.doc.refused).toEqual([{ runId: RUN_ID, reason: 'artifacts changed since collection' }]);
    expect(await exists(s.worktreePath)).toBe(true);

    await fs.writeFile(notes, 'notes\n', 'utf8');
    const removed = await reapDoc(s);
    expect(removed.code).toBe(0);
    expect(removed.doc.removed).toEqual([{ runId: RUN_ID, branchTip: s.head }]);
    expect(removed.doc.refused).toEqual([]);
    expect(await exists(s.worktreePath)).toBe(false);
    // The runner was asked about this worktree before every removal attempt.
    expect(runnerCalls.length).toBeGreaterThanOrEqual(2);
    expect(runnerCalls[0]!.args).toEqual(['--status', '--dir', s.worktreePath]);

    // The branch is the record of the run and is kept at its tip.
    const branchTip = (await execGit(['rev-parse', `refs/heads/fleet/${RUN_ID}`], s.clonePath)).stdout.trim();
    expect(branchTip).toBe(s.head);

    const entries = await s.runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
    const completed = entries.filter((entry) => entry.status === 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]!.detail).toContain(`fleet/${RUN_ID} kept at ${s.head}`);
    for (const entry of entries) {
      for (const hostPath of [s.worktreePath, s.clonePath, s.worktreeRoot, s.root]) {
        expect(entry.detail).not.toContain(hostPath);
      }
    }
  }, 120_000);

  it('refuses --force-unsealed with busy through production composition when the runner reports an active session, without consuming the owner grant', async () => {
    const s = await setupProduction({ runSubprocess: activeRunner(), sealed: false });
    await seedSignedOwnerApproval(s);
    const { code, doc } = await reapDoc(s, ['--force-unsealed']);
    expect(code).toBe(1);
    expect(doc.removed).toEqual([]);
    expect(doc.refused).toEqual([{ runId: RUN_ID, reason: 'busy' }]);
    expect(await exists(s.worktreePath)).toBe(true);
    expect(await consumptionsOf(s)).toBe(0);
    const entries = await s.runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
    expect(entries).toEqual([]);
  });

  it('refuses unknown through production composition when the runner cannot prove the worktree idle', async () => {
    const s = await setupProduction({
      runSubprocess: async () => ({ exitCode: 2, stdout: '', stderr: 'runner unreachable' }),
      sealed: true,
    });
    const { code, doc } = await reapDoc(s);
    expect(code).toBe(1);
    expect(doc.refused).toEqual([{ runId: RUN_ID, reason: 'unknown:runner-liveness' }]);
    expect(await exists(s.worktreePath)).toBe(true);
  });

  it('refuses intent-digest-mismatch through production composition when a crashed force-unsealed intent is retried under a changed runId', async () => {
    const s = await setupProduction({ runSubprocess: idleRunner(), sealed: false });
    // First pass: no owner decision exists yet, so the pass stops after the
    // intent entry is recorded.
    const first = await reapDoc(s, ['--force-unsealed']);
    expect(first.code).toBe(1);
    expect(first.doc.refused).toEqual([{ runId: RUN_ID, reason: 'unapproved-force-unsealed' }]);
    const afterFirst = await s.runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toMatchObject({ status: 'intent-recorded', id: `attempt-example-1:collect:reap-unsealed-intent:${RUN_ID}` });
    const recordedDigest = /requestDigest=([0-9a-f]{64})$/.exec(afterFirst[0]!.detail ?? '')?.[1];
    expect(recordedDigest).toBe(
      unsealedRemovalRequestDigest(
        {
          attemptId: 'attempt-example-1',
          expectedHeadSha: s.head,
          projectId: 'example-project',
          repositoryRoot: s.clonePath,
          runId: RUN_ID,
          worktreePath: s.worktreePath,
          worktreeRoot: s.worktreeRoot,
        },
        sha256HexDigest,
      ),
    );
    expect(afterFirst[0]!.detail).not.toContain(s.worktreePath);
    expect(afterFirst[0]!.detail).not.toContain(s.root);

    // The attempt moves onto a second merged run: the worktree's branch now
    // belongs to RUN_B, and a signed approval exists for it.
    await execGit(['branch', '-m', `fleet/${RUN_ID}`, `fleet/${RUN_B}`], s.worktreePath);
    expect(await s.runtime.conductor.laneRunRepository.create(laneRunRecordFor(RUN_B))).toMatchObject({
      outcome: 'saved',
    });
    expect(
      await s.runtime.conductor.laneRunJournal.append(
        laneRunConductEntry('01JB0000000000000000000003', RUN_B, 'merged', NOW),
      ),
    ).toMatchObject({ outcome: 'appended' });
    await seedSignedOwnerApproval(s);

    const second = await reapDoc(s, ['--force-unsealed']);
    expect(second.code).toBe(1);
    expect(second.doc.removed).toEqual([]);
    expect(second.doc.refused).toEqual([
      { runId: RUN_ID, reason: 'branch-mismatch' },
      { runId: RUN_B, reason: 'intent-digest-mismatch' },
    ]);
    expect(await consumptionsOf(s)).toBe(0);
    const afterSecond = await s.runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
    expect(afterSecond).toEqual(afterFirst);
    expect(await exists(s.worktreePath)).toBe(true);
  });

  describe('unsealedWorktreeRemovalAuthorizer', () => {
    const VALID_REQUEST = {
      projectId: 'example-project',
      runId: RUN_ID,
      attemptId: 'attempt-example-1',
      worktreePath: '/srv/fleet/worktrees/wt1',
      expectedHeadSha: COMMIT,
      nowIso: NOW,
    };

    function authorizerWith(
      listed: (request?: unknown) => unknown,
      options: {
        coordinationRequest?: unknown;
        consumeOutcome?: unknown;
        findRequestById?: (linkedRequestId: string) => Promise<unknown>;
      } = {},
    ) {
      const calls = { sync: 0, list: 0, find: 0, resolve: 0, consume: 0 };
      const deps = {
        coordination: {
          syncOneWayOwnerQuestions: {
            syncOneWayOwnerQuestions: async () => {
              calls.sync += 1;
            },
          },
          listOwnerQuestions: {
            listOwnerQuestions: async (request?: unknown) => {
              calls.list += 1;
              return listed(request);
            },
          },
          resolveActionAuthorization: {
            resolveActionAuthorization: async () => {
              calls.resolve += 1;
              return { outcome: 'refused' };
            },
          },
          recordAuthorizationConsumption: {
            recordAuthorizationConsumption: async () => {
              calls.consume += 1;
              return options.consumeOutcome ?? { outcome: 'refused' };
            },
          },
        },
        coordinationRequestRepository: {
          findRequestById: async (linkedRequestId: string) => {
            calls.find += 1;
            if (options.findRequestById) {
              return options.findRequestById(linkedRequestId);
            }
            return options.coordinationRequest ?? null;
          },
        },
      };
      return { authorize: unsealedWorktreeRemovalAuthorizer(deps as never), calls };
    }

    const throwingField = (field: string): unknown =>
      Object.defineProperty({}, field, {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });

    it('handles null, throwing getters, sparse arrays, and oversized question lists without throwing', async () => {
      // Hostile requests are blocked before any store is touched.
      const hostileRequests: unknown[] = [
        null,
        undefined,
        42,
        'request',
        [],
        throwingField('projectId'),
        new Proxy({}, { getPrototypeOf: () => { throw new Error('proxy exploded'); } }),
        { ...VALID_REQUEST, projectId: undefined },
        { ...VALID_REQUEST, runId: 7 },
        { ...VALID_REQUEST, attemptId: null },
        { ...VALID_REQUEST, worktreePath: `/${'w'.repeat(4096)}` },
        { ...VALID_REQUEST, expectedHeadSha: 'not-a-sha' },
        { ...VALID_REQUEST, expectedHeadSha: 'A'.repeat(40) },
        { ...VALID_REQUEST, nowIso: 'not-a-date' },
        { ...VALID_REQUEST, nowIso: '2026-02-30T00:00:00.000Z' },
        { ...VALID_REQUEST, nowIso: undefined },
      ];
      const untouched = authorizerWith(() => ({ questions: [] }));
      for (const request of hostileRequests) {
        await expect(untouched.authorize(request as never)).resolves.toEqual({
          outcome: 'blocked',
          reason: 'invalid-request',
        });
      }
      expect(untouched.calls).toEqual({ sync: 0, list: 0, find: 0, resolve: 0, consume: 0 });

      // An unreadable list is unknown, never an empty scan.
      for (const listed of [null, undefined, 'questions', {}, { questions: 'nope' }, { questions: { length: 1 } }]) {
        const { authorize, calls } = authorizerWith(() => listed);
        await expect(authorize(VALID_REQUEST)).resolves.toEqual({
          outcome: 'unknown',
          reason: 'owner-question-sync-failed',
        });
        expect(calls.find).toBe(0);
      }
      const syncThrows = authorizerWith(() => ({ questions: [] }));
      const throwingDeps = {
        coordination: {
          syncOneWayOwnerQuestions: {
            syncOneWayOwnerQuestions: async () => {
              throw new Error('sync failed');
            },
          },
        },
        coordinationRequestRepository: {},
      };
      await expect(
        unsealedWorktreeRemovalAuthorizer(throwingDeps as never)(VALID_REQUEST),
      ).resolves.toEqual({ outcome: 'unknown', reason: 'owner-question-sync-failed' });
      expect(syncThrows.calls.sync).toBe(0);

      // Too many approvals are refused before the first lookup.
      const approval = {
        doorKind: 'one-way',
        state: 'answered',
        questionId: 'oq-many',
        linkedRequestId: 'req-many',
        answer: { shape: 'accept', answeredVia: 'signed-decision' },
      };
      const oversized = authorizerWith(() => ({ questions: new Array(4097).fill(approval) }));
      await expect(oversized.authorize(VALID_REQUEST)).resolves.toEqual({
        outcome: 'unknown',
        reason: 'owner-question-list-too-large',
      });
      expect(oversized.calls.find).toBe(0);

      // The largest allowed list of junk is scanned and finds no approval.
      const atLimit = authorizerWith(() => ({ questions: new Array(4096).fill(null) }));
      await expect(atLimit.authorize(VALID_REQUEST)).resolves.toEqual({
        outcome: 'blocked',
        reason: 'no-scoped-owner-approval',
      });
      expect(atLimit.calls.find).toBe(0);

      // Sparse holes, primitives, throwing records and malformed answers are skipped, never read.
      const sparse: unknown[] = new Array(8);
      sparse[1] = 'junk';
      sparse[3] = throwingField('doorKind');
      sparse[4] = new Proxy({}, { getPrototypeOf: () => { throw new Error('proxy exploded'); } });
      sparse[5] = { doorKind: 'one-way', state: 'answered', questionId: 'oq-1', linkedRequestId: 7, answer: null };
      sparse[6] = {
        doorKind: 'one-way',
        state: 'answered',
        questionId: 'oq-2',
        linkedRequestId: 'req-2',
        answer: throwingField('shape'),
      };
      sparse[7] = {
        doorKind: 'one-way',
        state: 'answered',
        questionId: 'oq-3',
        linkedRequestId: 'req-3',
        answer: { shape: 'reject', answeredVia: 'signed-decision' },
      };
      const sparseCase = authorizerWith(() => ({ questions: sparse }));
      await expect(sparseCase.authorize(VALID_REQUEST)).resolves.toEqual({
        outcome: 'blocked',
        reason: 'no-scoped-owner-approval',
      });
      expect(sparseCase.calls.find).toBe(0);
      expect(sparseCase.calls.consume).toBe(0);

      // A well-formed accepted question reaches the request lookup, which here finds nothing.
      const accepted = authorizerWith(() => ({
        questions: [
          {
            doorKind: 'one-way',
            state: 'answered',
            questionId: 'oq-4',
            linkedRequestId: 'req-4',
            answer: { shape: 'accept', answeredVia: 'signed-decision' },
          },
        ],
      }));
      await expect(accepted.authorize(VALID_REQUEST)).resolves.toEqual({
        outcome: 'blocked',
        reason: 'no-scoped-owner-approval',
      });
      expect(accepted.calls.find).toBe(1);
      expect(accepted.calls.consume).toBe(0);
    });

    it('recovers a crash only through the verified consume replay (KEY0c3)', async () => {
      const actionId = unsealedWorktreeRemovalActionId(RUN_ID, VALID_REQUEST.attemptId);
      const actionScope = unsealedWorktreeRemovalScope(
        VALID_REQUEST.attemptId,
        sha256HexDigest(VALID_REQUEST.worktreePath),
      );
      const consumption = {
        consumptionId: 'consumption-1',
        grantId: 'grant-9',
        requestId: 'req-9',
        actionId,
        attemptId: VALID_REQUEST.attemptId,
        expectedHeadSha: VALID_REQUEST.expectedHeadSha,
        consumedAtIso: NOW,
      };
      const coordReq = {
        id: 'req-9',
        projectId: VALID_REQUEST.projectId,
        actionScope,
        expectedHeadSha: VALID_REQUEST.expectedHeadSha,
        policyGrant: undefined,
        grantId: 'grant-9',
        consumptions: [consumption],
      };
      const listed = () => ({
        questions: [
          {
            doorKind: 'one-way',
            state: 'answered',
            questionId: 'oq-9',
            linkedRequestId: 'req-9',
            answer: { shape: 'accept', answeredVia: 'signed-decision' },
          },
        ],
      });

      // The verified consume replay consumes: approved with no second
      // resolve and no second consumption.
      const recovered = authorizerWith(listed, {
        coordinationRequest: coordReq,
        consumeOutcome: { outcome: 'consumed', consumption },
      });
      await expect(recovered.authorize(VALID_REQUEST)).resolves.toEqual({
        outcome: 'approved',
        approvalReference: 'oq-9:req-9:grant-9',
      });
      expect(recovered.calls).toEqual({ sync: 1, list: 1, find: 1, resolve: 0, consume: 1 });

      // The replay refused (e.g. the signed answer is gone): never approved,
      // and never a fallback to the stored receipt alone.
      const refusedReplay = authorizerWith(listed, { coordinationRequest: coordReq });
      await expect(refusedReplay.authorize(VALID_REQUEST)).resolves.toEqual({
        outcome: 'blocked',
        reason: 'no-scoped-owner-approval',
      });
      expect(refusedReplay.calls).toEqual({ sync: 1, list: 1, find: 1, resolve: 0, consume: 1 });
    });

    it('returns the first qualifying approval before a later question lookup rejects', async () => {
      const actionId = unsealedWorktreeRemovalActionId(RUN_ID, VALID_REQUEST.attemptId);
      const actionScope = unsealedWorktreeRemovalScope(
        VALID_REQUEST.attemptId,
        sha256HexDigest(VALID_REQUEST.worktreePath),
      );
      const consumption = {
        consumptionId: 'consumption-1',
        grantId: 'grant-9',
        requestId: 'req-9',
        actionId,
        attemptId: VALID_REQUEST.attemptId,
        expectedHeadSha: VALID_REQUEST.expectedHeadSha,
        consumedAtIso: NOW,
      };
      const coordReq = {
        id: 'req-9',
        projectId: VALID_REQUEST.projectId,
        actionScope,
        expectedHeadSha: VALID_REQUEST.expectedHeadSha,
        policyGrant: undefined,
        grantId: 'grant-9',
        consumptions: [consumption],
      };
      const listed = () => ({
        questions: [
          {
            doorKind: 'one-way',
            state: 'answered',
            questionId: 'oq-9',
            linkedRequestId: 'req-9',
            answer: { shape: 'accept', answeredVia: 'signed-decision' },
          },
          {
            doorKind: 'one-way',
            state: 'answered',
            questionId: 'oq-late',
            linkedRequestId: 'req-late',
            answer: { shape: 'accept', answeredVia: 'signed-decision' },
          },
        ],
      });

      // The first question's lookup qualifies and authorizes; the later
      // question's lookup would reject, but the scan must already have
      // returned on the first match, exactly as before the refactor.
      const firstWins = authorizerWith(listed, {
        findRequestById: async (linkedRequestId: string) => {
          if (linkedRequestId === 'req-9') {
            return coordReq;
          }
          throw new Error('later lookup exploded');
        },
        consumeOutcome: { outcome: 'consumed', consumption },
      });
      await expect(firstWins.authorize(VALID_REQUEST)).resolves.toEqual({
        outcome: 'approved',
        approvalReference: 'oq-9:req-9:grant-9',
      });
      expect(firstWins.calls.find).toBe(1);
    });

    describe('approval lookup bounds', () => {
      const actionScope = unsealedWorktreeRemovalScope(
        VALID_REQUEST.attemptId,
        sha256HexDigest(VALID_REQUEST.worktreePath),
      );
      const consumption = {
        consumptionId: 'consumption-1',
        grantId: 'grant-9',
        requestId: 'req-9',
        actionId: unsealedWorktreeRemovalActionId(RUN_ID, VALID_REQUEST.attemptId),
        attemptId: VALID_REQUEST.attemptId,
        expectedHeadSha: VALID_REQUEST.expectedHeadSha,
        consumedAtIso: NOW,
      };
      const recoverable = {
        coordinationRequest: {
          id: 'req-9',
          projectId: VALID_REQUEST.projectId,
          actionScope,
          expectedHeadSha: VALID_REQUEST.expectedHeadSha,
          policyGrant: undefined,
          grantId: 'grant-9',
          consumptions: [consumption],
        },
        consumeOutcome: { outcome: 'consumed', consumption },
      };
      const matching = {
        doorKind: 'one-way',
        state: 'answered',
        questionId: 'oq-9',
        linkedRequestId: 'req-9',
        answer: { shape: 'accept', answeredVia: 'signed-decision' },
      };
      const approved = { outcome: 'approved', approvalReference: 'oq-9:req-9:grant-9' };
      const tooLarge = { outcome: 'unknown', reason: 'owner-question-list-too-large' };
      const noApproval = { outcome: 'blocked', reason: 'no-scoped-owner-approval' };
      const twoWay = { ...matching, doorKind: 'two-way' };
      const unsigned = { ...matching, answer: { shape: 'accept', answeredVia: 'cli' } };

      /** A list of `length` holes whose index 0 counts its reads. */
      function countedList(length: number, record: unknown) {
        const reads = { count: 0 };
        const questions: unknown[] = new Array(length);
        Object.defineProperty(questions, 0, {
          get() {
            reads.count += 1;
            return record;
          },
        });
        return { questions, reads };
      }

      it('finds the approval behind more records that cannot match than the approval bound', async () => {
        const others = Array.from({ length: 5000 }, (_, index) => (index % 2 === 0 ? twoWay : unsigned));
        const { authorize, calls } = authorizerWith(() => ({ questions: [...others, matching] }), recoverable);
        await expect(authorize(VALID_REQUEST)).resolves.toEqual(approved);
        expect(calls.find).toBe(1);
      });

      it('scans 4096 approvals beside other records and refuses 4097 before any lookup', async () => {
        const atLimit = authorizerWith(() => ({ questions: [...new Array(4096).fill(matching), twoWay] }));
        await expect(atLimit.authorize(VALID_REQUEST)).resolves.toEqual(noApproval);
        expect(atLimit.calls.find).toBe(4096);

        const over = authorizerWith(() => ({ questions: new Array(4097).fill(matching) }), recoverable);
        await expect(over.authorize(VALID_REQUEST)).resolves.toEqual(tooLarge);
        expect(over.calls.find).toBe(0);
        expect(over.calls.consume).toBe(0);
      });

      it('refuses a list above 100000 records without reading any element', async () => {
        const { questions, reads } = countedList(100_001, matching);
        const { authorize, calls } = authorizerWith(() => ({ questions }), recoverable);
        await expect(authorize(VALID_REQUEST)).resolves.toEqual(tooLarge);
        expect(reads.count).toBe(0);
        expect(calls.find).toBe(0);
      });

      it('scans a list of exactly 100000 records and reads each record once', async () => {
        const { questions, reads } = countedList(100_000, matching);
        const { authorize } = authorizerWith(() => ({ questions }), recoverable);
        await expect(authorize(VALID_REQUEST)).resolves.toEqual(approved);
        expect(reads.count).toBe(1);
      });

      it('asks for exactly the answered questions, after the sync', async () => {
        const asked: { request: unknown; syncs: number }[] = [];
        const target = authorizerWith((request) => {
          asked.push({ request, syncs: target.calls.sync });
          return { questions: [] };
        });
        await expect(target.authorize(VALID_REQUEST)).resolves.toEqual(noApproval);
        expect(asked).toStrictEqual([{ request: { state: 'answered' }, syncs: 1 }]);
      });

      it('takes no record of another state, even when the list returns one', async () => {
        const questions = ['open', 'rejected', 'expired', 'acknowledged'].map((state) => ({ ...matching, state }));
        const { authorize, calls } = authorizerWith(() => ({ questions }), recoverable);
        await expect(authorize(VALID_REQUEST)).resolves.toEqual(noApproval);
        expect(calls.find).toBe(0);
        expect(calls.consume).toBe(0);
      });

      it('fails closed on a throwing element accessor, even behind a matching approval', async () => {
        const questions: unknown[] = [matching];
        Object.defineProperty(questions, 1, {
          get() {
            throw new Error('element exploded');
          },
        });
        const { authorize, calls } = authorizerWith(() => ({ questions }), recoverable);
        await expect(authorize(VALID_REQUEST)).resolves.toEqual({
          outcome: 'unknown',
          reason: 'owner-question-sync-failed',
        });
        expect(calls.find).toBe(0);
        expect(calls.consume).toBe(0);
      });

      it('takes no accept that was not answered by a signed decision', async () => {
        const { authorize, calls } = authorizerWith(() => ({ questions: [unsigned] }), recoverable);
        await expect(authorize(VALID_REQUEST)).resolves.toEqual(noApproval);
        expect(calls.find).toBe(0);
        expect(calls.consume).toBe(0);
      });

      it.each([
        ['another project', { projectId: 'other-project' }],
        ['another action scope', { actionScope: 'other-scope' }],
        ['another head', { expectedHeadSha: 'f'.repeat(40) }],
        ['a policy grant', { policyGrant: {} }],
      ])('takes no approval whose request has %s', async (_name, change) => {
        const { authorize, calls } = authorizerWith(() => ({ questions: [matching] }), {
          ...recoverable,
          coordinationRequest: { ...recoverable.coordinationRequest, ...change },
        });
        await expect(authorize(VALID_REQUEST)).resolves.toEqual(noApproval);
        expect(calls).toMatchObject({ find: 1, resolve: 0, consume: 0 });
      });
    });
  });

  it('composition guard: no CLI composition module or use case other than ReapLaneWorktreesUseCase invokes removeWorktree or removeLaneWorktree', () => {
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const sources: string[] = [path.join(srcDir, 'composition.ts')];
    const visit = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== '__tests__') {
            visit(full);
          }
        } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
          sources.push(full);
        }
      }
    };
    visit(path.join(srcDir, 'composition'));
    expect(sources.length).toBeGreaterThan(5);
    const offenders = sources.filter((file) => /removeWorktree|removeLaneWorktree/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
    // The one composition that builds a reap hands it to the one use case.
    const builders = sources.filter((file) => readFileSync(file, 'utf8').includes('new ReapLaneWorktreesUseCase('));
    expect(builders.map((file) => path.basename(file))).toEqual(['conductor.ts']);
    // KW4ba: the zombie reaper is composed into the conductor (conductor reap).
    const conductorSource = readFileSync(path.join(srcDir, 'composition', 'conductor.ts'), 'utf8');
    expect(conductorSource).toContain('ReapZombiesUseCase');
  });
});

// GCU1: one listing per clone answers "is it still registered" for every run,
// so runs whose worktrees are long gone never starve the present ones.
describe('ReapLaneWorktreesUseCase clone listing and cursor (GCU1)', () => {
  const GONE_TIP = 'unknown (worktree already gone)';
  const runIdAt = (i: number): string => `run-01JB${String(i).padStart(22, '0')}`;
  const pathAt = (i: number): string => `/srv/fleet/worktrees/wt${i}`;

  /** `count` merged runs, each with its own work order and one collected attempt at `pathAt(i)`. */
  async function seedRuns(runtime: FleetCliRuntime, count: number): Promise<void> {
    await registerProfile(runtime);
    for (let i = 0; i < count; i += 1) {
      await runtime.execution.workOrderRepository.saveWorkOrder({
        id: `wo-${i}`,
        projectId: 'example-project',
        taskId: `task-${i}`,
        laneId: 'lane-1',
        repository: 'https://example.com/example.git',
        baseCommit: COMMIT,
        ownedPaths: ['packages/example'],
        policyRevision: 'pol-1',
        prerequisiteWorkOrderIds: [],
        state: 'merged',
        revision: 1,
        createdAtIso: NOW,
        updatedAtIso: NOW,
        risk: 'standard',
      });
      await runtime.execution.attemptRepository.saveAttempt({
        id: `attempt-${i}`,
        workOrderId: `wo-${i}`,
        kind: 'initial',
        fixNumber: 0,
        priorAttemptId: null,
        worktreePath: pathAt(i),
        baseCommit: COMMIT,
        state: 'collected',
        outcome: null,
        briefDigest: 'b'.repeat(64),
        briefPackagePath: '.lane/brief-package',
        sessionId: null,
        completionReceipt: null,
        artifacts: null,
        runner: RECORDED_HOST,
        createdAtIso: NOW,
        updatedAtIso: NOW,
      });
      const created = LaneRun.create({
        version: 1,
        runId: runIdAt(i),
        workOrderId: `wo-${i}`,
        tier: 2,
        seatPlanRef: 'c'.repeat(64),
        cursors: { 'first-pass': 0, fix: null, review: null },
        round: 0,
        attemptIds: [`attempt-${i}`],
        prNumber: null,
        parked: null,
        parkCount: 0,
        lease: null,
        revision: 1,
        runPolicyRevision: 'pol-1',
        branchName: `fleet/${runIdAt(i)}`,
      });
      if (!created.success) {
        throw new Error('fixture must be a valid LaneRun record');
      }
      expect(await runtime.conductor.laneRunRepository.create(created.value.toRecord())).toMatchObject({ outcome: 'saved' });
      expect(
        await runtime.conductor.laneRunJournal.append(
          laneRunConductEntry(`01JB${String(i + 1).padStart(22, '0')}`, runIdAt(i), 'merged', NOW),
        ),
      ).toMatchObject({ outcome: 'appended' });
    }
  }

  /** The production use case's own dependencies with the workspace swapped for a fake. */
  function useCaseWith(runtime: FleetCliRuntime, workspace: Record<string, unknown>): ReapLaneWorktreesUseCase {
    const deps = (runtime.conductor.reapLaneWorktrees as unknown as { deps: NonNullable<ConstructorParameters<typeof ReapLaneWorktreesUseCase>[0]> }).deps;
    return new ReapLaneWorktreesUseCase({ ...deps, workspace: workspace as never });
  }

  const listed = (paths: readonly string[], prunable: readonly string[] = []) => ({
    outcome: 'listed' as const,
    worktrees: [
      { path: '/srv/fleet/clone', head: COMMIT, branch: 'main', locked: false, prunable: false },
      ...paths.map((p) => ({ path: p, head: COMMIT, branch: null, locked: false, prunable: false })),
      ...prunable.map((p) => ({ path: p, head: COMMIT, branch: null, locked: false, prunable: true })),
    ],
  });

  it('700 gone and 50 present runs are all covered by one reap call: one listing, inspection only for the 50', async () => {
    const runtime = createFleetCliRuntime({});
    await seedRuns(runtime, 750);
    // The 700 oldest runs are gone; the 50 newest are still there.
    const present = Array.from({ length: 50 }, (_, k) => pathAt(700 + k));
    const listWorktrees = vi.fn(async () => listed(present));
    const inspectWorktreeForRemoval = vi.fn(async () => ({ outcome: 'unknown' as const }));
    const useCase = useCaseWith(runtime, { listWorktrees, inspectWorktreeForRemoval, removeWorktree: vi.fn(), archiveWorktreeHead: vi.fn() });
    const result = await useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW });
    expect(result.outcome).toBe('reaped');
    if (result.outcome !== 'reaped') {
      return;
    }
    expect(listWorktrees).toHaveBeenCalledTimes(1);
    expect(inspectWorktreeForRemoval).toHaveBeenCalledTimes(50);
    expect(result.alreadyRemoved).toHaveLength(700);
    expect(result.refused).toHaveLength(50);
    expect(result.nextCursor ?? null).toBeNull();
    // Gone runs carry the keyed marker (no path), so the next reap never lists or inspects them again.
    const entries = await runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-0');
    const marker = entries.find((e) => e.action === 'collect' && e.status === 'completed');
    expect(marker?.detail).toContain(`branch fleet/${runIdAt(0)} kept at ${GONE_TIP}`);
    expect(marker?.detail).not.toContain('/srv/');
    const again = await useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW });
    expect(inspectWorktreeForRemoval).toHaveBeenCalledTimes(100);
    expect(again.outcome === 'reaped' && again.alreadyRemoved.length).toBe(700);
  }, 120_000);

  it('resumes from the cursor across two calls and a cursor no longer in the list starts over', async () => {
    const runtime = createFleetCliRuntime({});
    await seedRuns(runtime, 6);
    const inspectWorktreeForRemoval = vi.fn(async () => ({ outcome: 'unknown' as const }));
    const useCase = useCaseWith(runtime, {
      listWorktrees: vi.fn(async () => listed([pathAt(0), pathAt(1), pathAt(2), pathAt(3), pathAt(4), pathAt(5)])),
      inspectWorktreeForRemoval,
      removeWorktree: vi.fn(),
      archiveWorktreeHead: vi.fn(),
    });
    const first = await useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW, deadlineAtMs: 1 });
    expect(first.outcome === 'reaped' && (first.nextCursor ?? null)).toBeNull(); // stopped before any run: no cursor invented
    // A deadline that lapses once three runs were inspected stops with the third run's id as the cursor.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (inspectWorktreeForRemoval.mock.calls.length >= 3 ? 10 : 0));
    let calls: number;
    try {
      const part = await useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW, deadlineAtMs: 5 });
      expect(part.outcome === 'reaped' && part.nextCursor).toBe(runIdAt(2));
      calls = inspectWorktreeForRemoval.mock.calls.length;
    } finally {
      clock.mockRestore();
    }
    const rest = await useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW, cursor: runIdAt(2) });
    expect(rest.outcome === 'reaped' && (rest.nextCursor ?? null)).toBeNull();
    expect(inspectWorktreeForRemoval.mock.calls.length - calls).toBe(3); // only runs 3, 4, 5
    const stale = await useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW, cursor: 'run-01JB99999999999999999999ZZ' });
    expect(inspectWorktreeForRemoval.mock.calls.length - calls).toBe(9); // a vanished cursor scans all six
    expect(stale.outcome).toBe('reaped');
  });

  it('an empty, unknown, malformed, null, non-array, throwing or timed-out listing falls back to per-run inspection and marks nothing gone', async () => {
    const answers: Record<string, () => Promise<unknown>> = {
      'empty list': async () => ({ outcome: 'listed', worktrees: [] }),
      unknown: async () => ({ outcome: 'unknown', reason: 'x' }),
      'malformed entry': async () => ({ outcome: 'listed', worktrees: [{ path: 'relative', prunable: false }] }),
      'missing prunable': async () => ({ outcome: 'listed', worktrees: [{ path: '/srv/fleet/clone' }] }),
      null: async () => null,
      'non-array': async () => ({ outcome: 'listed', worktrees: {} }),
      throws: async () => {
        throw new Error('boom');
      },
      'throwing getter': async () => ({ outcome: 'listed', get worktrees(): never { throw new Error('getter'); } }),
      'other root only': async () => listed(['/elsewhere/wt0']),
    };
    for (const [name, answer] of Object.entries(answers)) {
      const runtime = createFleetCliRuntime({});
      await seedRuns(runtime, 2);
      const listWorktrees = vi.fn(answer);
      const inspectWorktreeForRemoval = vi.fn(async () => ({ outcome: 'unknown' as const }));
      const result = await useCaseWith(runtime, { listWorktrees, inspectWorktreeForRemoval, removeWorktree: vi.fn(), archiveWorktreeHead: vi.fn() })
        .reapLaneWorktrees({ dryRun: false, nowIso: NOW });
      expect(result.outcome === 'reaped' && result.alreadyRemoved, name).toEqual([]);
      expect(inspectWorktreeForRemoval, name).toHaveBeenCalledTimes(2);
      expect(listWorktrees, name).toHaveBeenCalledTimes(1);
    }
  });

  it('a listing that times out falls back to per-run inspection', async () => {
    const runtime = createFleetCliRuntime({});
    await seedRuns(runtime, 2);
    const deps = (runtime.conductor.reapLaneWorktrees as unknown as { deps: NonNullable<ConstructorParameters<typeof ReapLaneWorktreesUseCase>[0]> }).deps;
    const inspectWorktreeForRemoval = vi.fn(async () => ({ outcome: 'unknown' as const }));
    const result = await new ReapLaneWorktreesUseCase({
      ...deps,
      storeCallTimeoutMs: 20,
      workspace: { listWorktrees: () => new Promise(() => undefined), inspectWorktreeForRemoval, removeWorktree: vi.fn(), archiveWorktreeHead: vi.fn() } as never,
    }).reapLaneWorktrees({ dryRun: false, nowIso: NOW });
    expect(result.outcome === 'reaped' && result.alreadyRemoved).toEqual([]);
    expect(inspectWorktreeForRemoval).toHaveBeenCalledTimes(2);
  });

  it('a path git prints with a trailing or doubled slash still matches; a prunable entry counts as gone', async () => {
    const runtime = createFleetCliRuntime({});
    await seedRuns(runtime, 3);
    const inspectWorktreeForRemoval = vi.fn(async () => ({ outcome: 'unknown' as const }));
    const useCase = useCaseWith(runtime, {
      listWorktrees: vi.fn(async () => listed([`${pathAt(0)}/`, '/srv/fleet//worktrees/wt1'], [pathAt(2)])),
      inspectWorktreeForRemoval,
      removeWorktree: vi.fn(),
      archiveWorktreeHead: vi.fn(),
    });
    const result = await useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW });
    expect(inspectWorktreeForRemoval).toHaveBeenCalledTimes(2); // wt0 and wt1 present
    expect(result.outcome === 'reaped' && result.alreadyRemoved).toEqual([{ runId: runIdAt(2) }]);
  });

  it('a dry run reads the listing but writes nothing; a missing listWorktrees keeps the per-run inspection', async () => {
    const runtime = createFleetCliRuntime({});
    await seedRuns(runtime, 2);
    const listWorktrees = vi.fn(async () => listed([pathAt(5)]));
    const inspectWorktreeForRemoval = vi.fn(async () => ({ outcome: 'unknown' as const }));
    const dry = await useCaseWith(runtime, { listWorktrees, inspectWorktreeForRemoval, removeWorktree: vi.fn(), archiveWorktreeHead: vi.fn() })
      .reapLaneWorktrees({ dryRun: true, nowIso: NOW });
    // Both worktrees are absent from the listing: a real run would record them gone, so the dry run reports them so.
    expect(dry.outcome === 'reaped' && dry.alreadyRemoved).toHaveLength(2);
    expect(dry.outcome === 'reaped' && dry.removed).toEqual([]);
    expect(listWorktrees).toHaveBeenCalledTimes(1);
    expect(inspectWorktreeForRemoval).not.toHaveBeenCalled();
    for (const attemptId of ['attempt-0', 'attempt-1']) {
      expect(await runtime.execution.executionJournal.listJournalEntriesForAttempt(attemptId)).toEqual([]);
    }
    const without = await useCaseWith(runtime, { inspectWorktreeForRemoval, removeWorktree: vi.fn(), archiveWorktreeHead: vi.fn() })
      .reapLaneWorktrees({ dryRun: false, nowIso: NOW });
    expect(inspectWorktreeForRemoval).toHaveBeenCalledTimes(2);
    expect(without.outcome === 'reaped' && without.alreadyRemoved).toEqual([]);
  });

  it('refuses an invalid cursor as invalid-request', async () => {
    const runtime = createFleetCliRuntime({});
    const useCase = useCaseWith(runtime, {});
    for (const cursor of ['', 'x'.repeat(257), 'run\u0000id', 7, {}, ['a']]) {
      expect(await useCase.reapLaneWorktrees({ dryRun: true, cursor } as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    const trap = { dryRun: true, get cursor(): never { throw new Error('trap'); } };
    expect(await useCase.reapLaneWorktrees(trap as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect((await useCase.reapLaneWorktrees({ dryRun: true, cursor: null })).outcome).toBe('reaped');
  });
});

describe('ReapLaneWorktreesUseCase merged runs with a fake workspace (GCMERGE1a)', () => {
  const RUN = 'run-01JB000000000000000000000A';
  const WT = '/srv/fleet/worktrees/wt1';
  const PATCH = `${WT}.attempt-fake-1.patch`;
  const idleRunner = {
    runnerForAttempt: () => ({
      ok: true,
      runner: { async inspectWorktreeRun() { return { state: 'idle' }; } } as never,
    }),
  };

  /** One run with one attempt; the journal and work order states and the attempt state are chosen. */
  async function seedOne(
    runtime: FleetCliRuntime,
    s: { journal: 'merged' | 'stopped' | 'parked'; order: 'merged' | 'stopped'; attempt: 'ended' | 'collected' },
  ): Promise<void> {
    await registerProfile(runtime);
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-fake-1', projectId: 'example-project', taskId: 'task-1', laneId: 'lane-1',
      repository: 'https://example.com/example.git', baseCommit: COMMIT, ownedPaths: ['packages/example'],
      policyRevision: 'pol-1', prerequisiteWorkOrderIds: [], state: s.order, revision: 1,
      createdAtIso: NOW, updatedAtIso: NOW, risk: 'standard',
    });
    await runtime.execution.attemptRepository.saveAttempt({
      id: 'attempt-fake-1', workOrderId: 'wo-fake-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
      worktreePath: WT, baseCommit: COMMIT, state: s.attempt, outcome: null, briefDigest: 'b'.repeat(64),
      briefPackagePath: '.lane/brief-package', sessionId: null, completionReceipt: null, artifacts: null,
      runner: RECORDED_HOST, createdAtIso: NOW, updatedAtIso: NOW,
    });
    const created = LaneRun.create({
      version: 1, runId: RUN, workOrderId: 'wo-fake-1', tier: 2, seatPlanRef: 'c'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-fake-1'],
      prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'pol-1',
      branchName: `fleet/${RUN}`,
    });
    if (!created.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    expect(await runtime.conductor.laneRunRepository.create(created.value.toRecord())).toMatchObject({ outcome: 'saved' });
    expect(
      await runtime.conductor.laneRunJournal.append(laneRunConductEntry('01JB0000000000000000000001', RUN, s.journal, NOW)),
    ).toMatchObject({ outcome: 'appended' });
  }

  const inspected = (status: { tracked?: number; untracked?: number; unmerged?: number } = {}, over: Record<string, unknown> = {}) => ({
    outcome: 'inspected' as const,
    facts: {
      head: COMMIT, branch: `fleet/${RUN}`,
      status: { tracked: 0, untracked: 0, unmerged: 0, ...status },
      locked: false, inProgressOperations: [], processInside: false,
      lastActivity: { iso: '2026-10-30T00:00:00.000Z', unknown: false },
      ...over,
    },
  });
  const CLEAN_TIP = 'd'.repeat(40);

  /** A fake workspace whose answers a test overrides; every method is a spy. */
  function fakeWorkspace(over: Record<string, unknown> = {}) {
    const ws = {
      inspectWorktreeForRemoval: vi.fn(async () => inspected()),
      removeWorktree: vi.fn(async () => ({ outcome: 'removed', branchTip: CLEAN_TIP })),
      archiveWorktreeHead: vi.fn(async () => ({ outcome: 'published' })),
      preserveWorktreeEdits: vi.fn(async () => ({ outcome: 'preserved', patchPath: PATCH, patchBytes: 10 })),
      verifySavedPatch: vi.fn(async () => true),
      resetWorktreeToHead: vi.fn(async () => ({ outcome: 'reset', headCommit: COMMIT })),
      removeUntrackedFiles: vi.fn(async () => ({ outcome: 'removed' })),
      ...over,
    };
    return ws;
  }

  function useCaseWith(runtime: FleetCliRuntime, workspace: Record<string, unknown>): ReapLaneWorktreesUseCase {
    const deps = (runtime.conductor.reapLaneWorktrees as unknown as { deps: NonNullable<ConstructorParameters<typeof ReapLaneWorktreesUseCase>[0]> }).deps;
    return new ReapLaneWorktreesUseCase({ ...deps, workspace: workspace as never, runnerForAttempt: idleRunner as never });
  }

  const gc = { dryRun: false, archiveUncollected: true, nowIso: NOW } as const;

  async function mergedRuntime(attempt: 'ended' | 'collected' = 'ended'): Promise<FleetCliRuntime> {
    const runtime = createFleetCliRuntime({});
    await seedOne(runtime, { journal: 'merged', order: 'merged', attempt });
    return runtime;
  }

  it('a merged ended run with zero idle time is removed through force-unsealed/archive-ref, with no patch entry when clean', async () => {
    const ws = fakeWorkspace();
    const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
    expect(result).toMatchObject({ outcome: 'reaped', removed: [{ runId: RUN, branchTip: CLEAN_TIP }], refused: [], skipped: [] });
    expect(result.outcome === 'reaped' && 'patchPath' in result.removed[0]!).toBe(false);
    expect(ws.removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ manifest: { kind: 'force-unsealed', attemptId: 'attempt-fake-1', approvalReference: 'archive-ref' } }),
    );
    expect(ws.preserveWorktreeEdits).not.toHaveBeenCalled();
  });

  it('stopped and parked runs with an ended attempt and less than seven idle days are still skipped', async () => {
    const stopped = createFleetCliRuntime({});
    await seedOne(stopped, { journal: 'stopped', order: 'stopped', attempt: 'ended' });
    const wsStopped = fakeWorkspace();
    const a = await useCaseWith(stopped, wsStopped).reapLaneWorktrees(gc);
    expect(a).toMatchObject({ removed: [], skipped: [{ runId: RUN, reason: 'attempt-uncollected' }] });
    const parked = createFleetCliRuntime({});
    await seedOne(parked, { journal: 'parked', order: 'merged', attempt: 'ended' });
    const b = await useCaseWith(parked, fakeWorkspace()).reapLaneWorktrees(gc);
    expect(b).toMatchObject({ removed: [], skipped: [{ runId: RUN, reason: 'run-not-terminal' }] });
    expect(wsStopped.inspectWorktreeForRemoval).not.toHaveBeenCalled();
  });

  it('a merged journal with a stopped work order does not take the merged path', async () => {
    const runtime = createFleetCliRuntime({});
    await seedOne(runtime, { journal: 'merged', order: 'stopped', attempt: 'ended' });
    const result = await useCaseWith(runtime, fakeWorkspace()).reapLaneWorktrees(gc);
    expect(result).toMatchObject({ removed: [], skipped: [{ runId: RUN, reason: 'attempt-uncollected' }] });
  });

  it('a dirty tracked worktree saves the patch, resets, re-inspects and only then removes; clean order is exact', async () => {
    const calls: string[] = [];
    let inspections = 0;
    const ws = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn(async () => {
        inspections += 1;
        calls.push(`inspect${inspections}`);
        return inspections === 1 ? inspected({ tracked: 2 }) : inspected({}, { lastActivity: { iso: '2026-10-30T01:00:00.000Z', unknown: false } });
      }),
      preserveWorktreeEdits: vi.fn(async () => { calls.push('preserve'); return { outcome: 'preserved', patchPath: PATCH, patchBytes: 10 }; }),
      resetWorktreeToHead: vi.fn(async () => { calls.push('reset'); return { outcome: 'reset', headCommit: COMMIT }; }),
      removeUntrackedFiles: vi.fn(async () => { calls.push('clean'); return { outcome: 'removed' }; }),
      removeWorktree: vi.fn(async () => { calls.push('remove'); return { outcome: 'removed', branchTip: CLEAN_TIP }; }),
    });
    const runtime = await mergedRuntime();
    const result = await useCaseWith(runtime, ws).reapLaneWorktrees(gc);
    expect(calls).toEqual(['inspect1', 'preserve', 'reset', 'inspect2', 'remove']);
    expect(ws.preserveWorktreeEdits).toHaveBeenCalledWith(expect.objectContaining({ worktreePath: WT, patchPath: PATCH }));
    // The removal uses the fresh activity read after the reset.
    expect(ws.removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ expectedLastActivityIso: '2026-10-30T01:00:00.000Z' }));
    expect(result).toMatchObject({ removed: [{ runId: RUN, branchTip: CLEAN_TIP, patchPath: PATCH }], refused: [] });
    const entries = await runtime.execution.executionJournal.listJournalEntriesForAttempt('attempt-fake-1');
    const detail = entries.map((e) => e.detail).join('\n');
    expect(detail).toContain('; patch=wt1.attempt-fake-1.patch');
    expect(detail).not.toContain('/srv/');
  });

  it('an untracked-only worktree saves the patch before the clean and never resets tracked files', async () => {
    const calls: string[] = [];
    let inspections = 0;
    const ws = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn(async () => { inspections += 1; return inspections === 1 ? inspected({ untracked: 3 }) : inspected(); }),
      preserveWorktreeEdits: vi.fn(async () => { calls.push('preserve'); return { outcome: 'preserved', patchPath: PATCH, patchBytes: 5 }; }),
      resetWorktreeToHead: vi.fn(async () => { calls.push('reset'); return { outcome: 'reset', headCommit: COMMIT }; }),
      removeUntrackedFiles: vi.fn(async () => { calls.push('clean'); return { outcome: 'removed' }; }),
    });
    const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
    expect(calls).toEqual(['preserve', 'clean']);
    expect(result).toMatchObject({ removed: [{ runId: RUN, patchPath: PATCH }] });
  });

  it('destination-exists moves to the next sibling patch name, and the fresh patch is accepted only when verifySavedPatch answers exactly true', async () => {
    const exists = { outcome: 'refused', reason: 'destination-exists' };
    const SIBLING = `${WT}.attempt-fake-1.1.patch`;
    const sibling = () => vi.fn(async (req: { patchPath: string }) => (req.patchPath === PATCH ? exists : { outcome: 'preserved', patchPath: req.patchPath, patchBytes: 10 }));
    const accepted = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn().mockResolvedValueOnce(inspected({ tracked: 1 })).mockResolvedValue(inspected()),
    });
    accepted.preserveWorktreeEdits = sibling() as never;
    const ok = await useCaseWith(await mergedRuntime(), accepted).reapLaneWorktrees(gc);
    expect(ok).toMatchObject({ removed: [{ runId: RUN, patchPath: SIBLING }] });
    expect(accepted.verifySavedPatch).toHaveBeenCalledTimes(1);
    expect(accepted.verifySavedPatch).toHaveBeenCalledWith(expect.objectContaining({ worktreePath: WT, patchPath: SIBLING }));
    for (const verdict of [false, null, 'true', 1, undefined]) {
      const ws = fakeWorkspace({
        inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })),
        verifySavedPatch: vi.fn(async () => verdict),
      });
      ws.preserveWorktreeEdits = sibling() as never;
      const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
      expect(result).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'patch-failed' }] });
      expect(ws.resetWorktreeToHead).not.toHaveBeenCalled();
      expect(ws.removeWorktree).not.toHaveBeenCalled();
    }
    const throwing = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })),
      verifySavedPatch: vi.fn(async () => { throw new Error('boom'); }),
    });
    throwing.preserveWorktreeEdits = sibling() as never;
    expect(await useCaseWith(await mergedRuntime(), throwing).reapLaneWorktrees(gc)).toMatchObject({ refused: [{ reason: 'patch-failed' }] });
  });

  it('when every patch name is taken (the base and siblings 1 to 8) nothing is reset or removed and no ninth name is tried', async () => {
    const ws = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })),
      preserveWorktreeEdits: vi.fn(async () => ({ outcome: 'refused', reason: 'destination-exists' })),
    });
    const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
    expect(result).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'patch-names-exhausted' }] });
    expect(ws.preserveWorktreeEdits).toHaveBeenCalledTimes(9);
    expect(ws.preserveWorktreeEdits).not.toHaveBeenCalledWith(expect.objectContaining({ patchPath: `${WT}.attempt-fake-1.9.patch` }));
    expect(ws.verifySavedPatch).not.toHaveBeenCalled();
    expect(ws.resetWorktreeToHead).not.toHaveBeenCalled();
    expect(ws.removeWorktree).not.toHaveBeenCalled();
  });

  it('every unusable preserve answer is patch-failed and nothing is reset, cleaned or removed', async () => {
    const hostile = { outcome: 'preserved', patchBytes: 4, get patchPath(): string { throw new Error('trap'); } };
    const answers: Record<string, () => Promise<unknown>> = {
      'git refused': async () => ({ outcome: 'refused', reason: 'git-refused' }),
      'nothing to preserve': async () => ({ outcome: 'refused', reason: 'nothing-to-preserve' }),
      error: async () => ({ outcome: 'error', reason: 'x' }),
      null: async () => null,
      undefined: async () => undefined,
      'wrong outcome': async () => ({ outcome: 'saved', patchPath: PATCH, patchBytes: 4 }),
      'zero bytes': async () => ({ outcome: 'preserved', patchPath: PATCH, patchBytes: 0 }),
      'negative bytes': async () => ({ outcome: 'preserved', patchPath: PATCH, patchBytes: -3 }),
      'string bytes': async () => ({ outcome: 'preserved', patchPath: PATCH, patchBytes: '4' }),
      'numeric path': async () => ({ outcome: 'preserved', patchPath: 7, patchBytes: 4 }),
      'throwing getter': async () => hostile,
      throws: async () => { throw new Error('boom'); },
    };
    for (const [name, answer] of Object.entries(answers)) {
      const ws = fakeWorkspace({
        inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1, untracked: 1 })),
        preserveWorktreeEdits: vi.fn(answer),
      });
      const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
      expect(result, name).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'patch-failed' }] });
      expect(ws.resetWorktreeToHead, name).not.toHaveBeenCalled();
      expect(ws.removeUntrackedFiles, name).not.toHaveBeenCalled();
      expect(ws.removeWorktree, name).not.toHaveBeenCalled();
    }
  });

  it('a timed-out preserve is patch-failed', async () => {
    const ws = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })),
      preserveWorktreeEdits: vi.fn(() => new Promise(() => undefined)),
    });
    const deps = (await mergedRuntime()).conductor.reapLaneWorktrees as unknown as { deps: ConstructorParameters<typeof ReapLaneWorktreesUseCase>[0] };
    const useCase = new ReapLaneWorktreesUseCase({ ...deps.deps!, workspace: ws as never, runnerForAttempt: idleRunner as never, storeCallTimeoutMs: 50 });
    const result = await useCase.reapLaneWorktrees(gc);
    expect(result).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'patch-failed' }] });
    expect(ws.removeWorktree).not.toHaveBeenCalled();
  });

  it('a reset or clean that fails after the patch is saved is patch-clean-failed and the worktree is kept', async () => {
    const failures: Record<string, Record<string, unknown>> = {
      'reset refused': { resetWorktreeToHead: vi.fn(async () => ({ outcome: 'refused', reason: 'git-refused' })) },
      'reset throws': { resetWorktreeToHead: vi.fn(async () => { throw new Error('boom'); }) },
      'reset null': { resetWorktreeToHead: vi.fn(async () => null) },
      'clean refused': { removeUntrackedFiles: vi.fn(async () => ({ outcome: 'refused', reason: 'git-refused' })) },
      'clean error': { removeUntrackedFiles: vi.fn(async () => ({ outcome: 'error', reason: 'x' })) },
      'clean throws': { removeUntrackedFiles: vi.fn(async () => { throw new Error('boom'); }) },
    };
    for (const [name, over] of Object.entries(failures)) {
      const ws = fakeWorkspace({ inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1, untracked: 1 })), ...over });
      const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
      expect(result, name).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'patch-clean-failed' }] });
      expect(ws.preserveWorktreeEdits, name).toHaveBeenCalledTimes(1);
      expect(ws.removeWorktree, name).not.toHaveBeenCalled();
    }
  });

  it('a worktree that is still dirty, or whose head moved, after the clean is refused and kept', async () => {
    const stillDirty = fakeWorkspace({ inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })) });
    expect(await useCaseWith(await mergedRuntime(), stillDirty).reapLaneWorktrees(gc)).toMatchObject({
      removed: [],
      refused: [{ runId: RUN, reason: 'dirty' }],
    });
    expect(stillDirty.removeWorktree).not.toHaveBeenCalled();
    const moved = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn().mockResolvedValueOnce(inspected({ tracked: 1 })).mockResolvedValue(inspected({}, { head: 'e'.repeat(40) })),
    });
    expect(await useCaseWith(await mergedRuntime(), moved).reapLaneWorktrees(gc)).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'busy' }] });
    const unreadable = fakeWorkspace({
      inspectWorktreeForRemoval: vi.fn().mockResolvedValueOnce(inspected({ tracked: 1 })).mockResolvedValue({ outcome: 'unknown' }),
    });
    expect(await useCaseWith(await mergedRuntime(), unreadable).reapLaneWorktrees(gc)).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'unknown:inspect-unanswered' }] });
    expect(unreadable.removeWorktree).not.toHaveBeenCalled();
  });

  it('a failed archive keeps a dirty merged worktree: nothing is patched, reset or removed', async () => {
    const answers: Record<string, [string, () => Promise<unknown>]> = {
      refused: ['archive-refused', async () => ({ outcome: 'refused', reason: 'unknown-commit' })],
      unknown: ['archive-unknown', async () => ({ outcome: 'unknown', reason: 'x' })],
      throws: ['archive-unknown', async () => { throw new Error('boom'); }],
      null: ['archive-unknown', async () => null],
      'archived without a ref': ['archive-unknown', async () => ({ outcome: 'archived' })],
      'archived with a foreign ref': ['archive-unknown', async () => ({ outcome: 'archived', ref: 'refs/heads/x' })],
    };
    for (const [name, [reason, answer]] of Object.entries(answers)) {
      const ws = fakeWorkspace({
        inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })),
        archiveWorktreeHead: vi.fn(answer),
      });
      const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
      expect(result, name).toMatchObject({ removed: [], refused: [{ runId: RUN, reason }] });
      expect(ws.preserveWorktreeEdits, name).not.toHaveBeenCalled();
      expect(ws.resetWorktreeToHead, name).not.toHaveBeenCalled();
      expect(ws.removeWorktree, name).not.toHaveBeenCalled();
    }
  });

  it('detached, branch-mismatch, locked and busy merged worktrees are refused even when dirty', async () => {
    const cases: [string, Record<string, unknown>][] = [
      ['detached', { branch: null }],
      ['branch-mismatch', { branch: 'main' }],
      ['locked', { locked: true }],
      ['busy', { inProgressOperations: ['rebase'] }],
      ['busy', { processInside: true }],
      ['unknown:process-probe', { processInside: null }],
    ];
    for (const [reason, over] of cases) {
      const ws = fakeWorkspace({ inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 }, over)) });
      const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees(gc);
      expect(result, reason).toMatchObject({ removed: [], refused: [{ runId: RUN, reason }] });
      expect(ws.preserveWorktreeEdits, reason).not.toHaveBeenCalled();
    }
  });

  it('a dirty merged worktree with any of the four patch ports missing is refused not-configured and kept, even on a dry run', async () => {
    for (const missing of ['preserveWorktreeEdits', 'verifySavedPatch', 'resetWorktreeToHead', 'removeUntrackedFiles']) {
      for (const dryRun of [false, true]) {
        const ws = fakeWorkspace({ inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })), [missing]: undefined });
        const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees({ ...gc, dryRun });
        expect(result, `${missing} ${dryRun}`).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'not-configured' }] });
        expect(ws.removeWorktree).not.toHaveBeenCalled();
      }
    }
  });

  it('a dry run lists a dirty merged worktree without patching, resetting or removing', async () => {
    const ws = fakeWorkspace({ inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })) });
    const result = await useCaseWith(await mergedRuntime(), ws).reapLaneWorktrees({ ...gc, dryRun: true });
    expect(result).toMatchObject({ dryRun: true, removed: [{ runId: RUN, branchTip: null }], refused: [] });
    expect(ws.preserveWorktreeEdits).not.toHaveBeenCalled();
    expect(ws.resetWorktreeToHead).not.toHaveBeenCalled();
    expect(ws.removeWorktree).not.toHaveBeenCalled();
  });

  it('a dirty worktree of a stopped run, or of a merged run outside conductor gc, stays refused dirty', async () => {
    const stopped = createFleetCliRuntime({});
    await seedOne(stopped, { journal: 'stopped', order: 'stopped', attempt: 'collected' });
    const wsA = fakeWorkspace({ inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })) });
    expect(await useCaseWith(stopped, wsA).reapLaneWorktrees(gc)).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'dirty' }] });
    const wsB = fakeWorkspace({ inspectWorktreeForRemoval: vi.fn(async () => inspected({ tracked: 1 })) });
    const merged = await mergedRuntime('collected');
    expect(await useCaseWith(merged, wsB).reapLaneWorktrees({ dryRun: false, nowIso: NOW })).toMatchObject({ removed: [], refused: [{ runId: RUN, reason: 'dirty' }] });
    expect(wsA.preserveWorktreeEdits).not.toHaveBeenCalled();
    expect(wsB.preserveWorktreeEdits).not.toHaveBeenCalled();
  });

  it('runIds bounds a pass to the named runs and rejects hostile values', async () => {
    const runtime = await mergedRuntime('collected');
    const ws = fakeWorkspace();
    const useCase = useCaseWith(runtime, ws);
    const other = await useCase.reapLaneWorktrees({ ...gc, runIds: ['run-01JB000000000000000000000Z'] });
    expect(other).toMatchObject({ outcome: 'reaped', removed: [], refused: [], skipped: [] });
    expect(ws.inspectWorktreeForRemoval).not.toHaveBeenCalled();
    const named = await useCase.reapLaneWorktrees({ ...gc, runIds: [RUN] });
    expect(named).toMatchObject({ removed: [{ runId: RUN }] });
    const sparse: unknown[] = [RUN];
    sparse.length = 3;
    const liar = Object.assign([RUN], { length: 9_999_999 });
    const getterArray: string[] = [];
    Object.defineProperty(getterArray, 0, { get: () => { throw new Error('trap'); }, enumerable: true });
    const bad: unknown[] = [
      42, 'x', {}, sparse, liar, getterArray, [7], ['not-a-run-id'], [RUN, null],
      Array.from({ length: 4097 }, () => RUN),
      Object.assign([RUN], { extra: 1 }),
    ];
    for (const runIds of bad) {
      expect(await useCase.reapLaneWorktrees({ ...gc, runIds } as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    const polluted = JSON.parse('{"dryRun":true,"__proto__":{"runIds":["x"]}}') as unknown;
    expect(await useCase.reapLaneWorktrees(polluted as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await useCase.execute({ ...gc, runIds: 5 })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await useCase.execute({ dryRun: true, runIds: [] })).toMatchObject({ outcome: 'reaped', removed: [], skipped: [] });
  });
});
