/**
 * The `forge sync` command: its closed flag record, its exit codes, and the
 * recorder the composition binds over the real stores. The sync's own rules are
 * tested beside its use case.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ForgeListedPullRequest, RecordForgeObservationRequest } from '@fleet/work-execution';

import { forgeCommands } from './forge.js';
import { CliUsageError, type Payload } from './payload.js';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';

const PROJECT = 'project-a';
const REPOSITORY = 'example-org/repository-a';
const MERGED_AT = '2026-12-01T09:00:00.000Z';

async function run(argv: readonly string[], runtime: FleetCliRuntime) {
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

describe('forge sync', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-forge-sync-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** The composed runtime of an installation with one project, over a forge that lists two pull requests. */
  async function composed() {
    const runtime = createFleetCliRuntime({
      stateDir,
      installation: { forge: { mode: 'github', owner: 'example-org', repo: 'repository-a' } } as never,
    });
    const registered = await runtime.coordination.registerProjectProfile.registerProjectProfile({
      projectId: PROJECT,
      displayName: 'Project A',
      repository: REPOSITORY,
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

  it('the help lists the forge sync command', async () => {
    const { code, stdout } = await run(['--help'], recording().runtime);
    expect(code).toBe(0);
    expect(stdout).toContain('forge sync [--project <id>] [--pr <owner/repo>#<n>]');
  });
});
