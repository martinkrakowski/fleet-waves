// C4: the per-(host, runner) preflight quarantines a failing pair only, with one notice, bounded by a time limit.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ActionJournalEntryRecord } from '../../../domain/execution-records.js';
import type { PreflightVerdict, RunnerPair } from '../../../domain/runner-preflight.js';
import type { RunnerPreflightPort } from '../../ports/out/RunnerPreflightPort.out-port.js';
import { PreflightRunnerPairsUseCase } from '../PreflightRunnerPairsUseCase.use-case.js';

const OPENCODE: RunnerPair = { host: 'sol', kind: 'opencode' };
const AGY: RunnerPair = { host: 'sol', kind: 'agy' };
const T1 = '2026-12-16T10:00:00.000Z';
const T2 = '2026-12-16T10:00:30.000Z';

function harness(probe: (pair: RunnerPair) => Promise<PreflightVerdict>, timeoutMs = 5_000) {
  const attention: unknown[] = [];
  const journal: ActionJournalEntryRecord[] = [];
  const preflight: RunnerPreflightPort = { pairs: () => [OPENCODE, AGY], probe };
  const useCase = new PreflightRunnerPairsUseCase({
    preflight,
    executionJournal: {
      appendJournalEntry: async (entry: ActionJournalEntryRecord) => {
        journal.push(entry);
      },
    },
    recordAttentionItem: async (body) => {
      attention.push(body);
      return { outcome: 'raised' };
    },
    attentionProjectId: async () => 'project-1',
    timeoutMs,
  });
  return { useCase, attention, journal };
}

const agyFails = async (pair: RunnerPair): Promise<PreflightVerdict> => (pair.kind === 'agy' ? { ok: false, check: 'cli' } : { ok: true });

/** Whether the answer has come, asked without waiting for it. */
function watch(answer: Promise<unknown>): { settled: boolean } {
  const seen = { settled: false };
  void answer.then(() => {
    seen.settled = true;
  });
  return seen;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PreflightRunnerPairsUseCase (C4)', () => {
  it('quarantines the failing agy pair only; the opencode pair on the same host stays admitted', async () => {
    const { useCase } = harness(agyFails);
    expect(await useCase.preflightRunnerPairs(T1)).toEqual({ quarantined: ['sol/agy'], readmitted: [] });
    expect(useCase.isQuarantined(AGY)).toBe(true);
    expect(useCase.isQuarantined(OPENCODE)).toBe(false);
  });

  it('emits one attention item and one capacity-change journal entry, and none for a repeat failure', async () => {
    const { useCase, attention, journal } = harness(agyFails);
    await useCase.preflightRunnerPairs(T1);
    await useCase.preflightRunnerPairs(T2);
    expect(attention).toEqual([
      {
        projectId: 'project-1',
        kind: 'runner-quarantined',
        subject: { kind: 'runner-pair', ref: 'sol/agy' },
        workOrderId: null,
        summary: 'runner sol/agy quarantined: preflight check cli failed; no new admissions to this pair',
      },
    ]);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ action: 'capacity-change', status: 'completed', recordedAtIso: T1, detail: 'pair=sol/agy change=quarantined check=cli' });
  });

  it('times out a hung probe within its bound, quarantines that pair and still probes the others', async () => {
    const { useCase, journal } = harness(
      (pair) => (pair.kind === 'agy' ? new Promise<PreflightVerdict>(() => undefined) : Promise.resolve({ ok: true })),
      25,
    );
    vi.useFakeTimers();
    const pass = useCase.preflightRunnerPairs(T1);
    const seen = watch(pass);
    await vi.advanceTimersByTimeAsync(24);
    expect(seen.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.settled).toBe(true);
    expect(await pass).toEqual({ quarantined: ['sol/agy'], readmitted: [] });
    expect(useCase.isQuarantined(AGY)).toBe(true);
    expect(useCase.isQuarantined(OPENCODE)).toBe(false);
    expect(journal[0]?.detail).toBe('pair=sol/agy change=quarantined check=timeout');
  });

  it('counts a probe that throws as a failed preflight and never throws itself', async () => {
    const { useCase } = harness(async (pair) => {
      if (pair.kind === 'agy') {
        throw new Error('probe broke');
      }
      return { ok: true };
    });
    await expect(useCase.preflightRunnerPairs(T1)).resolves.toEqual({ quarantined: ['sol/agy'], readmitted: [] });
  });

  it('quarantines nothing when every probe passes, and a refused notice leaves the status standing', async () => {
    const quiet = harness(async () => ({ ok: true }));
    expect(await quiet.useCase.preflightRunnerPairs(T1)).toEqual({ quarantined: [], readmitted: [] });
    expect(quiet.attention).toHaveLength(0);
    const failing = new PreflightRunnerPairsUseCase({
      preflight: { pairs: () => [AGY], probe: async () => ({ ok: false, check: 'endpoint' }) },
      executionJournal: { appendJournalEntry: async () => { throw new Error('journal down'); } },
      recordAttentionItem: async () => { throw new Error('store down'); },
      attentionProjectId: async () => 'project-1',
    });
    await failing.preflightRunnerPairs(T1);
    expect(failing.isQuarantined(AGY)).toBe(true);
  });
});

describe('PreflightRunnerPairsUseCase first admission after a restart (C4)', () => {
  it('refuses a start on a failing pair without waiting for a pass, and notifies once', async () => {
    const { useCase, attention, journal } = harness(agyFails);
    expect(await useCase.isQuarantinedForAdmission(AGY, T1)).toBe(true);
    expect(await useCase.isQuarantinedForAdmission(AGY, T2)).toBe(true);
    expect(attention).toHaveLength(1);
    expect(journal).toHaveLength(1);
  });

  it('admits a healthy pair after one probe and does not probe it again', async () => {
    let probes = 0;
    const { useCase } = harness(async () => {
      probes += 1;
      return { ok: true };
    });
    expect(await useCase.isQuarantinedForAdmission(OPENCODE, T1)).toBe(false);
    expect(await useCase.isQuarantinedForAdmission(OPENCODE, T2)).toBe(false);
    expect(probes).toBe(1);
  });

  it('shares one probe between concurrent starts and bounds a hung probe', async () => {
    let probes = 0;
    const { useCase } = harness(() => {
      probes += 1;
      return new Promise<PreflightVerdict>(() => undefined);
    }, 25);
    const answers = await Promise.all([useCase.isQuarantinedForAdmission(AGY, T1), useCase.isQuarantinedForAdmission(AGY, T1)]);
    expect(answers).toEqual([true, true]);
    expect(probes).toBe(1);
  });

  it('admission is bounded by the probe, not by a hanging notifier', async () => {
    const hang = new Promise<never>(() => undefined);
    const useCase = new PreflightRunnerPairsUseCase({
      preflight: { pairs: () => [AGY], probe: async () => ({ ok: false, check: 'cli' }) },
      executionJournal: { appendJournalEntry: () => hang },
      recordAttentionItem: () => hang,
      attentionProjectId: () => hang,
      timeoutMs: 25,
    });
    vi.useFakeTimers();
    const admission = useCase.isQuarantinedForAdmission(AGY, T1);
    const seen = watch(admission);
    // The probe has answered at once, so no time has to pass.
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.settled).toBe(true);
    expect(await admission).toBe(true);
  });
});

describe('PreflightRunnerPairsUseCase heartbeat re-admission (C5)', () => {
  const T3 = '2026-12-16T10:01:00.000Z';
  const T4 = '2026-12-16T10:01:30.000Z';
  const T5 = '2026-12-16T10:02:00.000Z';

  /** A probe whose agy verdict is scripted pass by pass; the opencode pair always passes. */
  function scripted(agyVerdicts: readonly boolean[]) {
    let call = 0;
    return harness(async (pair) => {
      if (pair.kind !== 'agy') {
        return { ok: true };
      }
      const passes = agyVerdicts[Math.min(call, agyVerdicts.length - 1)]!;
      call += 1;
      return passes ? { ok: true } : { ok: false, check: 'cli' };
    });
  }

  it('re-admits a quarantined pair after two consecutive passing preflights, not after one', async () => {
    const { useCase } = scripted([false, true, true]);
    await useCase.preflightRunnerPairs(T1);
    expect(useCase.isQuarantined(AGY)).toBe(true);
    expect(await useCase.preflightRunnerPairs(T2)).toEqual({ quarantined: [], readmitted: [] });
    expect(useCase.isQuarantined(AGY)).toBe(true);
    expect(await useCase.preflightRunnerPairs(T3)).toEqual({ quarantined: [], readmitted: ['sol/agy'] });
    expect(useCase.isQuarantined(AGY)).toBe(false);
  });

  it('a flapping pair needs two consecutive passes: a failure between passes restarts the count', async () => {
    const { useCase } = scripted([false, true, false, true, true]);
    for (const at of [T1, T2, T3]) {
      await useCase.preflightRunnerPairs(at);
    }
    await useCase.preflightRunnerPairs(T4);
    expect(useCase.isQuarantined(AGY)).toBe(true);
    expect(await useCase.preflightRunnerPairs(T5)).toEqual({ quarantined: [], readmitted: ['sol/agy'] });
    expect(useCase.isQuarantined(AGY)).toBe(false);
  });

  it('emits the re-admission notice once: one capacity-change journal entry and one attention item, none on later passes', async () => {
    const { useCase, attention, journal } = scripted([false, true, true, true, true]);
    for (const at of [T1, T2, T3, T4, T5]) {
      await useCase.preflightRunnerPairs(at);
    }
    const readmitNotices = attention.filter((body) => (body as { kind: string }).kind === 'capacity-change');
    expect(readmitNotices).toEqual([
      {
        projectId: 'project-1',
        kind: 'capacity-change',
        subject: { kind: 'runner-pair', ref: 'sol/agy' },
        workOrderId: null,
        summary: 'runner sol/agy re-admitted: preflight passed on consecutive passes; admissions resume',
      },
    ]);
    expect(journal.map((entry) => entry.detail)).toEqual(['pair=sol/agy change=quarantined check=cli', 'pair=sol/agy change=readmitted']);
    expect(journal.every((entry) => entry.action === 'capacity-change')).toBe(true);
  });

  it('a re-admitted pair that fails again is quarantined again with a new notice', async () => {
    const { useCase, attention } = scripted([false, true, true, false]);
    for (const at of [T1, T2, T3, T4]) {
      await useCase.preflightRunnerPairs(at);
    }
    expect(useCase.isQuarantined(AGY)).toBe(true);
    expect(attention.map((body) => (body as { kind: string }).kind)).toEqual(['runner-quarantined', 'capacity-change', 'runner-quarantined']);
  });
});

describe('PreflightRunnerPairsUseCase skipped probes', () => {
  const skipped: PreflightVerdict = { ok: false, skipped: 'reserved' };

  it('never offers a pair it has no result for, and raises no notice', async () => {
    const { useCase, attention, journal } = harness(async (pair) => (pair.kind === 'agy' ? skipped : { ok: true }));
    await useCase.preflightRunnerPairs(T1);
    expect(await useCase.isQuarantinedForAdmission(AGY, T1)).toBe(true);
    expect(await useCase.isQuarantinedForAdmission(OPENCODE, T1)).toBe(false);
    expect(attention).toEqual([]);
    expect(journal).toEqual([]);
  });

  it('forgets an earlier pass without quarantining, so an admission probes again', async () => {
    let answer: PreflightVerdict = { ok: true };
    let probes = 0;
    const { useCase } = harness(async (pair) => {
      if (pair.kind !== 'agy') return { ok: true };
      probes += 1;
      return answer;
    });
    await useCase.preflightRunnerPairs(T1);
    expect(await useCase.isQuarantinedForAdmission(AGY, T1)).toBe(false);
    expect(probes).toBe(1);
    answer = skipped;
    await useCase.preflightRunnerPairs(T2);
    expect(useCase.isQuarantined(AGY)).toBe(false);
    expect(await useCase.isQuarantinedForAdmission(AGY, T2)).toBe(true);
    expect(probes).toBe(3);
  });

  it('keeps a quarantine and its pass count across skipped probes', async () => {
    let answer: PreflightVerdict = { ok: false, check: 'cli' };
    const { useCase } = harness(async (pair) => (pair.kind === 'agy' ? answer : { ok: true }));
    await useCase.preflightRunnerPairs(T1);
    answer = { ok: true };
    await useCase.preflightRunnerPairs(T2);
    answer = skipped;
    await useCase.preflightRunnerPairs(T2);
    await useCase.preflightRunnerPairs(T2);
    expect(useCase.isQuarantined(AGY)).toBe(true);
    answer = { ok: true };
    expect(await useCase.preflightRunnerPairs(T2)).toEqual({ quarantined: [], readmitted: ['sol/agy'] });
  });
});
