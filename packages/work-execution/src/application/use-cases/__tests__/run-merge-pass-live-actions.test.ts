import { types } from 'node:util';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest, RunMergePassResult } from '../../ports/in/RunMergePassPort.in-port.js';
import type { MergeForgeActionRequest } from '../../ports/out/MergeForgeActionPort.out-port.js';
import type { ForgeMergeReadPort, ReadForgeMergeRequest } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { ForgeReadPort, ReadPullRequestRequest } from '../../ports/out/ForgeReadPort.out-port.js';
import type { MergeGrantResult } from '../../ports/out/MergeGrantPort.out-port.js';
import type { ReceiptCarryEvidenceResult } from '../../ports/out/ReceiptCarryEvidencePort.out-port.js';
import type { LandAdoptionReadResult } from '../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { AdoptionsGuard } from '../EnqueueMergeUseCase.use-case.js';
import type { AdoptedCarryDependencies } from '../merge-pass/premerge-carry-facts.js';
import type { LandAdoptionRecord } from '../../../domain/land-adoption.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import type { BaseBranchValue } from '../../../domain/base-branch.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import {
  buildMergeReturnedEntry,
  buildMergingEntry,
  buildReadyEntry,
  buildReleasedParkEntry,
} from '../../../domain/merge-pass-transitions.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import {
  MergeQueueRepositoryAdapter,
  mergeQueueRepositoryDigest,
} from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';
import { LandAdoptionFileRepositoryAdapter } from '../../../infrastructure/adapters/LandAdoptionFileRepositoryAdapter.adapter.js';

const OWNER = 'martinkrakowski';
const REPO = 'fleet-waves';
const OLD_REPO = 'fleet-v2';
const REPOSITORY = { owner: OWNER, repo: REPO };
const DIGEST = mergeQueueRepositoryDigest(REPOSITORY);
const OLD_DIGEST = mergeQueueRepositoryDigest({ owner: OWNER, repo: OLD_REPO });
const POLICY = 'rev-1';
const POSTER = 'premerge-bot';
const HEAD = 'a'.repeat(40);
const HEAD2 = 'b'.repeat(40);
const HEAD3 = 'c'.repeat(40);
const HEAD4 = 'd'.repeat(40);
const HEAD5 = '1'.repeat(40);
const MERGE_OID = 'e'.repeat(40);
const BASE_MS = Date.now() + 14 * 24 * 60 * 60 * 1000;
const ENQUEUED_AT = new Date(BASE_MS).toISOString();
const DEADLINE = new Date(BASE_MS + 60 * 60 * 1000).toISOString();
const MERGED_AT = new Date(BASE_MS + 1000).toISOString();
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RUN_ID = `run-${ulidAt(BASE_MS, 1)}`;

const digestOf = (spelling: string): string => createHash('sha256').update(spelling).digest('hex');
const keyOf = (pullRequest: number, head: string, retry = 0): string =>
  `merge/${DIGEST}/${pullRequest}/${head.slice(0, 12)}/merge-pr${retry === 0 ? '' : `/r${retry}`}`;

const temporaryFolders: string[] = [];

/** A new empty folder that is removed after the test. */
async function temporaryFolder(prefix: string): Promise<string> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryFolders.push(folder);
  return folder;
}

/** ULIDs with a distinct first ten characters per id, so creation order is readable. */
function ulidAt(ms: number, ordinal: number): string {
  let time = ms;
  let prefix = '';
  for (let index = 0; index < 10; index += 1) {
    prefix = ALPHABET[time % 32] + prefix;
    time = Math.floor(time / 32);
  }
  let tailValue = ordinal;
  let suffix = '';
  for (let index = 0; index < 16; index += 1) {
    suffix = ALPHABET[tailValue % 32] + suffix;
    tailValue = Math.floor(tailValue / 32);
  }
  return prefix + suffix;
}

/**
 * The store's own record of one entry, moved to another base: the v2 record a
 * chain entry is kept as. The queue store is one file, so the record is
 * rewritten where the adapter keeps it; the adapter reads it back on the next
 * list and every later write keeps the base.
 */
async function moveToBase(stateDir: string, entryId: string, base: BaseBranchValue): Promise<void> {
  const file = path.join(stateDir, 'merge-queue.json');
  const stored = JSON.parse(await fs.readFile(file, 'utf8')) as MergeQueueEntryRecord[];
  const moved = stored.map((record): MergeQueueEntryRecord =>
    record.entryId === entryId ? { ...record, version: 2, baseBranch: base } : record);
  await fs.writeFile(file, JSON.stringify(moved), 'utf8');
}

interface AdoptionQuery {
  readonly repositoryDigest: string;
  readonly pullRequest: number;
}

type AdoptionAnswer = (query: AdoptionQuery) => unknown;

function adoptionRecord(query: AdoptionQuery, mode?: 'live' | 'shadow'): LandAdoptionRecord {
  return {
    schemaVersion: 1, repositoryDigest: query.repositoryDigest, pullRequest: query.pullRequest,
    baseBranch: 'main', tier: 2, reviewedHeadOid: HEAD, receiptDigest: 'c'.repeat(64),
    receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['src/a.ts'],
    ownerOk: [], adopter: 'orchestrator', adoptedAtIso: ENQUEUED_AT, status: 'adopted',
    ...(mode === undefined ? {} : { mode }),
  };
}

type ForgeAnswer =
  | { readonly outcome: 'executed'; readonly headSha: string }
  | { readonly outcome: 'ambiguous'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly refusalKind: 'conflict' | 'protection' | 'permission' | 'other'; readonly reason: string };

type MergeWriteRequest = MergeForgeActionRequest & {
  readonly pullRequestNumber: number;
  readonly expectedHeadSha: string;
};

type PassLiveActions = NonNullable<RunMergePassDependencies['liveActions']>;
type AdoptedCarry = Pick<AdoptedCarryDependencies, 'landAdoptionRepository' | 'adoptionRepositoryDigest' | 'receiptCarryEvidence'>;
const NO_EVIDENCE = {
  readCarryEvidence: async (): Promise<ReceiptCarryEvidenceResult> => ({ ok: false, reason: 'refused', code: 'no-mirror' }),
};
const GRANT_ISSUED = {
  outcome: 'issued', requestId: 'request-1', grantId: 'grant-1',
  decisionRevision: `policy:merge@${POLICY}`, cancelledGrantIds: [],
} as const;

function liveActionsBag(overrides: Partial<PassLiveActions> = {}): PassLiveActions {
  const full: PassLiveActions = {
    journal: new LaneRunJournalAdapter(),
    forgeAction: {
      performMergeForgeAction: async () => ({ outcome: 'executed', headSha: HEAD }),
      readMergeBranchHead: async () => ({ outcome: 'not-found' }),
      isConfigured: () => true,
    },
    forgeRead: { readForgeMerge: async () => ({ outcome: 'not-found' }), isConfigured: () => true },
    mintId: () => '01JB0000000000000000000001',
    mergeGrant: { issueMergeGrant: async () => GRANT_ISSUED },
    forgePrRead: { readPullRequest: async () => ({ outcome: 'not-found' }) },
    readCutoverRecord: async () => ({ status: 'ok', record: { state: 'switched', revision: 3 } }),
    shellStop: { read: async () => ({ status: 'stopped', revision: 3 }) },
    identityConfigured: () => true,
    adoptions: { store: { read: async () => ({ status: 'missing' }) }, repositoryDigest: digestOf },
  };
  return { ...full, ...overrides } as PassLiveActions;
}

interface RigOptions {
  readonly policy?: Record<string, unknown>;
  readonly liveActions?: false | Partial<PassLiveActions>;
  readonly queueWriter?: boolean;
  readonly adoptionAnswer?: AdoptionAnswer;
  readonly carryAnswer?: AdoptionAnswer;
  readonly adoptionStore?: AdoptionsGuard['store'];
  readonly adoptedCarry?: false | AdoptedCarry;
  readonly listOverride?: (records: readonly MergeQueueEntryRecord[]) => readonly MergeQueueEntryRecord[];
  /** The store of the merge queue; absent, the queue is held in memory. */
  readonly stateDir?: string;
  /** The base partition the pass reads; absent, the pass reads the main base. */
  readonly baseBranch?: BaseBranchValue;
}

function rig(options: RigOptions = {}) {
  const queue = new MergeQueueRepositoryAdapter(options.stateDir === undefined ? {} : { stateDir: options.stateDir });
  const journal = new LaneRunJournalAdapter();
  const clock = { ms: BASE_MS + 1000 };
  let ordinal = 1;
  const ulid = (): string => ulidAt(BASE_MS + ordinal, ordinal++);
  const prs = new Map<number, { state: 'open' | 'merged' | 'closed'; headSha: string; mergedAtIso: string | null; mergeCommitOid: string | null; baseRef: string }>();
  const asked: AdoptionQuery[] = [];
  const notifications = { calls: 0 };
  const writes: MergeWriteRequest[] = [];
  const grants: unknown[] = [];
  const a = {
    forge: ((request: MergeWriteRequest): ForgeAnswer | Promise<ForgeAnswer> => ({ outcome: 'executed', headSha: request.expectedHeadSha })),
    grant: ((_request: unknown): unknown => GRANT_ISSUED),
    adoption: options.adoptionAnswer ?? ((_query: AdoptionQuery): unknown => ({ status: 'missing' })),
    beforeGrant: null as null | (() => void | Promise<void>),
    beforeForge: null as null | (() => void | Promise<void>),
    parkFails: false,
  };
  const adoptionGuard: AdoptionsGuard = {
    store: {
      async read(query): Promise<LandAdoptionReadResult> {
        asked.push(query);
        return (options.adoptionStore === undefined ? a.adoption(query) : options.adoptionStore.read(query)) as LandAdoptionReadResult;
      },
    },
    repositoryDigest: digestOf,
  };
  // The carry read has its own stand-in: the tests of the new question leave it
  // empty so that only the verdict of `adoptions` can defer an entry.
  const carryAnswer = options.carryAnswer ?? ((): unknown => ({ status: 'missing' }));
  const carryRepository = {
    async read(query: AdoptionQuery): Promise<LandAdoptionReadResult> {
      return carryAnswer(query) as LandAdoptionReadResult;
    },
  };
  const adoptedCarry: AdoptedCarry = options.adoptedCarry === false ? undefined as unknown as AdoptedCarry :
    options.adoptedCarry ?? {
      landAdoptionRepository: carryRepository,
      adoptionRepositoryDigest: (repository) => digestOf(`${repository.owner}/${repository.repo}`),
      receiptCarryEvidence: NO_EVIDENCE,
    };
  const isProxy = types.isProxy;
  const mintId = ulid;
  const forgeRead: ForgeMergeReadPort = {
    isConfigured: () => true,
    async readForgeMerge(request: ReadForgeMergeRequest) {
      const pr = prs.get(request.pullRequestNumber) ?? { state: 'open' as const, headSha: HEAD, mergedAtIso: null, mergeCommitOid: null, baseRef: 'main' };
      return {
        outcome: 'ok', prState: pr.state, liveHeadSha: pr.headSha, mergeState: 'clean',
        baseRef: pr.baseRef,
        mergedAtIso: pr.state === 'merged' ? pr.mergedAtIso : null,
        mergeCommitOid: pr.state === 'merged' ? pr.mergeCommitOid : null,
        contexts: [
          { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null },
          { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER },
        ],
        unresolvedThreads: 0,
      };
    },
  };
  const forgePrRead: Pick<ForgeReadPort, 'readPullRequest'> = {
    async readPullRequest(request: ReadPullRequestRequest) {
      const number = request.ref.kind === 'number' ? request.ref.number : null;
      const pr = number === null ? undefined : prs.get(number);
      if (number === null || pr === undefined) return { outcome: 'not-found' };
      return { outcome: 'found', pullRequest: {
        number, state: pr.state, mergeState: 'clean', headSha: pr.headSha,
        headRef: 'feature/branch', baseRef: pr.baseRef, isCrossRepository: false,
        headRepositoryOwner: OWNER, mergedAtIso: pr.mergedAtIso, closedAtIso: null, mergeCommitSha: pr.mergeCommitOid,
      } };
    },
  };
  const live = options.liveActions === false ? undefined :
    liveActionsBag({
      adoptions: adoptionGuard,
      journal, forgeRead, forgePrRead, mintId,
      mergeGrant: {
        async issueMergeGrant(request) {
          grants.push(request);
          if (a.beforeGrant !== null) await a.beforeGrant();
          return a.grant(request) as MergeGrantResult;
        },
      },
      forgeAction: {
        isConfigured: () => true,
        readMergeBranchHead: async () => ({ outcome: 'not-found' }),
        async performMergeForgeAction(request) {
          writes.push(request as MergeWriteRequest);
          if (a.beforeForge !== null) await a.beforeForge();
          return a.forge(request as MergeWriteRequest);
        },
      },
      ...(options.liveActions ?? {}),
    });
  const writer: Pick<MergeQueueRepositoryAdapter, 'applyMergeTransition'> | undefined = options.queueWriter === false ? undefined : {
    async applyMergeTransition(command) {
      if (a.parkFails && command.next.state === 'parked') throw new Error('store failed');
      return queue.applyMergeTransition(command);
    },
  };
  const useCase = new RunMergePassUseCase({
    isProxy,
    queue: {
      async listMergeEntries(query) {
        const entries = await queue.listMergeEntries(query);
        return options.listOverride === undefined ? entries : options.listOverride(entries);
      },
    },
    queueWriter: writer,
    notifier: {
      async notifyMergeEvent() {
        notifications.calls += 1;
        return { outcome: 'notified' };
      },
    },
    forgeRead,
    verification: { readVerification: async () => ({ outcome: 'unknown', reasonCode: 'no-receipt' }), runVerification: async () => ({ outcome: 'unknown', reasonCode: 'no-receipt' }) },
    journal,
    halt: { read: async () => ({ state: 'clear', record: null }) },
    newUlid: ulid,
    nowIso: () => new Date(clock.ms).toISOString(),
    adoptedCarry: options.adoptedCarry === false ? undefined : adoptedCarry,
    liveActions: live,
  });
  const policy = Object.fromEntries(
    Object.entries({
      policyRevision: POLICY, shadow: false, unattended: true, updateBranch: true,
      premergePosterLogin: POSTER, macosProcedure: null, veto: { mode: 'off' },
      ...options.policy,
    }).filter(([, value]) => value !== undefined),
  );
  const request: RunMergePassRequest = {
    repository: REPOSITORY, repoDigest: DIGEST, projectId: 'proj-1', deadlineIso: DEADLINE,
    policy: policy as unknown as MergeRepoPolicy,
    ...(options.baseBranch === undefined ? {} : { baseBranch: options.baseBranch }),
  };
  const replaceRow = async (
    entry: MergeQueueEntryRecord,
    built: ReturnType<typeof buildMergingEntry>,
  ): Promise<MergeQueueEntryRecord> => {
    if (!built.ok) throw new Error('row not built');
    const applied = await queue.applyMergeTransition({
      entryId: entry.entryId, expectedRevision: entry.revision, next: built.record, successor: null, deadlineIso: DEADLINE,
    });
    if (applied.outcome !== 'applied') throw new Error('row not written');
    return applied.record;
  };
  return {
    a, asked, clock, grants, journal, live, notifications, prs, queue, request, useCase, writes,
    async enqueue(spec: { pullRequest: number; headOid?: string; enqueuedBy?: 'conductor' | 'cli' | 'adopt'; repo?: string; runId?: string | null; ready?: boolean; base?: BaseBranchValue }) {
      const decision = await queue.enqueueMergeEntry({
        repository: { owner: OWNER, repo: spec.repo ?? REPO },
        pullRequest: spec.pullRequest, headOid: spec.headOid ?? HEAD, tier: 2,
        enqueuedBy: spec.enqueuedBy ?? 'cli', runId: spec.runId ?? null,
        entryId: ulid(), successorEntryId: ulid(), enqueuedAtIso: ENQUEUED_AT, deadlineIso: DEADLINE,
      });
      expect(decision.outcome).not.toBe('refused');
      if (decision.outcome === 'refused') throw new Error('enqueue refused');
      let record = decision.record;
      if (spec.ready === true) {
        const built = buildReadyEntry(record, {
          verifiedHeadOid: record.headOid, verifiedBy: 'contexts', policyRevision: POLICY, premergeReceiptHeadOid: null,
        });
        expect(built.ok).toBe(true);
        if (built.ok) {
          const applied = await queue.applyMergeTransition({
            entryId: record.entryId, expectedRevision: record.revision, next: built.record, successor: null, deadlineIso: DEADLINE,
          });
          expect(applied.outcome).toBe('applied');
          if (applied.outcome === 'applied') record = applied.record;
        }
      }
      prs.set(spec.pullRequest, { state: 'open', headSha: spec.headOid ?? HEAD, mergedAtIso: null, mergeCommitOid: null, baseRef: spec.base ?? 'main' });
      return record;
    },
    /** Write the merging mark of an entry into the store, as a pass does before its forge write. */
    async mark(entry: MergeQueueEntryRecord): Promise<MergeQueueEntryRecord> {
      return replaceRow(entry, buildMergingEntry(entry));
    },
    /** Take the merging mark back. */
    async unmark(entry: MergeQueueEntryRecord): Promise<MergeQueueEntryRecord> {
      return replaceRow(entry, buildMergeReturnedEntry(entry));
    },
    async drop(entryId: string) {
      return queue.dropMergeEntry({ entryId, deadlineIso: DEADLINE });
    },
    async lift(entryId: string) {
      const entry = (await queue.listMergeEntries({ repository: REPOSITORY, deadlineIso: DEADLINE })).find((row) => row.entryId === entryId);
      expect(entry?.state).toBe('parked');
      if (entry === undefined) throw new Error('parked entry not found');
      const built = buildReleasedParkEntry(entry);
      expect(built.ok).toBe(true);
      if (!built.ok) return;
      const applied = await queue.applyMergeTransition({
        entryId, expectedRevision: entry.revision, next: built.record, successor: null, deadlineIso: DEADLINE,
      });
      expect(applied.outcome).toBe('applied');
    },
    pass(): Promise<RunMergePassResult> {
      return useCase.runMergePass(request);
    },
    async stored(entryId: string): Promise<MergeQueueEntryRecord | undefined> {
      return (await queue.listMergeEntries({ deadlineIso: DEADLINE })).find((row) => row.entryId === entryId);
    },
    async journalRows(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
      return journal.listForKey(key);
    },
  };
}

type R = ReturnType<typeof rig>;
const merged = (r: R, pullRequest: number): void => {
  const pr = r.prs.get(pullRequest);
  if (pr !== undefined) {
    pr.state = 'merged';
    pr.mergedAtIso = MERGED_AT;
    pr.mergeCommitOid = MERGE_OID;
  }
};
const headOf = (r: R, pullRequest: number, headSha: string): void => {
  const pr = r.prs.get(pullRequest);
  if (pr !== undefined) pr.headSha = headSha;
};
const landPolicies = [undefined, 'shadow', 'live'] as const;

describe('RunMergePassUseCase live actions', () => {
  afterEach(async () => {
    for (const folder of temporaryFolders.splice(0)) {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  it('merges once and records the merge on the next pass', async () => {
    const r = rig({ policy: { landAdoption: 'live' } });
    const entry = await r.enqueue({ pullRequest: 1, headOid: HEAD, ready: true });

    const first = await r.pass();
    expect(first.entries).toEqual([{ entryId: entry.entryId, head12: HEAD.slice(0, 12), decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD) }]);
    expect(r.writes).toHaveLength(1);
    expect((await r.stored(entry.entryId))?.state).toBe('merging');

    merged(r, 1);
    const second = await r.pass();
    expect(second.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
    expect((await r.stored(entry.entryId))?.state).toBe('merged');
    expect(r.writes).toHaveLength(1);
  });

  it('a merge with a lost answer is recorded, not repeated', async () => {
    for (const outcome of ['merged', 'open'] as const) {
      const r = rig();
      await r.enqueue({ pullRequest: 1, ready: true });
      r.a.forge = () => ({ outcome: 'ambiguous', reason: 'time limit' });

      const first = await r.pass();
      expect(first.entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'forge-ambiguous', journalKey: keyOf(1, HEAD) });
      expect(r.writes).toHaveLength(1);

      if (outcome === 'merged') {
        merged(r, 1);
        const second = await r.pass();
        expect(second.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
        expect(r.writes).toHaveLength(1);
      } else {
        expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'merge-settling' });
        r.clock.ms += 10 * 60_000;
        expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-settled' });
        expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'forge-error', journalKey: keyOf(1, HEAD) });
        r.clock.ms += 8 * 60_000;
        r.a.forge = (request) => ({ outcome: 'executed', headSha: request.expectedHeadSha });
        expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD, 1) });
        expect(r.writes).toHaveLength(2);
      }
    }
  });

  it('a merge that did not happen is tried again after a growing pause', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, ready: true });
    r.a.forge = () => ({ outcome: 'refused', refusalKind: 'protection', reason: 'branch rule' });

    const first = await r.pass();
    expect(first.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'forge-error', journalKey: keyOf(1, HEAD) });
    const parked = await r.stored(entry.entryId);
    expect(parked).toMatchObject({ state: 'parked', reason: 'forge-error', attempt: 1, notBeforeIso: new Date(r.clock.ms + 8 * 60_000).toISOString() });

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'backoff' });
    expect(r.writes).toHaveLength(1);
    r.clock.ms += 8 * 60_000;
    r.a.forge = () => ({ outcome: 'refused', refusalKind: 'protection', reason: 'branch rule' });
    const second = await r.pass();
    expect(second.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'forge-error', journalKey: keyOf(1, HEAD, 1) });
    expect((await r.stored(entry.entryId))?.notBeforeIso).toBe(new Date(r.clock.ms + 16 * 60_000).toISOString());

    r.clock.ms += 16 * 60_000;
    r.a.forge = (request) => ({ outcome: 'executed', headSha: request.expectedHeadSha });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD, 2) });
    expect(r.writes).toHaveLength(3);
  });

  it('a refusal by a rule is decided anew from fresh facts', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, ready: true });
    r.a.forge = () => ({ outcome: 'refused', refusalKind: 'protection', reason: 'rule' });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'forge-error' });

    r.clock.ms += 8 * 60_000;
    headOf(r, 1, HEAD2);
    r.a.forge = (request) => ({ outcome: 'executed', headSha: request.expectedHeadSha });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'superseded' });
    expect(r.writes).toHaveLength(1);
    expect((await r.stored(entry.entryId))?.state).toBe('superseded');
    const successor = (await r.queue.listMergeEntries({ deadlineIso: DEADLINE })).find((row) => row.supersedes === entry.entryId);
    expect(successor).toMatchObject({ headOid: HEAD2, enqueuedBy: 'update', state: 'awaiting-checks' });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD2) });
  });

  it('a conflict drops the entry', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, runId: RUN_ID, ready: true });
    r.a.forge = () => ({ outcome: 'refused', refusalKind: 'conflict', reason: 'merge conflict' });

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'conflict', journalKey: keyOf(1, HEAD) });
    expect(await r.stored(entry.entryId)).toMatchObject({ state: 'dropped', reason: 'conflict' });
    expect(r.notifications.calls).toBe(1);
    expect(r.writes).toHaveLength(1);
  });

  it('a held entry is tried again only after the lift', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, ready: true });
    r.a.forge = () => ({ outcome: 'refused', refusalKind: 'permission', reason: 'no right' });

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'forge-refused', journalKey: keyOf(1, HEAD) });
    expect(await r.stored(entry.entryId)).toMatchObject({ state: 'parked', reason: 'forge-refused', notBeforeIso: null });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'forge-refused' });
    expect(r.writes).toHaveLength(1);

    await r.lift(entry.entryId);
    r.clock.ms += 6 * 60_000;
    r.a.forge = (request) => ({ outcome: 'executed', headSha: request.expectedHeadSha });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD, 1) });
    expect(r.writes).toHaveLength(2);
  });

  it('a ready entry of the same base merges while another entry is paused or held', async () => {
    for (const refusalKind of ['protection', 'permission'] as const) {
      const r = rig();
      const blocked = await r.enqueue({ pullRequest: 1, headOid: HEAD, ready: true });
      const ready = await r.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });
      const parkedReason = refusalKind === 'protection' ? 'forge-error' : 'forge-refused';
      r.a.forge = (request) => request.pullRequestNumber === 1
        ? { outcome: 'refused', refusalKind, reason: 'blocked' }
        : { outcome: 'executed', headSha: request.expectedHeadSha };

      const first = await r.pass();
      expect(first.entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
        [blocked.entryId, 'recorded', parkedReason],
        [ready.entryId, 'no-action', 'merge-waits'],
      ]);
      expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([1]);
      expect(await r.stored(blocked.entryId)).toMatchObject({ state: 'parked', reason: parkedReason });

      const second = await r.pass();
      expect(second.entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
        [blocked.entryId, 'no-action', refusalKind === 'protection' ? 'backoff' : 'forge-refused'],
        [ready.entryId, 'recorded', 'merge-pr'],
      ]);
      expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([1, 2]);
      expect((await r.stored(blocked.entryId))?.state).toBe('parked');

      merged(r, 2);
      expect((await r.pass()).entries[1]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
      r.clock.ms += 8 * 60_000;
      await r.lift(blocked.entryId);
      r.a.forge = (request) => ({ outcome: 'executed', headSha: request.expectedHeadSha });
      expect((await r.pass()).entries[0]).toMatchObject({
        entryId: blocked.entryId, decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD, 1),
      });
      expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([1, 2, 1]);
    }
  });

  it('an unreadable action input holds the entry once', async () => {
    const r = rig({ liveActions: { mintId: undefined } });
    const entry = await r.enqueue({ pullRequest: 1, ready: true });

    expect((await r.pass()).entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'recorded', reasonCode: 'forge-refused' });
    expect(await r.stored(entry.entryId)).toMatchObject({ state: 'parked', reason: 'forge-refused' });
    expect(r.notifications.calls).toBe(1);
    expect(r.writes).toHaveLength(0);
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'forge-refused' });
    expect(r.notifications.calls).toBe(1);

    await r.lift(entry.entryId);
    r.clock.ms += 6 * 60_000;
    let minted = 0;
    Object.defineProperty(r.live, 'mintId', {
      value: () => ulidAt(BASE_MS + 900 + minted, 900 + ++minted), enumerable: true, configurable: true, writable: true,
    });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD) });
    expect(r.writes).toHaveLength(1);
  });

  it('a crash before the park does not repeat the merge at once', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, ready: true });
    r.a.forge = () => ({ outcome: 'refused', refusalKind: 'protection', reason: 'rule' });
    r.a.parkFails = true;

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'persist-failed' });
    expect(await r.stored(entry.entryId)).toMatchObject({ state: 'ready' });
    expect(r.notifications.calls).toBe(0);
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'retry-backoff' });
    expect(r.writes).toHaveLength(1);

    r.clock.ms += 6 * 60_000;
    r.a.parkFails = false;
    r.a.forge = (request) => ({ outcome: 'executed', headSha: request.expectedHeadSha });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD, 1) });
    expect(r.writes).toHaveLength(2);
  });

  it('stops the pass when the action runs out of time', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, ready: true });
    const before = r.clock.ms;
    r.a.grant = () => {
      r.clock.ms = Date.parse(DEADLINE) + 1000;
      return GRANT_ISSUED;
    };

    const first = await r.pass();
    expect(first.outcome).toBe('budget-exhausted');
    expect(r.writes).toHaveLength(0);
    expect((await r.stored(entry.entryId))?.state).toBe('ready');

    r.clock.ms = before;
    r.a.grant = () => GRANT_ISSUED;
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
    expect(r.writes).toHaveLength(1);
  });

  it('starts one merge at a time', async () => {
    const r = rig();
    const first = await r.enqueue({ pullRequest: 1, headOid: HEAD, ready: true });
    const second = await r.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });

    const pass1 = await r.pass();
    expect(pass1.entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
      [first.entryId, 'recorded', 'merge-pr'],
      [second.entryId, 'no-action', 'merge-waits'],
    ]);
    expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([1]);

    merged(r, 1);
    const pass2 = await r.pass();
    expect(pass2.entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
      [first.entryId, 'recorded', 'already-merged'],
      [second.entryId, 'no-action', 'merge-waits'],
    ]);
    expect(r.writes).toHaveLength(1);

    const pass3 = await r.pass();
    expect(pass3.entries[0]).toMatchObject({ entryId: second.entryId, decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(2, HEAD2) });
    expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([1, 2]);

    const refused = rig();
    await refused.enqueue({ pullRequest: 1, headOid: HEAD, ready: true });
    await refused.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });
    refused.a.grant = (request) => (request as { pullRequestNumber: number }).pullRequestNumber === 1
      ? { outcome: 'refused', reason: 'no grant' }
      : GRANT_ISSUED;
    expect((await refused.pass()).entries.map((row) => row.reasonCode)).toEqual(['grant-refused', 'merge-pr']);
    expect(refused.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
  });

  it('a merging entry under another repository name holds the next merge', async () => {
    const r = rig();
    const other = await r.enqueue({ pullRequest: 1, headOid: HEAD, repo: OLD_REPO, ready: true });
    expect(other.repoDigest).toBe(OLD_DIGEST);
    const marked = await r.mark(other);
    const entry = await r.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });

    expect((await r.pass()).entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
      [entry.entryId, 'no-action', 'merge-waits'],
    ]);
    expect(r.writes).toHaveLength(0);
    expect((await r.stored(entry.entryId))?.state).toBe('ready');

    await r.unmark(marked);
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(2, HEAD2) });
    expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
  });

  it('a merging entry of another base does not hold the merge of this base', async () => {
    for (const repo of [REPO, OLD_REPO]) {
      const stateDir = await temporaryFolder('fleet-merge-queue-');
      const r = rig({ stateDir });
      const chain = await r.enqueue({ pullRequest: 1, headOid: HEAD, repo, base: 'chain/x', ready: true });
      await r.mark(chain);
      await moveToBase(stateDir, chain.entryId, 'chain/x');
      const entry = await r.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });

      expect((await r.pass()).entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
        [entry.entryId, 'recorded', 'merge-pr'],
      ]);
      expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
      expect((await r.stored(chain.entryId))?.state).toBe('merging');
    }
  });

  it('a merging entry whose base cannot be read holds the next merge', async () => {
    const list = { readable: false };
    const r = rig({
      listOverride: (records) => records.map((row) => row.pullRequest === 1 && !list.readable
        ? { ...row, version: 2, baseBranch: 'Chain/X' as BaseBranchValue }
        : row),
    });
    const other = await r.enqueue({ pullRequest: 1, headOid: HEAD, repo: OLD_REPO, ready: true });
    const marked = await r.mark(other);
    const entry = await r.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });

    expect((await r.pass()).entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
      [entry.entryId, 'live-deferred', 'needs-operator-entry'],
    ]);
    expect(r.writes).toHaveLength(0);

    list.readable = true;
    await r.unmark(marked);
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(2, HEAD2) });
    expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
  });

  it('a merging entry of the main base does not hold the merge of a chain base', async () => {
    const stateDir = await temporaryFolder('fleet-merge-queue-');
    const r = rig({ stateDir, baseBranch: 'chain/x' });
    const main = await r.enqueue({ pullRequest: 1, headOid: HEAD, ready: true });
    await r.mark(main);
    const chain = await r.enqueue({ pullRequest: 2, headOid: HEAD2, base: 'chain/x', ready: true });
    await moveToBase(stateDir, chain.entryId, 'chain/x');

    expect((await r.pass()).entries.map((row) => [row.entryId, row.decision, row.reasonCode])).toEqual([
      [chain.entryId, 'recorded', 'merge-pr'],
    ]);
    expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
    expect((await r.stored(main.entryId))?.state).toBe('merging');
  });

  it('a drop before the mark stops the merge', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, ready: true });
    r.a.beforeGrant = async () => { await r.drop(entry.entryId); };

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'entry-changed' });
    expect(await r.stored(entry.entryId)).toMatchObject({ state: 'dropped', reason: 'operator-dropped' });
    expect(r.writes).toHaveLength(0);
    expect(r.grants).toHaveLength(1);
  });

  it('a drop after the mark is refused and the merge is recorded', async () => {
    const r = rig();
    const entry = await r.enqueue({ pullRequest: 1, ready: true });
    const dropAnswer: string[] = [];
    r.a.beforeForge = async () => { dropAnswer.push((await r.drop(entry.entryId)).outcome); };

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', journalKey: keyOf(1, HEAD) });
    expect(dropAnswer).toEqual(['refused']);
    expect((await r.stored(entry.entryId))?.state).toBe('merging');
    expect(r.writes).toHaveLength(1);

    merged(r, 1);
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
    expect(await r.drop(entry.entryId)).toMatchObject({ outcome: 'refused', reason: 'unknown-entry' });
  });

  it('one failing entry does not stop the pass', async () => {
    const r = rig();
    await r.enqueue({ pullRequest: 1, headOid: HEAD, ready: true });
    await r.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });
    let reads = 0;
    if (r.live !== undefined) {
      Object.defineProperty(r.live, 'mintId', {
        enumerable: true,
        get() {
          reads += 1;
          if (reads === 1) throw new Error('binding failed');
          let minted = 0;
          return () => ulidAt(BASE_MS + 900 + minted, 900 + ++minted);
        },
      });
    }

    const result = await r.pass();
    expect(result.outcome).toBe('completed');
    expect(result.entries.map((row) => row.reasonCode)).toEqual(['entry-failed', 'merge-pr']);
    expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
  });

  it('keeps live actions deferred without the dependency', async () => {
    const r = rig({ liveActions: false });
    const entry = await r.enqueue({ pullRequest: 1, ready: true });

    expect((await r.pass()).entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'live-deferred', reasonCode: 'merge-pr' });
    expect(r.writes).toHaveLength(0);
    expect(await r.journalRows(keyOf(1, HEAD))).toHaveLength(0);
    expect((await r.stored(entry.entryId))?.state).toBe('ready');

    const noWriter = rig({ queueWriter: false });
    await noWriter.enqueue({ pullRequest: 1, ready: true });
    expect((await noWriter.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'merge-pr' });
    expect(noWriter.writes).toHaveLength(0);
  });

  it('never acts under a shadow policy', async () => {
    const plain = rig({ policy: { shadow: true }, liveActions: false });
    await plain.enqueue({ pullRequest: 1, ready: true });
    const shadow = rig({ policy: { shadow: true } });
    await shadow.enqueue({ pullRequest: 1, ready: true });

    const expected = await plain.pass();
    expect(expected.entries[0]).toMatchObject({ decision: 'journalled', reasonCode: 'would-merge', journalKey: keyOf(1, HEAD) });
    expect(await shadow.pass()).toEqual(expected);
    const rows = await plain.journalRows(keyOf(1, HEAD));
    expect(rows.map((row) => row.kind)).toEqual(['intent', 'result']);
    expect(await shadow.journalRows(keyOf(1, HEAD))).toEqual(rows);
    expect(shadow.grants).toHaveLength(0);
    expect(shadow.writes).toHaveLength(0);

    const omitted = rig({ policy: { shadow: undefined }, liveActions: { mintId: undefined } });
    const entry = await omitted.enqueue({ pullRequest: 1, ready: true });
    expect((await omitted.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'merge-pr' });
    expect((await omitted.stored(entry.entryId))?.state).toBe('ready');
    expect(omitted.notifications.calls).toBe(0);
  });

  it('keeps an adopted entry deferred', async () => {
    const off = rig({ policy: { landAdoption: undefined }, adoptedCarry: false });
    await off.enqueue({ pullRequest: 1, enqueuedBy: 'adopt', ready: true });
    expect((await off.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'needs-operator-entry' });
    expect(off.writes).toHaveLength(0);

    const on = rig({
      policy: { landAdoption: 'live' },
      carryAnswer: (query) => ({ status: 'ok', record: adoptionRecord(query, 'shadow') }),
    });
    const landed = await on.enqueue({ pullRequest: 1, ready: true });
    expect((await on.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'merge-pr' });
    expect(on.writes).toHaveLength(0);
    expect((await on.stored(landed.entryId))?.state).toBe('ready');
  });

  it('keeps an entry with a stored adoption deferred', async () => {
    for (const landAdoption of landPolicies) {
      const r = rig({
        policy: { landAdoption },
        adoptionAnswer: (query) => query.repositoryDigest === digestOf(`${OWNER}/${REPO}`) && query.pullRequest === 1
          ? { status: 'ok', record: adoptionRecord(query, 'live') }
          : { status: 'missing' },
      });
      const entry = await r.enqueue({ pullRequest: 1, ready: true });

      expect((await r.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'adopted-live' });
      expect(r.writes).toHaveLength(0);
      expect((await r.stored(entry.entryId))?.state).toBe('ready');
    }
  });

  it('keeps an entry deferred while its adoption cannot be read', async () => {
    for (const answer of ['unreadable', 'unknown-version', 'throw'] as const) {
      const r = rig({
        policy: { landAdoption: 'live' },
        adoptionAnswer: () => ({ status: 'missing' }),
        adoptedCarry: {
          adoptionRepositoryDigest: (repository) => digestOf(`${repository.owner}/${repository.repo}`),
          receiptCarryEvidence: NO_EVIDENCE,
          landAdoptionRepository: {
            async read() {
              if (answer === 'throw') throw new Error('store broken');
              return { status: answer };
            },
          },
        },
      });
      const entry = await r.enqueue({ pullRequest: 1, ready: true });
      expect((await r.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'merge-pr' });
      expect(r.writes).toHaveLength(0);
      expect((await r.stored(entry.entryId))?.state).toBe('ready');
    }
    const unbound = rig({ policy: { landAdoption: 'live' }, adoptedCarry: false });
    await unbound.enqueue({ pullRequest: 1, ready: true });
    expect((await unbound.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'merge-pr' });
    expect(unbound.writes).toHaveLength(0);

    const readable = rig({ policy: { landAdoption: 'live' } });
    await readable.enqueue({ pullRequest: 1, ready: true });
    expect((await readable.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });

    const conducted = rig({
      policy: { landAdoption: 'live' },
      adoptedCarry: {
        adoptionRepositoryDigest: (repository) => digestOf(`${repository.owner}/${repository.repo}`),
        receiptCarryEvidence: NO_EVIDENCE,
        landAdoptionRepository: { read: async () => ({ status: 'unreadable' }) },
      },
    });
    await conducted.enqueue({ pullRequest: 1, enqueuedBy: 'conductor', runId: RUN_ID, ready: true });
    expect((await conducted.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
  });

  it('keeps an entry deferred while an adoption is stored under the other repository name', async () => {
    for (const landAdoption of landPolicies) {
      const r = rig({
        policy: { landAdoption },
        adoptionAnswer: (query) => query.repositoryDigest === digestOf(`${OWNER}/${OLD_REPO}`)
          ? { status: 'ok', record: adoptionRecord(query, 'live') }
          : { status: 'missing' },
      });
      const entry = await r.enqueue({ pullRequest: 1, ready: true });
      expect((await r.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'adopted-live' });
      expect(r.writes).toHaveLength(0);
      expect(r.asked.map((query) => query.repositoryDigest)).toContain(digestOf(`${OWNER}/${OLD_REPO}`));
      expect((await r.stored(entry.entryId))?.state).toBe('ready');
    }

    const clear = rig({ policy: { landAdoption: 'live' } });
    await clear.enqueue({ pullRequest: 1, ready: true });
    expect((await clear.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
    expect(clear.writes).toHaveLength(1);
  });

  it('asks for a stored adoption before every live action and merges when there is none, whatever landAdoption says', async () => {
    for (const landAdoption of landPolicies) {
      const r = rig({ policy: { landAdoption } });
      const plain = await r.enqueue({ pullRequest: 1, ready: true });
      const withRun = await r.enqueue({ pullRequest: 2, enqueuedBy: 'conductor', runId: RUN_ID, ready: true });

      const result = await r.pass();
      expect(result.entries.map((row) => row.reasonCode)).toEqual(['merge-pr', 'merge-waits']);
      expect(r.asked).toContainEqual({ repositoryDigest: digestOf(`${OWNER}/${REPO}`), pullRequest: 1 });
      expect(r.asked).toContainEqual({ repositoryDigest: digestOf(`${OWNER}/${OLD_REPO}`), pullRequest: 1 });
      expect(r.asked).toContainEqual({ repositoryDigest: digestOf(`${OWNER}/${REPO}`), pullRequest: 2 });
      expect(r.asked).toContainEqual({ repositoryDigest: digestOf(`${OWNER}/${OLD_REPO}`), pullRequest: 2 });
      expect(plain.entryId).not.toBe(withRun.entryId);
      merged(r, 1);
      expect((await r.pass()).entries.map((row) => row.reasonCode)).toEqual(['already-merged', 'merge-waits']);
      expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
      expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([1, 2]);
    }
  });

  it('merges a pull request with an adoption that is only observed while landAdoption is off', async () => {
    const r = rig({
      policy: { landAdoption: undefined },
      adoptionAnswer: (query) => query.pullRequest === 1 ? { status: 'ok', record: adoptionRecord(query, 'shadow') } : { status: 'missing' },
    });
    await r.enqueue({ pullRequest: 1, ready: true });
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
    merged(r, 1);
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
    expect(r.writes).toHaveLength(1);
  });

  it('never merges a pull request with a live adoption as an ordinary one, also while landAdoption is off', async () => {
    for (const landAdoption of landPolicies) {
      const r = rig({
        policy: { landAdoption },
        adoptionAnswer: (query) => {
          if (query.pullRequest === 1 && query.repositoryDigest === digestOf(`${OWNER}/${REPO}`)) {
            return { status: 'ok', record: adoptionRecord(query, 'live') };
          }
          if (query.pullRequest === 2 && query.repositoryDigest === digestOf(`${OWNER}/${OLD_REPO}`)) {
            return { status: 'ok', record: adoptionRecord(query, 'live') };
          }
          return { status: 'missing' };
        },
      });
      const first = await r.enqueue({ pullRequest: 1, ready: true });
      await r.enqueue({ pullRequest: 2, enqueuedBy: 'conductor', runId: RUN_ID, ready: true });
      await r.enqueue({ pullRequest: 3, headOid: HEAD3, ready: true });

      const result = await r.pass();
      expect(result.entries.map((row) => [row.reasonCode, row.decision])).toEqual([
        ['adopted-live', 'live-deferred'],
        ['adopted-live', 'live-deferred'],
        ['merge-pr', 'recorded'],
      ]);
      expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([3]);
      expect((await r.stored(first.entryId))?.state).toBe('ready');
    }
  });

  it('names an adoption that cannot be read and lets the other pull requests go on, whatever landAdoption says', async () => {
    const bad = ['unreadable', 'unknown-version', 'other-mode', 'throw'] as const;
    for (const landAdoption of landPolicies) {
      for (const kind of bad) {
        const r = rig({
          policy: { landAdoption },
          adoptionAnswer: (query) => {
            if (query.pullRequest !== 1) return { status: 'missing' };
            if (kind === 'throw') throw new Error('store broken');
            if (kind === 'unreadable' || kind === 'unknown-version') return { status: kind };
            return { status: 'ok', record: { mode: 'unknown-mode' } };
          },
        });
        const first = await r.enqueue({ pullRequest: 1, ready: true });
        await r.enqueue({ pullRequest: 2, headOid: HEAD2, ready: true });

        const result = await r.pass();
        expect(result.entries.map((row) => [row.decision, row.reasonCode])).toEqual([
          ['live-deferred', 'adoption-unreadable'],
          ['recorded', 'merge-pr'],
        ]);
        expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
        expect((await r.stored(first.entryId))?.state).toBe('ready');

        merged(r, 2);
        expect((await r.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'adoption-unreadable' });
        r.a.adoption = () => ({ status: 'missing' });
        expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
      }
    }
  });

  it('keeps the updated successor of an adopted entry deferred', async () => {
    for (const replaced of [false, true]) {
      const r = rig({ policy: { landAdoption: undefined }, adoptedCarry: false });
      await r.enqueue({ pullRequest: 1, headOid: HEAD, enqueuedBy: 'adopt' });
      if (replaced) {
        const conductor = await r.enqueue({ pullRequest: 1, headOid: HEAD2, enqueuedBy: 'conductor' });
        expect(conductor.supersedes).not.toBeNull();
        await r.enqueue({ pullRequest: 1, headOid: HEAD3, enqueuedBy: 'cli' });
      }

      headOf(r, 1, HEAD4);
      const first = await r.pass();
      expect(first.entries.some((row) => row.reasonCode === 'superseded')).toBe(true);
      headOf(r, 1, HEAD5);
      const second = await r.pass();
      expect(second.entries.some((row) => row.reasonCode === 'superseded')).toBe(true);
      const third = await r.pass();
      expect(third.entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'needs-operator-entry', head12: HEAD5.slice(0, 12) });
      expect(r.writes).toHaveLength(0);
    }
  });

  it('keeps a conductor entry that replaced an adopted one deferred', async () => {
    for (const moveHead of [false, true]) {
      const r = rig({ policy: { landAdoption: undefined }, adoptedCarry: false });
      const adopted = await r.enqueue({ pullRequest: 1, headOid: HEAD, enqueuedBy: 'adopt' });
      const conductor = await r.enqueue({ pullRequest: 1, headOid: HEAD2, enqueuedBy: 'conductor' });
      expect(conductor).toMatchObject({ enqueuedBy: 'conductor', supersedes: adopted.entryId });

      if (moveHead) {
        headOf(r, 1, HEAD3);
        expect((await r.pass()).entries.some((row) => row.reasonCode === 'superseded')).toBe(true);
      }
      const deferred = await r.pass();
      expect(deferred.entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'needs-operator-entry' });

      await r.enqueue({ pullRequest: 2, headOid: HEAD, enqueuedBy: 'conductor' });
      await r.enqueue({ pullRequest: 2, headOid: HEAD2, enqueuedBy: 'conductor' });
      await r.enqueue({ pullRequest: 3, headOid: HEAD, enqueuedBy: 'conductor' });
      await r.enqueue({ pullRequest: 3, headOid: HEAD2, enqueuedBy: 'cli' });
      expect((await r.pass()).entries.map((row) => row.reasonCode)).toEqual(['needs-operator-entry', 'merge-pr', 'merge-waits']);
      merged(r, 2);
      expect((await r.pass()).entries.map((row) => row.reasonCode)).toEqual(['needs-operator-entry', 'already-merged', 'merge-waits']);
      expect((await r.pass()).entries[1]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
      expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2, 3]);
    }
  });

  it('keeps a fresh conductor entry deferred after an adopted one was dropped', async () => {
    const r = rig({ policy: { landAdoption: undefined }, adoptedCarry: false });
    const adopted = await r.enqueue({ pullRequest: 1, headOid: HEAD, enqueuedBy: 'adopt' });
    expect((await r.drop(adopted.entryId)).outcome).toBe('dropped');
    const conductor = await r.enqueue({ pullRequest: 1, headOid: HEAD2, enqueuedBy: 'conductor' });
    expect(conductor.supersedes).toBeNull();

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: 'needs-operator-entry' });
    expect(r.writes).toHaveLength(0);
  });

  it('keeps an entry deferred after an adopted one under the other repository name', async () => {
    const r = rig({ policy: { landAdoption: undefined }, adoptedCarry: false });
    const adopted = await r.enqueue({ pullRequest: 1, headOid: HEAD, enqueuedBy: 'adopt', repo: OLD_REPO });
    expect(adopted.repoDigest).toBe(OLD_DIGEST);
    expect((await r.drop(adopted.entryId)).outcome).toBe('dropped');
    await r.enqueue({ pullRequest: 1, headOid: HEAD2, enqueuedBy: 'conductor' });
    await r.enqueue({ pullRequest: 2, headOid: HEAD3, enqueuedBy: 'cli' });

    expect((await r.pass()).entries.map((row) => row.reasonCode)).toEqual(['needs-operator-entry', 'merge-pr']);
    expect(r.writes.map((write) => write.pullRequestNumber)).toEqual([2]);
  });

  it('keeps an updated entry deferred when its origin is not known', async () => {
    for (const wholeList of [false, true]) {
      const r = rig({
        policy: { landAdoption: undefined },
        adoptedCarry: false,
        listOverride: wholeList ? undefined : (records) => records.filter((row) => row.state !== 'superseded'),
      });
      await r.enqueue({ pullRequest: 1, headOid: HEAD, enqueuedBy: 'conductor', ready: true });
      headOf(r, 1, HEAD2);
      expect((await r.pass()).entries[0].reasonCode).toBe('superseded');
      expect((await r.queue.listMergeEntries({ deadlineIso: DEADLINE })).find((row) => row.enqueuedBy === 'update')?.supersedes).not.toBeNull();

      const result = await r.pass();
      expect(result.entries[0]).toMatchObject({
        decision: wholeList ? 'recorded' : 'live-deferred',
        reasonCode: wholeList ? 'merge-pr' : 'needs-operator-entry',
      });
      expect(r.writes).toHaveLength(wholeList ? 1 : 0);
    }
  });

  it('an updated ordinary entry still merges', async () => {
    for (const enqueuedBy of ['conductor', 'cli'] as const) {
      const r = rig({ policy: { landAdoption: undefined }, adoptedCarry: false });
      await r.enqueue({ pullRequest: 1, headOid: HEAD, enqueuedBy, ready: true });

      headOf(r, 1, HEAD2);
      expect((await r.pass()).entries[0].reasonCode).toBe('superseded');
      headOf(r, 1, HEAD3);
      expect((await r.pass()).entries[0].reasonCode).toBe('superseded');
      expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr', head12: HEAD3.slice(0, 12) });
      expect(r.writes).toHaveLength(1);
      merged(r, 1);
      expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
    }
  });

  it('merges as before when there is no store of adoptions', async () => {
    const stateDir = await temporaryFolder('fleet-live-adoptions-');
    const store = new LandAdoptionFileRepositoryAdapter({ stateDir, readOnly: true, isProxy: types.isProxy });
    let storeReads = 0;
    const countedStore = {
      async read(query: AdoptionQuery) {
        storeReads += 1;
        return store.read(query);
      },
    };
    expect(await fs.readdir(stateDir)).toEqual([]);
    const r = rig({ policy: { landAdoption: undefined }, adoptionStore: countedStore });
    await r.enqueue({ pullRequest: 1, ready: true });

    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
    expect(r.writes).toHaveLength(1);
    expect(storeReads).toBe(2);
    merged(r, 1);
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
    expect(r.writes).toHaveLength(1);
    expect(r.asked).toContainEqual({ repositoryDigest: digestOf(`${OWNER}/${REPO}`), pullRequest: 1 });
    expect(r.asked).toContainEqual({ repositoryDigest: digestOf(`${OWNER}/${OLD_REPO}`), pullRequest: 1 });
    expect(await fs.readdir(stateDir)).toEqual([]);
  });
});
