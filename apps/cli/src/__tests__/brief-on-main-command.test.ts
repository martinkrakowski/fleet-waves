// The `brief on-main` CLI command: one brief file, one work-on-base question,
// the answer printed unchanged. A malformed invocation exits 2 before the port
// is asked; an answer that could not be read exits 1 with the use case's own
// unknown result, so a script never reads it as "not on main".

import { execFile } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type { ReportWorkOnBaseRequest, ReportWorkOnBaseResult } from '@fleet/work-execution';

import { runCli } from '../index.js';
import { briefCommands } from '../commands/brief.js';
import { CliUsageError } from '../commands/payload.js';
import { createFleetCliRuntime } from '../composition.js';
import type { FleetCliRuntime } from '../composition.js';

/** Runs once between the command's `stat` and its `open`; records the flags of every open of that path. */
const swap = vi.hoisted(() => ({ path: '', act: () => {}, flags: [] as unknown[] }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const openSyncSpied: typeof actual.openSync = (path, flags, mode) => {
    if (swap.path !== '' && path === swap.path) {
      swap.act();
      swap.flags.push(flags);
    }
    return actual.openSync(path, flags, mode);
  };
  return { ...actual, openSync: openSyncSpied };
});

const execFileAsync = promisify(execFile);

const COMMIT = 'a'.repeat(40);
const CLI_ENTRY = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const BRIEF_TEXT = [
  '# A brief for the question',
  '',
  '## Required Test Titles',
  '',
  '- `the example behaviour holds`',
  '',
].join('\n');
const REPORTED: ReportWorkOnBaseResult = {
  outcome: 'reported',
  findings: ['work-on-base: all 1 required test titles exist'],
};

interface FakeOptions {
  /** The answer the port gives; the fake records the request it was asked. */
  readonly result?: ReportWorkOnBaseResult;
  /** A port without the work-on-base method at all. */
  readonly withoutMethod?: boolean;
}

interface OnMainRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: ReportWorkOnBaseRequest[];
}

/** One run of the command against a fake runtime that records the request. */
async function runOnMain(argv: readonly string[], options: FakeOptions = {}): Promise<OnMainRun> {
  const calls: ReportWorkOnBaseRequest[] = [];
  const result = options.result ?? REPORTED;
  const admitBrief = options.withoutMethod
    ? { execute: async () => result }
    : {
        execute: async () => result,
        reportWorkOnBase: async (request: ReportWorkOnBaseRequest) => {
          calls.push(request);
          return result;
        },
      };
  const runtime = { execution: { admitBrief } } as unknown as FleetCliRuntime;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCli(
    argv,
    { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
    runtime,
  );
  return { exitCode, stdout: stdout.join(''), stderr: stderr.join(''), calls };
}

/** One run of the command against the real runtime: the real use case and the real git reads. */
async function runOnMainForReal(argv: readonly string[]): Promise<Omit<OnMainRun, 'calls'>> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCli(
    argv,
    { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
    createFleetCliRuntime(),
  );
  return { exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
}

/** The invocation of a well-formed `brief on-main`. */
function onMainArgs(briefFile: string, baseCommit: string = COMMIT, repositoryPath = '/repo'): string[] {
  return [
    'brief',
    'on-main',
    '--briefFile',
    briefFile,
    '--repositoryPath',
    repositoryPath,
    '--baseCommit',
    baseCommit,
  ];
}

/**
 * One JSON object text that also carries the reserved names as own keys. The
 * names are written into the text, never into an object literal: a literal
 * `__proto__` sets the prototype of the literal instead of adding a key, and
 * `JSON.stringify` would then drop it, so no reserved name would reach the
 * command at all.
 */
function withReservedNames(jsonText: string): string {
  const fields = jsonText.slice(1, -1);
  const separator = fields === '' ? '' : ',';
  return `{${fields}${separator}"__proto__":{"polluted":true},"constructor":"ignored","prototype":"ignored"}`;
}

/** A folder under the run temp root, removed when the test ends. */
function tempFolder(): string {
  return mkdtempSync(join(tmpdir(), 'brief-on-main-'));
}

/** One brief file of the given text inside a fresh folder. */
function briefFileOf(text: string): { readonly dir: string; readonly path: string } {
  const dir = tempFolder();
  const path = join(dir, 'brief.md');
  writeFileSync(path, text);
  return { dir, path };
}

/** One git command in the fixture repository, with no global or system config. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } },
  );
  return stdout;
}

describe('brief on-main', () => {
  it('prints the findings of a brief file and exits 0', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      const run = await runOnMain(onMainArgs(brief.path));
      expect(run.exitCode).toBe(0);
      expect(run.stderr).toBe('');
      expect(JSON.parse(run.stdout)).toEqual(REPORTED);
      expect(run.calls).toEqual([
        { repositoryPath: '/repo', baseCommit: COMMIT, dispatch: BRIEF_TEXT },
      ]);
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('prints testWarnings from brief on-main with exit code 0 when reported', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    const testWarnings = ['test-not-listed: apps/api/server/wiring/__tests__/changes-route.test.ts'];
    try {
      const run = await runOnMain(onMainArgs(brief.path), {
        result: { outcome: 'reported', findings: [], testWarnings },
      });
      expect(run.exitCode).toBe(0);
      expect(run.stderr).toBe('');
      expect(JSON.parse(run.stdout)).toEqual({ outcome: 'reported', findings: [], testWarnings });
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('exits 1 when the base could not be read', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      const run = await runOnMain(onMainArgs(brief.path), {
        result: { outcome: 'unknown', reason: 'work-on-base-check-unreadable' },
      });
      expect(run.exitCode).toBe(1);
      expect(JSON.parse(run.stdout)).toEqual({
        outcome: 'unknown',
        reason: 'work-on-base-check-unreadable',
      });
      expect(run.calls).toHaveLength(1);
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('exits 2 for a missing, oversized or irregular brief file and for a malformed commit', async () => {
    const dir = tempFolder();
    try {
      const absent = join(dir, 'absent.md');
      const folder = join(dir, 'folder');
      mkdirSync(folder);
      const oversized = join(dir, 'oversized.md');
      writeFileSync(oversized, 'x'.repeat(65_537));
      const irregular = join(dir, 'irregular.md');
      writeFileSync(irregular, 'not a brief at all');
      for (const path of [absent, folder, oversized]) {
        const run = await runOnMain(onMainArgs(path));
        expect(run.exitCode).toBe(2);
        expect(run.stderr).toContain('--briefFile');
        expect(run.stdout).toBe('');
        expect(run.calls).toHaveLength(0);
      }
      for (const baseCommit of [
        'abc',
        'A'.repeat(40),
        'a'.repeat(39),
        'a'.repeat(41),
        'a'.repeat(63),
        'a'.repeat(65),
        `${COMMIT}\n`,
      ]) {
        const run = await runOnMain(onMainArgs(irregular, baseCommit));
        expect(run.exitCode).toBe(2);
        expect(run.stderr).toContain('--baseCommit');
        expect(run.stdout).toBe('');
        expect(run.calls).toHaveLength(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 with unknown for a readable brief file that names no unit id and no test title', async () => {
    for (const text of ['', 'not a brief at all']) {
      const brief = briefFileOf(text);
      try {
        const run = await runOnMainForReal(onMainArgs(brief.path));
        expect(run.exitCode).toBe(1);
        expect(JSON.parse(run.stdout)).toEqual({ outcome: 'unknown', reason: 'work-on-base-check-unreadable' });
      } finally {
        rmSync(brief.dir, { recursive: true, force: true });
      }
    }
  });

  it('exits 1 through the real use case when the repository or the commit does not exist', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      const repo = join(brief.dir, 'repo');
      mkdirSync(repo);
      await git(repo, 'init', '--quiet', '--initial-branch=main');
      writeFileSync(join(repo, 'example.test.ts'), "it('the example behaviour holds', () => {});\n");
      await git(repo, 'add', '.');
      await git(repo, 'commit', '--quiet', '-m', 'the first commit');
      const head = (await git(repo, 'rev-parse', 'HEAD')).trim();
      // The control: the same brief is answered when both exist.
      const control = await runOnMainForReal(onMainArgs(brief.path, head, repo));
      expect(control.exitCode).toBe(0);
      expect(JSON.parse(control.stdout)).toEqual(REPORTED);
      for (const args of [
        onMainArgs(brief.path, head, join(brief.dir, 'absent')),
        onMainArgs(brief.path, COMMIT, repo),
      ]) {
        const run = await runOnMainForReal(args);
        expect(run.exitCode).toBe(1);
        expect(JSON.parse(run.stdout)).toEqual({ outcome: 'unknown', reason: 'work-on-base-check-unreadable' });
      }
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('opens without blocking and refuses a brief file replaced by a pipe after the first check', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    const pipe = join(brief.dir, 'pipe');
    await execFileAsync('mkfifo', [pipe]);
    // A held read-write end lets any later open return, so a regression fails here and does not hang.
    const held = openSync(pipe, constants.O_RDWR);
    try {
      swap.flags.length = 0;
      swap.act = () => renameSync(pipe, brief.path);
      swap.path = brief.path;
      const run = await runOnMain(onMainArgs(brief.path));
      expect(swap.flags).toHaveLength(1);
      expect(Number(swap.flags[0]) & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
      expect(run.exitCode).toBe(2);
      expect(run.stderr).toContain('--briefFile to name a regular file');
      expect(run.calls).toHaveLength(0);
    } finally {
      swap.path = '';
      closeSync(held);
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('exits 2 for a relative --repositoryPath and asks nothing', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      for (const repositoryPath of ['repo', '.', './repo', 'foo/bar']) {
        const run = await runOnMain([
          'brief',
          'on-main',
          '--briefFile',
          brief.path,
          '--repositoryPath',
          repositoryPath,
          '--baseCommit',
          COMMIT,
        ]);
        expect(run.exitCode).toBe(2);
        expect(run.stderr).toContain('--repositoryPath');
        expect(run.stdout).toBe('');
        expect(run.calls).toHaveLength(0);
      }
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('prints the port answer unchanged for distinct answers', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      const answers: readonly ReportWorkOnBaseResult[] = [
        { outcome: 'reported', findings: [] },
        { outcome: 'reported', findings: ['work-on-base: merged as A1', 'work-on-base: all 2 required test titles exist'] },
        { outcome: 'unknown', reason: 'too-long' },
        { outcome: 'unknown', reason: 'invalid-input' },
      ];
      for (const answer of answers) {
        const run = await runOnMain(onMainArgs(brief.path), { result: answer });
        expect(run.exitCode).toBe(answer.outcome === 'reported' ? 0 : 1);
        expect(JSON.parse(run.stdout)).toEqual(answer);
        expect(run.calls).toHaveLength(1);
      }
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('refuses a brief file over the limit before it is read', async () => {
    const dir = tempFolder();
    try {
      // The file is over the limit and cannot be read at all: the refusal
      // names the size, so the size was refused before the file was opened.
      const path = join(dir, 'oversized.md');
      writeFileSync(path, 'x'.repeat(65_537));
      chmodSync(path, 0o000);
      const run = await runOnMain(onMainArgs(path));
      expect(run.exitCode).toBe(2);
      expect(run.stderr).toContain('at most 65536 bytes');
      expect(run.stderr).not.toContain('could not read');
      expect(run.stdout).toBe('');
      expect(run.calls).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the real built command finds the test titles of a brief in a real repository', async () => {
    if (!existsSync(CLI_ENTRY)) throw new Error(`build output missing: ${CLI_ENTRY}`);
    const dir = tempFolder();
    try {
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      await git(repo, 'init', '--quiet', '--initial-branch=main');
      writeFileSync(join(repo, 'example.test.ts'), "it('the example behaviour holds', () => {});\n");
      await git(repo, 'add', '.');
      await git(repo, 'commit', '--quiet', '-m', 'the first commit');
      writeFileSync(join(repo, 'README.md'), 'the second commit\n');
      await git(repo, 'add', '.');
      await git(repo, 'commit', '--quiet', '-m', 'the second commit');
      const head = (await git(repo, 'rev-parse', 'HEAD')).trim();
      const briefPath = join(dir, 'brief.md');
      writeFileSync(briefPath, BRIEF_TEXT);
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          CLI_ENTRY,
          'brief',
          'on-main',
          '--briefFile',
          briefPath,
          '--repositoryPath',
          repo,
          '--baseCommit',
          head,
          '--state-dir',
          stateDir,
        ],
        {
          env: {
            ...process.env,
            FLEET_INSTALLATION_FILE: join(dir, 'no-installation.json'),
          },
          timeout: 60_000,
        },
      );
      expect(JSON.parse(stdout)).toEqual({
        outcome: 'reported',
        findings: ['work-on-base: all 1 required test titles exist'],
      });
      // The question reads a checkout and a brief file; it writes nothing.
      expect(readdirSync(stateDir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('refuses a missing, null or wrongly typed argument with a usage error', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      for (const key of ['briefFile', 'repositoryPath', 'baseCommit']) {
        const payload: Record<string, unknown> = {
          briefFile: brief.path,
          repositoryPath: '/repo',
          baseCommit: COMMIT,
        };
        delete payload[key];
        const run = await runOnMain(['brief', 'on-main', '--json', JSON.stringify(payload)]);
        expect(run.exitCode).toBe(2);
        expect(run.stderr).toContain(`--${key}`);
        expect(run.stdout).toBe('');
        expect(run.calls).toHaveLength(0);
      }
      for (const value of [null, 7, true, [brief.path], { length: 1, 0: brief.path }]) {
        const run = await runOnMain([
          'brief',
          'on-main',
          '--json',
          JSON.stringify({ briefFile: value, repositoryPath: '/repo', baseCommit: COMMIT }),
        ]);
        expect(run.exitCode).toBe(2);
        expect(run.stderr).toContain('--briefFile');
        expect(run.stdout).toBe('');
        expect(run.calls).toHaveLength(0);
      }
      const unparsable = await runOnMain(['brief', 'on-main', '--json', '{not json']);
      expect(unparsable.exitCode).toBe(2);
      expect(unparsable.stdout).toBe('');
      expect(unparsable.calls).toHaveLength(0);
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('ignores the options it does not read and never reads a reserved option name', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      for (const unrelated of ['ignored', null, 7, true, ['ignored'], { length: 1, 0: 'ignored' }]) {
        const payloadText = withReservedNames(JSON.stringify({ unrelated }));
        // The reserved names must reach the command as own keys of the parsed
        // payload: an object literal would set the prototype instead, and
        // `JSON.stringify` would drop the key, so the case would be untested.
        const payload = JSON.parse(payloadText) as Record<string, unknown>;
        expect(Object.keys(payload)).toEqual(['unrelated', '__proto__', 'constructor', 'prototype']);
        const run = await runOnMain([...onMainArgs(brief.path), '--json', payloadText]);
        expect(run.exitCode).toBe(0);
        expect(JSON.parse(run.stdout)).toEqual(REPORTED);
        expect(run.calls).toEqual([
          { repositoryPath: '/repo', baseCommit: COMMIT, dispatch: BRIEF_TEXT },
        ]);
        // The reserved names were never read as an option: the request the
        // port received is a plain object with the three read fields only.
        expect(Object.getPrototypeOf(run.calls[0])).toBe(Object.prototype);
      }
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('never reads a reserved option name and plants no prototype', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      const calls: ReportWorkOnBaseRequest[] = [];
      const runtime = {
        execution: {
          admitBrief: {
            execute: async () => REPORTED,
            reportWorkOnBase: async (request: ReportWorkOnBaseRequest) => {
              calls.push(request);
              return REPORTED;
            },
          },
        },
      } as unknown as FleetCliRuntime;
      // `JSON.parse` defines the reserved names as own data properties, so the
      // payload the handler reads really carries them.
      const payloadText = withReservedNames(
        JSON.stringify({ briefFile: brief.path, repositoryPath: '/repo', baseCommit: COMMIT }),
      );
      const payload = JSON.parse(payloadText) as Record<string, unknown>;
      expect(Object.keys(payload)).toEqual([
        'briefFile',
        'repositoryPath',
        'baseCommit',
        '__proto__',
        'constructor',
        'prototype',
      ]);
      await expect(briefCommands['on-main'](payload, runtime)).resolves.toEqual(REPORTED);
      expect(calls).toEqual([{ repositoryPath: '/repo', baseCommit: COMMIT, dispatch: BRIEF_TEXT }]);
      // The reserved names changed nothing and planted nothing: neither the
      // payload nor the request carries a planted prototype.
      expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(calls[0])).toBe(Object.prototype);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });

  it('throws the named usage error for a malformed argument', async () => {
    const runtime = { execution: { admitBrief: { execute: async () => REPORTED } } } as unknown as FleetCliRuntime;
    const handler = briefCommands['on-main'];
    await expect(handler({ briefFile: 7 }, runtime)).rejects.toBeInstanceOf(CliUsageError);
    await expect(
      handler({ briefFile: '/brief.md', repositoryPath: '/repo', baseCommit: 'abc' }, runtime),
    ).rejects.toBeInstanceOf(CliUsageError);
  });

  it('answers unknown when the port has no work-on-base method', async () => {
    const brief = briefFileOf(BRIEF_TEXT);
    try {
      const without = await runOnMain(onMainArgs(brief.path), { withoutMethod: true });
      expect(without.exitCode).toBe(1);
      expect(JSON.parse(without.stdout)).toEqual({
        outcome: 'unknown',
        reason: 'work-on-base-check-unreadable',
      });
      // The same question with the method answers something else, so the
      // answer is the port's and not a constant of the command.
      const with_ = await runOnMain(onMainArgs(brief.path));
      expect(with_.exitCode).toBe(0);
      expect(JSON.parse(with_.stdout)).not.toEqual(JSON.parse(without.stdout));
    } finally {
      rmSync(brief.dir, { recursive: true, force: true });
    }
  });
});
