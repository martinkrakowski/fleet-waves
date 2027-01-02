// The switch records `switched` only after the shell train has answered its stop mark.
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi, type MockInstance } from 'vitest';

import { sha256HexDigest } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { CutoverJournalAdapter } from '../../../infrastructure/adapters/CutoverJournalAdapter.adapter.js';
import { CutoverRecordRepositoryAdapter } from '../../../infrastructure/adapters/CutoverRecordRepositoryAdapter.adapter.js';
import { DaemonPauseAdapter } from '../../../infrastructure/adapters/DaemonPauseAdapter.adapter.js';
import { KillallTrainPauseAdapter } from '../../../infrastructure/adapters/KillallTrainPauseAdapter.adapter.js';
import { MergeQueueRepositoryAdapter } from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';
import { ShellTrainStopAdapter } from '../../../infrastructure/adapters/ShellTrainStopAdapter.adapter.js';
import { CUTOVER_RETIREMENT_SCRIPTS, CUTOVER_SHADOW_CRITERIA, CUTOVER_SHADOW_MIN_MERGES, type CutoverRecord } from '../../../domain/cutover-records.js';
import { mergeOwnerOf, type MergeOwner, type ShellStopRead } from '../../../domain/merge-owner.js';
import type { ShellTrainStopPort, ShellTrainStopWriteResult } from '../../ports/out/ShellTrainStopPort.out-port.js';
import { ManageCutoverUseCase, type ManageCutoverDependencies } from '../ManageCutoverUseCase.use-case.js';

const NOW = '2026-11-05T12:00:00.000Z';
const SWITCHED_AT = '2026-11-03T12:00:00.000Z';
const PLAN_DIGEST = 'b'.repeat(64);

function ulid(sequence: number): string {
  return `0${String(sequence).padStart(25, '0')}`;
}

function shadowRecord(revision = 1): CutoverRecord {
  return {
    schemaVersion: 1, revision, state: 'shadow', updatedAtIso: SWITCHED_AT, switchedAtIso: null,
    rolledBackAtIso: null, retiredAtIso: null, relaunchPlanDigest: null, trainPauseSetByCutover: false,
  };
}

function switchRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { move: 'switch', expectedRevision: 0, operationId: 'op-1', relaunchPlanDigest: PLAN_DIGEST, nowIso: NOW, ...overrides };
}

function switchedRecord(revision = 1, trainPauseSetByCutover = false): CutoverRecord {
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

function rollbackRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { move: 'rollback', expectedRevision: 1, operationId: 'op-1', nowIso: NOW, ...overrides };
}

/** One all-pass day on the UTC date of `NOW`. */
function shadowEvidence(): Record<string, unknown> {
  const verdicts: Record<string, string> = {};
  for (const id of CUTOVER_SHADOW_CRITERIA) verdicts[id] = 'pass';
  return { merges: CUTOVER_SHADOW_MIN_MERGES, days: [{ day: NOW.slice(0, 10), verdicts }] };
}

/**
 * In-memory stand-in of the shell train's stop port. Keeps a revision and an
 * answer flag, records every call, and lets a test force refusals, answers or
 * side effects while it reads.
 */
class ShellStopStandIn implements ShellTrainStopPort {
  revision: number | null = null;
  answer = false;
  autoAnswer = false;
  lifted: number | null = null;
  nextRequestStopResult: ShellTrainStopWriteResult | null = null;
  requestStopThrows = false;
  readResult: ShellStopRead | null = null;
  readThrows = false;
  requestHook: (() => void) | null = null;
  readHook: (() => Promise<void> | void) | null = null;
  liftThrows = false;
  liftThrowsOnce = false;
  nextLiftResult: ShellTrainStopWriteResult | null = null;
  liftHook: (() => void) | null = null;

  constructor(readonly events: string[] = []) {}

  async requestStop(request: { readonly revision: number; readonly nowIso: string }): Promise<ShellTrainStopWriteResult> {
    this.events.push('requestStop');
    this.requestHook?.();
    if (this.requestStopThrows) throw new Error('stop request failed');
    if (this.nextRequestStopResult !== null) return this.nextRequestStopResult;
    if (this.lifted !== null && this.lifted >= request.revision) return { outcome: 'refused', reason: 'newer-stop' };
    if (this.revision === request.revision) return { outcome: 'unchanged' };
    this.revision = request.revision;
    this.answer = this.autoAnswer;
    return { outcome: 'changed' };
  }

  async read(): Promise<ShellStopRead> {
    this.events.push('read');
    if (this.readHook !== null) await this.readHook();
    if (this.readThrows) throw new Error('stop read failed');
    if (this.readResult !== null) return this.readResult;
    if (this.revision === null) return { status: 'running', revision: this.lifted };
    return { status: this.answer ? 'stopped' : 'stopping', revision: this.revision };
  }

  async lift(request: { readonly revision: number; readonly nowIso: string }): Promise<ShellTrainStopWriteResult> {
    this.events.push('lift');
    this.liftHook?.();
    if (this.liftThrowsOnce) {
      this.liftThrowsOnce = false;
      throw new Error('lift failed once');
    }
    if (this.liftThrows) throw new Error('lift failed');
    if (this.nextLiftResult !== null) return this.nextLiftResult;
    if (this.revision !== null && this.revision > request.revision) {
      return { outcome: 'refused', reason: 'newer-stop' };
    }
    if (this.revision === null) {
      if (this.lifted === request.revision) return { outcome: 'unchanged' };
      this.lifted = request.revision;
      return { outcome: 'unchanged' };
    }
    this.lifted = request.revision;
    this.revision = null;
    this.answer = false;
    return { outcome: 'changed' };
  }
}

interface Harness {
  readonly repo: CutoverRecordRepositoryAdapter;
  readonly journal: CutoverJournalAdapter;
  readonly trainPause: KillallTrainPauseAdapter;
  readonly mergeQueue: MergeQueueRepositoryAdapter;
  readonly shell: ShellStopStandIn;
  readonly deps: ManageCutoverDependencies;
  readonly spies: {
    readonly trainPauseSet: MockInstance<KillallTrainPauseAdapter['set']>;
    readonly compareAndSet: MockInstance<CutoverRecordRepositoryAdapter['compareAndSet']>;
    readonly journalAppend: MockInstance<CutoverJournalAdapter['append']>;
  };
}

async function harness(
  options: {
    readonly daemonPaused?: boolean;
    readonly shell?: ShellStopStandIn;
    readonly platformMergeIdle?: ManageCutoverDependencies['platformMergeIdle'];
  } = {},
): Promise<Harness> {
  const shell = options.shell ?? new ShellStopStandIn();
  const repo = new CutoverRecordRepositoryAdapter({ nowIso: () => NOW });
  const journal = new CutoverJournalAdapter({});
  const daemonPause = new DaemonPauseAdapter({});
  const trainPause = new KillallTrainPauseAdapter({});
  const mergeQueue = new MergeQueueRepositoryAdapter({});
  const shadowParkJournal = new CutoverJournalAdapter({ shadowPark: true });
  let sequence = 0;
  const deps: ManageCutoverDependencies = {
    cutoverRepo: repo, cutoverJournal: journal, daemonStatus: { read: async () => ({ status: 'missing' }) },
    daemonPauseRead: daemonPause, daemonPause, trainPauseRead: trainPause, trainPause, shadowParkJournal,
    computeDigest: sha256HexDigest, mintEntryId: () => ulid((sequence += 1)), nowIso: () => NOW, shellStop: shell,
    ...(options.platformMergeIdle === undefined ? {} : { platformMergeIdle: options.platformMergeIdle }),
  };
  if (options.daemonPaused === true) await daemonPause.write(true, NOW);
  const spies = {
    trainPauseSet: vi.spyOn(trainPause, 'set'),
    compareAndSet: vi.spyOn(repo, 'compareAndSet'),
    journalAppend: vi.spyOn(journal, 'append'),
  };
  return { repo, journal, trainPause, mergeQueue, shell, deps, spies };
}

type ReaderOverrides = {
  readShadowEvidence?: NonNullable<ManageCutoverDependencies['readShadowEvidence']>;
  countUnrecordedLanes?: NonNullable<ManageCutoverDependencies['countUnrecordedLanes']>;
  mergePolicy?: NonNullable<ManageCutoverDependencies['mergePolicy']>;
};

function readers(overrides: ReaderOverrides = {}) {
  return {
    readShadowEvidence: async () => ({ status: 'ok' as const, evidence: shadowEvidence() }),
    countUnrecordedLanes: async () => ({ status: 'ok' as const, unrecorded: 0, unknownListings: 0 }),
    mergePolicy: {
      readMergePolicy: async () => ({
        outcome: 'known' as const, policyRevision: 'pol-1', repositories: [],
        daemon: { intervalSeconds: 60, budgetSeconds: 60, settleSeconds: 30, chainRefresh: 'shadow' as const },
      }),
    },
    ...overrides,
  };
}

function useCaseWithReaders(h: Harness, overrides: ReaderOverrides = {}): ManageCutoverUseCase {
  return new ManageCutoverUseCase({ ...h.deps, mergeQueue: h.mergeQueue, ...readers(overrides) });
}

const SHADOW_POLICY: NonNullable<ManageCutoverDependencies['mergePolicy']> = {
  readMergePolicy: async () => ({
    outcome: 'known', policyRevision: 'pol-1',
    repositories: [{
      owner: 'octo', repo: 'repo', repositoryKey: 'octo/repo', projectId: 'project-1', shadow: true, unattended: true,
      requiredContexts: [], updateBranch: false, macosProcedure: null, maxAttempts: 3, checksGraceMinutes: 5,
      veto: { mode: 'shadow', holdConfidence: 0.8 },
    }],
    daemon: { intervalSeconds: 60, budgetSeconds: 60, settleSeconds: 30, chainRefresh: 'shadow' },
  }),
};

/** Puts one entry of the shadow repository into the queue and parks it. */
async function parkShadowEntry(h: Harness): Promise<void> {
  // The queue checks a deadline against the real clock.
  const deadlineIso = new Date(Date.now() + 600_000).toISOString();
  const created = await h.mergeQueue.enqueueMergeEntry({
    repository: { owner: 'octo', repo: 'repo' }, pullRequest: 1, headOid: 'a'.repeat(40), tier: 1, enqueuedBy: 'cli',
    runId: null, entryId: ulid(900), successorEntryId: ulid(901), enqueuedAtIso: NOW, deadlineIso,
  });
  if (created.outcome !== 'created') throw new Error(`enqueue: ${created.outcome}`);
  const { record } = created;
  const parked = await h.mergeQueue.applyMergeTransition({
    entryId: record.entryId, expectedRevision: record.revision, successor: null, deadlineIso,
    next: { ...record, revision: record.revision + 1, state: 'parked', reason: 'checks' },
  });
  if (parked.outcome !== 'applied') throw new Error(`park: ${parked.outcome}`);
}

async function journalEntries(h: Harness, key: string): Promise<readonly { kind: string; outcome?: string }[]> {
  const listed = await h.journal.listByKeyPrefix(key);
  return listed.outcome === 'listed' ? listed.entries.filter((entry) => entry.key === key) : [];
}

async function ownerOf(h: Harness): Promise<MergeOwner> {
  return mergeOwnerOf(await h.repo.read(), await h.shell.read());
}

async function expectNoTrainPause(h: Harness): Promise<void> {
  expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
  expect((await h.trainPause.read()).status).toBe('clear');
}

describe('ManageCutoverUseCase switch with the shell stop mark', () => {
  it('records the switch after the shell has stopped', async () => {
    const events: string[] = [];
    const shell = new ShellStopStandIn(events);
    shell.autoAnswer = true;
    const h = await harness({ daemonPaused: true, shell });
    const realAppend = Object.getPrototypeOf(h.journal).append as CutoverJournalAdapter['append'];
    h.spies.journalAppend.mockImplementation(async (entry) => {
      if (entry.kind === 'intent') events.push('intent');
      return realAppend.call(h.journal, entry);
    });
    const realCas = Object.getPrototypeOf(h.repo).compareAndSet as CutoverRecordRepositoryAdapter['compareAndSet'];
    h.spies.compareAndSet.mockImplementation(async (request) => {
      events.push('save');
      return realCas.call(h.repo, request);
    });
    const useCase = useCaseWithReaders(h);

    const result = await useCase.execute(switchRequest());
    expect(result).toMatchObject({
      outcome: 'completed', move: 'switch', key: 'cutover/switch@0', replayed: false, state: 'switched', revision: 1,
    });
    expect(events).toEqual(['intent', 'requestStop', 'read', 'save']);
    expect(await h.repo.read()).toMatchObject({
      status: 'ok',
      record: {
        state: 'switched', revision: 1, switchedAtIso: NOW, relaunchPlanDigest: PLAN_DIGEST, trainPauseSetByCutover: false,
      },
    });
    expect(await ownerOf(h)).toBe('platform');
    await expectNoTrainPause(h);

    const shellEvents = [...shell.events];
    const appends = h.spies.journalAppend.mock.calls.length;
    const saves = h.spies.compareAndSet.mock.calls.length;
    const replay = await useCase.execute(switchRequest());
    expect(replay).toMatchObject({ outcome: 'completed', move: 'switch', replayed: true, state: 'switched', revision: 1 });
    expect(shell.events).toEqual(shellEvents);
    expect(h.spies.journalAppend.mock.calls.length).toBe(appends);
    expect(h.spies.compareAndSet.mock.calls.length).toBe(saves);
    expect(await ownerOf(h)).toBe('platform');
  });

  it('refuses until the shell answers, then completes with the same operation id', async () => {
    const h = await harness({ daemonPaused: true });
    const useCase = useCaseWithReaders(h);

    expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
    expect(await h.repo.read()).toEqual({ status: 'missing' });
    expect(await ownerOf(h)).not.toBe('platform');
    expect(await journalEntries(h, 'cutover/switch@0')).toEqual([expect.objectContaining({ kind: 'intent' })]);
    await expectNoTrainPause(h);

    h.shell.answer = true;
    expect(await useCase.execute(switchRequest())).toMatchObject({
      outcome: 'completed', move: 'switch', key: 'cutover/switch@0', state: 'switched', revision: 1,
    });
    expect(await ownerOf(h)).toBe('platform');
    await expectNoTrainPause(h);
  });

  it('never records the switch without an answer', async () => {
    const rows: readonly ShellStopRead[] = [
      { status: 'stopping', revision: 1 },
      { status: 'stopped', revision: 2 },
    ];
    for (const row of rows) {
      const shell = new ShellStopStandIn();
      shell.readResult = row;
      const h = await harness({ daemonPaused: true, shell });
      const useCase = useCaseWithReaders(h);

      expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
      expect(await h.repo.read()).toEqual({ status: 'missing' });
      expect(await ownerOf(h)).not.toBe('platform');
      expect(await journalEntries(h, 'cutover/switch@0')).toEqual([expect.objectContaining({ kind: 'intent' })]);
      await expectNoTrainPause(h);

      expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
      expect(await h.repo.read()).toEqual({ status: 'missing' });
    }
  });

  it('a stop that cannot be written or read leaves the record as it was', async () => {
    for (const reason of ['write-failed', 'not-configured', 'unreadable'] as const) {
      const shell = new ShellStopStandIn();
      shell.nextRequestStopResult = { outcome: 'refused', reason };
      const h = await harness({ daemonPaused: true, shell });
      const useCase = useCaseWithReaders(h);
      expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
      expect(shell.events).toEqual(['requestStop']);
      expect(await h.repo.read()).toEqual({ status: 'missing' });
      expect(await ownerOf(h)).not.toBe('platform');
      await expectNoTrainPause(h);

      shell.nextRequestStopResult = null;
      shell.autoAnswer = true;
      expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: 'completed', state: 'switched' });
      expect(await ownerOf(h)).toBe('platform');
    }

    const throwingStop = new ShellStopStandIn();
    throwingStop.requestStopThrows = true;
    const stopThrow = await harness({ daemonPaused: true, shell: throwingStop });
    expect(await useCaseWithReaders(stopThrow).execute(switchRequest())).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    expect(await stopThrow.repo.read()).toEqual({ status: 'missing' });
    expect(await ownerOf(stopThrow)).not.toBe('platform');
    await expectNoTrainPause(stopThrow);

    for (const row of [
      { readResult: { status: 'unreadable' } satisfies ShellStopRead, readThrows: false },
      { readResult: { status: 'running', revision: null } satisfies ShellStopRead, readThrows: false },
      { readResult: null, readThrows: true },
    ]) {
      const shell = new ShellStopStandIn();
      shell.readResult = row.readResult;
      shell.readThrows = row.readThrows;
      const h = await harness({ daemonPaused: true, shell });
      const useCase = useCaseWithReaders(h);

      expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'unknown', reason: 'shell-stop-unreadable' });
      expect(shell.revision).toBe(1);
      expect(await h.repo.read()).toEqual({ status: 'missing' });
      if (!row.readThrows) expect(await ownerOf(h)).not.toBe('platform');
      await expectNoTrainPause(h);

      shell.readResult = null;
      shell.readThrows = false;
      shell.answer = true;
      expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: 'completed', state: 'switched' });
      expect(await ownerOf(h)).toBe('platform');
    }
  });

  it('finishes after a crash between the stop and the record', async () => {
    const shell = new ShellStopStandIn();
    shell.autoAnswer = true;
    const h = await harness({ daemonPaused: true, shell });
    const useCase = useCaseWithReaders(h);
    h.spies.compareAndSet.mockRejectedValueOnce(new Error('disk gone'));

    expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'unknown', reason: 'cutover-record-write-failed' });
    expect(await h.repo.read()).toEqual({ status: 'missing' });
    expect(shell.revision).toBe(1);
    expect(await ownerOf(h)).not.toBe('platform');
    await expectNoTrainPause(h);

    expect(await useCase.execute(switchRequest())).toMatchObject({
      outcome: 'completed', replayed: false, state: 'switched', revision: 1,
    });
    expect(await ownerOf(h)).toBe('platform');
    await expectNoTrainPause(h);
  });

  it('a record that moved on refuses the switch and leaves the shell stopped', async () => {
    const shell = new ShellStopStandIn();
    shell.autoAnswer = true;
    const h = await harness({ daemonPaused: true, shell });
    const moved = { ...shadowRecord(1), updatedAtIso: NOW };
    shell.readHook = async () => {
      await h.repo.compareAndSet({ expectedRevision: 0, next: moved });
    };

    expect(await useCaseWithReaders(h).execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'revision-conflict' });
    shell.readHook = null;
    expect(await h.repo.read()).toEqual({ status: 'ok', record: moved });
    expect(shell.revision).toBe(1);
    expect(await shell.read()).toEqual({ status: 'stopped', revision: 1 });
    expect(await ownerOf(h)).not.toBe('platform');
    await expectNoTrainPause(h);
  });

  it('a lifted stop refuses the switch', async () => {
    for (const liftedRevision of [1, 2]) {
      const shell = new ShellStopStandIn();
      shell.lifted = liftedRevision;
      const h = await harness({ daemonPaused: true, shell });
      const useCase = useCaseWithReaders(h);
      expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'revision-conflict' });
      expect(await h.repo.read()).toEqual({ status: 'missing' });
      expect(await ownerOf(h)).not.toBe('platform');
      expect(await shell.read()).toEqual({ status: 'running', revision: liftedRevision });
      await expectNoTrainPause(h);

      // Positive control: with no lift the same harness completes the switch.
      shell.lifted = null;
      shell.autoAnswer = true;
      expect(await useCase.execute(switchRequest())).toMatchObject({
        outcome: 'completed',
        move: 'switch',
        state: 'switched',
        revision: 1,
      });
      expect(await ownerOf(h)).toBe('platform');
      await expectNoTrainPause(h);
    }
  });

  it('writes no stop mark before every check has passed', async () => {
    const rows: readonly {
      readonly outcome: 'refused' | 'unknown';
      readonly reason: string;
      readonly daemonPaused?: boolean;
      readonly overrides?: ReaderOverrides;
      readonly mergeQueue?: ManageCutoverDependencies['mergeQueue'];
      readonly shadowParkJournal?: ManageCutoverDependencies['shadowParkJournal'];
    }[] = [
      { outcome: 'refused', reason: 'shadow-evidence-absent', overrides: { readShadowEvidence: async () => ({ status: 'absent' }) } },
      {
        outcome: 'refused', reason: 'unrecorded-lanes',
        overrides: { countUnrecordedLanes: async () => ({ status: 'ok', unrecorded: 1, unknownListings: 0 }) },
      },
      { outcome: 'refused', reason: 'daemon-not-paused', daemonPaused: false },
      {
        outcome: 'unknown', reason: 'merge-policy-unreadable',
        overrides: { mergePolicy: { readMergePolicy: async () => ({ outcome: 'unknown', reason: 'policy-invalid' }) } },
      },
      { outcome: 'refused', reason: 'merge-queue-absent', mergeQueue: undefined },
      { outcome: 'refused', reason: 'park-journal-append-failed', shadowParkJournal: undefined },
    ];

    for (const row of rows) {
      const h = await harness({ daemonPaused: row.daemonPaused ?? true });
      const useCase = new ManageCutoverUseCase({
        ...h.deps,
        mergeQueue: 'mergeQueue' in row ? row.mergeQueue : h.mergeQueue,
        shadowParkJournal: 'shadowParkJournal' in row ? row.shadowParkJournal : h.deps.shadowParkJournal,
        ...readers(row.overrides),
      });
      expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: row.outcome, reason: row.reason });
      expect(h.shell.events).toEqual([]);
      expect(await journalEntries(h, 'cutover/switch@0')).toEqual([]);
      expect(await h.repo.read()).toEqual({ status: 'missing' });
      expect(await ownerOf(h)).not.toBe('platform');
      await expectNoTrainPause(h);
    }

    // A park of the shadow period that cannot be released: the last step before the mark.
    const h = await harness({ daemonPaused: true });
    await parkShadowEntry(h);
    vi.spyOn(h.mergeQueue, 'applyMergeTransition').mockResolvedValueOnce({ outcome: 'refused', reason: 'revision-conflict' });
    const useCase = useCaseWithReaders(h, { mergePolicy: SHADOW_POLICY });
    expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'park-release-conflict' });
    expect(h.shell.events).toEqual([]);
    expect(await h.repo.read()).toEqual({ status: 'missing' });
    expect(await ownerOf(h)).not.toBe('platform');
    await expectNoTrainPause(h);

    // The same request goes on once the park can be released.
    h.shell.events.length = 0;
    h.shell.autoAnswer = true;
    expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: 'completed', state: 'switched', releasedParks: 1 });
    expect(h.shell.events).toEqual(['requestStop', 'read']);
  });

  it('another operation id changes nothing while the shell stops, and the first one still completes', async () => {
    const h = await harness({ daemonPaused: true });
    const useCase = useCaseWithReaders(h);
    expect(await useCase.execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
    h.shell.answer = true;
    const events = [...h.shell.events];

    expect(await useCase.execute(switchRequest({ operationId: 'op-2' }))).toEqual({
      outcome: 'refused', reason: 'intent-digest-mismatch',
    });
    expect(h.shell.events).toEqual(events);
    expect(await h.repo.read()).toEqual({ status: 'missing' });
    expect(await journalEntries(h, 'cutover/switch@0')).toHaveLength(1);

    expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: 'completed', state: 'switched', revision: 1 });
    expect(await ownerOf(h)).toBe('platform');
    await expectNoTrainPause(h);
  });

  it('a time limit reached while the shell stops records nothing, and the same operation id completes', async () => {
    // The queue checks a deadline against the real clock, so this one lies far ahead of it.
    const deadlineIso = '2999-01-01T00:00:00.000Z';
    for (const late of ['requestStop', 'read'] as const) {
      const h = await harness({ daemonPaused: true });
      let clock = NOW;
      const pass = (): void => {
        clock = deadlineIso;
      };
      if (late === 'requestStop') h.shell.requestHook = pass;
      else h.shell.readHook = pass;
      h.shell.autoAnswer = true;
      const useCase = new ManageCutoverUseCase({ ...h.deps, mergeQueue: h.mergeQueue, ...readers(), nowIso: () => clock });

      expect(await useCase.execute(switchRequest({ deadlineIso }))).toEqual({ outcome: 'unknown', reason: 'deadline-exceeded' });
      expect(h.shell.events).toEqual(late === 'requestStop' ? ['requestStop'] : ['requestStop', 'read']);
      expect(h.shell.revision).toBe(1);
      expect(h.spies.compareAndSet).not.toHaveBeenCalled();
      expect(await ownerOf(h)).not.toBe('platform');

      expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: 'completed', state: 'switched', revision: 1 });
      expect(h.spies.compareAndSet).toHaveBeenCalledTimes(1);
      expect(await ownerOf(h)).toBe('platform');
      await expectNoTrainPause(h);
    }
  });

  it('a later repeat keeps the stored mark, and only the exact answer to it completes the switch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shell-stop-'));
    try {
      const mark = join(dir, 'merge-owner');
      const answer = join(dir, 'merge-owner.ack');
      const shellStop = new ShellTrainStopAdapter({ legacyStateDir: dir });
      const h = await harness({ daemonPaused: true });
      const useCase = new ManageCutoverUseCase({ ...h.deps, mergeQueue: h.mergeQueue, ...readers(), shellStop });
      const attempt = (minute: number) => useCase.execute(switchRequest({ nowIso: `2026-11-05T12:0${minute}:00.000Z` }));
      const owner = async () => mergeOwnerOf(await h.repo.read(), await shellStop.read());

      expect(await attempt(0)).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
      const stored = await readFile(mark, 'utf8');
      expect(stored).toBe(`platform 1 ${NOW}\n`);

      await writeFile(answer, 'platform 1 2026-11-04T12:00:00.000Z\n');
      expect(await attempt(1)).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
      await writeFile(answer, 'platform');
      expect(await attempt(2)).toEqual({ outcome: 'unknown', reason: 'shell-stop-unreadable' });
      expect(await readFile(mark, 'utf8')).toBe(stored);
      expect(await h.repo.read()).toEqual({ status: 'missing' });
      expect(await owner()).not.toBe('platform');

      await copyFile(mark, answer);
      expect(await attempt(3)).toMatchObject({ outcome: 'completed', state: 'switched', revision: 1 });
      expect(await readFile(mark, 'utf8')).toBe(stored);
      expect(await owner()).toBe('platform');
      await expectNoTrainPause(h);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ManageCutoverUseCase rollback with the shell stop mark', () => {
  /** A complete switch with the port, an idle platform, and no kill-all pause. */
  async function switchedWithPort(): Promise<{ h: Harness; useCase: ManageCutoverUseCase }> {
    const shell = new ShellStopStandIn();
    shell.autoAnswer = true;
    const h = await harness({ daemonPaused: true, shell, platformMergeIdle: async () => ({ status: 'idle' as const }) });
    const useCase = useCaseWithReaders(h);
    expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: 'completed', state: 'switched', revision: 1 });
    expect(await ownerOf(h)).toBe('platform');
    await expectNoTrainPause(h);
    return { h, useCase };
  }

  const setPause = (h: Harness, paused: boolean) =>
    (Object.getPrototypeOf(h.trainPause).set as KillallTrainPauseAdapter['set']).call(h.trainPause, { paused, nowIso: NOW });

  /** While a pause holds the rollback: saved record, kept mark, no result, no pause or lift write. */
  async function expectHeld(h: Harness, pauseStatus: 'paused' | 'clear' = 'paused'): Promise<void> {
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(h.shell.revision).toBe(1);
    expect(await ownerOf(h)).not.toBe('platform');
    expect((await h.deps.daemonPauseRead.read()).state).toBe('paused');
    expect((await h.trainPause.read()).status).toBe(pauseStatus);
    expect(h.spies.compareAndSet).toHaveBeenCalledTimes(2);
    expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
    expect(h.shell.events).not.toContain('lift');
    expect(await journalEntries(h, 'cutover/rollback@1')).toEqual([expect.objectContaining({ kind: 'intent' })]);
  }

  it('a rollback keeps the stop mark while a kill-all pause stands, and the same request ends it after the lift', async () => {
    const { h, useCase } = await switchedWithPort();
    await setPause(h, true);
    for (let call = 0; call < 2; call += 1) {
      expect(await useCase.execute(rollbackRequest())).toEqual({ outcome: 'refused', reason: 'kill-all-pause-set' });
      await expectHeld(h);
    }
    await setPause(h, false);
    expect(await useCase.execute(rollbackRequest())).toMatchObject({ outcome: 'completed', move: 'rollback', state: 'rolled-back', revision: 2, replayed: false });
    expect([h.shell.revision, h.shell.lifted]).toEqual([null, 2]);
    expect(await ownerOf(h)).not.toBe('platform');
    expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
    expect(await journalEntries(h, 'cutover/rollback@1')).toEqual([expect.objectContaining({ kind: 'intent' }), expect.objectContaining({ kind: 'result', outcome: 'completed' })]);
  });

  it('a pause that is set or becomes unreadable after the rollback is saved keeps the stop mark', async () => {
    for (const late of ['paused', 'unreadable'] as const) {
      const { h, useCase } = await switchedWithPort();
      const realCas = Object.getPrototypeOf(h.repo).compareAndSet as CutoverRecordRepositoryAdapter['compareAndSet'];
      h.spies.compareAndSet.mockImplementation(async (request) => {
        const saved = await realCas.call(h.repo, request);
        if (late === 'paused') await setPause(h, true);
        else vi.spyOn(h.trainPause, 'read').mockResolvedValueOnce({ status: 'unreadable' });
        return saved;
      });
      expect(await useCase.execute(rollbackRequest())).toEqual(
        late === 'paused' ? { outcome: 'refused', reason: 'kill-all-pause-set' } : { outcome: 'unknown', reason: 'train-pause-unreadable' },
      );
      await expectHeld(h, late === 'paused' ? 'paused' : 'clear');
      if (late === 'paused') await setPause(h, false);
      expect(await useCase.execute(rollbackRequest())).toMatchObject({ outcome: 'completed', move: 'rollback', state: 'rolled-back', revision: 2, replayed: false });
      expect([h.shell.revision, h.shell.lifted]).toEqual([null, 2]);
      expect(await ownerOf(h)).not.toBe('platform');
      expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
    }
  });

  it('a release ends a rollback that a kill-all pause held and whose operation id is lost', async () => {
    const { h, useCase } = await switchedWithPort();
    await setPause(h, true);
    expect(await useCase.execute(rollbackRequest())).toEqual({ outcome: 'refused', reason: 'kill-all-pause-set' });
    await expectHeld(h);
    const lost = rollbackRequest({ operationId: 'op-2' });
    expect(await useCase.execute(lost)).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });
    expect(h.shell.revision).toBe(1);
    await setPause(h, false);
    const release = { move: 'release-shell', expectedRevision: 2, nowIso: NOW };
    expect(await useCase.execute(release)).toMatchObject({ outcome: 'completed', move: 'release-shell', state: 'shadow', revision: 3 });
    expect(await ownerOf(h)).toBe('shell');
    expect([h.shell.revision, h.shell.lifted]).toEqual([null, 3]);
    const saves = h.spies.compareAndSet.mock.calls.length;
    expect(await useCase.execute(release)).toMatchObject({ outcome: 'completed', move: 'release-shell', state: 'shadow', revision: 3 });
    expect(h.spies.compareAndSet).toHaveBeenCalledTimes(saves);
    expect(await useCase.execute(lost)).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });
    expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
  });

  it('a retire beside a kill-all pause lifts neither the pause nor the stop mark', async () => {
    const { h } = await switchedWithPort();
    await setPause(h, true);
    const retire = new ManageCutoverUseCase({
      ...h.deps, mergeQueue: h.mergeQueue, ...readers(),
      readRetirementLedger: async () => ({
        status: 'ok',
        ledger: { schemaVersion: 1, rows: CUTOVER_RETIREMENT_SCRIPTS.map((script) => ({ script, verified: true, evidenceLink: `docs/${script} adopted attempt` })) },
      }),
    });
    const request = { move: 'retire', expectedRevision: 1, operationId: 'op-1', nowIso: '2026-11-23T12:00:00.000Z' };
    expect(await retire.execute(request)).toMatchObject({ outcome: 'completed', move: 'retire', state: 'retired', revision: 2 });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'retired', revision: 2 } });
    expect(await ownerOf(h)).toBe('platform');
    expect([h.shell.revision, h.shell.lifted]).toEqual([1, null]);
    expect((await h.trainPause.read()).status).toBe('paused');
    expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
    expect(h.shell.events).not.toContain('lift');
    const saves = h.spies.compareAndSet.mock.calls.length;
    expect(await retire.execute(request)).toMatchObject({ outcome: 'completed', move: 'retire', state: 'retired', revision: 2 });
    expect(h.spies.compareAndSet).toHaveBeenCalledTimes(saves);
    expect([h.shell.revision, h.shell.lifted, (await h.trainPause.read()).status]).toEqual([1, null, 'paused']);
  });

  it('lifts the stop only after the record is saved and the platform is idle', async () => {
    const events: string[] = [];
    const shell = new ShellStopStandIn(events);
    shell.revision = 1;
    shell.answer = true;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => {
        events.push('idleCheck');
        return { status: 'idle' as const };
      },
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });
    const realPause = h.deps.daemonPause.write.bind(h.deps.daemonPause);
    vi.spyOn(h.deps.daemonPause, 'write').mockImplementation(async (paused, changedAtIso) => {
      events.push('daemonPause');
      return realPause(paused, changedAtIso);
    });
    const realCas = Object.getPrototypeOf(h.repo).compareAndSet as CutoverRecordRepositoryAdapter['compareAndSet'];
    h.spies.compareAndSet.mockImplementation(async (request) => {
      events.push('save');
      return realCas.call(h.repo, request);
    });
    const realAppend = Object.getPrototypeOf(h.journal).append as CutoverJournalAdapter['append'];
    h.spies.journalAppend.mockImplementation(async (entry) => {
      if (entry.kind === 'result') events.push('result');
      return realAppend.call(h.journal, entry);
    });

    const result = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(result).toMatchObject({
      outcome: 'completed',
      move: 'rollback',
      state: 'rolled-back',
      revision: 2,
      replayed: false,
    });
    expect(events).toEqual(['daemonPause', 'save', 'idleCheck', 'lift', 'result']);
    expect(await ownerOf(h)).not.toBe('platform');

    const liftCalls = shell.events.filter((event) => event === 'lift').length;
    const saveCalls = h.spies.compareAndSet.mock.calls.length;
    const appendCalls = h.spies.journalAppend.mock.calls.length;
    const replay = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(replay).toMatchObject({ outcome: 'completed', replayed: true, state: 'rolled-back', revision: 2 });
    expect(shell.events.filter((event) => event === 'lift').length).toBe(liftCalls);
    expect(h.spies.compareAndSet.mock.calls.length).toBe(saveCalls);
    expect(h.spies.journalAppend.mock.calls.length).toBe(appendCalls);
  });

  it('keeps the shell stopped while a merge pass runs', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 1;
    shell.answer = true;
    const idleAnswers: Array<{ readonly status: 'idle' | 'busy' | 'unknown' }> = [
      { status: 'busy' },
      { status: 'busy' },
      { status: 'idle' },
    ];
    let idleIndex = 0;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => idleAnswers[Math.min(idleIndex++, idleAnswers.length - 1)],
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

    const first = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(first).toEqual({ outcome: 'refused', reason: 'platform-not-stopped' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(shell.revision).toBe(1);
    expect(shell.answer).toBe(true);
    expect(await ownerOf(h)).not.toBe('platform');

    const second = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(second).toEqual({ outcome: 'refused', reason: 'platform-not-stopped' });
    expect(shell.revision).toBe(1);

    const third = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(third).toMatchObject({ outcome: 'completed', replayed: false, state: 'rolled-back', revision: 2 });
    expect(shell.revision).toBeNull();
    expect(await ownerOf(h)).not.toBe('platform');
  });

  it('an unreadable platform state keeps the shell stopped', async () => {
    const cases: Array<{
      readonly label: string;
      readonly platformMergeIdle: ManageCutoverDependencies['platformMergeIdle'];
    }> = [
      { label: 'unknown', platformMergeIdle: async () => ({ status: 'unknown' as const }) },
      {
        label: 'throw',
        platformMergeIdle: async () => {
          throw new Error('boom');
        },
      },
      { label: 'unknown-status', platformMergeIdle: async () => ({ status: 'later' } as never) },
      { label: 'undefined', platformMergeIdle: async () => undefined as never },
      { label: 'missing', platformMergeIdle: undefined },
    ];

    for (const row of cases) {
      const shell = new ShellStopStandIn();
      shell.revision = 1;
      shell.answer = true;
      const h = await harness({ daemonPaused: true, shell, platformMergeIdle: row.platformMergeIdle });
      await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

      const result = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
      expect({ label: row.label, result }).toEqual({
        label: row.label,
        result: { outcome: 'unknown', reason: 'platform-state-unreadable' },
      });
      expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
      expect(shell.revision).toBe(1);
      expect(shell.answer).toBe(true);
      expect(await ownerOf(h)).not.toBe('platform');
    }
  });

  it('a lift that fails is done by the next try', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 1;
    shell.answer = true;
    shell.liftThrowsOnce = true;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => ({ status: 'idle' as const }),
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

    const first = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(first).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(shell.revision).toBe(1);
    expect(shell.answer).toBe(true);
    expect(await ownerOf(h)).not.toBe('platform');

    const second = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(second).toMatchObject({ outcome: 'completed', replayed: false, state: 'rolled-back', revision: 2 });
    expect(shell.revision).toBeNull();
    expect(await ownerOf(h)).not.toBe('platform');
  });

  it('finishes after a crash between the record and the lift', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 1;
    shell.answer = true;
    let idleCalls = 0;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => {
        idleCalls += 1;
        if (idleCalls === 1) throw new Error('disk gone');
        return { status: 'idle' as const };
      },
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

    const first = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(first).toEqual({ outcome: 'unknown', reason: 'platform-state-unreadable' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(shell.events.filter((event) => event === 'lift').length).toBe(0);
    expect(shell.revision).toBe(1);
    expect(await ownerOf(h)).not.toBe('platform');

    const second = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(second).toMatchObject({ outcome: 'completed', replayed: false, state: 'rolled-back', revision: 2 });
    expect(shell.events.filter((event) => event === 'lift').length).toBe(1);
    expect(shell.revision).toBeNull();
    expect(await ownerOf(h)).not.toBe('platform');
  });

  it('finishes after a crash between the lift and the result', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 1;
    shell.answer = true;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => ({ status: 'idle' as const }),
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });
    const liftResults: ShellTrainStopWriteResult[] = [];
    const realLift = shell.lift.bind(shell);
    vi.spyOn(shell, 'lift').mockImplementation(async (request) => {
      const value = await realLift(request);
      liftResults.push(value);
      return value;
    });

    const realAppend = Object.getPrototypeOf(h.journal).append as CutoverJournalAdapter['append'];
    h.spies.journalAppend.mockImplementation(async (entry) => {
      if (entry.kind === 'result') {
        h.spies.journalAppend.mockImplementation(async (next) => realAppend.call(h.journal, next));
        return { outcome: 'refused', reason: 'store-unreadable' };
      }
      return realAppend.call(h.journal, entry);
    });

    const first = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(first).toEqual({ outcome: 'unknown', reason: 'journal-append-failed' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(shell.revision).toBeNull();
    expect(shell.lifted).toBe(2);
    expect(liftResults).toEqual([{ outcome: 'changed' }]);

    const second = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(second).toMatchObject({ outcome: 'completed', replayed: false, state: 'rolled-back', revision: 2 });
    expect(liftResults).toEqual([{ outcome: 'changed' }, { outcome: 'unchanged' }]);
    expect(await ownerOf(h)).not.toBe('platform');
  });

  it('a record that cannot be saved keeps the shell stopped', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 1;
    shell.answer = true;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => ({ status: 'idle' as const }),
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });
    h.spies.compareAndSet.mockResolvedValueOnce({ outcome: 'refused', reason: 'unreadable' });

    const result = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'cutover-record-write-failed' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'switched', revision: 1 } });
    expect(shell.revision).toBe(1);
    expect(shell.events).not.toContain('lift');
    expect(await ownerOf(h)).toBe('platform');
  });

  it('a rollback never lifts a newer stop', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 3;
    shell.answer = true;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => ({ status: 'idle' as const }),
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

    const result = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'revision-conflict' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(shell.revision).toBe(3);
    expect(shell.answer).toBe(true);
    expect(await ownerOf(h)).not.toBe('platform');
  });

  it('a rollback with another operation id or an earlier time changes nothing', async () => {
    {
      const shell = new ShellStopStandIn();
      shell.revision = 1;
      shell.answer = true;
      const h = await harness({
        daemonPaused: true,
        shell,
        platformMergeIdle: async () => ({ status: 'idle' as const }),
      });
      await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });
      const digest = sha256HexDigest('{"move":"rollback","expectedRevision":1,"operationId":"op-1"}');
      await h.journal.append({ key: 'cutover/rollback@1', kind: 'intent', entryId: ulid(900), recordedAtIso: NOW, digest });
      const daemonPauseWrite = vi.spyOn(h.deps.daemonPause, 'write');
      const pauseBefore = (await h.deps.daemonPauseRead.read()).state;
      const journalBefore = await journalEntries(h, 'cutover/rollback@1');
      const recordBefore = await h.repo.read();
      const trainPauseWrites = h.spies.trainPauseSet.mock.calls.length;

      const result = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest({ operationId: 'op-2' }));
      expect(result).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });
      expect(await h.repo.read()).toEqual(recordBefore);
      expect((await h.deps.daemonPauseRead.read()).state).toBe(pauseBefore);
      expect(daemonPauseWrite).not.toHaveBeenCalled();
      expect(await journalEntries(h, 'cutover/rollback@1')).toEqual(journalBefore);
      expect(h.spies.trainPauseSet.mock.calls.length).toBe(trainPauseWrites);
      expect(shell.revision).toBe(1);
      expect(shell.events).not.toContain('lift');
      expect(await ownerOf(h)).toBe('platform');
    }

    {
      const shell = new ShellStopStandIn();
      shell.revision = 1;
      shell.answer = true;
      const h = await harness({
        daemonPaused: true,
        shell,
        platformMergeIdle: async () => ({ status: 'idle' as const }),
      });
      await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });
      const daemonPauseWrite = vi.spyOn(h.deps.daemonPause, 'write');
      const pauseBefore = (await h.deps.daemonPauseRead.read()).state;
      const recordBefore = await h.repo.read();
      const trainPauseWrites = h.spies.trainPauseSet.mock.calls.length;

      const result = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest({ nowIso: '2026-11-01T00:00:00.000Z' }));
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-clock' });
      expect(await h.repo.read()).toEqual(recordBefore);
      expect((await h.deps.daemonPauseRead.read()).state).toBe(pauseBefore);
      expect(daemonPauseWrite).not.toHaveBeenCalled();
      expect(await journalEntries(h, 'cutover/rollback@1')).toEqual([]);
      expect(h.spies.trainPauseSet.mock.calls.length).toBe(trainPauseWrites);
      expect(shell.revision).toBe(1);
      expect(shell.events).not.toContain('lift');
      expect(await ownerOf(h)).toBe('platform');
    }
  });

  it('a case-B retry with a time before the switch refuses before any write', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 1;
    shell.answer = true;
    let idleCalls = 0;
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => {
        idleCalls += 1;
        if (idleCalls === 1) throw new Error('disk gone');
        return { status: 'idle' as const };
      },
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

    const first = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(first).toEqual({ outcome: 'unknown', reason: 'platform-state-unreadable' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });

    const daemonPauseWrite = vi.spyOn(h.deps.daemonPause, 'write');
    const liftCallsBefore = shell.events.filter((event) => event === 'lift').length;
    const pauseWritesBefore = daemonPauseWrite.mock.calls.length;
    const journalBefore = await journalEntries(h, 'cutover/rollback@1');

    const second = await new ManageCutoverUseCase(h.deps).execute(
      rollbackRequest({ nowIso: '2026-11-01T00:00:00.000Z' }),
    );
    expect(second).toEqual({ outcome: 'refused', reason: 'invalid-clock' });
    expect(daemonPauseWrite.mock.calls.length).toBe(pauseWritesBefore);
    expect(shell.events.filter((event) => event === 'lift').length).toBe(liftCallsBefore);
    expect(await journalEntries(h, 'cutover/rollback@1')).toEqual(journalBefore);
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(shell.revision).toBe(1);
    expect(shell.answer).toBe(true);
    expect(await ownerOf(h)).not.toBe('platform');
  });

  it('an unchanged lift that did not release the stop is retried', async () => {
    const shell = new ShellStopStandIn();
    shell.revision = 1;
    shell.answer = true;
    shell.nextLiftResult = { outcome: 'unchanged' };
    const h = await harness({
      daemonPaused: true,
      shell,
      platformMergeIdle: async () => ({ status: 'idle' as const }),
    });
    await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

    const first = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(first).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
    expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    expect(await journalEntries(h, 'cutover/rollback@1')).toEqual([expect.objectContaining({ kind: 'intent' })]);
    expect(await shell.read()).toEqual({ status: 'stopped', revision: 1 });

    shell.nextLiftResult = null;
    const second = await new ManageCutoverUseCase(h.deps).execute(rollbackRequest());
    expect(second).toMatchObject({ outcome: 'completed', replayed: false, state: 'rolled-back', revision: 2 });
    expect(await shell.read()).toEqual({ status: 'running', revision: 2 });
    expect(await journalEntries(h, 'cutover/rollback@1')).toEqual([
      expect.objectContaining({ kind: 'intent' }),
      expect.objectContaining({ kind: 'result', outcome: 'completed' }),
    ]);
  });

  it('an unconfigured lift leaves the real stop mark in place until the same request succeeds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shell-stop-rollback-'));
    try {
      const mark = join(dir, 'merge-owner');
      const bound = new ShellTrainStopAdapter({ legacyStateDir: dir });
      const unbound = new ShellTrainStopAdapter();
      await writeFile(mark, `platform 2 ${NOW}\n`);
      await writeFile(join(dir, 'merge-owner.ack'), `platform 2 ${NOW}\n`);
      expect(await bound.read()).toEqual({ status: 'stopped', revision: 2, atIso: NOW });

      const h = await harness({
        daemonPaused: true,
        platformMergeIdle: async () => ({ status: 'idle' as const }),
      });
      await h.repo.compareAndSet({ expectedRevision: 0, next: switchedRecord(1) });

      const first = await new ManageCutoverUseCase({ ...h.deps, shellStop: unbound }).execute(rollbackRequest());
      expect(first).toEqual({ outcome: 'unknown', reason: 'shell-stop-write-failed' });
      expect(await h.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
      expect(await journalEntries(h, 'cutover/rollback@1')).toEqual([expect.objectContaining({ kind: 'intent' })]);
      expect(await readFile(mark, 'utf8')).toBe(`platform 2 ${NOW}\n`);
      expect(await bound.read()).toEqual({ status: 'stopped', revision: 2, atIso: NOW });

      const second = await new ManageCutoverUseCase({ ...h.deps, shellStop: bound }).execute(rollbackRequest());
      expect(second).toMatchObject({ outcome: 'completed', replayed: false, state: 'rolled-back', revision: 2 });
      expect(await readFile(mark, 'utf8')).toBe(`shell 2 ${NOW}\n`);
      expect(await bound.read()).toEqual({ status: 'running', revision: 2 });

      const replay = await new ManageCutoverUseCase({ ...h.deps, shellStop: bound }).execute(rollbackRequest());
      expect(replay).toMatchObject({ outcome: 'completed', replayed: true, state: 'rolled-back', revision: 2 });
      expect(await readFile(mark, 'utf8')).toBe(`shell 2 ${NOW}\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ManageCutoverUseCase moves and the way a switch was begun', () => {
  const RETIRE = { move: 'retire', expectedRevision: 1, operationId: 'op-1', nowIso: '2026-11-20T12:00:00.000Z' };
  const NOT_BOUND = { outcome: 'refused', reason: 'shell-stop-not-bound' };
  const MIXED = { outcome: 'refused', reason: 'shell-stop-mixed' };
  const SWITCHED = { outcome: 'completed', move: 'switch', state: 'switched', revision: 1 };
  const SAVE_FAILED = { outcome: 'unknown', reason: 'cutover-record-write-failed' };
  const ROLLED_BACK = { outcome: 'completed', move: 'rollback', state: 'rolled-back', revision: 2 };
  const RETIRED = { outcome: 'completed', move: 'retire', state: 'retired', revision: 2 };

  /** The same stores behind a use case with the stop port and behind one without it. */
  async function bothWays(): Promise<{ h: Harness; withPort: ManageCutoverUseCase; withoutPort: ManageCutoverUseCase }> {
    const h = await harness({ daemonPaused: true, platformMergeIdle: async () => ({ status: 'idle' }) });
    const rows = CUTOVER_RETIREMENT_SCRIPTS.map((script) => ({ script, verified: true, evidenceLink: `docs/${script} adopted attempt` }));
    const deps: ManageCutoverDependencies = {
      ...h.deps, mergeQueue: h.mergeQueue, ...readers(),
      readRetirementLedger: async () => ({ status: 'ok', ledger: { schemaVersion: 1, rows } }),
    };
    return { h, withPort: new ManageCutoverUseCase(deps), withoutPort: new ManageCutoverUseCase({ ...deps, shellStop: undefined }) };
  }

  async function stored(h: Harness): Promise<unknown> {
    return {
      record: await h.repo.read(), trainPause: await h.trainPause.read(), daemonPause: await h.deps.daemonPauseRead.read(),
      mark: [h.shell.revision, h.shell.lifted], journal: await h.journal.listByKeyPrefix('cutover/'),
    };
  }

  /** Sends the request twice: the same refusal each time, no call that writes, and nothing stored has changed. */
  async function expectRefusedTwice(h: Harness, useCase: ManageCutoverUseCase, request: unknown, refusal: unknown): Promise<void> {
    const before = await stored(h);
    for (const spy of Object.values(h.spies)) spy.mockClear();
    h.shell.events.length = 0;
    expect(await useCase.execute(request)).toEqual(refusal);
    expect(await useCase.execute(request)).toEqual(refusal);
    expect(h.shell.events).toEqual([]);
    for (const spy of Object.values(h.spies)) expect(spy).not.toHaveBeenCalled();
    expect(await stored(h)).toEqual(before);
  }

  /** Cuts a rollback short right after its intent: the first write behind the intent fails. */
  async function recordRollbackIntent(h: Harness, useCase: ManageCutoverUseCase): Promise<void> {
    vi.spyOn(h.deps.daemonPause, 'write').mockRejectedValueOnce(new Error('disk gone'));
    expect(await useCase.execute(rollbackRequest())).toEqual({ outcome: 'unknown', reason: 'daemon-pause-write-failed' });
    expect(await journalEntries(h, 'cutover/rollback@1')).toEqual([expect.objectContaining({ kind: 'intent' })]);
  }

  it('refuses to end a switch that was begun without the port', async () => {
    const { h, withPort, withoutPort } = await bothWays();
    expect(await withoutPort.execute(switchRequest())).toMatchObject(SWITCHED);
    await expectRefusedTwice(h, withPort, rollbackRequest(), MIXED);
    await expectRefusedTwice(h, withPort, RETIRE, MIXED);
    await recordRollbackIntent(h, withoutPort);
    await expectRefusedTwice(h, withPort, rollbackRequest(), MIXED);
    expect((await h.trainPause.read()).status).toBe('paused');
  });

  it('refuses to end a switch without the port it was begun with', async () => {
    const rows = [
      { request: rollbackRequest(), intent: false, done: ROLLED_BACK },
      { request: rollbackRequest(), intent: true, done: ROLLED_BACK },
      { request: RETIRE, intent: false, done: RETIRED },
    ];
    for (const { request, intent, done } of rows) {
      const { h, withPort, withoutPort } = await bothWays();
      h.shell.autoAnswer = true;
      expect(await withPort.execute(switchRequest())).toMatchObject(SWITCHED);
      if (intent) await recordRollbackIntent(h, withPort);
      await expectRefusedTwice(h, withoutPort, request, NOT_BOUND);
      expect(await withPort.execute(request)).toMatchObject(done);
    }
  });

  it('refuses to finish a switch that was begun without the port', async () => {
    const { h, withPort, withoutPort } = await bothWays();
    h.spies.compareAndSet.mockRejectedValueOnce(new Error('disk gone'));
    expect(await withoutPort.execute(switchRequest())).toEqual(SAVE_FAILED);
    expect((await h.trainPause.read()).status).toBe('paused');
    await expectRefusedTwice(h, withPort, switchRequest(), MIXED);
    expect(h.shell.revision).toBeNull();

    await h.trainPause.set({ paused: false, nowIso: NOW });
    expect(await withPort.execute(switchRequest())).toEqual({ outcome: 'refused', reason: 'shell-not-stopped' });
    h.shell.answer = true;
    expect(await withPort.execute(switchRequest())).toMatchObject(SWITCHED);
    expect(await h.repo.read()).toMatchObject({ record: { state: 'switched', trainPauseSetByCutover: false } });
    expect((await h.trainPause.read()).status).toBe('clear');
  });

  it.each(['clear', 'paused'] as const)('refuses to finish a switch without the port it was begun with (train %s at first)', async (trainAtFirst) => {
    const cuts: readonly ((h: Harness) => void)[] = [
      (h) => { h.shell.requestStopThrows = true; },
      (h) => { h.shell.autoAnswer = false; },
      (h) => { h.spies.compareAndSet.mockRejectedValueOnce(new Error('disk gone')); },
    ];
    for (const cut of cuts) {
      const { h, withPort, withoutPort } = await bothWays();
      if (trainAtFirst === 'paused') await h.trainPause.set({ paused: true, nowIso: NOW });
      h.shell.autoAnswer = true;
      cut(h);
      expect(await withPort.execute(switchRequest())).not.toMatchObject({ outcome: 'completed' });
      await expectRefusedTwice(h, withoutPort, switchRequest(), NOT_BOUND);
      // A kill-all pause that is set or lifted by hand since does not hide how the switch was begun.
      await h.trainPause.set({ paused: trainAtFirst === 'clear', nowIso: NOW });
      await expectRefusedTwice(h, withoutPort, switchRequest(), NOT_BOUND);

      await h.trainPause.set({ paused: trainAtFirst === 'paused', nowIso: NOW });
      h.shell.requestStopThrows = false;
      h.shell.autoAnswer = true;
      h.shell.answer = h.shell.revision !== null;
      expect(await withPort.execute(switchRequest())).toMatchObject(SWITCHED);
      expect(await ownerOf(h)).toBe('platform');
    }
  });

  it('a switch begun without the port that went on with it is not finished without it', async () => {
    for (const markFails of [true, false]) {
      const { h, withPort, withoutPort } = await bothWays();
      h.spies.trainPauseSet.mockRejectedValueOnce(new Error('disk gone'));
      expect(await withoutPort.execute(switchRequest())).toEqual({ outcome: 'unknown', reason: 'train-pause-write-failed' });
      h.shell.requestStopThrows = markFails;
      expect(await withPort.execute(switchRequest())).not.toMatchObject({ outcome: 'completed' });
      await expectRefusedTwice(h, withoutPort, switchRequest(), NOT_BOUND);

      h.shell.requestStopThrows = false;
      h.shell.autoAnswer = true;
      h.shell.answer = !markFails;
      expect(await withPort.execute(switchRequest())).toMatchObject(SWITCHED);
      expect(await journalEntries(h, 'cutover/switch@0')).toEqual([
        expect.objectContaining({ kind: 'intent' }),
        expect.objectContaining({ kind: 'result', outcome: 'ambiguous', reasonCode: 'shell-stop-bound' }),
        expect.objectContaining({ kind: 'result', outcome: 'completed' }),
      ]);
      expect((await h.trainPause.read()).status).toBe('clear');
    }
  });

  it('writes no stop mark when the journal cannot say that the switch goes on with the port', async () => {
    const { h, withPort, withoutPort } = await bothWays();
    h.spies.trainPauseSet.mockRejectedValueOnce(new Error('disk gone'));
    await withoutPort.execute(switchRequest());
    h.spies.journalAppend.mockResolvedValueOnce({ outcome: 'refused', reason: 'store-unreadable' });
    expect(await withPort.execute(switchRequest())).toEqual({ outcome: 'unknown', reason: 'journal-append-failed' });
    expect(h.shell.events).toEqual([]);
    h.shell.autoAnswer = true;
    expect(await withPort.execute(switchRequest())).toMatchObject(SWITCHED);
  });

  it('ends a switch in the way it was begun', async () => {
    for (const port of [true, false]) {
      for (const [request, done] of [[rollbackRequest(), ROLLED_BACK], [RETIRE, RETIRED]] as const) {
        const { h, withPort, withoutPort } = await bothWays();
        h.shell.autoAnswer = true;
        const useCase = port ? withPort : withoutPort;
        expect(await useCase.execute(switchRequest())).toMatchObject({ ...SWITCHED, record: { trainPauseSetByCutover: !port } });
        expect((await h.trainPause.read()).status).toBe(port ? 'clear' : 'paused');
        expect(await useCase.execute(request)).toMatchObject(done);
        expect((await h.trainPause.read()).status).toBe('clear');
      }
    }
  });
});

describe('ManageCutoverUseCase release of the shell train', () => {
  type Idle = 'idle' | 'busy' | 'unknown';
  const release = (expectedRevision: number): Record<string, unknown> => ({ move: 'release-shell', expectedRevision, nowIso: NOW });
  const done = (revision: number): Record<string, unknown> => ({
    outcome: 'completed', move: 'release-shell', state: 'shadow', revision, record: { ...shadowRecord(revision), updatedAtIso: NOW }, nextStep: null,
  });
  const refused = (reason: string): Record<string, unknown> => ({ outcome: 'refused', reason });
  const unknownBecause = (reason: string): Record<string, unknown> => ({ outcome: 'unknown', reason });
  const retiredRecord = (revision: number): CutoverRecord => ({ ...switchedRecord(revision), state: 'retired', retiredAtIso: SWITCHED_AT });
  const rolledBackRecord = (revision: number): CutoverRecord => ({ ...switchedRecord(revision), state: 'rolled-back', rolledBackAtIso: SWITCHED_AT });

  /** Stores with the given record and mark (`platform n`, `shell n`); the platform gives its answers in turn, the last one stays. */
  async function setup(
    options: { record?: CutoverRecord; mark?: readonly ['platform' | 'shell', number]; answered?: boolean; idle?: readonly Idle[]; paused?: boolean } = {},
  ): Promise<{ h: Harness; useCase: ManageCutoverUseCase; events: string[] }> {
    const answers = [...(options.idle ?? ['idle'])];
    const events: string[] = [];
    const h = await harness({
      daemonPaused: options.paused !== false,
      shell: new ShellStopStandIn(events),
      platformMergeIdle: async () => {
        events.push('idle');
        return { status: answers.length > 1 ? (answers.shift() as Idle) : answers[0] };
      },
    });
    const { record, mark } = options;
    for (let revision = 1; record !== undefined && revision < record.revision; revision += 1) {
      await h.repo.compareAndSet({ expectedRevision: revision - 1, next: shadowRecord(revision) });
    }
    if (record !== undefined) await h.repo.compareAndSet({ expectedRevision: record.revision - 1, next: record });
    if (record?.trainPauseSetByCutover === true) await h.trainPause.set({ paused: true, nowIso: SWITCHED_AT });
    if (mark?.[0] === 'platform') h.shell.revision = mark[1];
    if (mark?.[0] === 'shell') h.shell.lifted = mark[1];
    h.shell.answer = options.answered !== false;
    for (const spy of Object.values(h.spies)) spy.mockClear();
    return { h, useCase: useCaseWithReaders(h), events };
  }

  async function storedRevision(h: Harness): Promise<number | null> {
    const read = await h.repo.read();
    return read.status === 'ok' ? read.record.revision : null;
  }

  const state = async (h: Harness): Promise<unknown> => [await h.repo.read(), await h.trainPause.read(), h.shell.revision, h.shell.lifted];

  async function expectNothingChanged(h: Harness, call: () => Promise<unknown>, answer: unknown): Promise<void> {
    const before = await state(h);
    expect(await call()).toEqual(answer);
    expect(await state(h)).toEqual(before);
  }

  /** The release completes at `revision`, the mark is lifted there, and the same request changes nothing more. */
  async function expectReleased(h: Harness, useCase: ManageCutoverUseCase, request: unknown, revision: number): Promise<void> {
    expect(await useCase.execute(request)).toEqual(done(revision));
    expect(await ownerOf(h)).toBe('shell');
    expect([h.shell.revision, h.shell.lifted]).toEqual([null, revision]);
    await expectNothingChanged(h, () => useCase.execute(request), done(revision));
  }

  it('gives merging back after an abandoned switch', async () => {
    const { h, useCase } = await setup();
    expect(await useCase.execute(switchRequest())).toEqual(refused('shell-not-stopped'));
    await expectReleased(h, useCase, release(0), 1);
  });

  it('a rolled back record can switch again after a release', async () => {
    const { h, useCase } = await setup();
    h.shell.autoAnswer = true;
    expect(await useCase.execute(switchRequest())).toMatchObject({ outcome: 'completed', revision: 1 });
    expect(await useCase.execute(rollbackRequest())).toMatchObject({ outcome: 'completed', revision: 2 });
    expect(await useCase.execute(release(2))).toEqual(done(3));
    expect(await useCase.execute(switchRequest({ expectedRevision: 3 }))).toMatchObject({ outcome: 'completed', revision: 4 });
    expect(await ownerOf(h)).toBe('platform');
  });

  it('releases from switched when a rollback cannot go on', async () => {
    const rows: readonly { request: Record<string, unknown>; answer: unknown; prepare: (h: Harness) => Promise<void> }[] = [
      {
        request: rollbackRequest({ expectedRevision: 3 }), answer: refused('intent-digest-mismatch'),
        prepare: async (h) => {
          await h.journal.append({ key: 'cutover/rollback@3', kind: 'intent', entryId: ulid(700), recordedAtIso: NOW, digest: 'a'.repeat(64) });
        },
      },
      {
        request: rollbackRequest({ expectedRevision: 3 }), answer: unknownBecause('journal-unreadable'),
        prepare: async (h) => {
          vi.spyOn(h.journal, 'listByKeyPrefix').mockRejectedValue(new Error('journal gone'));
          h.spies.journalAppend.mockRejectedValue(new Error('journal gone'));
        },
      },
      { request: rollbackRequest({ expectedRevision: 3, nowIso: '2026-11-02T12:00:00.000Z' }), answer: refused('invalid-clock'), prepare: async () => undefined },
    ];
    for (const { request, answer, prepare } of rows) {
      const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 3] });
      await prepare(h);
      await expectNothingChanged(h, () => useCase.execute(request), answer);
      await expectReleased(h, useCase, release(3), 4);
    }
  });

  it('a switch that wrote no mark yet cannot stop the shell after a release', async () => {
    const { h, useCase } = await setup();
    const requestStop = h.shell.requestStop.bind(h.shell);
    vi.spyOn(h.shell, 'requestStop').mockImplementationOnce(async (request) => {
      expect(await useCase.execute(release(0))).toEqual(done(1));
      return requestStop(request);
    });
    expect(await useCase.execute(switchRequest())).toEqual(refused('revision-conflict'));
    expect([h.shell.revision, h.shell.lifted]).toEqual([null, 1]);
    expect(await h.repo.read()).toMatchObject({ record: { state: 'shadow', revision: 1 } });
  });

  it('an unfinished switch cannot complete after a release', async () => {
    const { h, useCase } = await setup();
    expect(await useCase.execute(switchRequest())).toEqual(refused('shell-not-stopped'));
    expect(await useCase.execute(release(0))).toEqual(done(1));
    h.shell.answer = true;
    await expectNothingChanged(h, () => useCase.execute(switchRequest()), refused('revision-conflict'));
    expect([h.shell.revision, h.shell.lifted]).toEqual([null, 1]);
  });

  it('lifts the stop beside a record of a newer version', async () => {
    for (const [mark, lifted] of [[['platform', 5], 5], [undefined, 1]] as const) {
      const { h, useCase } = await setup({ mark });
      vi.spyOn(h.repo, 'read').mockResolvedValue({ status: 'unknown-version' });
      const answer = { outcome: 'completed', move: 'release-shell', state: 'unknown-version', revision: null, record: null, nextStep: null };
      expect(await useCase.execute(release(3))).toEqual(answer);
      expect([h.shell.revision, h.shell.lifted]).toEqual([null, lifted]);
      expect(await useCase.execute(release(3))).toEqual(answer);
      expect(h.spies.compareAndSet).not.toHaveBeenCalled();
    }
  });

  it('lifts nothing when a read of the record fails, and goes on once it can be read', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 3] });
    const read = vi.spyOn(h.repo, 'read');
    for (const fail of [() => read.mockResolvedValueOnce({ status: 'unreadable' }), () => read.mockRejectedValueOnce(new Error('disk gone'))]) {
      fail();
      expect(await useCase.execute(release(3))).toEqual(unknownBecause('cutover-record-unreadable'));
      expect(await ownerOf(h)).toBe('platform');
      expect(h.spies.compareAndSet).not.toHaveBeenCalled();
    }
    await expectReleased(h, useCase, release(3), 4);
  });

  it('reads a record of a newer version again directly before the lift', async () => {
    const rows = [
      { again: { status: 'ok', record: switchedRecord(3) }, answer: refused('revision-conflict') },
      { again: { status: 'missing' }, answer: refused('revision-conflict') },
      { again: { status: 'unreadable' }, answer: unknownBecause('cutover-record-unreadable') },
    ] as const;
    for (const { again, answer } of rows) {
      const { h, useCase, events } = await setup({ mark: ['platform', 3] });
      vi.spyOn(h.repo, 'read').mockImplementation(async () => {
        events.push('record');
        return events.includes('idle') ? again : { status: 'unknown-version' };
      });
      expect(await useCase.execute(release(3))).toEqual(answer);
      expect(events.filter((event) => event !== 'read')).toEqual(['record', 'idle', 'record']);
      expect(h.shell.revision).toBe(3);
    }
  });

  it('keeps the stop mark while a kill-all pause stands that no record credits', async () => {
    const { h, useCase } = await setup({ mark: ['platform', 1] });
    const withoutPort = new ManageCutoverUseCase({ ...h.deps, mergeQueue: h.mergeQueue, ...readers(), shellStop: undefined });
    h.spies.compareAndSet.mockRejectedValueOnce(new Error('disk gone'));
    expect(await withoutPort.execute(switchRequest())).toEqual(unknownBecause('cutover-record-write-failed'));
    h.spies.trainPauseSet.mockClear();
    for (let call = 0; call < 2; call += 1) {
      expect(await useCase.execute(release(0))).toEqual(refused('kill-all-pause-set'));
      expect([await storedRevision(h), h.shell.revision]).toEqual([1, 1]);
    }
    const read = vi.spyOn(h.trainPause, 'read').mockRejectedValueOnce(new Error('disk gone'));
    expect(await useCase.execute(release(0))).toEqual(unknownBecause('train-pause-unreadable'));
    expect(h.shell.revision).toBe(1);
    read.mockRestore();
    expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
    await h.trainPause.set({ paused: false, nowIso: NOW });
    await expectReleased(h, useCase, release(0), 1);
  });

  it('keeps the stop mark beside a record of a newer version while a kill-all pause stands', async () => {
    const { h, useCase } = await setup({ mark: ['platform', 5] });
    vi.spyOn(h.repo, 'read').mockResolvedValue({ status: 'unknown-version' });
    await h.trainPause.set({ paused: true, nowIso: NOW });
    h.spies.trainPauseSet.mockClear();
    await expectNothingChanged(h, () => useCase.execute(release(3)), refused('kill-all-pause-set'));
    vi.spyOn(h.trainPause, 'read').mockResolvedValueOnce({ status: 'unreadable' });
    expect(await useCase.execute(release(3))).toEqual(unknownBecause('train-pause-unreadable'));
    expect([h.shell.revision, h.shell.lifted]).toEqual([5, null]);
    expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
    await h.trainPause.set({ paused: false, nowIso: NOW });
    expect(await useCase.execute(release(3))).toMatchObject({ outcome: 'completed', state: 'unknown-version', nextStep: null });
    expect([h.shell.revision, h.shell.lifted]).toEqual([null, 5]);
  });

  it('names a kill-all pause that was set or became unreadable while the mark was lifted', async () => {
    for (const [status, nextStep] of [['paused', 'lift-kill-all-pause'], ['unreadable', 'check-kill-all-pause']] as const) {
      for (const newer of [false, true]) {
        const { h, useCase } = await setup({ mark: ['platform', 1] });
        if (newer) vi.spyOn(h.repo, 'read').mockResolvedValue({ status: 'unknown-version' });
        h.shell.liftHook = () => { vi.spyOn(h.trainPause, 'read').mockResolvedValue({ status }); };
        expect(await useCase.execute(release(0))).toMatchObject({ outcome: 'completed', nextStep });
        expect([h.shell.revision, h.shell.lifted]).toEqual([null, 1]);
        expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
      }
    }
  });

  it('a release cut short at any write leaves at most one side merging, and the same request ends it', async () => {
    type Write = 'pause' | 'save' | 'lift';
    const rows = (['pause', 'save', 'lift'] as const).flatMap((write) => [false, true].map((landed) => ({ write, landed })));
    for (const { write, landed } of rows) {
      for (const mark of [undefined, ['platform', 3]] as const) {
        const { h, useCase } = await setup({ record: switchedRecord(3, true), mark });
        const cut = async <T>(at: Write, work: () => Promise<T>): Promise<T> => {
          if (at !== write) return work();
          if (landed) await work();
          throw new Error('cut short');
        };
        const setPause = Object.getPrototypeOf(h.trainPause).set as KillallTrainPauseAdapter['set'];
        const save = Object.getPrototypeOf(h.repo).compareAndSet as CutoverRecordRepositoryAdapter['compareAndSet'];
        const lift = h.shell.lift.bind(h.shell);
        h.spies.trainPauseSet.mockImplementationOnce((request) => cut('pause', () => setPause.call(h.trainPause, request)));
        h.spies.compareAndSet.mockImplementationOnce((request) => cut('save', () => save.call(h.repo, request)));
        vi.spyOn(h.shell, 'lift').mockImplementationOnce((request) => cut('lift', () => lift(request)));
        expect(await useCase.execute(release(3))).toMatchObject({ outcome: 'unknown' });

        const read = await h.repo.read();
        const shellMerges = h.shell.revision === null;
        expect(shellMerges && (await ownerOf(h)) === 'platform').toBe(false);
        if ((await h.trainPause.read()).status === 'paused') {
          expect(read).toMatchObject({ record: { state: 'switched', trainPauseSetByCutover: true } });
        }
        await expectReleased(h, useCase, release(3), 4);
        expect((await h.trainPause.read()).status).toBe('clear');
      }
    }
  });

  it('a switch that was cut short before its mark cannot complete after a release from a shadow record', async () => {
    const { h, useCase } = await setup({ record: shadowRecord(2) });
    h.shell.requestStopThrows = true;
    expect(await useCase.execute(switchRequest({ expectedRevision: 2 }))).toEqual(unknownBecause('shell-stop-write-failed'));
    h.shell.requestStopThrows = false;
    h.shell.autoAnswer = true;
    await expectReleased(h, useCase, release(2), 3);
    await expectNothingChanged(h, () => useCase.execute(switchRequest({ expectedRevision: 2 })), refused('revision-conflict'));
  });

  it('brings an older record up to the stop mark', async () => {
    const rows = [
      { expected: 0, mark: 5, revision: 5 },
      { record: shadowRecord(2), expected: 2, mark: 5, revision: 5 },
      { record: switchedRecord(3), expected: 3, mark: 5, revision: 5 },
      { record: switchedRecord(3), expected: 3, mark: 2, revision: 4 },
    ];
    for (const { record, expected, mark, revision } of rows) {
      const { h, useCase } = await setup({ record, mark: ['platform', mark] });
      await expectReleased(h, useCase, release(expected), revision);
    }
  });

  it('a switch works again after a record was lost beside a lifted mark', async () => {
    const { h, useCase } = await setup({ mark: ['shell', 5] });
    h.shell.autoAnswer = true;
    expect(await useCase.execute(switchRequest())).toEqual(refused('revision-conflict'));
    await expectReleased(h, useCase, release(0), 5);
    expect(await useCase.execute(switchRequest({ expectedRevision: 5 }))).toMatchObject({ outcome: 'completed', revision: 6 });
  });

  it('keeps the shell stopped on a release while a merge pass runs', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 3], idle: ['busy', 'unknown', 'idle'] });
    for (const answer of [refused('platform-not-stopped'), unknownBecause('platform-state-unreadable')]) {
      expect(await useCase.execute(release(3))).toEqual(answer);
      expect(h.shell.revision).toBe(3);
      expect(await storedRevision(h)).toBe(4);
    }
    await expectReleased(h, useCase, release(3), 4);
    expect(h.spies.compareAndSet).toHaveBeenCalledTimes(1);
  });

  it('an unreadable platform state keeps the shell stopped on a release', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 3], idle: ['unknown'] });
    for (let call = 0; call < 2; call += 1) {
      expect(await useCase.execute(release(3))).toEqual(unknownBecause('platform-state-unreadable'));
      expect(h.shell.revision).toBe(3);
      expect(await ownerOf(h)).not.toBe('platform');
    }
  });

  it('the same release request goes on when the mark is far ahead', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 250] });
    for (const revision of [103, 203]) {
      expect(await useCase.execute(release(3))).toEqual(refused('revision-conflict'));
      expect(await storedRevision(h)).toBe(revision);
      expect(h.shell.revision).toBe(250);
    }
    await expectReleased(h, useCase, release(3), 250);
  });

  it('lifts the kill-all pause only when the platform is idle', async () => {
    const { h, useCase, events } = await setup({ record: switchedRecord(3, true), mark: ['platform', 3], idle: ['busy', 'unknown', 'idle'] });
    const setPause = Object.getPrototypeOf(h.trainPause).set as KillallTrainPauseAdapter['set'];
    const save = Object.getPrototypeOf(h.repo).compareAndSet as CutoverRecordRepositoryAdapter['compareAndSet'];
    await expectNothingChanged(h, () => useCase.execute(rollbackRequest({ expectedRevision: 3 })), refused('shell-stop-mixed'));
    await expectNothingChanged(h, () => useCase.execute(release(3)), refused('platform-not-stopped'));
    await expectNothingChanged(h, () => useCase.execute(release(3)), unknownBecause('platform-state-unreadable'));
    h.spies.trainPauseSet.mockImplementation(async (request) => { events.push('pause'); return setPause.call(h.trainPause, request); });
    h.spies.compareAndSet.mockImplementation(async (request) => { events.push('save'); return save.call(h.repo, request); });
    events.length = 0;
    expect(await useCase.execute(release(3))).toEqual(done(4));
    expect(events.filter((event) => event !== 'read')).toEqual(['idle', 'pause', 'save', 'idle', 'lift']);
    expect((await h.trainPause.read()).status).toBe('clear');
    expect(await ownerOf(h)).toBe('shell');
  });

  it('releases nothing while the kill-all pause cannot be read', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3, true), mark: ['platform', 3] });
    h.spies.trainPauseSet.mockResolvedValueOnce({ outcome: 'refused', reason: 'pause-unreadable' });
    await expectNothingChanged(h, () => useCase.execute(release(3)), unknownBecause('train-pause-write-failed'));
    await expectReleased(h, useCase, release(3), 4);
    expect((await h.trainPause.read()).status).toBe('clear');
  });

  it('a repeated switch whose intent does not name the port goes on without it, and a release ends it', async () => {
    const { h, useCase } = await setup();
    const withoutPort = new ManageCutoverUseCase({ ...h.deps, mergeQueue: h.mergeQueue, ...readers(), shellStop: undefined });
    h.spies.trainPauseSet.mockRejectedValueOnce(new Error('disk gone'));
    expect(await withoutPort.execute(switchRequest())).toEqual(unknownBecause('train-pause-write-failed'));
    // What a build that did not name the port in the intent left behind: that intent, and an answered mark.
    h.shell.revision = 1;
    h.shell.answer = true;
    expect(await withoutPort.execute(switchRequest())).toMatchObject({ outcome: 'completed', record: { trainPauseSetByCutover: true } });
    expect(h.shell.revision).toBe(1);
    expect(await useCase.execute(rollbackRequest())).toEqual(refused('shell-stop-mixed'));
    await expectReleased(h, useCase, release(1), 2);
    expect((await h.trainPause.read()).status).toBe('clear');
  });

  it('releases with a damaged or missing stop mark', async () => {
    for (const prepare of [
      (h: Harness) => { h.shell.readResult = { status: 'unreadable' }; },
      (h: Harness) => { h.shell.readThrows = true; },
      () => undefined,
    ]) {
      const { h, useCase } = await setup({ record: retiredRecord(3) });
      prepare(h);
      h.shell.liftHook = () => { h.shell.readResult = null; h.shell.readThrows = false; };
      await expectReleased(h, useCase, release(3), 4);
    }
  });

  it('goes on with a release after the shell has answered again', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 5] });
    h.shell.readResult = { status: 'unreadable' };
    expect(await useCase.execute(release(3))).toEqual(refused('revision-conflict'));
    expect(await h.repo.read()).toMatchObject({ record: { state: 'shadow', revision: 4 } });
    expect(h.shell.revision).toBe(5);
    h.shell.readResult = null;
    await expectReleased(h, useCase, release(3), 5);
  });

  it('lifts nothing when the record cannot be saved', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 3] });
    h.spies.compareAndSet.mockRejectedValueOnce(new Error('disk gone'));
    await expectNothingChanged(h, () => useCase.execute(release(3)), unknownBecause('cutover-record-write-failed'));
    await expectReleased(h, useCase, release(3), 4);
  });

  it('finishes a release cut short after any save', async () => {
    for (const saves of [1, 2, 3]) {
      const { h, useCase } = await setup({ record: shadowRecord(2), mark: ['platform', 5] });
      const save = Object.getPrototypeOf(h.repo).compareAndSet as CutoverRecordRepositoryAdapter['compareAndSet'];
      h.spies.compareAndSet.mockImplementation(async (request) => {
        const result = await save.call(h.repo, request);
        if (request.next.revision === 2 + saves) throw new Error('cut short');
        return result;
      });
      expect(await useCase.execute(release(2))).toEqual(unknownBecause('cutover-record-write-failed'));
      expect(await storedRevision(h)).toBe(2 + saves);
      expect(h.shell.revision).toBe(5);
      await expectReleased(h, useCase, release(2), 5);
    }
  });

  it('refuses a release while the daemon runs', async () => {
    for (const record of [undefined, shadowRecord(3), switchedRecord(3), rolledBackRecord(3), retiredRecord(3)]) {
      const { h, useCase } = await setup({ record, mark: ['platform', 3], paused: false });
      await expectNothingChanged(h, () => useCase.execute(release(record === undefined ? 0 : 3)), refused('daemon-not-paused'));
      await h.deps.daemonPause.write(true, NOW);
      await expectReleased(h, useCase, release(record === undefined ? 0 : 3), record === undefined ? 3 : 4);
    }
  });

  it('refuses a release from an intact retired state', async () => {
    const { h, useCase } = await setup({ record: retiredRecord(3), mark: ['platform', 2] });
    await expectNothingChanged(h, () => useCase.execute(release(3)), refused('platform-merges'));
    expect(await ownerOf(h)).toBe('platform');
    h.shell.answer = false;
    await expectReleased(h, useCase, release(3), 4);
  });

  it('refuses a release without a stop store', async () => {
    const { h, useCase } = await setup({ record: switchedRecord(3) });
    const unbound = new ManageCutoverUseCase({ ...h.deps, shellStop: undefined });
    await expectNothingChanged(h, () => unbound.execute(release(3)), refused('shell-stop-not-bound'));
    const withoutFolder = new ManageCutoverUseCase({ ...h.deps, shellStop: new ShellTrainStopAdapter() });
    expect(await withoutFolder.execute(release(3))).toEqual(unknownBecause('shell-stop-write-failed'));
    expect(await h.repo.read()).toMatchObject({ record: { state: 'shadow', revision: 4 } });
    await expectReleased(h, useCase, release(3), 4);
  });

  it('refuses a release that names another revision', async () => {
    const rows: readonly (readonly [CutoverRecord | undefined, number])[] = [
      [switchedRecord(3), 2], [switchedRecord(3), 4], [rolledBackRecord(3), 2], [retiredRecord(3), 2], [shadowRecord(2), 3], [undefined, 1],
    ];
    for (const [record, expected] of rows) {
      const { h, useCase } = await setup({ record, mark: ['platform', 3] });
      await expectNothingChanged(h, () => useCase.execute(release(expected)), refused('revision-conflict'));
      const stored = record?.revision ?? 0;
      await expectReleased(h, useCase, release(stored), Math.max(stored + 1, 3));
    }
  });

  it('refuses a malformed release request', async () => {
    const valid = release(3);
    const sparse: unknown[] = [];
    sparse[2] = valid;
    const throwing = Object.defineProperty({ ...valid }, 'expectedRevision', { enumerable: true, get: () => { throw new Error('getter'); } });
    const trap = (): never => { throw new Error('trap'); };
    const rows: readonly unknown[] = [
      null, undefined, [valid], sparse, throwing, new Proxy(valid, { ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap }),
      { ...valid, expectedRevision: '3' }, { ...valid, expectedRevision: -1 }, { ...valid, expectedRevision: 1.5 },
      { ...valid, expectedRevision: 1_000_000_000 }, { ...valid, nowIso: 5 }, { ...valid, nowIso: 'today' }, { ...valid, deadlineIso: 5 },
      { ...valid, operationId: 'op-1' }, { move: 'release-shell', nowIso: NOW }, { move: 'release-shell', expectedRevision: 3 },
      { ...valid, length: 4_294_967_295 },
      ...['__proto__', 'constructor', 'prototype'].map((key) => JSON.parse(`{"${key}":{},${JSON.stringify(valid).slice(1)}`) as unknown),
      Object.fromEntries([...Object.entries(valid), ...Array.from({ length: 10_000 }, (_, index) => [`k${index}`, index])]),
    ];
    const { h, useCase } = await setup({ record: switchedRecord(3), mark: ['platform', 3] });
    for (const row of rows) await expectNothingChanged(h, () => useCase.execute(row), refused('invalid-request'));
    await expectReleased(h, useCase, valid, 4);
  });
});
