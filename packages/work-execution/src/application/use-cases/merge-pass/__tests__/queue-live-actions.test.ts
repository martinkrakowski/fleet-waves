import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION, type LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import { MERGE_QUEUE_ENTRY_VERSION, type MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../../domain/merge-queue-decider.js';
import type { MergePassEntryReport } from '../../../ports/in/RunMergePassPort.in-port.js';
import type { MergeForgeActionRequest } from '../../../ports/out/MergeForgeActionPort.out-port.js';
import {
  executeQueueLiveAction, type MergeActionFollowUp, type QueueLiveActionDependencies, type QueueLiveActionInput, type QueueLiveActionResult,
} from '../queue-live-actions.js';

type Kind = 'merge-pr' | 'update-branch' | 'post-status';
type Decision = QueueLiveActionInput['decision'];
type Changes = { entry?: Partial<MergeQueueEntryRecord>; decision?: Partial<Decision>; shadow?: boolean; deadline?: number; policy?: Partial<MergeRepoPolicy> };
const HEAD = 'a'.repeat(40), OTHER = 'b'.repeat(40), REPOSITORY = { owner: 'fleet', repo: 'example' };
/** Minutes after the first pass as an ISO time. */
const at = (minutes: number): string => new Date(Date.parse('2026-12-28T12:00:00.000Z') + minutes * 60_000).toISOString();
const keyOf = (kind: Kind, retry = 0): string => `merge/0123456789ab/42/${HEAD.slice(0, 12)}/${kind}${retry === 0 ? '' : `/r${retry}`}`;
const KEY = keyOf('merge-pr');
const actionOf = (kind: Kind): Partial<Decision> => ({ action: kind === 'post-status' ? 'premerge-carry' : kind, receiptHeadOid: HEAD });
const ENTRY: MergeQueueEntryRecord = {
  version: MERGE_QUEUE_ENTRY_VERSION, entryId: '01JB00000000000000000000AA', repository: REPOSITORY, repoDigest: '0123456789ab', pullRequest: 42,
  headOid: HEAD, state: 'ready', reason: null, attempt: 0, notBeforeIso: null, enqueuedAtIso: at(-60), enqueuedBy: 'cli', supersedes: null,
  runId: null, attemptId: null, workOrderId: null, tier: 2, verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1',
  premergeReceiptHeadOid: null, veto: null, mergeCommitOid: null, mergedAtIso: null, revision: 1,
};
const MARKED: MergeQueueEntryRecord = { ...ENTRY, state: 'merging', revision: 2 };
const RELEASED: MergeQueueEntryRecord = { ...ENTRY, revision: 3 };
const pull = (changes: object = {}) => ({ outcome: 'found', pullRequest: {
  number: 42, state: 'open', mergeState: 'clean', headSha: HEAD, headRef: 'feature/one', baseRef: 'main', isCrossRepository: false,
  headRepositoryOwner: 'fleet', mergedAtIso: null, closedAtIso: null, mergeCommitSha: null, ...changes,
} });
const granted = (changes: object = {}) => ({ outcome: 'issued', requestId: 'request-1', grantId: 'grant-1', decisionRevision: 'policy:merge@rev-1', cancelledGrantIds: [], ...changes });
const forgeRead = (changes: object = {}) => ({ outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'clean', contexts: [], unresolvedThreads: 0, ...changes });
const refusal = (refusalKind: string, reason = 'text of the forge') => ({ outcome: 'refused', refusalKind, reason });
const switched = (revision: number) => ({ status: 'ok', record: { state: 'switched', revision } });
const FAULT = new Error('port failed');

/** Every port logs its call in `events`; a test changes the answers in `a`, and an `Error` there is thrown. */
function harness(answers: Record<string, unknown> = {}) {
  const a: Record<string, unknown> = {
    record: switched(3), stop: { status: 'stopped', revision: 3 }, halt: { state: 'clear', record: null }, pr: pull(), grant: granted(),
    forge: { outcome: 'executed', headSha: HEAD }, read: forgeRead(), mark: { outcome: 'marked', entry: MARKED },
    release: { outcome: 'marked', entry: RELEASED }, identity: true, now: at(0), ...answers,
  };
  const events: string[] = [], writes: MergeForgeActionRequest[] = [], grants: unknown[] = [], kinds: unknown[] = [], released: unknown[] = [];
  const after: { mark?: () => void; intent?: () => void } = {};
  const journal = new LaneRunJournalAdapter();
  let ids = 0;
  const now = (name: string): never => {
    const answer = a[name];
    if (answer instanceof Error) throw answer;
    return (typeof answer === 'function' ? answer() : answer) as never;
  };
  const port = (name: string) => async (): Promise<never> => { events.push(name); return now(name); };
  const mintId = () => `01JB${String(ids += 1).padStart(22, '0')}`;
  const deps = {
    mergeGrant: { issueMergeGrant: async (request: unknown) => { grants.push(request); return port('grant')(); } },
    forgePrRead: { readPullRequest: port('pr') },
    forgeAction: { performMergeForgeAction: async (request: MergeForgeActionRequest) => { writes.push(request); return port('forge')(); } },
    forgeRead: { readForgeMerge: port('read') },
    journal: {
      append: async (row: LaneRunJournalEntryRecord) => { events.push(row.kind); const done = await journal.append(row); if (row.kind === 'intent') after.intent?.(); return done; },
      listForKey: async (key: string) => { events.push('list'); return typeof a.list === 'function' ? a.list(key) : journal.listForKey(key); },
      listForRun: async () => [],
    },
    halt: { read: port('halt') }, readCutoverRecord: port('record'), shellStop: { read: port('stop') }, identityConfigured: (kind: Kind) => { kinds.push(kind); return now('identity'); },
    markMerging: async () => { const answer = await port('mark')(); after.mark?.(); return answer; },
    releaseMerging: async (entry: unknown) => { released.push(entry); return port('release')(); },
    mintId, nowIso: () => now('now'),
  } as unknown as QueueLiveActionDependencies;
  const run = (changes: Changes = {}, used = deps) => executeQueueLiveAction(used, {
    request: {
      repository: REPOSITORY, repoDigest: '0123456789ab', projectId: 'example', deadlineIso: at(changes.deadline ?? 60),
      policy: { policyRevision: 'rev-1', shadow: changes.shadow ?? false, updateBranch: true, veto: { mode: 'off' }, ...changes.policy },
    },
    entry: { ...ENTRY, ...changes.entry },
    decision: { kind: 'act', action: 'merge-pr', execution: 'live', shadowReason: null, expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null, ...changes.decision },
  }, types.isProxy);
  const seed = async (key: string, minutes: number, outcome: LaneRunJournalEntryRecord['outcome'] = null, reasonCode: string | null = null, sent = true) => {
    for (const row of pairOf(key, minutes, outcome, reasonCode, sent, mintId)) expect(await journal.append(row)).toMatchObject({ outcome: 'appended' });
  };
  const rows = async (key: string) => (await journal.listForKey(key)).map((row) => row.outcome === null ? row.kind : [row.outcome, row.reasonCode]);
  return { a, after, deps, events, grants, journal, kinds, released, rows, run, seed, writes };
}
/** One intent, and its result when an outcome is given. */
function pairOf(key: string, minutes: number, outcome: LaneRunJournalEntryRecord['outcome'], reasonCode: string | null, sent: boolean, mintId: () => string): LaneRunJournalEntryRecord[] {
  const intent: LaneRunJournalEntryRecord = {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION, entryId: mintId(), kind: 'intent', key, runId: null, recordedAtIso: at(minutes), mode: null,
    expectedRevision: null, mintedId: sent ? mintId() : null, outcome: null, reasonCode: null, detail: null, grantId: null, state: null,
  };
  return outcome === null ? [intent] : [intent, { ...intent, entryId: mintId(), kind: 'result', mintedId: null, outcome, reasonCode }];
}
function answer(decision: MergePassEntryReport['decision'], reasonCode: string, journalKey: string | null = null, followUp: MergeActionFollowUp = 'none', entry = ENTRY): QueueLiveActionResult {
  return { kind: 'report', report: { entryId: ENTRY.entryId, head12: HEAD.slice(0, 12), decision, reasonCode, journalKey }, followUp, entry };
}

const INVALID = { kind: 'report', report: { entryId: '', head12: '', decision: 'no-action', reasonCode: 'invalid-request', journalKey: null }, followUp: 'none', entry: null };

describe('queue live actions', () => {
  it('acts once with the exact head and the grant', async () => {
    const h = harness();
    expect(await h.run()).toEqual(answer('recorded', 'merge-pr', KEY, 'none', MARKED));
    expect(h.events).toEqual([
      'record', 'stop', 'halt', 'list', 'list', 'pr', 'grant', 'list', 'halt', 'intent', 'halt', 'mark', 'halt', 'record', 'stop', 'forge', 'result',
    ]);
    const shared = { repository: REPOSITORY, pullRequestNumber: 42, expectedHeadSha: HEAD, deadlineIso: at(60) };
    expect(h.grants).toEqual([{ ...shared, kind: 'attempt-less', forgeKind: 'merge-pr', projectId: 'example', settingRevision: 'rev-1' }]);
    expect(h.writes).toEqual([{ ...shared, kind: 'merge-pr', actionId: expect.any(String), branchName: 'feature/one' }]);
    expect((await h.journal.listForKey(KEY)).map((row) => row.grantId)).toEqual([null, 'grant-1']);
    expect(await h.run()).toEqual(answer('no-action', 'already-settled'));
    expect(h.writes).toHaveLength(1);
  });

  it.each([['a throw', FAULT], ['an ambiguous answer', { outcome: 'ambiguous', reason: 'time limit' }]])(
    'a lost answer is settled by reading the forge, never by a second write (%s)', async (_name, forge) => {
      const h = harness({ forge });
      expect(await h.run()).toEqual(answer('no-action', 'forge-ambiguous', KEY, 'none', MARKED));
      Object.assign(h.a, { now: at(1), pr: pull({ state: 'merged' }) });
      expect(await h.run()).toEqual(answer('no-action', 'pr-unreadable'));
      Object.assign(h.a, { pr: pull(), read: forgeRead({ prState: 'merged' }) });
      expect(await h.run()).toEqual(answer('recorded', 'merged', KEY));
      expect(await h.rows(KEY)).toEqual(['intent', ['ambiguous', 'forge-ambiguous'], ['reconciled', 'merged']]);
      expect([h.writes.length, h.released.length]).toEqual([1, 0]);
    });

  it.each(['other', 'a-new-kind'])('takes the next key five minutes after a passing fault (%s)', async (kind) => {
    const h = harness({ forge: refusal(kind) });
    expect(await h.run()).toEqual(answer('no-action', 'forge-ambiguous', KEY, 'none', MARKED));
    expect(h.released).toEqual([]);
    h.a.now = at(1);
    expect(await h.run()).toEqual(answer('recorded', 'absent', KEY, 'again'));
    Object.assign(h.a, { now: at(5.9), forge: { outcome: 'executed', headSha: HEAD } });
    expect(await h.run()).toEqual(answer('no-action', 'retry-backoff'));
    expect(h.writes).toHaveLength(1);
    h.a.now = at(6);
    expect(await h.run()).toEqual(answer('recorded', 'merge-pr', keyOf('merge-pr', 1), 'none', MARKED));
    expect(h.writes).toHaveLength(2);
  });

  it('a clear no of the forge never settles the head', async () => {
    for (const kind of ['merge-pr', 'update-branch'] as const) {
      for (const [refused, followUp] of [['conflict', 'conflict'], ['protection', 'again'], ['permission', 'hold']] as const) {
        const h = harness({ forge: refusal(refused) });
        const marks = kind === 'merge-pr';
        expect(await h.run({ decision: actionOf(kind) })).toEqual(answer('no-action', `forge-${refused}`, keyOf(kind), followUp, marks ? RELEASED : ENTRY));
        expect(await h.rows(keyOf(kind))).toEqual(['intent', ['not-started', `forge-${refused}`]]);
        expect(h.released).toEqual(marks ? [MARKED] : []);
        Object.assign(h.a, { now: at(5), forge: { outcome: 'executed', headSha: HEAD } });
        expect(await h.run({ decision: actionOf(kind) })).toMatchObject({ report: { decision: 'recorded', journalKey: keyOf(kind, 1) } });
        expect(h.writes).toHaveLength(2);
      }
    }
    for (const release of [FAULT, { outcome: 'refused' }]) {
      expect(await harness({ forge: refusal('permission'), release }).run()).toEqual(answer('no-action', 'forge-permission', KEY, 'none', MARKED));
    }
  });

  it('asks for a hold when the retries are used up', async () => {
    const h = harness();
    for (let retry = 0; retry <= 9; retry += 1) await h.seed(keyOf('merge-pr', retry), -60 + retry * 5, 'not-started', 'absent');
    expect(await h.run()).toEqual(answer('no-action', 'retries-exhausted', null, 'hold'));
    expect(h.events).not.toContain('forge');
  });

  it('never writes for a head other than the decided one', async () => {
    const decided = harness();
    expect(await decided.run({ decision: { expectedHeadOid: OTHER } })).toEqual(answer('no-action', 'head-mismatch'));
    const live = harness({ pr: pull({ headSha: OTHER }) });
    expect(await live.run()).toEqual(answer('no-action', 'head-mismatch'));
    expect([...decided.events, ...live.events]).not.toContain('intent');
    expect([...decided.writes, ...live.writes]).toEqual([]);
  });

  it('writes no intent for a pull request that is not the open one of the entry', async () => {
    const others = [{ state: 'closed' }, { number: 43 }, { isCrossRepository: true }, { headRepositoryOwner: 'someone' }, { baseRef: 'chain/x' }].map(pull);
    for (const pr of [...others, { outcome: 'not-found' }, new Proxy(pull(), {}), FAULT]) {
      const h = harness({ pr });
      expect(await h.run()).toEqual(answer('no-action', 'pr-unreadable'));
      expect(h.events.slice(-1)).toEqual(['pr']);
    }
  });

  it('a crash after the intent is reconciled before anything is written', async () => {
    const crashed = [
      [{ pr: pull({ state: 'closed' }) }, answer('no-action', 'pr-unreadable')],
      [{ read: forgeRead({ prState: 'merged' }) }, answer('recorded', 'merged', KEY)],
      [{}, answer('recorded', 'absent', KEY, 'again')],
    ] as const;
    for (const [answers, expected] of crashed) {
      const h = harness(answers);
      await h.seed(KEY, -1);
      expect(await h.run()).toEqual(expected);
      expect(h.events).not.toContain('forge');
    }
  });

  it('reads the forge for an earlier attempt before a new call', async () => {
    const unread = answer('no-action', 'earlier-attempt-unread'), done = answer('no-action', 'earlier-attempt-done');
    const premerge = (state: string) => forgeRead({ contexts: [{ name: 'premerge', state, isGreen: false, creatorLogin: null, createdAtIso: null }] });
    for (const kind of ['merge-pr', 'update-branch', 'post-status'] as const) {
      const retried = answer('recorded', kind, keyOf(kind, 1), 'none', kind === 'merge-pr' ? MARKED : ENTRY);
      const table: readonly (readonly [unknown, QueueLiveActionResult])[] = [
        [forgeRead({ prState: 'merged' }), done], [forgeRead({ prState: 'closed' }), done], [premerge('pending'), kind === 'post-status' ? done : retried],
        [forgeRead({ liveHeadSha: OTHER }), answer('no-action', 'head-mismatch')], [forgeRead(), retried], [premerge('missing'), retried],
        [{ outcome: 'not-found' }, unread], [{ outcome: 'unavailable', code: 'unknown', reason: 'x' }, unread], [FAULT, unread],
        [{ outcome: 'budget-exhausted' }, { kind: 'budget-exhausted' }],
      ];
      for (const [read, expected] of table) {
        const h = harness({ read });
        await h.seed(keyOf(kind), -6, 'dry-run', 'would-merge');
        expect(await h.run({ decision: actionOf(kind) })).toEqual(expected);
        expect(await h.rows(keyOf(kind))).toEqual(['intent', ['dry-run', 'would-merge']]);
        expect(h.writes).toHaveLength(expected === retried ? 1 : 0);
        expect(h.events.filter((name) => ['read', 'pr', 'grant', 'intent'].includes(name))).toEqual(expected === retried ? ['read', 'pr', 'grant', 'intent'] : ['read']);
        if (expected === unread) {
          h.a.read = forgeRead();
          expect(await h.run({ decision: actionOf(kind) })).toEqual(retried);
          expect(h.writes).toHaveLength(1);
        }
      }
    }
  });

  it.each([
    ['reads the owner again right before the write', 'record', switched(4), 'merge-owner-changed'],
    ['reads the stop mark again right before the write', 'stop', { status: 'running', revision: null }, 'merge-owner-changed'],
    ['reads the halt again after the mark', 'halt', { state: 'halted', record: null }, 'halted'],
  ])('%s', async (_title, name, changed, reason) => {
    for (const kind of ['merge-pr', 'update-branch'] as const) {
      const h = harness(), before = h.a[name], marks = kind === 'merge-pr';
      h.after[marks ? 'mark' : 'intent'] = () => { h.a[name] = changed; };
      expect(await h.run({ decision: actionOf(kind) })).toEqual(answer('no-action', reason, keyOf(kind), 'none', marks ? RELEASED : ENTRY));
      expect(h.writes).toEqual([]);
      expect(h.released).toEqual(marks ? [MARKED] : []);
      expect(await h.rows(keyOf(kind))).toEqual(['intent', ['not-started', reason]]);
      h.after.mark = h.after.intent = undefined;
      Object.assign(h.a, { [name]: before, now: at(5) });
      expect(await h.run({ decision: actionOf(kind) })).toMatchObject({ report: { decision: 'recorded', journalKey: keyOf(kind, 1) } });
      expect(h.writes).toHaveLength(1);
    }
  });

  it('a dropped entry is never merged', async () => {
    for (const mark of [{ outcome: 'refused' }, { outcome: 'marked', entry: {} }, FAULT]) {
      const h = harness({ mark });
      expect(await h.run()).toEqual(answer('no-action', 'entry-changed', KEY));
      expect([await h.rows(KEY), h.writes, h.released]).toEqual([['intent', ['not-started', 'entry-changed']], [], []]);
    }
  });

  it('refuses ports it cannot read', async () => {
    const h = harness();
    expect(await h.run({}, new Proxy(h.deps, {}))).toEqual(INVALID);
    for (const [name, port] of Object.entries(h.deps)) {
      expect(await h.run({}, { ...h.deps, [name]: new Proxy(port as object, {}) }), name).toEqual(INVALID);
      expect(await h.run({}, { ...h.deps, [name]: {} }), name).toEqual(INVALID);
    }
    expect(h.events).toEqual([]);
  });

  it('writes no intent without a matching grant', async () => {
    const refused = [{ outcome: 'refused', reason: 'used' }, { outcome: 'superseded' }, granted({ decisionRevision: 'policy:merge@rev-2' }), new Proxy(granted(), {}), FAULT];
    for (const grant of refused) {
      const h = harness({ grant });
      expect(await h.run()).toEqual(answer('no-action', 'grant-refused'));
      expect(h.events.slice(-1)).toEqual(['grant']);
    }
    const h = harness(), entry = { ...ENTRY, policyRevision: 'rev-0' };
    expect(await h.run({ entry })).toEqual(answer('no-action', 'record-mismatch', null, 'none', entry));
    expect(h.events).toEqual(['record', 'stop', 'halt']);
  });

  it('does nothing when the owner is unknown', async () => {
    for (const answers of [{ record: { status: 'unreadable' } }, { record: { status: 'unknown-version' } }, { record: FAULT }, { stop: { status: 'unreadable' } }, { stop: FAULT }]) {
      const h = harness(answers);
      expect(await h.run()).toEqual(answer('no-action', 'merge-owner-unknown'));
      expect(h.events.filter((name) => name !== 'record' && name !== 'stop')).toEqual([]);
    }
  });

  it('does nothing on a switched record without the matching stop', async () => {
    for (const stop of [{ status: 'running', revision: null }, { status: 'running', revision: 3 }, { status: 'stopping', revision: 3 }, { status: 'stopped', revision: 2 }, { status: 'stopped', revision: 4 }]) {
      const h = harness({ stop });
      expect(await h.run()).toEqual(answer('no-action', 'merge-owner-unknown'));
      expect(h.events).toEqual(['record', 'stop']);
    }
  });

  it('writes no intent without an identity for the action', async () => {
    for (const identity of [false, 'yes', FAULT]) {
      const h = harness({ identity });
      expect(await h.run()).toEqual(answer('no-action', 'merge-identity-missing'));
      expect(h.events).toEqual(['record', 'stop', 'halt']);
    }
  });

  it('asks for the identity of the decided kind of action', async () => {
    for (const kind of ['merge-pr', 'update-branch', 'post-status'] as const) {
      const h = harness();
      expect(await h.run({ decision: actionOf(kind) })).toMatchObject({ report: { decision: 'recorded', reasonCode: kind } });
      expect(h.kinds).toEqual([kind]);
    }
  });

  it('refuses a live decision that carries a shadow reason', async () => {
    const h = harness();
    expect(await h.run({ decision: { shadowReason: 'would-merge' } })).toEqual(INVALID);
    expect(h.events).toEqual([]);
  });

  it('does nothing while halted', async () => {
    const h = harness({ halt: { state: 'halted', record: null } });
    expect(await h.run()).toEqual(answer('no-action', 'halted'));
    expect(h.events).toEqual(['record', 'stop', 'halt']);
  });

  it('never acts on a journal it cannot explain', async () => {
    let ids = 0;
    const pair = (key: string, outcome: LaneRunJournalEntryRecord['outcome']) => pairOf(key, -30, outcome, null, true, () => `01JC${String(ids += 1).padStart(22, '0')}`);
    const retry = keyOf('merge-pr', 1), completed = pair(KEY, 'completed');
    const journals: Record<string, (key: string) => unknown> = {
      'a throw': () => { throw FAULT; },
      'no list': () => ({}),
      'a hole': () => new Array(1),
      'a row of another retry key': (key) => (key === KEY ? pair(retry, null) : []),
      'a row of another pull request': (key) => (key === KEY ? pair(KEY.replace('/42/', '/43/'), null) : []),
      'a result without its intent': (key) => (key === KEY ? completed.slice(1) : []),
      'an empty base key before a filled one': (key) => (key === retry ? pair(retry, null) : []),
      'a retry behind a completed key': (key) => new Map([[KEY, completed], [retry, pair(retry, null)]]).get(key) ?? [],
    };
    for (const [name, list] of Object.entries(journals)) {
      const h = harness({ list });
      expect(await h.run(), name).toEqual(answer('no-action', 'journal-unreadable'));
      expect(h.events.filter((event) => event !== 'list'), name).toEqual(['record', 'stop', 'halt']);
    }
    expect(await harness({ list: () => [] }).run()).toEqual(answer('recorded', 'merge-pr', KEY, 'none', MARKED));
  });

  it('posts the premerge status once with the fixed text', async () => {
    for (const [tier, description] of [[1, 'not required for tier 1'], [2, 'pre-merge receipt recorded']] as const) {
      const h = harness(), entry = { ...ENTRY, tier };
      expect(await h.run({ entry, decision: { ...actionOf('post-status'), receiptHeadOid: tier === 2 ? HEAD : null } })).toEqual(answer('recorded', 'post-status', keyOf('post-status'), 'none', entry));
      expect(h.writes).toEqual([{
        kind: 'post-status', actionId: expect.any(String), repository: REPOSITORY, pullRequestNumber: 42, branchName: 'feature/one', expectedHeadSha: HEAD,
        deadlineIso: at(60), status: { context: 'premerge', state: 'success', description },
      }]);
    }
  });

  it('posts no premerge status for tier 2 without a full receipt head', async () => {
    for (const receiptHeadOid of [null, HEAD.slice(0, 12)]) {
      const h = harness();
      expect(await h.run({ decision: { ...actionOf('post-status'), receiptHeadOid } })).toEqual(answer('no-action', 'record-mismatch'));
      expect(h.events).toEqual(['record', 'stop', 'halt']);
    }
  });

  it('stops without a write when the time is used up', async () => {
    const late = harness();
    expect([await late.run({ deadline: 0 }), late.events]).toEqual([{ kind: 'budget-exhausted' }, []]);
    for (const step of ['intent', 'mark'] as const) {
      const h = harness();
      h.after[step] = () => { h.a.now = at(60); };
      expect(await h.run()).toEqual({ kind: 'budget-exhausted' });
      expect(h.writes).toEqual([]);
      expect(h.events.includes('mark')).toBe(step === 'mark');
      expect(h.released).toEqual(step === 'mark' ? [MARKED] : []);
      expect(await h.rows(KEY)).toEqual(['intent', ['not-started', 'budget-exhausted']]);
    }
    const refused = harness({ forge: refusal('other', 'budget-exhausted') });
    expect([await refused.run(), refused.released]).toEqual([{ kind: 'budget-exhausted' }, [MARKED]]);
  });

  it('stays deferred and calls nothing', async () => {
    const shell = { record: { status: 'missing' } };
    for (const [answers, changes, events] of [[{}, { shadow: true }, []], [{}, { decision: { execution: 'shadow', shadowReason: 'would-merge' } }, []], [shell, {}, ['record', 'stop']]] as const) {
      const h = harness(answers);
      expect(await h.run(changes)).toEqual(answer('live-deferred', 'merge-pr'));
      expect(h.events).toEqual(events);
    }
  });

  it('a trial row does not block the first live action', async () => {
    const trial = harness();
    await trial.seed(KEY, -2, 'dry-run', 'would-merge', false);
    expect(await trial.run()).toEqual(answer('recorded', 'merge-pr', keyOf('merge-pr', 1), 'none', MARKED));
    expect(trial.writes).toHaveLength(1);
    expect(trial.events).not.toContain('read');
    const sent = harness();
    await sent.seed(KEY, -2, 'dry-run', 'would-merge');
    expect([await sent.run(), sent.writes]).toEqual([answer('no-action', 'retry-backoff'), []]);
  });

  it('acts under a policy that carries every key', async () => {
    const FULL_POLICY: Required<MergeRepoPolicy> = {
      policyRevision: 'rev-1',
      shadow: false,
      unattended: false,
      requiredContexts: ['gate', 'premerge'],
      premergePosterLogin: null,
      landAdoption: 'live',
      mergeRules: { identity: 'enforce', size: 'shadow', description: 'off', docs: 'off', 'base-overlap': 'off', checks: 'enforce' },
      updateBranch: true,
      updateGraceMinutes: 5,
      macosProcedure: null,
      maxAttempts: 3,
      checksGraceMinutes: { gate: 5, premerge: 20 },
      veto: { mode: 'off' },
    };
    const h = harness();
    expect(await h.run({ policy: FULL_POLICY })).toEqual(answer('recorded', 'merge-pr', KEY, 'none', MARKED));
    expect(h.writes).toHaveLength(1);
  });

  it('refuses a policy with an unknown key', async () => {
    const FULL_POLICY: Required<MergeRepoPolicy> = {
      policyRevision: 'rev-1',
      shadow: false,
      unattended: false,
      requiredContexts: ['gate', 'premerge'],
      premergePosterLogin: null,
      landAdoption: 'live',
      mergeRules: { identity: 'enforce', size: 'shadow', description: 'off', docs: 'off', 'base-overlap': 'off', checks: 'enforce' },
      updateBranch: true,
      updateGraceMinutes: 5,
      macosProcedure: null,
      maxAttempts: 3,
      checksGraceMinutes: { gate: 5, premerge: 20 },
      veto: { mode: 'off' },
    };
    const h = harness();
    expect(await h.run({ policy: { ...FULL_POLICY, unknownExtraKey: true } as unknown as Partial<MergeRepoPolicy> })).toEqual(INVALID);
    expect(h.events).toEqual([]);
  });
});
