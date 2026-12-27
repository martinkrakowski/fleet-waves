// What the outage e2e files share: the pass driver and the forge outage scenario. The scenarios are spread over conducted-outage-*.e2e.test.ts because vitest runs files,
// not tests, in parallel, and each scenario mostly waits for the run's own spacing.

import { promises as fs } from 'node:fs';

import { expect } from 'vitest';

import {
  runForgeReadOf,
  type ConductedFixture,
  type JournalNow,
  type OutageKind,
  type RunForgeRead,
} from './conducted.js';
import { startFixture } from './live-fixtures.js';

/**
 * The time of one scenario, all of it here: the setup (fixture and start), the driving, and the stop of a pass that is
 * still running when the driving time is over add up to less than the test's own limit, so a scenario that never
 * settles fails with its own message and not with the runner's. Time is the only budget: a pass with nothing to do
 * takes about a second, so a count of passes would run out while a slow host is still working on the lane.
 */
export const TEST_TIMEOUT_MS = 150000;
const SETUP_ALLOWANCE_MS = 25000;
const PASS_STOP_ALLOWANCE_MS = 5000;
const SPARE_MS = 5000;
const DRIVE_BUDGET_MS = TEST_TIMEOUT_MS - SETUP_ALLOWANCE_MS - PASS_STOP_ALLOWANCE_MS - SPARE_MS;
const PASS_PAUSE_MS = 750;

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
export function bareCodes(codes: readonly string[]): readonly string[] {
  return codes.map((code) => code.split(':')[0] as string);
}

export interface PassObservation {
  readonly pass: number;
  readonly codes: readonly string[];
  readonly enqueueIntents: number;
  readonly forgeOutagesServed: number;
  readonly reviewOutagesServed: number;
}

/** The pass's result, or null when it has not ended `PASS_STOP_ALLOWANCE_MS` after the time it was given. */
async function passWithin(current: ConductedFixture, limitMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), limitMs + PASS_STOP_ALLOWANCE_MS);
  });
  try {
    return await Promise.race([current.runPass([], limitMs), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drive passes (recording the acceptance receipts once the journal shows
 * `collected`) until `settled` holds for an observation or the run parks.
 * Answers every pass's observation. Running out of time is always a failure,
 * named after `scenario`: a scenario that may end while its run still waits
 * says so in its own `settled`.
 */
export async function drivePasses(
  current: ConductedFixture,
  scenario: string,
  settled: (observed: readonly PassObservation[]) => boolean,
): Promise<readonly PassObservation[]> {
  const deadline = Date.now() + DRIVE_BUDGET_MS;
  const observed: PassObservation[] = [];
  let receiptsRecorded = false;
  for (let pass = 0; Date.now() < deadline; pass += 1) {
    const result = await passWithin(current, deadline - Date.now());
    // A pass that was stopped at the deadline is reported below, whatever it answered.
    if (result === null || (result.code !== 0 && Date.now() >= deadline)) {
      break;
    }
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
      return observed;
    }
  }
  const last = observed.at(-1);
  throw new Error(
    `${scenario}: the run neither settled nor parked within ${DRIVE_BUDGET_MS} ms; ${observed.length} passes, ` +
      `outages served: forge ${current.forgeOutagesServed()}, review ${current.reviewOutagesServed()}; ` +
      `codes: ${last === undefined || last.codes.length === 0 ? 'none' : last.codes.join(' ')}`,
  );
}

export function lastOf<T>(items: readonly T[]): T {
  return items[items.length - 1] as T;
}

/** The two reviews and the acceptance that follow them, in the journal's order. */
const CLEAN_WALK = ['dispatch-started', 'collected', 'gate-passed', 'review-passed', 'review-passed', 'accepted', 'pr-opened'];

/**
 * One forge outage answers the first read of kind `read` that the run makes for its own pull
 * request, which is after the pull request is open and before the run may hand off. The failed
 * answer must be REJECTED, not merely survived: in the pass that served it the run has opened the
 * pull request but journals no `premerge-success` and hands nothing to the merge queue (a clean
 * run does both in one pass), a later read of the same kind follows, and only then does the run
 * journal its one `premerge-success` and its one hand-off. The failed answer is never read as a
 * pass: no pass code appears twice, no merge code appears, and the forge stub sees no merge.
 */
export async function forgeOutageRun(kind: OutageKind, read: RunForgeRead): Promise<void> {
  const current = await startFixture({
    committingLane: true,
    autoMerge: true,
    forgeOutages: [kind],
    forgeOutageRead: read,
  });
  expect((await current.start(1)).code, 'the conductor start exited non-zero').toBe(0);
  const observed = await drivePasses(current, `${kind} on the ${read} read`, (all) => lastOf(all).enqueueIntents > 0);
  const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
  expect(
    current.forgeOutagesServed(),
    `the ${read} read was never served; ${observed.length} passes, parked ${JSON.stringify(run?.parked ?? null)}, codes ${lastOf(observed).codes.join(' ')}`,
  ).toBe(1);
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
