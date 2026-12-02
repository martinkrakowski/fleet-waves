import { describe, expect, it, vi } from 'vitest';

const evaluate = vi.hoisted(() => vi.fn());

vi.mock('../../../domain/invariant-checks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../domain/invariant-checks.js')>();
  return { ...actual, evaluateInvariants: evaluate };
});

import { INVARIANT_IDS } from '../../../domain/invariant-checks.js';
import { RunInvariantChecksUseCase } from '../RunInvariantChecksUseCase.use-case.js';

const NOW = '2026-12-02T12:00:00.000Z';

function run() {
  let appended = 0;
  const useCase = new RunInvariantChecksUseCase({
    snapshotPort: { read: async () => ({ ok: true, snapshot: {} as never }) },
    journalPort: {
      append: async () => {
        appended += 1;
        return { ok: true };
      },
      readLast: async () => ({ ok: true, results: null }),
    },
  });
  return { useCase, appended: () => appended };
}

const good = (id: string, over: Record<string, unknown> = {}) => ({ id, verdict: 'ok', evidence: [], observedAt: NOW, ...over });

describe('RunInvariantChecksUseCase evaluation validation', () => {
  it('refuses non-array invariant results without journalling', async () => {
    for (const bad of [{}, null, 'x', undefined]) {
      evaluate.mockReturnValueOnce(bad);
      const { useCase, appended } = run();
      const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 1000 });
      expect(r).toEqual({ outcome: 'refused', exitCode: 1, reason: 'evaluation-malformed', results: null });
      expect(appended()).toBe(0);
    }
  });

  it('refuses results that are short, out of order, mislabelled or over the evidence bounds', async () => {
    const ids = [...INVARIANT_IDS];
    const cases: unknown[] = [
      ids.slice(0, 8).map((id) => good(id)),
      [...ids].reverse().map((id) => good(id)),
      ids.map((id, i) => good(id, i === 4 ? { verdict: 'maybe' } : {})),
      ids.map((id, i) => good(id, i === 4 ? { evidence: Array(9).fill('x') } : {})),
      ids.map((id, i) => good(id, i === 4 ? { evidence: ['x'.repeat(201)] } : {})),
      ids.map((id, i) => good(id, i === 4 ? { observedAt: 'later' } : {})),
    ];
    for (const bad of cases) {
      evaluate.mockReturnValueOnce(bad);
      const { useCase, appended } = run();
      const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 1000 });
      expect(r).toMatchObject({ outcome: 'refused', reason: 'evaluation-malformed' });
      expect(appended()).toBe(0);
    }
  });

  it('accepts exactly nine well-formed results', async () => {
    evaluate.mockReturnValueOnce(INVARIANT_IDS.map((id) => good(id)));
    const { useCase, appended } = run();
    const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 1000 });
    expect(r).toMatchObject({ outcome: 'ok', exitCode: 0 });
    expect(appended()).toBe(1);
  });
});
