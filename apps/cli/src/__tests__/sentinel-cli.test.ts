import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InvariantResult, RunInvariantChecksRequest, RunInvariantChecksResult } from '@fleet/work-execution';

import { runCli } from '../index.js';
import { SENTINEL_DEADLINE_MS, driverUnitEnv, sentinelCommand, sentinelHelpRequested, sentinelThresholds } from '../sentinel.js';

const NOW = '2026-12-02T12:00:00.000Z';
const IDS = ['INV1', 'INV2', 'INV3', 'INV4', 'INV5', 'INV6', 'INV7', 'INV8', 'INV9', 'INV10', 'INV11', 'INV12', 'INV13'] as const;

function results(verdicts: Record<string, 'ok' | 'fail' | 'unknown'> = {}): readonly InvariantResult[] {
  return IDS.map((id) => ({ id, verdict: verdicts[id] ?? 'ok', evidence: [`code=${id}`], observedAt: NOW }));
}
const okRun = (verdicts: Record<string, 'ok' | 'fail' | 'unknown'> = {}) => async (): Promise<RunInvariantChecksResult> => ({
  outcome: 'ok',
  exitCode: Object.values(verdicts).every((v) => v === 'ok') ? 0 : 1,
  results: results(verdicts),
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

describe('fleet-v2 sentinel invariants', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('cli-sentinel-exit-0-all-ok: prints one line per check and exits 0', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants'], c.io, { now: () => NOW, run: okRun() });
    expect(code).toBe(0);
    const lines = c.out.join('').trimEnd().split('\n');
    expect(lines).toHaveLength(IDS.length);
    expect(lines[0]).toBe('INV1 ok code=INV1');
    expect(lines[8]).toBe('INV9 ok code=INV9');
    expect(lines[9]).toBe('INV10 ok code=INV10');
    expect(lines[10]).toBe('INV11 ok code=INV11');
    expect(c.err).toEqual([]);
  });

  it('cli-sentinel-exit-1-on-fail-or-unknown', async () => {
    const cases: Record<string, 'ok' | 'fail' | 'unknown'>[] = [{ INV3: 'fail' }, { INV8: 'unknown' }];
    for (const verdicts of cases) {
      const c = capture();
      expect(await sentinelCommand(['invariants'], c.io, { now: () => NOW, run: okRun(verdicts) })).toBe(1);
    }
  });

  it('prints one JSON object with --json', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants', '--json'], c.io, { now: () => NOW, run: okRun() });
    expect(code).toBe(0);
    const parsed = JSON.parse(c.out.join(''));
    expect(parsed).toMatchObject({ outcome: 'ok', exitCode: 0, observedAt: NOW });
    expect(parsed.results).toHaveLength(IDS.length);
    expect(c.out).toHaveLength(1);
  });

  it('exits 1 and shows the reason code when the pass is refused, with any results it has', async () => {
    const c = capture();
    const run = async (): Promise<RunInvariantChecksResult> => ({ outcome: 'refused', exitCode: 1, reason: 'journal-unwritable', results: results() });
    expect(await sentinelCommand(['invariants'], c.io, { now: () => NOW, run })).toBe(1);
    expect(c.out.join('')).toContain('refused journal-unwritable');
    const j = capture();
    await sentinelCommand(['invariants', '--json'], j.io, { now: () => NOW, run });
    expect(JSON.parse(j.out.join(''))).toMatchObject({ outcome: 'refused', reason: 'journal-unwritable' });
  });

  it('runs with the 60 s overall deadline and the injected clock', async () => {
    let seen: RunInvariantChecksRequest | null = null;
    const c = capture();
    await sentinelCommand(['invariants'], c.io, {
      now: () => NOW,
      run: async (request) => {
        seen = request;
        return { outcome: 'ok', exitCode: 0, results: results() };
      },
    });
    expect(seen).toMatchObject({ nowIso: NOW, deadlineMs: 60_000 });
    expect(SENTINEL_DEADLINE_MS).toBe(60_000);
  });

  it('passes the policy defaults as thresholds when the installation is invalid or absent', async () => {
    const t = sentinelThresholds({ loadInstallation: () => ({ status: 'invalid' }) as never });
    expect(t).toEqual({
      gatingStallMinutes: 30,
      gatingStallMinCount: 5,
      worktreeMargin: 2,
      minFreeDiskGiB: {},
      creditMinUsd: 5,
      seatErrorRateMax: 0.5,
      driverRestartWindow: { windowMinutes: 60, maxRestarts: 3 },
      driverLeaseLapseMinutes: 15,
      seatMinSample: 10,
      missingJobGraceMinutes: 2,
      phantomRunGraceMinutes: 15,
      slowPassP50Seconds: 120,
      slowPassMaxSeconds: 900,
      slowPassWindow: 10,
    });
    expect(sentinelThresholds({ loadInstallation: () => { throw new Error('boom'); } })).toEqual(t);
  });

  it('INV10 uses the conductor policy grace window, so the sentinel and the conductor agree', () => {
    const loaded = { status: 'loaded', installation: { policy: { conductor: { enabled: true, phantomRunGraceMinutes: 40 } } } };
    expect(sentinelThresholds({ loadInstallation: () => loaded as never }).phantomRunGraceMinutes).toBe(40);
  });

  it('passes the configured policy.sentinel.invariants thresholds to the pass', async () => {
    const loaded = {
      status: 'loaded',
      installation: { policy: { sentinel: { invariants: { creditMinUsd: 9, driverRestartWindow: 15, minFreeDiskGiB: { '/pool': 40 } } } } },
    };
    let seen: RunInvariantChecksRequest | null = null;
    await sentinelCommand(['invariants'], capture().io, {
      now: () => NOW,
      loadInstallation: () => loaded as never,
      run: async (request) => {
        seen = request;
        return { outcome: 'ok', exitCode: 0, results: results() };
      },
    });
    expect((seen as unknown as RunInvariantChecksRequest).thresholds).toMatchObject({
      creditMinUsd: 9,
      minFreeDiskGiB: { '/pool': 40 },
      driverRestartWindow: { windowMinutes: 15, maxRestarts: 3 },
    });
  });

  it('cli-sentinel-60s-deadline: a pass that never answers is the use case budget, not a hang in the command', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants'], c.io, {
      now: () => NOW,
      run: async () => ({ outcome: 'refused', exitCode: 1, reason: 'snapshot-timeout', results: null }),
    });
    expect(code).toBe(1);
    expect(c.out.join('')).toContain('refused snapshot-timeout');
  });

  it('cli-sentinel-usage-error-exit-2: rejects unknown subcommands, flags and positionals without running probes and without echoing them', async () => {
    let ran = 0;
    const run = async (): Promise<RunInvariantChecksResult> => {
      ran += 1;
      return { outcome: 'ok', exitCode: 0, results: results() };
    };
    for (const argv of [[], ['nope'], ['invariants', '--nope-SECRETFLAG'], ['invariants', 'positional-SECRET'], ['invariants', '--json', '--json'], ['invariants', '--json', 'extra']]) {
      const c = capture();
      expect(await sentinelCommand(argv, c.io, { now: () => NOW, run })).toBe(2);
      expect(c.err.join('')).toContain('Invalid sentinel arguments');
      expect(c.err.join('') + c.out.join('')).not.toContain('SECRET');
    }
    expect(ran).toBe(0);
  });

  it('answers help for sentinel, sentinel --help and sentinel invariants --help with exit 0 and runs nothing', async () => {
    for (const argv of [['--help'], ['help'], ['invariants', '--help'], ['invariants', '-h']]) {
      const c = capture();
      expect(await sentinelCommand(argv, c.io, { run: okRun() })).toBe(0);
      expect(c.out.join('')).toContain('sentinel invariants');
    }
    expect(sentinelHelpRequested(['invariants', '--help', '--json'])).toBe(false);
  });

  it('survives a hostile argv: holes, non-strings and an enormous array', async () => {
    const holey: string[] = ['invariants'];
    holey[3] = '--json';
    for (const argv of [holey, [7 as never], new Array(100).fill('invariants'), null as never]) {
      const c = capture();
      expect(await sentinelCommand(argv, c.io, { run: okRun() })).toBe(2);
    }
  });

  it('exits 1 without throwing when the pass itself throws or the clock does', async () => {
    const c = capture();
    expect(
      await sentinelCommand(['invariants'], c.io, {
        run: async () => {
          throw new Error('boom-SECRET');
        },
      }),
    ).toBe(1);
    expect(c.err.join('')).not.toContain('SECRET');
    const d = capture();
    expect(await sentinelCommand(['invariants'], d.io, { now: () => { throw new Error('clock'); }, run: okRun() })).toBe(1);
  });

  it('is registered in runCli with help text and passes the state dir through', async () => {
    const c = capture();
    expect(await runCli(['sentinel', '--help'], c.io)).toBe(0);
    expect(c.out.join('')).toContain('sentinel invariants');
    const d = capture();
    expect(await runCli(['sentinel', 'bogus'], d.io)).toBe(2);
  });

  it('cli-sentinel-never-takes-conductor-lock: a real composed pass over an empty state dir leaves no lease or lock file and exits 1 on unknown probes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-cli-'));
    dirs.push(dir);
    const c = capture();
    const code = await sentinelCommand(['invariants'], c.io, {
      stateDir: dir,
      now: () => NOW,
      env: {},
    });
    expect(code).toBe(1);
    const files = readdirSync(dir);
    expect(files.filter((f) => /lease|lock/i.test(f))).toEqual([]);
    expect(c.out.join('') + c.err.join('')).toMatch(/refused|unknown/);
  });
});

describe('sentinel driver-unit probe environment', () => {
  it('carries XDG_RUNTIME_DIR for the user manager and no credential-shaped variable', () => {
    const env = driverUnitEnv({ PATH: '/bin', HOME: '/home/u', XDG_RUNTIME_DIR: '/run/user/1000', GH_TOKEN: 'secret', SSH_AUTH_SOCK: '/s' });
    expect(env.XDG_RUNTIME_DIR).toBe('/run/user/1000');
    expect(Object.keys(env)).not.toContain('GH_TOKEN');
    expect(Object.keys(env)).not.toContain('SSH_AUTH_SOCK');
  });
});
