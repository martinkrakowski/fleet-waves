import { types } from 'node:util';

// F223B7: the ruleset fact of an adopted entry in the merge pass. Read once per base per pass, only for an
// adopted entry and only when the landing adoption policy is on; a refusal or a throw reads as unknown (wait).
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type { ForgeMergeReadPort, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { ForgeRulesetReadResult } from '../../ports/out/ForgeRulesetReadPort.out-port.js';
import type { MergeVerificationPort } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';

const REVIEWED = '1'.repeat(40);
const DIGEST = '0123456789ab';
const KEY_DIGEST = 'b'.repeat(64);
const NOW = '2026-12-12T10:00:00.000Z';
const DEADLINE = '2026-12-12T10:10:00.000Z';

function entry(n: number, overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION, entryId: `01JB${String(n).padStart(22, '0')}`, repository: { owner: 'o', repo: 'r' },
    repoDigest: DIGEST, pullRequest: n, headOid: REVIEWED, state: 'queued', reason: null, attempt: 0, notBeforeIso: null,
    enqueuedAtIso: NOW, enqueuedBy: 'conductor', supersedes: null, runId: null, attemptId: null, workOrderId: null, tier: 2,
    verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null, veto: null,
    mergeCommitOid: null, mergedAtIso: null, revision: 1, ...overrides,
  } as MergeQueueEntryRecord;
}

function forgeReadOf(shape: 'behind' | 'premerge-missing'): ForgeMergeReadPort {
  return {
    async readForgeMerge(): Promise<ReadForgeMergeResult> {
      const gate = { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null, createdAtIso: NOW };
      const premerge = { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: 'premerge-bot', createdAtIso: NOW };
      return {
        outcome: 'ok', prState: 'open', liveHeadSha: REVIEWED, mergeState: shape === 'behind' ? 'behind' : 'clean', mergedAtIso: null,
        contexts: shape === 'behind' ? [gate, premerge] : [gate],
        unresolvedThreads: 0,
      } as ReadForgeMergeResult;
    },
    isConfigured: () => true,
  } as unknown as ForgeMergeReadPort;
}

const verification = {
  async readVerification() { return { outcome: 'unknown', reasonCode: 'no-receipt' }; },
  async runVerification(): Promise<never> { throw new Error('unused'); },
} as unknown as MergeVerificationPort;

const halt: ConductorHaltPort = { async read() { return { state: 'clear', record: null }; }, async set(): Promise<never> { throw new Error('unused'); } };

function harness(options: {
  readonly entries: readonly MergeQueueEntryRecord[];
  readonly landAdoption?: 'off' | 'shadow' | 'live';
  readonly ruleset?: ForgeRulesetReadResult | 'throw';
  readonly forge?: 'behind' | 'premerge-missing';
}) {
  const counts = { ruleset: 0 };
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  let ulid = 0;
  const deps = {
    isProxy: types.isProxy,
    queue: { async listMergeEntries() { return options.entries; } },
    forgeRead: forgeReadOf(options.forge ?? 'behind'), verification, journal, halt,
    newUlid: () => { ulid += 1; return `01JD${String(ulid).padStart(22, '0')}`; },
    nowIso: () => NOW,
    adoptedCarry: {
      landAdoptionRepository: {
        async read(key: { pullRequest: number }) {
          return { status: 'ok', record: {
            schemaVersion: 1, repositoryDigest: KEY_DIGEST, pullRequest: key.pullRequest, baseBranch: 'main', tier: 2, reviewedHeadOid: REVIEWED,
            receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['src/a.ts'],
            ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T09:00:00.000Z', status: 'adopted',
          } } as never;
        },
      },
      receiptCarryEvidence: { async readCarryEvidence() { return { ok: false, reason: 'refused', code: 'no-mirror' } as never; } },
      adoptionRepositoryDigest: () => KEY_DIGEST,
    },
    forgeRulesetRead: {
      async readBranchUpToDateRequired() {
        counts.ruleset += 1;
        if (options.ruleset === 'throw') {
          throw new Error('forge exploded');
        }
        return options.ruleset ?? { status: 'read', branchUpToDateRequired: true };
      },
    },
  } as unknown as RunMergePassDependencies;
  const policy = {
    policyRevision: 'rev-1', shadow: false, unattended: true, updateBranch: true, macosProcedure: null, premergePosterLogin: 'premerge-bot',
    requiredContexts: ['gate', 'premerge'], veto: { mode: 'off' },
    ...(options.landAdoption === undefined ? {} : { landAdoption: options.landAdoption }),
  } as unknown as MergeRepoPolicy;
  const request: RunMergePassRequest = { repository: { owner: 'o', repo: 'r' }, repoDigest: DIGEST, projectId: 'proj-1', policy, deadlineIso: DEADLINE };
  return { useCase: new RunMergePassUseCase(deps), request, counts };
}

describe('RunMergePassUseCase conducted entries with landing adoption on', () => {
  const CONDUCTED = 'run-01JB0000000000000000000000';

  it.each([
    ['a conducted BEHIND entry', 'behind', { tier: 2 }],
    ['a conducted tier 1 entry with premerge missing', 'premerge-missing', { tier: 1 }],
    ['a conducted tier 0 update entry with premerge missing', 'premerge-missing', { tier: 0, enqueuedBy: 'update', supersedes: '01JB0000000000000000000009' }],
  ] as const)('returns the same full result for %s whether landAdoption is off, shadow or live', async (_name, forge, overrides) => {
    const entries = [entry(1, { runId: CONDUCTED, ...overrides } as Partial<MergeQueueEntryRecord>)];
    const off = await (async () => { const h = harness({ entries, forge, landAdoption: 'off' }); return h.useCase.runMergePass(h.request); })();
    for (const landAdoption of ['shadow', 'live'] as const) {
      const h = harness({ entries, forge, landAdoption });
      expect(await h.useCase.runMergePass(h.request)).toEqual(off);
      expect(h.counts.ruleset).toBe(0);
    }
    const absent = harness({ entries, forge });
    expect(await absent.useCase.runMergePass(absent.request)).toEqual(off);
  });
});

describe('RunMergePassUseCase adopted ruleset fact', () => {
  it('updates an adopted BEHIND entry when the base requires up-to-date branches', async () => {
    const h = harness({ entries: [entry(1)], landAdoption: 'shadow', ruleset: { status: 'read', branchUpToDateRequired: true } });
    const result = await h.useCase.runMergePass(h.request);
    expect(result.entries.map((row) => row.reasonCode)).toEqual(['update-branch']);
    expect(h.counts.ruleset).toBe(1);
  });

  it('never updates an adopted BEHIND entry when the base does not require up-to-date branches', async () => {
    const h = harness({ entries: [entry(1)], landAdoption: 'shadow', ruleset: { status: 'read', branchUpToDateRequired: false } });
    const result = await h.useCase.runMergePass(h.request);
    expect(result.entries.map((row) => row.reasonCode)).not.toContain('update-branch');
  });

  it('waits ruleset-unknown when the ruleset answer is unknown, refused or throws', async () => {
    for (const ruleset of [{ status: 'read', branchUpToDateRequired: 'unknown' }, { status: 'refused', reason: 'not-configured' }, 'throw'] as const) {
      const h = harness({ entries: [entry(1)], landAdoption: 'live', ruleset: ruleset as ForgeRulesetReadResult | 'throw' });
      const result = await h.useCase.runMergePass(h.request);
      expect(result.entries.map((row) => row.reasonCode)).toEqual(['ruleset-unknown']);
    }
  });

  it('reads the ruleset once per base per pass for several adopted entries', async () => {
    const h = harness({ entries: [entry(1), entry(2), entry(3)], landAdoption: 'shadow' });
    await h.useCase.runMergePass(h.request);
    expect(h.counts.ruleset).toBe(1);
    await h.useCase.runMergePass(h.request);
    expect(h.counts.ruleset).toBe(2);
  });

  it('does not read the ruleset when landAdoption is off or absent, and does not update differently', async () => {
    for (const landAdoption of ['off', undefined] as const) {
      const h = harness({ entries: [entry(1)], landAdoption, ruleset: { status: 'read', branchUpToDateRequired: false } });
      const result = await h.useCase.runMergePass(h.request);
      expect(h.counts.ruleset).toBe(0);
      expect(result.entries.map((row) => row.reasonCode)).toEqual(['update-branch']);
    }
  });

  it('leaves a conducted entry alone with landAdoption on: no ruleset read, still updated', async () => {
    const h = harness({ entries: [entry(1, { runId: 'run-01JB0000000000000000000000' })], landAdoption: 'live', ruleset: { status: 'read', branchUpToDateRequired: false } });
    const result = await h.useCase.runMergePass(h.request);
    expect(h.counts.ruleset).toBe(0);
    expect(result.entries.map((row) => row.reasonCode)).toEqual(['update-branch']);
  });
});
