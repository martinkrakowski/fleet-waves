/**
 * `fleet-v2 projects` (lane P6a): list, show, add, edit and retire project
 * profiles against a temp state directory and a v2 installation (hosts `orch`
 * and `runner-1`, verification procedure `verify`), plus the v1/absent
 * installation path where host and procedure name checks are not wired.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import type { ProjectGeneratorStateRecord } from '@fleet/operator-coordination';

import {
  ProbeProjectUseCase,
  ProjectProbeAdapter,
  ProjectProbeRecordAdapter,
  ProjectProfileReadAdapter,
  RegisterWorkOrderUseCase,
  WorkOrderRepositoryAdapter,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import type { ProjectsCliOptions } from '../projects.js';
import { grantCapabilities } from './capability-grant-fixture.js';
import { ephemeralOwnerKey } from './signed-decision-fixture.js';

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'fleet-projects-command-'));
  createdDirs.push(directory);
  return directory;
}

function mockIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
    stdout,
    stderr,
  };
}

/** A loader-valid v2 installation with hosts `orch` and `runner-1` and procedure `verify`. */
function v2Installation(): FleetInstallation {
  return {
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      orch: {
        transport: 'local',
        worktreeRoot: '/srv/worktrees/orch',
        roles: ['orchestrator', 'verifier'],
      },
      'runner-1': {
        transport: 'ssh',
        sshAlias: 'r1',
        worktreeRoot: '/srv/worktrees/runner-1',
        roles: ['lane-runner'],
        runner: { kind: 'opencode', port: 4166 },
      },
    },
    verification: {
      procedures: {
        verify: { command: 'yarn', args: ['test'] },
      },
    },
  };
}

function makeV2Runtime(stateDir: string): FleetCliRuntime {
  return createFleetCliRuntime({
    stateDir,
    installation: v2Installation(),
  });
}

async function runProjects(
  argv: readonly string[],
  runtime: FleetCliRuntime,
  options?: ProjectsCliOptions,
): Promise<{ code: number; out: string; err: string }> {
  const { io, stdout, stderr } = mockIo();
  const code = await runCli(
    ['projects', ...argv],
    io,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    options,
  );
  return { code, out: stdout.join(''), err: stderr.join('') };
}

const BASE_ADD_FLAGS: readonly string[] = [
  '--project-id',
  'alpha',
  '--display-name',
  'Alpha Service',
  '--repository',
  'https://example.com/alpha.git',
  '--dispatcher-host',
  'orch',
  '--policy-revision',
  'pol-1',
  '--max-lanes',
  '2',
];

/** Register one more project using the same fixture as BASE_ADD_FLAGS. */
async function addProject(runtime: FleetCliRuntime, projectId: string): Promise<void> {
  const added = await runProjects(
    ['add', ...BASE_ADD_FLAGS.map((flag) => (flag === 'alpha' ? projectId : flag)), '--yes'],
    runtime,
  );
  expect(added.code, added.err).toBe(0);
}

/** Store a generator state through the coordination record port. */
async function recordGenerator(
  runtime: FleetCliRuntime,
  projectId: string,
  expectedRevision: number,
  generatorState: ProjectGeneratorStateRecord,
): Promise<void> {
  const result = await runtime.coordination.recordProjectProbe.recordProjectProbe({
    projectId,
    expectedRevision,
    receipt: {
      probedAtIso: '2026-12-22T00:00:00.000Z',
      probedFrom: 'orch',
      checks: [],
      generatorState,
    },
  });
  expect(result.outcome, JSON.stringify(result)).toBe('recorded');
}

/** The project ids in a text list, in printed order. */
function listedIds(out: string): string[] {
  return out
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.split('  ')[0]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('fleet-v2 projects', () => {
  it('adds a project and lists it at rev 0', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const added = await runProjects(
      [
        'add',
        ...BASE_ADD_FLAGS,
        '--default-branch',
        'main',
        '--clones',
        'runner-1=/srv/repos/alpha:/srv/worktrees/runner-1',
        '--gate-procedures',
        'verify',
        '--allowed-prefixes',
        'packages/a,packages/b',
        '--yes',
      ],
      runtime,
    );
    expect(added.code).toBe(0);
    expect(added.err).toBe('');
    expect(added.out).toContain('register project alpha\n');
    expect(added.out).toContain('  displayName: Alpha Service\n');
    expect(added.out).toContain('  designatedDispatcherHost: orch\n');
    expect(added.out).toContain('registered project alpha (rev 0)\n');

    const listed = await runProjects(['list'], runtime);
    expect(listed.code).toBe(0);
    expect(listed.out).toBe(
      'alpha  active  rev 0  https://example.com/alpha.git  probe none  generator unknown\n',
    );
  });

  it('refuses add with an unknown dispatcher host on a v2 installation (exit 1)', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const added = await runProjects(
      [
        'add',
        '--project-id',
        'alpha',
        '--display-name',
        'Alpha Service',
        '--repository',
        'https://example.com/alpha.git',
        '--dispatcher-host',
        'unknown-host',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '2',
        '--yes',
      ],
      runtime,
    );
    expect(added.code).toBe(1);
    expect(added.err).toContain(
      'designatedDispatcherHost unknown-host is not a host in the installation',
    );
  });

  it('prints nothing changed and exits 1 when add is declined, leaving list empty', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const added = await runProjects(['add', ...BASE_ADD_FLAGS], runtime, {
      confirm: async () => false,
    });
    expect(added.code).toBe(1);
    expect(added.out).toContain('nothing changed\n');

    const listed = await runProjects(['list'], runtime);
    expect(listed.code).toBe(0);
    expect(listed.out).toBe('');
  });

  it('edits only the given fields, prints the diff, replaces whole lists and advances to rev 1', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    await runProjects(
      [
        'add',
        ...BASE_ADD_FLAGS,
        '--allowed-prefixes',
        'packages/a,packages/b',
        '--yes',
      ],
      runtime,
    );

    const edited = await runProjects(['edit', 'alpha', '--max-lanes', '3'], runtime, {
      confirm: async () => true,
    });
    expect(edited.code).toBe(0);
    expect(edited.out).toBe(
      '- maxConcurrentLanes: 2\n+ maxConcurrentLanes: 3\nupdated project alpha (rev 1)\n',
    );

    const listedAfterFirstEdit = await runProjects(['list'], runtime);
    expect(listedAfterFirstEdit.out).toBe(
      'alpha  active  rev 1  https://example.com/alpha.git  probe none  generator unknown\n',
    );

    const listReplaced = await runProjects(
      ['edit', 'alpha', '--allowed-prefixes', 'apps/cli', '--yes'],
      runtime,
    );
    expect(listReplaced.code).toBe(0);
    expect(listReplaced.out).toContain(
      '- defaultAllowedPathPrefixes: packages/a, packages/b\n+ defaultAllowedPathPrefixes: apps/cli\n',
    );
    expect(listReplaced.out).toContain('updated project alpha (rev 2)\n');

    const shown = await runProjects(['show', 'alpha', '--json'], runtime);
    const parsed = JSON.parse(shown.out) as {
      outcome: string;
      profile: {
        maxConcurrentLanes: number;
        defaultAllowedPathPrefixes: string[];
        displayName: string;
        revision: number;
      };
    };
    expect(parsed.outcome).toBe('found');
    expect(parsed.profile.maxConcurrentLanes).toBe(3);
    expect(parsed.profile.defaultAllowedPathPrefixes).toEqual(['apps/cli']);
    expect(parsed.profile.displayName).toBe('Alpha Service');
    expect(parsed.profile.revision).toBe(2);
  });

  it('registers allowFreeSeats false by default, sets it with --allow-free-seats and shows it (CB17)', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const added = await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);
    expect(added.code).toBe(0);
    const before = await runProjects(['show', 'alpha'], runtime);
    expect(before.out).toContain('allowFreeSeats: false');

    const edited = await runProjects(['edit', 'alpha', '--allow-free-seats', 'true', '--yes'], runtime);
    expect(edited.code).toBe(0);
    expect(edited.out).toContain('- allowFreeSeats: false\n+ allowFreeSeats: true\n');
    const after = await runProjects(['show', 'alpha'], runtime);
    expect(after.out).toContain('allowFreeSeats: true');

    const back = await runProjects(['edit', 'alpha', '--allow-free-seats', 'false', '--yes'], runtime);
    expect(back.code).toBe(0);
    expect((await runProjects(['show', 'alpha'], runtime)).out).toContain('allowFreeSeats: false');
  });

  it('registers a project with --allow-free-seats true, and refuses any other value as a usage error (CB17)', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const added = await runProjects(['add', ...BASE_ADD_FLAGS, '--allow-free-seats', 'true', '--yes'], runtime);
    expect(added.code).toBe(0);
    expect(added.out).toContain('  allowFreeSeats: true\n');
    expect((await runProjects(['show', 'alpha'], runtime)).out).toContain('allowFreeSeats: true');

    const bad = await runProjects(['edit', 'alpha', '--allow-free-seats', 'maybe', '--yes'], runtime);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--allow-free-seats must be true or false');
    const badAdd = await runProjects(
      ['add', ...BASE_ADD_FLAGS.map((flag) => (flag === 'alpha' ? 'beta' : flag)), '--allow-free-seats', '--yes'],
      runtime,
    );
    expect(badAdd.code).toBe(2);
  });

  it('refuses edit with no field flags as a usage error (exit 2)', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);

    const edited = await runProjects(['edit', 'alpha'], runtime);
    expect(edited.code).toBe(2);
    expect(edited.err).toContain('projects edit requires at least one field flag');
  });

  it('refuses edit with exit 1 when another write advances the revision before confirm resolves', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);

    const edited = await runProjects(['edit', 'alpha', '--max-lanes', '5'], runtime, {
      confirm: async () => {
        const concurrent = await runtime.coordination.updateProjectProfile.updateProjectProfile({
          projectId: 'alpha',
          expectedRevision: 0,
          changes: { displayName: 'Concurrent Update' },
        });
        expect(concurrent.outcome).toBe('updated');
        return true;
      },
    });
    expect(edited.code).toBe(1);
    expect(edited.err).toContain('project alpha is at revision 1, not 0; read it again');
  });

  it('retires an active profile and refuses a second retire with exit 1', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);

    const retired = await runProjects(['retire', 'alpha', '--yes'], runtime);
    expect(retired.code).toBe(0);
    expect(retired.out).toContain('retire project alpha at rev 0\n');
    expect(retired.out).toContain('retired project alpha\n');

    const listedRetired = await runProjects(['list', '--status', 'retired'], runtime);
    expect(listedRetired.code).toBe(0);
    expect(listedRetired.out).toBe(
      'alpha  retired  rev 1  https://example.com/alpha.git  probe none  generator unknown\n',
    );

    const listedActive = await runProjects(['list', '--status', 'active'], runtime);
    expect(listedActive.code).toBe(0);
    expect(listedActive.out).toBe('');

    const secondRetire = await runProjects(['retire', 'alpha', '--yes'], runtime);
    expect(secondRetire.code).toBe(1);
    expect(secondRetire.err).toContain('project alpha is already retired');
  });

  it('prints clones and last probe check lines in show and parses --json output', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    await runProjects(
      [
        'add',
        ...BASE_ADD_FLAGS,
        '--default-branch',
        'main',
        '--clones',
        'runner-1=/srv/repos/alpha:/srv/worktrees/runner-1',
        '--gate-procedures',
        'verify',
        '--allowed-prefixes',
        'packages/a',
        '--yes',
      ],
      runtime,
    );

    const probeRecorded = await runtime.coordination.recordProjectProbe.recordProjectProbe({
      projectId: 'alpha',
      expectedRevision: 0,
      receipt: {
        probedAtIso: '2026-10-25T04:00:00.000Z',
        probedFrom: 'orch',
        checks: [
          {
            name: 'repo-reachable',
            host: null,
            result: 'pass',
            detail: 'HEAD is main',
          },
          {
            name: 'clone-worktree',
            host: 'runner-1',
            result: 'fail',
            detail: 'missing /srv/repos/alpha',
          },
        ],
      },
    });
    expect(probeRecorded.outcome).toBe('recorded');

    const shown = await runProjects(['show', 'alpha'], runtime);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(
      'clone runner-1: /srv/repos/alpha (worktrees /srv/worktrees/runner-1)\n',
    );
    expect(shown.out).toContain(
      'lastProbe: probedAt 2026-10-25T04:00:00.000Z from orch\n',
    );
    expect(shown.out).toContain('  pass  repo-reachable  -  HEAD is main\n');
    expect(shown.out).toContain(
      '  fail  clone-worktree  runner-1  missing /srv/repos/alpha\n',
    );

    const listed = await runProjects(['list'], runtime);
    expect(listed.code).toBe(0);
    expect(listed.out).toBe(
      'alpha  active  rev 1  https://example.com/alpha.git  probe fail  generator unknown\n',
    );

    const listJson = await runProjects(['list', '--json'], runtime);
    expect(listJson.code).toBe(0);
    const parsedList = JSON.parse(listJson.out) as {
      outcome: string;
      profiles: Array<{ projectId: string; revision: number }>;
    };
    expect(parsedList.outcome).toBe('listed');
    expect(parsedList.profiles).toHaveLength(1);
    expect(parsedList.profiles[0]?.projectId).toBe('alpha');

    const showJson = await runProjects(['show', 'alpha', '--json'], runtime);
    expect(showJson.code).toBe(0);
    const parsedShow = JSON.parse(showJson.out) as {
      outcome: string;
      profile: { projectId: string; clones: Record<string, { path: string; worktreeRoot: string }> };
    };
    expect(parsedShow.outcome).toBe('found');
    expect(parsedShow.profile.clones['runner-1']).toEqual({
      path: '/srv/repos/alpha',
      worktreeRoot: '/srv/worktrees/runner-1',
    });
  });

  it('exits 2 from the parser on a --clones entry missing = or : and exits 1 from the entity on a relative path', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const missingEquals = await runProjects(
      ['add', ...BASE_ADD_FLAGS, '--clones', 'runner-1/srv/repos/a:/srv/worktrees/a', '--yes'],
      runtime,
    );
    expect(missingEquals.code).toBe(2);
    expect(missingEquals.err).toContain("is missing '='");

    const missingColon = await runProjects(
      ['add', ...BASE_ADD_FLAGS, '--clones', 'runner-1=/srv/repos/a', '--yes'],
      runtime,
    );
    expect(missingColon.code).toBe(2);
    expect(missingColon.err).toContain("is missing ':'");

    const relativeClonePath = await runProjects(
      ['add', ...BASE_ADD_FLAGS, '--clones', 'runner-1=relative:/srv/worktrees/a', '--yes'],
      runtime,
    );
    expect(relativeClonePath.code).toBe(1);
    expect(relativeClonePath.err).toContain(
      'ProjectProfile clone runner-1 requires normalised absolute paths',
    );
  });

  it('registers a project without installation name checks when no installation file is present (v1/absent behaviour)', async () => {
    const stateDir = makeTempDir();
    const absentRuntime = createFleetCliRuntime({ stateDir });

    const added = await runProjects(
      [
        'add',
        '--project-id',
        'unlinked',
        '--display-name',
        'Unlinked Project',
        '--repository',
        'https://example.com/unlinked.git',
        '--dispatcher-host',
        'unlisted-host',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '1',
        '--clones',
        'another-host=/srv/repos/unlinked:/srv/worktrees/unlinked',
        '--gate-procedures',
        'unlisted-procedure',
        '--yes',
      ],
      absentRuntime,
    );
    expect(added.code).toBe(0);
    expect(added.out).toContain('registered project unlinked (rev 0)\n');

    const v1Runtime = createFleetCliRuntime({
      stateDir: makeTempDir(),
      installation: { schemaVersion: 1 },
    });
    const addedV1 = await runProjects(
      [
        'add',
        '--project-id',
        'v1-proj',
        '--display-name',
        'V1 Project',
        '--repository',
        'https://example.com/v1.git',
        '--dispatcher-host',
        'unlisted-host',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '1',
        '--yes',
      ],
      v1Runtime,
    );
    expect(addedV1.code).toBe(0);

    const previousInstallationFile = process.env.FLEET_INSTALLATION_FILE;
    process.env.FLEET_INSTALLATION_FILE = path.join(stateDir, 'missing-fleet.json');
    try {
      const noFileIo = mockIo();
      const noFileCode = await runCli(
        [
          '--state-dir',
          stateDir,
          'projects',
          'add',
          '--project-id',
          'no-file-proj',
          '--display-name',
          'No File Project',
          '--repository',
          'https://example.com/no-file.git',
          '--dispatcher-host',
          'unlisted-host',
          '--policy-revision',
          'pol-1',
          '--max-lanes',
          '1',
          '--yes',
        ],
        noFileIo.io,
      );
      expect(noFileCode).toBe(0);
    } finally {
      if (previousInstallationFile === undefined) {
        delete process.env.FLEET_INSTALLATION_FILE;
      } else {
        process.env.FLEET_INSTALLATION_FILE = previousInstallationFile;
      }
    }
  });

  it('prints help text for fleet-v2 --help and fleet-v2 projects --help', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const rootHelpIo = mockIo();
    const rootCode = await runCli(['--help'], rootHelpIo.io, runtime);
    expect(rootCode).toBe(0);
    expect(rootHelpIo.stdout.join('')).toContain('projects list|show|probe|add|adopt|edit|retire');

    const projectsHelp = await runProjects(['--help'], runtime);
    expect(projectsHelp.code).toBe(0);
    expect(projectsHelp.out).toContain('Usage: fleet-v2 projects <subcommand> [flags]');
  });

  it('treats a blank project id as a usage error and help only as the first word', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    const blank = await runProjects(['show', '   '], runtime);
    expect(blank.code).toBe(2);
    expect(blank.err).toContain('projects show requires a project id');
    const trailingHelp = await runProjects(['retire', 'alpha', 'help'], runtime);
    expect(trailingHelp.code).toBe(2);
  });
});

describe('fleet-v2 projects generator marker', () => {
  it('list shows the recorded generator state and version', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    await addProject(runtime, 'alpha');
    await recordGenerator(runtime, 'alpha', 0, {
      state: 'provisioned-legacy',
      generatorVersion: '0.14.0',
      pinnedVersion: '0.16.0',
    });
    await addProject(runtime, 'beta');
    await recordGenerator(runtime, 'beta', 0, {
      state: 'adopting',
      generatorVersion: '0.14.0',
      pinnedVersion: null,
    });
    await addProject(runtime, 'gamma');
    await recordGenerator(runtime, 'gamma', 0, {
      state: 'provisioned',
      generatorVersion: null,
      pinnedVersion: null,
    });
    await addProject(runtime, 'delta');
    await recordGenerator(runtime, 'delta', 0, {
      state: 'none',
      generatorVersion: '0.99.0',
      pinnedVersion: null,
    });

    const listed = await runProjects(['list'], runtime);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(
      'alpha  active  rev 1  https://example.com/alpha.git  probe none  generator provisioned-legacy 0.16.0\n',
    );
    expect(listed.out).toContain(
      'beta  active  rev 1  https://example.com/alpha.git  probe none  generator adopting 0.14.0\n',
    );
    expect(listed.out).toContain(
      'gamma  active  rev 1  https://example.com/alpha.git  probe none  generator provisioned unknown-version\n',
    );
    expect(listed.out).toContain(
      'delta  active  rev 1  https://example.com/alpha.git  probe none  generator none\n',
    );
  });

  it('list prints generator unknown for a project that was never probed', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    await addProject(runtime, 'unprobed');
    await addProject(runtime, 'no-state');
    const recorded = await runtime.coordination.recordProjectProbe.recordProjectProbe({
      projectId: 'no-state',
      expectedRevision: 0,
      receipt: {
        probedAtIso: '2026-12-22T00:00:00.000Z',
        probedFrom: 'orch',
        checks: [],
      },
    });
    expect(recorded.outcome).toBe('recorded');

    const listed = await runProjects(['list'], runtime);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(
      'unprobed  active  rev 0  https://example.com/alpha.git  probe none  generator unknown\n',
    );
    expect(listed.out).toContain(
      'no-state  active  rev 1  https://example.com/alpha.git  probe none  generator unknown\n',
    );
  });

  it('--generator-behind keeps older and unknown versions and drops equal, newer and ungoverned ones', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    await addProject(runtime, 'alpha');
    await recordGenerator(runtime, 'alpha', 0, {
      state: 'provisioned',
      generatorVersion: '0.16.0',
      pinnedVersion: null,
    });
    await addProject(runtime, 'beta');
    await recordGenerator(runtime, 'beta', 0, {
      state: 'provisioned',
      generatorVersion: '0.17.4',
      pinnedVersion: null,
    });
    await addProject(runtime, 'gamma');
    await recordGenerator(runtime, 'gamma', 0, {
      state: 'provisioned',
      generatorVersion: '0.18.0',
      pinnedVersion: null,
    });
    await addProject(runtime, 'delta');
    await recordGenerator(runtime, 'delta', 0, {
      state: 'none',
      generatorVersion: '0.1.0',
      pinnedVersion: null,
    });
    await addProject(runtime, 'epsilon');
    await recordGenerator(runtime, 'epsilon', 0, {
      state: 'provisioned',
      generatorVersion: null,
      pinnedVersion: null,
    });
    await addProject(runtime, 'zeta');

    const listed = await runProjects(['list', '--generator-behind', '0.17.4'], runtime);
    expect(listed.code).toBe(0);
    expect(listedIds(listed.out)).toEqual(['alpha', 'epsilon', 'zeta']);

    const retired = await runProjects(['retire', 'epsilon', '--yes'], runtime);
    expect(retired.code).toBe(0);
    const active = await runProjects(
      ['list', '--status', 'active', '--generator-behind', '0.17.4'],
      runtime,
    );
    expect(active.code).toBe(0);
    expect(listedIds(active.out)).toEqual(['alpha', 'zeta']);
    const onlyRetired = await runProjects(
      ['list', '--status', 'retired', '--generator-behind', '0.17.4'],
      runtime,
    );
    expect(onlyRetired.code).toBe(0);
    expect(listedIds(onlyRetired.out)).toEqual(['epsilon']);
  });

  it('--generator-behind compares numbers, not text', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    await addProject(runtime, 'older');
    await recordGenerator(runtime, 'older', 0, {
      state: 'provisioned',
      generatorVersion: '0.9.0',
      pinnedVersion: null,
    });
    await addProject(runtime, 'equal');
    await recordGenerator(runtime, 'equal', 0, {
      state: 'provisioned',
      generatorVersion: '0.17.4',
      pinnedVersion: null,
    });

    const listed = await runProjects(['list', '--generator-behind', '0.17.4'], runtime);
    expect(listed.code).toBe(0);
    expect(listedIds(listed.out)).toEqual(['older']);

    await addProject(runtime, 'huge-older');
    await recordGenerator(runtime, 'huge-older', 0, {
      state: 'provisioned',
      generatorVersion: '123456789012345678901234567889.0.0',
      pinnedVersion: null,
    });
    const huge = await runProjects(
      ['list', '--generator-behind', '123456789012345678901234567890.0.0'],
      runtime,
    );
    expect(huge.code).toBe(0);
    expect(listedIds(huge.out)).toContain('huge-older');
  });

  it('--generator-behind filters the --json document', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    await addProject(runtime, 'alpha');
    await recordGenerator(runtime, 'alpha', 0, {
      state: 'provisioned',
      generatorVersion: '0.16.0',
      pinnedVersion: null,
    });
    await addProject(runtime, 'beta');
    await recordGenerator(runtime, 'beta', 0, {
      state: 'provisioned',
      generatorVersion: '0.18.0',
      pinnedVersion: null,
    });

    const unfiltered = await runProjects(['list', '--json'], runtime);
    const all = JSON.parse(unfiltered.out) as { profiles: Array<{ projectId: string }> };
    expect(all.profiles.map((profile) => profile.projectId)).toEqual(['alpha', 'beta']);

    const filtered = await runProjects(
      ['list', '--json', '--generator-behind', '0.17.4'],
      runtime,
    );
    expect(filtered.code).toBe(0);
    const kept = JSON.parse(filtered.out) as {
      outcome: string;
      profiles: Array<{ projectId: string; lastProbe: { generatorState?: ProjectGeneratorStateRecord } }>;
    };
    expect(kept.outcome).toBe('listed');
    expect(kept.profiles.map((profile) => profile.projectId)).toEqual(['alpha']);
    expect(kept.profiles[0]?.lastProbe.generatorState).toEqual({
      state: 'provisioned',
      generatorVersion: '0.16.0',
      pinnedVersion: null,
    });
  });

  it('--generator-behind with a malformed version is a usage error', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    for (const malformed of ['1.2', '1.2.3.4', 'v1.2.3', '1.2.x', '1.2.3-rc.1', ' 1.2.3 ']) {
      const result = await runProjects(['list', '--generator-behind', malformed], runtime);
      expect(result.code, malformed).toBe(2);
      expect(result.err, malformed).toBe(
        '--generator-behind requires three dot-separated numbers\n',
      );
      expect(result.out, malformed).toBe('');
    }
    const missing = await runProjects(['list', '--generator-behind'], runtime);
    expect(missing.code).toBe(2);
    expect(missing.err).toBe('--generator-behind requires a value\n');
    expect(missing.out).toBe('');
  });
});

describe('fleet-v2 projects probe and adopt (P6b)', () => {
  it('probes and reports an unknown host-reachable check with exit 1 when the installation does not name the clone host', async () => {
    // Absent installation: add accepts hosts without installation name checks,
    // so the profile can reference a host the probing runtime cannot name.
    const stateDir = makeTempDir();
    const absentRuntime = createFleetCliRuntime({ stateDir });
    await runProjects(
      [
        'add',
        '--project-id',
        'probe-host',
        '--display-name',
        'Probe Host',
        '--repository',
        'file:///nonexistent',
        '--dispatcher-host',
        'unlisted-host',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '1',
        '--clones',
        'missing-host=/srv/repos/probe-host:/srv/worktrees/probe-host',
        '--yes',
      ],
      absentRuntime,
    );

    const probedAbsent = await runProjects(['probe', 'probe-host'], absentRuntime);
    expect(probedAbsent.code).toBe(1);
    expect(probedAbsent.out).toContain(
      'unknown  host-reachable  missing-host  no v2 installation names lane hosts\n',
    );
    expect(probedAbsent.out).toContain(
      'unknown  gate-procedures-known  -  no installation is loaded\n',
    );
    expect(probedAbsent.out).toContain('recorded\n');

    // v2 installation on the same state directory whose hosts do not include
    // `missing-host`: executorForHostName reports the missing v2 host reason.
    const v2Runtime = makeV2Runtime(stateDir);
    const probedV2 = await runProjects(['probe', 'probe-host'], v2Runtime);
    expect(probedV2.code).toBe(1);
    expect(probedV2.out).toContain(
      'unknown  host-reachable  missing-host  host missing-host is not in the installation\n',
    );
    expect(probedV2.out).toContain('pass  gate-procedures-known  -  0 procedures known\n');
    expect(probedV2.out).toContain('recorded\n');
  });

  it('exits 0 only when every probe check passes and the receipt is recorded', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);
    await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);

    const fakeProbe = new ProjectProbeAdapter({
      orchestrator: {
        run: async () => ({
          exitCode: 0,
          signal: null,
          stdout: 'ref: refs/heads/main\tHEAD\nabc123\tHEAD\n',
          stderr: '',
        }),
      },
      executorForHost: () => ({ ok: false, reason: 'unused' }),
    });
    const profileRead = new ProjectProfileReadAdapter({
      inspect: (req) => runtime.coordination.inspectProjectProfile.execute(req),
    });

    const recordedRuntime: FleetCliRuntime = {
      ...runtime,
      execution: {
        ...runtime.execution,
        probeProject: new ProbeProjectUseCase({
          profileRead,
          probe: fakeProbe,
          probeRecord: new ProjectProbeRecordAdapter({
            record: (req) => runtime.coordination.recordProjectProbe.execute(req),
          }),
          verificationProcedureNames: ['verify'],
        }),
      },
    };
    const passed = await runProjects(['probe', 'alpha'], recordedRuntime);
    expect(passed.code).toBe(0);
    expect(passed.out).toBe(
      'pass  repository-answers  -  default branch main\npass  gate-procedures-known  -  0 procedures known\nrecorded\n',
    );

    const unrecordedRuntime: FleetCliRuntime = {
      ...runtime,
      execution: {
        ...runtime.execution,
        probeProject: new ProbeProjectUseCase({
          profileRead,
          probe: fakeProbe,
          probeRecord: new ProjectProbeRecordAdapter({
            record: async () => ({ outcome: 'rejected', reason: 'stale revision' }),
          }),
          verificationProcedureNames: ['verify'],
        }),
      },
    };
    const notRecorded = await runProjects(['probe', 'alpha'], unrecordedRuntime);
    expect(notRecorded.code).toBe(1);
    expect(notRecorded.out).toContain('not recorded: stale revision\n');
  });

  it('probes an unknown project and exits 1', async () => {
    const runtime = makeV2Runtime(makeTempDir());
    const probed = await runProjects(['probe', 'unknown-project'], runtime);
    expect(probed.code).toBe(1);
    expect(probed.err).toContain('project unknown-project is not registered');
  });

  it('adopt with no id prints none when empty and lists a project that has work orders but no profile', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);

    const empty = await runProjects(['adopt'], runtime);
    expect(empty.code).toBe(0);
    expect(empty.out).toBe('none\n');

    // Register the work order through a runtime composed without the guard: a
    // bare RegisterWorkOrderUseCase on the same state directory.
    const unguarded = new RegisterWorkOrderUseCase({
      workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir }),
    });
    await unguarded.registerWorkOrder({
      workOrderId: 'wo-adopt-1',
      projectId: 'gamma',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/gamma.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/gamma'],
      policyRevision: 'pol-1',
    });

    const listed = await runProjects(['adopt'], runtime);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(
      'gamma  orders 1 (active 1)  repos https://example.com/gamma.git  last ',
    );
  });

  it('adopts a candidate with flags, defaults display-name and single repository, confirms unless --yes, and refuses a second adopt or an id without work orders', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);
    const unguarded = new RegisterWorkOrderUseCase({
      workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir }),
    });
    await unguarded.registerWorkOrder({
      workOrderId: 'wo-adopt-2',
      projectId: 'delta',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/delta.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/delta'],
      policyRevision: 'pol-1',
    });

    const noOrders = await runProjects(
      [
        'adopt',
        'no-orders',
        '--dispatcher-host',
        'orch',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '2',
        '--yes',
      ],
      runtime,
    );
    expect(noOrders.code).toBe(1);
    expect(noOrders.err).toContain('project no-orders has no work orders to adopt');

    const declined = await runProjects(
      [
        'adopt',
        'delta',
        '--dispatcher-host',
        'orch',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '2',
      ],
      runtime,
      { confirm: async () => false },
    );
    expect(declined.code).toBe(1);
    expect(declined.out).toContain('nothing changed\n');

    const adopted = await runProjects(
      [
        'adopt',
        'delta',
        '--dispatcher-host',
        'orch',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '2',
      ],
      runtime,
      { confirm: async () => true },
    );
    expect(adopted.code).toBe(0);
    expect(adopted.out).toContain('adopt project delta\n');
    expect(adopted.out).toContain('  displayName: delta\n');
    expect(adopted.out).toContain('  repository: https://example.com/delta.git\n');
    expect(adopted.out).toContain('registered project delta (rev 0)\n');

    const second = await runProjects(
      [
        'adopt',
        'delta',
        '--dispatcher-host',
        'orch',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '2',
        '--yes',
      ],
      runtime,
    );
    expect(second.code).toBe(1);
    expect(second.err).toContain('project delta is already registered');
  });

  it('refuses adopt with exit 1 naming --repository when the candidate has two repositories', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);
    const unguarded = new RegisterWorkOrderUseCase({
      workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir }),
    });
    const repos = ['https://example.com/a.git', 'https://example.com/b.git'];
    for (const [index, repo] of repos.entries()) {
      await unguarded.registerWorkOrder({
        workOrderId: `wo-two-repos-${index}`,
        projectId: 'two-repos',
        taskId: 'task-1',
        laneId: 'lane-1',
        repository: repo,
        baseCommit: 'abc123',
        ownedPaths: [`packages/two-repos/${index}`],
        policyRevision: 'pol-1',
      });
    }

    const adopted = await runProjects(
      [
        'adopt',
        'two-repos',
        '--dispatcher-host',
        'orch',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '2',
        '--yes',
      ],
      runtime,
    );
    expect(adopted.code).toBe(1);
    expect(adopted.err).toContain('--repository is required');
  });

  it('prints a warning before confirmation and adopts when --repository is not one of the candidate repositories', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);
    const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir });
    const unguarded = new RegisterWorkOrderUseCase({ workOrderRepo });
    await unguarded.registerWorkOrder({
      workOrderId: 'wo-unlisted-repo-1',
      projectId: 'unlisted-repo',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/r1.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/one'],
      policyRevision: 'pol-1',
    });
    await unguarded.registerWorkOrder({
      workOrderId: 'wo-unlisted-repo-2',
      projectId: 'unlisted-repo',
      taskId: 'task-2',
      laneId: 'lane-2',
      repository: 'https://example.com/r2.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/two'],
      policyRevision: 'pol-1',
    });

    const { io, stdout, stderr } = mockIo();
    let outAtConfirm = '';
    const code = await runCli(
      [
        'projects',
        'adopt',
        'unlisted-repo',
        '--repository',
        'https://example.com/other.git',
        '--dispatcher-host',
        'orch',
        '--policy-revision',
        'pol-1',
        '--max-lanes',
        '2',
      ],
      io,
      runtime,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        confirm: async () => {
          outAtConfirm = stdout.join('');
          return true;
        },
      },
    );
    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(outAtConfirm).toContain(
      'warning: https://example.com/other.git is not among the repositories its work orders name (https://example.com/r1.git, https://example.com/r2.git)\n',
    );
    expect(stdout.join('')).toContain('registered project unlisted-repo (rev 0)\n');
  });

  it('refuses work-order register for a project without a profile with the guard reason across installation kinds', async () => {
    for (const runtime of [
      makeV2Runtime(makeTempDir()),
      createFleetCliRuntime({ stateDir: makeTempDir(), installation: { schemaVersion: 1 } }),
      createFleetCliRuntime({ stateDir: makeTempDir() }),
    ]) {
      const { io, stdout } = mockIo();
      const code = await runCli(
        [
          'work-order',
          'register',
          '--json',
          JSON.stringify({
            workOrderId: 'wo-no-profile',
            projectId: 'no-profile',
            taskId: 'task-1',
            laneId: 'lane-1',
            repository: 'https://example.com/no-profile.git',
            baseCommit: 'abc123',
            ownedPaths: ['packages/no-profile'],
            policyRevision: 'pol-1',
          }),
        ],
        io,
        runtime,
      );
      expect(code).toBe(1);
      const parsed = JSON.parse(stdout.join('')) as { outcome: string; reason: string };
      expect(parsed.outcome).toBe('rejected');
      expect(parsed.reason).toContain('project no-profile has no profile');
    }
  });

  it('registers the same work order after projects add creates the profile', async () => {
    const stateDir = makeTempDir();
    const runtime = makeV2Runtime(stateDir);
    await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);

    const { io, stdout } = mockIo();
    const code = await runCli(
      [
        'work-order',
        'register',
        '--json',
        JSON.stringify({
          workOrderId: 'wo-after-add',
          projectId: 'alpha',
          taskId: 'task-1',
          laneId: 'lane-1',
          repository: 'https://example.com/alpha.git',
          baseCommit: 'abc123',
          ownedPaths: ['packages/alpha'],
          policyRevision: 'pol-1',
        }),
      ],
      io,
      runtime,
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout.join('')) as { outcome: string };
    expect(parsed.outcome).toBe('registered');
  });
});

describe('fleet-v2 projects runner capabilities need an owner grant', () => {
  const CAPS = { shellTestRunner: true, isolated: true, mode: 'strict' };
  const CAPS_FLAG = 'shellTestRunner=true,isolated=true,mode=strict';

  function grantRuntime() {
    const stateDir = makeTempDir();
    const ownerKey = ephemeralOwnerKey();
    const runtime = createFleetCliRuntime({
      stateDir,
      installation: v2Installation(),
      ownerPublicKey: ownerKey.ownerPublicKey,
    });
    return { stateDir, ownerKey, runtime, fixture: { runtime, stateDir, ownerKey } };
  }

  it('refuses add with --runner-capabilities and --yes but no grant, registering nothing', async () => {
    const { runtime } = grantRuntime();
    const added = await runProjects(['add', ...BASE_ADD_FLAGS, '--runner-capabilities', CAPS_FLAG, '--yes'], runtime);
    expect(added.code).toBe(1);
    expect(added.err).toContain('owner grant');
    expect((await runProjects(['list'], runtime)).out).toBe('');
  });

  it('adds with a grant bound to the create marker, and refuses the same grant for another map', async () => {
    const { runtime, fixture } = grantRuntime();
    const grant = await grantCapabilities(fixture, 'alpha', CAPS, 'create');
    const wrongMap = await runProjects(
      ['add', ...BASE_ADD_FLAGS, '--runner-capabilities', 'shellTestRunner=false', '--capability-grant', grant, '--yes'],
      runtime,
    );
    expect(wrongMap.code).toBe(1);
    const added = await runProjects(
      ['add', ...BASE_ADD_FLAGS, '--runner-capabilities', CAPS_FLAG, '--capability-grant', grant, '--yes'],
      runtime,
    );
    expect(added.code, added.err).toBe(0);
    expect(added.out).toContain('registered project alpha (rev 0)\n');
  });

  it('refuses edit of the capability map with --yes alone, then applies it under a grant for the stored revision', async () => {
    const { runtime, fixture } = grantRuntime();
    await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);
    const refused = await runProjects(['edit', 'alpha', '--runner-capabilities', CAPS_FLAG, '--yes'], runtime);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('owner grant');
    const grant = await grantCapabilities(fixture, 'alpha', CAPS, 0);
    const applied = await runProjects(
      ['edit', 'alpha', '--runner-capabilities', CAPS_FLAG, '--capability-grant', grant, '--yes'],
      runtime,
    );
    expect(applied.code, applied.err).toBe(0);
    expect(applied.out).toContain('updated project alpha (rev 1)\n');
    const replay = await runProjects(
      ['edit', 'alpha', '--runner-capabilities', 'shellTestRunner=false', '--capability-grant', grant, '--yes'],
      runtime,
    );
    expect(replay.code).toBe(1);
  });

  it('keeps every other edit free of a grant', async () => {
    const { runtime } = grantRuntime();
    await runProjects(['add', ...BASE_ADD_FLAGS, '--yes'], runtime);
    const edited = await runProjects(['edit', 'alpha', '--max-lanes', '3', '--yes'], runtime);
    expect(edited.code).toBe(0);
  });

  it('coordination register-profile refuses a capability map without a grant, and capabilities-grant derives its coordinates', async () => {
    const { runtime } = grantRuntime();
    const { io, stdout, stderr } = mockIo();
    const code = await runCli(
      [
        'coordination',
        'register-profile',
        '--json',
        JSON.stringify({
          projectId: 'beta',
          displayName: 'Beta',
          repository: 'https://example.com/beta.git',
          designatedDispatcherHost: 'orch',
          policyRevision: 'pol-1',
          maxConcurrentLanes: 1,
          runnerCapabilities: CAPS,
        }),
      ],
      io,
      runtime,
    );
    expect(code).toBe(1);
    expect(stdout.join('')).toContain('owner grant');
    expect(stderr.join('')).not.toContain('Error');
    expect((await runProjects(['list'], runtime)).out).toBe('');

    const derived = mockIo();
    const derivedCode = await runCli(
      [
        'coordination',
        'capabilities-grant',
        '--json',
        JSON.stringify({ projectId: 'beta', runnerCapabilities: CAPS, baseRevision: 'create', policyRevision: 'pol-1' }),
      ],
      derived.io,
      runtime,
    );
    expect(derivedCode).toBe(0);
    expect(JSON.parse(derived.stdout.join(''))).toMatchObject({ outcome: 'ready', grantId: expect.stringMatching(/^grant-project-capabilities-[0-9a-f]{64}$/) });
  });

  it('capabilities-grant quotes what it prints and refuses hostile or padded project ids and revisions', async () => {
    const { runtime } = grantRuntime();
    const run = async (payload: Record<string, unknown>) => {
      const captured = mockIo();
      const code = await runCli(
        ['coordination', 'capabilities-grant', '--json', JSON.stringify(payload)],
        captured.io,
        runtime,
      );
      return { code, out: captured.stdout.join(''), err: captured.stderr.join('') };
    };
    const base = { runnerCapabilities: CAPS, baseRevision: 'create', policyRevision: 'pol-1' };
    for (const hostile of ["a;b", 'a$(touch x)', "a'b", 'a\nb', ' alpha', 'alpha ', '']) {
      const result = await run({ ...base, projectId: hostile });
      expect(result.code, JSON.stringify(hostile)).toBe(2);
      expect(result.out).toBe('');
    }
    const badRevision = await run({ ...base, projectId: 'alpha', policyRevision: "p'; rm -rf /" });
    expect(badRevision.code).toBe(2);
    const ok = await run({ ...base, projectId: 'alpha' });
    expect(ok.code).toBe(0);
    const printed = JSON.parse(ok.out) as { requestCommand: string; resolveCommand: string };
    expect(printed.requestCommand).toContain("--project-id 'alpha'");
    expect(printed.requestCommand).toContain("--policy-revision 'pol-1'");
    expect(printed.resolveCommand).toContain("--project-id 'alpha'");
  });

  it('adopt takes --capability-grant too', async () => {
    const { runtime, fixture } = grantRuntime();
    await new RegisterWorkOrderUseCase({
      workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir: fixture.stateDir }),
    }).registerWorkOrder({
      workOrderId: 'wo-adopt-cap',
      projectId: 'gamma',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/gamma.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/gamma'],
      policyRevision: 'pol-1',
    });
    const flags = ['adopt', 'gamma', '--dispatcher-host', 'orch', '--policy-revision', 'pol-1', '--max-lanes', '1', '--runner-capabilities', CAPS_FLAG, '--yes'];
    const refused = await runProjects(flags, runtime);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('owner grant');
    const grant = await grantCapabilities(fixture, 'gamma', CAPS, 'create');
    const adopted = await runProjects([...flags, '--capability-grant', grant], runtime);
    expect(adopted.code, adopted.err).toBe(0);
    expect(adopted.out).toContain('registered project gamma (rev 0)\n');
  });
});
