import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { INVARIANT_IDS } from '@fleet/work-execution';
import type {
  DiagnoseInvariantFailureRequest,
  DiagnoseInvariantFailureResult,
  InvariantResult,
  RunInvariantChecksResult,
} from '@fleet/work-execution';

import { sentinelCommand } from '../sentinel.js';

const NOW = '2026-12-02T12:00:00.000Z';

const COMPLETED: DiagnoseInvariantFailureResult = {
  outcome: 'completed',
  exitCode: 0,
  diagnosed: 1,
  debounced: 0,
  escalated: 0,
  unknownCount: 0,
  attentionFailures: 0,
  findingsFailures: 0,
  notifyFailures: 0,
  findingsLogUnavailable: false,
};

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

function results(verdicts: Record<string, 'ok' | 'fail' | 'unknown'> = {}): readonly InvariantResult[] {
  return INVARIANT_IDS.map((id) => ({ id, verdict: verdicts[id] ?? 'ok', evidence: [`code=${id}`], observedAt: NOW }));
}

const installation = {
  status: 'loaded',
  installation: { policy: { conductor: { reaper: { enabled: true } } } },
  model: {
    schemaVersion: 2,
    tools: ['opencode'],
    seats: [
      { id: 'active-seat', tool: 'opencode', model: 'm', roles: ['implementer'], costClass: 'paid', state: 'active' },
      { id: 'off-seat', tool: 'opencode', model: 'm', roles: ['implementer'], costClass: 'paid', state: 'inactive' },
    ],
    chains: { fix: [{ seatId: 'active-seat' }, { seatId: 'off-seat' }] },
    policy: { conductor: { enabled: true, reaper: { enabled: true } } },
  },
};

describe('fleet-v2 sentinel INV12 seat chains', () => {
  it('passes real assessConfigHealth inactive seat counts through the sentinel reader so INV12 reports ok', async () => {
    const c = capture();
    await sentinelCommand(['invariants', '--json'], c.io, {
      now: () => NOW,
      env: {
        FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service',
        FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(),
        FLEET_SENTINEL_WORKTREE_LIMIT: '10',
      },
      loadInstallation: () => installation as never,
    });
    const parsed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] };
    expect(parsed.results.find((r) => r.id === 'INV12')).toMatchObject({ verdict: 'ok', evidence: ['chains=1'] });
  });
});

describe('fleet-v2 sentinel INV21 blind escalation', () => {
  it('does not escalate unwired unknown INV21 as sentinel-blind in runDoctor', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const unknownRun = async (): Promise<RunInvariantChecksResult> => ({
      outcome: 'ok',
      exitCode: 1,
      results: results({ INV21: 'unknown' }),
      blind: [{ id: 'INV21', consecutive: 6 }],
    });
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor', '--json'], c.io, {
      now: () => NOW,
      run: unknownRun,
      doctor: async (request) => {
        seen.push(request);
        return COMPLETED;
      },
    });
    expect(code).toBe(1);
    expect(seen).toHaveLength(0);
    const printed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string }[] };
    expect(printed.results.find((r) => r.id === 'INV21')?.verdict).toBe('unknown');

    await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: async () => ({
        outcome: 'ok',
        exitCode: 1,
        results: results({ INV3: 'fail', INV21: 'unknown' }),
        blind: [{ id: 'INV21', consecutive: 6 }],
      }),
      doctor: async (request) => {
        seen.push(request);
        return COMPLETED;
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].results.map((r) => r.id)).toEqual(['INV3']);

    await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: async () => ({ outcome: 'ok', exitCode: 1, results: results({ INV21: 'fail' }) }),
      doctor: async (request) => {
        seen.push(request);
        return COMPLETED;
      },
    });
    expect(seen[1].results.find((r) => r.id === 'INV21')?.verdict).toBe('fail');
  });
});
