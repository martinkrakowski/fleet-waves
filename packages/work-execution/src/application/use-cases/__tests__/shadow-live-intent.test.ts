// CUTLIVE-22: a live attempt's open intent is never settled by trial code.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LANE_RUN_JOURNAL_ENTRY_VERSION, type LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { LANE_RUN_ID_PATTERN } from '../../../domain/lane-run-records.js';
import { MERGE_QUEUE_ENTRY_VERSION, type MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { ForgeMergeReadPort, MergeContextSnapshot, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeForgeActionPort, MergeForgeActionRequest, MergeForgeActionResult } from '../../ports/out/MergeForgeActionPort.out-port.js';
import type { MergeVerificationPort } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type { DecideShadowMergeRequest } from '../../ports/in/DecideShadowMergePort.in-port.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import { DecideShadowMergeUseCase } from '../DecideShadowMergeUseCase.use-case.js';
import { performMergeLiveAction } from '../merge-pass/live-actions.js';
import type { MergeLiveActionDependencies, MergeLiveActionRequest } from '../merge-pass/live-actions.js';

const OWNER = 'fleet', REPO = 'v2', DIGEST = '0123456789ab', PR = 1;
const HEAD = '0123456789abcdef0123456789abcdef01234567', HEAD12 = '0123456789ab';
const ENTRY_ID = '01JB00000000000000000000AB', RUN_ID = 'run-01JB00000000000000000000AA';
const MERGE_KEY = `merge/${DIGEST}/${PR}/${HEAD12}/merge-pr`;
const ALREADY_KEY = `merge/${DIGEST}/${PR}/${HEAD12}/would-already-merged`;
const DROP_KEY = `merge/${DIGEST}/${PR}/${HEAD12}/would-drop`;
const LIVE_ID = '01JC00000000000000000000A1', RESULT_ID = '01JC00000000000000000000A2';
const NOW = '2026-11-01T12:00:00.000Z', LATER = '2026-11-01T12:10:00.000Z';
const DEADLINE = '2026-11-01T12:20:00.000Z', FUTURE = '2026-11-01T13:00:00.000Z', JUMPED = '2026-11-01T12:30:00.000Z';
const POSTER = 'premerge-bot', MERGED_AT = '2026-11-01T11:00:00.000Z', CREATED_AT = '2026-11-01T10:30:00.000Z';
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
type ShadowJournalPort = Pick<LaneRunJournalPort, 'append' | 'listForKey' | 'listForKeyPrefix'>;

function makeIds(prefix: string): () => string { let n = 0; return () => `${prefix}${String(++n).padStart(22, '0').slice(-22)}`; }
const seedId = makeIds('01JC'), useId = makeIds('01JB');

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION, entryId: ENTRY_ID, repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST, pullRequest: PR, headOid: HEAD, state: 'queued', reason: null, attempt: 0,
    notBeforeIso: null, enqueuedAtIso: '2026-11-01T10:00:00.000Z', enqueuedBy: 'conductor', supersedes: null,
    runId: RUN_ID, attemptId: null, workOrderId: null, tier: 0, verifiedHeadOid: HEAD, verifiedBy: 'contexts',
    policyRevision: null, premergeReceiptHeadOid: null, veto: null, mergeCommitOid: null, mergedAtIso: null,
    revision: 1, ...overrides,
  };
}
const makePolicy = (overrides: Record<string, unknown> = {}): MergeRepoPolicy => ({
  policyRevision: 'rev-1', shadow: true, unattended: true, updateBranch: false, premergePosterLogin: POSTER,
  macosProcedure: null, requiredContexts: ['gate', 'premerge'], veto: { mode: 'off' }, ...overrides,
} as MergeRepoPolicy);

function forgeReadResult(overrides: Record<string, unknown> = {}): ReadForgeMergeResult {
  const contexts: MergeContextSnapshot[] = [
    { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null, createdAtIso: CREATED_AT },
    { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: CREATED_AT },
  ];
  return { outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'clean', mergedAtIso: null, contexts, unresolvedThreads: 0, ...overrides } as ReadForgeMergeResult;
}
function countingForgeRead(result: ReadForgeMergeResult): ForgeMergeReadPort & { calls: number } {
  return { calls: 0, async readForgeMerge() { this.calls += 1; return result; }, isConfigured: () => true };
}
function countingForgeAction(): MergeForgeActionPort & { requests: MergeForgeActionRequest[] } {
  const requests: MergeForgeActionRequest[] = [];
  return {
    requests,
    async performMergeForgeAction(request): Promise<MergeForgeActionResult> { requests.push(request); return { outcome: 'executed', headSha: HEAD }; },
    async readMergeBranchHead(): Promise<never> { throw new Error('not used'); },
    isConfigured: () => true,
  };
}
const verificationFake = {
  async readVerification() { return { outcome: 'unknown', reasonCode: 'no-receipt' }; },
  async runVerification(): Promise<never> { throw new Error('runVerification must never be called'); },
} as unknown as MergeVerificationPort;
const haltFake: Pick<ConductorHaltPort, 'read'> = { async read() { return { state: 'clear', record: null }; } };
const queueFake = (records: readonly MergeQueueEntryRecord[]): Pick<MergeQueueRepositoryPort, 'listMergeEntries'> => ({ async listMergeEntries() { return records; } });
const newStore = (): LaneRunJournalAdapter => new LaneRunJournalAdapter({ verifyFence: async () => null });
interface RowFields {
  entryId?: string; recordedAtIso?: string; mintedId?: unknown; outcome?: LaneRunJournalEntryRecord['outcome'];
  reasonCode?: string | null; detail?: string | null; grantId?: string | null; linkedId?: string | null;
}
function journalRow(kind: 'intent' | 'result', key: string, fields: RowFields = {}): LaneRunJournalEntryRecord {
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION, entryId: fields.entryId ?? seedId(), kind, key, runId: RUN_ID,
    recordedAtIso: fields.recordedAtIso ?? NOW, mode: null, expectedRevision: null, mintedId: (fields.mintedId ?? null) as string | null,
    outcome: fields.outcome ?? null, reasonCode: fields.reasonCode ?? null, detail: fields.detail ?? null, grantId: fields.grantId ?? null,
    state: null, schemaVersion: 1, ...(fields.linkedId !== undefined ? { linkedId: fields.linkedId } : {}),
  };
}
const seed = async (store: LaneRunJournalAdapter, record: LaneRunJournalEntryRecord): Promise<void> => {
  expect((await store.append(record)).outcome).toBe('appended');
};
/** Compare whole rows while normalising only their minted ULID `entryId`. */
const rowsShape = (rows: readonly LaneRunJournalEntryRecord[]): Array<Record<string, unknown>> =>
  rows.map((row) => { expect(ULID.test(row.entryId)).toBe(true); return { ...row, entryId: 'ULID' }; });
const shapes = (...rows: LaneRunJournalEntryRecord[]): Array<Record<string, unknown>> => rows.map((row) => ({ ...row, entryId: 'ULID' }));

const baseRequest = { repository: { owner: OWNER, repo: REPO }, repoDigest: DIGEST, projectId: 'proj-1', policy: makePolicy(), deadlineIso: DEADLINE };
function makePass(journal: LaneRunJournalPort, forgeResult: ReadForgeMergeResult, nowIso: () => string = () => NOW) {
  return {
    useCase: new RunMergePassUseCase({
      isProxy: types.isProxy, queue: queueFake([makeEntry()]), forgeRead: countingForgeRead(forgeResult),
      verification: verificationFake, journal, halt: haltFake, newUlid: () => useId(), nowIso,
    }),
    request: { ...baseRequest } satisfies RunMergePassRequest,
  };
}
function makeDecide(journal: ShadowJournalPort, forgeResult: ReadForgeMergeResult, nowIso: () => string = () => NOW) {
  return {
    useCase: new DecideShadowMergeUseCase({
      isProxy: types.isProxy, forgeRead: countingForgeRead(forgeResult), verification: verificationFake,
      journal, halt: haltFake, queue: queueFake([makeEntry()]), newUlid: () => useId(), nowIso,
    }),
    request: { ...baseRequest, pullRequest: PR, headOid: HEAD, baseBranch: 'main' } satisfies DecideShadowMergeRequest,
  };
}
const makeLiveDeps = (
  journal: LaneRunJournalPort, forgeRead: ForgeMergeReadPort, forgeAction: MergeForgeActionPort, mintId: () => string,
): MergeLiveActionDependencies => ({ journal, forgeRead, forgeAction, mintId, halt: haltFake, isProxy: types.isProxy });
const makeLiveRequest = (nowIso: string): MergeLiveActionRequest => ({
  entry: makeEntry(), action: 'merge-pr', execution: 'live', shadowReason: null, expectedHeadOid: HEAD,
  branchName: 'feat/merge-pass', grantId: 'grant-example-1', status: null, nowIso, deadlineIso: FUTURE, retry: null,
});

/** Clock jumps past the deadline once the inner pass has appended an intent. */
function budgetEndingJournal(store: LaneRunJournalAdapter, badMintedId?: unknown) {
  let clock = NOW, appends = 0, intents = 0;
  const journal: ShadowJournalPort = {
    async append(entry) {
      appends += 1;
      const appended = await store.append(entry);
      if (appended.outcome === 'appended' && entry.kind === 'intent') { intents += 1; clock = JUMPED; }
      return appended;
    },
    async listForKey(key) {
      if (badMintedId !== undefined && key === MERGE_KEY && intents > 0) {
        return [journalRow('intent', MERGE_KEY, { mintedId: badMintedId })] as unknown as readonly LaneRunJournalEntryRecord[];
      }
      return store.listForKey(key);
    },
    listForKeyPrefix: (prefix) => store.listForKeyPrefix(prefix),
  };
  return { journal, appends: () => appends, nowIso: () => clock };
}

describe('shadow passes and open live merge intents', () => {
  it('a live attempt cut short is settled only by reading the forge', async () => {
    const variants: Array<{
      label: string; forge: ReadForgeMergeResult; outcome: LaneRunJournalEntryRecord['outcome'];
      reasonCode: string | null; returned: unknown;
    }> = [
      { label: 'merged', forge: forgeReadResult({ prState: 'merged' }), outcome: 'reconciled', reasonCode: 'merged', returned: { outcome: 'reconciled', journalKey: MERGE_KEY, reconcile: 'merged' } },
      { label: 'open', forge: forgeReadResult(), outcome: 'not-started', reasonCode: 'absent', returned: { outcome: 'reconciled', journalKey: MERGE_KEY, reconcile: 'absent' } },
      { label: 'unreadable', forge: { outcome: 'unavailable', code: 'unknown', reason: 'port threw' } as unknown as ReadForgeMergeResult, outcome: 'ambiguous', reasonCode: 'reconcile-unknown', returned: { outcome: 'ambiguous', journalKey: MERGE_KEY, reasonCode: 'reconcile-unknown' } },
    ];
    for (const variant of variants) {
      const store = newStore();
      let resultFailed = false;
      const journal: LaneRunJournalPort = {
        async append(entry) {
          if (entry.kind === 'result' && !resultFailed) { resultFailed = true; throw new Error('simulated kill after the forge write'); }
          return store.append(entry);
        },
        listForRun: (runId) => store.listForRun(runId), listForKey: (key) => store.listForKey(key),
        listForKeyPrefix: (prefix) => store.listForKeyPrefix(prefix),
      };
      const forgeAction = countingForgeAction(), liveRead = countingForgeRead(variant.forge);
      expect(await performMergeLiveAction(makeLiveDeps(journal, liveRead, forgeAction, makeIds('01JC')), makeLiveRequest(NOW)), variant.label)
        .toEqual({ outcome: 'unavailable', journalKey: MERGE_KEY, reasonCode: 'journal-unavailable' });
      expect(forgeAction.requests, variant.label).toHaveLength(1);
      expect(liveRead.calls, variant.label).toBe(0);
      const opened = await store.listForKey(MERGE_KEY);
      expect(opened, variant.label).toHaveLength(1);
      expect(ULID.test(opened[0]?.mintedId ?? ''), variant.label).toBe(true);
      expect(LANE_RUN_ID_PATTERN.test(opened[0]?.runId ?? ''), variant.label).toBe(true);

      const pass = makePass(store, forgeReadResult());
      expect(await pass.useCase.runMergePass(pass.request), variant.label).toEqual({
        outcome: 'completed', reasonCode: null,
        entries: [{ entryId: ENTRY_ID, head12: HEAD12, decision: 'no-action', reasonCode: 'live-intent-open', journalKey: null }],
      });
      expect(rowsShape(await store.listForKey(MERGE_KEY)), variant.label).toEqual(rowsShape(opened));

      expect(await performMergeLiveAction(makeLiveDeps(journal, liveRead, forgeAction, makeIds('01JC')), makeLiveRequest(LATER)), variant.label)
        .toEqual(variant.returned);
      expect(forgeAction.requests, variant.label).toHaveLength(1);
      expect(liveRead.calls, variant.label).toBe(1);
      const settled = await store.listForKey(MERGE_KEY);
      expect(settled.map((row) => row.kind), variant.label).toEqual(['intent', 'result']);
      expect(rowsShape(settled)[1], variant.label).toEqual(shapes(journalRow('result', MERGE_KEY, {
        recordedAtIso: LATER, outcome: variant.outcome, reasonCode: variant.reasonCode,
      }))[0]);
      expect(settled.some((row) => row.outcome === 'dry-run'), variant.label).toBe(false);
    }
  });

  it('writes no trial result on an open live intent', async () => {
    const cases = [
      { label: 'same action', forge: forgeReadResult(), decision: 'no-action', reason: 'live-intent-open', journalKey: null },
      { label: 'another action', forge: forgeReadResult({ mergeState: 'dirty' }), decision: 'journalled', reason: 'would-drop', journalKey: DROP_KEY },
      { label: 'merged retro eligible', forge: forgeReadResult({ prState: 'merged', mergedAtIso: MERGED_AT }), decision: 'journalled', reason: 'would-already-merged', journalKey: ALREADY_KEY },
      { label: 'merged not retro eligible', forge: forgeReadResult({ prState: 'merged' }), decision: 'journalled', reason: 'would-already-merged', journalKey: ALREADY_KEY },
    ];
    for (const variant of cases) {
      const store = newStore();
      await seed(store, journalRow('intent', MERGE_KEY, { entryId: LIVE_ID, mintedId: LIVE_ID }));
      const before = rowsShape(await store.listForKey(MERGE_KEY));
      const pass = makePass(store, variant.forge);
      expect(await pass.useCase.runMergePass(pass.request), variant.label).toEqual({
        outcome: 'completed', reasonCode: null,
        entries: [{ entryId: ENTRY_ID, head12: HEAD12, decision: variant.decision, reasonCode: variant.reason, journalKey: variant.journalKey }],
      });
      expect(rowsShape(await store.listForKey(MERGE_KEY)), variant.label).toEqual(before);
      if (variant.journalKey !== null) expect(await store.listForKey(variant.journalKey), variant.label).toHaveLength(2);
    }
    const command = newStore();
    await seed(command, journalRow('intent', MERGE_KEY, { entryId: LIVE_ID, mintedId: LIVE_ID }));
    const before = rowsShape(await command.listForKey(MERGE_KEY));
    const wrapped = budgetEndingJournal(command);
    const decide = makeDecide(wrapped.journal, forgeReadResult({ mergeState: 'dirty' }), wrapped.nowIso);
    expect(await decide.useCase.decideShadowMerge(decide.request))
      .toEqual({ outcome: 'budget-exhausted', reasonCode: 'budget-exhausted', journalKey: null });
    expect(wrapped.appends()).toBe(1);
    expect(rowsShape(await command.listForKey(MERGE_KEY))).toEqual(before);
  });

  it('still writes the merged mark beside an open live intent', async () => {
    for (const mergedAtIso of [MERGED_AT, null]) {
      const store = newStore();
      const intent = journalRow('intent', MERGE_KEY, { entryId: LIVE_ID, mintedId: LIVE_ID });
      await seed(store, intent);
      const pass = makePass(store, forgeReadResult({ prState: 'merged', mergedAtIso }));
      expect(await pass.useCase.runMergePass(pass.request), String(mergedAtIso)).toEqual({
        outcome: 'completed', reasonCode: null,
        entries: [{ entryId: ENTRY_ID, head12: HEAD12, decision: 'journalled', reasonCode: 'would-already-merged', journalKey: ALREADY_KEY }],
      });
      expect(rowsShape(await store.listForKey(MERGE_KEY)), String(mergedAtIso)).toEqual(shapes(intent));
      expect(rowsShape(await store.listForKey(ALREADY_KEY)), String(mergedAtIso)).toEqual(shapes(
        journalRow('intent', ALREADY_KEY),
        journalRow('result', ALREADY_KEY, { outcome: 'dry-run', reasonCode: 'would-already-merged' }),
      ));
    }
  });

  it('still closes an open trial intent', async () => {
    const trialRows = (result: RowFields) => shapes(
      journalRow('intent', MERGE_KEY), journalRow('result', MERGE_KEY, { outcome: 'dry-run', ...result }),
    );
    const cases = [
      { label: 'same action', forge: forgeReadResult(), reason: 'would-merge', journalKey: MERGE_KEY,
        mergeRows: () => trialRows({ reasonCode: 'would-merge', linkedId: HEAD }) },
      { label: 'another action', forge: forgeReadResult({ mergeState: 'dirty' }), reason: 'would-drop', journalKey: DROP_KEY,
        mergeRows: () => trialRows({ reasonCode: 'shadow-intent-closed' }) },
      { label: 'merged retro eligible', forge: forgeReadResult({ prState: 'merged', mergedAtIso: MERGED_AT }), reason: 'would-already-merged', journalKey: ALREADY_KEY,
        mergeRows: () => trialRows({ reasonCode: 'would-merge', detail: 'retro', linkedId: HEAD }) },
      { label: 'merged not retro eligible', forge: forgeReadResult({ prState: 'merged' }), reason: 'would-already-merged', journalKey: ALREADY_KEY,
        mergeRows: () => trialRows({ reasonCode: 'shadow-intent-closed' }) },
    ];
    for (const variant of cases) {
      const store = newStore();
      await seed(store, journalRow('intent', MERGE_KEY));
      const pass = makePass(store, variant.forge);
      expect(await pass.useCase.runMergePass(pass.request), variant.label).toEqual({
        outcome: 'completed', reasonCode: null,
        entries: [{ entryId: ENTRY_ID, head12: HEAD12, decision: 'journalled', reasonCode: variant.reason, journalKey: variant.journalKey }],
      });
      expect(rowsShape(await store.listForKey(MERGE_KEY)), variant.label).toEqual(variant.mergeRows());
      await expect(store.listForKey(variant.journalKey ?? '')).resolves.toHaveLength(2);
    }
    const command = newStore();
    await seed(command, journalRow('intent', MERGE_KEY));
    const wrapped = budgetEndingJournal(command);
    const decide = makeDecide(wrapped.journal, forgeReadResult({ mergeState: 'dirty' }), wrapped.nowIso);
    expect(await decide.useCase.decideShadowMerge(decide.request))
      .toEqual({ outcome: 'budget-exhausted', reasonCode: 'budget-exhausted', journalKey: null });
    expect(rowsShape(await command.listForKey(MERGE_KEY))).toEqual(trialRows({ reasonCode: 'shadow-intent-closed' }));

    // When the inner pass runs out of budget before closing the intent itself,
    // the command's own closing result carries the open trial intent's runId.
    const commandClose = newStore();
    await seed(commandClose, journalRow('intent', MERGE_KEY));
    let clock = NOW, readKey = false;
    const journal: ShadowJournalPort = {
      append: (entry) => commandClose.append(entry),
      async listForKey(key) {
        if (key === MERGE_KEY && !readKey) { readKey = true; clock = JUMPED; }
        return commandClose.listForKey(key);
      },
      listForKeyPrefix: (prefix) => commandClose.listForKeyPrefix(prefix),
    };
    const closeDecide = makeDecide(journal, forgeReadResult(), () => clock);
    expect(await closeDecide.useCase.decideShadowMerge(closeDecide.request))
      .toEqual({ outcome: 'budget-exhausted', reasonCode: 'budget-exhausted', journalKey: null });
    expect(rowsShape(await commandClose.listForKey(MERGE_KEY)))
      .toEqual(trialRows({ recordedAtIso: JUMPED, reasonCode: 'shadow-intent-closed' }));
  });

  it('leaves a settled live attempt alone', async () => {
    const store = newStore();
    await seed(store, journalRow('intent', MERGE_KEY, { entryId: LIVE_ID, mintedId: LIVE_ID }));
    await seed(store, journalRow('result', MERGE_KEY, { entryId: RESULT_ID, outcome: 'completed', grantId: 'grant-example-1' }));
    const before = rowsShape(await store.listForKey(MERGE_KEY));
    const pass = makePass(store, forgeReadResult());
    expect(await pass.useCase.runMergePass(pass.request)).toEqual({
      outcome: 'completed', reasonCode: null,
      entries: [{ entryId: ENTRY_ID, head12: HEAD12, decision: 'no-action', reasonCode: 'already-journalled', journalKey: null }],
    });
    expect(rowsShape(await store.listForKey(MERGE_KEY))).toEqual(before);
    const forgeAction = countingForgeAction(), liveRead = countingForgeRead(forgeReadResult());
    expect(await performMergeLiveAction(makeLiveDeps(store, liveRead, forgeAction, makeIds('01JC')), makeLiveRequest(LATER)))
      .toEqual({ outcome: 'skipped', journalKey: MERGE_KEY, reasonCode: 'already-settled' });
    expect(forgeAction.requests).toHaveLength(0);
    expect(liveRead.calls).toBe(0);
  });

  it('leaves an unclear live attempt open', async () => {
    const store = newStore();
    await seed(store, journalRow('intent', MERGE_KEY, { entryId: LIVE_ID, mintedId: LIVE_ID }));
    await seed(store, journalRow('result', MERGE_KEY, { entryId: RESULT_ID, outcome: 'ambiguous', reasonCode: 'reconcile-unknown' }));
    const before = rowsShape(await store.listForKey(MERGE_KEY));
    const pass = makePass(store, forgeReadResult());
    expect(await pass.useCase.runMergePass(pass.request)).toEqual({
      outcome: 'completed', reasonCode: null,
      entries: [{ entryId: ENTRY_ID, head12: HEAD12, decision: 'no-action', reasonCode: 'already-journalled', journalKey: null }],
    });
    expect(rowsShape(await store.listForKey(MERGE_KEY))).toEqual(before);
    const forgeAction = countingForgeAction(), liveRead = countingForgeRead(forgeReadResult({ prState: 'merged' }));
    expect(await performMergeLiveAction(makeLiveDeps(store, liveRead, forgeAction, makeIds('01JC')), makeLiveRequest(LATER)))
      .toEqual({ outcome: 'reconciled', journalKey: MERGE_KEY, reconcile: 'merged' });
    expect(liveRead.calls).toBe(1);
    expect((await store.listForKey(MERGE_KEY)).map((row) => row.kind)).toEqual(['intent', 'result', 'result']);
  });

  it('refuses a row with an unreadable action id', async () => {
    for (const bad of [7, '', {}]) {
      const store = newStore();
      let appends = 0;
      const journal: LaneRunJournalPort = {
        async append(entry) { appends += 1; return store.append(entry); },
        async listForKey() { return [journalRow('intent', MERGE_KEY, { mintedId: bad })] as unknown as readonly LaneRunJournalEntryRecord[]; },
        listForKeyPrefix: (prefix) => store.listForKeyPrefix(prefix),
        listForRun: async () => [],
      };
      const pass = makePass(journal, forgeReadResult());
      expect(await pass.useCase.runMergePass(pass.request), JSON.stringify(bad)).toEqual({
        outcome: 'completed', reasonCode: null,
        entries: [{ entryId: ENTRY_ID, head12: HEAD12, decision: 'no-action', reasonCode: 'entry-failed', journalKey: null }],
      });
      expect(appends, JSON.stringify(bad)).toBe(0);

      const commandStore = newStore(), wrapped = budgetEndingJournal(commandStore, bad);
      const decide = makeDecide(wrapped.journal, forgeReadResult({ mergeState: 'dirty' }), wrapped.nowIso);
      expect(await decide.useCase.decideShadowMerge(decide.request), JSON.stringify(bad))
        .toEqual({ outcome: 'budget-exhausted', reasonCode: 'budget-exhausted', journalKey: null });
      expect(wrapped.appends(), JSON.stringify(bad)).toBe(1);
      expect(await commandStore.listForKey(MERGE_KEY), JSON.stringify(bad)).toEqual([]);
    }
  });
});
