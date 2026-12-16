// C4: the per-(host, runner) preflight quarantines a failing pair only, with one notice, bounded by a time limit.
import { describe, expect, it } from 'vitest';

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

describe('PreflightRunnerPairsUseCase (C4)', () => {
  it('quarantines the failing agy pair only; the opencode pair on the same host stays admitted', async () => {
    const { useCase } = harness(agyFails);
    expect(await useCase.preflightRunnerPairs(T1)).toEqual({ quarantined: ['sol/agy'] });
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
    const started = Date.now();
    expect(await useCase.preflightRunnerPairs(T1)).toEqual({ quarantined: ['sol/agy'] });
    expect(Date.now() - started).toBeLessThan(1_000);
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
    await expect(useCase.preflightRunnerPairs(T1)).resolves.toEqual({ quarantined: ['sol/agy'] });
  });

  it('quarantines nothing when every probe passes, and a refused notice leaves the status standing', async () => {
    const quiet = harness(async () => ({ ok: true }));
    expect(await quiet.useCase.preflightRunnerPairs(T1)).toEqual({ quarantined: [] });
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
    const started = Date.now();
    expect(await useCase.isQuarantinedForAdmission(AGY, T1)).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
