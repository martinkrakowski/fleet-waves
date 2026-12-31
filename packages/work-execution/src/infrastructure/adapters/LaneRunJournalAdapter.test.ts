import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  LaneRunJournalEntryKind,
  LaneRunJournalEntryRecord,
  LaneRunJournalOutcome,
} from '../../domain/lane-run-journal.js';
import {
  buildLaneRunStepKey,
  buildMergeKey,
  laneRunPremergeKey,
  laneRunStopForceKey,
  laneRunStopKey,
} from '../../domain/lane-run-keys.js';
import type {
  LaneRunKeyVia,
  LaneRunStepKeyParts,
} from '../../domain/lane-run-keys.js';
import type { LaneRunStopKeyMode } from '../../domain/lane-run-keys.js';
import { LANE_RUN_KEY_ATTEMPT_RULE, LANE_RUN_KEY_HEAD_RULE } from '../../domain/lane-run-records.js';
import type { LaneRunKeyStep } from '../../domain/lane-run-records.js';
import {
  FileLockTimeoutError,
  StateFileUnknownVersionError,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  withFileLock,
} from './file-store.js';
import {
  LaneRunJournalAdapter,
  RUN_JOURNAL_DEFAULT_LOCK_WAIT_MS,
  RUN_JOURNAL_LOCK_WAIT_MS,
  resetRunJournalReadCache,
} from './LaneRunJournalAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from './ConductorDriverLeaseAdapter.adapter.js';
import type { FenceRefusal, FenceToken } from '../../domain/fence-token.js';
import type { FenceVerifier } from './LaneRunJournalAdapter.adapter.js';

let ulidCounter = 0;

/** A REQUEST_ID_PATTERN-conformant ULID (start 0, then 25 zero-padded digits). */
function nextUlid(): string {
  ulidCounter += 1;
  return `0${String(ulidCounter).padStart(25, '0')}`;
}

const RUN_ID = `run-${nextUlid()}`;

function stepKeyFor(step: LaneRunKeyStep): string {
  if (step === 'premerge') {
    const built = laneRunPremergeKey(RUN_ID, 0, '0123456789ab');
    if (!built.ok) {
      throw new Error(built.error);
    }
    return built.key;
  }
  const parts: LaneRunStepKeyParts = {
    runId: RUN_ID,
    round: 0,
    step,
    seatIndex: 0,
    attemptOrdinal: LANE_RUN_KEY_ATTEMPT_RULE[step] === 'required' ? 1 : null,
    head12: LANE_RUN_KEY_HEAD_RULE[step] === 'required' ? '0123456789ab' : null,
    retry: null,
  };
  const built = buildLaneRunStepKey(parts);
  if (!built.ok) {
    throw new Error(built.error);
  }
  return built.key;
}

function baseEntry(
  kind: LaneRunJournalEntryKind,
  overrides: Partial<LaneRunJournalEntryRecord> = {},
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: nextUlid(),
    kind,
    key: null,
    runId: null,
    recordedAtIso: '2026-10-27T00:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    schemaVersion: 1,
    ...overrides,
  };
}

function stepIntent(step: LaneRunKeyStep): LaneRunJournalEntryRecord {
  return baseEntry('intent', { key: stepKeyFor(step), runId: RUN_ID, mintedId: nextUlid() });
}

function resultEntry(key: string, outcome: LaneRunJournalOutcome): LaneRunJournalEntryRecord {
  return baseEntry('result', { key, runId: RUN_ID, outcome });
}

function conductEntry(): LaneRunJournalEntryRecord {
  return baseEntry('conduct', { runId: RUN_ID, state: 'running' });
}

function conductFor(
  runId: string,
  state: LaneRunJournalEntryRecord['state'],
  recordedAtIso: string,
): LaneRunJournalEntryRecord {
  return baseEntry('conduct', { runId, state, recordedAtIso });
}

function stepIntentFor(
  runId: string,
  step: LaneRunKeyStep,
  recordedAtIso: string,
): LaneRunJournalEntryRecord {
  const built = buildLaneRunStepKey({
    runId,
    round: 0,
    step,
    seatIndex: 0,
    attemptOrdinal: LANE_RUN_KEY_ATTEMPT_RULE[step] === 'required' ? 1 : null,
    head12: LANE_RUN_KEY_HEAD_RULE[step] === 'required' ? '0123456789ab' : null,
    retry: null,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return baseEntry('intent', {
    key: built.key,
    runId,
    mintedId: nextUlid(),
    recordedAtIso,
  });
}

function stopIntent(mode: LaneRunStopKeyMode, via: LaneRunKeyVia = 'web'): LaneRunJournalEntryRecord {
  const built = mode === 'force' ? laneRunStopForceKey(RUN_ID, via) : laneRunStopKey(RUN_ID, via);
  if (!built.ok) {
    throw new Error(built.error);
  }
  return baseEntry('intent', { key: built.key, runId: RUN_ID, mode, expectedRevision: 3 });
}

describe('LaneRunJournalAdapter', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-journal-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  function adapterFor(mode: 'memory' | 'file'): LaneRunJournalAdapter {
    return mode === 'memory' ? new LaneRunJournalAdapter() : new LaneRunJournalAdapter({ stateDir: tempDir });
  }

  function concurrentAdapters(mode: 'memory' | 'file', count: number): LaneRunJournalAdapter[] {
    const memory = new LaneRunJournalAdapter();
    return Array.from({ length: count }, () =>
      mode === 'memory' ? memory : new LaneRunJournalAdapter({ stateDir: tempDir }),
    );
  }

  describe.each(['memory', 'file'] as const)('%s store', (mode) => {
    it('appends intents, results and conduct in order; lists per run and key; refusals write nothing', async () => {
      const adapter = adapterFor(mode);

      const dispatchKey = stepKeyFor('dispatch');
      const collectKey = stepKeyFor('collect');

      const intent1 = stepIntent('dispatch');
      const result1 = resultEntry(dispatchKey, 'completed');
      const intent2 = stepIntent('collect');
      const result2a = resultEntry(collectKey, 'ambiguous');
      const result2b = resultEntry(collectKey, 'completed');
      const conduct = conductEntry();

      await expect(adapter.append(intent1)).resolves.toEqual({ outcome: 'appended', entry: intent1 });
      await expect(adapter.append(result1)).resolves.toMatchObject({ outcome: 'appended' });
      await expect(adapter.append(intent2)).resolves.toMatchObject({ outcome: 'appended' });
      await expect(adapter.append(result2a)).resolves.toMatchObject({ outcome: 'appended' });
      await expect(adapter.append(result2b)).resolves.toMatchObject({ outcome: 'appended' });
      await expect(adapter.append(conduct)).resolves.toMatchObject({ outcome: 'appended' });

      const runEntries = await adapter.listForRun(RUN_ID);
      expect(runEntries.map((entry) => entry.entryId)).toEqual([
        intent1.entryId,
        result1.entryId,
        intent2.entryId,
        result2a.entryId,
        result2b.entryId,
        conduct.entryId,
      ]);

      const collectEntries = await adapter.listForKey(collectKey);
      expect(collectEntries.map((entry) => entry.entryId)).toEqual([
        intent2.entryId,
        result2a.entryId,
        result2b.entryId,
      ]);

      expect(await adapter.listForRun(`run-${nextUlid()}`)).toEqual([]);
      expect(await adapter.listForRun('not-a-run-id')).toEqual([]);
      expect(await adapter.listForRun(123 as unknown as string)).toEqual([]);
      expect(await adapter.listForKey('no-such-key')).toEqual([]);

      await expect(adapter.append(stepIntent('dispatch'))).resolves.toEqual({
        outcome: 'refused',
        reason: 'duplicate-key',
        detail: null,
      });

      await expect(adapter.append(resultEntry(stepKeyFor('gate'), 'completed'))).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'result-without-intent',
      });

      await expect(adapter.append(resultEntry(collectKey, 'refused'))).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'result-after-final',
      });

      await expect(adapter.append(intent1)).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'duplicate-entry-id',
      });

      const gracefulStopBuilt = laneRunStopKey(RUN_ID, 'web');
      if (!gracefulStopBuilt.ok) {
        throw new Error(gracefulStopBuilt.error);
      }
      const gracefulStopKey = gracefulStopBuilt.key;
      await expect(
        adapter.append(baseEntry('intent', { key: gracefulStopKey, runId: RUN_ID, mode: 'force', expectedRevision: 3 })),
      ).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'stop-mode-mismatch',
      });

      await expect(adapter.append({ ...stepIntent('collect'), kind: 'bogus' } as unknown as LaneRunJournalEntryRecord)).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'invalid-entry',
      });

      await expect(adapter.append(stopIntent('graceful', 'web'))).resolves.toMatchObject({ outcome: 'appended' });
      await expect(adapter.append(stopIntent('graceful', 'cli'))).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'stop-already-requested',
      });

      await expect(adapter.append(stopIntent('force', 'web'))).resolves.toMatchObject({ outcome: 'appended' });
      await expect(adapter.append(stopIntent('graceful', 'cli'))).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'stop-already-forced',
      });

      expect((await adapter.listForKey(dispatchKey)).map((entry) => entry.entryId)).toEqual([
        intent1.entryId,
        result1.entryId,
      ]);
      expect((await adapter.listForKey(collectKey)).map((entry) => entry.entryId)).toEqual([
        intent2.entryId,
        result2a.entryId,
        result2b.entryId,
      ]);
    });

    it('returns fresh copies; mutating returned entries does not change the store', async () => {
      const adapter = adapterFor(mode);
      const intent = stepIntent('collect');
      await adapter.append(intent);

      const listed = await adapter.listForKey(stepKeyFor('collect'));
      expect(listed).toHaveLength(1);
      const tamperedListed = listed[0] as unknown as { key: string; mode: string | null };
      tamperedListed.key = 'tampered-key';
      tamperedListed.mode = 'force';

      const again = await adapter.listForKey(stepKeyFor('collect'));
      expect(again[0]).toMatchObject({ key: stepKeyFor('collect'), mode: null, entryId: intent.entryId });

      const appended = await adapter.append(stepIntent('gate'));
      if (appended.outcome === 'appended') {
        (appended.entry as unknown as { entryId: string }).entryId = 'tampered-entry-id';
      }
      const runList = await adapter.listForRun(RUN_ID);
      expect(runList.some((entry) => entry.entryId === 'tampered-entry-id')).toBe(false);
    });

    it('ten concurrent appends of the same step-key intent leave exactly one appended', async () => {
      const adapters = concurrentAdapters(mode, 10);
      const results = await Promise.all(adapters.map((adapter) => adapter.append(stepIntent('dispatch'))));

      const appended = results.filter((result) => result.outcome === 'appended');
      const refused = results.filter((result) => result.outcome === 'refused');
      expect(appended).toHaveLength(1);
      expect(refused).toHaveLength(9);
      for (const result of refused) {
        expect(result.reason).toBe('duplicate-key');
      }
      expect(await adapters[0]!.listForKey(stepKeyFor('dispatch'))).toHaveLength(1);
    });

    it('two stops for one run at once never both pass', async () => {
      const adapters = concurrentAdapters(mode, 2);

      const graceful = await Promise.all([
        adapters[0]!.append(stopIntent('graceful', 'web')),
        adapters[1]!.append(stopIntent('graceful', 'cli')),
      ]);
      expect(graceful.filter((result) => result.outcome === 'appended')).toHaveLength(1);
      expect(graceful.filter((result) => result.outcome === 'refused')).toHaveLength(1);
      expect(graceful.find((result) => result.outcome === 'refused')!.reason).toBe('stop-already-requested');

      const forced = await Promise.all([
        adapters[0]!.append(stopIntent('force', 'web')),
        adapters[1]!.append(stopIntent('force', 'cli')),
      ]);
      expect(forced.filter((result) => result.outcome === 'appended')).toHaveLength(1);
      expect(forced.filter((result) => result.outcome === 'refused')).toHaveLength(1);
      expect(forced.find((result) => result.outcome === 'refused')!.reason).toBe('stop-already-requested');
    });

    it('a graceful and a force stop at once: both when the graceful lands first, else the graceful is forced', async () => {
      const adapters = concurrentAdapters(mode, 2);

      const results = await Promise.all([
        adapters[0]!.append(stopIntent('graceful', 'web')),
        adapters[1]!.append(stopIntent('force', 'cli')),
      ]);

      const appended = results.filter((result) => result.outcome === 'appended');
      const refused = results.filter((result) => result.outcome === 'refused');
      const gracefulAppended = appended.some((result) => result.entry.mode === 'graceful');
      expect(appended.some((result) => result.entry.mode === 'force')).toBe(true);

      if (gracefulAppended) {
        expect(appended).toHaveLength(2);
        expect(refused).toHaveLength(0);
      } else {
        expect(appended).toHaveLength(1);
        expect(refused).toHaveLength(1);
        expect(refused[0]!.reason).toBe('stop-already-forced');
      }

      const stopIntents = (await adapters[0]!.listForRun(RUN_ID)).filter((entry) => entry.mode !== null);
      expect(stopIntents.filter((entry) => entry.mode === 'force')).toHaveLength(1);
      expect(stopIntents.filter((entry) => entry.mode === 'graceful')).toHaveLength(gracefulAppended ? 1 : 0);
    });
  });

  describe('file-only behaviors', () => {
    it('lists with a fresh adapter what the first wrote, equal entry by entry; the file is a JSON array', async () => {
      const first = new LaneRunJournalAdapter({ stateDir: tempDir });
      const entries = [stepIntent('dispatch'), resultEntry(stepKeyFor('dispatch'), 'completed'), conductEntry()];
      for (const entry of entries) {
        await first.append(entry);
      }

      const fresh = new LaneRunJournalAdapter({ stateDir: tempDir });
      await expect(fresh.listForRun(RUN_ID)).resolves.toEqual(await first.listForRun(RUN_ID));

      const parsed = JSON.parse(await fs.readFile(path.join(tempDir, 'run-journal.json'), 'utf8')) as unknown;
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed as unknown[]).toHaveLength(entries.length);
    });

    it('reads a pre-KF-14a journal file whose entries carry no detail as detail null', async () => {
      const legacy = { ...stepIntent('dispatch') } as Record<string, unknown>;
      delete legacy.detail;
      await fs.writeFile(path.join(tempDir, 'run-journal.json'), JSON.stringify([legacy]), 'utf8');

      const adapter = new LaneRunJournalAdapter({ stateDir: tempDir });
      const entries = await adapter.listForRun(RUN_ID);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.detail).toBeNull();
    });

    it('quarantines a file holding one invalid entry or not JSON, keeping the exact bytes', async () => {
      const bad = JSON.stringify([{ bogus: true }]);
      await fs.writeFile(path.join(tempDir, 'run-journal.json'), bad, 'utf8');

      const adapter = new LaneRunJournalAdapter({ stateDir: tempDir });
      await expect(adapter.append(stepIntent('dispatch'))).rejects.toBeInstanceOf(StateFileUnreadableError);
      await expect(adapter.listForRun(RUN_ID)).rejects.toBeInstanceOf(StateFileUnreadableError);

      const quarantineDir = path.join(tempDir, 'quarantine');
      const copies = await fs.readdir(quarantineDir);
      expect(copies).toHaveLength(1);
      expect(await fs.readFile(path.join(quarantineDir, copies[0]!), 'utf8')).toBe(bad);

      await fs.writeFile(path.join(tempDir, 'run-journal.json'), '{ not json', 'utf8');
      await expect(adapter.listForKey('anything')).rejects.toBeInstanceOf(StateFileUnreadableError);
    });

    it('refuses file names that collide with another store or are unsafe', async () => {
      const colliding = new LaneRunJournalAdapter({ stateDir: tempDir, fileName: 'journal.json' });
      await expect(colliding.listForRun(RUN_ID)).rejects.toThrow(/collides with another store/);

      const escaping = new LaneRunJournalAdapter({ stateDir: tempDir, fileName: '../x.json' });
      await expect(escaping.listForRun(RUN_ID)).rejects.toThrow(/unsafe state file name/);
    });
  });

  describe('listForKeyPrefix (SH6: every entry under a key prefix from one read)', () => {
    const DIGEST = '0123456789ab';
    const OTHER_DIGEST = 'fedcba098765';
    const PREFIX = `merge/${DIGEST}/`;

    function mergeKeyFor(digest: string, pullRequest: number): string {
      const built = buildMergeKey({
        repoDigest: digest,
        pullRequest,
        head12: DIGEST,
        action: 'merge-pr',
        attemptOrdinal: null,
        retry: null,
      });
      if (!built.ok) {
        throw new Error(built.error);
      }
      return built.key;
    }

    function mergeIntent(pullRequest: number, digest: string = DIGEST): LaneRunJournalEntryRecord {
      return baseEntry('intent', { key: mergeKeyFor(digest, pullRequest), runId: RUN_ID, mintedId: nextUlid() });
    }

    describe.each(['memory', 'file'] as const)('%s store', (mode) => {
      it('returns entries in append order, only for the requested digest', async () => {
        const adapter = adapterFor(mode);
        const first = mergeIntent(1);
        const conduct = conductEntry();
        const second = mergeIntent(2);
        const other = mergeIntent(3, OTHER_DIGEST);
        for (const entry of [first, conduct, second, other]) {
          await adapter.append(entry);
        }

        const listed = await adapter.listForKeyPrefix(PREFIX);
        expect(listed.map((entry) => entry.entryId)).toEqual([first.entryId, second.entryId]);
        expect(listed.every((entry) => entry.key !== null && entry.key.startsWith(PREFIX))).toBe(true);
      });

      it('returns fresh copies; mutating a returned entry does not change the store', async () => {
        const adapter = adapterFor(mode);
        await adapter.append(mergeIntent(1));

        const listed = await adapter.listForKeyPrefix(PREFIX);
        expect(listed).toHaveLength(1);
        (listed[0] as unknown as { key: string }).key = 'tampered-key';

        const again = await adapter.listForKeyPrefix(PREFIX);
        expect(again).toHaveLength(1);
        expect(again[0]!.key).toBe(mergeKeyFor(DIGEST, 1));
      });

      it.each([
        ['the empty string', ''],
        ['a family with no trailing slash', 'merge'],
        ['an uppercase family', 'MERGE/'],
        ['a path-traversal-shaped digest', 'merge/../'],
        ['a 13-hex-character digest', 'merge/0123456789abc/'],
      ])('returns [] rather than throwing for an invalid prefix: %s', async (_label, prefix) => {
        const adapter = adapterFor(mode);
        await adapter.append(mergeIntent(1));
        expect(await adapter.listForKeyPrefix(prefix as string)).toEqual([]);
      });

      it('returns [] for a non-string prefix', async () => {
        const adapter = adapterFor(mode);
        await adapter.append(mergeIntent(1));
        expect(await adapter.listForKeyPrefix(123 as unknown as string)).toEqual([]);
      });
    });

    it('reads the backing file once per call, in file mode', async () => {
      const adapter = new LaneRunJournalAdapter({ stateDir: tempDir });
      await adapter.append(mergeIntent(1));
      await adapter.append(mergeIntent(2));

      // The adapter's one store read for a scan is `readEntriesFromDisk`; the
      // filter runs on the already-read list, never once per entry.
      const readSpy = vi.spyOn(
        adapter as unknown as { readEntriesFromDisk: (target: string) => Promise<LaneRunJournalEntryRecord[]> },
        'readEntriesFromDisk',
      );
      try {
        const listed = await adapter.listForKeyPrefix(PREFIX);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(listed.map((entry) => entry.entryId)).toEqual(
          (await adapter.listForRun(RUN_ID)).flatMap((entry) =>
            entry.key !== null && entry.key.startsWith(PREFIX) ? [entry.entryId] : [],
          ),
        );
      } finally {
        readSpy.mockRestore();
      }
    });
  });

  describe('listForRuns (EX-3a: one read, grouped by run)', () => {
    it('returns every requested id, matching listForRun per id, with [] for an unknown or non-string id', async () => {
      const adapter = adapterFor('memory');
      const dispatchKey = stepKeyFor('dispatch');
      const intent1 = stepIntent('dispatch');
      const result1 = resultEntry(dispatchKey, 'completed');
      await adapter.append(intent1);
      await adapter.append(result1);
      await adapter.append(conductEntry());

      const otherRunId = `run-${nextUlid()}`;
      await adapter.append(baseEntry('conduct', { runId: otherRunId, state: 'running' }));

      const unknownRunId = `run-${nextUlid()}`;
      const grouped = await adapter.listForRuns([RUN_ID, otherRunId, unknownRunId, 123 as unknown as string]);
      // Every requested id is present, `[]` when it has no entries; a
      // non-string id is ignored, as in listForRun.
      expect([...grouped.keys()].sort()).toEqual([RUN_ID, otherRunId, unknownRunId].sort());
      expect(grouped.get(unknownRunId)).toEqual([]);
      expect(grouped.get(RUN_ID)).toEqual(await adapter.listForRun(RUN_ID));
      expect(grouped.get(otherRunId)).toEqual(await adapter.listForRun(otherRunId));
      expect(grouped.get(otherRunId)![0]!.runId).toBe(otherRunId);
    });

    it('reads the backing file once for several runs, in file mode', async () => {
      const adapter = new LaneRunJournalAdapter({ stateDir: tempDir });
      await adapter.append(stepIntent('dispatch'));
      await adapter.append(conductEntry());

      // The adapter's one store read for a scan is `readEntriesFromDisk`; a
      // plain listForRun pair for two runs would read twice.
      const readSpy = vi.spyOn(
        adapter as unknown as { readEntriesFromDisk: (target: string) => Promise<LaneRunJournalEntryRecord[]> },
        'readEntriesFromDisk',
      );
      try {
        const grouped = await adapter.listForRuns([RUN_ID, `run-${nextUlid()}`]);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(grouped.get(RUN_ID)).toEqual(await adapter.listForRun(RUN_ID));
      } finally {
        readSpy.mockRestore();
      }
    });
  });

  describe('readRunStates (one-pass run-state projection)', () => {
    it('projects the last conduct state and latest entry timestamp per run without copying entries', async () => {
      for (const mode of ['memory', 'file'] as const) {
        const adapter = adapterFor(mode);
        const runA = `run-${nextUlid()}`;
        const runB = `run-${nextUlid()}`;
        const runC = `run-${nextUlid()}`;
        const entries = [
          conductFor(runA, 'running', '2026-12-20T07:00:00.000Z'),
          conductFor(runA, 'collecting', '2026-12-20T07:10:00.000Z'),
          stepIntentFor(runA, 'collect', '2026-12-20T07:20:00.000Z'),
          stepIntentFor(runB, 'dispatch', '2026-12-20T07:30:00.000Z'),
        ];
        for (const entry of entries) {
          await adapter.append(entry);
        }

        const states = await adapter.readRunStates([
          runA,
          runB,
          runC,
          runA,
          123 as unknown as string,
          null as unknown as string,
        ]);
        expect([...states.keys()].sort()).toEqual([runA, runB].sort());
        expect(states.get(runA)).toEqual({
          state: 'collecting',
          updatedAtIso: '2026-12-20T07:20:00.000Z',
        });
        expect(states.get(runB)).toEqual({
          state: 'ready',
          updatedAtIso: '2026-12-20T07:30:00.000Z',
        });
        expect(states.has(runC)).toBe(false);
      }
    });

    it('returns fresh summaries; mutating a summary does not affect later reads', async () => {
      for (const mode of ['memory', 'file'] as const) {
        const adapter = adapterFor(mode);
        await adapter.append(conductFor(RUN_ID, 'running', '2026-12-20T07:00:00.000Z'));

        const first = await adapter.readRunStates([RUN_ID]);
        const summary = first.get(RUN_ID) as { state: string; updatedAtIso: string };
        summary.state = 'stopped';
        summary.updatedAtIso = '2026-12-20T07:59:00.000Z';

        const second = await adapter.readRunStates([RUN_ID]);
        expect(second.get(RUN_ID)).toEqual({
          state: 'running',
          updatedAtIso: '2026-12-20T07:00:00.000Z',
        });
      }
    });

    it('reads the backing file once for readRunStates and reuses the read cache on a warm scan', async () => {
      const writer = new LaneRunJournalAdapter({ stateDir: tempDir });
      const otherRun = `run-${nextUlid()}`;
      await writer.append(conductFor(RUN_ID, 'running', '2026-12-20T07:00:00.000Z'));
      await writer.append(conductFor(otherRun, 'collecting', '2026-12-20T07:05:00.000Z'));

      const reader = new LaneRunJournalAdapter({
        stateDir: tempDir,
        readOnly: true,
        nowMs: () => Date.now() + 60_000,
      });
      const readSpy = vi.spyOn(
        reader as unknown as { readEntriesFromDisk: (target: string) => Promise<LaneRunJournalEntryRecord[]> },
        'readEntriesFromDisk',
      );
      try {
        const first = await reader.readRunStates([RUN_ID, otherRun]);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(first.get(RUN_ID)).toEqual({
          state: 'running',
          updatedAtIso: '2026-12-20T07:00:00.000Z',
        });
        expect(first.get(otherRun)).toEqual({
          state: 'collecting',
          updatedAtIso: '2026-12-20T07:05:00.000Z',
        });

        const second = await reader.readRunStates([otherRun]);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(second.get(otherRun)).toEqual({
          state: 'collecting',
          updatedAtIso: '2026-12-20T07:05:00.000Z',
        });
      } finally {
        readSpy.mockRestore();
      }
    });

    it('returns an empty map for a missing journal and creates no file', async () => {
      const adapter = new LaneRunJournalAdapter({ stateDir: tempDir, readOnly: true });
      const states = await adapter.readRunStates([RUN_ID]);
      expect(states.size).toBe(0);
      expect(await fs.readdir(tempDir)).toEqual([]);
    });

    it('rejects an unreadable journal on readRunStates even when no run ids are requested', async () => {
      const file = path.join(tempDir, 'run-journal.json');
      await fs.writeFile(file, '{ not json', 'utf8');
      const adapter = new LaneRunJournalAdapter({ stateDir: tempDir, readOnly: true });

      await expect(adapter.readRunStates([])).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
      await expect(adapter.readRunStates([RUN_ID])).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
      expect(await fs.readFile(file, 'utf8')).toBe('{ not json');
      expect(await fs.readdir(tempDir)).toEqual(['run-journal.json']);
    });

    it('rejects an unknown schema version on readRunStates without quarantining', async () => {
      const file = path.join(tempDir, 'run-journal.json');
      const body = JSON.stringify([
        { ...conductFor(RUN_ID, 'running', '2026-12-20T07:00:00.000Z'), schemaVersion: 99 },
      ]);
      await fs.writeFile(file, body, 'utf8');
      const adapter = new LaneRunJournalAdapter({ stateDir: tempDir, readOnly: true });

      await expect(adapter.readRunStates([])).rejects.toBeInstanceOf(StateFileUnknownVersionError);
      expect(await fs.readFile(file, 'utf8')).toBe(body);
      expect(await fs.readdir(tempDir)).toEqual(['run-journal.json']);
    });
  });
});

/**
 * FT2: the fenced append path. Every refusal below writes nothing; in file
 * mode the refusal test asserts the journal file is byte-identical.
 */
describe('LaneRunJournalAdapter fence (FT2)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-journal-fence-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const HOLDER = 'holder-a';
  const STALE_HOLDER = 'holder-old';
  const OLD_HOLDER = 'driver-old';
  const NEW_HOLDER = 'driver-new';

  function token(fence: number, holderId: string = HOLDER): FenceToken {
    return { holderId, fence };
  }

  function okVerifier(): FenceVerifier {
    return vi.fn(async () => null);
  }

  function refusingVerifier(refusal: FenceRefusal | null): FenceVerifier {
    return vi.fn(async () => refusal);
  }

  function journalPath(): string {
    return path.join(tempDir, 'run-journal.json');
  }

  async function journalBytes(): Promise<string | null> {
    try {
      return (await fs.readFile(journalPath())).toString('utf8');
    } catch {
      return null;
    }
  }

  async function writeJournalFile(entries: LaneRunJournalEntryRecord[]): Promise<void> {
    await fs.writeFile(journalPath(), `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  }

  function fenceAdapter(verifyFence?: FenceVerifier): LaneRunJournalAdapter {
    return new LaneRunJournalAdapter({ stateDir: tempDir, verifyFence });
  }

  async function appendedCount(adapter: LaneRunJournalAdapter): Promise<number> {
    return (await adapter.listForRun(RUN_ID)).length;
  }

  it('an append with no token still appends for the legacy path', async () => {
    const adapter = new LaneRunJournalAdapter({ stateDir: tempDir });
    const result = await adapter.append(stepIntent('dispatch'));
    expect(result.outcome).toBe('appended');
    expect(await appendedCount(adapter)).toBe(1);
  });

  it('an append with the current fence token is appended', async () => {
    const adapter = fenceAdapter(okVerifier());
    const result = await adapter.append(stepIntent('dispatch'), token(3));
    expect(result.outcome).toBe('appended');
    expect(await appendedCount(adapter)).toBe(1);
    // The accepted fenced write raised the high-water mark to 3, on disk.
    const mark = JSON.parse(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')) as unknown;
    expect(mark).toEqual({ version: 2, runs: { [RUN_ID]: 3 } });
  });

  it('an append with a stale fence token after takeover refuses stale-fence and writes nothing', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    const adapter = fenceAdapter(okVerifier());
    // The current mark is 5 (an earlier write raised it); a token below it is stale.
    await fs.writeFile(`${journalPath()}.fence.json`, `${JSON.stringify({ version: 1, highWaterFence: 5 })}\n`, 'utf8');
    const result = await adapter.append(stepIntent('dispatch'), token(2));
    expect(result).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence' });
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('an append with a fence-ahead token refuses and writes nothing', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    const adapter = fenceAdapter(refusingVerifier('fence-ahead'));
    const result = await adapter.append(stepIntent('dispatch'), token(9));
    expect(result).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'fence-ahead' });
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('a journal append after the lease expired refuses lease-expired and the journal file is unchanged', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    const adapter = fenceAdapter(refusingVerifier('lease-expired'));
    const result = await adapter.append(stepIntent('dispatch'), token(3));
    expect(result).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'lease-expired' });
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('an append whose verifier throws refuses and writes nothing', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    const adapter = fenceAdapter(
      vi.fn(async () => {
        throw new Error('boom');
      }),
    );
    const result = await adapter.append(stepIntent('dispatch'), token(3));
    expect(result).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'verifier-threw' });
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('an append whose verifier rejects refuses and writes nothing', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    const adapter = fenceAdapter(
      vi.fn(async () => {
        throw new Error('timeout');
      }),
    );
    const result = await adapter.append(stepIntent('dispatch'), token(3));
    expect(result).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'verifier-threw' });
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('an append whose verifier returns a malformed value refuses and writes nothing', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    // Not a `FenceRefusal` token (nor null): fail closed. `lease-moved` is a
    // `LeaseRefusal`, never a valid verifier answer here.
    const adapter = fenceAdapter(refusingVerifier('lease-moved' as unknown as FenceRefusal));
    const result = await adapter.append(stepIntent('dispatch'), token(3));
    expect(result).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'malformed-verifier-result',
    });
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('an append presenting a token with no verifier configured refuses', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    const adapter = new LaneRunJournalAdapter({ stateDir: tempDir });
    const result = await adapter.append(stepIntent('dispatch'), token(3));
    expect(result).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'no-verifier' });
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('an append with a malformed fence token refuses stale-fence and writes nothing', async () => {
    await writeJournalFile([]);
    const before = await journalBytes();
    const adapter = fenceAdapter(okVerifier());
    const malformed: readonly unknown[] = [
      null,
      'fence',
      42,
      { holderId: HOLDER, fence: 0 },
      { holderId: HOLDER, fence: 1.5 },
      { holderId: '', fence: 1 },
      { holderId: HOLDER },
      new Proxy({}, { get: () => 1 }),
      Object.defineProperty({ holderId: HOLDER, fence: 1 }, 'fence', {
        get: () => 1,
        enumerable: true,
      }),
    ];
    for (const bad of malformed) {
      const result = await adapter.append(stepIntent('dispatch'), bad as FenceToken);
      expect(result).toEqual({
        outcome: 'refused', reason: 'stale-fence', detail: 'invalid-fence-token',
      });
    }
    expect(await journalBytes()).toBe(before);
    expect(await appendedCount(adapter)).toBe(0);
  });

  it('an append with a fence token refuses when the high-water sidecar is unreadable while an unfenced legacy append still works', async () => {
    await writeJournalFile([]);
    const adapter = fenceAdapter(okVerifier());
    // Corrupt sidecar: fenced appends refuse, never treat the mark as 0.
    await fs.writeFile(`${journalPath()}.fence.json`, 'not json at all', 'utf8');
    const fenced = await adapter.append(stepIntent('dispatch'), token(3));
    expect(fenced).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'unreadable-fence-mark',
    });
    expect(await appendedCount(adapter)).toBe(0);
    // A wrong-shape sidecar refuses too.
    await fs.writeFile(`${journalPath()}.fence.json`, `${JSON.stringify({ version: 2 })}\n`, 'utf8');
    const wrongShape = await adapter.append(stepIntent('collect'), token(3));
    expect(wrongShape).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'unreadable-fence-mark',
    });
    expect(await appendedCount(adapter)).toBe(0);
    // A sidecar carrying extra keys — the prototype-polluting `__proto__`
    // included — is not exactly the declared shape and refuses too.
    await fs.writeFile(
      `${journalPath()}.fence.json`,
      `${JSON.stringify({ version: 1, highWaterFence: 0, ['__proto__']: {} })}\n`,
      'utf8',
    );
    const protoPolluted = await adapter.append(stepIntent('collect'), token(3));
    expect(protoPolluted).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'unreadable-fence-mark',
    });
    expect(await appendedCount(adapter)).toBe(0);
    await fs.writeFile(
      `${journalPath()}.fence.json`,
      `${JSON.stringify({ version: 1, highWaterFence: 0, extra: 1 })}\n`,
      'utf8',
    );
    const extraKey = await adapter.append(stepIntent('collect'), token(3));
    expect(extraKey).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'unreadable-fence-mark',
    });
    expect(await appendedCount(adapter)).toBe(0);
    // A well-formed sidecar still accepts the same append.
    await fs.writeFile(
      `${journalPath()}.fence.json`,
      `${JSON.stringify({ version: 1, highWaterFence: 1 })}\n`,
      'utf8',
    );
    const goodMark = await adapter.append(stepIntent('collect'), token(3));
    expect(goodMark.outcome).toBe('appended');
    expect(await appendedCount(adapter)).toBe(1);
    // The legacy unfenced path never consults the sidecar and still appends.
    const legacy = await adapter.append(stepIntent('gate'));
    expect(legacy.outcome).toBe('appended');
    expect(await appendedCount(adapter)).toBe(2);
  });

  it('an append with a fence token refuses when the high-water sidecar exceeds the sidecar size bound and writes nothing', async () => {
    await writeJournalFile([]);
    const adapter = fenceAdapter(okVerifier());
    // A v2 sidecar of exactly the legal keys, padded with valid run entries.
    const padded = (count: number): string => {
      const runs: Record<string, number> = {};
      for (let index = 0; index < count; index += 1) {
        runs[`run-pad-${String(index).padStart(6, '0')}`] = 1;
      }
      return JSON.stringify({ version: 2, runs });
    };
    let count = 100;
    while (padded(count).length <= 65536) {
      count += 100;
    }
    expect(padded(count).length).toBeGreaterThan(65536);
    await fs.writeFile(`${journalPath()}.fence.json`, padded(count), 'utf8');
    const before = await journalBytes();
    const oversized = await adapter.append(stepIntent('dispatch'), token(3));
    expect(oversized).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'unreadable-fence-mark',
    });
    expect(await appendedCount(adapter)).toBe(0);
    expect(await journalBytes()).toBe(before);
    // The same shape under the cap is accepted, so the size bound itself is pinned.
    await fs.writeFile(`${journalPath()}.fence.json`, padded(100), 'utf8');
    const under = await adapter.append(stepIntent('dispatch'), token(3));
    expect(under.outcome).toBe('appended');
  });

  it('refuses an append whose updated sidecar would exceed the size bound and writes nothing', async () => {
    await writeJournalFile([]);
    const adapter = fenceAdapter(okVerifier());
    const runs: Record<string, number> = {};
    let size = 0;
    // Pad on the compact form until the pretty-printed form the adapter writes
    // would pass the cap by only a few bytes once one more run is added.
    for (let index = 0; size < 65500; index += 1) {
      runs[`run-pad-${String(index).padStart(6, '0')}`] = 1;
      size = JSON.stringify({ version: 2, runs }, null, 2).length;
    }
    const body = JSON.stringify({ version: 2, runs });
    await fs.writeFile(`${journalPath()}.fence.json`, body, 'utf8');
    const before = await journalBytes();
    const result = await adapter.append(stepIntent('dispatch'), token(1));
    expect(result).toEqual({
      outcome: 'refused', reason: 'fence-mark-full', detail: `unfinished-run-marks-${Object.keys(runs).length + 1}`,
    });
    expect(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')).toBe(body);
    expect(await journalBytes()).toBe(before);
  });

  it('migrates a v1 sidecar to v2 on an accepted append', async () => {
    await writeJournalFile([]);
    const adapter = fenceAdapter(okVerifier());
    await fs.writeFile(`${journalPath()}.fence.json`, JSON.stringify({ version: 1, highWaterFence: 1 }), 'utf8');
    const result = await adapter.append(stepIntent('dispatch'), token(1));
    expect(result.outcome).toBe('appended');
    const mark = JSON.parse(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')) as unknown;
    expect(mark).toEqual({ version: 2, runs: { [RUN_ID]: 1 } });
  });

  it('refuses stale token against a v1 sidecar without migrating', async () => {
    await writeJournalFile([]);
    const v1 = JSON.stringify({ version: 1, highWaterFence: 5 });
    await fs.writeFile(`${journalPath()}.fence.json`, v1, 'utf8');
    const below = fenceAdapter(okVerifier());
    expect(await below.append(stepIntent('dispatch'), token(2))).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence',
    });
    const verifier = refusingVerifier('stale-fence');
    const atFloor = fenceAdapter(verifier);
    expect(await atFloor.append(stepIntent('dispatch'), token(5))).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence',
    });
    expect(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')).toBe(v1);
    expect(await appendedCount(atFloor)).toBe(0);
  });

  it('tracks high-water fence marks independently per runId', async () => {
    const OTHER_RUN = `run-${nextUlid()}`;
    const otherParts: LaneRunStepKeyParts = {
      runId: OTHER_RUN, round: 0, step: 'dispatch', seatIndex: 0,
      attemptOrdinal: 1,
      head12: null,
      retry: null,
    };
    const otherBuilt = buildLaneRunStepKey(otherParts);
    if (!otherBuilt.ok) {
      throw new Error(otherBuilt.error);
    }
    const otherIntent = baseEntry('intent', { key: otherBuilt.key, runId: OTHER_RUN, mintedId: nextUlid() });
    for (const dir of [tempDir, undefined]) {
      const adapter = new LaneRunJournalAdapter({ stateDir: dir, verifyFence: okVerifier() });
      expect((await adapter.append(stepIntent('dispatch'), token(7))).outcome).toBe('appended');
      // Run B at fence 1 is not blocked by run A at fence 7.
      expect((await adapter.append(otherIntent, token(1))).outcome).toBe('appended');
      // Run A is still held to its own mark.
      expect(await adapter.append(stepIntent('open-pr'), token(3))).toEqual({
        outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence',
      });
      if (dir !== undefined) {
        const mark = JSON.parse(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')) as unknown;
        expect(mark).toEqual({ version: 2, runs: { [RUN_ID]: 7, [OTHER_RUN]: 1 } });
      }
    }
  });

  it('the verifier receives the entry run id', async () => {
    const verifier = vi.fn(async () => null);
    const adapter = fenceAdapter(verifier);
    await adapter.append(stepIntent('dispatch'), token(2));
    expect(verifier).toHaveBeenCalledWith(token(2), expect.any(String), RUN_ID);
  });

  it('fenced append with null runId refuses as no-lease', async () => {
    const verifier = vi.fn(async () => null);
    const adapter = fenceAdapter(verifier);
    const built = buildMergeKey({
      repoDigest: '0123456789ab', pullRequest: 1, head12: '0123456789ab', action: 'merge-pr', attemptOrdinal: null, retry: null,
    });
    if (!built.ok) {
      throw new Error(built.error);
    }
    const nullRun = baseEntry('intent', { key: built.key, runId: null, mintedId: nextUlid() });
    const result = await adapter.append(nullRun, token(1));
    expect(result).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'no-lease' });
    expect(verifier).not.toHaveBeenCalled();
  });

  it('fenced append refuses malformed, Proxy, or accessor-backed entry without invoking getters', async () => {
    const verifier = vi.fn(async () => null);
    const adapter = fenceAdapter(verifier);
    let getterRan = false;
    const accessor = { ...stepIntent('dispatch') };
    Object.defineProperty(accessor, 'runId', { enumerable: true, get: () => { getterRan = true; return RUN_ID; } });
    const throwing = new Proxy({}, { ownKeys: () => { throw new Error('boom'); } });
    for (const bad of [null, 'x', 42, [], accessor, throwing, { ...stepIntent('dispatch'), ['__proto__']: 1 }]) {
      const result = await adapter.append(bad as never, token(1));
      expect(result.outcome).toBe('refused');
      expect(result).toMatchObject({ reason: 'invalid-entry' });
    }
    expect(getterRan).toBe(false);
    expect(verifier).not.toHaveBeenCalled();
    await expect(fs.stat(`${journalPath()}.fence.json`)).rejects.toThrow();
  });

  it('refuses a forwarding Proxy entry on every append path before one of its traps runs', async () => {
    const plainDir = path.join(tempDir, 'plain');
    await fs.mkdir(plainDir);
    const adapters = [
      { adapter: new LaneRunJournalAdapter(), fence: undefined },
      { adapter: new LaneRunJournalAdapter({ stateDir: plainDir }), fence: undefined },
      { adapter: fenceAdapter(async () => null), fence: token(1) },
    ];
    for (const { adapter, fence } of adapters) {
      const entry = stepIntent('dispatch');
      let traps = 0;
      const forwarding = new Proxy(entry, {
        ownKeys: (target) => { traps += 1; return Reflect.ownKeys(target); },
        getPrototypeOf: (target) => { traps += 1; return Reflect.getPrototypeOf(target); },
        getOwnPropertyDescriptor: (target, name) => { traps += 1; return Reflect.getOwnPropertyDescriptor(target, name); },
      });
      expect(await adapter.append(forwarding, fence)).toMatchObject({ outcome: 'refused', reason: 'invalid-entry' });
      expect(traps).toBe(0);
      expect((await adapter.append(entry, fence)).outcome).toBe('appended');
    }
  });

  it('fenced append writes the normalized entry snapshot even if the caller mutates entry during verification', async () => {
    const entry = stepIntent('dispatch');
    const adapter = fenceAdapter(async () => {
      (entry as { runId: string | null }).runId = `run-${nextUlid()}`;
      return null;
    });
    const result = await adapter.append(entry, token(1));
    expect(result.outcome).toBe('appended');
    expect(await appendedCount(adapter)).toBe(1);
    expect((await adapter.listForRun(RUN_ID)).map((stored) => stored.runId)).toEqual([RUN_ID]);
    const mark = JSON.parse(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')) as unknown;
    expect(mark).toEqual({ version: 2, runs: { [RUN_ID]: 1 } });
  });

  it('fenced append refusal from prepareLaneRunJournalAppend leaves mark and sidecar unchanged', async () => {
    const adapter = fenceAdapter(okVerifier());
    const first = stepIntent('dispatch');
    expect((await adapter.append(first, token(1))).outcome).toBe('appended');
    const sidecar = await fs.readFile(`${journalPath()}.fence.json`, 'utf8');
    const before = await journalBytes();
    const duplicate = await adapter.append({ ...first, entryId: nextUlid() }, token(4));
    expect(duplicate.outcome).toBe('refused');
    expect(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')).toBe(sidecar);
    expect(await journalBytes()).toBe(before);
  });

  it('refuses v2 sidecars with a prototype-polluting run key, a bad value, or an extra key', async () => {
    await writeJournalFile([]);
    const adapter = fenceAdapter(okVerifier());
    for (const body of [
      '{"version":2,"runs":{"__proto__":1}}',
      '{"version":2,"runs":{"run-a":-1}}',
      '{"version":2,"runs":{"run-a":1.5}}',
      '{"version":2,"runs":[]}',
      '{"version":2,"runs":{},"extra":1}',
      '{"version":3,"runs":{}}',
    ]) {
      await fs.writeFile(`${journalPath()}.fence.json`, body, 'utf8');
      expect(await adapter.append(stepIntent('dispatch'), token(1)), body).toEqual({
        outcome: 'refused', reason: 'stale-fence', detail: 'unreadable-fence-mark',
      });
    }
  });

  it("a stale holder append before the new holder's first write is accepted and then the new holder raises the mark so the stale holder is refused", async () => {
    // Memory and file both: the takeover window comment on `appendFenced`.
    const adapters: Array<readonly [string, LaneRunJournalAdapter]> = [
      ['memory', new LaneRunJournalAdapter({ verifyFence: okVerifier() })],
      ['file', fenceAdapter(okVerifier())],
    ];
    for (const [mode, adapter] of adapters) {
      // The new holder (fence 2) has taken over, but has not written yet, so
      // the stale holder's (fence 1) write is ordered before the takeover
      // and accepted.
      const staleFirst = await adapter.append(stepIntent('dispatch'), token(1, STALE_HOLDER));
      expect(staleFirst.outcome, mode).toBe('appended');
      // The new holder's first accepted write raises the mark to 2.
      const newHolder = await adapter.append(stepIntent('collect'), token(2));
      expect(newHolder.outcome, mode).toBe('appended');
      // Now the stale holder is below the mark: refused, nothing written.
      const staleAfter = await adapter.append(stepIntent('gate'), token(1, STALE_HOLDER));
      expect(staleAfter, mode).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence' });
      expect(await appendedCount(adapter)).toBe(2);
    }
  });

  it('the high-water mark never goes down', async () => {
    const adapter = fenceAdapter(okVerifier());
    await adapter.append(stepIntent('dispatch'), token(7));
    // A higher-equal fence (7, other holder) passes the mark check and appends
    // without lowering the mark; a fenced append below 7 is refused.
    const equal = await adapter.append(stepIntent('collect'), token(7, STALE_HOLDER));
    expect(equal.outcome).toBe('appended');
    const below = await adapter.append(stepIntent('gate'), token(6));
    expect(below).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence' });
    const mark = JSON.parse(await fs.readFile(`${journalPath()}.fence.json`, 'utf8')) as unknown;
    expect(mark).toEqual({ version: 2, runs: { [RUN_ID]: 7 } });
  });

  it('the previous driver cannot append an intent after the new driver acquired the lease', async () => {
    // The composed behaviour: the real lease adapter verifies the journal's
    // tokens, so the takeover refusal is not a mock.
    const lease = new ConductorDriverLeaseAdapter({ stateDir: tempDir });
    const journal = new LaneRunJournalAdapter({
      stateDir: tempDir,
      verifyFence: (fence, nowIso) => lease.verifyFence(fence, nowIso),
    });
    const intentOf = (key: string) => baseEntry('intent', { key, runId: RUN_ID, mintedId: nextUlid() });

    // The old driver holds fence 1 and appends its intent under it: accepted.
    const acquiredByOld = await lease.acquire({
      holderId: OLD_HOLDER,
      observedFence: 0,
      leaseUntilIso: '2026-10-27T10:05:00.000Z',
      nowIso: '2026-10-27T10:00:00.000Z',
    });
    expect(acquiredByOld.outcome).toBe('ok');
    const first = await journal.append(intentOf(stepKeyFor('dispatch')), token(1, OLD_HOLDER));
    expect(first.outcome).toBe('appended');

    // Takeover: the old driver releases, the new driver acquires fence 2.
    const released = await lease.release({
      holderId: OLD_HOLDER,
      fence: 1,
      nowIso: '2026-10-27T10:00:00.000Z',
    });
    expect(released.outcome).toBe('ok');
    const acquiredByNew = await lease.acquire({
      holderId: NEW_HOLDER,
      observedFence: 1,
      leaseUntilIso: '2026-10-27T10:05:00.000Z',
      nowIso: '2026-10-27T10:00:00.000Z',
    });
    expect(acquiredByNew.outcome).toBe('ok');
    // The new driver's first append raises the journal's high-water mark to 2.
    const second = await journal.append(intentOf(stepKeyFor('collect')), token(2, NEW_HOLDER));
    expect(second.outcome).toBe('appended');

    // The previous driver's token is now stale: refused, nothing written.
    const stale = await journal.append(intentOf(stepKeyFor('gate')), token(1, OLD_HOLDER));
    expect(stale).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence' });
    expect(await appendedCount(journal)).toBe(2);
  });

  it('two fenced in-memory appends whose verifier awaits are serialized, so the check and update are atomic', async () => {
    // Memory only: the promise-chain mutex. Two appends for the SAME key race;
    // the mutex plus the pure decision must refuse the second (duplicate-key),
    // proving no interleaving slipped past the verifier await.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let verifierCalls = 0;
    const verifier: FenceVerifier = vi.fn(async () => {
      verifierCalls += 1;
      if (verifierCalls === 1) {
        await firstGate;
      }
      return null;
    });
    const adapter = new LaneRunJournalAdapter({ verifyFence: verifier });
    const first = adapter.append(stepIntent('dispatch'), token(1));
    // A fresh entry (its own entryId) for the same key: only a stale read of
    // the entries could let both pass, so duplicate-key proves serialization.
    const second = adapter.append(stepIntent('dispatch'), token(2));
    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.outcome).toBe('appended');
    expect(secondResult).toEqual({ outcome: 'refused', reason: 'duplicate-key', detail: null });
    expect(verifier).toHaveBeenCalledTimes(2);
  });
});

// STATUSCOST1b: no retained run-journal parse outlives a test that writes the file directly.
afterEach(() => {
  resetRunJournalReadCache();
});

describe('LaneRunJournalAdapter append lock wait (CB3)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-journal-lock-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const holdLockGate = (): { acquired: Promise<void>; release: () => void; done: Promise<void> } => {
    let markAcquired: () => void = () => {};
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    let releaseHold: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const done = withFileLock(path.join(tempDir, 'run-journal.json.lock'), async () => {
      markAcquired();
      await released;
    });
    return { acquired, release: releaseHold, done };
  };

  it('regression guard: a writer waits out a held lock while status-style reads run, and still appends', async () => {
    const writer = new LaneRunJournalAdapter({ stateDir: tempDir });
    const reader = new LaneRunJournalAdapter({ stateDir: tempDir, readOnly: true });
    const lock = holdLockGate();
    await lock.acquired;
    const reads: Array<Promise<readonly LaneRunJournalEntryRecord[]>> = [];
    for (let i = 0; i < 5; i += 1) {
      reads.push(reader.listAll());
    }
    // Reads never queue behind the lock: they settle while the holder still holds it.
    let holderReleased = false;
    void lock.done.then(() => {
      holderReleased = true;
    });
    await expect(Promise.all(reads)).resolves.toHaveLength(5);
    expect(holderReleased).toBe(false);
    const appended = writer.append(conductEntry());
    lock.release();
    await lock.done;
    await expect(appended).resolves.toMatchObject({ outcome: 'appended' });
    expect(await writer.listAll()).toHaveLength(1);
  });

  it('an append refuses with FileLockTimeoutError once its wait budget is spent, leaving the journal unchanged', async () => {
    const writer = new LaneRunJournalAdapter({ stateDir: tempDir, lockTimeoutMs: 50 });
    const lock = holdLockGate();
    await lock.acquired;
    await expect(writer.append(conductEntry())).rejects.toBeInstanceOf(FileLockTimeoutError);
    lock.release();
    await lock.done;
    expect(await new LaneRunJournalAdapter({ stateDir: tempDir }).listAll()).toHaveLength(0);
  });

  it('a fenced append honours the same wait budget and refuses with FileLockTimeoutError', async () => {
    const verify = vi.fn(async () => null);
    const writer = new LaneRunJournalAdapter({ stateDir: tempDir, lockTimeoutMs: 50, verifyFence: verify });
    const lock = holdLockGate();
    await lock.acquired;
    await expect(writer.append(stepIntent('dispatch'), { holderId: 'holder-a', fence: 3 })).rejects.toBeInstanceOf(
      FileLockTimeoutError,
    );
    // The fence is only checked under the lock, which was never taken.
    expect(verify).not.toHaveBeenCalled();
    lock.release();
    await lock.done;
    expect(await new LaneRunJournalAdapter({ stateDir: tempDir }).listAll()).toHaveLength(0);
    const patient = new LaneRunJournalAdapter({ stateDir: tempDir, lockTimeoutMs: 5_000, verifyFence: verify });
    const second = holdLockGate();
    await second.acquired;
    const appended = patient.append(stepIntent('dispatch'), { holderId: 'holder-a', fence: 3 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    second.release();
    await second.done;
    await expect(appended).resolves.toMatchObject({ outcome: 'appended' });
  });

  it('keeps the 10 s default and exposes the 60 s driver budget', () => {
    expect(new LaneRunJournalAdapter({ stateDir: tempDir }).appendLockWaitMs).toBe(RUN_JOURNAL_DEFAULT_LOCK_WAIT_MS);
    expect(RUN_JOURNAL_DEFAULT_LOCK_WAIT_MS).toBe(10_000);
    expect(new LaneRunJournalAdapter({ stateDir: tempDir, lockTimeoutMs: RUN_JOURNAL_LOCK_WAIT_MS }).appendLockWaitMs).toBe(60_000);
  });
});
