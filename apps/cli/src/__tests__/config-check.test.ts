/**
 * WUO9: `fleet-v2 config check <file>` validates one candidate installation
 * file through the same load path the conductor uses. The command is
 * read-only: it composes no runtime, takes no lock and writes nothing.
 */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadInstallation, type LoadResult } from '@fleet/installation';

import {
  configCheckCommand,
  CONFIG_CHECK_HELP,
  type ConfigCheckCliOptions,
} from '../config-check.js';
import type { CliIo } from '../index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-config-check-'));
  dirs.push(dir);
  return dir;
}

function makeIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

/** The minimal valid v2 file, copied from the parser's own fixtures. */
const VALID_INSTALLATION = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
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
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

function writeInstallation(dir: string, installation: unknown, name = 'candidate.json'): string {
  const file = join(dir, name);
  writeFileSync(file, `${JSON.stringify(installation, null, 2)}\n`, 'utf8');
  return file;
}

/** The installation with `runner.maxLanes` set to 0: the loader refuses it. */
function installationWithMaxLanesZero(): typeof VALID_INSTALLATION {
  const host = VALID_INSTALLATION.hosts['lane-host'];
  return {
    ...VALID_INSTALLATION,
    hosts: {
      'lane-host': {
        ...host,
        runner: { ...host.runner, maxLanes: 0 },
      },
    },
  };
}

function options(): ConfigCheckCliOptions {
  return { env: {} };
}

/** A loader seam that counts calls and returns one fixed result. */
function loaderReturning(result: LoadResult): {
  options: ConfigCheckCliOptions;
  calls: () => number;
} {
  let calls = 0;
  const loadInstallation: NonNullable<ConfigCheckCliOptions['loadInstallation']> = () => {
    calls += 1;
    return result;
  };
  return { options: { env: {}, loadInstallation }, calls: () => calls };
}

describe('WUO9: fleet-v2 config check', () => {
  it('accepts a valid installation file and exits 0', async () => {
    const dir = tempDir();
    const file = writeInstallation(dir, VALID_INSTALLATION);
    const { io, out, err } = makeIo();
    const exit = await configCheckCommand(['check', file], io, options());
    expect(exit).toBe(0);
    expect(out.join('')).toContain('config check: ok');
    expect(err).toEqual([]);
  });

  it('refuses a runner maxLanes of 0 with exit 1 and names the key path', async () => {
    const dir = tempDir();
    const file = writeInstallation(dir, installationWithMaxLanesZero());
    const { io, out, err } = makeIo();
    const exit = await configCheckCommand(['check', file], io, options());
    expect(exit).toBe(1);
    expect(err.join('')).toContain('hosts.lane-host.runner.maxLanes: must be an integer 1 or greater');
    // The file's contents are never echoed: only the loader's own error lines.
    expect(err.join('')).not.toContain('opencode');
    expect(out).toEqual([]);
  });

  it('refuses an unreadable or missing file with exit 1 without echoing file contents', async () => {
    const dir = tempDir();
    // Missing: the loader reports `absent`, never read as valid.
    const missing = makeIo();
    const missingExit = await configCheckCommand(['check', join(dir, 'absent.json')], missing.io, options());
    expect(missingExit).toBe(1);
    expect(missing.err.join('')).toContain('config check: no installation file');
    expect(missing.out).toEqual([]);

    // Unreadable: a directory is refused before anything is parsed.
    const unreadable = makeIo();
    const unreadableExit = await configCheckCommand(['check', dir], unreadable.io, options());
    expect(unreadableExit).toBe(1);
    expect(unreadable.err.join('')).toContain(': unreadable');
    expect(unreadable.out).toEqual([]);

    // A file whose content the loader marks invalid: no echo of the content.
    const bad = join(dir, 'not-json.json');
    writeFileSync(bad, '{"marker-never-echoed": not json}\n', 'utf8');
    const invalid = makeIo();
    const invalidExit = await configCheckCommand(['check', bad], invalid.io, options());
    expect(invalidExit).toBe(1);
    expect(invalid.err.join('')).toContain('invalid JSON');
    expect(invalid.err.join('')).not.toContain('marker-never-echoed');
    expect(invalid.out).toEqual([]);
  });

  it('rejects missing, extra or unknown arguments with exit 2', async () => {
    const dir = tempDir();
    const file = writeInstallation(dir, VALID_INSTALLATION);
    const cases: readonly (readonly string[])[] = [
      [],
      ['check'],
      ['check', file, file],
      ['--frobnicate'],
      ['check', '--frobnicate'],
    ];
    for (const argv of cases) {
      // An `absent` result from a real loader over a missing path: the seam
      // counts calls so the test can prove nothing is loaded on a usage error.
      const absentResult: LoadResult = loadInstallation({ file: join(dir, 'absent.json'), env: {} });
      const { options: seamOptions, calls } = loaderReturning(absentResult);
      const { io, out, err } = makeIo();
      const exit = await configCheckCommand(argv, io, seamOptions);
      expect(exit).toBe(2);
      expect(err.join('')).toContain(CONFIG_CHECK_HELP);
      expect(out).toEqual([]);
      // Nothing is loaded for a usage error.
      expect(calls()).toBe(0);
    }
  });

  it('never writes or modifies the checked file', async () => {
    const dir = tempDir();
    const validFile = writeInstallation(dir, VALID_INSTALLATION, 'valid.json');
    const invalidFile = writeInstallation(dir, installationWithMaxLanesZero(), 'invalid.json');
    const beforeValid = readFileSync(validFile, 'utf8');
    const beforeInvalid = readFileSync(invalidFile, 'utf8');
    const validStat = statSync(validFile);
    const invalidStat = statSync(invalidFile);

    const good = makeIo();
    expect(await configCheckCommand(['check', validFile], good.io, options())).toBe(0);
    const bad = makeIo();
    expect(await configCheckCommand(['check', invalidFile], bad.io, options())).toBe(1);

    expect(readFileSync(validFile, 'utf8')).toEqual(beforeValid);
    expect(readFileSync(invalidFile, 'utf8')).toEqual(beforeInvalid);
    expect(statSync(validFile).size).toEqual(validStat.size);
    expect(statSync(invalidFile).size).toEqual(invalidStat.size);
    expect(statSync(validFile).mtimeMs).toEqual(validStat.mtimeMs);
    expect(statSync(invalidFile).mtimeMs).toEqual(invalidStat.mtimeMs);
  });
});
