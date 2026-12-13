import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

// F223B6: an adopted entry's carry fact in the merge pass. A conducted entry
// and an entry with landAdoption off keep `unknown`; an adopted entry's
// refusal is journalled as `would-park` and never writes the queue or
// notifies, even with policy.shadow false.
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type { ForgeMergeReadPort, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeVerificationPort } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { CarryFirstSeenPort } from '../../ports/out/CarryFirstSeenPort.out-port.js';
import { CarryFirstSeenFileAdapter } from '../../../infrastructure/adapters/CarryFirstSeenFileAdapter.adapter.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../../domain/lane-run-journal.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';

const HEAD = '2'.repeat(40);
const REVIEWED = '1'.repeat(40);
const DIGEST = '0123456789ab';
const KEY_DIGEST = 'b'.repeat(64);
const NOW = '2026-12-12T10:00:00.000Z';
const DEADLINE = '2026-12-12T10:10:00.000Z';

const entry: MergeQueueEntryRecord = {
  version: MERGE_QUEUE_ENTRY_VERSION, entryId: '01JB0000000000000000000001', repository: { owner: 'o', repo: 'r' },
  repoDigest: DIGEST, pullRequest: 12, headOid: HEAD, state: 'queued', reason: null, attempt: 0, notBeforeIso: null,
  enqueuedAtIso: NOW, enqueuedBy: 'update', supersedes: '01JB0000000000000000000009', runId: null, attemptId: null, workOrderId: null, tier: 2,
  verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null, veto: null,
  mergeCommitOid: null, mergedAtIso: null, revision: 1,
} as MergeQueueEntryRecord;

const forgeRead: ForgeMergeReadPort = {
  async readForgeMerge(): Promise<ReadForgeMergeResult> {
    return {
      outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'clean', mergedAtIso: null,
      contexts: [{ name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null, createdAtIso: NOW }],
      unresolvedThreads: 0,
    } as ReadForgeMergeResult;
  },
  isConfigured: () => true,
} as unknown as ForgeMergeReadPort;

const verification = {
  async readVerification() { return { outcome: 'unknown', reasonCode: 'no-receipt' }; },
  async runVerification(): Promise<never> { throw new Error('unused'); },
} as unknown as MergeVerificationPort;

const halt: ConductorHaltPort = {
  async read() { return { state: 'clear', record: null }; },
  async set(): Promise<never> { throw new Error('unused'); },
};

interface Spies { writes: number; notifies: number; evidenceCalls: number }

function harness(options: { readonly runId?: string | null; readonly landAdoption?: 'off' | 'shadow' | 'live'; readonly refuse?: boolean; readonly clean?: boolean; readonly shadow?: boolean; readonly enqueuedAtIso?: string; readonly store?: CarryFirstSeenPort; readonly adoption?: 'missing'; readonly tier?: 0 | 1 | 2; readonly nowIso?: string }) {
  const spies: Spies = { writes: 0, notifies: 0, evidenceCalls: 0 };
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  let ulid = 0;
  const record = {
    schemaVersion: 1, repositoryDigest: KEY_DIGEST, pullRequest: 12, baseBranch: 'main', tier: 2, reviewedHeadOid: REVIEWED,
    receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['src/a.ts'],
    ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T09:00:00.000Z', status: 'adopted',
  };
  const deps = {
    isProxy: types.isProxy,
    queue: { async listMergeEntries() { return [{ ...entry, runId: options.runId ?? null, ...(options.tier === undefined ? {} : { tier: options.tier }), ...(options.enqueuedAtIso === undefined ? {} : { enqueuedAtIso: options.enqueuedAtIso }) }]; } },
    queueWriter: { async applyMergeTransition() { spies.writes += 1; return { status: 'written' } as never; } },
    notifier: { async notify() { spies.notifies += 1; return { outcome: 'sent' } as never; } },
    forgeRead,
    verification,
    journal,
    halt,
    newUlid: () => { ulid += 1; return `01JD${String(ulid).padStart(22, '0')}`; },
    nowIso: () => options.nowIso ?? NOW,
    ...(options.store === undefined ? {} : { carryFirstSeen: options.store }),
    adoptedCarry: {
      landAdoptionRepository: { async read() { return (options.adoption === 'missing' ? { status: 'missing' } : { status: 'ok', record }) as never; } },
      receiptCarryEvidence: {
        async readCarryEvidence() {
          spies.evidenceCalls += 1;
          // The head is a merge commit whose first parent is not the reviewed head and has one parent: a definitive refusal.
          if (options.clean === true) {
            return { ok: true, newHeadParents: [REVIEWED, '9'.repeat(40)], secondParentOnBase: true, mainRangeBaseSha: REVIEWED, automaticMergeTreeSha: HEAD, newHeadTreeSha: HEAD, prChangedPaths: ['src/a.ts'] };
          }
          return options.refuse === false
            ? { ok: false, reason: 'refused', code: 'no-mirror' }
            : { ok: true, newHeadParents: [REVIEWED], secondParentOnBase: true, mainRangeBaseSha: REVIEWED, automaticMergeTreeSha: HEAD, newHeadTreeSha: HEAD, prChangedPaths: ['src/a.ts'] };
        },
      },
      ciState: { async readHeadCiState(request: { headSha: string }) { return { headSha: request.headSha, state: 'passed', reason: 'read' }; } },
      adoptionRepositoryDigest: () => KEY_DIGEST,
    },
  } as unknown as RunMergePassDependencies;
  const policy = {
    policyRevision: 'rev-1', shadow: options.shadow === true, unattended: true, updateBranch: false, macosProcedure: null,
    requiredContexts: ['gate', 'premerge'], veto: { mode: 'off' },
    ...(options.landAdoption === undefined ? {} : { landAdoption: options.landAdoption }),
  } as unknown as MergeRepoPolicy;
  const request: RunMergePassRequest = {
    repository: { owner: 'o', repo: 'r' }, repoDigest: DIGEST, projectId: 'proj-1', policy,
    deadlineIso: options.nowIso === undefined ? DEADLINE : new Date(Date.parse(options.nowIso) + 600_000).toISOString(),
  };
  return { useCase: new RunMergePassUseCase(deps), request, spies, journal };
}

describe('RunMergePassUseCase adopted carry', () => {
  it('journals would-park for an adopted refusal with policy.shadow false: no queue write, no notification', async () => {
    const h = harness({ landAdoption: 'shadow' });
    const result = await h.useCase.runMergePass(h.request);
    expect(h.spies.evidenceCalls).toBeGreaterThan(0);
    expect(h.spies.writes).toBe(0);
    expect(h.spies.notifies).toBe(0);
    expect(result.entries.map((row) => row.decision)).toEqual(['journalled']);
    expect(result.entries[0]?.reasonCode).toBe('would-park');
    const rows = await h.journal.listForKey(result.entries[0]?.journalKey as string);
    expect(rows.some((row) => row.kind === 'result' && row.detail === 'not-a-merge-commit')).toBe(true);
  });

  it('journals a carry-evidence-timeout park as would-park only: zero writes, zero notifications, one row', async () => {
    const thirtyOneMinutesAgo = new Date(Date.parse(NOW) - 31 * 60_000).toISOString();
    for (const landAdoption of ['shadow', 'live'] as const) {
      const h = harness({ landAdoption, refuse: false, enqueuedAtIso: thirtyOneMinutesAgo });
      const result = await h.useCase.runMergePass(h.request);
      expect(h.spies.writes).toBe(0);
      expect(h.spies.notifies).toBe(0);
      expect(result.entries.map((row) => [row.decision, row.reasonCode])).toEqual([['journalled', 'would-park']]);
      const rows = await h.journal.listForKey(result.entries[0]?.journalKey as string);
      expect(rows.filter((row) => row.kind === 'result')).toHaveLength(1);
      expect(rows.some((row) => row.kind === 'result' && row.detail === 'carry-evidence-timeout')).toBe(true);
    }
  });

  it('still waits for a transient refusal inside the deadline', async () => {
    const h = harness({ landAdoption: 'shadow', refuse: false, enqueuedAtIso: new Date(Date.parse(NOW) - 29 * 60_000).toISOString() });
    const result = await h.useCase.runMergePass(h.request);
    expect(result.entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
  });

  it('takes the same would-park path when landAdoption is live', async () => {
    const h = harness({ landAdoption: 'live' });
    const result = await h.useCase.runMergePass(h.request);
    expect(h.spies.writes).toBe(0);
    expect(h.spies.notifies).toBe(0);
    expect(result.entries[0]?.reasonCode).toBe('would-park');
  });

  it('an eligible adopted carry writes nothing and notifies nothing (live policy: deferred)', async () => {
    for (const landAdoption of ['shadow', 'live'] as const) {
      const h = harness({ landAdoption, clean: true });
      const result = await h.useCase.runMergePass(h.request);
      expect(h.spies.evidenceCalls).toBeGreaterThan(0);
      expect(h.spies.writes).toBe(0);
      expect(h.spies.notifies).toBe(0);
      expect(result.entries.map((row) => row.decision)).toEqual(['live-deferred']);
      expect(result.entries[0]?.reasonCode).toBe('premerge-carry');
    }
  });

  it('keeps the legacy behaviour when landAdoption is off or absent: no evidence read', async () => {
    for (const landAdoption of ['off', undefined] as const) {
      const h = harness({ landAdoption });
      const result = await h.useCase.runMergePass(h.request);
      expect(h.spies.evidenceCalls).toBe(0);
      expect(h.spies.writes).toBe(0);
      expect(result.entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
    }
  });

  it('keeps a conducted entry on unknown with landAdoption on', async () => {
    const h = harness({ landAdoption: 'shadow', runId: 'run-01JB0000000000000000000000' });
    const result = await h.useCase.runMergePass(h.request);
    expect(h.spies.evidenceCalls).toBe(0);
    expect(result.entries.map((row) => row.reasonCode)).not.toContain('would-park');
  });

  it('waits on a transient refusal: no park, no journal row', async () => {
    const h = harness({ landAdoption: 'shadow', refuse: false });
    const result = await h.useCase.runMergePass(h.request);
    expect(h.spies.writes).toBe(0);
    expect(result.entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
  });

  it('under a shadow policy an open would-park intent from an interrupted pass is completed with the refusal code, not closed', async () => {
    const h = harness({ landAdoption: 'shadow', shadow: true });
    const key = `merge/${DIGEST}/12/${HEAD.slice(0, 12)}/would-park`;
    const seeded = await h.journal.append({
      version: LANE_RUN_JOURNAL_ENTRY_VERSION, entryId: '01JC0000000000000000000001', kind: 'intent', key, runId: null,
      recordedAtIso: NOW, mode: null, expectedRevision: null, mintedId: null, outcome: null, reasonCode: null,
      detail: null, grantId: null, state: null,
    } as never);
    expect(seeded.outcome).toBe('appended');
    const result = await h.useCase.runMergePass(h.request);
    expect(h.spies.writes).toBe(0);
    expect(result.entries.map((row) => row.reasonCode)).toEqual(['would-park']);
    const rows = await h.journal.listForKey(key);
    expect(rows.some((row) => row.kind === 'result' && row.reasonCode === 'shadow-intent-closed')).toBe(false);
    expect(rows.some((row) => row.kind === 'result' && row.detail === 'not-a-merge-commit')).toBe(true);
  });
});

describe('RunMergePassUseCase adopted carry wait clock (F223B10)', () => {
  const at = (minutes: number): string => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

  it('starts the wait at the first unknown observation, not at enqueuedAtIso', async () => {
    // Enqueued 3 hours ago: the old clock would park at once.
    const store = new CarryFirstSeenFileAdapter();
    const enqueuedAtIso = new Date(Date.parse(NOW) - 180 * 60_000).toISOString();
    const first = harness({ landAdoption: 'shadow', refuse: false, enqueuedAtIso, store });
    expect((await first.useCase.runMergePass(first.request)).entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
    const mid = harness({ landAdoption: 'shadow', refuse: false, enqueuedAtIso, store, nowIso: at(29) });
    expect((await mid.useCase.runMergePass(mid.request)).entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
    const late = harness({ landAdoption: 'shadow', refuse: false, enqueuedAtIso, store, nowIso: at(31) });
    expect((await late.useCase.runMergePass(late.request)).entries.map((row) => row.reasonCode)).toEqual(['would-park']);
  });

  it('a new head restarts the clock', async () => {
    const store = new CarryFirstSeenFileAdapter();
    const old = harness({ landAdoption: 'shadow', refuse: false, store });
    await old.useCase.runMergePass(old.request);
    const key = { repositoryDigest: KEY_DIGEST, pullRequest: 12, headOid: '3'.repeat(40) };
    expect(await store.observe(key, at(40))).toEqual({ status: 'ok', firstSeenIso: at(40) });
    const moved = await store.observe({ ...key, headOid: HEAD }, at(41));
    expect(moved).toEqual({ status: 'ok', firstSeenIso: at(41) });
  });

  it('a known carry fact clears the clock', async () => {
    const store = new CarryFirstSeenFileAdapter();
    const waiting = harness({ landAdoption: 'shadow', refuse: false, store });
    await waiting.useCase.runMergePass(waiting.request);
    const known = harness({ landAdoption: 'shadow', clean: true, store, nowIso: at(5) });
    await known.useCase.runMergePass(known.request);
    const again = await store.observe({ repositoryDigest: KEY_DIGEST, pullRequest: 12, headOid: HEAD }, at(10));
    expect(again).toEqual({ status: 'ok', firstSeenIso: at(10) });
  });

  it('an unavailable or throwing store falls back to the enqueue-time clock: bounded, still waits then parks', async () => {
    const store: CarryFirstSeenPort = { async observe() { return { status: 'unavailable' }; }, async clear() { /* none */ } };
    const throwing: CarryFirstSeenPort = { async observe() { throw new Error('x'); }, async clear() { throw new Error('x'); } };
    for (const bound of [store, throwing]) {
      const recent = harness({ landAdoption: 'shadow', refuse: false, store: bound, enqueuedAtIso: new Date(Date.parse(NOW) - 5 * 60_000).toISOString() });
      expect((await recent.useCase.runMergePass(recent.request)).entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
      const old = harness({ landAdoption: 'shadow', refuse: false, store: bound, enqueuedAtIso: new Date(Date.parse(NOW) - 31 * 60_000).toISOString() });
      expect((await old.useCase.runMergePass(old.request)).entries.map((row) => row.reasonCode)).toEqual(['would-park']);
    }
  });

  it('a failed clear never leaves a stale clock: the next unknown starts a fresh wait with no immediate park', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cfs-pass-'));
    try {
      const store = new CarryFirstSeenFileAdapter({ stateDir: dir, remove: async () => { throw new Error('denied'); } });
      const first = harness({ landAdoption: 'shadow', refuse: false, store });
      await first.useCase.runMergePass(first.request); // first seen at NOW
      const known = harness({ landAdoption: 'shadow', clean: true, store, nowIso: at(10) });
      await known.useCase.runMergePass(known.request); // known: clear fails
      const again = harness({ landAdoption: 'shadow', refuse: false, store, nowIso: at(40) });
      expect((await again.useCase.runMergePass(again.request)).entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
      const later = harness({ landAdoption: 'shadow', refuse: false, store, nowIso: at(69) });
      expect((await later.useCase.runMergePass(later.request)).entries.map((row) => row.reasonCode)).toEqual(['premerge-carry-unknown']);
      const expired = harness({ landAdoption: 'shadow', refuse: false, store, nowIso: at(71) });
      expect((await expired.useCase.runMergePass(expired.request)).entries.map((row) => row.reasonCode)).toEqual(['would-park']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('F9: an imported entry without an adoption record stays deferred, even at tier 1', async () => {
    for (const tier of [1, 2] as const) {
      const h = harness({ landAdoption: 'live', adoption: 'missing', tier });
      const result = await h.useCase.runMergePass(h.request);
      expect(h.spies.writes).toBe(0);
      expect(h.spies.notifies).toBe(0);
      expect(result.entries.map((row) => row.decision)).not.toContain('live-deferred');
      expect(result.entries.map((row) => row.reasonCode)).not.toContain('premerge-carry');
      expect(result.entries.map((row) => row.reasonCode)).not.toContain('would-post-status');
    }
  });
});
