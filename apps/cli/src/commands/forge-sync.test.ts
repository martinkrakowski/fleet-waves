/**
 * The `forge sync` command: its closed flag record, its exit codes, and the
 * recorder the composition binds over the real stores. The sync's own rules are
 * tested beside its use case.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdvanceLaneRunUseCase } from '@fleet/work-execution';
import type { ForgeListedPullRequest, RecordForgeObservationRequest } from '@fleet/work-execution';

import { forgeCommands, forgeSyncIfDue } from './forge.js';
import { CliUsageError, type Payload } from './payload.js';
import { readForgeSyncJournal, writeForgeSyncJournal } from '../forge-sync-journal.js';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';

const PROJECT = 'project-a';
const REPOSITORY = 'example-org/repository-a';
const MERGED_AT = '2026-12-01T09:00:00.000Z';

async function run(argv: readonly string[], runtime?: FleetCliRuntime) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = { stdout: (text) => void stdout.push(text), stderr: (text) => void stderr.push(text) };
  const code = await runCli(argv, io, runtime);
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

/** A runtime whose recorder keeps each request it gets and answers `result`. */
function recording(result: object = { outcome: 'recorded', repositories: [] }) {
  const requests: RecordForgeObservationRequest[] = [];
  const recordForgeObservation = async (request: RecordForgeObservationRequest) => {
    requests.push(request);
    return result;
  };
  const runtime = { execution: { recordForgeObservation: { recordForgeObservation } } } as unknown as FleetCliRuntime;
  return { runtime, requests };
}

/** A runtime with a recording forge and a halt reader that counts its calls. */
function periodicRuntime(
  read: () => Promise<unknown>,
  result: object = {
    outcome: 'recorded',
    repositories: [
      {
        projectId: PROJECT,
        repository: REPOSITORY,
        pullRequests: 2,
        mergeRecords: 1,
        ownerItems: 0,
        problems: [],
      },
    ],
  },
) {
  const requests: RecordForgeObservationRequest[] = [];
  let haltReads = 0;
  const recordForgeObservation = async (request: RecordForgeObservationRequest) => {
    requests.push(request);
    return result;
  };
  const runtime = {
    execution: { recordForgeObservation: { recordForgeObservation } },
    conductor: {
      halt: {
        read: async () => {
          haltReads += 1;
          return await read();
        },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, requests, haltReads: () => haltReads };
}

const CLEAR_HALT = async () => ({ state: 'clear', record: null });

describe('forge sync', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-forge-sync-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** The composed runtime of an installation with one project, over a forge that lists two pull requests. */
  async function composed(repository = REPOSITORY, conductor?: object) {
    const runtime = createFleetCliRuntime({
      stateDir,
      installation: { forge: { mode: 'github', owner: 'example-org', repo: 'repository-a' }, ...(conductor === undefined ? {} : { policy: { conductor } }) } as never,
    });
    const registered = await runtime.coordination.registerProjectProfile.registerProjectProfile({
      projectId: PROJECT,
      displayName: 'Project A',
      repository,
      designatedDispatcherHost: 'example-host',
      policyRevision: 'policy-1',
      defaultBranch: 'main',
      clones: {},
      maxConcurrentLanes: 1,
      runnerCapabilities: {},
      allowFreeSeats: false,
      defaultAllowedPathPrefixes: ['src'],
      gateProcedures: [],
    } as never);
    expect(registered).toMatchObject({ outcome: 'registered' });
    const listed = (number: number, state: 'open' | 'merged'): ForgeListedPullRequest => ({
      number,
      state,
      headSha: String(number).repeat(40),
      headRef: `feature-${number}`,
      baseRef: 'main',
      title: `change ${number}`,
      mergedAtIso: state === 'merged' ? MERGED_AT : null,
      closedAtIso: null,
      ciState: 'passed',
    });
    runtime.execution.forgeRead.listPullRequests = async () => ({
      outcome: 'listed',
      pullRequests: [listed(7, 'open'), listed(8, 'merged')],
    });
    return runtime;
  }

  it('forge sync writes an observation through a fake forge', async () => {
    const runtime = await composed();
    for (const argv of [['forge', 'sync', '--project', PROJECT], ['forge', 'sync']]) {
      const { code, stdout } = await run(argv, runtime);
      expect(code, stdout).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        outcome: 'recorded',
        repositories: [{ projectId: PROJECT, repository: REPOSITORY, pullRequests: 2, problems: [] }],
      });
    }
    expect(await runtime.execution.mergeRecordRepository.listMergeRecords()).toEqual([
      expect.objectContaining({ repository: REPOSITORY, number: 8, mergedAtIso: MERGED_AT, source: 'forge-observation' }),
    ]);
  });

  /** Parks a run for the owner to merge through the real advance and the composed park notice. */
  async function parkForOwner(runtime: FleetCliRuntime, repository: string) {
    const { laneRunRepository: runRepo, laneRunJournal: runJournal, parkNotice } = runtime.conductor;
    const runId = 'run-01JB0000000000000000000000';
    const nowIso = new Date().toISOString();
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1', projectId: PROJECT, taskId: 'task-1', laneId: 'lane-1', repository, baseCommit: 'b'.repeat(40),
      ownedPaths: ['src'], policyRevision: 'policy-1', prerequisiteWorkOrderIds: [], state: 'approved', revision: 1,
      createdAtIso: nowIso, updatedAtIso: nowIso,
    });
    // Parked in the record but not yet in the journal: the next advance repairs that and raises the notice.
    const created = await runRepo.create({
      version: 1, runId, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [], prNumber: 9,
      parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null },
      parkCount: 1, lease: null, revision: 1, runPolicyRevision: 'policy-1', schemaVersion: 1,
    });
    expect(created.outcome).toBe('saved');
    const leaseUntilIso = new Date(Date.parse(nowIso) + 600_000).toISOString();
    expect((await runRepo.acquireLease(runId, { holderId: 'holder-1', observedFence: 0, leaseUntilIso, nowIso })).outcome).toBe('saved');
    let entries = 0;
    const advance = new AdvanceLaneRunUseCase({
      runRepo, runJournal, parkNotice, workOrderRepo: runtime.execution.workOrderRepository,
      newUlid: () => `01JB00000000000000000000${String((entries += 1)).padStart(2, '0')}`,
    } as never);
    expect(await advance.advanceLaneRun({ runId, lease: { holderId: 'holder-1', fence: 1 }, halted: false, nowIso } as never))
      .toEqual({ outcome: 'repaired', state: 'parked' });
  }

  const mergeItems = async (runtime: FleetCliRuntime) => {
    const listed = await runtime.coordination.listOwnerItems.listOwnerItems({ kind: 'merge' });
    return listed.outcome === 'listed' ? listed.items.map(({ item }) => item.state) : listed;
  };

  it.each([
    `https://github.com/${REPOSITORY}.git`,
    `git@github.com:${REPOSITORY}.git`,
    'https://github.com/example-org/former-name.git',
  ])('closes the merge item of a parked run on the scheduled sync of a profile with %s', async (profileRepository) => {
    const runtime = await composed(profileRepository, { enabled: true, mergeOwnerItems: true });
    runtime.execution.forgeRead.listPullRequests = async () => ({ outcome: 'unavailable', reason: 'partial-pull-requests' });
    runtime.execution.forgeRead.readPullRequest = async ({ repository }) =>
      repository?.repo !== 'repository-a' ? { outcome: 'not-found' } : {
        outcome: 'found',
        pullRequest: {
          number: 9, state: 'merged', mergeState: 'unknown', headSha: '9'.repeat(40), headRef: 'feature-9', baseRef: 'main',
          isCrossRepository: false, headRepositoryOwner: 'example-org', mergedAtIso: MERGED_AT, closedAtIso: null, mergeCommitSha: null,
        },
      };
    await parkForOwner(runtime, `https://github.com/${REPOSITORY}.git`);
    expect(await mergeItems(runtime)).toEqual(['open']);

    const { stdout } = await run(['--state-dir', stateDir, 'forge', 'sync', '--if-due'], runtime);
    expect(JSON.parse(stdout)).toMatchObject({ outcome: 'ran', syncOutcome: 'unavailable' });
    expect(await mergeItems(runtime)).toEqual(['closed']);
  });

  it.each([undefined, { enabled: true }, { enabled: true, mergeOwnerItems: false }, { enabled: true, mergeOwnerItems: 'true' }])(
    'parks as before and never asks for a merge item when the conductor policy is %j',
    async (conductor) => {
      const runtime = await composed(REPOSITORY, conductor);
      const recordOwnerItem = vi.spyOn(runtime.coordination.recordOwnerItem, 'recordOwnerItem');
      await parkForOwner(runtime, REPOSITORY);
      expect(recordOwnerItem).not.toHaveBeenCalled();
      expect(await mergeItems(runtime)).toEqual([]);
      const parked = await runtime.conductor.laneRunRepository.get('run-01JB0000000000000000000000');
      expect(parked?.parked?.questionId).toEqual(expect.any(String));
    },
  );

  it('exits 1 with a fixed reason and no path for an unreadable store', async () => {
    const runtime = await composed();
    writeFileSync(join(stateDir, 'forge-observations.json'), '{"schemaVersion":');
    const { code, stdout, stderr } = await run(['forge', 'sync', '--project', PROJECT], runtime);
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [{ mergeRecords: 0, problems: ['observation-not-saved'] }],
    });
    expect(stdout + stderr).not.toContain(stateDir);
  });

  it('answers forge-sync-not-configured when the runtime has no use case', async () => {
    const withoutForge = createFleetCliRuntime({ stateDir, installation: { forge: { mode: 'none' } } as never });
    for (const runtime of [{ execution: {} } as unknown as FleetCliRuntime, withoutForge]) {
      const { code, stdout } = await run(['forge', 'sync', '--project', PROJECT], runtime);
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toEqual({ outcome: 'unavailable', reason: 'forge-sync-not-configured' });
    }
  });

  it('passes on the project and the pull request it was given, whatever the length of a valid number', async () => {
    const { runtime, requests } = recording();
    for (const argv of [
      [],
      ['--project', PROJECT],
      ['--pr', `${REPOSITORY}#7`],
      ['--project', PROJECT, '--pr', `${REPOSITORY}#1234567890`],
      ['--json', JSON.stringify({ pr: `${REPOSITORY}#${Number.MAX_SAFE_INTEGER}` })],
    ]) {
      expect((await run(['forge', 'sync', ...argv], runtime)).code).toBe(0);
    }
    expect(requests).toEqual([
      {},
      { projectId: PROJECT },
      { pr: { repository: REPOSITORY, number: 7 } },
      { projectId: PROJECT, pr: { repository: REPOSITORY, number: 1_234_567_890 } },
      { pr: { repository: REPOSITORY, number: Number.MAX_SAFE_INTEGER } },
    ]);
  });

  it('exits 2 for an unknown, bare or malformed flag and reads nothing', async () => {
    const { runtime, requests } = recording();
    const text = "'--project' must be a text value";
    const pr = "'--pr' must be owner/repo#<number>";
    const number = 'must be a positive integer';
    const cases: readonly (readonly [readonly string[], string])[] = [
      [['extra'], 'Unexpected argument: extra'],
      [['--unknown', 'x'], 'does not accept'],
      [['--project'], text],
      [['--project', ''], 'must be a plain project id'],
      [['--project', 'not a project id'], 'must be a plain project id'],
      // The bound is checked before the value is matched, so the refusal names the bound.
      [['--project', 'é'.repeat(129)], "'--project' is longer than 256 bytes"],
      [['--pr', `${REPOSITORY}#${'9'.repeat(257)}`], "'--pr' is longer than 256 bytes"],
      [['--pr'], "'--pr' must be a text value"],
      [['--pr', ''], number],
      [['--pr', REPOSITORY], number],
      [['--pr', `${REPOSITORY}#`], number],
      [['--pr', `${REPOSITORY}#0`], number],
      [['--pr', `${REPOSITORY}#07`], number],
      [['--pr', `${REPOSITORY}#x`], number],
      [['--pr', `${REPOSITORY}#9007199254740992`], number],
      [['--pr', `${REPOSITORY}#7#8`], pr],
      [['--pr', 'repository-a#7'], pr],
      [['--pr', 'a/b/c#7'], pr],
      [['--json', '{"project":null}'], text],
      [['--json', '{"project":[]}'], text],
      [['--json', '{"project":{"0":"a","length":1}}'], text],
      [['--json', '{"project":7}'], text],
      [['--json', '{"unknown":"x"}'], 'does not accept'],
      [['--json', '{"__proto__":"x"}'], 'does not accept'],
      [['--json', '{"constructor":"x"}'], 'does not accept'],
      [['--json', '{"prototype":"x"}'], 'does not accept'],
      [['--json', '[]'], 'must be a JSON object'],
    ];
    for (const [flags, message] of cases) {
      const { code, stdout, stderr } = await run(['forge', 'sync', ...flags], runtime);
      expect(code, flags.join(' ')).toBe(2);
      expect(stdout, flags.join(' ')).toBe('');
      expect(stderr, flags.join(' ')).toContain(message);
    }
    expect(requests).toEqual([]);
  });

  it('exits 2 for a --json payload that does not parse and reads nothing', async () => {
    const { runtime, requests } = recording();
    for (const payload of ['{"project":', '{"project":"p1"', '{"project":"p1",}', 'not json', '']) {
      const { code, stdout, stderr } = await run(['forge', 'sync', '--json', payload], runtime);
      expect(code, payload).toBe(2);
      expect(stdout, payload).toBe('');
      expect(stderr, payload).toContain('--json payload is not valid JSON');
    }
    expect(requests).toEqual([]);
  });

  it('the handler itself refuses a reserved or unknown key and a value that is not text', async () => {
    const { runtime, requests } = recording();
    const payloads: readonly unknown[] = [
      JSON.parse('{"__proto__":"x"}'), { constructor: 'x' }, { prototype: 'x' }, { unknown: 'x' },
      { project: [] }, { project: { 0: 'a', length: 1 } }, { project: null }, { pr: 7 }, { pr: true },
    ];
    for (const payload of payloads) {
      await expect(forgeCommands['sync']!(payload as Payload, runtime)).rejects.toThrow(CliUsageError);
    }
    expect(requests).toEqual([]);
  });

  it('exits 1 for an unavailable or refused result', async () => {
    for (const result of [
      { outcome: 'unavailable', reason: 'sync-incomplete', repositories: [] },
      { outcome: 'refused', reason: 'project-not-active' },
    ]) {
      const { code, stdout } = await run(['forge', 'sync', '--project', PROJECT], recording(result).runtime);
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toEqual(result);
    }
  });

  it('forge sync --if-due reads the forge once, stores the time and skips the next call inside the interval', async () => {
    const { runtime, requests } = periodicRuntime(CLEAR_HALT);
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    const argv = ['--state-dir', stateDir, 'forge', 'sync', '--if-due', '--interval-minutes', '60'];
    const first = await run(argv, runtime);
    expect(first.code, first.stdout).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({
      outcome: 'ran',
      reason: null,
      syncOutcome: 'recorded',
      repositoryCount: 1,
      problemCount: 0,
    });
    expect(requests).toHaveLength(1);
    const stored = JSON.parse(readFileSync(journalFile, 'utf8')) as Record<string, unknown>;
    expect(stored).toMatchObject({
      schemaVersion: 1,
      outcome: 'recorded',
      repositoryCount: 1,
      problemCount: 0,
    });
    expect(Number.isNaN(Date.parse(String(stored.atIso)))).toBe(false);

    const second = await run(argv, runtime);
    expect(second.code, second.stdout).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({
      outcome: 'skipped',
      reason: 'not-due',
      syncOutcome: null,
    });
    expect(requests).toHaveLength(1);

    writeFileSync(journalFile, JSON.stringify({ ...stored, atIso: '2020-01-01T00:00:00.000Z' }));
    const third = await run(argv, runtime);
    expect(third.code, third.stdout).toBe(0);
    expect(JSON.parse(third.stdout)).toMatchObject({ outcome: 'ran', syncOutcome: 'recorded' });
    expect(requests).toHaveLength(2);
  });

  it('forge sync --if-due reads the forge once when the clock was set back and skips the next tick', async () => {
    const { runtime, requests } = periodicRuntime(CLEAR_HALT);
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    // The clock was set back: the journal holds a time the current clock has not reached.
    const ahead = '2099-01-01T00:00:00.000Z';
    writeFileSync(
      journalFile,
      JSON.stringify({
        schemaVersion: 1,
        atIso: ahead,
        outcome: 'recorded',
        repositoryCount: 1,
        problemCount: 0,
      }),
    );
    const argv = ['--state-dir', stateDir, 'forge', 'sync', '--if-due', '--interval-minutes', '60'];
    const first = await run(argv, runtime);
    expect(first.code, first.stdout).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({
      outcome: 'ran',
      reason: null,
      syncOutcome: 'recorded',
    });
    expect(requests).toHaveLength(1);
    const stored = JSON.parse(readFileSync(journalFile, 'utf8')) as Record<string, unknown>;
    expect(Date.parse(String(stored.atIso))).toBeLessThan(Date.parse(ahead));
    expect(Date.parse(String(stored.atIso))).toBeGreaterThan(Date.now() - 60_000);

    const second = await run(argv, runtime);
    expect(second.code, second.stdout).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({
      outcome: 'skipped',
      reason: 'not-due',
      syncOutcome: null,
    });
    expect(requests).toHaveLength(1);
  });

  it('forge sync --if-due makes no forge call while the conductor is halted or its marker cannot be read', async () => {
    const cases: readonly {
      readonly label: string;
      readonly read: () => Promise<unknown>;
      readonly code: number;
      readonly reason: string;
    }[] = [
      {
        label: 'halted',
        read: async () => ({ state: 'halted', record: { version: 1, halted: true, changedAtIso: '2026-12-30T09:00:00.000Z' } }),
        code: 0,
        reason: 'halted',
      },
      {
        label: 'unreadable',
        read: async () => ({ state: 'unreadable' }),
        code: 1,
        reason: 'halt-unknown',
      },
      {
        label: 'throw',
        read: async () => {
          throw new Error('halt marker could not be read');
        },
        code: 1,
        reason: 'halt-unknown',
      },
    ];
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    for (const scenario of cases) {
      const { runtime, requests } = periodicRuntime(scenario.read);
      const result = await run(['--state-dir', stateDir, 'forge', 'sync', '--if-due'], runtime);
      expect(result.code, scenario.label).toBe(scenario.code);
      expect(JSON.parse(result.stdout)).toMatchObject({
        outcome: 'skipped',
        reason: scenario.reason,
        syncOutcome: null,
      });
      expect(requests, scenario.label).toEqual([]);
      expect(existsSync(journalFile), scenario.label).toBe(false);
    }
  });

  it('forge sync --if-due refuses an unreadable, oversized, linked or malformed journal and leaves its bytes unchanged', async () => {
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    const valid = JSON.stringify({
      schemaVersion: 1,
      atIso: '2026-12-30T09:00:00.000Z',
      outcome: 'recorded',
      repositoryCount: 1,
      problemCount: 0,
    });
    const expectRefused = async (label: string) => {
      const { runtime, requests } = periodicRuntime(CLEAR_HALT);
      const result = await run(['--state-dir', stateDir, 'forge', 'sync', '--if-due'], runtime);
      expect(result.code, label).toBe(1);
      expect(JSON.parse(result.stdout), label).toEqual({
        outcome: 'refused',
        reason: 'journal-unreadable',
        syncOutcome: null,
        repositoryCount: 0,
        problemCount: 0,
      });
      expect(requests, label).toEqual([]);
    };

    mkdirSync(journalFile);
    await expectRefused('unreadable');
    expect(lstatSync(journalFile).isDirectory()).toBe(true);
    rmSync(journalFile, { recursive: true, force: true });

    const oversized = Buffer.from('x'.repeat(4097), 'utf8');
    writeFileSync(journalFile, oversized);
    await expectRefused('oversized');
    expect(readFileSync(journalFile).equals(oversized)).toBe(true);
    rmSync(journalFile);

    const target = join(stateDir, 'journal-target.json');
    writeFileSync(target, valid);
    symlinkSync(target, journalFile);
    await expectRefused('linked');
    expect(lstatSync(journalFile).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(valid);
    rmSync(journalFile);

    const malformed = [
      'not json',
      'null',
      '[]',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":1}',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":1,"problemCount":0,"extra":true}',
      '{"schemaVersion":1,"atIso":"not-an-instant","outcome":"recorded","repositoryCount":0,"problemCount":0}',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"done","repositoryCount":0,"problemCount":0}',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":-1,"problemCount":0}',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":0,"problemCount":1.5}',
      '{"schemaVersion":2,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":0,"problemCount":0}',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":0,"problemCount":0,"__proto__":{}}',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":0,"problemCount":0,"constructor":{}}',
      '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","outcome":"recorded","repositoryCount":0,"problemCount":0,"prototype":{}}',
    ];
    for (const text of malformed) {
      writeFileSync(journalFile, text);
      await expectRefused(text);
      expect(readFileSync(journalFile, 'utf8')).toBe(text);
    }
  });

  it('forge sync --if-due exits 2 with --project, --pr, a value or an interval outside 1 to 1440 and reads nothing', async () => {
    const { runtime, requests, haltReads } = periodicRuntime(CLEAR_HALT);
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    const cases: readonly (readonly string[])[] = [
      ['--if-due', '--project', 'secret-project-value'],
      ['--if-due', '--pr', 'secret-org/repository#7'],
      ['--if-due=yes'],
      ['--if-due', 'false'],
      ['--json', '{"ifDue":false}'],
      ['--json', '{"ifDue":true,"project":"secret-project-value"}'],
      ['--interval-minutes', '10'],
      ['--json', '{"intervalMinutes":"10"}'],
      ['--if-due', '--interval-minutes', '0'],
      ['--if-due', '--interval-minutes', '1441'],
      ['--if-due', '--interval-minutes', '99999'],
      ['--if-due', '--interval-minutes', '1.5'],
      ['--if-due', '--interval-minutes', 'ten'],
      ['--if-due', '--interval-minutes'],
      ['--if-due', '--interval-minutes='],
      ['--json', '{"ifDue":true,"intervalMinutes":10}'],
      ['--if-due', '--unknown', 'secret-unknown-value'],
    ];
    for (const flags of cases) {
      const result = await run(['--state-dir', stateDir, 'forge', 'sync', ...flags], runtime);
      expect(result.code, flags.join(' ')).toBe(2);
      expect(result.stdout, flags.join(' ')).toBe('');
      expect(result.stderr, flags.join(' ')).not.toBe('');
      expect(result.stderr, flags.join(' ')).not.toContain(stateDir);
      for (const value of ['secret-project-value', 'secret-org', '99999', 'secret-unknown-value']) {
        expect(result.stderr, flags.join(' ')).not.toContain(value);
      }
    }
    expect(requests).toEqual([]);
    expect(haltReads()).toBe(0);
    expect(existsSync(journalFile)).toBe(false);
  });

  it('forge sync without --if-due neither reads nor writes the journal', async () => {
    const { runtime, requests } = recording();
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    expect(existsSync(journalFile)).toBe(false);
    const first = await run(['--state-dir', stateDir, 'forge', 'sync', '--project', PROJECT], runtime);
    expect(first.code, first.stdout).toBe(0);
    expect(requests).toHaveLength(1);
    expect(existsSync(journalFile)).toBe(false);

    const malformed = '{"schemaVersion":';
    writeFileSync(journalFile, malformed);
    const second = await run(['--state-dir', stateDir, 'forge', 'sync'], runtime);
    expect(second.code, second.stdout).toBe(0);
    expect(requests).toHaveLength(2);
    expect(readFileSync(journalFile, 'utf8')).toBe(malformed);
  });

  it('forge sync --if-due takes its clock after the halt and journal preflight', async () => {
    let haltFinishedAt = 0;
    const { runtime, requests } = periodicRuntime(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      haltFinishedAt = Date.now();
      return { state: 'clear', record: null };
    });
    const result = await forgeSyncIfDue({ ifDue: true }, runtime, { stateDir });
    expect(result).toMatchObject({ outcome: 'ran', syncOutcome: 'recorded' });
    expect(requests).toHaveLength(1);
    const stored = await readForgeSyncJournal(stateDir);
    expect(stored).not.toBeNull();
    expect(Date.parse(stored!.atIso)).toBeGreaterThanOrEqual(haltFinishedAt);
  });

  it('forge sync --if-due holds the journal lock before it reads the forge, and a second tick waits and skips', async () => {
    const lockFile = join(stateDir, 'forge-sync-journal.json.lock');
    const requests: RecordForgeObservationRequest[] = [];
    let releaseForge: (() => void) | undefined;
    let forgeRead = 0;
    const recordForgeObservation = async (request: RecordForgeObservationRequest) => {
      requests.push(request);
      forgeRead += 1;
      await new Promise<void>((resolve) => {
        releaseForge = resolve;
      });
      return {
        outcome: 'recorded',
        repositories: [
          {
            projectId: PROJECT,
            repository: REPOSITORY,
            pullRequests: 1,
            mergeRecords: 0,
            ownerItems: 0,
            problems: [],
          },
        ],
      };
    };
    const runtime = {
      execution: { recordForgeObservation: { recordForgeObservation } },
      conductor: { halt: { read: CLEAR_HALT } },
    } as unknown as FleetCliRuntime;

    const first = forgeSyncIfDue({ ifDue: true }, runtime, { stateDir });
    // Wait until the first tick is inside the forge read, then check the lock.
    await vi.waitFor(() => expect(forgeRead).toBe(1));
    expect(existsSync(lockFile)).toBe(true);

    const second = forgeSyncIfDue({ ifDue: true }, runtime, { stateDir });
    // Give the second tick time to reach the lock; the forge is still unread a second time.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(forgeRead).toBe(1);

    releaseForge!();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ outcome: 'ran', syncOutcome: 'recorded' });
    // The second tick waited for the lock, saw the first tick's journal entry and skipped.
    expect(secondResult).toMatchObject({ outcome: 'skipped', reason: 'not-due', syncOutcome: null });
    expect(requests).toHaveLength(1);
  });

  it('forge sync --if-due refuses journal-unreadable without reading the forge when the journal lock cannot be acquired', async () => {
    const { runtime, requests } = periodicRuntime(CLEAR_HALT);
    // A state directory the lock file cannot be created in: acquiring the lock
    // fails before any work starts, so the tick refuses without reading the forge.
    chmodSync(stateDir, 0o555);
    try {
      const result = await forgeSyncIfDue({ ifDue: true }, runtime, { stateDir });
      expect(result).toEqual({ outcome: 'refused', reason: 'journal-unreadable' });
      expect(requests).toEqual([]);
    } finally {
      chmodSync(stateDir, 0o755);
    }
  });

  it('forge sync --if-due writes the journal with the tick clock, not an independent system clock', async () => {
    const { runtime, requests } = periodicRuntime(CLEAR_HALT);
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    // A stored time ahead of the tick clock (a rollback) but behind the real
    // system clock: only the tick's own clock may decide which time stays.
    const realNow = Date.now();
    const storedIso = new Date(realNow - 60_000).toISOString();
    const tickNowIso = new Date(realNow - 10 * 86_400_000).toISOString();
    writeFileSync(
      journalFile,
      JSON.stringify({
        schemaVersion: 1,
        atIso: storedIso,
        outcome: 'recorded',
        repositoryCount: 1,
        problemCount: 0,
      }),
    );
    const result = await forgeSyncIfDue({ ifDue: true }, runtime, { stateDir, nowIso: tickNowIso });
    expect(result).toMatchObject({ outcome: 'ran', syncOutcome: 'recorded' });
    expect(requests).toHaveLength(1);
    expect(await readForgeSyncJournal(stateDir)).toEqual({
      atIso: tickNowIso,
      outcome: 'recorded',
      repositoryCount: 1,
      problemCount: 0,
    });
  });

  it('forge sync --if-due remembers a failed journal write for a fresh invocation, not only in this process', async () => {
    const journalFile = join(stateDir, 'forge-sync-journal.json');
    const dueJournal = JSON.stringify({
      schemaVersion: 1,
      atIso: '2020-01-01T00:00:00.000Z',
      outcome: 'recorded',
      repositoryCount: 1,
      problemCount: 0,
    });
    writeFileSync(journalFile, dueJournal);
    const requests: RecordForgeObservationRequest[] = [];
    const recordForgeObservation = async (request: RecordForgeObservationRequest) => {
      requests.push(request);
      // Make the journal unwritable for the write that follows the forge read.
      rmSync(journalFile, { recursive: true, force: true });
      mkdirSync(journalFile);
      return { outcome: 'recorded', repositories: [] };
    };
    const runtime = {
      execution: { recordForgeObservation: { recordForgeObservation } },
      conductor: { halt: { read: CLEAR_HALT } },
    } as unknown as FleetCliRuntime;

    const first = await forgeSyncIfDue({ ifDue: true }, runtime, { stateDir });
    expect(first).toMatchObject({ outcome: 'refused', reason: 'journal-write-failed' });
    expect(requests).toHaveLength(1);

    // The old journal still says the tick is due, and the failed write left a
    // durable trace of the attempt beside it.
    rmSync(journalFile, { recursive: true, force: true });
    writeFileSync(journalFile, dueJournal);

    // A fresh module is a fresh process: nothing of the first tick is left in
    // memory, so only what is on disk can stop the second forge read.
    vi.resetModules();
    const fresh = await import('./forge.js');
    expect(fresh.forgeSyncIfDue).not.toBe(forgeSyncIfDue);
    const second = await fresh.forgeSyncIfDue({ ifDue: true }, runtime, { stateDir });
    expect(second).toMatchObject({ outcome: 'skipped', reason: 'not-due', syncOutcome: null });
    expect(requests).toHaveLength(1);
  });

  it('forge sync --if-due reads no forge when the attempt cannot be recorded', async () => {
    const { runtime, requests } = periodicRuntime(async () => {
      // The state directory turns unwritable before the forge is read, so the
      // attempt cannot be recorded and the tick must not read the forge.
      chmodSync(stateDir, 0o555);
      return { state: 'clear', record: null };
    });
    try {
      const result = await forgeSyncIfDue({ ifDue: true }, runtime, { stateDir });
      expect(result).toMatchObject({ outcome: 'refused', reason: 'journal-write-failed' });
      expect(requests).toEqual([]);
    } finally {
      chmodSync(stateDir, 0o755);
    }
  });

  it('forge sync journal keeps the newer run time when an older write arrives last', async () => {
    const newer = {
      atIso: '2026-12-30T10:00:00.000Z',
      outcome: 'recorded' as const,
      repositoryCount: 2,
      problemCount: 0,
    };
    const older = { ...newer, atIso: '2026-12-30T09:00:00.000Z', repositoryCount: 1 };
    await writeForgeSyncJournal(stateDir, older, { nowIso: '2026-12-30T09:00:00.000Z' });
    await writeForgeSyncJournal(stateDir, newer, { nowIso: '2026-12-30T10:00:00.000Z' });
    await writeForgeSyncJournal(stateDir, older, { nowIso: '2026-12-30T11:00:00.000Z' });
    expect(await readForgeSyncJournal(stateDir)).toEqual(newer);
  });

  it('forge sync journal replaces a stored time the clock has not reached when the clock was set back', async () => {
    const ahead = {
      atIso: '2026-12-30T11:00:00.000Z',
      outcome: 'recorded' as const,
      repositoryCount: 3,
      problemCount: 0,
    };
    const afterRollback = { ...ahead, atIso: '2026-12-30T09:00:00.000Z', repositoryCount: 1 };
    await writeForgeSyncJournal(stateDir, ahead, { nowIso: '2026-12-30T11:00:00.000Z' });
    await writeForgeSyncJournal(stateDir, afterRollback, { nowIso: '2026-12-30T09:00:00.000Z' });
    expect(await readForgeSyncJournal(stateDir)).toEqual(afterRollback);
  });

  it('forge sync --if-due refuses malformed flags before reading an invalid installation', async () => {
    const bad = join(stateDir, 'invalid-installation.json');
    writeFileSync(bad, '{ definitely not json');
    vi.stubEnv('FLEET_INSTALLATION_FILE', bad);
    const cases: readonly (readonly string[])[] = [
      ['--if-due', '--project', 'secret-project-value'],
      ['--if-due', '--pr', 'secret-org/repository#7'],
      ['--if-due=yes'],
      ['--json', '{"ifDue":false}'],
      ['--interval-minutes', '10'],
      ['--if-due', '--interval-minutes', '0'],
      ['--if-due', '--interval-minutes', '1441'],
      ['--if-due', '--interval-minutes', 'ten'],
      ['--if-due', '--unknown', 'secret-unknown-value'],
      ['--json', '{"ifDue":'],
    ];
    for (const flags of cases) {
      const result = await run(['--state-dir', stateDir, 'forge', 'sync', ...flags]);
      expect(result.code, flags.join(' ')).toBe(2);
      expect(result.stdout, flags.join(' ')).toBe('');
      expect(result.stderr, flags.join(' ')).not.toBe('');
      expect(result.stderr, flags.join(' ')).not.toContain('installation invalid');
      expect(result.stderr, flags.join(' ')).not.toContain(stateDir);
      expect(existsSync(join(stateDir, 'forge-sync-journal.json')), flags.join(' ')).toBe(false);
    }
  });

  it('the help lists the forge sync command', async () => {
    const { code, stdout } = await run(['--help'], recording().runtime);
    expect(code).toBe(0);
    expect(stdout).toContain(
      'forge sync [--project <id>] [--pr <owner/repo>#<n>] [--if-due] [--interval-minutes <n>]',
    );
  });

  describe('forge sync --if-due with damaged attempt record', () => {
    let attemptFile: string;

    beforeEach(() => {
      attemptFile = join(stateDir, 'forge-sync-attempt.json');
    });

    const damagedContents: readonly (readonly [string, string])[] = [
      ['empty file', ''],
      ['not json', 'not json'],
      ['null', 'null'],
      ['array', '[]'],
      ['missing atIso', '{"schemaVersion":1}'],
      ['missing schemaVersion', '{"atIso":"2026-12-30T09:00:00.000Z"}'],
      ['wrong atIso type', '{"schemaVersion":1,"atIso":123}'],
      ['wrong schemaVersion type', '{"schemaVersion":"1","atIso":"2026-12-30T09:00:00.000Z"}'],
      ['unknown key', '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","extra":true}'],
      ['reserved __proto__', '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","__proto__":{}}'],
      ['reserved constructor', '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","constructor":{}}'],
      ['reserved prototype', '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","prototype":{}}'],
      ['array-like object', '{"schemaVersion":1,"atIso":"2026-12-30T09:00:00.000Z","0":"x","length":1}'],
      ['invalid instant', '{"schemaVersion":1,"atIso":"not-an-instant"}'],
      ['too large (5000 bytes)', 'x'.repeat(5000)],
    ];

    it.each(damagedContents)(
      'forge sync --if-due takes the file time of a damaged attempt record (%s), waits for the interval and then goes on',
      async (_label, content) => {
        const { runtime, requests } = periodicRuntime(CLEAR_HALT);
        const fileTime = new Date('2026-12-30T09:00:00.000Z');
        writeFileSync(attemptFile, content);
        // Set the file time to 29 minutes before the tick's clock
        const tickTime = new Date(fileTime.getTime() + 29 * 60_000);
        chmodSync(attemptFile, 0o644);
        // Use utimesSync to set both atime and mtime
        const fs = await import('node:fs');
        fs.utimesSync(attemptFile, tickTime, fileTime);

        // Tick at 29 minutes after file time (within interval) -> not-due
        const result1 = await forgeSyncIfDue({ ifDue: true, intervalMinutes: '30' }, runtime, {
          stateDir,
          nowIso: tickTime.toISOString(),
        });
        expect(result1).toMatchObject({ outcome: 'skipped', reason: 'not-due', syncOutcome: null });
        expect(requests).toHaveLength(0);
        // File should be untouched
        expect(readFileSync(attemptFile, 'utf8')).toBe(content);

        // Tick at 30 minutes after file time (interval elapsed) -> runs once, file removed
        const tickTime2 = new Date(fileTime.getTime() + 30 * 60_000);
        const result2 = await forgeSyncIfDue({ ifDue: true, intervalMinutes: '30' }, runtime, {
          stateDir,
          nowIso: tickTime2.toISOString(),
        });
        expect(result2).toMatchObject({ outcome: 'ran', syncOutcome: 'recorded' });
        expect(requests).toHaveLength(1);
        // Attempt file should be gone (cleared after journal write)
        expect(existsSync(attemptFile)).toBe(false);

        // Tick at 31 minutes after file time -> not-due (journal now has the time)
        const tickTime3 = new Date(fileTime.getTime() + 31 * 60_000);
        const result3 = await forgeSyncIfDue({ ifDue: true, intervalMinutes: '30' }, runtime, {
          stateDir,
          nowIso: tickTime3.toISOString(),
        });
        expect(result3).toMatchObject({ outcome: 'skipped', reason: 'not-due', syncOutcome: null });
        expect(requests).toHaveLength(1);
      },
    );

    it('forge sync --if-due reads the forge once for a damaged attempt record with a file time ahead of the clock', async () => {
      const { runtime, requests } = periodicRuntime(CLEAR_HALT);
      const content = 'not json';
      writeFileSync(attemptFile, content);
      // File time is 1 hour ahead of the clock
      const clockTime = new Date('2026-12-30T09:00:00.000Z');
      const fileTime = new Date(clockTime.getTime() + 60 * 60_000);
      const fs = await import('node:fs');
      fs.utimesSync(attemptFile, fileTime, fileTime);

      // First tick: due (file time ahead of clock), reads forge once
      const result1 = await forgeSyncIfDue({ ifDue: true, intervalMinutes: '30' }, runtime, {
        stateDir,
        nowIso: clockTime.toISOString(),
      });
      expect(result1).toMatchObject({ outcome: 'ran', syncOutcome: 'recorded' });
      expect(requests).toHaveLength(1);
      // Attempt file should be gone
      expect(existsSync(attemptFile)).toBe(false);

      // Second tick a minute later: not-due (journal has the time)
      const clockTime2 = new Date(clockTime.getTime() + 60_000);
      const result2 = await forgeSyncIfDue({ ifDue: true, intervalMinutes: '30' }, runtime, {
        stateDir,
        nowIso: clockTime2.toISOString(),
      });
      expect(result2).toMatchObject({ outcome: 'skipped', reason: 'not-due', syncOutcome: null });
      expect(requests).toHaveLength(1);
    });

    it('forge sync --if-due still refuses an attempt record that is a folder or a link', async () => {
      const { runtime, requests } = periodicRuntime(CLEAR_HALT);
      const clockTime = new Date('2026-12-30T09:00:00.000Z');

      // First: a folder
      rmSync(attemptFile, { force: true });
      mkdirSync(attemptFile);
      let result = await forgeSyncIfDue({ ifDue: true, intervalMinutes: '30' }, runtime, {
        stateDir,
        nowIso: clockTime.toISOString(),
      });
      expect(result).toEqual({
        outcome: 'refused',
        reason: 'journal-unreadable',
        syncOutcome: null,
        repositoryCount: 0,
        problemCount: 0,
      });
      expect(requests).toHaveLength(0);
      expect(lstatSync(attemptFile).isDirectory()).toBe(true);

      // Second: a link to a plain damaged file
      rmSync(attemptFile, { recursive: true, force: true });
      const target = join(stateDir, 'attempt-target.json');
      writeFileSync(target, 'not json');
      symlinkSync(target, attemptFile);
      result = await forgeSyncIfDue({ ifDue: true, intervalMinutes: '30' }, runtime, {
        stateDir,
        nowIso: clockTime.toISOString(),
      });
      expect(result).toEqual({
        outcome: 'refused',
        reason: 'journal-unreadable',
        syncOutcome: null,
        repositoryCount: 0,
        problemCount: 0,
      });
      expect(requests).toHaveLength(0);
      expect(lstatSync(attemptFile).isSymbolicLink()).toBe(true);
    });
  });
});
