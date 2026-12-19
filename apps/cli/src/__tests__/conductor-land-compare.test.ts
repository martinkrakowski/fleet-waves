// `conductor land compare` CLI tests.
/**
 * Driven over a fake runtime with the landing rows port and the shell-event
 * reader injected. The command has no write flag and no write dependency.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import type { LandShadowLandingRow, LandShadowLandingRowsResult } from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { landCompareCommand, readLandCompareFlags } from '../conductor-land-compare.js';
import { conductorCommand } from '../conductor.js';
import type { CliIo } from '../index.js';

const NOW = '2030-01-02T00:00:00.000Z';
const head = (n: number): string => n.toString(16).padStart(40, '0');
const runtime = { installation: { forge: { mode: 'github', owner: 'example', repo: 'example' } }, execution: { legacyTrainState: {} } } as unknown as FleetCliRuntime;
/** A runtime whose installation names no forge repository at all. */
const runtimeWithoutForge = { installation: {}, execution: { legacyTrainState: {} } } as unknown as FleetCliRuntime;

function captureIo(): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
}

function pairs(n: number, carried = true) {
  const rows: LandShadowLandingRow[] = [];
  const lines: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const at = `2030-01-01T10:${String(i).padStart(2, '0')}:00Z`;
    rows.push({ pullRequest: 101 + i, oldHeadOid: head(i + 1), newHeadOid: head(i + 1001), verdict: 'carry', reason: 'none' });
    lines.push(JSON.stringify({ at, kind: 'intent', outcome: 'update-branch', pr: 101 + i, headOid: head(i + 1), detail: '' }));
    lines.push(JSON.stringify({
      at, kind: 'result', outcome: 'updated', pr: 101 + i, headOid: head(i + 1001), detail: carried ? 'premerge carried (success)' : 'not carried: x',
    }));
  }
  return { rows, lines };
}

async function run(source: 'journal' | 'evidence-derived', data: { rows: LandShadowLandingRow[]; lines: string[] }, argv = ['--legacy-state-dir', '/legacy-example']) {
  const io = captureIo();
  const read = vi.fn(async (): Promise<LandShadowLandingRowsResult> => ({ outcome: 'found', source, rows: data.rows }));
  const events = vi.fn(async () => ({ status: 'read' as const, lines: data.lines }));
  const code = await landCompareCommand(argv, io, runtime, { now: () => NOW, stateDir: '/state-dir-example' }, {
    landingRows: { read },
    legacy: { readLegacyTrainEvents: events },
  });
  return { code, io, json: io.out.length > 0 ? JSON.parse(io.out.join('')) : null, read, events };
}

describe('readLandCompareFlags', () => {
  it('reads the one flag in both forms', () => {
    expect(readLandCompareFlags(['--legacy-state-dir', '/x'], captureIo())).toEqual({ legacyStateDir: '/x' });
    expect(readLandCompareFlags(['--legacy-state-dir=/x'], captureIo())).toEqual({ legacyStateDir: '/x' });
  });
  it.each([[[]], [['--legacy-state-dir']], [['--legacy-state-dir', '/x', '--legacy-state-dir', '/y']], [['--json']], [['x']], [['--live']], [['--apply']]])(
    'refuses %j as a usage error',
    (argv) => {
      const io = captureIo();
      expect(readLandCompareFlags(argv, io)).toBeNull();
      expect(io.err.join('')).toContain('conductor land compare');
    },
  );
});

describe('landCompareCommand exit contract', () => {
  it('exits 1 for evidence-derived rows even with 20 agreeing pairs, and reports the source', async () => {
    const result = await run('evidence-derived', pairs(20));
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ outcome: 'report', rowsSource: 'evidence-derived', unsafe: 0 });
    expect(result.json.barEvidence.meetsBar).toBe(false);
  });

  it('exits 0 only for a produced report with no unsafe pair and the bar met (journal rows)', async () => {
    const result = await run('journal', pairs(20));
    expect(result.code).toBe(0);
    expect(result.json.barEvidence.meetsBar).toBe(true);
  });

  it('exits 1 with the bar unmet', async () => {
    expect((await run('journal', pairs(3))).code).toBe(1);
  });

  it('exits 1 on an unsafe disagreement', async () => {
    const data = pairs(20);
    data.lines = pairs(20, false).lines;
    const result = await run('journal', data);
    expect(result.code).toBe(1);
    expect(result.json.unsafe).toBe(20);
  });

  it('exits 1 with unavailable for an unreadable input, never a report', async () => {
    const io = captureIo();
    const code = await landCompareCommand(['--legacy-state-dir', '/x'], io, runtime, { now: () => NOW, stateDir: '/s' }, {
      landingRows: { read: async () => ({ outcome: 'unavailable', reason: 'x' }) },
      legacy: { readLegacyTrainEvents: async () => ({ status: 'read', lines: [] }) },
    });
    expect(code).toBe(1);
    expect(JSON.parse(io.out.join(''))).toEqual({ outcome: 'unavailable', reason: 'landing-rows-unavailable' });
  });

  it('land compare reports repository-unknown as unavailable with exit 1', async () => {
    const io = captureIo();
    const read = vi.fn(async (): Promise<LandShadowLandingRowsResult> => ({ outcome: 'found', source: 'journal', rows: [] }));
    const events = vi.fn(async () => ({ status: 'read' as const, lines: [] as readonly string[] }));
    const code = await landCompareCommand(['--legacy-state-dir', '/legacy-example'], io, runtimeWithoutForge, { now: () => NOW, stateDir: '/state-dir-example' }, {
      landingRows: { read },
      legacy: { readLegacyTrainEvents: events },
    });
    expect(code).toBe(1);
    expect(JSON.parse(io.out.join(''))).toEqual({ outcome: 'unavailable', reason: 'repository-unknown' });
    // The refusal comes before any row or shell-event read.
    expect(read).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
  });

  it('land compare reports comparison-invalid when the comparison throws', async () => {
    const io = captureIo();
    const read = vi.fn(async (): Promise<LandShadowLandingRowsResult> => ({ outcome: 'found', source: 'journal', rows: [] }));
    const events = vi.fn(async () => ({ status: 'read' as const, lines: [] as readonly string[] }));
    // A clock that cannot name an instant leaves the comparison without a
    // deadline: the throw happens while the comparison request is built, and
    // the command's own catch turns it into the fixed refusal.
    const code = await landCompareCommand(['--legacy-state-dir', '/legacy-example'], io, runtime, { now: () => 'not-a-timestamp', stateDir: '/state-dir-example' }, {
      landingRows: { read },
      legacy: { readLegacyTrainEvents: events },
    });
    expect(code).toBe(1);
    expect(JSON.parse(io.out.join(''))).toEqual({ outcome: 'unavailable', reason: 'comparison-invalid' });
    expect(read).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
  });

  it('exits 2 without a state directory or on a usage error, reading nothing', async () => {
    const io = captureIo();
    const read = vi.fn();
    const deps = { landingRows: { read } as never };
    expect(await landCompareCommand(['--legacy-state-dir', '/x'], io, runtime, { now: () => NOW }, deps)).toBe(2);
    expect(await landCompareCommand([], io, runtime, { now: () => NOW, stateDir: '/s' }, deps)).toBe(2);
    expect(read).not.toHaveBeenCalled();
  });

  it('prints ids, codes and counts only', async () => {
    const result = await run('journal', pairs(2));
    expect(Object.keys(result.json).sort()).toEqual([
      'barEvidence', 'counts', 'ok', 'outcome', 'pairs', 'reasonCounts', 'rowsSource', 'truncated', 'unparsed', 'unsafe', 'unsafeKeys',
    ]);
  });
});

describe('dispatch and write surface', () => {
  it('`conductor land compare` is reached through conductorCommand', async () => {
    const io = captureIo();
    const code = await conductorCommand(['land', 'compare'], io, runtime, { now: () => NOW, stateDir: '/s' });
    expect(code).toBe(2);
    expect(io.err.join('')).toContain('conductor land compare requires --legacy-state-dir');
  });

  it('the compare sources hold no forge write, enqueue or state write call', () => {
    for (const file of ['../conductor-land-compare.ts', '../conductor-land-rows.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).not.toMatch(/forgeWrite|postStatus|mergePullRequest|addLabel|createComment|\.enqueue\(|writeFile|\.put\(|\.update\(/);
    }
  });
});
