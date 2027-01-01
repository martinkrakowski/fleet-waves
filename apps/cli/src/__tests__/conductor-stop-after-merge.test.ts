/**
 * `fleet-v2 conductor stop-after-merge`: the operator records "stop this run
 * once that pull request is merged".
 *
 * Every test runs the real command over a real temporary state directory. The
 * forge is the reviewed gh subprocess, stubbed here; the runner subprocess
 * never runs. Each command call composes its own runtime over the same state
 * directory, so a rule one call recorded is there for the next one, as it is
 * for the next process.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { FleetInstallation, ForgeSectionV2 } from '@fleet/installation';
import {
  LaneRun,
  StopWhenRepositoryAdapter,
  type LaneRunJournalEntryRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';

const tempStateDirs: string[] = [];

afterAll(() => {
  for (const dir of tempStateDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const OWNER = 'acme';
const REPO = 'widgets';
const PULL_REQUEST = 7;
const RUN = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const RULE_ID = 'rule-merge-1';
const NOW = '2026-12-27T12:00:00.000Z';
const STOP_KEY = `${RUN}/stop@cli`;
const RULES_FILE = 'stop-when.json';
const LEASE_FILE = 'conductor-driver-lease.json';
const MINUTE_MS = 60_000;
/** One test composes many runtimes, so a busy host needs more than the default. */
const TEST_TIMEOUT_MS = 60_000;
/** Longer than the claim of a rule lasts. */
const CLAIM_ENDED_MS = 6 * MINUTE_MS;
const ADD = ['add', '--id', RULE_ID, '--run-id', RUN, '--repo', `${OWNER}/${REPO}`, '--pr', '7'];
/** A marker the forge's own text carries and the command's output never does. */
const FORGE_MARKER = 'ZZZ-forge-only-marker';

/** What the fake gh answers: a pull request state, or one way of giving no usable answer. */
type ForgeAnswer = 'MERGED' | 'OPEN' | 'CLOSED' | 'ZZZ' | 'error' | 'no-repository' | 'garbage' | 'throws';
type StopPort = FleetCliRuntime['conductor']['requestLaneRunStop']['requestLaneRunStop'];

/** Minimal v2 installation: one local host and the GitHub forge the rule reads. */
function installation(): FleetInstallation {
  const forge: ForgeSectionV2 = { mode: 'github', owner: OWNER, repo: REPO };
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: join(tmpdir(), 'fleet-stop-after-merge-worktrees'),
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
    forge,
  };
}

/** One answer of the gh subprocess. */
function ghAnswer(answer: ForgeAnswer): { exitCode: number; stdout: string; stderr: string } {
  if (answer === 'throws') {
    throw new Error(`spawn failed ${FORGE_MARKER}`);
  }
  if (answer === 'error' || answer === 'no-repository') {
    const stderr = answer === 'error' ? 'gh: HTTP 502' : 'gh: Could not resolve to a Repository';
    return { exitCode: 1, stdout: '', stderr: `${stderr} (${FORGE_MARKER})` };
  }
  if (answer === 'garbage') {
    return { exitCode: 0, stdout: `{"data": ${FORGE_MARKER}`, stderr: '' };
  }
  const pullRequest = {
    state: answer,
    headRefOid: 'a'.repeat(40),
    mergeStateStatus: 'CLEAN',
    baseRefName: 'main',
    mergedAt: null,
    mergeCommit: null,
    statusCheckRollup: null,
    reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  };
  return { exitCode: 0, stdout: JSON.stringify({ data: { repository: { pullRequest } } }), stderr: '' };
}

/** The run record of one run. */
function runRecord() {
  const created = LaneRun.create({
    version: 1,
    runId: RUN,
    workOrderId: 'wo-stop-after-merge',
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'pol-1',
  });
  if (!created.success) {
    throw new Error('the fixture run must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

/** One journal entry of the run; every field the test does not name is null. */
function journalEntry(
  entry: Pick<LaneRunJournalEntryRecord, 'entryId' | 'kind'> & Partial<LaneRunJournalEntryRecord>,
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    key: null,
    runId: RUN,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    ...entry,
  };
}

/** One state directory with one clock; every command call composes its own runtime over it. */
class Scene {
  readonly stateDir = mkdtempSync(join(tmpdir(), 'fleet-stop-after-merge-'));
  forge: ForgeAnswer = 'MERGED';
  /** Runs while the forge is being read. */
  duringForgeRead: () => void = () => undefined;
  /** Replaces the stop request of the runtime; it is given the real one. */
  stop: (real: StopPort) => StopPort = (real) => real;
  private offsetMs = 0;

  constructor() {
    tempStateDirs.push(this.stateDir);
  }

  static async withRun(...rules: 'rule'[]): Promise<Scene> {
    const scene = new Scene();
    const created = await scene.runtime().conductor.laneRunRepository.create(runRecord());
    expect(created).toMatchObject({ outcome: 'saved' });
    if (rules.length > 0) {
      expect(await scene.run(...ADD)).toMatchObject({ code: 0 });
    }
    return scene;
  }

  readonly nowIso = (): string => new Date(Date.now() + this.offsetMs).toISOString();

  advance(ms: number): void {
    this.offsetMs += ms;
  }

  path(name: string): string {
    return join(this.stateDir, name);
  }

  runtime(installed: FleetInstallation = installation()): FleetCliRuntime {
    const runtime = createFleetCliRuntime({
      stateDir: this.stateDir,
      installation: installed,
      forgeGhRunner: async () => {
        this.duringForgeRead();
        return ghAnswer(this.forge);
      },
      runSubprocess: () => {
        throw new Error('no subprocess expected');
      },
    });
    const port = runtime.conductor.requestLaneRunStop;
    const requestLaneRunStop = this.stop((request) => port.requestLaneRunStop(request));
    return { ...runtime, conductor: { ...runtime.conductor, requestLaneRunStop: { requestLaneRunStop } } };
  }

  /** One `conductor stop-after-merge` call; `json` is the one document it printed, or null. */
  async run(...argv: readonly string[]) {
    return this.runWith(this.runtime(), argv);
  }

  async runWith(runtime: FleetCliRuntime, argv: readonly string[]) {
    let out = '';
    let err = '';
    const io: CliIo = { stdout: (text) => (out += text), stderr: (text) => (err += text) };
    const unset = [undefined, undefined, undefined, undefined, undefined, undefined] as const;
    const code = await runCli(
      ['--state-dir', this.stateDir, 'conductor', 'stop-after-merge', ...argv],
      io,
      runtime,
      ...unset,
      { now: this.nowIso },
    );
    return { code, out, err, json: out === '' ? null : (JSON.parse(out) as Record<string, unknown>) };
  }

  async apply() {
    return this.run('evaluate', '--apply');
  }

  async journal(...entries: readonly LaneRunJournalEntryRecord[]): Promise<void> {
    for (const entry of entries) {
      expect(await this.runtime().conductor.laneRunJournal.append(entry)).toMatchObject({ outcome: 'appended' });
    }
  }

  /** What is left behind: the state of the one rule and the number of recorded stops. */
  async left(): Promise<{ rule: string; stops: number }> {
    const records = await new StopWhenRepositoryAdapter({ stateDir: this.stateDir, readOnly: true }).list();
    expect(records).toHaveLength(1);
    return { rule: records[0]?.state ?? 'none', stops: (await this.stops()).length };
  }

  async stops(): Promise<readonly LaneRunJournalEntryRecord[]> {
    const entries = await this.runtime().conductor.laneRunJournal.listForRun(RUN);
    return entries.filter((entry) => entry.kind === 'intent' && entry.mode !== null);
  }

  /** A claim some other process took and never released. */
  async claimElsewhere(): Promise<void> {
    const store = new StopWhenRepositoryAdapter({ stateDir: this.stateDir });
    expect(await store.claim(RULE_ID, this.nowIso())).toMatchObject({ outcome: 'saved' });
  }

  /** The stop some other process recorded before it ended. */
  async stopElsewhere(): Promise<void> {
    const { conductor } = this.runtime();
    const request = { runId: RUN, mode: 'graceful', via: 'cli', entryId: conductor.newUlid(), nowIso: this.nowIso() } as const;
    const { result } = await conductor.requestLaneRunStop.requestLaneRunStop(request);
    expect(result).toMatchObject({ outcome: 'stop-recorded' });
  }

  /** The bytes of every file of the state directory, by path. */
  bytes(): Record<string, string> {
    const files: Record<string, string> = {};
    for (const name of readdirSync(this.stateDir, { recursive: true, encoding: 'utf8' }).sort()) {
      if (statSync(this.path(name)).isFile()) {
        files[name] = readFileSync(this.path(name)).toString('base64');
      }
    }
    return files;
  }
}

/** One stored rule, with the fields a test replaces. */
function storedRule(fields: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: RULE_ID,
    target: { kind: 'run', runId: RUN },
    condition: { kind: 'pr-merged', repository: { owner: OWNER, repo: REPO }, pullRequest: PULL_REQUEST },
    state: 'pending',
    createdAtIso: NOW,
    firedAtIso: null,
    ...fields,
  };
}

const FINISHED = journalEntry({ entryId: '01ARZ3NDEKTSV4RRFFQ69G5FC1', kind: 'conduct', state: 'stopped' });

describe('conductor stop-after-merge', { timeout: TEST_TIMEOUT_MS }, () => {
  it('adds, lists and cancels a rule across a new process', async () => {
    const scene = await Scene.withRun();
    const rule = storedRule({ createdAtIso: expect.any(String) });

    expect(await scene.run(...ADD)).toMatchObject({ code: 0, json: { outcome: 'saved', record: rule } });
    expect(await scene.run('list')).toMatchObject({ code: 0, json: { outcome: 'listed', records: [rule] } });
    expect(await scene.run(...ADD)).toMatchObject({ code: 0, json: { outcome: 'duplicate', record: rule } });
    expect(await scene.run('cancel', '--id', RULE_ID)).toMatchObject({ code: 0, json: { outcome: 'cancelled' } });
    expect(await scene.run('list')).toMatchObject({ json: { records: [{ id: RULE_ID, state: 'cancelled' }] } });
    expect(await scene.run(...ADD)).toMatchObject({
      code: 1,
      json: { outcome: 'refused', reason: 'already-terminal', record: { state: 'cancelled' } },
    });
  });

  it('refuses a rule for an unknown or finished run', async () => {
    const empty = new Scene();
    expect(await empty.run(...ADD)).toMatchObject({ code: 1, json: { outcome: 'refused', reason: 'run-not-found' } });

    const scene = await Scene.withRun();
    await scene.journal(FINISHED);
    expect(await scene.run(...ADD)).toMatchObject({ code: 1, json: { outcome: 'refused', reason: 'run-terminal' } });
    expect(existsSync(scene.path(RULES_FILE))).toBe(false);
  });

  it('refuses to cancel an unknown or a claimed rule', async () => {
    const scene = await Scene.withRun('rule');
    expect(await scene.run('cancel', '--id', 'other')).toMatchObject({ code: 1, json: { reason: 'not-found' } });
    await scene.claimElsewhere();
    expect(await scene.run('cancel', '--id', RULE_ID)).toMatchObject({ code: 1, json: { reason: 'already-claimed' } });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
  });

  it('refuses a driver target and malformed flags as usage errors', async () => {
    const scene = await Scene.withRun();
    const driver = await scene.run('add', '--driver', ...ADD.slice(1));
    expect(driver).toMatchObject({ code: 2, out: '' });
    expect(driver.err).toContain('stopping the driver after a merge is not available');

    const replaced = (flag: string, value: string): string[] =>
      ADD.map((token, index) => (ADD[index - 1] === flag ? value : token));
    const malformed: readonly string[][] = [
      replaced('--run-id', 'run-nope'),
      replaced('--id', '../rule'),
      ...['owner-only', 'a/b/c', '/repo', 'owner/', 'owner/..', 'owner/re po'].map((repo) => replaced('--repo', repo)),
      ...['0', '-1', '07', '1.5', '9999999999999999'].map((pr) => replaced('--pr', pr)),
      [...ADD, '--pr', '8'],
      [...ADD, '--zz-unknown'],
      ADD.slice(0, -1),
      ADD.slice(0, -2),
      ['cancel'],
      ['cancel', '--id', '-rule'],
      ['cancel', '--id', RULE_ID, '--id', 'other'],
      ['list', '--zz-unknown'],
      ['evaluate', '--zz-unknown'],
      ['evaluate', '--apply', '--apply'],
      ['nonsense'],
      ['constructor'],
      [],
    ];
    for (const argv of malformed) {
      expect(await scene.run(...argv), argv.join(' ')).toMatchObject({ code: 2, out: '' });
    }
    expect(existsSync(scene.path(RULES_FILE))).toBe(false);
  });

  it('evaluate without --apply changes no file and records no stop', async () => {
    const scene = await Scene.withRun('rule');
    const before = scene.bytes();
    expect(await scene.run('evaluate')).toMatchObject({ code: 0, json: { outcome: 'evaluated', mode: 'shadow' } });
    expect(scene.bytes()).toEqual(before);
    expect(await scene.stops()).toHaveLength(0);
  });

  it('evaluate names the run it would stop once the pull request is merged', async () => {
    const scene = await Scene.withRun('rule');
    expect((await scene.run('evaluate')).json).toEqual({
      outcome: 'evaluated',
      mode: 'shadow',
      wouldFire: [{ id: RULE_ID, runId: RUN }],
      notAvailable: [],
      checked: 1,
      keptPending: 0,
      unknown: 0,
    });
    scene.forge = 'OPEN';
    expect((await scene.run('evaluate')).json).toMatchObject({ wouldFire: [], checked: 1, keptPending: 1 });
  });

  it('--apply records one graceful stop and marks the rule fired', async () => {
    const scene = await Scene.withRun('rule');
    const applied = await scene.apply();
    expect(applied.code).toBe(0);
    expect(applied.json).toEqual({
      outcome: 'evaluated',
      mode: 'apply',
      fired: 1,
      checked: 1,
      keptPending: 0,
      unknown: 0,
      failures: [],
    });
    expect(await scene.stops()).toMatchObject([{ key: STOP_KEY, mode: 'graceful', runId: RUN }]);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('holds the driver lease guard around the stop and never around a forge read', async () => {
    const scene = await Scene.withRun('rule');
    const held: [string, boolean][] = [];
    const note = (step: string): number => held.push([step, existsSync(scene.path(`${LEASE_FILE}.lock`))]);
    scene.duringForgeRead = () => note('forge read');
    scene.stop = (real) => async (request) => {
      note('stop');
      return real(request);
    };
    expect((await scene.apply()).json).toMatchObject({ fired: 1 });
    expect(held).toEqual([['forge read', false], ['stop', true]]);
  });

  it.each(['OPEN', 'CLOSED', 'ZZZ', 'error', 'no-repository', 'garbage', 'throws'] as const)(
    'an open, closed or unreadable pull request never stops a run (%s)',
    async (answer) => {
      const scene = await Scene.withRun('rule');
      scene.forge = answer;
      const unknown = answer === 'OPEN' || answer === 'CLOSED' ? 0 : 1;
      expect(await scene.apply()).toMatchObject({
        code: 0,
        json: { outcome: 'evaluated', fired: 0, keptPending: 1, unknown, failures: [] },
      });
      expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
    },
  );

  it('warns when the stop was recorded without its authority event', async () => {
    const scene = await Scene.withRun('rule');
    scene.stop = (real) => async (request) => ({ ...(await real(request)), auditGap: true });
    const applied = await scene.apply();
    expect(applied).toMatchObject({ code: 0, json: { fired: 1, failures: [] } });
    expect(applied.err).toContain('the stop authority event was not recorded');
  });

  it('a live driver lease refuses the stop and keeps the rule pending', async () => {
    const scene = await Scene.withRun('rule');
    const lease = { version: 1, holderId: 'driver-1', fence: 1, leaseUntilIso: '2099-01-01T00:00:00.000Z' };
    writeFileSync(scene.path(LEASE_FILE), JSON.stringify([lease]));
    expect(await scene.apply()).toMatchObject({
      code: 1,
      json: { fired: 0, failures: [{ target: RULE_ID, code: 'driver-lease-live' }] },
    });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
  });

  it('an earlier stop that was already answered does not mark the rule fired', async () => {
    const scene = await Scene.withRun('rule');
    await scene.stopElsewhere();
    await scene.journal(
      journalEntry({ entryId: '01ARZ3NDEKTSV4RRFFQ69G5FD2', kind: 'result', key: STOP_KEY, outcome: 'completed' }),
    );
    expect(await scene.apply()).toMatchObject({
      code: 1,
      json: { fired: 0, failures: [{ target: RULE_ID, code: 'stop-already-answered' }] },
    });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 1 });
  });

  it('a stored driver rule is never applied', async () => {
    const scene = await Scene.withRun();
    writeFileSync(scene.path(RULES_FILE), JSON.stringify([storedRule({ target: { kind: 'driver' } })]));
    expect(await scene.run('evaluate')).toMatchObject({ code: 0, json: { wouldFire: [], notAvailable: [RULE_ID] } });
    expect(await scene.apply()).toMatchObject({
      code: 1,
      json: { fired: 0, failures: [{ target: RULE_ID, code: 'driver-target-not-available' }] },
    });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
    expect(await scene.run('cancel', '--id', RULE_ID)).toMatchObject({ code: 0 });
  });

  it('refuses a rule file that holds a hostile value and stops no run', async () => {
    const condition = storedRule()['condition'] as Record<string, unknown>;
    const hostile: readonly string[] = [
      '{',
      'null',
      JSON.stringify([storedRule(), storedRule()]),
      JSON.stringify([storedRule({ id: `../${FORGE_MARKER}` })]),
      JSON.stringify([storedRule({ extra: FORGE_MARKER })]),
      JSON.stringify([storedRule({ target: { kind: 'run', runId: `${RUN}/../${FORGE_MARKER}` } })]),
      JSON.stringify([storedRule({ condition: { ...condition, pullRequest: '7' } })]),
      JSON.stringify([storedRule({ condition: { ...condition, repository: { owner: '-X/..', repo: REPO } } })]),
      JSON.stringify([storedRule()]).replace('"version":1', '"version":1,"__proto__":{"state":"pending"}'),
    ];
    for (const text of hostile) {
      const scene = await Scene.withRun();
      for (const argv of [['list'], ['evaluate'], ['evaluate', '--apply'], ['cancel', '--id', RULE_ID], ADD]) {
        writeFileSync(scene.path(RULES_FILE), text);
        const refused = await scene.run(...argv);
        expect(refused.code, text).toBe(1);
        expect(refused.json, text).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
      }
      expect(await scene.stops()).toHaveLength(0);
    }
  });

  it('a stored run id of another shape is never stopped', async () => {
    const scene = await Scene.withRun();
    writeFileSync(scene.path(RULES_FILE), JSON.stringify([storedRule({ target: { kind: 'run', runId: 'other' } })]));
    expect(await scene.apply()).toMatchObject({
      code: 1,
      json: { fired: 0, failures: [{ target: RULE_ID, code: 'stop-not-recorded' }] },
    });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
  });

  it('refuses to evaluate without a configured forge', async () => {
    const scene = await Scene.withRun('rule');
    const withoutForge: FleetInstallation = { ...installation() };
    delete (withoutForge as { forge?: unknown }).forge;
    expect(await scene.runWith(scene.runtime(withoutForge), ['evaluate', '--apply'])).toMatchObject({
      code: 1,
      json: { outcome: 'refused', reason: 'forge-not-configured' },
    });
  });

  it('the output holds no forge or error text', async () => {
    for (const answer of ['error', 'garbage', 'throws'] as const) {
      const scene = await Scene.withRun('rule');
      scene.forge = answer;
      for (const argv of [['evaluate'], ['evaluate', '--apply'], ['list']]) {
        const { out, err } = await scene.run(...argv);
        expect(err).toBe('');
        for (const text of [FORGE_MARKER, 'gh:', 'PullRequest', scene.stateDir]) {
          expect(out, argv.join(' ')).not.toContain(text);
        }
      }
    }
    const scene = await Scene.withRun('rule');
    scene.stop = () => async () => {
      throw new Error(FORGE_MARKER);
    };
    expect((await scene.apply()).out).not.toContain(FORGE_MARKER);
  });
});

// One test per row of the table in conductor-stop-after-merge.ts, each followed by one more pass.
describe('conductor stop-after-merge: late and half results', { timeout: TEST_TIMEOUT_MS }, () => {
  const NOTHING_TO_DO = { code: 0, json: { outcome: 'evaluated', fired: 0, checked: 0, failures: [] } };
  const SKIPPED = { code: 0, json: { outcome: 'evaluated', fired: 0, checked: 1, failures: [] } };
  const FIRED = { code: 0, json: { outcome: 'evaluated', fired: 1, failures: [] } };

  it('a second --apply records nothing more', async () => {
    const scene = await Scene.withRun('rule');
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(await scene.apply()).toMatchObject(NOTHING_TO_DO);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('a forge answer after the time limit stops nothing and the next pass does', async () => {
    const scene = await Scene.withRun('rule');
    scene.duringForgeRead = () => scene.advance(3 * MINUTE_MS);
    expect(await scene.apply()).toMatchObject({ code: 1, json: { outcome: 'budget-exhausted', fired: 0, keptPending: 1 } });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
    scene.duringForgeRead = () => undefined;
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('a failed forge read stops nothing and the next pass does', async () => {
    const scene = await Scene.withRun('rule');
    scene.forge = 'error';
    expect(await scene.apply()).toMatchObject({ code: 0, json: { fired: 0, keptPending: 1, unknown: 1 } });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
    scene.forge = 'MERGED';
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('a process that ended between claim and stop leaves the stop to a pass after the claim', async () => {
    const scene = await Scene.withRun('rule');
    await scene.claimElsewhere();
    expect(await scene.apply()).toMatchObject(SKIPPED);
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 0 });
    scene.advance(CLAIM_ENDED_MS);
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it.each([
    ['is unfinished', []],
    ['finished since', [FINISHED]],
  ] as const)('a process that ended between stop and mark causes no second stop when the run %s', async (_run, entries) => {
    const scene = await Scene.withRun('rule');
    await scene.claimElsewhere();
    await scene.stopElsewhere();
    await scene.journal(...entries);
    expect(await scene.apply()).toMatchObject(SKIPPED);
    scene.advance(CLAIM_ENDED_MS);
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('a recorded stop whose answer was lost is not recorded again', async () => {
    const scene = await Scene.withRun('rule');
    scene.stop = (real) => async (request) => {
      await real(request);
      throw new Error('answer lost');
    };
    expect(await scene.apply()).toMatchObject({
      code: 1,
      json: { fired: 0, failures: [{ target: RULE_ID, code: 'stop-not-recorded' }] },
    });
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 1 });
    scene.stop = (real) => real;
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('a mark that could not be written is a named failure and is made later', async () => {
    const scene = await Scene.withRun('rule');
    let rules = '';
    scene.stop = (real) => async (request) => {
      const answer = await real(request);
      rules = readFileSync(scene.path(RULES_FILE), 'utf8');
      writeFileSync(scene.path(RULES_FILE), '{');
      return answer;
    };
    expect(await scene.apply()).toMatchObject({
      code: 1,
      json: { fired: 0, failures: [{ target: RULE_ID, code: 'rule-not-marked' }] },
    });
    writeFileSync(scene.path(RULES_FILE), rules);
    scene.stop = (real) => real;
    expect(await scene.left()).toEqual({ rule: 'pending', stops: 1 });
    expect(await scene.apply()).toMatchObject(SKIPPED);
    scene.advance(CLAIM_ENDED_MS);
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('two processes at once record one stop and mark the rule once', async () => {
    const scene = await Scene.withRun('rule');
    let second: unknown;
    scene.stop = (real) => async (request) => {
      scene.stop = (inner) => inner;
      second = await scene.apply();
      return real(request);
    };
    expect(await scene.apply()).toMatchObject(FIRED);
    expect(second).toMatchObject(SKIPPED);
    expect(await scene.apply()).toMatchObject(NOTHING_TO_DO);
    expect(await scene.left()).toEqual({ rule: 'fired', stops: 1 });
  });

  it('a stop that answers after the rule was cancelled leaves the rule cancelled', async () => {
    const scene = await Scene.withRun('rule');
    scene.stop = (real) => async (request) => {
      const answer = await real(request);
      scene.advance(CLAIM_ENDED_MS);
      expect(await scene.run('cancel', '--id', RULE_ID)).toMatchObject({ code: 0 });
      return answer;
    };
    expect(await scene.apply()).toMatchObject({
      code: 1,
      json: { fired: 0, failures: [{ target: RULE_ID, code: 'rule-not-marked' }] },
    });
    expect(await scene.left()).toEqual({ rule: 'cancelled', stops: 1 });
    expect(await scene.apply()).toMatchObject(NOTHING_TO_DO);
  });
});
