// Conductor pass benchmark — G4a tests.
/**
 * The benchmark module is a leaf: tests import it directly (no build needed)
 * and exercise seeding, the shape of one size report, and the usage reader.
 * This test file performs no real sleep and asserts no wall-clock threshold.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { LANE_RUN_ID_PATTERN, LaneRunRepositoryAdapter } from '@fleet/work-execution';

import {
  BENCH_SIZES,
  benchProductionDryRunSetup,
  benchSize,
  decideArgv,
  PRODUCTION_JOURNAL_BYTES,
  PRODUCTION_RUNS,
  PRODUCTION_SETUP_BOUND_MS,
  seedRuns,
  USAGE_LINE,
} from '../bench/conductor-pass-bench.js';

describe('conductor-pass-bench', () => {
  it('seeds n run records, each with revision 1, no lease, and a ULID-shaped id', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'fleet-v2-conductor-pass-bench-test-'));
    try {
      await seedRuns(stateDir, 3);
      const repo = new LaneRunRepositoryAdapter({ stateDir });
      const runs = await repo.list();
      expect(runs).toHaveLength(3);
      for (const run of runs) {
        expect(run.revision).toBe(1);
        expect(run.lease).toBeNull();
        expect(run.runId).toMatch(LANE_RUN_ID_PATTERN);
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('benchSize(3) completes and reports only finite numeric timings', async () => {
    const report = await benchSize(3);
    expect(report.passOutcome).toBe('completed');
    expect(report.runs).toBe(3);
    expect(typeof report.seedMs).toBe('number');
    expect(Number.isFinite(report.seedMs)).toBe(true);
    expect(typeof report.passMs).toBe('number');
    expect(Number.isFinite(report.passMs)).toBe(true);
    for (const key of ['runListMs', 'journalGroupedMs', 'journalPerRunMs'] as const) {
      expect(typeof report.reads[key]).toBe('number');
      expect(Number.isFinite(report.reads[key])).toBe(true);
    }
  });

  it('seeds a journal of about the target size in one write and reads it with one grouped call', async () => {
    const report = await benchProductionDryRunSetup({ runs: 5, targetBytes: 200_000 });
    expect(report.runs).toBe(5);
    expect(report.listForRunsCalls).toBe(1);
    expect(report.listForRunCalls).toBe(0);
    expect(report.journalBytes).toBeGreaterThan(200_000 * 0.9);
    expect(report.journalBytes).toBeLessThan(200_000 * 1.1);
  });

  it('fails when the setup exceeds its bound', async () => {
    await expect(benchProductionDryRunSetup({ runs: 3, targetBytes: 50_000, boundMs: 0 })).rejects.toThrow(
      /the bound is 0 ms/,
    );
  });

  it(
    'reads an 800-run, ~16 MB journal in one grouped call and no per-run call, within the bound',
    async () => {
      const report = await benchProductionDryRunSetup();
      expect(report.runs).toBe(PRODUCTION_RUNS);
      expect(report.journalBytes).toBeGreaterThan(PRODUCTION_JOURNAL_BYTES * 0.9);
      expect(report.journalBytes).toBeLessThan(PRODUCTION_JOURNAL_BYTES * 1.1);
      expect(report.entries).toBeGreaterThan(PRODUCTION_RUNS);
      expect(report.listForRunsCalls).toBe(1);
      expect(report.listForRunCalls).toBe(0);
      expect(report.setupMs).toBeLessThan(PRODUCTION_SETUP_BOUND_MS);
    },
    300_000,
  );

  it('exposes the three benchmark sizes 10, 100, 1000', () => {
    expect(BENCH_SIZES).toEqual([10, 100, 1000]);
  });

  it('rejects any extra argument without echoing it', () => {
    const fakeArg = 'bogus-argument-x9';
    expect(decideArgv(['node', 'dist/bench/conductor-pass-bench.js', fakeArg])).toEqual({
      kind: 'usage-refused',
    });
    expect(decideArgv(['node', 'dist/bench/conductor-pass-bench.js'])).toEqual({ kind: 'run' });
    expect(USAGE_LINE.includes(fakeArg)).toBe(false);
  });
});
