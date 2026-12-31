import { describe, expect, it } from 'vitest';

import type { SeatCatalogSeat } from '../../../domain/seat-selection.js';
import { seatHealthAttentionKind } from '../../../domain/seat-health.js';
import type { ProbeSeatKeyRequest, ProbeSeatKeyResult } from '../../ports/out/SeatProbePort.out-port.js';
import {
  SEAT_HEALTH_MAX_CLEARED,
  type SeatHealthClearedKey,
  type SeatHealthMark,
  type SeatHealthState,
} from '../../ports/out/SeatHealthStorePort.out-port.js';
import {
  PROBE_MAX_PER_KEY_PER_DAY,
  ProbeSeatHealthUseCase,
  type SeatHealthAttentionBody,
  type SeatHealthNoticeResult,
} from '../ProbeSeatHealthUseCase.use-case.js';

const NOW = '2026-12-01T12:00:00.000Z';
const LATER = '2026-12-01T12:30:00.000Z';
const KEY = 'acme|opencode@host-a';
const OTHER_KEY = 'acme|opencode@host-b';
const THIRD_KEY = 'acme|opencode@host-c';
const SEATLESS_KEY = 'nox|opencode@host-a';
const AGY_KEY = 'acme|agy@host-a';
const OLD_KEY = 'old|opencode@host-a';

const minutesAgo = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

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

/** A small text sum, so that different keys get different kinds. */
const digest = (text: string): string =>
  [...text].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 0xffffffff, 7).toString(16).padStart(8, '0');
const kindOf = (key: string): string => seatHealthAttentionKind(digest(key));
const kindsOf = (keys: readonly string[]): string[] => keys.map(kindOf).sort();

type Step = 'load' | 'save' | 'raise' | 'resolve' | 'probe';
type Lists = Pick<SeatHealthState, 'marks' | 'cleared'>;

/** What happens at one call: before it, after it, or instead of its answer. */
interface Fault {
  readonly before?: (world: World) => void;
  readonly after?: (world: World) => void;
  /** `refused` and `threw` do nothing; `stored-*` do the work and still report a failure. */
  readonly answer?: 'refused' | 'threw' | 'stored-refused' | 'stored-threw';
  /** The process ends before or after the call. */
  readonly ends?: 'before' | 'after';
}

interface Setup {
  readonly marks?: readonly SeatHealthMark[];
  readonly cleared?: readonly SeatHealthClearedKey[];
  readonly open?: readonly string[];
  readonly refuseDuplicateRaise?: boolean;
  readonly seats?: () => readonly SeatCatalogSeat[] | null;
  readonly answer?: ProbeSeatKeyResult;
  readonly digest?: (text: string) => string;
}

/** A store with a revision and an open-notice list, as the real ones keep them, and a fault at any call. */
class World {
  revision = 7;
  marks: readonly SeatHealthMark[];
  cleared: readonly SeatHealthClearedKey[];
  open: [string, string][];
  readonly trace: Step[] = [];
  readonly probed: ProbeSeatKeyRequest[] = [];
  /** `lastProbeAtIso` of every mark as stored when a probe began. */
  readonly storedAtProbe: (string | null)[][] = [];
  /** Keys another writer marked since the call last saved, and those of them whose mark the call then removed. */
  private readonly foreign = new Set<string>();
  readonly wronglyRemoved: string[] = [];
  fault: (step: Step, index: number) => Fault | undefined = () => undefined;
  private endProcess: () => void = () => undefined;

  constructor(private readonly setup: Setup = {}) {
    this.marks = setup.marks ?? [];
    this.cleared = setup.cleared ?? [];
    this.open = (setup.open ?? []).map((key) => [kindOf(key), 'open']);
  }

  get markedKinds(): string[] {
    return kindsOf(this.marks.map(({ key }) => key));
  }

  get openKinds(): string[] {
    return this.open.map(([kind]) => kind).sort();
  }

  closeOpen(kind: string): void {
    this.open = this.open.filter(([held]) => held !== kind);
  }

  /** Another writer's save: always on the state as it is. */
  write(next: Partial<Lists>): void {
    for (const written of next.marks ?? []) {
      if (!this.marks.includes(written)) this.foreign.add(written.key);
    }
    this.marks = next.marks ?? this.marks;
    this.cleared = next.cleared ?? this.cleared;
    this.revision += 1;
  }

  private async call<T>(step: Step, work: () => T, refusal: T): Promise<T> {
    const fault = this.fault(step, this.trace.length) ?? {};
    this.trace.push(step);
    if (fault.ends === 'before') return this.end();
    fault.before?.(this);
    const isDone = fault.answer === undefined || fault.answer.startsWith('stored');
    const result = isDone ? work() : refusal;
    fault.after?.(this);
    if (fault.ends === 'after') return this.end();
    if (fault.answer?.endsWith('threw')) throw new Error(step);
    return fault.answer === undefined ? result : refusal;
  }

  private end(): Promise<never> {
    this.endProcess();
    return new Promise<never>(() => undefined);
  }

  private save(expected: number, next: Lists) {
    if (expected !== this.revision) return { outcome: 'refused', reason: 'stale' } as const;
    for (const { key } of this.marks) {
      if (this.foreign.has(key) && next.marks.every((kept) => kept.key !== key)) this.wronglyRemoved.push(key);
    }
    this.foreign.clear();
    this.marks = next.marks;
    const last = new Map(next.cleared.map((entry) => [entry.key, entry]));
    this.cleared = [...last.values()]
      .sort((a, b) => Date.parse(a.clearedAtIso) - Date.parse(b.clearedAtIso))
      .slice(-SEAT_HEALTH_MAX_CLEARED);
    this.revision += 1;
    return { outcome: 'saved' } as const;
  }

  private startProbe(request: ProbeSeatKeyRequest): ProbeSeatKeyResult {
    this.probed.push(request);
    this.storedAtProbe.push(this.marks.map(({ lastProbeAtIso }) => lastProbeAtIso));
    return this.setup.answer ?? { outcome: 'started' };
  }

  /** The result of one call, or `null` when the process ended in it. */
  async run(nowIso = NOW, seats = this.setup.seats) {
    this.foreign.clear();
    const refusal: SeatHealthNoticeResult = { outcome: 'refused', reason: 'store-unreadable' };
    const useCase = new ProbeSeatHealthUseCase({
      store: {
        load: () =>
          this.call(
            'load',
            () => ({
              outcome: 'ok' as const,
              state: { version: 1 as const, revision: this.revision, marks: this.marks, cleared: this.cleared },
            }),
            { outcome: 'unreadable' as const } as never,
          ),
        save: (expected, next) =>
          this.call('save', () => this.save(expected, next), { outcome: 'refused', reason: 'write-failed' } as never),
      },
      probe: { probe: (request) => this.call('probe', () => this.startProbe(request), { outcome: 'unknown' }) },
      seats: seats ?? (() => [seat()]),
      computeDigest: this.setup.digest ?? digest,
      raise: (body: SeatHealthAttentionBody) =>
        this.call<SeatHealthNoticeResult>(
          'raise',
          () => {
            const existing = this.open.find(([kind]) => kind === body.kind);
            if (existing === undefined) {
              this.open.push([body.kind, body.summary]);
              return { outcome: 'raised' };
            }
            if (this.setup.refuseDuplicateRaise === true) {
              return { outcome: 'refused', reason: 'conflict' };
            }
            existing[1] = body.summary;
            return { outcome: 'refreshed' };
          },
          refusal,
        ),
      resolve: (kind: string) =>
        this.call<SeatHealthNoticeResult>(
          'resolve',
          () => {
            const before = this.open.length;
            this.closeOpen(kind);
            return { outcome: this.open.length < before ? 'resolved' : 'not-found' };
          },
          refusal,
        ),
    });
    const ended = new Promise<null>((done) => {
      this.endProcess = () => done(null);
    });
    return Promise.race([useCase.probe({ nowIso }), ended]);
  }
}

/** Refuses or breaks every call of one step. */
const always =
  (step: Step, fault: Fault) =>
  (at: Step): Fault | undefined =>
    at === step ? fault : undefined;

describe('ProbeSeatHealthUseCase', () => {
  it('clears a key whose probe started', async () => {
    const world = new World({ marks: [mark(KEY, { lastProbeAtIso: minutesAgo(10) })] });
    await expect(world.run()).resolves.toEqual({ outcome: 'cleared', key: KEY, notices: 'settled' });
    expect(world.probed).toEqual([{ host: 'host-a', model: 'acme/one' }]);
    expect(world.storedAtProbe).toEqual([[NOW]]);
    expect(world.marks).toEqual([]);
    expect(world.cleared).toEqual([{ key: KEY, clearedAtIso: NOW }]);
    expect(world.openKinds).toEqual([]);
  });

  it('retries a clear after the revision changes and does not cool down a discarded success', async () => {
    const other = mark(OTHER_KEY);
    const first = new World({ marks: [mark(KEY)] });
    let saves = 0;
    first.fault = (step) => {
      saves += step === 'save' ? 1 : 0;
      return step === 'save' && saves === 2
        ? { before: (at) => at.write({ marks: [...at.marks, other] }) }
        : undefined;
    };
    await expect(first.run()).resolves.toEqual({ outcome: 'cleared', key: KEY, notices: 'settled' });
    expect(first.marks).toEqual([other]);
    expect(first.cleared).toEqual([{ key: KEY, clearedAtIso: NOW }]);

    const before = minutesAgo(10);
    const second = new World({ marks: [mark(KEY, { lastProbeAtIso: before })] });
    let secondSaves = 0;
    second.fault = (step) => {
      secondSaves += step === 'save' ? 1 : 0;
      // The probe-time save is the first; the next three clear saves lose the revision.
      return step === 'save' && secondSaves >= 2 && secondSaves <= 4
        ? { before: (at) => at.write({}) }
        : undefined;
    };
    await expect(second.run()).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
    expect(second.marks).toEqual([mark(KEY, { lastProbeAtIso: before, dailyProbeCount: 1 })]);
    expect(second.cleared).toEqual([]);
    await second.run();
    expect(second.probed).toHaveLength(2);

    const unknown = new World({ marks: [mark(KEY)], answer: { outcome: 'unknown' } });
    await expect(unknown.run()).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
    expect(unknown.marks).toEqual([mark(KEY, { lastProbeAtIso: NOW, dailyProbeCount: 1 })]);
    expect(unknown.cleared).toEqual([]);
  });

  it('does not probe an inactive catalogue seat, probes it once its until has passed, and still probes a trial seat', async () => {
    const betaKey = 'beta|opencode@host-a';
    const active = seat({ id: 's2', model: 'beta/one' });
    const runWith = (acme: SeatCatalogSeat, bothMarks = false) => {
      const world = new World({
        marks: bothMarks ? [mark(KEY), mark(betaKey)] : [mark(KEY)],
        seats: () => [acme, active],
      });
      return world.run().then((result) => ({ world, result }));
    };

    const inactive = await runWith(seat({ state: 'inactive' }), true);
    expect(inactive.result).toEqual({ outcome: 'cleared', key: betaKey, notices: 'settled' });
    expect(inactive.world.probed).toEqual([{ host: 'host-a', model: 'beta/one' }]);
    expect(inactive.world.openKinds).toEqual(kindsOf([KEY]));

    for (const until of ['2026-12-01T12:00:00.001Z', 'today']) {
      const { world, result } = await runWith(seat({ state: 'inactive', until }), true);
      expect(result, until).toEqual({ outcome: 'cleared', key: betaKey, notices: 'settled' });
      expect(world.probed, until).toEqual([{ host: 'host-a', model: 'beta/one' }]);
      expect(world.openKinds, until).toEqual(kindsOf([KEY]));
    }

    for (const until of [NOW, '2026-12-01T11:59:59.999Z']) {
      const { world, result } = await runWith(seat({ state: 'inactive', until }));
      expect(result, until).toEqual({ outcome: 'cleared', key: KEY, notices: 'settled' });
      expect(world.probed, until).toEqual([{ host: 'host-a', model: 'acme/one' }]);
      expect(world.openKinds, until).toEqual([]);
    }

    const trial = await runWith(seat({ state: 'trial' }));
    expect(trial.result).toEqual({ outcome: 'cleared', key: KEY, notices: 'settled' });
    expect(trial.world.probed).toEqual([{ host: 'host-a', model: 'acme/one' }]);
    expect(trial.world.openKinds).toEqual([]);
  });

  it('keeps the mark on a refusal, an unknown answer and a throw', async () => {
    const marks = [mark(KEY, { lastProbeAtIso: minutesAgo(10) })];
    const refusing = new World({ marks, answer: { outcome: 'refused', code: 'provider-auth' } });
    const unknown = new World({ marks, answer: { outcome: 'unknown' } });
    const throwing = new World({ marks });
    throwing.fault = always('probe', { answer: 'stored-threw' });
    for (const world of [refusing, unknown, throwing]) {
      await expect(world.run()).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
      expect(world.probed).toHaveLength(1);
      expect(world.marks).toEqual([mark(KEY, { lastProbeAtIso: NOW, dailyProbeCount: 1 })]);
      expect(world.cleared).toEqual([]);
      expect(world.openKinds).toEqual(kindsOf([KEY]));
    }
  });

  it('probes at most one key, the one probed longest ago, at most once per five minutes', async () => {
    const world = new World({
      marks: [
        mark(KEY, { lastProbeAtIso: minutesAgo(10) }),
        mark(OTHER_KEY, { lastProbeAtIso: minutesAgo(2) }),
        mark(THIRD_KEY),
      ],
      answer: { outcome: 'unknown' },
    });
    const hosts = () => world.probed.map(({ host }) => host);
    await world.run();
    expect(hosts()).toEqual(['host-c']);
    await world.run();
    expect(hosts()).toEqual(['host-c', 'host-a']);
    await expect(world.run()).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    await world.run(minutesAgo(-3));
    expect(hosts()).toEqual(['host-c', 'host-a', 'host-b']);
    await expect(world.run(minutesAgo(-4.9))).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    await world.run(minutesAgo(-5));
    expect(hosts()).toEqual(['host-c', 'host-a', 'host-b', 'host-a']);
  });

  it('caps probes per seat key per UTC day and still probes another key', async () => {
    const recent = minutesAgo(10);
    const capped = new World({
      marks: [mark(KEY, { lastProbeAtIso: recent, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY })],
      answer: { outcome: 'unknown' },
    });
    await expect(capped.run()).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    expect(capped.probed).toEqual([]);
    expect(capped.trace).not.toContain('save');
    expect(capped.openKinds).toEqual(kindsOf([KEY]));

    const belowCap = new World({
      marks: [
        mark(KEY, { lastProbeAtIso: recent, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY }),
        mark(OTHER_KEY, { lastProbeAtIso: recent, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY - 1 }),
      ],
      answer: { outcome: 'unknown' },
    });
    await expect(belowCap.run()).resolves.toEqual({ outcome: 'probed', key: OTHER_KEY, notices: 'settled' });
    expect(belowCap.probed).toEqual([{ host: 'host-b', model: 'acme/one' }]);
    expect(belowCap.marks).toEqual([
      mark(KEY, { lastProbeAtIso: recent, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY }),
      mark(OTHER_KEY, { lastProbeAtIso: NOW, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY }),
    ]);

    const boundary = new World({
      marks: [mark(KEY, { lastProbeAtIso: recent, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY - 1 })],
      answer: { outcome: 'unknown' },
    });
    await expect(boundary.run()).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
    expect(boundary.marks).toEqual([
      mark(KEY, { lastProbeAtIso: NOW, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY }),
    ]);
    await expect(boundary.run(minutesAgo(-5))).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    expect(boundary.probed).toHaveLength(1);
  });

  it('resets a seat key daily probe count on the next UTC day after cooldown', async () => {
    const dayBefore = '2026-12-01T23:59:00.000Z';
    const midnight = '2026-12-02T00:00:00.000Z';
    const afterCooldown = '2026-12-02T00:05:00.000Z';
    const world = new World({
      marks: [mark(KEY, { lastProbeAtIso: dayBefore, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY })],
      answer: { outcome: 'unknown' },
    });
    await expect(world.run(midnight)).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    expect(world.probed).toEqual([]);
    expect(world.trace).not.toContain('save');

    await expect(world.run(afterCooldown)).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
    expect(world.probed).toEqual([{ host: 'host-a', model: 'acme/one' }]);
    expect(world.marks).toEqual([mark(KEY, { lastProbeAtIso: afterCooldown, dailyProbeCount: 1 })]);
  });

  it('keeps a new-day probe time and count on the new day when failed clears restore the mark', async () => {
    const yesterday = '2026-11-30T23:50:00.000Z';
    const world = new World({
      marks: [mark(KEY, { lastProbeAtIso: yesterday, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY })],
      answer: { outcome: 'started' },
    });
    let saves = 0;
    world.fault = (step) => {
      saves += step === 'save' ? 1 : 0;
      return step === 'save' && saves >= 2 && saves <= 4
        ? { before: (at) => at.write({}) }
        : undefined;
    };
    await expect(world.run(NOW)).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
    expect(world.marks).toEqual([mark(KEY, { lastProbeAtIso: NOW, dailyProbeCount: 1 })]);

    saves = 0;
    await expect(world.run(LATER)).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
    expect(world.marks).toEqual([mark(KEY, { lastProbeAtIso: NOW, dailyProbeCount: 2 })]);
  });

  it('does not reset a restarted probe count across midnight when failed clears restore the mark', async () => {
    const midnight = '2026-12-02T00:00:00.000Z';
    const fiveMinutes = '2026-12-02T00:05:00.000Z';
    const tenMinutes = '2026-12-02T00:10:00.000Z';
    const world = new World({
      marks: [mark(KEY, { lastProbeAtIso: '2026-12-01T23:55:00.000Z', dailyProbeCount: 23 })],
      answer: { outcome: 'started' },
    });
    let saves = 0;
    world.fault = (step) => {
      saves += step === 'save' ? 1 : 0;
      return step === 'save' && saves >= 2 && saves <= 4
        ? { before: (at) => at.write({}) }
        : undefined;
    };
    for (const now of [midnight, fiveMinutes, tenMinutes]) {
      saves = 0;
      await expect(world.run(now)).resolves.toEqual({ outcome: 'probed', key: KEY, notices: 'settled' });
    }
    expect(world.marks).toEqual([
      mark(KEY, { lastProbeAtIso: midnight, dailyProbeCount: 3 }),
    ]);
  });

  it('keeps the stored daily probe count when the clock moves backwards to the day before', async () => {
    const future = '2026-12-02T00:10:00.000Z';
    const earlierDay = '2026-12-01T23:55:00.000Z';
    const capped = new World({
      marks: [mark(KEY, { lastProbeAtIso: future, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY })],
      answer: { outcome: 'unknown' },
    });
    await expect(capped.run(earlierDay)).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    expect(capped.probed).toEqual([]);
    expect(capped.trace).not.toContain('save');

    const belowCap = new World({
      marks: [mark(OTHER_KEY, { lastProbeAtIso: future, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY - 1 })],
      answer: { outcome: 'unknown' },
    });
    await expect(belowCap.run(earlierDay)).resolves.toEqual({
      outcome: 'probed',
      key: OTHER_KEY,
      notices: 'settled',
    });
    expect(belowCap.marks).toEqual([
      mark(OTHER_KEY, { lastProbeAtIso: earlierDay, dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY }),
    ]);
  });

  it('counts probes across timezone offsets on the same UTC day and treats legacy marks without a count as zero', async () => {
    const legacy = mark(THIRD_KEY, { lastProbeAtIso: '2026-12-01T06:50:00.000-05:00' });
    const counted = mark(KEY, {
      lastProbeAtIso: '2026-12-01T13:50:00.000+02:00',
      dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY - 1,
    });
    const world = new World({ marks: [legacy, counted], answer: { outcome: 'unknown' } });
    await expect(world.run('2026-12-01T12:00:00.000Z')).resolves.toEqual({
      outcome: 'probed',
      key: THIRD_KEY,
      notices: 'settled',
    });
    expect(world.marks).toEqual([
      { ...legacy, lastProbeAtIso: NOW, dailyProbeCount: 1 },
      counted,
    ]);

    await expect(world.run('2026-12-01T07:05:00.000-05:00')).resolves.toEqual({
      outcome: 'probed',
      key: KEY,
      notices: 'settled',
    });
    expect(world.marks).toEqual([
      { ...legacy, lastProbeAtIso: NOW, dailyProbeCount: 1 },
      { ...counted, lastProbeAtIso: '2026-12-01T07:05:00.000-05:00', dailyProbeCount: PROBE_MAX_PER_KEY_PER_DAY },
    ]);
  });

  it('probes a key whose last probe lies far ahead of the clock', async () => {
    const world = new World({ marks: [mark(KEY, { lastProbeAtIso: minutesAgo(-600) })] });
    await expect(world.run()).resolves.toMatchObject({ outcome: 'cleared', key: KEY });
  });

  it('never probes a key that no catalogue seat builds or an agy key', async () => {
    const claudeKey = 'acme|claude@host-a';
    const world = new World({
      marks: [mark(SEATLESS_KEY), mark(AGY_KEY), mark(claudeKey)],
      seats: () => [seat(), seat({ id: 'agy', tool: 'agy' }), seat({ id: 'claude', tool: 'claude' })],
    });
    await expect(world.run()).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    expect(world.probed).toEqual([]);
    expect(world.openKinds).toEqual(kindsOf([SEATLESS_KEY, AGY_KEY, claudeKey]));
  });

  it('does not probe when the store or the catalogue is unreadable', async () => {
    for (const answer of ['refused', 'threw'] as const) {
      const world = new World({ marks: [mark(KEY)] });
      world.fault = always('load', { answer });
      await expect(world.run()).resolves.toEqual({
        outcome: 'refused',
        reason: 'store-unreadable',
        notices: 'unsettled',
      });
      expect(world.trace).toEqual(['load']);
    }
    const throwing = (): never => {
      throw new Error('catalogue');
    };
    for (const seats of [() => null, throwing]) {
      const world = new World({ marks: [mark(KEY)], seats });
      await expect(world.run()).resolves.toEqual({
        outcome: 'refused',
        reason: 'catalog-unreadable',
        notices: 'settled',
      });
      expect(world.probed).toEqual([]);
      expect(world.openKinds).toEqual(kindsOf([KEY]));
    }
  });

  it('does not probe when the probe time is not saved', async () => {
    for (const answer of ['refused', 'threw', 'stored-refused', 'stored-threw'] as const) {
      const world = new World({ marks: [mark(KEY)] });
      world.fault = always('save', { answer });
      await expect(world.run()).resolves.toEqual({
        outcome: 'refused',
        reason: 'write-failed',
        notices: 'settled',
      });
      expect(world.probed).toEqual([]);
    }
  });

  it('keeps one notice per marked key and resolves it on clearing', async () => {
    const world = new World({ marks: [mark(KEY), mark(OTHER_KEY)] });
    await expect(world.run()).resolves.toEqual({ outcome: 'cleared', key: KEY, notices: 'settled' });
    expect([...world.open]).toEqual([
      [kindOf(OTHER_KEY), 'The acme key of opencode on host-b stays refused (provider-auth).'],
    ]);
    await expect(world.run()).resolves.toEqual({ outcome: 'cleared', key: OTHER_KEY, notices: 'settled' });
    expect(world.openKinds).toEqual([]);
  });

  it('finishes when raising or resolving a notice fails', async () => {
    for (const step of ['raise', 'resolve'] as const) {
      for (const answer of ['refused', 'threw'] as const) {
        const world = new World({ marks: [mark(KEY)] });
        world.fault = always(step, { answer });
        const result = await world.run();
        // The key is cleared either way; only a notice that could not be closed is left over.
        expect(result).toEqual({
          outcome: 'cleared',
          key: KEY,
          notices: step === 'raise' ? 'settled' : 'unsettled',
        });
        expect(world.marks).toEqual([]);
      }
    }
  });

  it('reports a refused raise and raises the notice in the next call', async () => {
    const world = new World({ marks: [mark(AGY_KEY)] });
    world.fault = always('raise', { answer: 'refused' });
    await expect(world.run()).resolves.toEqual({ outcome: 'none', notices: 'unsettled' });
    world.fault = () => undefined;
    await expect(world.run()).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    expect(world.openKinds).toEqual(kindsOf([AGY_KEY]));
  });

  it('reports a refused second raise of the same notice kind as unsettled', async () => {
    const preOpened = new World({ marks: [mark(AGY_KEY)], open: [AGY_KEY], refuseDuplicateRaise: true });
    await expect(preOpened.run()).resolves.toEqual({ outcome: 'none', notices: 'unsettled' });
    expect(preOpened.open).toEqual([[kindOf(AGY_KEY), 'open']]);

    const colliding = new World({
      marks: [mark(AGY_KEY), mark(SEATLESS_KEY)],
      digest: () => 'abcdef01',
      refuseDuplicateRaise: true,
    });
    await expect(colliding.run()).resolves.toEqual({ outcome: 'none', notices: 'unsettled' });
    expect(colliding.open).toHaveLength(1);
    expect(colliding.open[0]![0]).toBe(seatHealthAttentionKind('abcdef01'));
  });

  it('reports a clear that was stored although the save reported a failure', async () => {
    const world = new World({ marks: [mark(KEY)] });
    let saves = 0;
    world.fault = (step) => {
      saves += step === 'save' ? 1 : 0;
      return step === 'save' && saves === 2 ? { answer: 'stored-refused' } : undefined;
    };
    await expect(world.run()).resolves.toEqual({ outcome: 'cleared', key: KEY, notices: 'settled' });
    expect(world.openKinds).toEqual([]);
  });

  it('closes the notice of a cleared key that the full store no longer lists', async () => {
    const cleared = Array.from({ length: SEAT_HEALTH_MAX_CLEARED }, (_, index) => ({
      key: `p${index}|opencode@host-a`,
      clearedAtIso: LATER,
    }));
    const world = new World({ marks: [mark(KEY)], cleared });
    await world.run();
    expect(world.cleared.map(({ key }) => key)).not.toContain(KEY);
    expect(world.openKinds).toEqual([]);
  });

  it('keeps the notice of a marked key that shares its kind with a cleared one', async () => {
    const world = new World({
      marks: [mark(AGY_KEY)],
      cleared: [{ key: OLD_KEY, clearedAtIso: minutesAgo(60) }],
      digest: () => 'abcdef01',
    });
    await expect(world.run()).resolves.toEqual({ outcome: 'none', notices: 'settled' });
    expect(world.openKinds).toEqual([seatHealthAttentionKind('abcdef01')]);
  });

  it('gives up after a bounded number of rounds when the store never rests', async () => {
    const world = new World({ marks: [mark(AGY_KEY)] });
    world.fault = always('load', { after: (at) => at.write({}) });
    await expect(world.run()).resolves.toEqual({ outcome: 'none', notices: 'unsettled' });
    expect(world.trace.filter((step) => step === 'raise')).toHaveLength(3);
  });

  /** What another writer does; the operator's clear closes the notice itself unless it is cut off. */
  const clearKey = (world: World, isCutOff = false): void => {
    world.write({
      marks: world.marks.filter(({ key }) => key !== KEY),
      cleared: [...world.cleared.filter(({ key }) => key !== KEY), { key: KEY, clearedAtIso: NOW }],
    });
    if (!isCutOff) world.closeOpen(kindOf(KEY));
  };
  const markAgain = (world: World, extra: Partial<SeatHealthMark>): void => {
    const current = world.marks.find(({ key }) => key === KEY);
    clearKey(world);
    world.write({ marks: [...world.marks, { ...mark(KEY), ...current, ...extra }] });
  };
  const WRITERS: Record<string, (world: World) => void> = {
    'clears the key': (world) => clearKey(world),
    'clears the key and ends before closing its notice': (world) => clearKey(world, true),
    'clears the key and sets an identical mark': (world) => markAgain(world, {}),
    'clears the key and marks it with another code': (world) => markAgain(world, { code: 'provider-billing' }),
    'marks another key': (world) => world.write({ marks: [...world.marks, mark(THIRD_KEY)] }),
    'saves another probe time': (world) =>
      world.write({ marks: world.marks.map((held) => ({ ...held, lastProbeAtIso: LATER })) }),
  };
  const FAULTS: readonly (readonly [string, Fault])[] = [
    ...Object.entries(WRITERS).flatMap(([name, write]) => [
      [`another writer ${name} before the call`, { before: write }] as const,
      [`another writer ${name} after the call`, { after: write }] as const,
    ]),
    ['the call refuses', { answer: 'refused' }],
    ['the call throws', { answer: 'threw' }],
    ['the call reports a refusal although it was carried out', { answer: 'stored-refused' }],
    ['the call throws although it was carried out', { answer: 'stored-threw' }],
    ['the process ends before the call', { ends: 'before' }],
    ['the process ends after the call', { ends: 'after' }],
  ];
  /** A probed key, one never probed, one whose notice was left open, and none of the notices raised yet. */
  const start = (answer: ProbeSeatKeyResult): World =>
    new World({
      marks: [mark(KEY), mark(AGY_KEY)],
      cleared: [{ key: OLD_KEY, clearedAtIso: minutesAgo(60) }],
      open: [OLD_KEY],
      answer,
    });

  it.each(FAULTS)('leaves notices that match the marks at every step when %s', async (_name, fault) => {
    for (const answer of [{ outcome: 'started' }, { outcome: 'unknown' }] as const) {
      const whole = start(answer);
      await whole.run();
      expect(new Set(whole.trace)).toEqual(new Set(['load', 'raise', 'resolve', 'save', 'probe']));
      for (let at = 0; at < whole.trace.length; at += 1) {
        const where = `${answer.outcome}, call ${at} (${whole.trace[at]})`;
        const world = start(answer);
        world.fault = (_step, index) => (index === at ? fault : undefined);
        const result = await world.run();
        expect(result === null, where).toBe(fault.ends !== undefined);
        expect(world.wronglyRemoved, where).toEqual([]);
        expect(world.probed.length, where).toBeLessThanOrEqual(1);
        // A writer that comes after the last read is seen by the next call.
        const isSeen = fault.after === undefined || at < world.trace.length - 1;
        if (result?.notices === 'settled' && isSeen) {
          expect(world.openKinds, where).toEqual(world.markedKinds);
        }
        // The next call repairs what is left in its first step: it has no catalogue, so it does nothing else.
        world.fault = () => undefined;
        await expect(world.run(LATER, () => null), where).resolves.toMatchObject({ notices: 'settled' });
        expect(world.openKinds, where).toEqual(world.markedKinds);
      }
    }
  });
});
