import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { OrchestratorProposal } from '../../../domain/orchestrator-proposal.js';
import type { OrchestratorTickRecord } from '../../ports/out/OrchestratorTickJournalPort.out-port.js';
import {
  CompareShadowTickUseCase,
  type CompareShadowTickDependencies,
} from '../CompareShadowTickUseCase.use-case.js';

const START = '2026-12-19T10:00:00.000Z';
const RUN_ID = `run-${'A'.repeat(26)}`;
const WORK_ORDER_ID = 'wo-fleet-v2-compare-shadow-tick';

const isProxy = (value: unknown): boolean => types.isProxy(value);

function dispatch(lane = 'lane-a'): OrchestratorProposal {
  return { kind: 'dispatch', lane, reason: 'dispatch the ready lane' };
}

function stop(runId = RUN_ID): OrchestratorProposal {
  return { kind: 'stop', runId, reason: 'stop the stale run' };
}

function resume(runId = RUN_ID): OrchestratorProposal {
  return { kind: 'resume', runId, reason: 'resume the curable run' };
}

function close(workOrderId = WORK_ORDER_ID): OrchestratorProposal {
  return { kind: 'close', workOrderId, as: 'stopped', reason: 'close the finished work order' };
}

function ackFinding(id = 'finding-1'): OrchestratorProposal {
  return { kind: 'ackFinding', id, reason: 'acknowledge the finding' };
}

function escalate(): OrchestratorProposal {
  return { kind: 'escalateToOwner', text: 'owner decision required', reason: 'escalate safely' };
}

function tick(
  proposals: readonly OrchestratorProposal[],
  overrides: Partial<OrchestratorTickRecord> = {},
): OrchestratorTickRecord {
  return {
    tickId: 'tick-1',
    startedAt: START,
    modeConfigured: 'shadow',
    modeApplied: 'shadow',
    snapshotHash: 'a'.repeat(64),
    snapshotBytes: 100,
    seatId: 'seat-1',
    outcome: 'proposed',
    reasoning: 'model reasoning',
    proposals,
    verdicts: proposals.map((_, index) => ({ index, accepted: true, code: 'accepted' })),
    actions: [],
    usage: null,
    appliedFor: null,
    ...overrides,
  };
}

function compare(
  shadow: readonly OrchestratorTickRecord[],
  taken: readonly { readonly kind: string; readonly ref: string; readonly at: string }[],
  deps: Partial<CompareShadowTickDependencies> = {},
) {
  return new CompareShadowTickUseCase({ isProxy, ...deps }).execute({ shadow, taken });
}

describe('CompareShadowTickUseCase', () => {
  it('compares shadow proposals with taken actions into agreement, wrong and missed', async () => {
    const result = await compare(
      [tick([dispatch('lane-a'), stop(), resume(), close(), ackFinding(), escalate()])],
      [
        { kind: 'dispatch', ref: 'lane-a', at: '2026-12-19T10:01:00.000Z' },
        { kind: 'stop', ref: RUN_ID, at: '2026-12-19T10:02:00.000Z' },
        { kind: 'close', ref: 'unexpected-work-order', at: '2026-12-19T10:03:00.000Z' },
      ],
    );

    expect(result).toEqual({
      ok: true,
      agreement: 2,
      wrongAction: 3,
      missedAction: 1,
      agreements: [
        { kind: 'dispatch', ref: 'lane-a', tickId: 'tick-1', index: 0, at: '2026-12-19T10:01:00.000Z' },
        { kind: 'stop', ref: RUN_ID, tickId: 'tick-1', index: 1, at: '2026-12-19T10:02:00.000Z' },
      ],
      wrongActions: [
        { kind: 'resume', ref: RUN_ID, tickId: 'tick-1', index: 2, at: null },
        { kind: 'close', ref: WORK_ORDER_ID, tickId: 'tick-1', index: 3, at: null },
        { kind: 'ackFinding', ref: 'finding-1', tickId: 'tick-1', index: 4, at: null },
      ],
      missedActions: [
        { kind: 'close', ref: 'unexpected-work-order', tickId: null, index: null, at: '2026-12-19T10:03:00.000Z' },
      ],
    });
  });

  it('matches a taken action only inside the comparison window and only once', async () => {
    const result = await compare(
      [tick([dispatch('lane-a'), dispatch('lane-b')])],
      [
        { kind: 'dispatch', ref: 'lane-a', at: START },
        { kind: 'dispatch', ref: 'lane-b', at: '2026-12-19T11:00:00.000Z' },
      ],
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected a comparison');
    }
    expect(result.agreement).toBe(1);
    expect(result.wrongAction).toBe(1);
    expect(result.missedAction).toBe(1);
    expect(result.agreements).toEqual([
      { kind: 'dispatch', ref: 'lane-a', tickId: 'tick-1', index: 0, at: START },
    ]);
    expect(result.wrongActions).toEqual([
      { kind: 'dispatch', ref: 'lane-b', tickId: 'tick-1', index: 1, at: null },
    ]);
    expect(result.missedActions).toEqual([
      { kind: 'dispatch', ref: 'lane-b', tickId: null, index: null, at: '2026-12-19T11:00:00.000Z' },
    ]);
  });

  it('fails closed without an isProxy detector', async () => {
    const result = await new CompareShadowTickUseCase({
      isProxy: undefined as unknown as CompareShadowTickDependencies['isProxy'],
    }).execute({ shadow: [], taken: [] });

    expect(result).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('refuses a malformed record as malformed-input', async () => {
    const malformed = await compare(
      [{ ...tick([dispatch()]), tickId: 7 } as unknown as OrchestratorTickRecord],
      [],
    );
    const malformedAction = await compare(
      [tick([dispatch()])],
      [{ kind: 'dispatch', ref: 'lane-a', at: 7 } as unknown as { kind: string; ref: string; at: string }],
    );

    expect(malformed).toEqual({ ok: false, reason: 'malformed-input' });
    expect(malformedAction).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('matches a verdict to its proposal by index', async () => {
    const record = tick([dispatch('lane-a'), dispatch('lane-b')]);
    const result = await compare(
      [{ ...record, verdicts: [
        { index: 1, accepted: true, code: 'accepted' },
        { index: 0, accepted: false, code: 'lane-not-ready' },
      ] }],
      [{ kind: 'dispatch', ref: 'lane-b', at: '2026-12-19T10:01:00.000Z' }],
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected a comparison');
    }
    expect(result.agreement).toBe(1);
    expect(result.wrongAction).toBe(0);
    expect(result.missedAction).toBe(0);
    expect(result.agreements[0]).toMatchObject({ kind: 'dispatch', ref: 'lane-b', index: 1 });
  });

  it('refuses lists above the bound of 500 items', async () => {
    const shadow = Array.from({ length: 501 }, () => tick([]));
    const taken = Array.from({ length: 501 }, (_, index) => ({
      kind: 'dispatch',
      ref: `lane-${index}`,
      at: '2026-12-19T10:01:00.000Z',
    }));

    await expect(compare(shadow, [])).resolves.toEqual({ ok: false, reason: 'malformed-input' });
    await expect(compare([], taken)).resolves.toEqual({ ok: false, reason: 'malformed-input' });
  });
});
