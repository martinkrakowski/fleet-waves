import { describe, expect, it } from 'vitest';

import { compareLandShadow, LAND_SHADOW_MAX_ITEMS } from '../land-shadow-comparator.js';
import { extractShadowShellFacts } from '../shadow-day-shell-facts.js';
import { parseShellTrainEvents } from '../shell-train-events.js';

const head = (n: number): string => n.toString(16).padStart(40, '0');
const HEALTH = { unknownLines: 0, secretShapedLines: 0, anomalyCount: 0 };

function landing(pr: number, o: number, n: number, verdict: 'carry' | 'park', reason: string | null = null) {
  return { pullRequest: pr, oldHeadOid: head(o), newHeadOid: head(n), verdict, reason };
}
function shell(pr: number, o: number, n: number, carried: boolean, day = 1) {
  return {
    pullRequest: pr, oldHeadOid: head(o), newHeadOid: head(n),
    atIso: `2030-01-${String(day).padStart(2, '0')}T10:00:00Z`, shellCarry: carried ? 'carried' : 'not-carried',
  };
}
function run(l: unknown[], s: unknown[], health: unknown = HEALTH) {
  const r = compareLandShadow({ landing: l, shell: s, parseHealth: health });
  if (!r.ok) throw new Error(`refused ${r.reason}`);
  return r;
}
/** n agreeing pairs on distinct synthetic PRs, all on one day. */
function agreeing(n: number) {
  const l: unknown[] = [];
  const s: unknown[] = [];
  for (let i = 1; i <= n; i += 1) {
    l.push(landing(100 + i, i, i + 1000, 'carry'));
    s.push(shell(100 + i, i, i + 1000, true));
  }
  return { l, s };
}

describe('classification', () => {
  it('classifies each paired and unpaired class', () => {
    const r = run(
      [landing(1, 1, 2, 'carry'), landing(2, 1, 2, 'park'), landing(3, 1, 2, 'park'), landing(4, 1, 2, 'carry'),
        landing(5, 1, 2, 'park'), landing(6, 1, 2, 'carry')],
      [shell(1, 1, 2, true), shell(2, 1, 2, false), shell(3, 1, 2, true), shell(4, 1, 2, false), shell(9, 1, 2, true)],
    );
    expect(r.counts['agree-carry']).toBe(1);
    expect(r.counts['agree-park']).toBe(1);
    expect(r.counts['safe-disagree']).toBe(1);
    expect(r.counts['unsafe-disagree']).toBe(1);
    expect(r.counts['unpaired-landing-park']).toBe(1);
    expect(r.counts['unpaired-landing-carry']).toBe(1);
    expect(r.counts['unpaired-shell']).toBe(1);
    expect(r.unsafe).toBe(2);
    expect(r.unsafeKeys).toEqual([`4:${head(1)}:${head(2)}`, `6:${head(1)}:${head(2)}`]);
  });
  it('a landing carry against a different old head on the same new head is old-head-mismatch and blocks the bar', () => {
    const { l, s } = agreeing(20);
    l.push(landing(500, 7, 8, 'carry'));
    s.push(shell(500, 9, 8, true));
    const r = run(l, s);
    expect(r.counts['old-head-mismatch']).toBe(1);
    expect(r.counts['unpaired-shell']).toBe(0);
    expect(r.barEvidence.meetsBar).toBe(false);
  });
  it('a landing carry against a shell not-carried with another old head is also unsafe', () => {
    const r = run([landing(5, 7, 8, 'carry')], [shell(5, 9, 8, false)]);
    expect(r.counts['old-head-mismatch']).toBe(1);
    expect(r.unsafe).toBe(1);
    expect(r.unsafeKeys).toEqual([`5:${head(7)}:${head(8)}`]);
    const ok = run([landing(5, 7, 8, 'carry')], [shell(5, 9, 8, true)]);
    expect(ok.unsafe).toBe(0);
  });
  it('counts an unsafe disagreement in pairs', () => {
    const r = run([landing(1, 1, 2, 'carry')], [shell(1, 1, 2, false)]);
    expect(r.pairs).toBe(1);
    expect(r.unsafe).toBe(1);
    expect(r.barEvidence.meetsBar).toBe(false);
  });
  it('counts reasons of paired landing rows', () => {
    const r = run([landing(1, 1, 2, 'park', 'review-stale')], [shell(1, 1, 2, false)]);
    expect(r.reasonCounts['review-stale']).toBe(1);
  });
});

describe('duplicates', () => {
  it('collapses identical duplicates', () => {
    const r = run([landing(1, 1, 2, 'carry'), landing(1, 1, 2, 'carry')], [shell(1, 1, 2, true), shell(1, 1, 2, true)]);
    expect(r.counts['agree-carry']).toBe(1);
    expect(r.counts['ambiguous-key']).toBe(0);
  });
  it('same-verdict shell duplicates collapse to the earliest timestamp, whatever the row order', () => {
    const l = [landing(1, 1, 2, 'carry'), landing(2, 1, 2, 'carry')];
    const a = [shell(1, 1, 2, true, 1), shell(1, 1, 2, true, 9), shell(2, 1, 2, true, 2)];
    const fwd = run(l, a);
    const rev = run(l, [...a].reverse());
    expect(rev).toEqual(fwd);
    expect(fwd.barEvidence.spanDays).toBe(1);
  });
  it('marks conflicting duplicates ambiguous, which blocks the bar', () => {
    const { l, s } = agreeing(20);
    l.push(landing(1, 1, 2, 'carry'), landing(1, 1, 2, 'park'));
    s.push(shell(1, 1, 2, true));
    const r = run(l, s);
    expect(r.counts['ambiguous-key']).toBe(1);
    expect(r.barEvidence.meetsBar).toBe(false);
  });
  it('conflicting shell duplicates with no landing row are ambiguous and block the bar', () => {
    const { l, s } = agreeing(20);
    s.push(shell(700, 1, 2, true), shell(700, 1, 2, false));
    const r = run(l, s);
    expect(r.counts['ambiguous-key']).toBe(1);
    expect(r.counts['unpaired-shell']).toBe(0);
    expect(r.barEvidence.meetsBar).toBe(false);
  });
  it('a conflict holding a landing carry against a shell not-carried is unsafe', () => {
    const r = run([landing(1, 1, 2, 'carry'), landing(1, 1, 2, 'park')], [shell(1, 1, 2, false)]);
    expect(r.counts['unsafe-disagree']).toBe(1);
    expect(r.counts['ambiguous-key']).toBe(0);
    const r2 = run([landing(1, 1, 2, 'carry')], [shell(1, 1, 2, true), shell(1, 1, 2, false)]);
    expect(r2.unsafe).toBe(1);
  });
});

describe('exit bar', () => {
  it('19 agreeing PRs on one day do not meet it, 20 do', () => {
    const a = agreeing(19);
    expect(run(a.l, a.s).barEvidence.meetsBar).toBe(false);
    const b = agreeing(20);
    const r = run(b.l, b.s);
    expect(r.barEvidence.distinctPullRequests).toBe(20);
    expect(r.barEvidence.meetsBar).toBe(true);
  });
  it('a 7-day span meets it with few PRs', () => {
    const r = run([landing(1, 1, 2, 'carry'), landing(2, 1, 2, 'park')], [shell(1, 1, 2, true, 1), shell(2, 1, 2, false, 8)]);
    expect(r.barEvidence.spanDays).toBe(7);
    expect(r.barEvidence.meetsBar).toBe(true);
  });
  it('zero pairs never meets it', () => {
    expect(run([], []).barEvidence.meetsBar).toBe(false);
  });
  it('an unpaired landing carry blocks it', () => {
    const { l, s } = agreeing(20);
    l.push(landing(900, 1, 2, 'carry'));
    const r = run(l, s);
    expect(r.unsafe).toBe(1);
    expect(r.barEvidence.meetsBar).toBe(false);
  });
  it('an unsafe disagreement blocks it, a safe one does not', () => {
    const { l, s } = agreeing(20);
    l.push(landing(901, 1, 2, 'park'));
    s.push(shell(901, 1, 2, true));
    expect(run(l, s).barEvidence.meetsBar).toBe(true);
    l.push(landing(902, 1, 2, 'carry'));
    s.push(shell(902, 1, 2, false));
    expect(run(l, s).barEvidence.meetsBar).toBe(false);
  });
  it('unpaired landing parks and shell-only rows do not block it', () => {
    const { l, s } = agreeing(20);
    l.push(landing(903, 1, 2, 'park'));
    s.push(shell(904, 1, 2, true));
    expect(run(l, s).barEvidence.meetsBar).toBe(true);
  });
  it.each([['unknownLines'], ['secretShapedLines'], ['anomalyCount']])('nonzero %s blocks it', (field) => {
    const { l, s } = agreeing(20);
    expect(run(l, s, { ...HEALTH, [field]: 1 }).barEvidence.meetsBar).toBe(false);
  });
  it('pairs outside agree and safe-disagree do not widen the evidence', () => {
    const r = run([landing(1, 1, 2, 'carry')], [shell(1, 1, 2, false, 1), shell(2, 1, 2, true, 20)]);
    expect(r.barEvidence.distinctPullRequests).toBe(0);
    expect(r.barEvidence.spanDays).toBeNull();
  });
});

describe('invalid and hostile input', () => {
  const bad = [null, 'x', 7, {}, { ...landing(1, 1, 2, 'carry'), verdict: 'merge' }, { ...landing(1, 1, 2, 'carry'), newHeadOid: 'abc' },
    landing(0, 1, 2, 'carry'), landing(1.5, 1, 2, 'carry'), landing(-1, 1, 2, 'carry'), landing(1, 1, 2, 'carry', 'free text'),
    { ...landing(1, 1, 2, 'carry'), extra: 1 }];
  it.each(bad.map((b, i) => [i, b]))('counts bad landing item %i and blocks the bar', (_i, item) => {
    const { l, s } = agreeing(20);
    l.push(item);
    const r = run(l, s);
    expect(r.counts['invalid-item']).toBe(1);
    expect(r.barEvidence.meetsBar).toBe(false);
  });
  it('counts bad shell items', () => {
    const r = run([], [{ ...shell(1, 1, 2, true), atIso: 'yesterday' }, { ...shell(1, 1, 2, true), shellCarry: 'maybe' }]);
    expect(r.counts['invalid-item']).toBe(2);
  });
  it('counts an item with a getter as invalid, never running it', () => {
    let ran = false;
    const item = { pullRequest: 1, oldHeadOid: head(1), newHeadOid: head(2), reason: null };
    Object.defineProperty(item, 'verdict', { enumerable: true, get: () => { ran = true; return 'carry'; } });
    const r = run([item, landing(1, 1, 2, 'park')], []);
    expect(ran).toBe(false);
    expect(r.counts['invalid-item']).toBe(1);
  });
  it('refuses a list with a hole', () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(compareLandShadow({ landing: [landing(1, 1, 2, 'park'), , landing(2, 1, 2, 'park')], shell: [], parseHealth: HEALTH })).toEqual({ ok: false, reason: 'invalid-input' });
  });
  it('refuses non-arrays, proxies of bad lists and a missing or invalid parseHealth', () => {
    const refuse = (i: unknown) => compareLandShadow(i);
    expect(refuse(null)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(refuse({ landing: {}, shell: [], parseHealth: HEALTH })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(refuse({ landing: [], shell: [] })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(refuse({ landing: [], shell: [], parseHealth: null })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(refuse({ landing: [], shell: [], parseHealth: { ...HEALTH, unknownLines: -1 } })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(refuse({ landing: [], shell: [], parseHealth: { unknownLines: 0, secretShapedLines: 0 } })).toEqual({ ok: false, reason: 'invalid-input' });
    const trap = new Proxy([], { getPrototypeOf() { throw new Error('trap'); } });
    expect(refuse({ landing: trap, shell: [], parseHealth: HEALTH })).toEqual({ ok: false, reason: 'invalid-input' });
  });
  it('refuses an over-cap list as invalid input without reading any element', () => {
    let touched = false;
    const big = new Array(LAND_SHADOW_MAX_ITEMS + 1);
    Object.defineProperty(big, '0', { get: () => { touched = true; return 1; } });
    expect(compareLandShadow({ landing: big, shell: [], parseHealth: HEALTH })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(compareLandShadow({ landing: new Array(2 ** 32 - 1), shell: [], parseHealth: HEALTH })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(touched).toBe(false);
  });
  it('runs no get trap of a Proxy list: zero reads, only the plain data its descriptors report is used', () => {
    let reads = 0;
    const proxy = new Proxy([landing(1, 1, 2, 'carry')], { get() { reads += 1; return undefined; } });
    const r = compareLandShadow({ landing: proxy, shell: [], parseHealth: HEALTH });
    expect(reads).toBe(0);
    expect(r.ok && r.counts['unpaired-landing-carry']).toBe(1);
    const throwing = new Proxy([], { get() { reads += 1; throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } });
    expect(compareLandShadow({ landing: throwing, shell: [], parseHealth: HEALTH })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(reads).toBe(0);
  });
  it('polluting keys are invalid items', () => {
    const polluted = JSON.parse('{"__proto__":{"x":1},"pullRequest":1}') as unknown;
    expect(run([polluted], []).counts['invalid-item']).toBe(1);
  });
});

describe('report hygiene', () => {
  it('carries only ids, counts and codes', () => {
    const r = run([landing(1, 1, 2, 'carry')], [shell(1, 1, 2, true)]);
    expect(Object.keys(r).sort()).toEqual(['barEvidence', 'counts', 'ok', 'pairs', 'reasonCounts', 'truncated', 'unparsed', 'unsafe', 'unsafeKeys']);
  });
  it('caps and sorts unsafeKeys', () => {
    const l = Array.from({ length: 60 }, (_, i) => landing(i + 1, 1, 2, 'carry'));
    const r = run(l, []);
    expect(r.unsafe).toBe(60);
    expect(r.unsafeKeys).toHaveLength(50);
    expect(r.truncated).toBe(true);
  });
});

describe('with the real parser and extractor on synthetic events', () => {
  it('pairs shell decisions through parseShellTrainEvents', () => {
    const lines = [
      JSON.stringify({ at: '2030-01-01T10:00:00Z', kind: 'intent', outcome: 'update-branch', pr: 41, headOid: head(1), detail: '' }),
      JSON.stringify({ at: '2030-01-01T10:01:00Z', kind: 'result', outcome: 'updated', pr: 41, headOid: head(2), detail: 'premerge carried (success)' }),
      JSON.stringify({ at: '2030-01-01T10:02:00Z', kind: 'intent', outcome: 'update-branch', pr: 42, headOid: head(3), detail: '' }),
      JSON.stringify({ at: '2030-01-01T10:03:00Z', kind: 'result', outcome: 'updated', pr: 42, headOid: head(4), detail: 'not carried: x' }),
      'not json',
    ];
    const parsed = parseShellTrainEvents(lines);
    if (!parsed.ok) throw new Error('parse');
    const facts = extractShadowShellFacts(parsed.events);
    if (!facts.ok) throw new Error('facts');
    const r = run(
      [landing(41, 1, 2, 'carry'), landing(42, 3, 4, 'carry')],
      facts.facts.carryDecisions as unknown[],
      { unknownLines: parsed.unknownLines.length, secretShapedLines: parsed.secretShapedLines, anomalyCount: facts.facts.anomalies.length },
    );
    expect(r.counts['agree-carry']).toBe(1);
    expect(r.counts['unsafe-disagree']).toBe(1);
    expect(r.unparsed.unknownLines).toBe(1);
  });
});
