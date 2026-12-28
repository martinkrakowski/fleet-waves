import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliUsageError } from '../commands/payload.js';
import type { FleetCliRuntime } from '../composition.js';
import { exitCodeForResult, runCli } from '../index.js';
import { releaseCanaryHandler } from '../release-canary-command.js';
import { readStoredResult, type CanaryDocument } from '../release-canary-result.js';
import type { CanaryRunInput, CanaryRunResult } from '../release-canary.js';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
/** The handler does not use the runtime; a use of it would fail here. */
const RUNTIME = {} as FleetCliRuntime;

let root = '';
let workDir = '';
let options: Record<string, unknown> = {};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'release-canary-command-')));
  workDir = join(root, 'work');
  mkdirSync(join(workDir, `${SHA}-20261227t120000`), { recursive: true });
  // None of the files is there, so that a run by mistake ends at its first guard.
  const [build, config, installation] = ['build', 'config.json', 'installation.json'].map((name) => join(root, name));
  options = { build, sha: SHA, config, installation, workDir };
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function runResult(changes: Partial<CanaryRunResult> = {}): CanaryRunResult {
  const pass = { result: 'pass', reason: null, review: 'pass', sha: SHA, seconds: 61, laneCostUsd: 0.25 } as const;
  const runFolder = join(workDir, `${SHA}-20261227t120000`);
  return { ...pass, runFolder, leftBehind: [], signalExitCode: null, leftovers: [], ...changes };
}

const UNABLE = { result: 'unable', reason: 'no-free-slot', review: 'none' } as const;
const FAIL = { result: 'fail', reason: 'gate-failed' } as const;

/** The command with a run that records its input and answers with one fixed result. */
function commandWith(changes: Partial<CanaryRunResult> = {}) {
  const run = vi.fn((_input: CanaryRunInput) => Promise.resolve(runResult(changes)));
  const handler = releaseCanaryHandler({ run });
  return { run, call: async (payload = options) => (await handler(payload, RUNTIME)) as CanaryDocument };
}

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const written = { stdout: '', stderr: '' };
  const io = { stdout: (text: string) => void (written.stdout += text), stderr: (text: string) => void (written.stderr += text) };
  return { code: await runCli(['release', 'canary', ...args], io, RUNTIME), ...written };
}

const NAMES = { build: '--build', sha: '--sha', config: '--config', installation: '--installation', workDir: '--work-dir' };
const flags = (): string[] => Object.entries(NAMES).flatMap(([key, name]) => [name, String(options[key])]);

describe('the release canary command', () => {
  it('refuses a missing, unknown or malformed option without starting anything', async () => {
    const secret = 'a-value-that-is-not-repeated';
    const { run, call } = commandWith();
    const refusals: [string, Record<string, unknown>][] = [
      ['--sha', { ...options, sha: SHA.slice(1) }],
      ['--sha', { ...options, sha: SHA.toUpperCase() }],
      ['--sha', { ...options, sha: `${SHA}\n` }],
      ['--sha', { ...options, sha: [SHA] }],
      ['--again', { ...options, again: secret }],
      ['--again', { ...options, again: null }],
      ['--again', { ...options, again: 1 }],
      ['--other', { ...options, other: secret }],
      ['--constructor', { ...options, constructor: secret }],
      ['--prototype', { ...options, prototype: secret }],
      ['option', JSON.parse(`{"__proto__":"${secret}"}`) as Record<string, unknown>],
      ['option', { ...options, 'two\nlines': secret }],
    ];
    for (const [key, name] of Object.entries(NAMES)) {
      refusals.push([name, Object.fromEntries(Object.entries(options).filter(([other]) => other !== key))]);
      for (const value of [null, true, 7, '', { 0: secret, length: 1 }]) refusals.push([name, { ...options, [key]: value }]);
    }
    for (const key of ['build', 'config', 'installation', 'workDir'] as const) {
      const values = [`${secret}\0`, [secret], `/${'a'.repeat(4096)}`, `/${'é'.repeat(2048)}`];
      for (const value of values) refusals.push([NAMES[key], { ...options, [key]: value }]);
    }
    for (const [name, payload] of refusals) {
      const error: unknown = await call(payload).catch((reason: unknown) => reason);
      expect(error, name).toBeInstanceOf(CliUsageError);
      const { message } = error as CliUsageError;
      expect(message).toContain(name);
      expect(message).not.toMatch(new RegExp(`\n|${secret}|aaaa|éé`));
    }
    expect(run).not.toHaveBeenCalled();
    // A path of exactly the limit is taken.
    await call({ ...options, build: `/${'a'.repeat(4095)}` });
    expect(run).toHaveBeenCalledOnce();
    rmSync(join(workDir, `result-${SHA}.json`));

    const before = readdirSync(workDir);
    for (const args of [flags().slice(2), [...flags(), '--other', secret], [...flags(), '--again', secret], ['--json', '{']]) {
      const { code, stdout, stderr } = await cli(...args);
      expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
      expect(stderr).toMatch(/^[^\n]+\n$/);
      expect(stderr).not.toContain(secret);
    }
    expect(readdirSync(workDir)).toEqual(before);
  });

  it('prints the stored result of the release and starts nothing', async () => {
    for (const [changes, outcome, exitCode] of [[{}, 'completed', 0], [FAIL, 'rejected', 1]] as const) {
      const first = commandWith({ ...changes, signalExitCode: null });
      const stored = await first.call({ ...options, again: true });
      const second = commandWith();
      const reused = { ...stored, reused: true, tokensKept: undefined };
      expect(await second.call()).toEqual(reused);
      expect(second.run).not.toHaveBeenCalled();

      const before = readdirSync(workDir);
      const { code, stdout, stderr } = await cli(...flags());
      expect({ code, stderr }).toEqual({ code: exitCode, stderr: '' });
      expect(stdout).toMatch(/^[^\n]+\n$/);
      expect(JSON.parse(stdout)).toEqual({ ...reused, outcome });
      expect(readdirSync(workDir)).toEqual(before);
    }
  });

  it('runs again with the again option and counts on from the stored result', async () => {
    const { run, call } = commandWith(UNABLE);
    const { build, config: configFile, installation: installationFile } = options;
    for (const unables of [1, 2, 3]) expect(await call()).toMatchObject({ unables, reused: false });
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[0]?.[0]).toMatchObject({ build, sha: SHA, configFile, installationFile, workDir });
    expect(run.mock.calls[0]?.[0].env).toBe(process.env);

    for (const again of [undefined, false, 'false']) expect(await call({ ...options, again })).toMatchObject({ reused: true });
    expect(run).toHaveBeenCalledTimes(3);
    for (const again of [true, 'true']) expect(await call({ ...options, again })).toMatchObject({ reused: false, unables: 3 });
    expect(run).toHaveBeenCalledTimes(5);

    const other = commandWith();
    expect(await other.call({ ...options, again: true })).toMatchObject({ outcome: 'completed', reused: false, unables: 0 });
    // A path is taken from the current folder, so the stored result is found there too.
    const relative = commandWith();
    await relative.call({ ...options, build: 'some/build', again: true });
    expect(relative.run.mock.calls[0]?.[0].build).toBe(resolve('some/build'));
  });

  it('exits with 0 for a pass, 1 for fail and unable, and the code of the signal after one', async () => {
    const codeOf = async (changes: Partial<CanaryRunResult>): Promise<number> =>
      exitCodeForResult(await commandWith(changes).call({ ...options, again: true }), 'release', 'canary');
    expect(await codeOf({})).toBe(0);
    expect(await codeOf(FAIL)).toBe(1);
    expect(await codeOf(UNABLE)).toBe(1);
    for (const signalExitCode of [129, 130, 143]) {
      expect(await codeOf({ ...UNABLE, reason: 'interrupted', signalExitCode })).toBe(signalExitCode);
      expect(await codeOf({ ...FAIL, signalExitCode })).toBe(signalExitCode);
      // The stored result of that run has no signal of its own.
      expect(exitCodeForResult(await commandWith().call(), 'release', 'canary')).toBe(1);
      // No other command takes its exit code from its result.
      expect(exitCodeForResult({ outcome: 'completed', signalExitCode }, 'release', 'swap')).toBe(0);
      expect(exitCodeForResult({ outcome: 'completed', signalExitCode }, 'attempt', 'canary')).toBe(0);
    }
    for (const signalExitCode of [0, 2, '143', null]) {
      expect(exitCodeForResult({ outcome: 'rejected', signalExitCode }, 'release', 'canary')).toBe(1);
    }
  });

  it('gives the refusal of a guard as unable with exit code 1', async () => {
    const before = readdirSync(workDir);
    writeFileSync(join(root, 'config.json'), '{}');
    // This is the real run: the file of the test order is not one, so its first guard refuses.
    const { code, stdout, stderr } = await cli(...flags());
    expect({ code, stderr }).toEqual({ code: 1, stderr: '' });
    const refusal = { outcome: 'unavailable', result: 'unable', reason: 'config-invalid', runFolder: null };
    expect(JSON.parse(stdout)).toMatchObject({ ...refusal, sha: SHA, stored: false, unables: 0, reused: false });
    expect(readdirSync(workDir)).toEqual(before);
    expect(readStoredResult(workDir, SHA)).toBeNull();
    expect(readFileSync(join(root, 'config.json'), 'utf8')).toBe('{}');
  });
});
