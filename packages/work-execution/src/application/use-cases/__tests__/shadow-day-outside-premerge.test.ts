// CUTMEAS-7: tests for the outside premerge facts reader, exercised directly.
import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey, laneRunPremergeKey } from '../../../domain/lane-run-keys.js';
import {
  createShadowRunConformanceContext,
  evaluateRunS6WithContext,
  type ShadowConformanceJournalEntry,
  type ShadowConformanceRun,
  type ShadowShellHeadMove,
  type ShadowShellMerge,
} from '../../../domain/shadow-day-conformance.js';
import type { ReadForgeMergeRequest, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import { addOutsidePremerge, type OutsidePremergeDeps, type OutsidePremergeInput } from '../shadow-day/outside-premerge.js';

const DAY = '2026-11-16';
const MERGE_AT = `${DAY}T10:00:00.000Z`;
const POSTED_AT = `${DAY}T09:59:00.000Z`;
const LATE_POSTED_AT = `${DAY}T10:01:00.000Z`;
const NOW = '2026-11-17T12:00:00.000Z';
const DEADLINE = '2026-11-17T12:05:00.000Z';
const REPOSITORY = { owner: 'octo', repo: 'train' };
const POSTER = 'fleet-bot';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const HEAD_C = 'c'.repeat(40);
const UNREAD = { status: 'unknown', reason: 'premerge-status-unread' } as const;
const DEADLINE_EXCEEDED = { status: 'unknown', reason: 'deadline-exceeded' } as const;

function runId(n: number): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let rest = n;
  let id = '0';
  for (let i = 0; i < 25; i += 1) { id += alphabet[rest % alphabet.length]; rest = Math.floor(rest / alphabet.length); }
  return `run-${id}`;
}

function gateEntry(id: string, headOid: string): ShadowConformanceJournalEntry {
  const built = buildLaneRunStepKey({
    runId: id, round: 1, step: 'gate', seatIndex: 0,
    attemptOrdinal: null, head12: headOid.slice(0, 12), retry: null,
  });
  if (!built.ok) throw new Error(built.error);
  return { kind: 'result', key: built.key, recordedAtIso: `${DAY}T08:00:00.000Z`, outcome: 'completed', reasonCode: 'gate-passed', state: null };
}

function premergeEntry(id: string, headOid: string, atIso: string): ShadowConformanceJournalEntry {
  const built = laneRunPremergeKey(id, 1, headOid.slice(0, 12));
  if (!built.ok) throw new Error(built.error);
  return { kind: 'result', key: built.key, recordedAtIso: atIso, outcome: 'completed', reasonCode: 'premerge-success', state: null };
}

interface RunInit {
  readonly id: number;
  readonly pr: number;
  readonly tier: 1 | 2;
  readonly headOid?: string;
  /** `'pass'` or `'fail'` adds a `pre-merge` receipt; `null` omits it. */
  readonly premergeReceipt?: 'pass' | 'fail' | null;
  readonly gate?: boolean;
  readonly premergeAtIso?: string | null;
}

function makeRun(init: RunInit): ShadowConformanceRun {
  const id = runId(init.id);
  const headOid = init.headOid ?? HEAD_A;
  const receipt = init.premergeReceipt === undefined ? 'pass' : init.premergeReceipt;
  const receipts: { kind: 'code-review' | 'pre-merge'; result: 'pass' | 'fail' }[] = [{ kind: 'code-review', result: 'pass' }];
  if (receipt !== null) receipts.push({ kind: 'pre-merge', result: receipt });
  const journal: ShadowConformanceJournalEntry[] = init.gate === false ? [] : [gateEntry(id, headOid)];
  if (init.premergeAtIso !== undefined && init.premergeAtIso !== null) {
    journal.push(premergeEntry(id, headOid, init.premergeAtIso));
  }
  return { runId: id, tier: init.tier, pullRequest: init.pr, headOid, reviewReceipts: receipts, journal };
}

const makeMerge = (pr: number, headOid: string, atIso = MERGE_AT): ShadowShellMerge => ({ pullRequest: pr, headOid, atIso });

function makeInput(overrides: Partial<OutsidePremergeInput> = {}): OutsidePremergeInput {
  return { day: DAY, repository: REPOSITORY, runs: [], merges: [], headMoves: [], headMovesIncompleteFor: [], deadlineIso: DEADLINE, ...overrides };
}

function okAnswer(overrides: Partial<Extract<ReadForgeMergeResult, { outcome: 'ok' }>> = {}): ReadForgeMergeResult {
  return {
    outcome: 'ok', prState: 'merged', liveHeadSha: HEAD_A, mergeState: 'clean', unresolvedThreads: 0,
    contexts: [{ name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: POSTED_AT }],
    ...overrides,
  };
}

function greenAnswer(atIso = POSTED_AT, headOid = HEAD_A): ReadForgeMergeResult {
  return okAnswer({ liveHeadSha: headOid, contexts: [{ name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: atIso }] });
}

function makeForge(
  answerFor: (request: ReadForgeMergeRequest, index: number) => unknown | Promise<unknown>,
  nowIso: () => string = () => NOW,
): { requests: ReadForgeMergeRequest[]; deps: OutsidePremergeDeps } {
  const requests: ReadForgeMergeRequest[] = [];
  return {
    requests,
    deps: {
      forge: { readForgeMerge: async (request) => { requests.push(request); return answerFor(request, requests.length - 1) as ReadForgeMergeResult; } },
      posterLogin: POSTER,
      nowIso,
    },
  };
}

const EXPECTED_REQUEST = (pr: number, headSha: string, nowIso = NOW): ReadForgeMergeRequest => ({
  repository: REPOSITORY, pullRequestNumber: pr, headSha, requiredContexts: ['premerge'],
  posterLogin: POSTER, nowIso, deadlineIso: DEADLINE,
});

describe('addOutsidePremerge', () => {
  it('a status posted outside the run lets a tier 2 run conform', async () => {
    const run = makeRun({ id: 1, pr: 10, tier: 2, premergeReceipt: null });
    const merge = makeMerge(10, HEAD_A);
    const forge = makeForge(() => greenAnswer());
    const result = await addOutsidePremerge(forge.deps, makeInput({ runs: [run], merges: [merge] }));
    const fact = { headOid: HEAD_A, atIso: POSTED_AT };
    expect(result).toEqual({ status: 'ok', runs: [{ ...run, outsidePremerge: fact }] });
    expect(forge.requests).toEqual([EXPECTED_REQUEST(10, HEAD_A)]);
    const context = createShadowRunConformanceContext(DAY, [], []);
    expect(context).not.toBeNull();
    if (context !== null) {
      expect(evaluateRunS6WithContext(result.status === 'ok' ? result.runs[0]! : run, merge, context)).toEqual({ kind: 'conforming' });
      expect(evaluateRunS6WithContext(run, merge, context)).toEqual({ kind: 'nonconforming', code: 'pre-merge-missing' });
    }
  });

  it('asks only for runs that need the status', async () => {
    const cases: readonly { readonly name: string; readonly run: ShadowConformanceRun; readonly merges: readonly ShadowShellMerge[] }[] = [
      { name: 'a run that conforms', run: makeRun({ id: 1, pr: 10, tier: 2, premergeAtIso: POSTED_AT }), merges: [makeMerge(10, HEAD_A)] },
      { name: 'a run with a missing gate', run: makeRun({ id: 2, pr: 10, tier: 2, premergeReceipt: null, gate: false }), merges: [makeMerge(10, HEAD_A)] },
      { name: 'a run with a failed pre-merge receipt', run: makeRun({ id: 3, pr: 10, tier: 2, premergeReceipt: 'fail' }), merges: [makeMerge(10, HEAD_A)] },
      { name: 'a pull request with two merges', run: makeRun({ id: 4, pr: 10, tier: 2, premergeReceipt: null }), merges: [makeMerge(10, HEAD_A), makeMerge(10, HEAD_B, `${DAY}T11:00:00.000Z`)] },
      { name: 'a merge outside the D-2..D window', run: makeRun({ id: 5, pr: 10, tier: 2, premergeReceipt: null }), merges: [makeMerge(10, HEAD_A, '2026-11-13T23:59:59.000Z')] },
    ];
    for (const testCase of cases) {
      const forge = makeForge(() => greenAnswer());
      expect(await addOutsidePremerge(forge.deps, makeInput({ runs: [testCase.run], merges: testCase.merges })), testCase.name)
        .toEqual({ status: 'ok', runs: [testCase.run] });
      expect(forge.requests, testCase.name).toEqual([]);
    }
    const tier1 = makeRun({ id: 6, pr: 10, tier: 1, premergeReceipt: null });
    const tier2 = makeRun({ id: 7, pr: 11, tier: 2, premergeReceipt: null, headOid: HEAD_B });
    const forge = makeForge((request) => greenAnswer(POSTED_AT, request.headSha));
    const result = await addOutsidePremerge(forge.deps, makeInput({ runs: [tier1, tier2], merges: [makeMerge(10, HEAD_A), makeMerge(11, HEAD_B)] }));
    expect(forge.requests).toEqual([EXPECTED_REQUEST(10, HEAD_A), EXPECTED_REQUEST(11, HEAD_B)]);
    expect(result).toEqual({
      status: 'ok',
      runs: [
        { ...tier1, outsidePremerge: { headOid: HEAD_A, atIso: POSTED_AT } },
        { ...tier2, outsidePremerge: { headOid: HEAD_B, atIso: POSTED_AT } },
      ],
    });
  });

  it('asks once for the same pull request and head', async () => {
    const first = makeRun({ id: 1, pr: 10, tier: 2, premergeReceipt: null });
    const second = makeRun({ id: 2, pr: 10, tier: 2, premergeReceipt: null });
    const third = makeRun({ id: 3, pr: 11, tier: 2, premergeReceipt: null, headOid: HEAD_B });
    const forge = makeForge((request) => greenAnswer(POSTED_AT, request.headSha));
    const result = await addOutsidePremerge(forge.deps, makeInput({
      runs: [first, second, third], merges: [makeMerge(10, HEAD_A), makeMerge(11, HEAD_B)],
    }));
    expect(forge.requests).toEqual([EXPECTED_REQUEST(10, HEAD_A), EXPECTED_REQUEST(11, HEAD_B)]);
    expect(result).toEqual({ status: 'ok', runs: [
      { ...first, outsidePremerge: { headOid: HEAD_A, atIso: POSTED_AT } },
      { ...second, outsidePremerge: { headOid: HEAD_A, atIso: POSTED_AT } },
      { ...third, outsidePremerge: { headOid: HEAD_B, atIso: POSTED_AT } },
    ] });
  });

  it('uses no part of the answers when one is missing', async () => {
    const runs = [
      makeRun({ id: 1, pr: 10, tier: 2, premergeReceipt: null }),
      makeRun({ id: 2, pr: 11, tier: 2, premergeReceipt: null, headOid: HEAD_B }),
      makeRun({ id: 3, pr: 12, tier: 2, premergeReceipt: null, headOid: HEAD_C }),
    ];
    const input = makeInput({ runs, merges: [makeMerge(10, HEAD_A), makeMerge(11, HEAD_B), makeMerge(12, HEAD_C)] });
    const forge = makeForge((_r, index) => (index === 1 ? { outcome: 'unavailable', code: 'forge-error', reason: 'failed' } : greenAnswer()));
    expect(await addOutsidePremerge(forge.deps, input)).toEqual(UNREAD);
    expect(forge.requests).toEqual([EXPECTED_REQUEST(10, HEAD_A), EXPECTED_REQUEST(11, HEAD_B)]);
    const budget = makeForge((_r, index) => (index === 1 ? { outcome: 'budget-exhausted' } : greenAnswer()));
    expect(await addOutsidePremerge(budget.deps, input)).toEqual(DEADLINE_EXCEEDED);
    expect(budget.requests).toEqual([EXPECTED_REQUEST(10, HEAD_A), EXPECTED_REQUEST(11, HEAD_B)]);
  });

  it('stops asking when the time is used up', async () => {
    const input = makeInput({
      runs: [
        makeRun({ id: 1, pr: 10, tier: 2, premergeReceipt: null }),
        makeRun({ id: 2, pr: 11, tier: 2, premergeReceipt: null, headOid: HEAD_B }),
        makeRun({ id: 3, pr: 12, tier: 2, premergeReceipt: null, headOid: HEAD_C }),
      ],
      merges: [makeMerge(10, HEAD_A), makeMerge(11, HEAD_B), makeMerge(12, HEAD_C)],
    });
    let clock = NOW;
    const beforeSecond = makeForge((_r, index) => { if (index === 0) clock = DEADLINE; return greenAnswer(); }, () => clock);
    expect(await addOutsidePremerge(beforeSecond.deps, input)).toEqual(DEADLINE_EXCEEDED);
    expect(beforeSecond.requests).toEqual([EXPECTED_REQUEST(10, HEAD_A, NOW)]);
    let clockDuring = NOW;
    const duringSecond = makeForge((_r, index) => {
      if (index === 1) { clockDuring = DEADLINE; return { outcome: 'budget-exhausted' }; }
      return greenAnswer();
    }, () => clockDuring);
    expect(await addOutsidePremerge(duringSecond.deps, input)).toEqual(DEADLINE_EXCEEDED);
    expect(duringSecond.requests).toEqual([EXPECTED_REQUEST(10, HEAD_A, NOW), EXPECTED_REQUEST(11, HEAD_B, NOW)]);
  });

  it('tells no status from an unread one', async () => {
    const run = makeRun({ id: 1, pr: 10, tier: 2, premergeReceipt: null });
    const merge = makeMerge(10, HEAD_A);
    const fact = { headOid: HEAD_A, atIso: POSTED_AT };
    const ctx = { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: POSTED_AT };
    const rows: readonly [string, unknown, unknown][] = [
      ['green before the merge', greenAnswer(), { status: 'ok', runs: [{ ...run, outsidePremerge: fact }] }],
      ['green with a case-insensitive poster login', okAnswer({ contexts: [{ ...ctx, creatorLogin: POSTER.toUpperCase() }] }), { status: 'ok', runs: [{ ...run, outsidePremerge: fact }] }],
      ['green without a readable time', okAnswer({ contexts: [{ ...ctx, createdAtIso: null }] }), UNREAD],
      ['isGreen true from another login', okAnswer({ contexts: [{ ...ctx, creatorLogin: 'other-login' }] }), { status: 'ok', runs: [run] }],
      ['isGreen true with a non-SUCCESS state', okAnswer({ contexts: [{ ...ctx, state: 'PENDING', isGreen: true }] }), UNREAD],
      ['isGreen false', okAnswer({ contexts: [{ ...ctx, state: 'FAILURE', isGreen: false }] }), { status: 'ok', runs: [run] }],
      ['isGreen false from another login', okAnswer({ contexts: [{ ...ctx, state: 'FAILURE', isGreen: false, creatorLogin: 'other-login' }] }), { status: 'ok', runs: [run] }],
      ['a missing creatorLogin', okAnswer({ contexts: [{ ...ctx, creatorLogin: null }] }), { status: 'ok', runs: [run] }],
      ['SUCCESS by the poster with isGreen false', okAnswer({ contexts: [{ ...ctx, isGreen: false }] }), UNREAD],
      ['a PENDING status by the poster', okAnswer({ contexts: [{ ...ctx, state: 'PENDING', isGreen: false }] }), UNREAD],
      ['an IN_PROGRESS status by the poster', okAnswer({ contexts: [{ ...ctx, state: 'IN_PROGRESS', isGreen: false }] }), UNREAD],
      ['a PENDING status by another login', okAnswer({ contexts: [{ ...ctx, state: 'PENDING', isGreen: false, creatorLogin: 'other-login' }] }), { status: 'ok', runs: [run] }],
      ['prState open', okAnswer({ prState: 'open' }), UNREAD],
      ['prState closed', okAnswer({ prState: 'closed' }), UNREAD],
      ['another live head', okAnswer({ liveHeadSha: HEAD_B }), UNREAD],
      ['no context', okAnswer({ contexts: [] }), UNREAD],
      ['two contexts', okAnswer({ contexts: [ctx, { ...ctx, name: 'gate' }] }), UNREAD],
      ['a different context name', okAnswer({ contexts: [{ ...ctx, name: 'gate' }] }), UNREAD],
      ['not-found', { outcome: 'not-found' }, UNREAD],
      ['unavailable', { outcome: 'unavailable', code: 'forge-error', reason: 'failed' }, UNREAD],
      ['budget-exhausted', { outcome: 'budget-exhausted' }, DEADLINE_EXCEEDED],
      ['a throwing port', () => { throw new Error('forge failed'); }, UNREAD],
      ['a Proxy reporting plain data without running its get trap',
        new Proxy(greenAnswer(), { get(_t, property) { if (property === 'then') return undefined; throw new Error('get trap ran'); } }),
        { status: 'ok', runs: [{ ...run, outsidePremerge: fact }] }],
    ];
    for (const [name, answer, expected] of rows) {
      const forge = makeForge(() => (typeof answer === 'function' ? (answer as () => unknown)() : answer));
      expect(await addOutsidePremerge(forge.deps, makeInput({ runs: [run], merges: [merge] })), name).toEqual(expected);
      expect(forge.requests, name).toEqual([EXPECTED_REQUEST(10, HEAD_A)]);
    }
    const late = makeForge(() => okAnswer({ contexts: [{ ...ctx, createdAtIso: LATE_POSTED_AT }] }));
    expect(await addOutsidePremerge(late.deps, makeInput({ runs: [run], merges: [merge] }))).toEqual({
      status: 'ok', runs: [{ ...run, outsidePremerge: { headOid: HEAD_A, atIso: LATE_POSTED_AT } }],
    });
    // Run head A, merged head B, green status only on A: asked for B, no fact.
    const moved = makeRun({ id: 2, pr: 10, tier: 2, premergeReceipt: null, headOid: HEAD_A });
    const headMoves: readonly ShadowShellHeadMove[] = [
      { pullRequest: 10, fromHeadOid: HEAD_A, toHeadOid: HEAD_B, atIso: `${DAY}T09:00:00.000Z` },
    ];
    const otherHead = makeForge(() => greenAnswer(POSTED_AT, HEAD_A));
    expect(await addOutsidePremerge(otherHead.deps, makeInput({ runs: [moved], merges: [makeMerge(10, HEAD_B)], headMoves }))).toEqual(UNREAD);
    expect(otherHead.requests).toEqual([EXPECTED_REQUEST(10, HEAD_B)]);
  });

  it('answers unknown for a malformed answer of the forge', async () => {
    const input = makeInput({
      runs: [makeRun({ id: 1, pr: 10, tier: 2, premergeReceipt: null })],
      merges: [makeMerge(10, HEAD_A)],
    });
    const ctx = { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: POSTED_AT };
    let getterCalls = 0;
    const throwingGetter = { ...greenAnswer() };
    Object.defineProperty(throwingGetter, 'outcome', { enumerable: true, get() { getterCalls += 1; throw new Error('getter ran'); } });
    const lyingLength = [ctx];
    Object.defineProperty(lyingLength, 'length', { value: 1_000_000_000 });
    const withKey = (target: Record<string, unknown>, onContext: boolean, key: string): ReadForgeMergeResult => {
      const record = Object.create(null) as Record<string, unknown>;
      Object.assign(record, target);
      Object.defineProperty(record, key, { value: 'polluted', enumerable: true });
      return (onContext ? okAnswer({ contexts: [record as never] }) : record) as ReadForgeMergeResult;
    };
    const huge = Object.create(null) as Record<string, unknown>;
    Object.assign(huge, greenAnswer());
    for (let index = 0; index < 5_000; index += 1) huge[`extra-${index}`] = index;
    Object.defineProperty(huge, 'last', { enumerable: true, get() { getterCalls += 1; throw new Error('getter ran'); } });

    const cases: readonly [string, unknown][] = [
      ['null answer', null],
      ['undefined answer', undefined],
      ['non-iterable contexts', okAnswer({ contexts: { length: 1, 0: ctx } as never })],
      ['sparse contexts', okAnswer({ contexts: new Array<unknown>(1) as never })],
      ['array-like contexts with a lying length', okAnswer({ contexts: lyingLength as never })],
      ['number as liveHeadSha', okAnswer({ liveHeadSha: 42 as never })],
      ['number as createdAtIso', okAnswer({ contexts: [{ ...ctx, createdAtIso: 42 as never }] })],
      ['text as isGreen', okAnswer({ contexts: [{ ...ctx, isGreen: 'true' as never }] })],
      ['number as state', okAnswer({ contexts: [{ ...ctx, state: 42 as never }] })],
      ['number as creatorLogin', okAnswer({ contexts: [{ ...ctx, creatorLogin: 42 as never }] })],
      ['throwing getter', throwingGetter],
      ['throwing Proxy', new Proxy(greenAnswer(), { ownKeys() { throw new Error('ownKeys ran'); } })],
      ['own __proto__ key on the answer', withKey(greenAnswer(), false, '__proto__')],
      ['own constructor key on the answer', withKey(greenAnswer(), false, 'constructor')],
      ['own prototype key on the answer', withKey(greenAnswer(), false, 'prototype')],
      ['own __proto__ key on a context', withKey(ctx, true, '__proto__')],
      ['own constructor key on a context', withKey(ctx, true, 'constructor')],
      ['own prototype key on a context', withKey(ctx, true, 'prototype')],
      ['more than 100 contexts', okAnswer({ contexts: Array.from({ length: 101 }, () => ctx) })],
      ['5,000 own keys with a throwing getter on the answer', huge],
    ];
    for (const [name, answer] of cases) {
      const forge = makeForge(() => answer);
      expect(await addOutsidePremerge(forge.deps, input), name).toEqual(UNREAD);
      expect(forge.requests, name).toEqual([EXPECTED_REQUEST(10, HEAD_A)]);
    }
    expect(getterCalls).toBe(0);
  });
});
