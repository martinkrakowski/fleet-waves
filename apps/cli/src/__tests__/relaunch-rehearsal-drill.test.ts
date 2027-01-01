/**
 * A rehearsal drill for `relaunch plan` and `relaunch apply` over one real git
 * clone with three linked worktrees of three different kinds: a conducted lane
 * (a live run record, never touched), an attempt-recorded lane (save, abort,
 * adopt, redispatch) and an unrecorded idle worktree (save, adopt,
 * redispatch). The whole sequence runs through `createFleetCliRuntime` and
 * `runCli` over the real owner grant flow, with a Node stand-in for the
 * bundled `ocm-run`. The drill itself computes the edit comparison no command
 * prints: per worktree, before any apply, the HEAD, the tree of all tracked
 * and untracked files (a temporary index outside the worktree) and the sorted
 * `git status --porcelain=v1 -uall`. Nothing is mocked except the stand-in's
 * answers; the owner key is ephemeral, written outside the state directory
 * and every worktree.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { afterAll, describe, expect, it } from 'vitest';

import { parseInstallation, type FleetInstallation } from '@fleet/installation';
import type { PlanRelaunchResult } from '@fleet/work-execution';
import { LaneRun } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import { ephemeralOwnerKey, type EphemeralOwnerKey } from './signed-decision-fixture.js';
import { seedProfile } from './capability-grant-fixture.js';

const execFileAsync = promisify(execFile);

const HOST = 'lane-host';
const RUNNER_PORT = 46_000;
const REPO = 'https://example.com/example.git';
/** The conducted lane's worktree and run id. */
const RUN_ID = 'run-01JC000000000000000000000A';
/** The runs the two adopted lanes enter. */
const ATT_RUN_ID = 'run-01JC000000000000000000000C';
const FREE_RUN_ID = 'run-01JC000000000000000000000D';
/** The unrecorded worktree's id: `worktree-` plus 12 hex characters. */
const FREE_ID = 'worktree-9f2c4a7b1e3d';
const ATT_ATTEMPT_ID = 'attempt-att';
const FREE_ATTEMPT_ID = 'attempt-free-1';
const BRIEF_TEXT_ATT = 'do the thing';
const BRIEF_TEXT_FREE = 'free lane work';
const BRIEF_DIGEST_ATT = createHash('sha256').update(BRIEF_TEXT_ATT).digest('hex');
const BRIEF_DIGEST_FREE = createHash('sha256').update(BRIEF_TEXT_FREE).digest('hex');
const NOW = '2026-11-07T00:00:00.000Z';
const ENDED_AT = '2026-11-23T10:05:00Z';

let COMMIT = 'a'.repeat(40);

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * The `ocm-run` stand-in. `--status` answers idle (exit 0) for an unrecorded
 * worktree (`worktree-` prefix) and, once the marker beside the worktree
 * exists (never inside it), for any other; every other directory reports its
 * own session. Every `--abort` call appends exactly one line naming the
 * worktree directory to `aborts.log` beside the clone — outside the worktrees
 * and the state directory — so the drill can count the aborts.
 */
const FAKE_OCM_RUN = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = args[args.indexOf('--dir') + 1] ?? '';
const name = path.basename(dir);
const marker = path.join(path.dirname(dir), '.ocm-' + name + '.stopped');
if (args.includes('--abort')) {
  fs.appendFileSync(path.join(dir, '..', '..', 'aborts.log'), dir + '\\n');
  fs.writeFileSync(marker, 'stopped');
  process.exit(0);
}
if (!args.includes('--status')) process.exit(64);
if (name.startsWith('worktree-') || fs.existsSync(marker)) process.exit(0);
process.stdout.write('ocm-run: running in ' + dir + ':\\nses_' + name.replace(/[^A-Za-z0-9]/g, '_') + '\\n');
process.exit(3);
`;

function installation(root: string): FleetInstallation {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      [HOST]: {
        transport: 'local',
        worktreeRoot: path.join(root, 'worktrees'),
        roles: ['orchestrator', 'lane-runner', 'verifier'],
        runner: { kind: 'opencode', port: RUNNER_PORT },
      },
    },
  });
  if (!parsed.ok || parsed.installation === undefined) throw new Error('installation fixture failed to parse');
  return parsed.installation;
}

async function git(
  cwd: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', ...env } },
  );
  return stdout;
}

const recordedHost = () => ({
  kind: 'opencode' as const,
  remotePort: RUNNER_PORT,
  host: null,
  hostName: HOST,
  agent: null,
  model: null,
  variant: null,
});

interface Fixture {
  readonly root: string;
  readonly stateDir: string;
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly condWt: string;
  readonly attWt: string;
  readonly freeWt: string;
  readonly commit: string;
  readonly runtime: FleetCliRuntime;
  readonly ownerKey: EphemeralOwnerKey;
}

async function seedAttempt(
  runtime: FleetCliRuntime,
  id: string,
  workOrderId: string,
  worktreePath: string,
  sessionId: string,
  briefDigest: string,
): Promise<void> {
  await runtime.execution.attemptRepository.saveAttempt({
    id,
    workOrderId,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath,
    baseCommit: COMMIT,
    state: 'running',
    outcome: null,
    briefDigest,
    briefPackagePath: 'brief/manifest.json',
    sessionId,
    completionReceipt: null,
    artifacts: null,
    runner: recordedHost(),
    createdAtIso: NOW,
    updatedAtIso: NOW,
  });
}

async function seedRun(runtime: FleetCliRuntime, runId: string, workOrderId: string, attemptId: string): Promise<void> {
  const created = LaneRun.create({
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [attemptId],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'pol-1',
    branchName: `fleet/${runId}`,
  });
  if (!created.success) throw new Error('fixture must be a valid LaneRun record');
  expect(await runtime.conductor.laneRunRepository.create(created.value.toRecord())).toMatchObject({ outcome: 'saved' });
}

/**
 * One clone, three linked worktrees of the three kinds (each with one changed
 * tracked file and one new file, in the lane's own package path), the
 * `ocm-run` stand-in, one owner key, one registered profile, the conducted
 * lane's records and the attempt-recorded lane's records. The unrecorded
 * worktree carries no records at all.
 */
async function fixture(): Promise<Fixture> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fleet-v2-relaunch-drill-')));
  roots.push(root);
  const stateDir = path.join(root, 'state');
  const clonePath = path.join(root, 'clone');
  const worktreeRoot = path.join(root, 'worktrees');
  for (const dir of [stateDir, clonePath, worktreeRoot]) await fs.mkdir(dir, { recursive: true });
  await git(clonePath, ['init', '--quiet', '-b', 'main']);
  await fs.writeFile(path.join(clonePath, 'README.md'), 'fixture\n');
  for (const pkg of ['cond-pkg', 'att-pkg', 'free-pkg']) {
    await fs.mkdir(path.join(clonePath, 'packages', pkg, 'src'), { recursive: true });
    await fs.writeFile(path.join(clonePath, 'packages', pkg, 'src', 'existing.ts'), `export const base = '${pkg}';\n`);
  }
  await git(clonePath, ['add', '-A']);
  await git(clonePath, ['commit', '--quiet', '-m', 'fixture']);
  COMMIT = (await git(clonePath, ['rev-parse', 'HEAD'])).trim();
  const condWt = path.join(worktreeRoot, RUN_ID);
  const attWt = path.join(worktreeRoot, 'lane-att');
  const freeWt = path.join(worktreeRoot, FREE_ID);
  await git(clonePath, ['worktree', 'add', '--quiet', '-b', `fleet/${RUN_ID}`, condWt]);
  await git(clonePath, ['worktree', 'add', '--quiet', '-b', 'fleet/lane-att', attWt]);
  await git(clonePath, ['worktree', 'add', '--quiet', '-b', `fleet/${FREE_ID}`, freeWt]);
  const edit = async (worktree: string, pkg: string): Promise<void> => {
    await fs.writeFile(path.join(worktree, 'packages', pkg, 'src', 'existing.ts'), `export const edited = '${pkg}';\n`);
    await fs.writeFile(path.join(worktree, 'packages', pkg, 'src', 'added.ts'), `export const added = '${pkg}';\n`);
  };
  await edit(condWt, 'cond-pkg');
  await edit(attWt, 'att-pkg');
  await edit(freeWt, 'free-pkg');
  const ocmRunBin = path.join(root, 'ocm-run');
  writeFileSync(ocmRunBin, FAKE_OCM_RUN);
  chmodSync(ocmRunBin, 0o755);
  const ownerKey = ephemeralOwnerKey();
  const runtime = createFleetCliRuntime({
    stateDir,
    installation: installation(root),
    ocmRunBin,
    ownerPublicKey: ownerKey.ownerPublicKey,
  });
  const registered = await seedProfile(runtime, {
    projectId: 'proj-1',
    displayName: 'Project One',
    repository: REPO,
    designatedDispatcherHost: HOST,
    policyRevision: 'pol-1',
    maxConcurrentLanes: 4,
    runnerCapabilities: { networkEgressRestricted: true },
    clones: { [HOST]: { path: clonePath, worktreeRoot } },
  });
  expect(registered.outcome).toBe('registered');
  await runtime.execution.workOrderRepository.saveWorkOrder({
    id: 'wo-cond',
    projectId: 'proj-1',
    taskId: 'task-cond',
    laneId: 'lane-cond',
    repository: REPO,
    baseCommit: COMMIT,
    ownedPaths: ['packages/cond-pkg'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
  });
  await seedAttempt(runtime, 'attempt-cond', 'wo-cond', condWt, 'ses_run_01JC000000000000000000000A', BRIEF_DIGEST_ATT);
  await seedRun(runtime, RUN_ID, 'wo-cond', 'attempt-cond');
  await runtime.execution.workOrderRepository.saveWorkOrder({
    id: 'wo-att',
    projectId: 'proj-1',
    taskId: 'task-att',
    laneId: ATT_ATTEMPT_ID,
    repository: REPO,
    baseCommit: COMMIT,
    ownedPaths: ['packages/att-pkg'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
    baseBranch: 'main',
    planRef: { projectId: 'proj-1', planId: 'plan-1', laneId: ATT_ATTEMPT_ID },
  });
  await seedAttempt(runtime, ATT_ATTEMPT_ID, 'wo-att', attWt, 'ses_lane_att', BRIEF_DIGEST_ATT);
  return { root, stateDir, clonePath, worktreeRoot, condWt, attWt, freeWt, commit: COMMIT, runtime, ownerKey };
}

interface Captured extends CliIo {
  readonly out: string[];
  readonly err: string[];
}

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
}

async function cli(
  runtime: FleetCliRuntime,
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const io = capture();
  const code = await runCli(argv, io, runtime);
  return { code, stdout: io.out.join(''), stderr: io.err.join('') };
}

/** The per-lane facts one live apply wave needs for both non-conducted lanes. */
function saveInputsJson(fx: Fixture, freeLaneId: string): string {
  const entry = (laneId: string, attemptId: string, worktreePath: string, prefix: string) => ({
    laneId,
    attemptId,
    worktreePath,
    clonePath: fx.clonePath,
    recordedHost: recordedHost(),
    baseCommit: fx.commit,
    allowedPathPrefixes: [prefix],
  });
  return JSON.stringify([
    entry(ATT_ATTEMPT_ID, ATT_ATTEMPT_ID, fx.attWt, 'packages/att-pkg'),
    entry(freeLaneId, FREE_ATTEMPT_ID, fx.freeWt, 'packages/free-pkg'),
  ]);
}

function briefOf(briefId: string, briefText: string, digest: string) {
  return {
    briefId,
    briefText,
    expectedBriefDigest: digest,
    prosePath: 'brief/prose.md',
    manifestPath: 'brief/manifest.json',
    reviewerModel: 'reviewer-1',
    acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn', 'test'] }] },
  };
}

function adoptInputsJson(fx: Fixture, freeLaneId: string): string {
  const entry = (laneId: string, workOrderId: string, taskId: string, attemptId: string, runId: string, brief: unknown) => ({
    laneId,
    projectId: 'proj-1',
    planRef: { projectId: 'proj-1', planId: 'plan-1', laneId },
    baseBranch: 'main',
    workOrder: {
      workOrderId,
      taskId,
      repository: REPO,
      baseCommit: fx.commit,
      ownedPaths: [laneId === ATT_ATTEMPT_ID ? 'packages/att-pkg' : 'packages/free-pkg'],
      policyRevision: 'pol-1',
      risk: 'standard',
    },
    brief,
    attempt: { attemptId, endedAtIso: ENDED_AT, sessionId: null },
    run: {
      runId,
      tier: 2,
      seatPlanRef: laneId === ATT_ATTEMPT_ID ? 'e'.repeat(64) : 'f'.repeat(64),
      runPolicyRevision: 'pol-1',
    },
  });
  return JSON.stringify([
    entry(ATT_ATTEMPT_ID, 'wo-att', 'task-att', ATT_ATTEMPT_ID, ATT_RUN_ID, briefOf('brief-att', BRIEF_TEXT_ATT, BRIEF_DIGEST_ATT)),
    entry(freeLaneId, 'wo-free', 'task-free', FREE_ATTEMPT_ID, FREE_RUN_ID, briefOf('brief-free', BRIEF_TEXT_FREE, BRIEF_DIGEST_FREE)),
  ]);
}

/** The unrecorded lane's id, as the plan derived it. */
function freeLaneIdOf(lanes: readonly PlanLaneSummary[]): string {
  const lane = lanes.find((entry) => entry.population === 'unrecorded');
  if (lane === undefined) throw new Error('the plan has no unrecorded lane');
  return lane.laneId;
}

function applyArgv(planDigest: string, grantId: string, saveInputs: string, adoptInputs: string): string[] {
  return [
    'relaunch', 'apply',
    '--plan-digest', planDigest,
    '--apply',
    '--grant', grantId,
    '--save-inputs', saveInputs,
    '--adopt-inputs', adoptInputs,
  ];
}

interface RequestGrantResult {
  readonly outcome: 'ready';
  readonly requestId: string;
  readonly grantId: string;
  readonly createdAtIso: string;
}

interface PlanLaneSummary {
  readonly laneId: string;
  readonly population: string;
  readonly admissionWave: number;
  readonly steps: readonly { readonly step: string }[];
}

/** The stored plan: `relaunch plan --max-active-runs 3` over the fixture. */
async function planOf(fx: Fixture): Promise<{ planDigest: string; lanes: readonly PlanLaneSummary[] }> {
  const planned = await cli(fx.runtime, ['relaunch', 'plan', '--max-active-runs', '3']);
  expect(planned.code, `${planned.stdout}\n${planned.stderr}`).toBe(0);
  const result = JSON.parse(planned.stdout) as PlanRelaunchResult;
  expect(result.outcome, `${planned.stdout}\n${planned.stderr}`).toBe('planned');
  if (result.outcome !== 'planned') throw new Error('unreachable');
  return { planDigest: result.plan.planDigest, lanes: result.plan.lanes as unknown as readonly PlanLaneSummary[] };
}

/** The owner sequence up to the signed, resolved grant. */
async function grantFor(fx: Fixture): Promise<{ planDigest: string; grantId: string }> {
  const { planDigest } = await planOf(fx);
  const granted = await cli(fx.runtime, [
    'relaunch', 'request-grant', '--plan-digest', planDigest, '--policy-revision', 'pol-1',
  ]);
  expect(granted.code, granted.stderr).toBe(0);
  const grant = JSON.parse(granted.stdout) as RequestGrantResult;
  expect(grant.outcome).toBe('ready');
  const recorded = await cli(fx.runtime, [
    'coordination', 'request-decision',
    '--request-id', grant.requestId,
    '--project-id', 'relaunch',
    '--kind', 'action-decision',
    '--action-scope', 'relaunch:apply',
    '--proposal-digest', planDigest,
    '--policy-revision', 'pol-1',
    '--now-iso', grant.createdAtIso,
  ]);
  expect(recorded.code, `${recorded.stdout} ${recorded.stderr}`).toBe(0);
  const keyPath = path.join(fx.root, 'owner-key.pem');
  writeFileSync(keyPath, fx.ownerKey.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  chmodSync(keyPath, 0o600);
  const signed = await cli(fx.runtime, [
    'coordination', 'sign-decision',
    '--request', grant.requestId,
    '--answer', 'approve',
    '--key', keyPath,
    '--yes',
  ]);
  expect(signed.code, signed.stderr).toBe(0);
  const resolved = await cli(fx.runtime, [
    'coordination', 'resolve-auth',
    '--project-id', 'relaunch',
    '--action-scope', 'relaunch:apply',
    '--proposal-digest', planDigest,
    '--authorization-grant-id', grant.grantId,
  ]);
  expect(resolved.code, resolved.stderr).toBe(0);
  return { planDigest, grantId: grant.grantId };
}

interface Inventory {
  readonly head: string;
  readonly tree: string;
  readonly status: string;
}

/** HEAD, the tree of all tracked and untracked files (temporary index outside the worktree) and the sorted status. */
async function inventoryOf(fx: Fixture, worktreePath: string): Promise<Inventory> {
  const head = (await git(worktreePath, ['rev-parse', 'HEAD'])).trim();
  const indexFile = path.join(fx.root, `drill-index-${path.basename(worktreePath)}`);
  const indexEnv = { GIT_INDEX_FILE: indexFile };
  await git(worktreePath, ['read-tree', 'HEAD'], indexEnv);
  await git(worktreePath, ['add', '-A'], indexEnv);
  const tree = (await git(worktreePath, ['write-tree'], indexEnv)).trim();
  await fs.rm(indexFile, { force: true });
  const status = (await git(worktreePath, ['status', '--porcelain=v1', '--untracked-files=all'])).trim();
  return { head, tree, status };
}

async function inventoryAll(fx: Fixture): Promise<Record<string, Inventory>> {
  return {
    cond: await inventoryOf(fx, fx.condWt),
    att: await inventoryOf(fx, fx.attWt),
    free: await inventoryOf(fx, fx.freeWt),
  };
}

interface JournalEntry {
  readonly key: string;
  readonly kind: string;
  readonly outcome?: string;
  readonly digest?: string | null;
  readonly commitId?: string | null;
  readonly saveRef?: string | null;
}

async function journal(fx: Fixture, planDigest: string): Promise<readonly JournalEntry[]> {
  const listed = await fx.runtime.execution.cutoverJournal.listByKeyPrefix(`relaunch/${planDigest}/`);
  if (listed.outcome !== 'listed') throw new Error('journal unreadable');
  return listed.entries as unknown as readonly JournalEntry[];
}

const completedResult = (entries: readonly JournalEntry[], key: string): JournalEntry | undefined =>
  entries.find((entry) => entry.key === key && entry.kind === 'result' && entry.outcome === 'completed');

/** The save's commit id must be a plain 40-digit sha. */
function expectSaveCommit(entry: JournalEntry | undefined): void {
  if (
    entry === undefined ||
    entry.commitId === undefined ||
    entry.commitId === null ||
    !/^[0-9a-f]{40}$/.test(entry.commitId)
  ) {
    throw new Error('the completed save carries no commit id');
  }
}

/** The abort log as one entry per line; a missing log is empty. */
async function abortLog(fx: Fixture): Promise<string[]> {
  const read = await fs.readFile(path.join(fx.root, 'aborts.log'), 'utf8').catch(() => '');
  return read === '' ? [] : read.replace(/\n$/, '').split('\n');
}

const savedRefs = async (fx: Fixture): Promise<string[]> =>
  (await git(fx.clonePath, ['for-each-ref', '--format=%(refname)', 'refs/fleet/saved/']))
    .split('\n')
    .filter((line) => line !== '');

describe('relaunch rehearsal drill', () => {
  it('saves and adopts every unfinished lane without losing an edit and leaves the conducted lane alone', async () => {
    const fx = await fixture();
    const inventoried = await cli(fx.runtime, ['relaunch', 'inventory']);
    expect(inventoried.code, inventoried.stderr).toBe(0);
    expect(JSON.parse(inventoried.stdout)).toMatchObject({ outcome: 'inventoried' });

    const { planDigest, lanes } = await planOf(fx);
    const freeLaneId = freeLaneIdOf(lanes);
    expect(freeLaneId).toMatch(/^worktree-[0-9a-f]{12}$/);
    expect(lanes.map((lane) => [lane.laneId, lane.population, lane.steps.map((step) => step.step), lane.admissionWave])).toEqual([
      [RUN_ID, 'conducted', [], 0],
      [ATT_ATTEMPT_ID, 'attempt-recorded', ['save', 'abort', 'adopt', 'redispatch'], 1],
      [freeLaneId, 'unrecorded', ['save', 'adopt', 'redispatch'], 2],
    ]);

    const { grantId } = await grantFor(fx);
    const before = await inventoryAll(fx);
    const conductedRunBefore = await fx.runtime.conductor.laneRunRepository.get(RUN_ID);
    expect(conductedRunBefore).not.toBeNull();

    const args = applyArgv(planDigest, grantId, saveInputsJson(fx, freeLaneId), adoptInputsJson(fx, freeLaneId));
    const first = await cli(fx.runtime, args);
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ outcome: 'applied', wave: 1 });
    const second = await cli(fx.runtime, args);
    expect(second.code, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ outcome: 'applied', wave: 2 });

    const entries = await journal(fx, planDigest);
    const attSave = completedResult(entries, `relaunch/${planDigest}/${ATT_ATTEMPT_ID}/save`);
    const freeSave = completedResult(entries, `relaunch/${planDigest}/${freeLaneId}/save`);
    expect(attSave?.digest).toBe(before.att.tree);
    expect(freeSave?.digest).toBe(before.free.tree);
    expectSaveCommit(attSave);
    expectSaveCommit(freeSave);
    expect(completedResult(entries, `relaunch/${planDigest}/${ATT_ATTEMPT_ID}/adopt/work-order`)).toBeDefined();
    expect(completedResult(entries, `relaunch/${planDigest}/${ATT_ATTEMPT_ID}/adopt/run`)).toBeDefined();
    expect(completedResult(entries, `relaunch/${planDigest}/${freeLaneId}/adopt/work-order`)).toBeDefined();
    expect(completedResult(entries, `relaunch/${planDigest}/${freeLaneId}/adopt/run`)).toBeDefined();

    const attAttempt = await fx.runtime.execution.attemptRepository.findAttemptById(ATT_ATTEMPT_ID);
    expect(attAttempt).toMatchObject({ state: 'ended', outcome: 'partial', artifacts: { headCommit: attSave?.commitId } });
    const freeAttempt = await fx.runtime.execution.attemptRepository.findAttemptById(FREE_ATTEMPT_ID);
    expect(freeAttempt).toMatchObject({ state: 'ended', outcome: 'partial', artifacts: { headCommit: freeSave?.commitId } });
    expect(await fx.runtime.conductor.laneRunRepository.get(ATT_RUN_ID)).not.toBeNull();
    expect(await fx.runtime.conductor.laneRunRepository.get(FREE_RUN_ID)).not.toBeNull();

    expect(await inventoryAll(fx)).toEqual(before);

    expect(entries.filter((entry) => entry.key.startsWith(`relaunch/${planDigest}/${RUN_ID}/`))).toEqual([]);
    expect(await savedRefs(fx)).toEqual([attSave?.saveRef ?? '', freeSave?.saveRef ?? ''].sort());
    expect(await fx.runtime.conductor.laneRunRepository.get(RUN_ID)).toEqual(conductedRunBefore);

    expect(await abortLog(fx)).toEqual([fx.attWt]);
  }, 120_000);

  it('changes nothing when apply runs again after the last wave', async () => {
    const fx = await fixture();
    const { planDigest, lanes } = await planOf(fx);
    const { grantId } = await grantFor(fx);
    const args = applyArgv(planDigest, grantId, saveInputsJson(fx, freeLaneIdOf(lanes)), adoptInputsJson(fx, freeLaneIdOf(lanes)));
    const first = await cli(fx.runtime, args);
    expect(JSON.parse(first.stdout)).toMatchObject({ outcome: 'applied', wave: 1 });
    const second = await cli(fx.runtime, args);
    expect(JSON.parse(second.stdout)).toMatchObject({ outcome: 'applied', wave: 2 });

    const refsBefore = await git(fx.clonePath, ['for-each-ref']);
    const journalBefore = await journal(fx, planDigest);
    const attemptsBefore = [
      await fx.runtime.execution.attemptRepository.findAttemptById('attempt-cond'),
      await fx.runtime.execution.attemptRepository.findAttemptById(ATT_ATTEMPT_ID),
      await fx.runtime.execution.attemptRepository.findAttemptById(FREE_ATTEMPT_ID),
    ];
    const runsBefore = await fx.runtime.conductor.laneRunRepository.list();
    const logBefore = await abortLog(fx);

    const third = await cli(fx.runtime, args);
    expect(third.code, `${third.stdout}\n${third.stderr}`).toBe(0);
    expect(JSON.parse(third.stdout)).toMatchObject({ outcome: 'applied', wave: null });

    expect(await git(fx.clonePath, ['for-each-ref'])).toBe(refsBefore);
    expect(await journal(fx, planDigest)).toEqual(journalBefore);
    expect(await fx.runtime.execution.attemptRepository.findAttemptById('attempt-cond')).toEqual(attemptsBefore[0]);
    expect(await fx.runtime.execution.attemptRepository.findAttemptById(ATT_ATTEMPT_ID)).toEqual(attemptsBefore[1]);
    expect(await fx.runtime.execution.attemptRepository.findAttemptById(FREE_ATTEMPT_ID)).toEqual(attemptsBefore[2]);
    expect(await fx.runtime.conductor.laneRunRepository.list()).toEqual(runsBefore);
    expect(await abortLog(fx)).toEqual(logBefore);
  }, 120_000);

  /**
   * A lane whose edits cannot be saved is never stopped: the save refuses
   * before the runner is asked, so no abort line is written, no abort entry is
   * journalled, no ref is saved, the attempt keeps running and the worktree is
   * untouched. The first case then removes the offending file and repeats the
   * same call: it applies, and the abort log gains its one busy-clearing line,
   * so the empty log is not an accident of the stand-in.
   */
  const breakCases: ReadonlyArray<{
    readonly name: string;
    readonly edit: (fx: Fixture) => Promise<void>;
    readonly revert?: (fx: Fixture) => Promise<void>;
  }> = [
    {
      name: 'a file at a protected path',
      edit: async (fx) => {
        await fs.mkdir(path.join(fx.attWt, '.github', 'workflows'), { recursive: true });
        await fs.writeFile(path.join(fx.attWt, '.github', 'workflows', 'ci.yml'), 'on: push\n');
      },
      revert: async (fx) => {
        await fs.rm(path.join(fx.attWt, '.github'), { recursive: true, force: true });
      },
    },
    {
      name: 'a file outside the lane allowed path prefixes',
      edit: async (fx) => {
        await fs.mkdir(path.join(fx.attWt, 'notes'), { recursive: true });
        await fs.writeFile(path.join(fx.attWt, 'notes', 'outside.ts'), 'export const stray = true;\n');
      },
    },
    {
      name: 'a credential-shaped line in an allowed file',
      edit: async (fx) => {
        // Built by joining parts, never a literal credential shape in this file.
        const head = ['const token = "gh', 'p', '_'];
        const tail = ['A1b2C3d4E5f6G7h8I9j0K1', 'l2M3n4";'];
        const line = `${head.join('')}${tail.join('')}\n`;
        await fs.appendFile(path.join(fx.attWt, 'packages', 'att-pkg', 'src', 'added.ts'), line);
      },
    },
  ];

  it.each(breakCases)('never stops a lane whose edits cannot be saved: $name', async ({ edit, revert }) => {
    const fx = await fixture();
    const { planDigest, lanes } = await planOf(fx);
    const { grantId } = await grantFor(fx);
    const freeLaneId = freeLaneIdOf(lanes);
    const args = applyArgv(planDigest, grantId, saveInputsJson(fx, freeLaneId), adoptInputsJson(fx, freeLaneId));
    await edit(fx);
    const afterBreak = await inventoryOf(fx, fx.attWt);

    const refused = await cli(fx.runtime, args);
    expect(refused.code, `${refused.stdout}\n${refused.stderr}`).toBe(1);
    expect(JSON.parse(refused.stdout)).toEqual({ outcome: 'refused', reason: 'save-failed', laneId: ATT_ATTEMPT_ID });
    expect(await abortLog(fx)).toEqual([]);
    const entries = await journal(fx, planDigest);
    expect(entries.filter((entry) => entry.key.startsWith(`relaunch/${planDigest}/${ATT_ATTEMPT_ID}/abort`))).toEqual([]);
    expect(await savedRefs(fx)).toEqual([]);
    expect(await fx.runtime.execution.attemptRepository.findAttemptById(ATT_ATTEMPT_ID)).toMatchObject({
      state: 'running',
      outcome: null,
      artifacts: null,
    });
    expect(await inventoryOf(fx, fx.attWt)).toEqual(afterBreak);

    if (revert !== undefined) {
      await revert(fx);
      const again = await cli(fx.runtime, args);
      expect(again.code, `${again.stdout}\n${again.stderr}`).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({ outcome: 'applied', wave: 1 });
      expect(await abortLog(fx)).toEqual([fx.attWt]);
    }
  }, 120_000);
});
