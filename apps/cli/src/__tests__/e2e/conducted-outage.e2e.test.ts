// Scripted one-shot outages through a conducted run, driven for real over ssh
// to localhost like the other conducted scenarios: everything below is skipped
// unless FLEET_E2E_SSH=1. A forge outage answers one of the run's own forge
// reads (see `isRunForgeRead`), a review outage answers one review dispatch;
// every later answer is clean. Each scenario asserts the outage was really
// served, that nothing was journalled as a pass or a merge on the strength of
// the failed answer, and the named outcome. Assertions read reason codes and
// counts only.

import { promises as fs } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { isRunForgeRead, startConductedFixture, type ConductedFixture, type OutageKind } from './conducted.js';

const TEST_TIMEOUT_MS = 150000;
const PASS_BUDGET = 14;
const PASS_PAUSE_MS = 750;
/** The driving loop's own wall-clock budget inside the scenario bound. */
const DRIVE_BUDGET_MS = 120000;
/** Passes driven after a review seat reported busy, to see the run keep waiting. */
const PASSES_AFTER_WAIT = 3;

const liveFixtures = new Set<ConductedFixture>();

afterEach(async () => {
  // LIFO, each stop isolated so one failure never skips another fixture's cleanup.
  const current = [...liveFixtures].reverse();
  liveFixtures.clear();
  const failures: unknown[] = [];
  for (const instance of current) {
    try {
      await instance.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
});

async function startFixture(options: Parameters<typeof startConductedFixture>[0]): Promise<ConductedFixture> {
  const current = await startConductedFixture(options);
  liveFixtures.add(current);
  return current;
}

function journalOf(current: ConductedFixture) {
  return current.runtime.conductor.laneRunJournal.listForRun(current.runId);
}

/** The journal's result reason codes in record order, a detail appended as `code:detail`. */
async function resultCodesOf(current: ConductedFixture): Promise<readonly string[]> {
  const entries = await journalOf(current);
  return entries
    .filter((entry) => entry.kind === 'result' && entry.reasonCode !== null)
    .map((entry) => (entry.detail === null ? entry.reasonCode : `${entry.reasonCode}:${entry.detail}`) as string);
}

async function enqueueIntentCountOf(current: ConductedFixture): Promise<number> {
  const entries = await journalOf(current);
  return entries.filter(
    (entry) => entry.kind === 'intent' && entry.key !== null && entry.key.includes('/merge-enqueue@'),
  ).length;
}

/** The codes with any `:detail` removed. */
function bareCodes(codes: readonly string[]): readonly string[] {
  return codes.map((code) => code.split(':')[0] as string);
}

interface PassObservation {
  readonly pass: number;
  readonly codes: readonly string[];
  readonly enqueueIntents: number;
  readonly forgeOutagesServed: number;
  readonly reviewOutagesServed: number;
}

/**
 * Drive passes (recording the acceptance receipts once the journal shows
 * `collected`) until `settled` holds for an observation, the run parks, or the
 * pass or wall-clock budget runs out. Answers every pass's observation.
 */
async function drivePasses(
  current: ConductedFixture,
  settled: (observed: readonly PassObservation[]) => boolean,
): Promise<readonly PassObservation[]> {
  const deadline = Date.now() + DRIVE_BUDGET_MS;
  const observed: PassObservation[] = [];
  let receiptsRecorded = false;
  for (let pass = 0; pass < PASS_BUDGET && Date.now() < deadline; pass += 1) {
    const result = await current.runPass();
    expect(result.code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, PASS_PAUSE_MS));
    const codes = await resultCodesOf(current);
    if (!receiptsRecorded && codes.includes('collected')) {
      receiptsRecorded = await current.recordAcceptanceReceipts();
    }
    observed.push({
      pass,
      codes,
      enqueueIntents: await enqueueIntentCountOf(current),
      forgeOutagesServed: current.forgeOutagesServed(),
      reviewOutagesServed: current.reviewOutagesServed(),
    });
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    if ((run !== null && run.parked !== null) || settled(observed)) {
      break;
    }
  }
  return observed;
}

function lastOf<T>(items: readonly T[]): T {
  return items[items.length - 1] as T;
}

/** The two reviews and the acceptance that follow them, in the journal's order. */
const CLEAN_WALK = ['dispatch-started', 'collected', 'gate-passed', 'review-passed', 'review-passed', 'accepted', 'pr-opened'];

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')('conducted outage over ssh (G5a)', () => {
  /**
   * A forge outage answers the first of the run's own forge reads after the
   * pull request opens. With auto-merge on, the run hands off to the merge
   * queue only after its clean walk; the failed read never journals a pass or
   * a merge, never enqueues in its own pass, and a later read of the same
   * kind answers the question.
   */
  async function forgeOutageRun(kind: OutageKind) {
    const current = await startFixture({ committingLane: true, autoMerge: true, forgeOutages: [kind] });
    expect((await current.start(1)).code).toBe(0);
    const observed = await drivePasses(current, (all) => lastOf(all).enqueueIntents > 0);
    const servedAt = observed.find((entry) => entry.forgeOutagesServed > 0);
    expect(servedAt, 'the scripted forge outage was never served').toBeDefined();
    const reads = current.forgeReadCalls();
    const outageIndex = reads.findIndex((args) => isRunForgeRead(args));
    expect(outageIndex).toBeGreaterThanOrEqual(0);
    const outageRead = reads[outageIndex] as readonly string[];
    // A read of the same kind follows the failed one: the run asked again.
    expect(
      reads.slice(outageIndex + 1).some((args) => args[0] === outageRead[0] && args[1] === outageRead[1]),
      'no re-read followed the outage',
    ).toBe(true);
    // Nothing was handed to the merge queue in the pass that served the outage.
    expect((servedAt as PassObservation).enqueueIntents).toBe(0);
    const codes = bareCodes(lastOf(observed).codes);
    // The walk is the clean walk: every pass code once, no merge code, one hand-off.
    expect(codes.filter((code) => code === 'review-passed')).toHaveLength(2);
    expect(codes.filter((code) => code === 'accepted')).toHaveLength(1);
    expect(codes.filter((code) => code === 'pr-opened')).toHaveLength(1);
    expect(codes.some((code) => code === 'merged' || code.startsWith('merge-'))).toBe(false);
    expect(lastOf(observed).enqueueIntents).toBe(1);
    expect(current.forgeOutagesServed()).toBe(1);
    expect(await fs.readFile(current.ghArgvLog, 'utf8')).not.toContain('pr merge');
    for (const code of CLEAN_WALK) {
      expect(codes, `missing ${code}`).toContain(code);
    }
  }

  it('a forge read outage never journals a pass and the run fails closed', async () => {
    await forgeOutageRun('timeout');
  }, TEST_TIMEOUT_MS);

  describe('a forge 429 or 5xx outage never journals a pass and the run waits or parks with a named reason', () => {
    it.each(['http-429', 'http-5xx'] as const)('%s', async (kind) => {
      await forgeOutageRun(kind);
    }, TEST_TIMEOUT_MS);
  });

  it('a malformed forge answer is read as unknown and never as a pass', async () => {
    await forgeOutageRun('malformed');
  }, TEST_TIMEOUT_MS);

  /**
   * The first review dispatch of the run answers the outage. The unread
   * verdict is journalled under its own code and never as `review-passed`;
   * the run asks at most once more on the same seat (so at most three
   * dispatches: the outage and the two reviews), and nothing after the
   * reviews (acceptance, the pull request, the hand-off) appears before both
   * reviews passed.
   */
  describe('a review transport outage of every kind is an unread verdict, retried at most once on the same seat, never review-passed', () => {
    it.each([
      { kind: 'timeout', unreadCode: 'review-no-receipt' },
      { kind: 'malformed', unreadCode: 'review-no-receipt' },
    ] as const)('$kind is an unread verdict that is retried once and then read', async ({ kind, unreadCode }) => {
      const current = await startFixture({ committingLane: true, reviewOutages: [kind] });
      expect((await current.start(1)).code).toBe(0);
      const observed = await drivePasses(current, () => false);
      const codes = bareCodes(lastOf(observed).codes);
      expect(current.reviewOutagesServed()).toBe(1);
      // The unread verdict is journalled once, before any review passed.
      expect(codes.filter((code) => code === unreadCode)).toHaveLength(1);
      expect(codes.indexOf(unreadCode)).toBeLessThan(codes.indexOf('review-passed'));
      // One retry on the same seat: the outage plus the brief-check and the code review.
      expect(current.reviewDispatchCount()).toBe(3);
      expect(codes.filter((code) => code === 'review-passed')).toHaveLength(2);
      expect(codes.indexOf('accepted')).toBeGreaterThan(codes.lastIndexOf('review-passed'));
      const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
      expect(run).not.toBeNull();
      expect(run!.parked).toMatchObject({ reason: 'owner-merge' });
    }, TEST_TIMEOUT_MS);

    it.each(['http-429', 'http-5xx'] as const)(
      '%s leaves the seat busy: the run waits and never journals review-passed for it',
      async (kind) => {
        const current = await startFixture({ committingLane: true, reviewOutages: [kind] });
        expect((await current.start(1)).code).toBe(0);
        let waitingSince = -1;
        const observed = await drivePasses(current, (all) => {
          if (waitingSince < 0 && lastOf(all).codes.some((code) => code.startsWith('seat-busy'))) {
            waitingSince = all.length - 1;
          }
          return waitingSince >= 0 && all.length - 1 >= waitingSince + PASSES_AFTER_WAIT;
        });
        expect(current.reviewOutagesServed()).toBe(1);
        expect(waitingSince, 'the busy seat was never journalled').toBeGreaterThanOrEqual(0);
        // When the wait is first journalled nothing past the reviews exists, and no review passed.
        const atWait = bareCodes((observed[waitingSince] as PassObservation).codes);
        expect(atWait).toContain('seat-busy');
        for (const later of ['review-passed', 'accepted', 'pr-opened', 'premerge-success']) {
          expect(atWait, `${later} before the wait`).not.toContain(later);
        }
        // Whatever follows keeps the order: acceptance only after both reviews passed.
        const codes = bareCodes(lastOf(observed).codes);
        if (codes.includes('accepted')) {
          expect(codes.filter((code) => code === 'review-passed')).toHaveLength(2);
          expect(codes.indexOf('accepted')).toBeGreaterThan(codes.lastIndexOf('review-passed'));
        }
        expect(current.reviewDispatchCount()).toBeLessThanOrEqual(3);
      },
      TEST_TIMEOUT_MS,
    );
  });
});
