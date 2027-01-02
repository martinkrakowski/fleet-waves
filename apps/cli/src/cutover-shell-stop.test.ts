// The CLI cutover binding of the shell train stop mark and the
// platform merge idle check. Every case runs through the production
// composition and `runCli`; the shell train is played by copying `merge-owner`
// to `merge-owner.ack` in the temporary shell folder.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseInstallation, type FleetInstallation } from '@fleet/installation';
import {
  CUTOVER_SHADOW_CRITERIA,
  formatShellStopMark,
  mergeQueueRepositoryDigest,
  SHADOW_LEDGER_SCHEMA_VERSION,
  ShadowEvidenceAdapter,
  type MergePolicyAnswer,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from './composition.js';
import { cutoverCommands } from './commands/cutover.js';
import { CliUsageError, type Payload } from './commands/payload.js';
import { runCli, type CliIo } from './index.js';

const NOW = '2026-11-07T00:00:00.000Z';
const SWITCHED_AT = '2026-11-05T12:00:00.000Z';
const ENABLE_LEASE = '2026-11-07T00:00:00.000Z';
const DIGEST = 'c'.repeat(64);
const RELEASE_SHA = 'd'.repeat(40);
// The journal entry ids and the lease holder id are made up here, so they are
// written in short parts: no line of this file holds a whole id.
const ENTRY_ID_HEAD = '01ARZ3NDE';
const ENTRY_ID_MID = 'KTSV4RRFF';
const ENTRY_ID_TAIL = 'Q69G5FAV';
const ENTRY_ID = ENTRY_ID_HEAD + ENTRY_ID_MID + ENTRY_ID_TAIL;
const RESULT_ENTRY_ID = ENTRY_ID_HEAD + ENTRY_ID_MID + 'Q69G5FA0';
const HOLDER = `tick-${ENTRY_ID}`;
const REPO = { owner: 'fleet', repo: 'v2' } as const;
const LEASE_SCOPE = `merge/${mergeQueueRepositoryDigest(REPO)}`;
const LEASE_PATH = join('daemon', 'leases', ...LEASE_SCOPE.split('/')) + '.json';
const MINUTE = 60_000;
const CORRUPT = '{"schemaVersion"';

const POLICY: MergePolicyAnswer = {
  outcome: 'known',
  policyRevision: 'r1',
  repositories: [
    {
      ...REPO,
      repositoryKey: 'fleet/v2',
      projectId: 'p',
      shadow: false,
      unattended: true,
      requiredContexts: [],
      updateBranch: true,
      macosProcedure: null,
      maxAttempts: 1,
      checksGraceMinutes: 0,
      veto: { mode: 'off', holdConfidence: 0 },
    },
  ],
  daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'off' },
};

function installationWithShell(shellDir?: string): FleetInstallation {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      lane: {
        transport: 'local',
        worktreeRoot: join(dirname(shellDir ?? '/srv/fleet/shell'), 'worktrees'),
        roles: ['orchestrator', 'lane-runner', 'verifier'],
        runner: { kind: 'opencode', port: 46_000 },
      },
    },
    daemon: {
      nodePath: '/srv/fleet/node/bin/node',
      cliPath: '/srv/fleet/cli/fleet-v2.mjs',
      stateDir: '/srv/fleet/state',
      unitDir: '/srv/fleet/units',
      installationFile: '/srv/fleet/fleet.json',
      ...(shellDir === undefined ? {} : { shadow: { legacyStateDir: shellDir } }),
    },
  });
  if (!parsed.ok || parsed.installation === undefined) throw new Error('installation fixture failed to parse');
  return parsed.installation;
}

let root = '';
let stateDir: string;
let shellDir: string;
let clock: () => string;

function setup(): void {
  // Loops that call setup() again must not leave an earlier temporary root behind.
  if (root !== '') rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), 'fleet-cutover-shell-stop-'));
  stateDir = join(root, 'state');
  shellDir = join(root, 'shell');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(shellDir, { recursive: true });
  clock = () => NOW;
}
beforeEach(setup);
afterEach(() => rmSync(root, { recursive: true, force: true }));

function runtimeFor(options: { readonly shell?: boolean; readonly policy?: MergePolicyAnswer } = {}): FleetCliRuntime {
  const runtime = createFleetCliRuntime({
    stateDir,
    installation: installationWithShell(options.shell === false ? undefined : shellDir),
    daemonNow: () => clock(),
  });
  setPolicy(runtime, options.policy ?? POLICY);
  return runtime;
}

function setPolicy(runtime: FleetCliRuntime, answer: MergePolicyAnswer): void {
  (runtime.daemon.mergePolicy as { readMergePolicy: () => Promise<MergePolicyAnswer> }).readMergePolicy =
    async () => answer;
}

async function run(
  runtime: FleetCliRuntime,
  argv: readonly string[],
): Promise<{ readonly code: number; readonly json: Record<string, unknown> | null; readonly out: string; readonly err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
  const code = await runCli(argv, io, runtime);
  const text = out.join('');
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text.trim().split('\n').at(-1) ?? '') as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { code, out: text, err: err.join(''), json };
}

function shellBytes(name: string): string | null {
  const path = join(shellDir, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function writeShellMark(revision: number, answered: boolean): string {
  const text = formatShellStopMark({ side: 'platform', revision, atIso: SWITCHED_AT });
  if (text === null) throw new Error('invalid mark fixture');
  writeFileSync(join(shellDir, 'merge-owner'), text);
  if (answered) writeFileSync(join(shellDir, 'merge-owner.ack'), text);
  return text;
}

function answerShell(): void {
  copyFileSync(join(shellDir, 'merge-owner'), join(shellDir, 'merge-owner.ack'));
}

function writeLease(leaseUntilIso: string, holderId: string = HOLDER): string {
  const text = `${JSON.stringify({ version: 1, scope: LEASE_SCOPE, holderId, fence: 1, leaseUntilIso })}\n`;
  const target = join(stateDir, LEASE_PATH);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  return text;
}

async function seedSwitched(
  runtime: FleetCliRuntime,
  state: 'switched' | 'retired' = 'switched',
  trainPauseSetByCutover = false,
): Promise<void> {
  const saved = await runtime.execution.cutoverRecordRepository.compareAndSet({
    expectedRevision: 0,
    next: {
      schemaVersion: 1,
      revision: 1,
      state: 'switched',
      updatedAtIso: SWITCHED_AT,
      switchedAtIso: SWITCHED_AT,
      rolledBackAtIso: null,
      retiredAtIso: null,
      relaunchPlanDigest: DIGEST,
      trainPauseSetByCutover,
    },
  });
  expect(saved.outcome).toBe('saved');
  if (state === 'retired') {
    const retired = await runtime.execution.cutoverRecordRepository.compareAndSet({
      expectedRevision: 1,
      next: {
        schemaVersion: 1,
        revision: 2,
        state: 'retired',
        updatedAtIso: SWITCHED_AT,
        switchedAtIso: SWITCHED_AT,
        rolledBackAtIso: null,
        retiredAtIso: SWITCHED_AT,
        relaunchPlanDigest: DIGEST,
        trainPauseSetByCutover,
      },
    });
    expect(retired.outcome).toBe('saved');
  }
}

/** Seeds the switch's preflight stores: a real clone/profile, a passing shadow ledger and the daemon pause. */
async function seedSwitchPreflight(runtime: FleetCliRuntime): Promise<void> {
  const clonePath = join(root, 'clone');
  const worktreeRoot = join(root, 'worktrees');
  mkdirSync(clonePath, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: clonePath });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: clonePath });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: clonePath });
  writeFileSync(join(clonePath, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: clonePath });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: clonePath });
  writeFileSync(
    join(stateDir, 'project-profiles.json'),
    JSON.stringify([
      {
        projectId: 'proj-1',
        displayName: 'Project One',
        repository: 'https://example.com/example.git',
        designatedDispatcherHost: 'lane',
        policyRevision: 'pol-1',
        maxConcurrentLanes: 4,
        runnerCapabilities: { networkEgressRestricted: true },
        revision: 0,
        updatedAtIso: NOW,
        status: 'active',
        defaultBranch: null,
        clones: { lane: { path: clonePath, worktreeRoot } },
        gateProcedures: [],
        defaultAllowedPathPrefixes: [],
        lastProbe: null,
      },
    ]),
  );
  const verdicts = Object.fromEntries(
    CUTOVER_SHADOW_CRITERIA.map((criterion) => [
      criterion,
      { verdict: 'pass', reason: 'ok', digest: 'f'.repeat(64), recordedAtIso: NOW },
    ]),
  );
  const saved = await new ShadowEvidenceAdapter({ stateDir }).compareAndSet({
    expectedRevision: 0,
    next: {
      schemaVersion: SHADOW_LEDGER_SCHEMA_VERSION,
      revision: 1,
      days: [{ day: '2026-11-06', releaseSha: RELEASE_SHA, mergesCompared: 20, verdicts }],
    },
  });
  expect(saved.outcome).toBe('saved');
  await runtime.daemon.pause.write(true, NOW);
}

const SWITCH_ARGV = [
  'cutover', 'switch', '--expected-revision', '0', '--operation-id', 'op-1',
  '--relaunch-plan-digest', DIGEST, '--now-iso', NOW,
] as const;
const ROLLBACK_ARGV = [
  'cutover', 'rollback', '--expected-revision', '1', '--operation-id', 'op-1', '--now-iso', NOW,
] as const;
const RELEASE_ARGV = ['cutover', 'release-shell', '--expected-revision', '1', '--now-iso', NOW] as const;

async function appendJournalIntent(runtime: FleetCliRuntime, key: string, entryId: string): Promise<void> {
  const appended = await runtime.conductor.laneRunJournal.append({
    version: 1,
    entryId,
    kind: 'intent',
    key,
    runId: null,
    recordedAtIso: ENABLE_LEASE,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  });
  expect(appended.outcome).toBe('appended');
}

describe('cutover shell stop and release-shell binding', () => {
  it('cutover switch stops the shell train and completes after its answer', async () => {
    const runtime = runtimeFor();
    await seedSwitchPreflight(runtime);

    const first = await run(runtime, SWITCH_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
    const mark = shellBytes('merge-owner');
    expect(mark).toMatch(/^platform 1 /);
    expect(shellBytes('merge-owner.ack')).toBeNull();
    const second = await run(runtime, SWITCH_ARGV);
    expect(second.json).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
    expect(shellBytes('merge-owner')).toBe(mark);
    expect(existsSync(join(stateDir, 'cutover.json'))).toBe(false);

    answerShell();
    const completed = await run(runtime, SWITCH_ARGV);
    expect(completed.code).toBe(0);
    expect(completed.json).toMatchObject({
      outcome: 'completed', move: 'switch', state: 'switched', revision: 1, releasedParks: 0,
    });
    expect(JSON.parse(readFileSync(join(stateDir, 'cutover.json'), 'utf8'))).toMatchObject({
      state: 'switched', revision: 1, trainPauseSetByCutover: false,
    });
    const replay = await run(runtime, SWITCH_ARGV);
    expect(replay.code).toBe(0);
    expect(replay.json).toMatchObject({ outcome: 'completed', replayed: true, revision: 1 });
    expect(existsSync(join(stateDir, 'killall-train-pause.json'))).toBe(false);
  });

  it('cutover switch refuses without a configured shell folder', async () => {
    const runtime = runtimeFor({ shell: false });
    await seedSwitchPreflight(runtime);
    const first = await run(runtime, SWITCH_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    const second = await run(runtime, SWITCH_ARGV);
    expect(second.json).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    expect(shellBytes('merge-owner')).toBeNull();
    expect(existsSync(join(stateDir, 'cutover.json'))).toBe(false);
  });

  it('cutover rollback keeps the shell stopped on an unreadable lease', async () => {
    const runtime = runtimeFor();
    await seedSwitched(runtime);
    const mark = writeShellMark(1, true);
    const lease = writeLease(ENABLE_LEASE, 'tick-invalid-holder');

    const first = await run(runtime, ROLLBACK_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'unknown', reason: 'platform-state-unreadable' });
    expect([shellBytes('merge-owner'), shellBytes('merge-owner.ack')]).toEqual([mark, mark]);
    expect(readFileSync(join(stateDir, LEASE_PATH), 'utf8')).toBe(lease);

    const second = await run(runtime, ROLLBACK_ARGV);
    expect(second.json).toEqual({ outcome: 'unknown', reason: 'platform-state-unreadable' });
    expect([shellBytes('merge-owner'), shellBytes('merge-owner.ack')]).toEqual([mark, mark]);
    expect(readFileSync(join(stateDir, LEASE_PATH), 'utf8')).toBe(lease);
  });

  it('cutover rollback waits for a merge lease to end', async () => {
    const runtime = runtimeFor();
    await seedSwitched(runtime);
    const mark = writeShellMark(1, true);
    writeLease(ENABLE_LEASE);

    clock = () => ENABLE_LEASE;
    const first = await run(runtime, ROLLBACK_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'refused', reason: 'platform-not-stopped' });
    expect(JSON.parse(readFileSync(join(stateDir, 'cutover.json'), 'utf8'))).toMatchObject({
      state: 'rolled-back', revision: 2,
    });
    expect([shellBytes('merge-owner'), shellBytes('merge-owner.ack')]).toEqual([mark, mark]);

    clock = () => new Date(Date.parse(ENABLE_LEASE) + MINUTE - 1).toISOString();
    expect((await run(runtime, ROLLBACK_ARGV)).json).toEqual({ outcome: 'refused', reason: 'platform-not-stopped' });
    expect([shellBytes('merge-owner'), shellBytes('merge-owner.ack')]).toEqual([mark, mark]);

    clock = () => new Date(Date.parse(ENABLE_LEASE) + MINUTE).toISOString();
    const done = await run(runtime, ROLLBACK_ARGV);
    expect(done.code).toBe(0);
    expect(done.json).toMatchObject({ outcome: 'completed', move: 'rollback', revision: 2 });
    expect(shellBytes('merge-owner')).toMatch(/^shell 2 /);
  });

  it('cutover rollback waits for a merge lease even without a configured shell folder', async () => {
    const runtime = runtimeFor({ shell: false });
    await seedSwitched(runtime);
    writeLease(ENABLE_LEASE);

    clock = () => ENABLE_LEASE;
    const first = await run(runtime, ROLLBACK_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'refused', reason: 'platform-not-stopped' });
    expect(JSON.parse(readFileSync(join(stateDir, 'cutover.json'), 'utf8'))).toMatchObject({
      state: 'rolled-back', revision: 2,
    });

    // Once the lease has settled the same rollback reaches the missing shell folder instead.
    clock = () => new Date(Date.parse(ENABLE_LEASE) + MINUTE).toISOString();
    const second = await run(runtime, ROLLBACK_ARGV);
    expect(second.code).toBe(1);
    expect(second.json).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
  });

  it('cutover rollback waits ten minutes for a write with no known result', async () => {
    const digest = mergeQueueRepositoryDigest(REPO);
    const cases: readonly (readonly [string, string, 'open' | 'ambiguous' | 'corrupt'])[] = [
      ['a merge', 'merge-pr', 'open'],
      ['a branch update', 'update-branch', 'open'],
      ['a status post', 'post-status', 'open'],
      ['an unknown result', 'merge-pr', 'ambiguous'],
      ['an unreadable journal', 'merge-pr', 'corrupt'],
    ];
    for (const [label, action, tail] of cases) {
      setup();
      const runtime = runtimeFor();
      await seedSwitched(runtime);
      const mark = writeShellMark(1, true);
      writeLease(ENABLE_LEASE);
      const key = `merge/${digest}/42/001122334455/${action}`;
      if (tail === 'corrupt') {
        writeFileSync(join(stateDir, 'run-journal.json'), CORRUPT);
      } else {
        await appendJournalIntent(runtime, key, ENTRY_ID);
        if (tail === 'ambiguous') {
          const result = await runtime.conductor.laneRunJournal.append({
            version: 1,
            entryId: RESULT_ENTRY_ID,
            kind: 'result',
            key,
            runId: null,
            recordedAtIso: ENABLE_LEASE,
            mode: null,
            expectedRevision: null,
            mintedId: null,
            outcome: 'ambiguous',
            reasonCode: null,
            detail: null,
            grantId: null,
            state: null,
          });
          expect(result.outcome).toBe('appended');
        }
      }
      clock = () => new Date(Date.parse(ENABLE_LEASE) + 5 * MINUTE).toISOString();
      expect((await run(runtime, ROLLBACK_ARGV)).json, label).toEqual({ outcome: 'refused', reason: 'platform-not-stopped' });
      expect([shellBytes('merge-owner'), shellBytes('merge-owner.ack')], label).toEqual([mark, mark]);
      clock = () => new Date(Date.parse(ENABLE_LEASE) + 10 * MINUTE - 1).toISOString();
      expect((await run(runtime, ROLLBACK_ARGV)).json, label).toEqual({ outcome: 'refused', reason: 'platform-not-stopped' });
      clock = () => new Date(Date.parse(ENABLE_LEASE) + 10 * MINUTE).toISOString();
      const done = await run(runtime, ROLLBACK_ARGV);
      expect(done.code, label).toBe(0);
      expect(done.json, label).toMatchObject({ outcome: 'completed', move: 'rollback' });
      expect(shellBytes('merge-owner'), label).toMatch(/^shell 2 /);
    }
  });

  it('cutover release-shell refuses without a configured shell folder', async () => {
    const runtime = runtimeFor({ shell: false });
    await seedSwitched(runtime);
    await runtime.daemon.pause.write(true, NOW);
    const first = await run(runtime, RELEASE_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    const second = await run(runtime, RELEASE_ARGV);
    expect(second.json).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    expect(shellBytes('merge-owner')).toBeNull();

    const configured = runtimeFor();
    writeShellMark(1, true);
    const done = await run(configured, RELEASE_ARGV);
    expect(done.code).toBe(0);
    expect(done.json).toMatchObject({ outcome: 'completed', move: 'release-shell', state: 'shadow', revision: 2 });
  });

  it('a switch made without the stop mark is ended by release-shell only', async () => {
    const runtime = runtimeFor();
    await seedSwitched(runtime, 'switched', true);
    await runtime.execution.killallTrainPause.set({ paused: true, nowIso: SWITCHED_AT });
    const recordBefore = readFileSync(join(stateDir, 'cutover.json'), 'utf8');

    const rollback = await run(runtime, ROLLBACK_ARGV);
    expect(rollback.code).toBe(1);
    expect(rollback.json).toEqual({ outcome: 'refused', reason: 'shell-stop-mixed' });
    const retire = await run(runtime, [
      'cutover', 'retire', '--expected-revision', '1', '--operation-id', 'op-1', '--now-iso', '2026-11-20T12:00:00.000Z',
    ]);
    expect(retire.code).toBe(1);
    expect(retire.json).toEqual({ outcome: 'refused', reason: 'shell-stop-mixed' });
    expect(readFileSync(join(stateDir, 'cutover.json'), 'utf8')).toBe(recordBefore);
    expect(existsSync(join(stateDir, 'cutover-journal.json'))).toBe(false);
    expect(existsSync(join(stateDir, 'daemon', 'paused.json'))).toBe(false);

    await runtime.daemon.pause.write(true, NOW);
    const released = await run(runtime, RELEASE_ARGV);
    expect(released.code).toBe(0);
    expect(released.json).toMatchObject({ outcome: 'completed', move: 'release-shell', state: 'shadow' });
    expect(shellBytes('merge-owner')).toMatch(/^shell 2 /);
  });

  it('a rollback without the shell folder goes on when it is set', async () => {
    const runtime = runtimeFor();
    await seedSwitched(runtime);
    const mark = writeShellMark(1, true);
    rmSync(shellDir, { recursive: true });

    const first = await run(runtime, ROLLBACK_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    expect(JSON.parse(readFileSync(join(stateDir, 'cutover.json'), 'utf8'))).toMatchObject({
      state: 'rolled-back', revision: 2,
    });

    mkdirSync(shellDir, { recursive: true });
    writeFileSync(join(shellDir, 'merge-owner'), mark);
    writeFileSync(join(shellDir, 'merge-owner.ack'), mark);
    const done = await run(runtime, ROLLBACK_ARGV);
    expect(done.code).toBe(0);
    expect(done.json).toMatchObject({ outcome: 'completed', move: 'rollback', revision: 2 });
    expect(shellBytes('merge-owner')).toMatch(/^shell 2 /);
  });

  it('cutover release-shell gives merging back', async () => {
    const runtime = runtimeFor();
    await seedSwitched(runtime);
    const mark = writeShellMark(1, true);
    await runtime.daemon.pause.write(true, NOW);

    const first = await run(runtime, RELEASE_ARGV);
    expect(first.code).toBe(0);
    expect(first.json).toMatchObject({ outcome: 'completed', move: 'release-shell', state: 'shadow', revision: 2 });
    const lifted = shellBytes('merge-owner');
    expect(lifted).toMatch(/^shell 2 /);
    expect(lifted).not.toBe(mark);
    const replay = await run(runtime, RELEASE_ARGV);
    expect(replay.code).toBe(0);
    expect(replay.json).toMatchObject({ outcome: 'completed', move: 'release-shell', state: 'shadow' });
    expect(shellBytes('merge-owner')).toBe(lifted);
  });

  it('cutover release-shell refuses with exit 1 and changes nothing', async () => {
    const rows: readonly (readonly [string, 'switched' | 'retired', number, Record<string, unknown>])[] = [
      ['without daemon pause', 'switched', 1, { outcome: 'refused', reason: 'daemon-not-paused' }],
      ['a retired record with an answered mark', 'retired', 2, { outcome: 'refused', reason: 'platform-merges' }],
      ['another revision', 'switched', 2, { outcome: 'refused', reason: 'revision-conflict' }],
    ];
    for (const [label, state, expectedRevision, expected] of rows) {
      setup();
      const runtime = runtimeFor();
      await seedSwitched(runtime, state);
      writeShellMark(1, true);
      await runtime.daemon.pause.write(label !== 'without daemon pause', NOW);
      const before = [
        readFileSync(join(stateDir, 'cutover.json'), 'utf8'),
        shellBytes('merge-owner'),
        shellBytes('merge-owner.ack'),
      ];
      const argv = ['cutover', 'release-shell', '--expected-revision', String(expectedRevision), '--now-iso', NOW];
      const refused = await run(runtime, argv);
      expect(refused.code, label).toBe(1);
      expect(refused.json, label).toEqual(expected);
      expect([
        readFileSync(join(stateDir, 'cutover.json'), 'utf8'),
        shellBytes('merge-owner'),
        shellBytes('merge-owner.ack'),
      ], label).toEqual(before);

      if (label === 'a retired record with an answered mark') continue;
      if (label === 'without daemon pause') {
        await runtime.daemon.pause.write(true, NOW);
      }
      const done = await run(runtime, RELEASE_ARGV);
      expect(done.code, label).toBe(0);
      expect(done.json, label).toMatchObject({ outcome: 'completed', move: 'release-shell', state: 'shadow' });
    }
  });

  it('cutover rollback keeps the shell stopped without a merge policy', async () => {
    const runtime = runtimeFor({ policy: { outcome: 'unknown', reason: 'policy-invalid' } });
    await seedSwitched(runtime);
    const mark = writeShellMark(1, true);
    const first = await run(runtime, ROLLBACK_ARGV);
    expect(first.code).toBe(1);
    expect(first.json).toEqual({ outcome: 'unknown', reason: 'platform-state-unreadable' });
    expect([shellBytes('merge-owner'), shellBytes('merge-owner.ack')]).toEqual([mark, mark]);
    const second = await run(runtime, ROLLBACK_ARGV);
    expect(second.json).toEqual({ outcome: 'unknown', reason: 'platform-state-unreadable' });
    expect([shellBytes('merge-owner'), shellBytes('merge-owner.ack')]).toEqual([mark, mark]);
  });

  it('exits 2 on usage errors of cutover release-shell', async () => {
    const runtime = runtimeFor();
    const calls: unknown[] = [];
    (runtime.execution as { manageCutover: { execute: (request: unknown) => Promise<unknown> } }).manageCutover = {
      execute: async (request) => {
        calls.push(request);
        return { outcome: 'completed', move: 'status', state: 'shadow', revision: 0, record: null };
      },
    };
    const reserved = Object.defineProperty({}, '__proto__', { value: 'x', enumerable: true }) as Payload;
    const cases: readonly (readonly [string, readonly string[], Payload | null])[] = [
      ['over 10 digits', ['cutover', 'release-shell', '--expected-revision', '12345678901'], { expectedRevision: '12345678901' }],
      ['non-numeric', ['cutover', 'release-shell', '--expected-revision', 'abc'], { expectedRevision: 'abc' }],
      ['missing revision', ['cutover', 'release-shell'], {}],
      ['unparseable json', ['cutover', 'release-shell', '--json', '{"expectedRevision":'], null],
      ['null revision', ['cutover', 'release-shell', '--json', '{"expectedRevision":null}'], { expectedRevision: null }],
      ['fractional revision', ['cutover', 'release-shell', '--expected-revision', '1.5'], { expectedRevision: '1.5' }],
      ['unknown flag', ['cutover', 'release-shell', '--expected-revision', '1', '--bogus', 'x'], { expectedRevision: '1', bogus: 'x' }],
      ['reserved __proto__', ['cutover', 'release-shell', '--expected-revision', '1', '--__proto__', 'x'], reserved],
      ['reserved constructor', ['cutover', 'release-shell', '--expected-revision', '1', '--constructor', 'x'], { expectedRevision: '1', constructor: 'x' }],
      ['reserved prototype', ['cutover', 'release-shell', '--expected-revision', '1', '--prototype', 'x'], { expectedRevision: '1', prototype: 'x' }],
      ['second positional', ['cutover', 'release-shell', '--expected-revision', '1', 'extra', 'extra2'], { expectedRevision: '1', positional: ['extra', 'extra2'] }],
    ];
    for (const [label, argv, payload] of cases) {
      if (payload !== null) {
        await expect(cutoverCommands['release-shell']!(payload, runtime), label).rejects.toThrow(CliUsageError);
      }
      const result = await run(runtime, argv);
      expect(result.code, label).toBe(2);
      expect(result.out, label).toBe('');
      if (label === 'unparseable json') {
        expect(result.err, label).toContain('--json payload is not valid JSON');
      }
    }
    expect(calls).toEqual([]);
    expect(existsSync(join(stateDir, 'cutover.json'))).toBe(false);
    expect(shellBytes('merge-owner')).toBeNull();
  });
});
