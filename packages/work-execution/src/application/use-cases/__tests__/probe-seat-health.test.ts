import { describe, expect, it, vi } from 'vitest';

import type { SeatCatalogSeat } from '../../../domain/seat-selection.js';
import { seatHealthAttentionKind } from '../../../domain/seat-health.js';
import type {
  ProbeSeatKeyRequest,
  ProbeSeatKeyResult,
} from '../../ports/out/SeatProbePort.out-port.js';
import type {
  SeatHealthLoadResult,
  SeatHealthMark,
  SeatHealthSaveResult,
  SeatHealthState,
} from '../../ports/out/SeatHealthStorePort.out-port.js';
import {
  ProbeSeatHealthUseCase,
  type SeatHealthNoticeResult,
} from '../ProbeSeatHealthUseCase.use-case.js';

const NOW = '2026-12-01T12:00:00.000Z';
const KEY = 'acme|opencode@host-a';
const OTHER_KEY = 'acme|opencode@host-b';
const SEATLESS_KEY = 'nox|opencode@host-a';
const AGY_KEY = 'acme|agy@host-a';
const THIRD_KEY = 'acme|opencode@host-c';

const minutesAgo = (minutes: number): string =>
  new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

const mark = (key: string, extra: Partial<SeatHealthMark> = {}): SeatHealthMark => ({
  key,
  markedAtIso: minutesAgo(600),
  code: 'provider-auth',
  lastProbeAtIso: null,
  ...extra,
});

const seat = (extra: Partial<SeatCatalogSeat> = {}): SeatCatalogSeat => ({
  id: 's1',
  tool: 'opencode',
  model: 'acme/one',
  ...extra,
});

interface Setup {
  readonly state?: Partial<SeatHealthState>;
  readonly load?: () => Promise<SeatHealthLoadResult>;
  readonly saved?: () => Promise<SeatHealthSaveResult>;
  readonly seats?: readonly SeatCatalogSeat[] | null;
  readonly seatsThrow?: boolean;
  readonly probe?: (request: ProbeSeatKeyRequest) => Promise<ProbeSeatKeyResult>;
  readonly probeThrow?: boolean;
  readonly raiseThrow?: boolean;
  readonly resolveThrow?: boolean;
  /** A notice call that refuses without throwing. */
  readonly raiseRefused?: boolean;
  readonly resolveRefused?: boolean;
  /** The first raise refuses; the next one answers. */
  readonly raiseRefusedOnce?: boolean;
}

function setUp(setup: Setup = {}) {
  const state: SeatHealthState = { version: 1, revision: 7, marks: [], cleared: [], ...setup.state };
  const load = vi.fn(setup.load ?? (async (): Promise<SeatHealthLoadResult> => ({ outcome: 'ok', state })));
  const save = vi.fn(async (_revision: number, _next: Pick<SeatHealthState, 'marks' | 'cleared'>): Promise<SeatHealthSaveResult> =>
    setup.saved === undefined ? { outcome: 'saved' } : setup.saved());
  const seats = vi.fn(() => {
    if (setup.seatsThrow) throw new Error('catalogue');
    return setup.seats === undefined ? [seat()] : setup.seats;
  });
  const probe = vi.fn(async (request: ProbeSeatKeyRequest): Promise<ProbeSeatKeyResult> => {
    if (setup.probeThrow) throw new Error('probe');
    return setup.probe === undefined ? { outcome: 'started' } : setup.probe(request);
  });
  let raiseCalls = 0;
  const raise = vi.fn(async (): Promise<SeatHealthNoticeResult> => {
    raiseCalls += 1;
    if (setup.raiseThrow) throw new Error('raise');
    if (setup.raiseRefusedOnce && raiseCalls === 1) return { outcome: 'refused', reason: 'store-unreadable' };
    return setup.raiseRefused ? { outcome: 'refused', reason: 'store-unreadable' } : { outcome: 'raised' };
  });
  const resolve = vi.fn(async (): Promise<SeatHealthNoticeResult> => {
    if (setup.resolveThrow) throw new Error('resolve');
    return setup.resolveRefused ? { outcome: 'refused', reason: 'store-unreadable' } : { outcome: 'resolved' };
  });
  const useCase = new ProbeSeatHealthUseCase({
    store: { load, save },
    probe: { probe },
    seats,
    computeDigest: (text: string) => text,
    raise,
    resolve,
  });
  return { useCase, load, save, seats, probe, raise, resolve };
}

describe('ProbeSeatHealthUseCase', () => {
  it('clears a key whose probe started', async () => {
    const { useCase, save, probe, resolve } = setUp({
      state: { marks: [mark(KEY, { lastProbeAtIso: minutesAgo(10) })] },
    });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: KEY,
      notice: 'closed',
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith({ host: 'host-a', model: 'acme/one' });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[0]).toEqual([
      7,
      { marks: [mark(KEY, { lastProbeAtIso: NOW })], cleared: [] },
    ]);
    expect(save.mock.calls[1]).toEqual([
      7,
      { marks: [], cleared: [{ key: KEY, clearedAtIso: NOW }] },
    ]);
    expect(resolve).toHaveBeenCalledWith(seatHealthAttentionKind(KEY));
  });

  it('keeps the mark on a refusal, an unknown answer and a throw', async () => {
    const marks = [mark(KEY, { lastProbeAtIso: minutesAgo(10) })];
    for (const answer of [
      { outcome: 'refused', code: 'provider-auth' } as ProbeSeatKeyResult,
      { outcome: 'unknown' } as ProbeSeatKeyResult,
    ]) {
      const { useCase, save, probe } = setUp({ state: { marks }, probe: async () => answer });
      await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({
        outcome: 'probed',
        key: KEY,
        notice: 'open',
      });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0]![1]!.marks).toEqual([mark(KEY, { lastProbeAtIso: NOW })]);
    }
    const thrown = setUp({ state: { marks }, probeThrow: true });
    await expect(thrown.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'probed',
      key: KEY,
      notice: 'open',
    });
    expect(thrown.probe).toHaveBeenCalledTimes(1);
    expect(thrown.save).toHaveBeenCalledTimes(1);
  });

  it('probes at most one key, the one probed longest ago, at most once per five minutes', async () => {
    const seats = [seat(), seat({ id: 's2', model: 'acme/two' })];
    const first = setUp({
      state: {
        marks: [
          mark(KEY, { lastProbeAtIso: minutesAgo(10) }),
          mark(OTHER_KEY, { lastProbeAtIso: minutesAgo(2) }),
          mark(THIRD_KEY),
        ],
      },
      seats,
    });
    await expect(first.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: THIRD_KEY,
      notice: 'closed',
    });
    expect(first.probe).toHaveBeenCalledTimes(1);
    expect(first.probe).toHaveBeenCalledWith({ host: 'host-c', model: 'acme/one' });

    const second = setUp({
      state: {
        marks: [
          mark(THIRD_KEY, { lastProbeAtIso: NOW }),
          mark(KEY, { lastProbeAtIso: minutesAgo(10) }),
          mark(OTHER_KEY, { lastProbeAtIso: minutesAgo(2) }),
        ],
      },
      seats,
    });
    await expect(second.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: KEY,
      notice: 'closed',
    });
    expect(second.probe).toHaveBeenCalledTimes(1);

    const resting = setUp({
      state: { marks: [mark(THIRD_KEY, { lastProbeAtIso: minutesAgo(4) })] },
      seats,
    });
    await expect(resting.useCase.probe({ nowIso: NOW })).resolves.toEqual({ outcome: 'none' });
    expect(resting.probe).not.toHaveBeenCalled();

    const later = setUp({
      state: { marks: [mark(THIRD_KEY, { lastProbeAtIso: minutesAgo(5) })] },
      seats,
    });
    await expect(later.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: THIRD_KEY,
      notice: 'closed',
    });
    expect(later.probe).toHaveBeenCalledTimes(1);
  });

  it('never probes a key that no catalogue seat builds or an agy key', async () => {
    const { useCase, probe } = setUp({
      state: { marks: [mark(SEATLESS_KEY), mark(AGY_KEY)] },
      seats: [seat(), seat({ id: 'agy', tool: 'agy', model: 'acme/one' })],
    });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({ outcome: 'none' });
    expect(probe).not.toHaveBeenCalled();
  });

  it('never probes a key of another tool even when a seat builds it', async () => {
    const otherToolKey = 'acme|claude@host-a';
    const { useCase, probe } = setUp({
      state: { marks: [mark(otherToolKey)] },
      seats: [seat({ id: 'other', tool: 'claude', model: 'acme/one' })],
    });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({ outcome: 'none' });
    expect(probe).not.toHaveBeenCalled();
  });

  it('keeps a fresh mark added while the probe was in flight', async () => {
    const oldMark = mark(KEY, { lastProbeAtIso: minutesAgo(10) });
    const freshMark = mark(KEY, { markedAtIso: minutesAgo(1) });
    let fresh = false;
    const { useCase, save, probe, resolve } = setUp({
      load: async (): Promise<SeatHealthLoadResult> => ({
        outcome: 'ok',
        state: {
          version: 1,
          revision: fresh ? 8 : 7,
          marks: [fresh ? freshMark : oldMark],
          cleared: [],
        },
      }),
      probe: async () => {
        fresh = true;
        return { outcome: 'started' };
      },
    });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'probed',
      key: KEY,
      notice: 'open',
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('does not probe when the store or the catalogue is unreadable', async () => {
    const storeDown = setUp({
      state: { marks: [mark(KEY)] },
      load: async (): Promise<SeatHealthLoadResult> => ({ outcome: 'unreadable' }),
    });
    await expect(storeDown.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'store-unreadable',
      notice: 'unknown',
    });
    expect(storeDown.probe).not.toHaveBeenCalled();

    for (const seats of [null, undefined] as const) {
      const catalogDown = setUp({ state: { marks: [mark(KEY)] }, seats, seatsThrow: seats === undefined });
      await expect(catalogDown.useCase.probe({ nowIso: NOW })).resolves.toEqual({
        outcome: 'refused',
        reason: 'catalog-unreadable',
        notice: 'unknown',
      });
      expect(catalogDown.probe).not.toHaveBeenCalled();
    }
  });

  it('keeps one notice per marked key and resolves it on clearing', async () => {
    const { useCase, raise, resolve } = setUp({ state: { marks: [mark(KEY), mark(OTHER_KEY)] } });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: KEY,
      notice: 'closed',
    });
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise).toHaveBeenCalledWith({
      kind: seatHealthAttentionKind(KEY),
      subject: { kind: 'project' },
      workOrderId: null,
      summary: 'The acme key of opencode on host-a stays refused (provider-auth).',
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(seatHealthAttentionKind(KEY));
  });

  it('finishes when raising or resolving a notice fails', async () => {
    const raiseDown = setUp({ state: { marks: [mark(KEY)] }, raiseThrow: true });
    await expect(raiseDown.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: KEY,
      notice: 'closed',
    });
    expect(raiseDown.resolve).toHaveBeenCalledWith(seatHealthAttentionKind(KEY));

    const resolveDown = setUp({ state: { marks: [mark(KEY)] }, resolveThrow: true });
    await expect(resolveDown.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: KEY,
      notice: 'unknown',
    });
    expect(resolveDown.save).toHaveBeenCalledTimes(2);
  });

  it('closes the notice when another writer cleared the mark before the save', async () => {
    const marked: SeatHealthState = {
      version: 1,
      revision: 7,
      marks: [mark(KEY, { lastProbeAtIso: minutesAgo(10) })],
      cleared: [],
    };
    const clearedByOther: SeatHealthState = {
      version: 1,
      revision: 8,
      marks: [],
      cleared: [{ key: KEY, clearedAtIso: NOW }],
    };
    let loads = 0;
    const { useCase, probe, raise, resolve } = setUp({
      load: async (): Promise<SeatHealthLoadResult> => {
        loads += 1;
        return { outcome: 'ok', state: loads === 1 ? marked : clearedByOther };
      },
      saved: async (): Promise<SeatHealthSaveResult> => ({ outcome: 'refused', reason: 'stale' }),
    });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'stale',
      notice: 'closed',
    });
    expect(probe).not.toHaveBeenCalled();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(seatHealthAttentionKind(KEY));
  });

  it('keeps the notice open when another writer still has the key marked', async () => {
    const marked: SeatHealthState = {
      version: 1,
      revision: 7,
      marks: [mark(KEY, { lastProbeAtIso: minutesAgo(10) })],
      cleared: [],
    };
    const remarked: SeatHealthState = {
      version: 1,
      revision: 8,
      marks: [mark(KEY, { markedAtIso: minutesAgo(1), code: 'provider-billing' })],
      cleared: [],
    };
    let loads = 0;
    const { useCase, resolve, raise } = setUp({
      load: async (): Promise<SeatHealthLoadResult> => {
        loads += 1;
        return { outcome: 'ok', state: loads === 1 ? marked : remarked };
      },
      saved: async (): Promise<SeatHealthSaveResult> => ({ outcome: 'refused', reason: 'stale' }),
    });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'stale',
      notice: 'open',
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(raise).toHaveBeenCalledTimes(2);
    expect(raise).toHaveBeenLastCalledWith({
      kind: seatHealthAttentionKind(KEY),
      subject: { kind: 'project' },
      workOrderId: null,
      summary: 'The acme key of opencode on host-a stays refused (provider-billing).',
    });
  });

  it('reports a notice call that refuses without throwing', async () => {
    const raiseDown = setUp({
      state: { marks: [mark(KEY, { lastProbeAtIso: minutesAgo(10) })] },
      raiseRefused: true,
      probe: async () => ({ outcome: 'unknown' }),
    });
    await expect(raiseDown.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'probed',
      key: KEY,
      notice: 'unknown',
    });
    expect(raiseDown.raise).toHaveBeenCalledTimes(2);

    const resolveDown = setUp({
      state: { marks: [mark(KEY, { lastProbeAtIso: minutesAgo(10) })] },
      resolveRefused: true,
    });
    await expect(resolveDown.useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'cleared',
      key: KEY,
      notice: 'unknown',
    });
    expect(resolveDown.resolve).toHaveBeenCalledWith(seatHealthAttentionKind(KEY));
  });

  it('raises the notice again after a refused raise', async () => {
    const { useCase, raise } = setUp({
      state: { marks: [mark(KEY, { lastProbeAtIso: minutesAgo(10) })] },
      raiseRefusedOnce: true,
      probe: async () => ({ outcome: 'unknown' }),
    });
    await expect(useCase.probe({ nowIso: NOW })).resolves.toEqual({
      outcome: 'probed',
      key: KEY,
      notice: 'open',
    });
    expect(raise).toHaveBeenCalledTimes(2);
  });
});
