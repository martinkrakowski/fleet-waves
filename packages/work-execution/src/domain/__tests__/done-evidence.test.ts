import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { judgeDoneEvidence } from '../done-evidence.js';
import type { DoneEvidenceCandidate, DoneEvidenceInput } from '../done-evidence.js';

const judge = (input: unknown) => judgeDoneEvidence(input, types.isProxy);

function candidate(over: Partial<DoneEvidenceCandidate> = {}): DoneEvidenceCandidate {
  return {
    number: 7,
    state: 'merged',
    isCrossRepository: false,
    mergeCommitSha: 'a'.repeat(40),
    baseRef: 'main',
    headRef: 'helper/demo-fix',
    mergedAtIso: '2026-12-02T00:00:00Z',
    files: ['src/a/one.ts', 'docs/b.md'],
    ...over,
  };
}

function facts(over: Partial<DoneEvidenceInput> = {}, order: Partial<DoneEvidenceInput['workOrder']> = {}): DoneEvidenceInput {
  return {
    workOrder: {
      laneId: 'lane-demo',
      state: 'active',
      baseBranch: 'main',
      ownedPaths: ['src/a', 'docs/b.md'],
      hasMergeEvidence: false,
      createdAtIso: '2026-12-01T00:00:00Z',
      ...order,
    },
    candidates: [candidate()],
    boundNumbers: [],
    claimedNumbers: [],
    ...over,
  };
}

const judgeOne = (over: Partial<DoneEvidenceCandidate>) => judge(facts({ candidates: [candidate(over)] }));

const covered = { verdict: 'done-evidence', reason: 'covered' };
const partial = { verdict: 'needs-owner', reason: 'partial-change' };
const notDone = { verdict: 'ready', reason: 'not-done' };
const invalid = { verdict: 'unknown', reason: 'invalid-input' };

describe('judgeDoneEvidence', () => {
  it('a merged change that covers the owned paths is done', () => {
    expect(judge(facts())).toEqual(covered);
  });

  it('a partial change is not done', () => {
    expect(judgeOne({ files: ['src/a/one.ts'] })).toEqual(partial);
  });

  it('a change outside the owned paths is not done', () => {
    expect(judgeOne({ files: ['src/a/one.ts', 'docs/b.md', 'other.ts'] })).toEqual(partial);
    expect(judgeOne({ files: ['src/ab.ts', 'docs/b.md'] })).toEqual(partial);
    expect(judgeOne({ files: ['src/a/../../other.ts', 'docs/b.md'] })).toEqual(partial);
  });

  it.each([
    ['an open pull request', { state: 'open' }],
    ['a fork head', { isCrossRepository: true }],
    ['a missing merge commit', { mergeCommitSha: null }],
    ['an empty merge commit', { mergeCommitSha: '' }],
    ['another base branch', { baseRef: 'staging' }],
    ['an empty file list', { files: [] }],
    ['a head without the lane token', { headRef: 'helper/demolition' }],
  ])('%s does not count', (_label, over) => {
    expect(judgeOne(over)).toEqual(notDone);
  });

  it('a bound number counts without the lane token', () => {
    const input = facts({ candidates: [candidate({ headRef: 'other' })], boundNumbers: [7] });
    expect(judge(input)).toEqual(covered);
  });

  it('strips the lane prefix whatever its case', () => {
    expect(judge(facts({}, { laneId: 'Lane-Demo' }))).toEqual(covered);
  });

  it('an empty lane token matches no head', () => {
    expect(judge(facts({ candidates: [candidate({ headRef: 'a--b' })] }, { laneId: 'lane-' }))).toEqual(notDone);
  });

  it('two full matches return needs-owner', () => {
    const input = facts({ candidates: [candidate(), candidate({ number: 8 })] });
    expect(judge(input)).toEqual({ verdict: 'needs-owner', reason: 'several-matches' });
  });

  it('one full match beside a partial one needs the owner', () => {
    const input = facts({ candidates: [candidate({ number: 8, files: ['src/a/x'] }), candidate()] });
    expect(judge(input)).toEqual(partial);
  });

  it.each<[string, Partial<DoneEvidenceCandidate>]>([
    ['covering', {}],
    ['partial', { files: ['src/a/x'] }],
  ])('one full match beside a claimed %s one needs the owner', (_label, over) => {
    const input = facts({ candidates: [candidate({ ...over, number: 8 }), candidate()], claimedNumbers: [8] });
    expect(judge(input)).toEqual({ verdict: 'needs-owner', reason: 'claimed-elsewhere' });
  });

  it('a partial change carried by its own run and by another needs the owner', () => {
    const input = facts({ candidates: [candidate({ files: ['src/a/x'] })], boundNumbers: [7], claimedNumbers: [7] });
    expect(judge(input)).toEqual({ verdict: 'needs-owner', reason: 'claimed-elsewhere' });
  });

  it.each<[string, string[], string[], object]>([
    ['a folder owned with a trailing slash holds its files', ['src/a//'], ['src/a/x', 'src/a/y/z'], covered],
    ['a folder owned with a trailing slash does not hold a file of its name', ['src/a/'], ['src/a'], partial],
    ['a path owned both ways is one path', ['src/a', 'src/a/'], ['src/a'], covered],
    ['nested owned paths are each reached', ['src', 'src/a/b'], ['src/a/b/c'], covered],
    ['a nested owned path left untouched is partial', ['src', 'src/a/b'], ['src/a/x'], partial],
  ])('%s', (_label, ownedPaths, files, expected) => {
    expect(judge(facts({ candidates: [candidate({ files })] }, { ownedPaths }))).toEqual(expected);
  });

  it('matches very deep paths without rebuilding each prefix', () => {
    const deep = 'a/'.repeat(2000);
    const files = Array.from({ length: 3000 }, (_, i) => `${deep}${i}`);
    const started = Date.now();
    expect(judge(facts({ candidates: [candidate({ files })] }, { ownedPaths: ['a'] }))).toEqual(covered);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  const early = '2026-11-30T23:59:59Z';
  const beforeRegistration = { verdict: 'needs-owner', reason: 'merged-before-registration' };

  it('an unbound cover merged before registration needs the owner', () => {
    expect(judgeOne({ mergedAtIso: early })).toEqual(beforeRegistration);
  });

  it('an earlier unbound cover beside a later one needs the owner', () => {
    const input = facts({ candidates: [candidate({ number: 8, mergedAtIso: early }), candidate()] });
    expect(judge(input)).toEqual(beforeRegistration);
  });

  it('a cover carried by its own run counts although merged before registration', () => {
    expect(judge(facts({ candidates: [candidate({ mergedAtIso: early })], boundNumbers: [7] }))).toEqual(covered);
  });

  it('a cover merged at the registration instant counts', () => {
    expect(judgeOne({ mergedAtIso: '2026-12-01T00:00:00Z' })).toEqual(covered);
  });

  it.each([
    ['merge time', facts({ candidates: [candidate({ mergedAtIso: 'soon' })] })],
    ['missing merge time', facts({ candidates: [candidate({ mergedAtIso: null })] })],
    ['registration time', facts({}, { createdAtIso: 'then' })],
  ])('an unreadable %s is unknown', (_label, input) => {
    expect(judge(input)).toEqual({ verdict: 'unknown', reason: 'evidence-unreadable' });
  });

  it('a covering change claimed by another work order needs the owner', () => {
    const input = facts({ claimedNumbers: [7] });
    expect(judge(input)).toEqual({ verdict: 'needs-owner', reason: 'claimed-elsewhere' });
  });

  it('a partial change claimed by another work order is left out', () => {
    const input = facts({ candidates: [candidate({ files: ['src/a/x'] })], claimedNumbers: [7] });
    expect(judge(input)).toEqual(notDone);
  });

  it('no merged change returns ready', () => {
    expect(judge(facts({ candidates: [] }))).toEqual(notDone);
  });

  it.each([
    ['merged state', { state: 'merged' }],
    ['merge evidence', { hasMergeEvidence: true }],
  ])('a stored %s without a confirming read is not done', (_label, order) => {
    expect(judge(facts({ candidates: [] }, order))).toEqual({ verdict: 'needs-owner', reason: 'record-without-forge' });
  });

  it('a work order with no owned paths is not done', () => {
    expect(judge(facts({}, { ownedPaths: [] }))).toEqual({ verdict: 'needs-owner', reason: 'no-owned-paths' });
  });

  it.each<[string, () => unknown]>([
    ['null', () => null],
    ['undefined', () => undefined],
    ['an unknown key', () => ({ ...facts(), extra: 1 })],
    ['a constructor key', () => ({ ...facts(), constructor: 1 })],
    ['a prototype key on a candidate', () => facts({ candidates: [{ ...candidate(), prototype: 1 } as DoneEvidenceCandidate] })],
    ['a __proto__ key', () => JSON.parse(`{"__proto__":{},${JSON.stringify(facts()).slice(1)}`) as unknown],
    ['a missing key', () => Object.fromEntries(Object.entries(facts()).filter(([key]) => key !== 'claimedNumbers'))],
    ['a number for a string', () => facts({}, { laneId: 1 as unknown as string })],
    ['a string for a number', () => facts({ boundNumbers: ['7'] as unknown as number[] })],
    ['a non-iterable list', () => facts({ candidates: 3 as unknown as [] })],
    ['an array-like list', () => facts({ boundNumbers: { length: 1e9 } as unknown as number[] })],
    ['a sparse list', () => facts({ boundNumbers: new Array<number>(1) })],
    ['a Proxy', () => new Proxy(facts(), {})],
    ['a throwing getter', () => Object.defineProperty({ ...facts() }, 'candidates', {
      enumerable: true,
      get: () => { throw new Error('read'); },
    })],
    ['an empty owned path', () => facts({}, { ownedPaths: ['src/a', ''] })],
    ['an absolute owned path', () => facts({}, { ownedPaths: ['/src/a'] })],
    ['too many candidates', () => facts({ candidates: Array.from({ length: 501 }, () => candidate()) })],
    ['too many files', () => facts({ candidates: [candidate({ files: new Array<string>(3001).fill('src/a/x') })] })],
  ])('refuses %s as invalid input', (_label, build) => {
    expect(judge(build())).toEqual(invalid);
  });
});
