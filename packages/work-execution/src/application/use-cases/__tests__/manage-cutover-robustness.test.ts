// The request, store and replay limits that every move of ManageCutoverUseCase keeps.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CutoverJournalAdapter } from '../../../infrastructure/adapters/CutoverJournalAdapter.adapter.js';
import {
  CUTOVER_RECORD_MAX_BYTES,
  CutoverRecordRepositoryAdapter,
} from '../../../infrastructure/adapters/CutoverRecordRepositoryAdapter.adapter.js';
import { sha256HexDigest } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { ManageCutoverUseCase } from '../ManageCutoverUseCase.use-case.js';
import {
  NOW,
  LATER,
  EARLIER_DEADLINE,
  FUTURE_DEADLINE,
  LEGACY_ONLY_SECRET,
  LANE_ONLY_SECRET,
  GITHUB_SECRET,
  switchedRecord,
  ulid,
  type Harness,
  harness,
  resetSpies,
  totalWriteCalls,
  rollbackRequest,
  journalEntries,
} from './manage-cutover-fixture.js';

let tempDir: string;
beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'fleet-cutover-test-'));
});
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('ManageCutoverUseCase robustness bar', () => {
  it('refuses null, primitives, arrays, sparse arrays, unknown moves, missing/wrong-typed fields, and throwing getters without throwing', async () => {
    const h = await harness();
    const throwing: Record<string, unknown> = { move: 'status' };
    Object.defineProperty(throwing, 'nowIso', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const throwingMove: Record<string, unknown> = {};
    Object.defineProperty(throwingMove, 'move', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const inputs: unknown[] = [
      null,
      undefined,
      'str',
      42,
      [],
      new Array(2),
      {},
      { move: 'unknown' },
      { move: 'switch' },
      { move: 'status', extra: 1 },
      { move: 'status', nowIso: 'tomorrow' },
      { move: 'status', nowIso: 5 },
      rollbackRequest({ operationId: undefined }),
      rollbackRequest({ operationId: '' }),
      rollbackRequest({ operationId: 'bad id!' }),
      rollbackRequest({ expectedRevision: -1 }),
      rollbackRequest({ expectedRevision: 0 }),
      rollbackRequest({ expectedRevision: 1.5 }),
      rollbackRequest({ expectedRevision: '1' }),
      rollbackRequest({ nowIso: undefined }),
      rollbackRequest({ extra: true }),
      throwing,
      throwingMove,
    ];
    resetSpies(h);
    for (const input of inputs) {
      const result = await h.useCase.execute(input);
      expect(result.outcome).toBe('refused');
    }
    expect(h.spies.repoRead).not.toHaveBeenCalled();
    expect(totalWriteCalls(h)).toBe(0);

    const adapter = new CutoverRecordRepositoryAdapter({ stateDir: tempDir });
    const casInputs: unknown[] = [
      null,
      undefined,
      'str',
      [],
      new Array(2),
      {},
      { move: 'unknown' },
      { expectedRevision: -1, next: switchedRecord(1) },
      { expectedRevision: 0.5, next: switchedRecord(1) },
      { expectedRevision: 0 },
      { expectedRevision: 0, next: switchedRecord(1), extra: true },
      { expectedRevision: 0, next: switchedRecord(1), deadlineIso: 'soon' },
      throwing,
      { expectedRevision: 0, next: throwing },
    ];
    const throwingExpected: Record<string, unknown> = { next: switchedRecord(1) };
    Object.defineProperty(throwingExpected, 'expectedRevision', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    casInputs.push(throwingExpected);
    for (const input of casInputs) {
      const result = await adapter.compareAndSet(input as never);
      expect(result.outcome).toBe('refused');
    }
    expect(existsSync(join(tempDir, 'cutover.json'))).toBe(false);
  });

  it('stops before outbound calls once deadlineIso is reached and leaves partial rollback recoverable on the next pass', async () => {
    // Before any read.
    const early = await harness();
    resetSpies(early);
    expect(await early.useCase.execute(rollbackRequest({ deadlineIso: EARLIER_DEADLINE }))).toEqual({
      outcome: 'unknown',
      reason: 'deadline-exceeded',
    });
    expect(await early.useCase.execute({ move: 'status', deadlineIso: EARLIER_DEADLINE })).toEqual({
      outcome: 'unknown',
      reason: 'deadline-exceeded',
    });
    expect(early.spies.repoRead).not.toHaveBeenCalled();
    expect(early.spies.journalList).not.toHaveBeenCalled();
    expect(totalWriteCalls(early)).toBe(0);

    // After the intent, before daemonPause.write.
    const afterIntent = await harness();
    const appendOriginal = afterIntent.journal.append.bind(afterIntent.journal);
    afterIntent.spies.journalAppend.mockImplementationOnce(async (entry) => {
      const appended = await appendOriginal(entry);
      afterIntent.clock.now = LATER;
      return appended;
    });
    afterIntent.spies.daemonPauseWrite.mockClear();
    const cut = await afterIntent.useCase.execute(rollbackRequest({ deadlineIso: '2026-11-05T12:30:00.000Z' }));
    expect(cut).toEqual({ outcome: 'unknown', reason: 'deadline-exceeded' });
    expect(afterIntent.spies.daemonPauseWrite).not.toHaveBeenCalled();
    expect(await journalEntries(afterIntent, 'cutover/rollback@1')).toHaveLength(1);
    afterIntent.clock.now = NOW;
    expect(await afterIntent.useCase.execute(rollbackRequest({ deadlineIso: FUTURE_DEADLINE }))).toMatchObject({
      outcome: 'completed',
      replayed: false,
      revision: 2,
    });
    expect(await journalEntries(afterIntent, 'cutover/rollback@1')).toHaveLength(2);

    // Between daemonPause.write and compareAndSet.
    const mid = await harness();
    const writeOriginal = mid.daemonPause.write.bind(mid.daemonPause);
    mid.spies.daemonPauseWrite.mockImplementationOnce(async (paused, changedAtIso) => {
      const written = await writeOriginal(paused, changedAtIso);
      mid.clock.now = LATER;
      return written;
    });
    const half = await mid.useCase.execute(rollbackRequest({ deadlineIso: '2026-11-05T12:30:00.000Z' }));
    expect(half).toEqual({ outcome: 'unknown', reason: 'deadline-exceeded' });
    expect((await mid.daemonPause.read()).state).toBe('paused');
    expect(mid.spies.compareAndSet).not.toHaveBeenCalled();
    expect(await mid.repo.read()).toMatchObject({ status: 'ok', record: { state: 'switched', revision: 1 } });
    mid.clock.now = NOW;
    expect(await mid.useCase.execute(rollbackRequest({ deadlineIso: FUTURE_DEADLINE }))).toMatchObject({
      outcome: 'completed',
      state: 'rolled-back',
      revision: 2,
    });
    expect((await mid.trainPause.read()).status).toBe('clear');
    expect(await journalEntries(mid, 'cutover/rollback@1')).toHaveLength(2);
  });

  it('records cutover/rollback@<revision> once, recovers a crash after intent or after CAS, and replays without repeating writes', async () => {
    // (a) crash after the intent, before the compare-and-set completes.
    const a = await harness();
    a.spies.daemonPauseWrite.mockRejectedValueOnce(new Error('disk gone'));
    expect(await a.useCase.execute(rollbackRequest())).toEqual({ outcome: 'unknown', reason: 'daemon-pause-write-failed' });
    expect(await journalEntries(a, 'cutover/rollback@1')).toHaveLength(1);
    expect(await a.useCase.execute(rollbackRequest())).toMatchObject({ outcome: 'completed', replayed: false, revision: 2 });
    expect(await journalEntries(a, 'cutover/rollback@1')).toHaveLength(2);

    // (b) crash after the compare-and-set, before the result is journaled.
    const b = await harness();
    const appendOriginal = (entry: Parameters<CutoverJournalAdapter['append']>[0]): ReturnType<CutoverJournalAdapter['append']> =>
      CutoverJournalAdapter.prototype.append.call(b.journal, entry);
    b.spies.journalAppend.mockImplementation(async (entry) =>
      entry.kind === 'result' ? { outcome: 'refused', reason: 'store-unreadable' } : appendOriginal(entry),
    );
    expect(await b.useCase.execute(rollbackRequest())).toEqual({ outcome: 'unknown', reason: 'journal-append-failed' });
    expect(await b.repo.read()).toMatchObject({ status: 'ok', record: { state: 'rolled-back', revision: 2 } });
    b.spies.journalAppend.mockImplementation(async (entry) => appendOriginal(entry));
    resetSpies(b);
    expect(await b.useCase.execute(rollbackRequest())).toMatchObject({ outcome: 'completed', replayed: false, revision: 2 });
    expect(b.spies.trainPauseSet).not.toHaveBeenCalled();
    expect(b.spies.compareAndSet).not.toHaveBeenCalled();
    expect(await journalEntries(b, 'cutover/rollback@1')).toEqual([
      expect.objectContaining({ kind: 'intent' }),
      expect.objectContaining({ kind: 'result', outcome: 'completed' }),
    ]);

    // (c) a completed rollback repeated: recorded outcome, zero writes.
    resetSpies(b);
    expect(await b.useCase.execute(rollbackRequest())).toMatchObject({ outcome: 'completed', replayed: true, revision: 2 });
    expect(b.spies.daemonPauseWrite).not.toHaveBeenCalled();
    expect(b.spies.trainPauseSet).not.toHaveBeenCalled();
    expect(b.spies.compareAndSet).not.toHaveBeenCalled();
    expect(b.spies.journalAppend).not.toHaveBeenCalled();

    // (d) cutover/rollback@10 never collides with cutover/rollback@1.
    const d = await harness();
    const otherDigest = sha256HexDigest('{"move":"rollback","expectedRevision":10,"operationId":"other"}');
    await d.journal.append({ key: 'cutover/rollback@10', kind: 'intent', entryId: ulid(800), recordedAtIso: NOW, digest: otherDigest });
    await d.journal.append({
      key: 'cutover/rollback@10',
      kind: 'result',
      entryId: ulid(801),
      recordedAtIso: NOW,
      outcome: 'completed',
      reasonCode: 'rolled-back',
      digest: otherDigest,
    });
    expect(await d.useCase.execute(rollbackRequest())).toMatchObject({ outcome: 'completed', replayed: false, revision: 2 });
    expect(await journalEntries(d, 'cutover/rollback@1')).toHaveLength(2);
    expect(await journalEntries(d, 'cutover/rollback@10')).toHaveLength(2);
  });

  it('reports unreadable or unknown-version cutover, daemon-status, daemon-pause, train-pause, and journal stores as unknown, never as shadow, clear, or completed', async () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const statusCases: Array<[string, (h: Harness) => void, string]> = [
      ['cutover unknown-version', (h) => h.spies.repoRead.mockResolvedValue({ status: 'unknown-version' }), 'cutover-record-unknown-version'],
      ['cutover unreadable', (h) => h.spies.repoRead.mockResolvedValue({ status: 'unreadable' }), 'cutover-record-unreadable'],
      ['cutover throws', (h) => h.spies.repoRead.mockImplementation(boom), 'cutover-record-unreadable'],
      ['daemon status unreadable', (h) => ((h.deps as { daemonStatus: unknown }).daemonStatus = { read: async () => ({ status: 'unreadable' }) }), 'daemon-status-unreadable'],
      ['daemon status throws', (h) => ((h.deps as { daemonStatus: unknown }).daemonStatus = { read: boom }), 'daemon-status-unreadable'],
      ['daemon pause unreadable', (h) => ((h.deps as { daemonPauseRead: unknown }).daemonPauseRead = { read: async () => ({ state: 'unreadable' }) }), 'daemon-pause-unreadable'],
      ['daemon pause throws', (h) => ((h.deps as { daemonPauseRead: unknown }).daemonPauseRead = { read: boom }), 'daemon-pause-unreadable'],
      ['train pause unreadable', (h) => ((h.deps as { trainPauseRead: unknown }).trainPauseRead = { read: async () => ({ status: 'unreadable' }) }), 'train-pause-unreadable'],
      ['train pause throws', (h) => ((h.deps as { trainPauseRead: unknown }).trainPauseRead = { read: boom }), 'train-pause-unreadable'],
    ];
    for (const [label, arrange, reason] of statusCases) {
      const h = await harness();
      arrange(h);
      const useCase = new ManageCutoverUseCase(h.deps);
      expect({ label, result: await useCase.execute({ move: 'status' }) }).toEqual({ label, result: { outcome: 'unknown', reason } });
    }
    for (const [label, arrange, reason] of statusCases.filter(([label]) => !label.startsWith('daemon status'))) {
      const h = await harness();
      arrange(h);
      resetSpies(h);
      const useCase = new ManageCutoverUseCase(h.deps);
      const result = await useCase.execute(rollbackRequest());
      expect({ label, result }).toEqual({ label, result: { outcome: 'unknown', reason } });
      expect(h.spies.daemonPauseWrite).not.toHaveBeenCalled();
      expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
      expect(h.spies.compareAndSet).not.toHaveBeenCalled();
    }
    for (const arrange of [
      (h: Harness) => h.spies.journalList.mockResolvedValue({ outcome: 'unreadable' }),
      (h: Harness) => h.spies.journalList.mockImplementation(boom),
    ]) {
      const h = await harness();
      arrange(h);
      resetSpies(h);
      expect(await h.useCase.execute(rollbackRequest())).toEqual({ outcome: 'unknown', reason: 'journal-unreadable' });
      expect(totalWriteCalls(h)).toBe(0);
    }

    // On disk: corrupt bytes and schemaVersion 99 are reported, and a status never quarantines the pause files.
    const dir = join(tempDir, 'state');
    mkdirSync(join(dir, 'daemon'), { recursive: true });
    const pausePath = join(dir, 'daemon', 'paused.json');
    const trainPath = join(dir, 'killall-train-pause.json');
    const h = await harness({ stateDir: dir });
    writeFileSync(pausePath, '{ not json');
    expect(await h.useCase.execute({ move: 'status' })).toEqual({ outcome: 'unknown', reason: 'daemon-pause-unreadable' });
    expect(readFileSync(pausePath, 'utf8')).toBe('{ not json');
    rmSync(pausePath);
    writeFileSync(trainPath, '{"schemaVersion":99}');
    expect(await h.useCase.execute({ move: 'status' })).toEqual({ outcome: 'unknown', reason: 'train-pause-unreadable' });
    expect(readFileSync(trainPath, 'utf8')).toBe('{"schemaVersion":99}');
    expect(existsSync(join(dir, 'quarantine'))).toBe(false);
    expect(existsSync(join(dir, 'daemon', 'quarantine'))).toBe(false);
    writeFileSync(join(dir, 'cutover.json'), JSON.stringify({ ...switchedRecord(1), schemaVersion: 99 }));
    expect(await h.useCase.execute({ move: 'status' })).toEqual({ outcome: 'unknown', reason: 'cutover-record-unknown-version' });
  });

  it('refuses secret-shaped inputs from both secret registries and never echoes paths or raw input values in results', async () => {
    const dir = join(tempDir, 'state-secret');
    const h = await harness({ stateDir: dir });
    resetSpies(h);
    for (const secret of [LEGACY_ONLY_SECRET, LANE_ONLY_SECRET, GITHUB_SECRET]) {
      for (const input of [
        rollbackRequest({ operationId: secret }),
        rollbackRequest({ nowIso: secret }),
        { move: 'status', nowIso: secret },
        { move: 'status', deadlineIso: secret },
        { move: 'status', extra: secret },
        { move: secret },
      ]) {
        const result = await h.useCase.execute(input);
        expect(result).toEqual({ outcome: 'refused', reason: 'secret-shaped' });
        expect(JSON.stringify(result)).not.toContain(secret);
      }
    }
    expect(h.spies.repoRead).not.toHaveBeenCalled();
    expect(totalWriteCalls(h)).toBe(0);

    const sentinel = 'sentinel-operation-id';
    const outputs = [
      await h.useCase.execute({ move: 'status' }),
      await h.useCase.execute(rollbackRequest({ operationId: sentinel })),
      await h.useCase.execute(rollbackRequest({ operationId: sentinel })),
      await h.useCase.execute(rollbackRequest({ operationId: 'another-sentinel' })),
      await h.useCase.execute({ move: 'status' }),
    ];
    const text = JSON.stringify(outputs);
    expect(text).not.toContain(dir);
    expect(text).not.toContain(tempDir);
    expect(text).not.toContain(sentinel);
    expect(text).not.toContain('another-sentinel');
  });

  it('refuses oversized request fields and oversized cutover.json files without reading unbounded bytes', async () => {
    const h = await harness();
    resetSpies(h);
    for (const input of [
      rollbackRequest({ operationId: 'a'.repeat(129) }),
      rollbackRequest({ operationId: 'a'.repeat(5000) }),
      rollbackRequest({ nowIso: `2026-11-05T12:00:00.000Z${' '.repeat(65)}` }),
      rollbackRequest({ nowIso: '2026-11-05T12:00:00.000000000000000000000000000000000000000000000000000000000Z' }),
      { move: 'status', nowIso: 'x'.repeat(1000) },
      { move: 'status', deadlineIso: `${NOW}${'0'.repeat(70)}` },
    ]) {
      expect(await h.useCase.execute(input)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(h.spies.repoRead).not.toHaveBeenCalled();

    const dir = join(tempDir, 'state-big');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cutover.json'), `${JSON.stringify(switchedRecord(1))}${' '.repeat(CUTOVER_RECORD_MAX_BYTES)}`);
    const repo = new CutoverRecordRepositoryAdapter({ stateDir: dir });
    expect(await repo.read()).toEqual({ status: 'unreadable' });
    expect(await repo.compareAndSet({ expectedRevision: 1, next: switchedRecord(2) })).toEqual({
      outcome: 'refused',
      reason: 'unreadable',
    });
    const big = await harness({ stateDir: dir, seed: null });
    expect(await big.useCase.execute({ move: 'status' })).toEqual({ outcome: 'unknown', reason: 'cutover-record-unreadable' });
  });

  it('refuses a retried rollback after a failed post-intent step when operationId changes before any store write occurs', async () => {
    const h = await harness();
    h.spies.daemonPauseWrite.mockRejectedValueOnce(new Error('disk gone'));
    expect(await h.useCase.execute(rollbackRequest({ operationId: 'op-1' }))).toEqual({
      outcome: 'unknown',
      reason: 'daemon-pause-write-failed',
    });
    expect(await journalEntries(h, 'cutover/rollback@1')).toHaveLength(1);
    resetSpies(h);

    expect(await h.useCase.execute(rollbackRequest({ operationId: 'op-2' }))).toEqual({
      outcome: 'refused',
      reason: 'intent-digest-mismatch',
    });
    expect(h.spies.daemonPauseWrite).not.toHaveBeenCalled();
    expect(h.spies.trainPauseSet).not.toHaveBeenCalled();
    expect(h.spies.compareAndSet).not.toHaveBeenCalled();
    expect(h.spies.journalAppend).not.toHaveBeenCalled();

    // The original request still finishes the move.
    expect(await h.useCase.execute(rollbackRequest({ operationId: 'op-1' }))).toMatchObject({ outcome: 'completed', revision: 2 });
    // And a changed operationId is refused after completion too, before any cached outcome is returned.
    expect(await h.useCase.execute(rollbackRequest({ operationId: 'op-2' }))).toEqual({
      outcome: 'refused',
      reason: 'intent-digest-mismatch',
    });
  });

  it('maps failed writes after the intent to unknown, and a compare-and-set conflict to a refusal', async () => {
    const lift = await harness();
    lift.spies.trainPauseSet.mockResolvedValueOnce({ outcome: 'refused', reason: 'pause-unreadable' });
    expect(await lift.useCase.execute(rollbackRequest())).toEqual({ outcome: 'unknown', reason: 'train-pause-write-failed' });

    const cas = await harness();
    cas.spies.compareAndSet.mockResolvedValueOnce({ outcome: 'refused', reason: 'unreadable' });
    expect(await cas.useCase.execute(rollbackRequest())).toEqual({ outcome: 'unknown', reason: 'cutover-record-write-failed' });
    cas.spies.compareAndSet.mockResolvedValueOnce({ outcome: 'conflict', currentRevision: 7 });
    expect(await cas.useCase.execute(rollbackRequest())).toEqual({ outcome: 'refused', reason: 'revision-conflict' });

    const intent = await harness();
    intent.spies.journalAppend.mockResolvedValueOnce({ outcome: 'refused', reason: 'store-unreadable' });
    expect(await intent.useCase.execute(rollbackRequest())).toEqual({ outcome: 'unknown', reason: 'journal-append-failed' });
    expect(await journalEntries(intent, 'cutover/rollback@1')).toHaveLength(0);
  });
});
