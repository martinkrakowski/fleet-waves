// Scripted one-shot outages through a conducted run, driven for real over ssh
// to localhost like the other conducted scenarios (this is how the neighbouring
// e2e files work; the fixture runs its own disposable sshd): everything below
// is skipped unless FLEET_E2E_SSH=1. A forge outage answers one of the run's own forge
// reads (see `runForgeReadOf`), a review outage answers one review dispatch;
// every later answer is clean. Each scenario asserts the outage was really
// served, that nothing was journalled as a pass or a merge on the strength of
// the failed answer, and the named outcome. Assertions read reason codes and
// counts only.

import { promises as fs } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import {
  runForgeReadOf,
  startConductedFixture,
  type ConductedFixture,
  type JournalNow,
  type OutageKind,
  type RunForgeRead,
} from './conducted.js';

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
    expect(result.code, 'a conducted pass exited non-zero').toBe(0);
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
   * One forge outage answers the first read of kind `read` that the run makes for its own pull
   * request, which is after the pull request is open and before the run may hand off. The failed
   * answer must be REJECTED, not merely survived: in the pass that served it the run has opened the
   * pull request but journals no `premerge-success` and hands nothing to the merge queue (a clean
   * run does both in one pass), a later read of the same kind follows, and only then does the run
   * journal its one `premerge-success` and its one hand-off. The failed answer is never read as a
   * pass: no pass code appears twice, no merge code appears, and the forge stub sees no merge.
   */
  async function forgeOutageRun(kind: OutageKind, read: RunForgeRead) {
    const current = await startFixture({
      committingLane: true,
      autoMerge: true,
      forgeOutages: [kind],
      forgeOutageRead: read,
    });
    expect((await current.start(1)).code, 'the conductor start exited non-zero').toBe(0);
    const observed = await drivePasses(current, (all) => lastOf(all).enqueueIntents > 0);
    expect(current.forgeOutagesServed()).toBe(1);
    // The order: the failed read, then a read of the same kind that still sees no success and no
    // hand-off (the re-read), then the success, then the hand-off. The forge stub recorded the
    // journal as it was when each read arrived.
    const reads = current.forgeReadCalls();
    const journals = current.forgeReadJournals();
    const failedIndex = reads.findIndex((args) => runForgeReadOf(args) === read);
    expect(failedIndex).toBeGreaterThanOrEqual(0);
    const failedJournal = journals[failedIndex] as JournalNow;
    expect(bareCodes(failedJournal.codes)).not.toContain('premerge-success');
    expect(failedJournal.handedOff).toBe(false);
    const rereadIndex = reads.findIndex((args, index) => index > failedIndex && runForgeReadOf(args) === read);
    expect(rereadIndex, 'no re-read followed the failed read').toBeGreaterThan(failedIndex);
    const reread = journals[rereadIndex] as JournalNow;
    expect(bareCodes(reread.codes), 'the re-read came after the success').not.toContain('premerge-success');
    expect(reread.handedOff, 'the re-read came after the hand-off').toBe(false);
    // Then the walk completes once: every code once, no merge code, one hand-off.
    const codes = bareCodes(lastOf(observed).codes);
    expect(codes.filter((code) => code === 'review-passed')).toHaveLength(2);
    for (const once of ['accepted', 'pr-opened', 'premerge-success']) {
      expect(codes.filter((code) => code === once), `${once} journalled once`).toHaveLength(1);
    }
    expect(codes.some((code) => code === 'merged' || code.startsWith('merge-'))).toBe(false);
    expect(lastOf(observed).enqueueIntents).toBe(1);
    expect(await fs.readFile(current.ghArgvLog, 'utf8')).not.toContain('pr merge');
    for (const code of CLEAN_WALK) {
      expect(codes, `missing ${code}`).toContain(code);
    }
  }

  it('a forge read outage never journals a pass and the run fails closed', async () => {
    await forgeOutageRun('timeout', 'checks');
  }, TEST_TIMEOUT_MS);

  describe('a forge 429 or 5xx outage never journals a pass and the run waits or parks with a named reason', () => {
    it.each(['http-429', 'http-5xx'] as const)('%s', async (kind) => {
      await forgeOutageRun(kind, 'checks');
    }, TEST_TIMEOUT_MS);
  });

  describe('the same holds for each of the run\'s other pull request reads', () => {
    it.each(['view', 'status', 'threads'] as const)('an outage on the %s read is rejected and re-read', async (read) => {
      await forgeOutageRun('http-5xx', read);
    }, TEST_TIMEOUT_MS);
  });

  it('a malformed forge answer is read as unknown and never as a pass', async () => {
    await forgeOutageRun('malformed', 'checks');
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
      '%s leaves the seat busy: the run waits, and a review passes only after that wait is journalled',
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
        // In every observation, and so in the final journal, a passed review comes after the
        // wait and never before it (the run may recover later; it may not pass the unread verdict).
        for (const entry of observed) {
          const seen = bareCodes(entry.codes);
          if (seen.includes('review-passed')) {
            expect(seen.indexOf('seat-busy'), `pass ${entry.pass}: review-passed with no earlier wait`).toBeGreaterThanOrEqual(0);
            expect(seen.indexOf('seat-busy')).toBeLessThan(seen.indexOf('review-passed'));
          }
          if (seen.includes('accepted')) {
            expect(seen.filter((code) => code === 'review-passed')).toHaveLength(2);
          }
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
