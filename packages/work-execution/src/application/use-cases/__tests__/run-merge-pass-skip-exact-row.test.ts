import { types } from 'node:util';
// FY01 exact-row matching of the shadow skip: a journaled dry-run result
// excludes a shadow merge-pass entry only when the key and the `reasonCode`
// agree on the same one-way shadow action, the outcome is exactly `dry-run`,
// and the key is an exact 5-segment merge key of this repository with a valid
// positive pull request and a 12-hex head. Every refusal fails open: the
// entry stays live, is forge-read once per pass, and the journal is unchanged.
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type {
  ForgeMergeReadPort,
  MergeContextSnapshot,
  ReadForgeMergeResult,
} from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeVerificationPort } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { SHADOW_SKIP_MAX_RECORDS } from '../shadow-merge-skip.js';

const OWNER = 'fleet';
const REPO = 'v2';
const DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD12 = '0123456789ab';
const OTHER_HEAD12 = 'fedcba987654';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:10:00.000Z';
const PAST_DEADLINE = '2026-11-01T12:10:01.000Z';
const POSTER = 'premerge-bot';
const MERGED_AT = '2026-11-01T11:00:00.000Z';
const CREATED_AT = '2026-11-01T10:30:00.000Z';
const PREFIX = `merge/${DIGEST}/`;

let queueIds = 0;
let ulids = 0;

function ulid(prefix: string, n: number): string {
  return prefix + String(n).padStart(22, '0').slice(-22);
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  queueIds += 1;
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: ulid('01JB', queueIds),
    repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST,
    pullRequest: 1,
    headOid: HEAD,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: '2026-11-01T10:00:00.000Z',
    enqueuedBy: 'conductor',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 0,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  };
}

function makePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1',
    shadow: true,
    unattended: true,
    updateBranch: false,
    premergePosterLogin: POSTER,
    macosProcedure: null,
    requiredContexts: ['gate', 'premerge'],
    veto: { mode: 'off' },
    ...overrides,
  } as MergeRepoPolicy;
}

/** `['merge', digest, pr, head12, action].join('/')`, built at runtime. */
function keyFor(pr: string | number, head12: string, action: string, digest: string = DIGEST): string {
  return ['merge', digest, String(pr), head12, action].join('/');
}

function dryRun(key: string, reasonCode: string, outcome: string | null = 'dry-run'): Record<string, unknown> {
  return { kind: 'result', outcome, reasonCode, key };
}

/** A merged forge read whose required contexts predate the merge commit (EV2-eligible). */
function retroForge(): ReadForgeMergeResult {
  const contexts: MergeContextSnapshot[] = [
    { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null, createdAtIso: CREATED_AT },
    { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: CREATED_AT },
  ];
  return {
    outcome: 'ok',
    prState: 'merged',
    liveHeadSha: HEAD,
    mergeState: 'clean',
    mergedAtIso: MERGED_AT,
    contexts,
    unresolvedThreads: 0,
  } as ReadForgeMergeResult;
}

/** An open pull request still waiting on its required checks: the decider waits and journals nothing. */
function pendingForge(): ReadForgeMergeResult {
  const contexts: MergeContextSnapshot[] = [
    { name: 'gate', state: 'PENDING', isGreen: false, creatorLogin: null, createdAtIso: CREATED_AT },
    { name: 'premerge', state: 'PENDING', isGreen: false, creatorLogin: null, createdAtIso: CREATED_AT },
  ];
  return {
    outcome: 'ok',
    prState: 'open',
    liveHeadSha: HEAD,
    mergeState: 'clean',
    mergedAtIso: null,
    contexts,
    unresolvedThreads: 0,
  } as ReadForgeMergeResult;
}

function forgeReadFake(result: ReadForgeMergeResult): ForgeMergeReadPort & { calls: number } {
  const adapter = {
    calls: 0,
    async readForgeMerge(): Promise<ReadForgeMergeResult> {
      adapter.calls += 1;
      return result;
    },
    isConfigured(): boolean {
      return true;
    },
  };
  return adapter;
}

const verificationFake: MergeVerificationPort = {
  async readVerification() {
    return { outcome: 'unknown', reasonCode: 'no-receipt' };
  },
  async runVerification(): Promise<never> {
    throw new Error('runVerification must never be called in the shadow pass');
  },
} as unknown as MergeVerificationPort;

function queueOf(records: readonly MergeQueueEntryRecord[]): MergeQueueRepositoryPort {
  return {
    async listMergeEntries() {
      return records;
    },
    async enqueueMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async dropMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async retryMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async applyMergeTransition(): Promise<never> {
      throw new Error('not used');
    },
  } as unknown as MergeQueueRepositoryPort;
}

const haltClear: ConductorHaltState = { state: 'clear', record: null };
const haltFake: ConductorHaltPort = {
  async read(): Promise<ConductorHaltState> {
    return haltClear;
  },
  async set(): Promise<never> {
    throw new Error('not used');
  },
};

interface PrefixCounter {
  calls: number;
}

function journalPort(
  inner: LaneRunJournalAdapter,
  prefix: PrefixCounter,
  options: { list?: (keyPrefix: string) => unknown; omit?: boolean } = {},
): RunMergePassDependencies['journal'] {
  const append = (entry: Parameters<LaneRunJournalAdapter['append']>[0]) => inner.append(entry);
  const listForKey = (key: string) => inner.listForKey(key);
  if (options.omit === true) {
    return { append, listForKey };
  }
  return {
    append,
    listForKey,
    async listForKeyPrefix(keyPrefix: string) {
      prefix.calls += 1;
      if (options.list !== undefined) {
        return options.list(keyPrefix) as never;
      }
      return inner.listForKeyPrefix(keyPrefix);
    },
  };
}

interface Harness {
  readonly useCase: RunMergePassUseCase;
  readonly forge: ForgeMergeReadPort & { calls: number };
  readonly request: RunMergePassRequest;
  readonly journal: LaneRunJournalAdapter;
  readonly prefix: PrefixCounter;
}

function makeHarness(input: {
  readonly records: readonly MergeQueueEntryRecord[];
  readonly policy?: Record<string, unknown>;
  readonly nowIso?: () => string;
  readonly deadlineIso?: string;
  readonly list?: (keyPrefix: string) => unknown;
  readonly omitPrefix?: boolean;
  readonly journal?: LaneRunJournalAdapter;
  readonly forgeResult?: ReadForgeMergeResult;
  /** Wrap the journal so reading `listForKeyPrefix` throws (a hostile port). */
  readonly hostilePrefixAccess?: 'proxy' | 'getter';
} = { records: [] }): Harness {
  const journal = input.journal ?? new LaneRunJournalAdapter({ verifyFence: async () => null });
  const prefix: PrefixCounter = { calls: 0 };
  const forge = forgeReadFake(input.forgeResult ?? retroForge());
  const journalDependency = journalPort(journal, prefix, { list: input.list, omit: input.omitPrefix });
  const dependency: RunMergePassDependencies['journal'] =
    input.hostilePrefixAccess === undefined
      ? journalDependency
      : input.hostilePrefixAccess === 'proxy'
        ? (new Proxy(journalDependency as object, {
            get(target, property, receiver) {
              if (property === 'listForKeyPrefix') {
                throw new Error('hostile journal get trap');
              }
              return Reflect.get(target, property, receiver);
            },
          }) as RunMergePassDependencies['journal'])
        : ({
            ...journalDependency,
            get listForKeyPrefix(): unknown {
              throw new Error('hostile journal getter');
            },
          } as RunMergePassDependencies['journal']);
  const useCase = new RunMergePassUseCase({ isProxy: types.isProxy,
    queue: queueOf(input.records),
    forgeRead: forge,
    verification: verificationFake,
    journal: dependency,
    halt: haltFake,
    newUlid: () => {
      ulids += 1;
      return ulid('01JD', ulids);
    },
    nowIso: input.nowIso ?? (() => NOW),
  });
  return {
    useCase,
    forge,
    journal,
    prefix,
    request: {
      repository: { owner: OWNER, repo: REPO },
      repoDigest: DIGEST,
      projectId: 'proj-1',
      policy: makePolicy(input.policy),
      deadlineIso: input.deadlineIso ?? DEADLINE,
    },
  };
}

/** `[ <hole>, validRow ]`, built at runtime so no sparse-array literal appears and the hole is never materialized. */
function holeyListing(validRow: Record<string, unknown>): unknown[] {
  const holey: unknown[] = new Array(2);
  holey[1] = validRow;
  return holey;
}

describe('RunMergePassUseCase shadow skip exact-row matching', () => {
  it('a would-already-merged key with reasonCode would-supersede excludes nothing: the entry is forge-read once and reported', async () => {
    // Asserts: the exact row requires reasonCode === parsed key action; a
    // would-supersede reasonCode on a would-already-merged key is refused, so
    // the entry stays live. Cost bound: one journal record, one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-supersede')],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('a would-supersede key with reasonCode would-already-merged excludes nothing even alongside a valid would-already-merged under another head: forge-read once', async () => {
    // Asserts: the mirror disagreement is refused too, and the valid
    // would-already-merged under OTHER_HEAD12 cannot exclude alone — without a
    // readable would-supersede on the entry own head the entry stays live.
    // Cost bound: two journal records, one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        dryRun(keyFor(1, HEAD12, 'would-supersede'), 'would-already-merged'),
        dryRun(keyFor(1, OTHER_HEAD12, 'would-already-merged'), 'would-already-merged'),
      ],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('a would-already-merged key with reasonCode would-merge on the entry own head excludes nothing: forge-read once', async () => {
    // Asserts: a would-merge reasonCode is not the parsed action of the key,
    // so the row is refused and the entry stays live. Cost bound: one journal
    // record, one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-merge')],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('result rows with outcome completed, refused or null on a valid would-already-merged key exclude nothing: forge-read once each', async () => {
    // Asserts: only outcome `dry-run` counts; a completed, refused or null
    // outcome on an otherwise valid key is refused, so the entry stays live.
    // Cost bound: one journal record per harness, one entry, one pass each.
    for (const outcome of ['completed', 'refused', null]) {
      const entry = makeEntry({ pullRequest: 1 });
      const harness = makeHarness({
        records: [entry],
        list: () => [dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged', outcome)],
      });

      const result = await harness.useCase.runMergePass(harness.request);

      expect(result.outcome).toBe('completed');
      expect(harness.forge.calls).toBe(1);
      expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
    }
  });

  it('pull-request segments 0, -1, 1.5, 1e1 and 9007199254740993 never match an entry and do not throw: forge-read once', async () => {
    // Asserts: every non-canonical pull-request segment is refused by the key
    // parser (9007199254740993 is beyond Number.MAX_SAFE_INTEGER), so none of
    // the rows excludes the entry and the pass never throws. Cost bound: five
    // journal records, one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        dryRun(keyFor(0, HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('-1', HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('1.5', HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('1e1', HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('9007199254740993', HEAD12, 'would-already-merged'), 'would-already-merged'),
      ],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('a would-already-merged key for pull request 2 does not exclude pull request 1: forge-read once', async () => {
    // Asserts: the pull-request segment is part of the exact key, so another
    // entry's settled row never excludes this entry. Cost bound: one journal
    // record, one entry, one pass.
    const pr1 = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [pr1],
      list: () => [dryRun(keyFor(2, HEAD12, 'would-already-merged'), 'would-already-merged')],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([pr1.entryId]);
  });

  it('a would-merge-pr action key with matching reasonCode excludes nothing: forge-read once', async () => {
    // Asserts: `would-merge-pr` is not a known one-way shadow action, so the
    // row is refused even with an agreeing reasonCode. Cost bound: one journal
    // record, one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [dryRun(keyFor(1, HEAD12, 'would-merge-pr'), 'would-merge-pr')],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('a key whose head segment has 11 or 13 hex characters excludes nothing: forge-read once', async () => {
    // Asserts: the head segment must be exactly 12 lowercase hex characters;
    // an 11- or 13-character head is refused. Cost bound: two journal records,
    // one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        dryRun(keyFor(1, HEAD12.slice(0, 11), 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor(1, HEAD12 + 'a', 'would-already-merged'), 'would-already-merged'),
      ],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('two consecutive passes after a reasonCode disagreement forge-read the entry once per pass (1 then 2)', async () => {
    // Asserts: a refused row never settles the entry, so a repeated pass with
    // the same listing still forge-reads it — calls grow by exactly one per
    // pass. Cost bound: three journal records, one entry, two passes.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-supersede'),
        dryRun(keyFor(1, HEAD12, 'would-supersede'), 'would-already-merged'),
        dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-merge'),
      ],
    });

    const first = await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(1);
    expect(first.entries.map((row) => row.entryId)).toEqual([entry.entryId]);

    const second = await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(2);
    expect(second.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('two consecutive passes after non-dry-run outcomes forge-read the entry once per pass (1 then 2)', async () => {
    // Asserts: completed, refused and null outcomes never settle the entry.
    // Cost bound: three journal records, one entry, two passes.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged', 'completed'),
        dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged', 'refused'),
        dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged', null),
      ],
    });

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(1);

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(2);
  });

  it('two consecutive passes after invalid pull-request segments forge-read the entry once per pass (1 then 2)', async () => {
    // Asserts: non-canonical pull-request segments never settle the entry.
    // Cost bound: five journal records, one entry, two passes.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        dryRun(keyFor(0, HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('-1', HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('1.5', HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('1e1', HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor('9007199254740993', HEAD12, 'would-already-merged'), 'would-already-merged'),
      ],
    });

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(1);

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(2);
  });

  it('two consecutive passes after a disallowed action or a malformed head length forge-read the entry once per pass (1 then 2)', async () => {
    // Asserts: a would-merge-pr key and 11/13-hex head segments never settle
    // the entry. Cost bound: three journal records, one entry, two passes.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        dryRun(keyFor(1, HEAD12, 'would-merge-pr'), 'would-merge-pr'),
        dryRun(keyFor(1, HEAD12.slice(0, 11), 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor(1, HEAD12 + 'a', 'would-already-merged'), 'would-already-merged'),
      ],
    });

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(1);

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(2);
  });

  it('two consecutive passes over a listing with an array hole forge-read the entry once per pass (1 then 2)', async () => {
    // Asserts: a genuine array hole (index 0 absent; the listing is never
    // spread, so the hole is not materialized) is ignored without throwing and
    // the refused listing never settles the entry. Cost bound: one journal
    // record, one entry, two passes.
    const entry = makeEntry({ pullRequest: 1 });
    const holey = holeyListing(dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-supersede'));
    expect(0 in holey).toBe(false); // a genuine hole, proven before the pass runs
    const harness = makeHarness({ records: [entry], list: () => holey });

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(1);

    await harness.useCase.runMergePass(harness.request);
    expect(harness.forge.calls).toBe(2);
  });

  it('the journal is unchanged when the pass skips nothing: an open pull request waiting on checks journals no new rows', async () => {
    // Asserts: a pass whose entry waits out its checks appends nothing under
    // the merge prefix. For contrast, a retroForge() pass appends exactly:
    // merge/<digest>/<pr>/<head12>/merge-pr intent + dry-run result with
    // reasonCode 'would-merge' and detail 'retro', followed by the
    // merge/<digest>/<pr>/<head12>/would-already-merged intent + dry-run
    // result. Cost bound: one entry, one pass, two prefix listings.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({ records: [entry], forgeResult: pendingForge() });

    const before = await harness.journal.listForKeyPrefix(PREFIX);
    const result = await harness.useCase.runMergePass(harness.request);
    const after = await harness.journal.listForKeyPrefix(PREFIX);

    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(harness.prefix.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
    expect(after).toEqual(before);
  });

  it('refusal: null, undefined and wrong-primitive records in the listing are ignored: the entry stays live and forge-read', async () => {
    // Asserts: shadowSkipHit refuses a null, undefined and primitive record
    // without throwing and never treats one as a skip hit. Cost bound: six
    // journal records, one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        null,
        undefined,
        7,
        'not-a-record',
        true,
        dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-supersede'),
      ],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('refusal: a null element and an array hole in the journal listing are ignored without throwing and the entry is forge-read', async () => {
    // Asserts: shadowSkipHit(undefined, repoDigest) catches the TypeError of
    // the property read and returns null, so the hole is ignored; the paired
    // row is itself refused (reasonCode would-drop on a would-already-merged
    // key), so nothing excludes the entry. The hole is built at runtime and
    // never spread, so it reaches the pass as a hole, not as undefined.
    // Cost bound: one hole + one journal record per harness, one entry, one
    // pass each.
    const holeEntry = makeEntry({ pullRequest: 1 });
    const holey = holeyListing(dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-drop'));
    expect(0 in holey).toBe(false); // a genuine hole, proven before the pass runs
    const holeHarness = makeHarness({ records: [holeEntry], list: () => holey });

    const holeResult = await holeHarness.useCase.runMergePass(holeHarness.request);

    expect(holeResult.outcome).toBe('completed');
    expect(holeResult.reasonCode).toBeNull();
    expect(holeHarness.forge.calls).toBe(1);
    expect(holeResult.entries.map((row) => row.entryId)).toEqual([holeEntry.entryId]);

    const nullEntry = makeEntry({ pullRequest: 2 });
    const nullHarness = makeHarness({
      records: [nullEntry],
      list: () => [null, dryRun(keyFor(2, HEAD12, 'would-already-merged'), 'would-drop')],
    });

    const nullResult = await nullHarness.useCase.runMergePass(nullHarness.request);

    expect(nullResult.outcome).toBe('completed');
    expect(nullResult.reasonCode).toBeNull();
    expect(nullHarness.forge.calls).toBe(1);
    expect(nullResult.entries.map((row) => row.entryId)).toEqual([nullEntry.entryId]);
  });

  it('refusal: array-like and other non-array journal listings fail open and the entry is forge-read', async () => {
    // Asserts: a listing shaped { length: 1, 0: <valid row> } is not an array,
    // so readJournaledWouldAlreadyMerged fails open to empty sets even though
    // the row would exclude the entry. Cost bound: one pass per shape, one
    // entry, no scan of the fake listing.
    for (const listing of [
      { length: 1, 0: dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged') },
      'merge/',
      0,
      true,
      null,
      undefined,
    ]) {
      const entry = makeEntry({ pullRequest: 1 });
      const harness = makeHarness({ records: [entry], list: () => listing });

      const result = await harness.useCase.runMergePass(harness.request);

      expect(result.outcome).toBe('completed');
      expect(result.reasonCode).toBeNull();
      expect(harness.forge.calls).toBe(1);
      expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
    }
  });

  it('refusal: throwing getters on key, outcome and reasonCode are ignored and the entry is forge-read', async () => {
    // Asserts: shadowSkipHit reads each field inside its own try and refuses
    // the record when a getter throws; the entry is forge-read exactly once
    // and never excluded. Cost bound: five journal records, one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [
        {
          kind: 'result',
          outcome: 'dry-run',
          reasonCode: 'would-already-merged',
          get key(): string {
            throw new Error('key getter');
          },
        },
        {
          kind: 'result',
          reasonCode: 'would-already-merged',
          key: keyFor(1, HEAD12, 'would-already-merged'),
          get outcome(): string {
            throw new Error('outcome getter');
          },
        },
        {
          kind: 'result',
          outcome: 'dry-run',
          key: keyFor(1, HEAD12, 'would-already-merged'),
          get reasonCode(): string {
            throw new Error('reasonCode getter');
          },
        },
      ],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('refusal: a revoked Proxy listing fails open: the entry is forge-read, never pass-failed', async () => {
    // Asserts: Array.isArray throws on a revoked Proxy; the guard turns that
    // into an empty index so the pass completes with the entry forge-read.
    // Cost bound: O(1), one entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const { proxy, revoke } = Proxy.revocable([] as unknown[], {});
    revoke();
    const harness = makeHarness({ records: [entry], list: () => proxy });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('refusal: a transparent Proxy around an otherwise valid would-already-merged row is not a hit: the entry is forge-read', async () => {
    // Asserts: the isProxy detector refuses the row before any field read, so
    // the proxied valid row excludes nothing. Cost bound: O(1), one row.
    const entry = makeEntry({ pullRequest: 1 });
    const row = new Proxy(dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged'), {});
    const harness = makeHarness({ records: [entry], list: () => [row] });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((r) => r.entryId)).toEqual([entry.entryId]);
  });

  it('refusal: a Proxy listing whose get traps throw fails open: the entry is forge-read, never pass-failed', async () => {
    // Asserts: Array.isArray of a Proxy over an array is true, so the read
    // reaches the length check; a get trap that throws on every property fails
    // open to empty sets and the pass completes (reasonCode null, not
    // 'pass-failed') with the entry forge-read. A Proxy that lies consistently
    // in every trap is an accepted residual. Cost bound: O(1) trap calls, one
    // entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const lying = new Proxy(
      [dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged')],
      {
        get(): never {
          throw new Error('hostile get trap');
        },
      },
    );
    const harness = makeHarness({ records: [entry], list: () => lying });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('refusal: a Proxy listing whose iterator trap throws fails open: the entry is forge-read, never pass-failed', async () => {
    // Asserts: the length check passes on a readable Proxy, so the failure to
    // prove is in the scan itself — a throwing Symbol.iterator trap, or a
    // throwing read of the indexed row the bounded scan takes instead, fails
    // open to empty sets instead of escaping the read as `pass-failed`; the
    // entry stays live and is forge-read. Cost bound: O(1) trap calls, one
    // entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const hostileIterator = new Proxy(
      [dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged')],
      {
        get(target, property, receiver) {
          if (property === Symbol.iterator || property === '0') {
            throw new Error('hostile iterator trap');
          }
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const harness = makeHarness({ records: [entry], list: () => hostileIterator });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('refusal: an oversized listing is not scanned and fails open: the entry stays live and is forge-read', async () => {
    // Asserts: one O(1) length read bounds the scan. A listing one record past
    // SHADOW_SKIP_MAX_RECORDS — carrying a row that would otherwise exclude
    // the entry — fails open wholesale, and a listing claiming the maximum
    // array length (2**32 - 1) is likewise refused without iterating. Cost
    // bound: two O(1) length reads; a scan of either listing would exclude the
    // entry (first case) or hang the test (second case), so forge.calls === 1
    // proves the bound.
    const onePast = makeEntry({ pullRequest: 1 });
    const oversized: unknown[] = [
      dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged'),
    ];
    oversized.length = SHADOW_SKIP_MAX_RECORDS + 1;
    const pastBound = makeHarness({ records: [onePast], list: () => oversized });

    const pastBoundResult = await pastBound.useCase.runMergePass(pastBound.request);

    expect(pastBoundResult.outcome).toBe('completed');
    expect(pastBound.forge.calls).toBe(1);
    expect(pastBoundResult.entries.map((row) => row.entryId)).toEqual([onePast.entryId]);

    const enormous = makeEntry({ pullRequest: 2 });
    const huge: unknown[] = [
      dryRun(keyFor(2, HEAD12, 'would-already-merged'), 'would-already-merged'),
    ];
    huge.length = 2 ** 32 - 1;
    const enormousHarness = makeHarness({ records: [enormous], list: () => huge });

    const enormousResult = await enormousHarness.useCase.runMergePass(enormousHarness.request);

    expect(enormousResult.outcome).toBe('completed');
    expect(enormousHarness.forge.calls).toBe(1);
    expect(enormousResult.entries.map((row) => row.entryId)).toEqual([enormous.entryId]);
  });

  it('refusal: a length-1 listing with a hostile Symbol.iterator is never iterated and the entry stays live', async () => {
    // Asserts: the scan is bounded by an index counter, so the array's own
    // iterator is never consulted. The iterator here would yield a row that
    // excludes the entry and never finishes; it is capped at 10_000 yields so a
    // regression fails instead of hanging. Cost bound: at most 10_000 iterator
    // steps, and zero steps when the scan is bounded correctly.
    const entry = makeEntry({ pullRequest: 1 });
    const listing: unknown[] = [];
    listing.length = 1;
    let iterations = 0;
    Object.defineProperty(listing, Symbol.iterator, {
      value: function* (): Generator<unknown> {
        while (iterations < 10_000) {
          iterations += 1;
          yield dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged');
        }
      },
    });
    const harness = makeHarness({ records: [entry], list: () => listing });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(iterations).toBe(0);
    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('a prototype-polluting pull-request segment (__proto__) never matches an entry and does not throw: forge-read once', async () => {
    // Asserts: a __proto__ pull-request segment is refused by the key parser
    // before any property write could occur, so the row is ignored and the
    // pass completes without throwing. Cost bound: one journal record, one
    // entry, one pass.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({
      records: [entry],
      list: () => [dryRun(keyFor('__proto__', HEAD12, 'would-already-merged'), 'would-already-merged')],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('refusal: throwing getter or failing listForKeyPrefix leaves the entry live and forge-read', async () => {
    // Asserts: a port that throws synchronously or rejects asynchronously
    // fails open to empty sets; the pass completes (never `pass-failed`) and
    // forge-reads the entry. Cost bound: one entry, one pass per failure mode.
    for (const list of [
      (): never => {
        throw new Error('unreadable journal');
      },
      (): Promise<never> => Promise.reject(new Error('unreadable journal')),
    ]) {
      const entry = makeEntry({ pullRequest: 1 });
      const harness = makeHarness({ records: [entry], list });

      const result = await harness.useCase.runMergePass(harness.request);

      expect(result.outcome).toBe('completed');
      expect(result.reasonCode).not.toBe('pass-failed');
      expect(harness.forge.calls).toBe(1);
      expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
    }
  });

  it('refusal: missing listForKeyPrefix fails open and forge-reads the entry', async () => {
    // Asserts: the optional port method absent (omitPrefix) yields the empty
    // index, so the entry stays live and is forge-read. Cost bound: one entry,
    // one pass, zero prefix calls.
    const entry = makeEntry({ pullRequest: 1 });
    const harness = makeHarness({ records: [entry], omitPrefix: true });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(harness.prefix.calls).toBe(0);
    expect(result.outcome).toBe('completed');
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
  });

  it('a valid would-already-merged dry-run result on the entry own head excludes the entry: no forge read for it', async () => {
    // Asserts the positive direction: a row that satisfies every exact-row
    // condition (kind result, outcome dry-run, reasonCode equal to the parsed
    // would-already-merged action, this repository, a canonical pull request
    // and a 12-hex head) does exclude the matching entry, while another entry
    // without a settled row stays live and is forge-read. Cost bound: one
    // journal record, two entries, one pass, one forge read.
    const settled = makeEntry({ pullRequest: 1 });
    const live = makeEntry({ pullRequest: 2 });
    const harness = makeHarness({
      records: [settled, live],
      list: () => [dryRun(keyFor(1, HEAD12, 'would-already-merged'), 'would-already-merged')],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([live.entryId]);
  });

  it('a valid would-supersede dry-run on the entry head together with would-already-merged under another head excludes the entry', async () => {
    // Asserts the second match direction of matchesJournaledAlreadyMerged: a
    // would-already-merged dry-run under OTHER_HEAD12 alone excludes nothing,
    // but with a would-supersede dry-run on the entry own head the entry is
    // settled. Cost bound: two journal records, two entries, one pass, one
    // forge read.
    const settled = makeEntry({ pullRequest: 1 });
    const live = makeEntry({ pullRequest: 2 });
    const harness = makeHarness({
      records: [settled, live],
      list: () => [
        dryRun(keyFor(1, OTHER_HEAD12, 'would-already-merged'), 'would-already-merged'),
        dryRun(keyFor(1, HEAD12, 'would-supersede'), 'would-supersede'),
      ],
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    expect(harness.forge.calls).toBe(1);
    expect(result.entries.map((row) => row.entryId)).toEqual([live.entryId]);
  });

  it('refusal: a journal whose listForKeyPrefix read throws fails open and forge-reads the entry', async () => {
    // Asserts: reading the optional port method is itself guarded — a Proxy
    // get trap and a throwing getter on `listForKeyPrefix` each fail open to
    // the empty index instead of escaping the read as `pass-failed`; the entry
    // stays live and is forge-read. Cost bound: one O(1) trap per variant, one
    // entry, one pass per variant.
    for (const hostile of ['proxy', 'getter'] as const) {
      const entry = makeEntry({ pullRequest: 1 });
      const harness = makeHarness({
        records: [entry],
        forgeResult: pendingForge(),
        hostilePrefixAccess: hostile,
      });

      const result = await harness.useCase.runMergePass(harness.request);

      expect(result.outcome).toBe('completed');
      expect(result.reasonCode).not.toBe('pass-failed');
      expect(harness.forge.calls).toBe(1);
      expect(result.entries.map((row) => row.entryId)).toEqual([entry.entryId]);
    }
  });

  it('refusal: exhausted budget before the journal listing returns budget-exhausted without listing or forge read', async () => {
    // Asserts: the budget guard runs before the prefix read, so a spent budget
    // returns the typed budget outcome with no entries and neither port call.
    // Cost bound: two nowIso reads, no outbound call.
    let ticks = 0;
    const harness = makeHarness({
      records: [makeEntry()],
      nowIso: () => {
        ticks += 1;
        return ticks === 1 ? NOW : PAST_DEADLINE;
      },
      list: () => {
        throw new Error('listForKeyPrefix must not be called');
      },
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result).toEqual({ outcome: 'budget-exhausted', reasonCode: null, entries: [] });
    expect(harness.prefix.calls).toBe(0);
    expect(harness.forge.calls).toBe(0);
  });
});
