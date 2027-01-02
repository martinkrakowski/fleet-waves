// Shared times, records, requests and stand-ins of the ManageCutoverUseCase tests.
import { expect, vi, type MockInstance } from 'vitest';

import { CutoverJournalAdapter } from '../../../infrastructure/adapters/CutoverJournalAdapter.adapter.js';
import { CutoverRecordRepositoryAdapter } from '../../../infrastructure/adapters/CutoverRecordRepositoryAdapter.adapter.js';
import { DaemonPauseAdapter } from '../../../infrastructure/adapters/DaemonPauseAdapter.adapter.js';
import { KillallTrainPauseAdapter } from '../../../infrastructure/adapters/KillallTrainPauseAdapter.adapter.js';
import { MergeQueueRepositoryAdapter } from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';
import type { MergePolicyRepository } from '../../../application/ports/out/MergePolicyPort.out-port.js';
import { sha256HexDigest } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import {
  CUTOVER_RETIREMENT_SCRIPTS,
  CUTOVER_ROLLBACK_WINDOW_MS,
  CUTOVER_SHADOW_CRITERIA,
  CUTOVER_SHADOW_MIN_MERGES,
  type CutoverRecord,
} from '../../../domain/cutover-records.js';
import { ManageCutoverUseCase, type ManageCutoverDependencies } from '../ManageCutoverUseCase.use-case.js';

export const SWITCHED_AT = '2026-11-03T12:00:00.000Z';
export const NOW = '2026-11-05T12:00:00.000Z';
export const LATER = '2026-11-05T13:00:00.000Z';
export const EARLIER_DEADLINE = '2026-11-05T11:00:00.000Z';
export const FUTURE_DEADLINE = '2026-11-05T18:00:00.000Z';
export const PLAN_DIGEST = 'b'.repeat(64);
export const AT_WINDOW_NOW = new Date(Date.parse(SWITCHED_AT) + CUTOVER_ROLLBACK_WINDOW_MS).toISOString();
export const INSIDE_WINDOW_NOW = new Date(Date.parse(SWITCHED_AT) + CUTOVER_ROLLBACK_WINDOW_MS - 1).toISOString();
/** Past the rollback window of a switch performed at `NOW`. */
export const AFTER_SWITCH_WINDOW = new Date(Date.parse(NOW) + CUTOVER_ROLLBACK_WINDOW_MS + 86_400_000).toISOString();
export const AFTER_WINDOW_NOW = new Date(Date.parse(SWITCHED_AT) + CUTOVER_ROLLBACK_WINDOW_MS + 3 * 86_400_000).toISOString();

// Built at runtime so no literal token shape appears in source.
export const LEGACY_ONLY_SECRET = 'xox' + 's-' + '1234567890';
export const LANE_ONLY_SECRET = 'github' + '_pat_' + 'y'.repeat(28);
export const GITHUB_SECRET = 'gh' + 'p_' + 'x'.repeat(28);

export function switchedRecord(revision = 1, trainPauseSetByCutover = true): CutoverRecord {
  return {
    schemaVersion: 1,
    revision,
    state: 'switched',
    updatedAtIso: SWITCHED_AT,
    switchedAtIso: SWITCHED_AT,
    rolledBackAtIso: null,
    retiredAtIso: null,
    relaunchPlanDigest: PLAN_DIGEST,
    trainPauseSetByCutover,
  };
}

export function ulid(sequence: number): string {
  return `0${String(sequence).padStart(25, '0')}`;
}

export interface Harness {
  readonly repo: CutoverRecordRepositoryAdapter;
  readonly journal: CutoverJournalAdapter;
  readonly daemonPause: DaemonPauseAdapter;
  readonly trainPause: KillallTrainPauseAdapter;
  readonly mergeQueue: MergeQueueRepositoryAdapter;
  readonly shadowParkJournal: CutoverJournalAdapter;
  readonly clock: { now: string };
  readonly deps: ManageCutoverDependencies;
  readonly useCase: ManageCutoverUseCase;
  readonly spies: {
    readonly daemonPauseWrite: MockInstance<DaemonPauseAdapter['write']>;
    readonly trainPauseSet: MockInstance<KillallTrainPauseAdapter['set']>;
    readonly compareAndSet: MockInstance<CutoverRecordRepositoryAdapter['compareAndSet']>;
    readonly journalAppend: MockInstance<CutoverJournalAdapter['append']>;
    readonly repoRead: MockInstance<CutoverRecordRepositoryAdapter['read']>;
    readonly journalList: MockInstance<CutoverJournalAdapter['listByKeyPrefix']>;
    readonly shadowParkAppend: MockInstance<CutoverJournalAdapter['append']>;
    readonly shadowParkList: MockInstance<CutoverJournalAdapter['listByKeyPrefix']>;
    readonly listMergeEntries: MockInstance<MergeQueueRepositoryAdapter['listMergeEntries']>;
    readonly applyMergeTransition: MockInstance<MergeQueueRepositoryAdapter['applyMergeTransition']>;
  };
}

interface HarnessOptions {
  readonly stateDir?: string;
  readonly seed?: CutoverRecord | null;
  readonly daemonStatus?: ManageCutoverDependencies['daemonStatus'];
  /** Pauses the daemon before the spies are created, so `daemonPauseWrite` starts at zero calls. */
  readonly daemonPaused?: boolean;
}

export async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const { stateDir } = options;
  const clock = { now: NOW };
  const repo = new CutoverRecordRepositoryAdapter({ stateDir, nowIso: () => clock.now });
  const journal = new CutoverJournalAdapter({ stateDir });
  const daemonPause = new DaemonPauseAdapter({ stateDir });
  const trainPause = new KillallTrainPauseAdapter({ stateDir });
  // SW2b2: the merge queue the switch releases shadow parks through, and the
  // separate shadow-park journal (`shadow-park-journal.json` on disk), never
  // the cutover journal.
  const mergeQueue = new MergeQueueRepositoryAdapter({ stateDir });
  const shadowParkJournal = new CutoverJournalAdapter({
    stateDir,
    ...(stateDir !== undefined ? { fileName: 'shadow-park-journal.json' } : {}),
    shadowPark: true,
  });
  const seed = options.seed === undefined ? switchedRecord(1) : options.seed;
  if (seed !== null) {
    await repo.compareAndSet({ expectedRevision: seed.revision - 1, next: seed });
    if (seed.trainPauseSetByCutover) {
      await trainPause.set({ paused: true, nowIso: SWITCHED_AT });
    }
  }
  if (options.daemonPaused === true) {
    await daemonPause.write(true, NOW);
  }
  let sequence = 0;
  const deps: ManageCutoverDependencies = {
    cutoverRepo: repo,
    cutoverJournal: journal,
    daemonStatus: options.daemonStatus ?? { read: async () => ({ status: 'missing' }) },
    daemonPauseRead: stateDir === undefined ? daemonPause : new DaemonPauseAdapter({ stateDir, readOnly: true }),
    daemonPause,
    trainPauseRead: stateDir === undefined ? trainPause : new KillallTrainPauseAdapter({ stateDir, readOnly: true }),
    trainPause,
    shadowParkJournal,
    computeDigest: sha256HexDigest,
    mintEntryId: () => ulid((sequence += 1)),
    nowIso: () => clock.now,
    readRetirementLedger: async () => ({ status: 'ok', ledger: validRetirementLedger() }),
  };
  const spies = {
    daemonPauseWrite: vi.spyOn(daemonPause, 'write'),
    trainPauseSet: vi.spyOn(trainPause, 'set'),
    compareAndSet: vi.spyOn(repo, 'compareAndSet'),
    journalAppend: vi.spyOn(journal, 'append'),
    repoRead: vi.spyOn(repo, 'read'),
    journalList: vi.spyOn(journal, 'listByKeyPrefix'),
    shadowParkAppend: vi.spyOn(shadowParkJournal, 'append'),
    shadowParkList: vi.spyOn(shadowParkJournal, 'listByKeyPrefix'),
    listMergeEntries: vi.spyOn(mergeQueue, 'listMergeEntries'),
    applyMergeTransition: vi.spyOn(mergeQueue, 'applyMergeTransition'),
  };
  return {
    repo,
    journal,
    daemonPause,
    trainPause,
    mergeQueue,
    shadowParkJournal,
    clock,
    deps,
    useCase: new ManageCutoverUseCase(deps),
    spies,
  };
}

export function resetSpies(h: Harness): void {
  for (const spy of Object.values(h.spies)) spy.mockClear();
}

export function totalWriteCalls(h: Harness): number {
  const { daemonPauseWrite, trainPauseSet, compareAndSet, journalAppend } = h.spies;
  return daemonPauseWrite.mock.calls.length + trainPauseSet.mock.calls.length + compareAndSet.mock.calls.length + journalAppend.mock.calls.length;
}

export function rollbackRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { move: 'rollback', expectedRevision: 1, operationId: 'op-1', nowIso: NOW, ...overrides };
}

export function shadowRecord(revision = 1): CutoverRecord {
  return {
    schemaVersion: 1,
    revision,
    state: 'shadow',
    updatedAtIso: SWITCHED_AT,
    switchedAtIso: null,
    rolledBackAtIso: null,
    retiredAtIso: null,
    relaunchPlanDigest: null,
    trainPauseSetByCutover: false,
  };
}

export function rolledBackRecord(revision = 1): CutoverRecord {
  return { ...switchedRecord(revision), state: 'rolled-back', rolledBackAtIso: NOW, trainPauseSetByCutover: false };
}

export function switchRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    move: 'switch',
    expectedRevision: 0,
    operationId: 'op-1',
    relaunchPlanDigest: PLAN_DIGEST,
    nowIso: NOW,
    ...overrides,
  };
}

export function retireRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { move: 'retire', expectedRevision: 1, operationId: 'op-1', nowIso: AT_WINDOW_NOW, ...overrides };
}

/** One all-pass day on the UTC date of `nowIso`. */
export function shadowEvidence(nowIso: string, verdictOverrides: Record<string, string> = {}): Record<string, unknown> {
  const base = Date.parse(nowIso);
  const days = [0].map((back) => {
    const verdicts: Record<string, string> = {};
    for (const id of CUTOVER_SHADOW_CRITERIA) verdicts[id] = 'pass';
    return { day: new Date(base - back * 86_400_000).toISOString().slice(0, 10), verdicts };
  });
  for (const [id, verdict] of Object.entries(verdictOverrides)) {
    (days[0].verdicts as Record<string, string>)[id] = verdict;
  }
  return { merges: CUTOVER_SHADOW_MIN_MERGES, days };
}

export function useCaseWithReaders(h: Harness, overrides: Parameters<typeof readers>[0] = {}): ManageCutoverUseCase {
  return new ManageCutoverUseCase({ ...h.deps, mergeQueue: h.mergeQueue, ...readers(overrides) });
}

/** A switch refused before any port write: no pause set, no record save, no journal entry. */
export function expectNoSwitchWrites(h: Harness): void {
  expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
  expect(h.spies.compareAndSet).not.toHaveBeenCalled();
  expect(h.spies.journalAppend).not.toHaveBeenCalled();
}

export type ShadowEvidenceReader = NonNullable<ManageCutoverDependencies['readShadowEvidence']>;
export type UnrecordedLanesCounter = NonNullable<ManageCutoverDependencies['countUnrecordedLanes']>;
type RetirementLedgerReader = NonNullable<ManageCutoverDependencies['readRetirementLedger']>;

interface LedgerRow {
  readonly script: string;
  readonly verified: boolean;
  readonly evidenceLink: string;
}

/** One verified row with an evidence link for every §1 cutover-plan script. */
export function validRetirementLedger(
  rowOverrides: Record<number, Partial<LedgerRow>> = {},
): { readonly schemaVersion: number; readonly rows: LedgerRow[] } {
  const rows: LedgerRow[] = CUTOVER_RETIREMENT_SCRIPTS.map((script) => ({
    script,
    verified: true,
    evidenceLink: `docs/planning/2026-11-03_cutover-plan.md §1 ${script} adopted attempt`,
  }));
  for (const [index, override] of Object.entries(rowOverrides)) {
    rows[Number(index)] = { ...rows[Number(index)], ...override };
  }
  return { schemaVersion: 1, rows };
}

export type MergePolicyReader = NonNullable<ManageCutoverDependencies['mergePolicy']>;

/** One merge-policy repository entry, shadow or not. */
export function policyRepo(owner: string, repo: string, shadow: boolean): MergePolicyRepository {
  return {
    owner,
    repo,
    repositoryKey: `${owner}/${repo}`,
    projectId: 'project-1',
    shadow,
    unattended: true,
    requiredContexts: [],
    updateBranch: false,
    macosProcedure: null,
    maxAttempts: 3,
    checksGraceMinutes: 5,
    veto: { mode: 'shadow', holdConfidence: 0.8 },
  };
}

export function readers(overrides: {
  readShadowEvidence?: ShadowEvidenceReader;
  countUnrecordedLanes?: UnrecordedLanesCounter;
  readRetirementLedger?: RetirementLedgerReader;
  mergePolicy?: MergePolicyReader;
} = {}): {
  readShadowEvidence: ShadowEvidenceReader;
  countUnrecordedLanes: UnrecordedLanesCounter;
  readRetirementLedger: RetirementLedgerReader;
  mergePolicy: MergePolicyReader;
} {
  return {
    readShadowEvidence: async () => ({ status: 'ok', evidence: shadowEvidence(NOW) }),
    countUnrecordedLanes: async () => ({ status: 'ok', unrecorded: 0, unknownListings: 0 }),
    readRetirementLedger: async () => ({ status: 'ok', ledger: validRetirementLedger() }),
    // SW2b2 default: a valid policy that marks no repository shadow, so the
    // existing switch tests keep passing with no park planned at all.
    mergePolicy: {
      readMergePolicy: async () => ({
        outcome: 'known',
        policyRevision: 'pol-1',
        repositories: [],
        daemon: { intervalSeconds: 60, budgetSeconds: 60, settleSeconds: 30, chainRefresh: 'shadow' },
      }),
    },
    ...overrides,
  };
}

export async function journalEntries(h: Harness, key: string): Promise<readonly { kind: string; outcome?: string }[]> {
  const listed = await h.journal.listByKeyPrefix(key);
  return listed.outcome === 'listed' ? listed.entries.filter((entry) => entry.key === key) : [];
}

/** The `trainPauseSetByCutover` flag of the stored switched record. */
export async function savedPauseOwnership(h: Harness): Promise<boolean | 'no-switched-record'> {
  const read = await h.repo.read();
  return read.status === 'ok' && read.record.state === 'switched' ? read.record.trainPauseSetByCutover : 'no-switched-record';
}
