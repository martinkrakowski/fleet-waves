import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey, laneRunPremergeKey } from '../../../domain/lane-run-keys.js';
import {
  createShadowRunConformanceContext,
  evaluateRunS6WithContext,
  type ShadowConformanceJournalEntry,
  type ShadowConformanceRun,
  type ShadowShellMerge,
} from '../../../domain/shadow-day-conformance.js';
import type { ReadForgeMergeRequest, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import { addOutsidePremerge, type OutsidePremergeInput } from '../shadow-day/outside-premerge.js';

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
const UNREAD = { status: 'unknown', reason: 'premerge-status-unread' };
const DEADLINE_EXCEEDED = { status: 'unknown', reason: 'deadline-exceeded' };
const UNAVAILABLE = { outcome: 'unavailable', code: 'forge-error', reason: 'failed' };

function keyOf(built: { readonly ok: true; readonly key: string } | { readonly ok: false; readonly error: string }): string {
  if (!built.ok) throw new Error(built.error);
  return built.key;
}
const passed = (key: string, reasonCode: string, recordedAtIso: string): ShadowConformanceJournalEntry =>
  ({ kind: 'result', key, recordedAtIso, outcome: 'completed', reasonCode, state: null });

interface RunInit {
  readonly tier?: 1 | 2;
  readonly headOid?: string;
  readonly preMerge?: 'pass' | 'fail';
  readonly gate?: false;
  readonly premergeAtIso?: string;
}
/** A run that passed its gate and its review; without `init` it lacks only the premerge status. */
function makeRun(pullRequest: number, init: RunInit = {}): ShadowConformanceRun {
  const { tier = 2, headOid = HEAD_A, preMerge, gate, premergeAtIso } = init;
  const runId = `run-0${String(pullRequest).padStart(25, '0')}`;
  const head12 = headOid.slice(0, 12);
  const gateKey = keyOf(buildLaneRunStepKey({ runId, round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12, retry: null }));
  return {
    runId, tier, pullRequest, headOid,
    reviewReceipts: [{ kind: 'code-review', result: 'pass' }, ...(preMerge === undefined ? [] : [{ kind: 'pre-merge', result: preMerge } as const])],
    journal: [
      ...(gate === false ? [] : [passed(gateKey, 'gate-passed', `${DAY}T08:00:00.000Z`)]),
      ...(premergeAtIso === undefined ? [] : [passed(keyOf(laneRunPremergeKey(runId, 1, head12)), 'premerge-success', premergeAtIso)]),
    ],
  };
}
const mergeOf = (pullRequest: number, headOid = HEAD_A, atIso = MERGE_AT): ShadowShellMerge => ({ pullRequest, headOid, atIso });
const inputOf = (
  runs: readonly ShadowConformanceRun[], merges: readonly ShadowShellMerge[], headMoves: OutsidePremergeInput['headMoves'] = [],
): OutsidePremergeInput => ({ day: DAY, repository: REPOSITORY, runs, merges, headMoves, headMovesIncompleteFor: [], deadlineIso: DEADLINE });
const THREE = inputOf(
  [makeRun(10), makeRun(11, { headOid: HEAD_B }), makeRun(12, { headOid: HEAD_C })],
  [mergeOf(10), mergeOf(11, HEAD_B), mergeOf(12, HEAD_C)],
);

const GREEN = { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: POSTED_AT };
const MISSING = { name: 'premerge', state: 'missing', isGreen: false, creatorLogin: null, createdAtIso: null };
const answerOf = (context: unknown = GREEN, over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ outcome: 'ok', prState: 'merged', liveHeadSha: HEAD_A, mergeState: 'clean', unresolvedThreads: 0, contexts: [context], ...over });

type Answer = (request: ReadForgeMergeRequest, index: number) => unknown;
async function ask(input: OutsidePremergeInput, answer: Answer, nowIso: () => string = () => NOW) {
  const requests: ReadForgeMergeRequest[] = [];
  const readForgeMerge = async (request: ReadForgeMergeRequest): Promise<ReadForgeMergeResult> => {
    requests.push(request);
    return answer(request, requests.length - 1) as ReadForgeMergeResult;
  };
  const result = await addOutsidePremerge({ forge: { readForgeMerge }, posterLogin: POSTER, nowIso }, input);
  return { result, requests };
}
const greenFor: Answer = (request) => answerOf(GREEN, { liveHeadSha: request.headSha });
const requestOf = (pullRequestNumber: number, headSha = HEAD_A): ReadForgeMergeRequest => ({
  repository: REPOSITORY, pullRequestNumber, headSha, requiredContexts: ['premerge'], posterLogin: POSTER, nowIso: NOW, deadlineIso: DEADLINE,
});
const withFact = (run: ShadowConformanceRun, headOid = HEAD_A, atIso = POSTED_AT): ShadowConformanceRun => ({ ...run, outsidePremerge: { headOid, atIso } });

describe('addOutsidePremerge', () => {
  it('a status posted outside the run lets a tier 2 run conform', async () => {
    const run = makeRun(10);
    const { result, requests } = await ask(inputOf([run], [mergeOf(10)]), greenFor);
    expect(result).toEqual({ status: 'ok', runs: [withFact(run)] });
    expect(requests).toEqual([requestOf(10)]);
    const context = createShadowRunConformanceContext(DAY, [], []);
    if (context === null || result.status !== 'ok') throw new Error('no context or no runs');
    expect(evaluateRunS6WithContext(run, mergeOf(10), context)).toEqual({ kind: 'nonconforming', code: 'pre-merge-missing' });
    expect(result.runs.map((given) => evaluateRunS6WithContext(given, mergeOf(10), context))).toEqual([{ kind: 'conforming' }]);
  });

  it('asks only for runs that need the status', async () => {
    const unasked: readonly [string, ShadowConformanceRun, readonly ShadowShellMerge[]][] = [
      ['a run that conforms', makeRun(10, { preMerge: 'pass', premergeAtIso: POSTED_AT }), [mergeOf(10)]],
      ['a missing gate', makeRun(10, { gate: false }), [mergeOf(10)]],
      ['a failed pre-merge receipt', makeRun(10, { preMerge: 'fail' }), [mergeOf(10)]],
      ['two merges', makeRun(10), [mergeOf(10, HEAD_B, `${DAY}T09:00:00.000Z`), mergeOf(10)]],
      ['a merge before the window', makeRun(10), [mergeOf(10, HEAD_A, '2026-11-13T23:59:59.000Z')]],
      ['a merge after the window', makeRun(10), [mergeOf(10, HEAD_A, '2026-11-17T00:00:00.000Z')]],
    ];
    for (const [name, run, merges] of unasked) {
      expect(await ask(inputOf([run], merges), greenFor), name).toEqual({ result: { status: 'ok', runs: [run] }, requests: [] });
    }
    const tier1 = makeRun(10, { tier: 1 });
    const tier2 = makeRun(11, { headOid: HEAD_B, preMerge: 'pass' });
    expect(await ask(inputOf([tier1, tier2], [mergeOf(10), mergeOf(11, HEAD_B)]), greenFor)).toEqual({
      result: { status: 'ok', runs: [withFact(tier1), withFact(tier2, HEAD_B)] }, requests: [requestOf(10), requestOf(11, HEAD_B)],
    });
  });

  it('asks once for the same pull request and head', async () => {
    const [first, other] = [makeRun(10), makeRun(11, { headOid: HEAD_B })];
    const second = { ...first, runId: makeRun(99).runId };
    expect(await ask(inputOf([first, other, second], [mergeOf(10), mergeOf(11, HEAD_B)]), greenFor)).toEqual({
      result: { status: 'ok', runs: [withFact(first), withFact(other, HEAD_B), withFact(second)] },
      requests: [requestOf(10), requestOf(11, HEAD_B)],
    });
  });

  it('uses no part of the answers when one is missing', async () => {
    for (const [answer, result] of [[UNAVAILABLE, UNREAD], [{ outcome: 'budget-exhausted' }, DEADLINE_EXCEEDED]]) {
      expect(await ask(THREE, (request, index) => (index === 1 ? answer : greenFor(request, index))))
        .toEqual({ result, requests: [requestOf(10), requestOf(11, HEAD_B)] });
    }
  });

  it('stops asking when the time is used up', async () => {
    let now = NOW;
    const answer: Answer = (request, index) => { now = DEADLINE; return greenFor(request, index); };
    expect(await ask(THREE, answer, () => now)).toEqual({ result: DEADLINE_EXCEEDED, requests: [requestOf(10)] });
    expect(await ask(THREE, greenFor, () => DEADLINE)).toEqual({ result: DEADLINE_EXCEEDED, requests: [] });
  });

  it('tells no status from an unread one', async () => {
    const run = makeRun(10);
    const given = { status: 'ok', runs: [withFact(run)] };
    const unchanged = { status: 'ok', runs: [run] };
    const other = { creatorLogin: 'other-login' };
    const rows: readonly [string, unknown, unknown][] = [
      ['green by the poster', answerOf(), given],
      ['green by the poster in other letters', answerOf({ ...GREEN, creatorLogin: 'Fleet-Bot' }), given],
      ['green by the poster after the merge', answerOf({ ...GREEN, createdAtIso: LATE_POSTED_AT }), { status: 'ok', runs: [withFact(run, HEAD_A, LATE_POSTED_AT)] }],
      ['nobody posted a status', answerOf(MISSING), unchanged],
      // Only the newest status is in the answer: each of these may hide an earlier green one.
      ['success by another login', answerOf({ ...GREEN, ...other, isGreen: false }), UNREAD],
      ['success by another login, called green', answerOf({ ...GREEN, ...other }), UNREAD],
      ['failed by another login', answerOf({ ...GREEN, ...other, state: 'FAILURE', isGreen: false }), UNREAD],
      ['success by two logins', answerOf({ ...GREEN, creatorLogin: null, isGreen: false }), UNREAD],
      ['pending by the poster', answerOf({ ...GREEN, state: 'PENDING', isGreen: false }), UNREAD],
      ['failed by the poster', answerOf({ ...GREEN, state: 'FAILURE', isGreen: false }), UNREAD],
      // These contradict themselves.
      ['failed, yet green', answerOf({ ...GREEN, state: 'FAILURE' }), UNREAD],
      ['success by the poster, yet not green', answerOf({ ...GREEN, isGreen: false }), UNREAD],
      ['missing, yet green', answerOf({ ...MISSING, isGreen: true }), UNREAD],
      ['missing, yet with a creator', answerOf({ ...MISSING, creatorLogin: POSTER }), UNREAD],
      ['missing, yet with a time', answerOf({ ...MISSING, createdAtIso: POSTED_AT }), UNREAD],
      ['green without a time', answerOf({ ...GREEN, createdAtIso: null }), UNREAD],
      ['green with a time without a zone', answerOf({ ...GREEN, createdAtIso: `${DAY}T09:59:00` }), UNREAD],
      ['an open pull request', answerOf(GREEN, { prState: 'open' }), UNREAD],
      ['a closed pull request', answerOf(GREEN, { prState: 'closed' }), UNREAD],
      ['another head', answerOf(GREEN, { liveHeadSha: HEAD_B }), UNREAD],
      ['no context', answerOf(GREEN, { contexts: [] }), UNREAD],
      ['two contexts', answerOf(GREEN, { contexts: [GREEN, GREEN] }), UNREAD],
      ['another context', answerOf({ ...GREEN, name: 'gate' }), UNREAD],
      ['not-found', { outcome: 'not-found' }, UNREAD],
      ['unavailable', UNAVAILABLE, UNREAD],
      ['budget-exhausted', { outcome: 'budget-exhausted' }, DEADLINE_EXCEEDED],
    ];
    for (const [name, answer, result] of rows) {
      expect(await ask(inputOf([run], [mergeOf(10)]), () => answer), name).toEqual({ result, requests: [requestOf(10)] });
    }
    expect(await ask(inputOf([run], [mergeOf(10)]), () => { throw new Error('forge failed'); })).toEqual({ result: UNREAD, requests: [requestOf(10)] });
    // The run has head A and head B was merged: B is asked for, and a green status on A gives nothing.
    const moved = inputOf([run], [mergeOf(10, HEAD_B)], [{ pullRequest: 10, fromHeadOid: HEAD_A, toHeadOid: HEAD_B, atIso: `${DAY}T09:00:00.000Z` }]);
    const onlyOnA: Answer = (request) => answerOf(request.headSha === HEAD_A ? GREEN : MISSING, { liveHeadSha: request.headSha });
    expect(await ask(moved, onlyOnA)).toEqual({ result: unchanged, requests: [requestOf(10, HEAD_B)] });
  });

  it('answers unknown for a malformed answer of the forge', async () => {
    let getterCalls = 0;
    const withGetter = (target: object, key: string): object =>
      Object.defineProperty(target, key, { enumerable: true, get() { getterCalls += 1; throw new Error('getter ran'); } });
    const withKey = (target: object, key: string): object => Object.defineProperty({ ...target }, key, { value: 'x', enumerable: true });
    const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`extra-${index}`, index]));
    const rows: readonly [string, unknown][] = [
      ['null', null],
      ['undefined', undefined],
      ['contexts that are no array', answerOf(GREEN, { contexts: 7 })],
      ['contexts with a hole', answerOf(GREEN, { contexts: new Array<unknown>(1) })],
      ['an array-like object with an enormous length', answerOf(GREEN, { contexts: { length: 1_000_000_000, 0: GREEN } })],
      ['an array with an enormous length', answerOf(GREEN, { contexts: Object.assign([GREEN], { length: 1_000_000_000 }) })],
      ['more than 100 contexts', answerOf(GREEN, { contexts: Array.from({ length: 101 }, () => GREEN) })],
      ['a number as liveHeadSha', answerOf(GREEN, { liveHeadSha: 42 })],
      ['a number as createdAtIso', answerOf({ ...GREEN, createdAtIso: 42 })],
      ['a number as createdAtIso of a missing status', answerOf({ ...MISSING, createdAtIso: 42 })],
      ['a text as isGreen', answerOf({ ...GREEN, isGreen: 'true' })],
      ['a text as isGreen of a missing status', answerOf({ ...MISSING, isGreen: 'false' })],
      ['a number as state', answerOf({ ...GREEN, state: 42 })],
      ['a number as creatorLogin', answerOf({ ...GREEN, creatorLogin: 42 })],
      ['a throwing getter on the answer', withGetter(answerOf(), 'outcome')],
      ['a throwing getter on a context', answerOf(withGetter({ ...GREEN }, 'state'))],
      ['5,000 more keys and a throwing getter', withGetter({ ...answerOf(), ...many }, 'last')],
      ['a Proxy that throws', new Proxy(answerOf(), { ownKeys() { throw new Error('ownKeys ran'); } })],
      ...['__proto__', 'constructor', 'prototype'].flatMap((key): [string, unknown][] => [
        [`${key} on the answer`, withKey(answerOf(), key)],
        [`${key} on a context`, answerOf(withKey(GREEN, key))],
      ]),
    ];
    const run = makeRun(10);
    for (const [name, answer] of rows) {
      expect(await ask(inputOf([run], [mergeOf(10)]), () => answer), name).toEqual({ result: UNREAD, requests: [requestOf(10)] });
    }
    expect(getterCalls).toBe(0);
    // A Proxy that reports plain data gives the result of that data; only `await` itself reads `then`.
    const plain = new Proxy(answerOf(), { get(_target, key) { if (key === 'then') return undefined; throw new Error('get trap ran'); } });
    expect((await ask(inputOf([run], [mergeOf(10)]), () => plain)).result).toEqual({ status: 'ok', runs: [withFact(run)] });
  });
});
