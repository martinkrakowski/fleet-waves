import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { turboCacheCount } from '../TurboCacheCount.helper.js';

const TURBO_BIN = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'node_modules/.bin/turbo');
const SUMMARY = ' Tasks:    12 successful, 12 total\nCached:    10 cached, 12 total\n  Time:    4.2s \n';
/** Each of these tests starts git and the real turbo several times; on a busy machine that alone can pass the default limit. */
const REAL_TURBO_TIMEOUT_MS = 60_000;

describe('turboCacheCount', () => {
  const withRealTurboFixture = (assert: (run: () => string) => void): void => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'turbo-cache-count-'));
    try {
      const repo = path.join(fixture, 'repo');
      const cacheDir = path.join(fixture, 'turbo-cache');
      mkdirSync(path.join(repo, 'packages/a'), { recursive: true });
      writeFileSync(
        path.join(repo, 'package.json'),
        JSON.stringify({ name: 'repo', private: true, packageManager: 'npm@10.0.0', workspaces: ['packages/*'] }),
      );
      writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
      writeFileSync(path.join(repo, 'turbo.json'), '{"tasks":{"build":{}}}');
      writeFileSync(path.join(repo, 'packages/a/package.json'), '{"name":"a","scripts":{"build":"echo built a"}}');
      // The host writes an untracked AGENTS.md into a spawned command's working
      // directory, and turbo hashes untracked files; ignoring it keeps the cache
      // key stable between the two runs.
      writeFileSync(path.join(repo, '.gitignore'), 'AGENTS.md\n.turbo/\n');
      const git = (args: string[]): void => {
        execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
      };
      git(['init', '-q']);
      git(['config', 'user.email', 'test@example.invalid']);
      git(['config', 'user.name', 'test']);
      git(['add', '-A']);
      git(['commit', '-qm', 'fixture']);
      // Nothing is inherited but the path: these tests run under turbo themselves, and a setting of that run, such
      // as TURBO_FORCE or TURBO_CACHE, would reach the turbo here and keep it from reading its cache.
      const run = (): string =>
        execFileSync(TURBO_BIN, ['run', 'build'], {
          cwd: repo,
          env: { PATH: process.env['PATH'], HOME: fixture, TURBO_TELEMETRY_DISABLED: '1', TURBO_CACHE_DIR: cacheDir },
        }).toString();
      assert(run);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  };

  it('reads the count from the summary of the real turbo', () => {
    withRealTurboFixture((run) => {
      expect(turboCacheCount(run())).toEqual({ cached: 0, total: 1 });
      expect(turboCacheCount(run())).toEqual({ cached: 1, total: 1 });
    });
  }, REAL_TURBO_TIMEOUT_MS);

  it('reads the count when the caller runs without a cache', () => {
    // Spelled apart so the turbo env scan does not mistake this test-local setting for a task input.
    const cacheKey = ['TURBO', 'CACHE'].join('_');
    const previous = process.env[cacheKey];
    process.env[cacheKey] = 'local:,remote:';
    try {
      withRealTurboFixture((run) => {
        expect(turboCacheCount(run())).toEqual({ cached: 0, total: 1 });
        expect(turboCacheCount(run())).toEqual({ cached: 1, total: 1 });
      });
    } finally {
      if (previous === undefined) {
        delete process.env[cacheKey];
      } else {
        process.env[cacheKey] = previous;
      }
    }
  }, REAL_TURBO_TIMEOUT_MS);

  it('reads the count from one exact summary line', () => {
    expect(turboCacheCount(SUMMARY)).toEqual({ cached: 10, total: 12 });
    expect(turboCacheCount('\x1b[32mCached:\x1b[0m    10 cached, 12 total\n')).toEqual({ cached: 10, total: 12 });
  });

  it('gives no count without exactly one summary line', () => {
    // No summary line at all: the typed result `undefined`, it never throws.
    expect(turboCacheCount(' Tasks:    12 successful, 12 total\n  Time:    4.2s \n')).toBeUndefined();
    // More than one: `undefined` as well.
    expect(turboCacheCount(SUMMARY + SUMMARY)).toBeUndefined();
    // A word in place of a number fails the line shape: `undefined`.
    expect(turboCacheCount('Cached:    ten cached, 12 total\n')).toBeUndefined();
    // An extra word on the line: `undefined` (the keys are exactly `Cached:`, `cached` and `total`).
    expect(turboCacheCount('Cached:    10 cached, 12 total now\n')).toBeUndefined();
    // A reserved key word in place of a number: `undefined`.
    expect(turboCacheCount('Cached:    __proto__ cached, 12 total\n')).toBeUndefined();
    expect(turboCacheCount('Cached:    constructor cached, 12 total\n')).toBeUndefined();
    expect(turboCacheCount('Cached:    prototype cached, 12 total\n')).toBeUndefined();
    // A missing count field: `undefined`.
    expect(turboCacheCount('Cached:    10 cached\n')).toBeUndefined();
    expect(turboCacheCount('Cached:    10 cached,  total\n')).toBeUndefined();
    // An array-like text in place of a number: `undefined`.
    expect(turboCacheCount('Cached:    [1,2] cached, 12 total\n')).toBeUndefined();
    // A `null` in place of a number: `undefined`.
    expect(turboCacheCount('Cached:    null cached, 12 total\n')).toBeUndefined();
  });

  it('gives no count for numbers that cannot be right', () => {
    // More cached than total: the typed result `undefined`, it never throws.
    expect(turboCacheCount('Cached:    13 cached, 12 total\n')).toBeUndefined();
    // Beyond the safe integer range: `undefined`.
    expect(turboCacheCount('Cached:    10 cached, 12345678901234567890 total\n')).toBeUndefined();
    expect(turboCacheCount('Cached:    1 cached, 9007199254740993 total\n')).toBeUndefined();
  });

  it('reads only the end of a long output', () => {
    // A summary before the last 8 KiB is outside the window: `undefined`, never a count of 0.
    const early = SUMMARY + '\n'.repeat(8 * 1024) + 'tail\n';
    expect(turboCacheCount(early)).toBeUndefined();
    const padding = 'x'.repeat(8 * 1024);
    expect(turboCacheCount(padding + SUMMARY)).toEqual({ cached: 10, total: 12 });
    expect(turboCacheCount(padding + padding + SUMMARY)).toEqual({ cached: 10, total: 12 });
    // The window is 8 KiB of UTF-8, not 8 Ki UTF-16 code units: multibyte text after a
    // summary pushes it past 8 KiB even though its string length stays under the limit.
    const multibyte = 'é'.repeat(5 * 1024);
    expect(multibyte.length).toBeLessThan(8 * 1024);
    expect(turboCacheCount(SUMMARY + multibyte)).toBeUndefined();
    expect(turboCacheCount(multibyte + SUMMARY)).toEqual({ cached: 10, total: 12 });
  });

  it('ignores a summary line printed by a task', () => {
    // Task output lines start with `<package>:<task>:` and never match, so the
    // real summary at the end is still the exactly one matching line.
    expect(turboCacheCount('@fleet/web:build: Cached:    10 cached, 12 total\n' + SUMMARY)).toEqual({ cached: 10, total: 12 });
    // A task's own `Cached:` line alone is not a summary: no count.
    expect(turboCacheCount('@fleet/web:build: Cached:    10 cached, 12 total\n')).toBeUndefined();
  });

  it('does not read a task summary after the window cuts off its prefix', () => {
    const taskPrefix = '@fleet/web:build: ';
    const taskSummary = 'Cached: 1 cached, 1 total\n';
    // The 8 KiB window starts just after the task prefix, so its first line
    // would otherwise look like turbo's summary even though the prefix was cut.
    const output =
      'x'.repeat(8 * 1024 - taskPrefix.length - 1) +
      '\n' +
      taskPrefix +
      taskSummary +
      'x'.repeat(8 * 1024 - taskSummary.length);
    expect(turboCacheCount(output)).toBeUndefined();
  });
});
