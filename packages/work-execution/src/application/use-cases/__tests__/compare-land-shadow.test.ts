import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type { LandShadowLandingRow, LandShadowLandingRowsResult } from '../../ports/out/LandShadowLandingRowsPort.out-port.js';
import type { LegacyTrainEventsRead } from '../../ports/out/LegacyTrainStateReadPort.out-port.js';
import { CompareLandShadowUseCase, type CompareLandShadowDeps } from '../CompareLandShadowUseCase.use-case.js';

const isProxy = (value: unknown): boolean => types.isProxy(value);
const head = (n: number): string => n.toString(16).padStart(40, '0');
const REQUEST = {
  repositoryDigest: 'b'.repeat(64),
  legacyStateDir: '/legacy-example',
  nowIso: '2030-01-02T00:00:00.000Z',
  deadlineIso: '2030-01-02T01:00:00.000Z',
};

/** Two real-shape shell lines per pair: an update intent and its result. */
function shellLines(pairs: readonly { pr: number; old: number; next: number; carried: boolean }[], day = 1): string[] {
  const lines: string[] = [];
  for (const [index, pair] of pairs.entries()) {
    const minute = String(index % 60).padStart(2, '0');
    const at = `2030-01-${String(day).padStart(2, '0')}T10:${minute}:00Z`;
    lines.push(JSON.stringify({ at, kind: 'intent', outcome: 'update-branch', pr: pair.pr, headOid: head(pair.old), detail: '' }));
    lines.push(JSON.stringify({
      at, kind: 'result', outcome: 'updated', pr: pair.pr, headOid: head(pair.next),
      detail: pair.carried ? 'premerge carried (success)' : 'not carried: x',
    }));
  }
  return lines;
}

const row = (pr: number, old: number, next: number, verdict: 'carry' | 'park'): LandShadowLandingRow => ({
  pullRequest: pr, oldHeadOid: head(old), newHeadOid: head(next), verdict, reason: verdict === 'carry' ? 'none' : 'head-not-carryable',
});

function agreeing(n: number) {
  const pairs = Array.from({ length: n }, (_, i) => ({ pr: 101 + i, old: i + 1, next: i + 1001, carried: true }));
  return { pairs, rows: pairs.map((p) => row(p.pr, p.old, p.next, 'carry')) };
}

function build(
  rows: LandShadowLandingRowsResult,
  events: LegacyTrainEventsRead | (() => Promise<LegacyTrainEventsRead>) | 'missing',
) {
  const readRows = vi.fn(async () => rows);
  const readEvents = vi.fn(async () => (typeof events === 'function' ? events() : (events as LegacyTrainEventsRead)));
  const deps: CompareLandShadowDeps = {
    landingRows: { read: readRows },
    legacy: events === 'missing' ? {} : { readLegacyTrainEvents: readEvents },
    isProxy,
  };
  return { useCase: new CompareLandShadowUseCase(deps), readRows, readEvents };
}

describe('CompareLandShadowUseCase', () => {
  it('reports agreement from real-shape shell lines, and journal rows can meet the bar', async () => {
    const { pairs, rows } = agreeing(20);
    const { useCase } = build({ outcome: 'found', source: 'journal', rows }, { status: 'read', lines: shellLines(pairs) });
    const result = await useCase.compare(REQUEST);
    expect(result.outcome).toBe('report');
    if (result.outcome !== 'report') return;
    expect(result.report.counts['agree-carry']).toBe(20);
    expect(result.report.unsafe).toBe(0);
    expect(result.report.barEvidence.meetsBar).toBe(true);
  });

  it('evidence-derived rows never meet the bar, even with 20 agreeing pairs', async () => {
    const { pairs, rows } = agreeing(20);
    const { useCase } = build({ outcome: 'found', source: 'evidence-derived', rows }, { status: 'read', lines: shellLines(pairs) });
    const result = await useCase.compare(REQUEST);
    expect(result.outcome === 'report' && result.rowsSource).toBe('evidence-derived');
    expect(result.outcome === 'report' && result.report.counts['agree-carry']).toBe(20);
    expect(result.outcome === 'report' && result.report.barEvidence.meetsBar).toBe(false);
  });

  it('counts a landing carry where the shell refused as unsafe, and a landing park where it carried as safe', async () => {
    const pairs = [
      { pr: 101, old: 1, next: 2, carried: false },
      { pr: 102, old: 3, next: 4, carried: true },
    ];
    const { useCase } = build(
      { outcome: 'found', source: 'journal', rows: [row(101, 1, 2, 'carry'), row(102, 3, 4, 'park')] },
      { status: 'read', lines: shellLines(pairs) },
    );
    const result = await useCase.compare(REQUEST);
    expect(result.outcome === 'report' && result.report.counts['unsafe-disagree']).toBe(1);
    expect(result.outcome === 'report' && result.report.counts['safe-disagree']).toBe(1);
    expect(result.outcome === 'report' && result.report.unsafe).toBe(1);
  });

  it('an unparseable shell line is counted in the parse health and keeps the bar closed', async () => {
    const { pairs, rows } = agreeing(20);
    const { useCase } = build(
      { outcome: 'found', source: 'journal', rows },
      { status: 'read', lines: [...shellLines(pairs), 'not an event line'] },
    );
    const result = await useCase.compare(REQUEST);
    expect(result.outcome === 'report' && result.report.unparsed.unknownLines).toBe(1);
    expect(result.outcome === 'report' && result.report.barEvidence.meetsBar).toBe(false);
  });

  it('zero pairs never meets the bar', async () => {
    const { useCase } = build({ outcome: 'found', source: 'journal', rows: [] }, { status: 'read', lines: [] });
    const result = await useCase.compare(REQUEST);
    expect(result.outcome === 'report' && result.report.barEvidence.meetsBar).toBe(false);
  });

  it.each([
    [{ status: 'absent' }], [{ status: 'unreadable' }], [{ status: 'too-large' }], ['missing'],
    [async () => { throw new Error('x'); }],
  ] as const)('an unreadable shell log is unavailable, never a clean report (%#)', async (events) => {
    const { useCase } = build({ outcome: 'found', source: 'journal', rows: [] }, events as never);
    expect(await useCase.compare(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'shell-events-unavailable' });
  });

  it('unavailable or throwing landing rows are unavailable', async () => {
    const lines = { status: 'read', lines: [] } as const;
    const first = build({ outcome: 'unavailable', reason: 'x' }, lines);
    expect(await first.useCase.compare(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'landing-rows-unavailable' });
    const throwing = new CompareLandShadowUseCase({
      landingRows: { read: async () => { throw new Error('x'); } },
      legacy: { readLegacyTrainEvents: async () => lines },
      isProxy,
    });
    expect(await throwing.compare(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'landing-rows-unavailable' });
  });

  it('refuses hostile and malformed requests before any read', async () => {
    const { useCase, readRows, readEvents } = build({ outcome: 'found', source: 'journal', rows: [] }, { status: 'read', lines: [] });
    const hostile = [
      null, 'x', new Proxy({ ...REQUEST }, {}), { ...REQUEST, extra: 1 }, { ...REQUEST, repositoryDigest: 'x' },
      { ...REQUEST, legacyStateDir: '' }, { ...REQUEST, nowIso: 'now' }, { ...REQUEST, deadlineIso: REQUEST.nowIso },
      Object.defineProperty({ ...REQUEST }, 'legacyStateDir', { get: () => '/x', enumerable: true }),
    ];
    for (const request of hostile) {
      const result = await useCase.compare(request as never);
      expect(result.outcome).toBe('unavailable');
    }
    expect(readRows).not.toHaveBeenCalled();
    expect(readEvents).not.toHaveBeenCalled();
  });

  it('holds no write dependency of any kind', () => {
    // Compile-level: the deps type has exactly a rows reader, a shell-event reader and isProxy.
    const keys: readonly (keyof CompareLandShadowDeps)[] = ['landingRows', 'legacy', 'isProxy'];
    expect(keys).toHaveLength(3);
    // @ts-expect-error a repository write dependency does not exist on the deps type
    const bad: CompareLandShadowDeps = { landingRows: { read: vi.fn() }, legacy: {}, isProxy, repository: {} };
    expect(bad).toBeDefined();
  });
});
