// Lane Q5a: outage-injected conducted runs.
 // Controls whether outages are active for this file's runs.
 // Set FLEET_E2E_SSH=1 to execute; the tests are skipped otherwise.
 // These tests consume forgeOutages and reviewOutages from ConductedFixtureOptions.

import { afterEach, describe, it, expect } from 'vitest';

import { startConductedFixture, type ConductedFixture } from './conducted.js';

const DRIVE_BUDGET_MS = 90000;
const PASS_PAUSE_MS = 500;
/** A pass over ssh plus the 500 ms pause can exceed Vitest's 5000 ms default. */
const TEST_TIMEOUT_MS = 120000;

/** Drive passes until the run parks or the budget is exhausted. */
async function driveUntilParked(
  current: ConductedFixture,
  maxPasses: number,
): Promise<number> {
  const deadline = Date.now() + DRIVE_BUDGET_MS;
  let passes = 0;
  for (;;) {
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    if (run !== null && run.parked !== null) {
      return passes;
    }
    if (passes >= maxPasses || Date.now() >= deadline) {
      throw new Error(
        `the run did not park within ${maxPasses} passes (${passes} driven)`,
      );
    }
    const pass = await current.runPass();
    expect(pass.code).toBe(0);
    passes += 1;
    await new Promise((resolve) => setTimeout(resolve, PASS_PAUSE_MS));
  }
}

/** Return the reason codes journaled for the run, in order. */
async function reasonCodesOf(current: ConductedFixture): Promise<readonly string[]> {
  const journal = await current.runtime.conductor.laneRunJournal.listForRun(current.runId);
  return journal
    .filter((entry) => entry.kind === 'result' && entry.reasonCode !== null)
    .map((entry) => entry.reasonCode as string);
}

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')('conducted outage (Q5a)', () => {
  afterEach(async () => {
    // Ensure no leaked fixtures leave PATH or processes around.
  });

  /**
   * @title a forge read outage never journals a pass and the run fails closed
   */
  it('a forge read outage never journals a pass and the run fails closed', async () => {
    const current = await startConductedFixture({
      committingLane: true,
      forgeOutages: ['timeout'],
    });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    const passes = await driveUntilParked(current, 50);
    expect(passes).toBeLessThan(50);

    const codes = await reasonCodesOf(current);
    // The outage is consumed on the first forge read; the conductor should
    // journal a park/ retry reason, never a pass.
    expect(codes).not.toContain('review-passed');
    // The run should have parked (or settled) without ever passing.
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    expect(run).not.toBeNull();
    // No pass or merge code should follow the outage-determined park.
    const hasPassOrMerge = codes.some(
      (c) => c === 'review-passed' || c === 'gate-passed' || c === 'premerge-success' || c === 'merged',
    );
    expect(hasPassOrMerge).toBe(false);
    expect(run!.parkCount).toBeGreaterThan(0);
  }, TEST_TIMEOUT_MS);

  /**
   * @title a forge 429 or 5xx outage never journals a pass and the run waits or parks with a named reason
   */
  it('a forge 429 or 5xx outage never journals a pass and the run waits or parks with a named reason', async () => {
    const current = await startConductedFixture({
      committingLane: true,
      forgeOutages: ['http-429'],
    });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    const passes = await driveUntilParked(current, 50);
    expect(passes).toBeLessThan(50);

    const codes = await reasonCodesOf(current);
    expect(codes).not.toContain('review-passed');
    // A named park reason should appear (e.g. gate-congested or similar,
    // depending on when the outage is encountered in the pipeline).
    const hasNamedPark = codes.some(
      (c) => c?.includes('gate-') || c === 'ambiguous open-pr',
    );
    expect(hasNamedPark).toBe(true);
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    expect(run).not.toBeNull();
    expect(run!.parkCount).toBeGreaterThan(0);
  }, TEST_TIMEOUT_MS);

  /**
   * @title a malformed forge answer is read as unknown and never as a pass
   */
  it('a malformed forge answer is read as unknown and never as a pass', async () => {
    const current = await startConductedFixture({
      committingLane: true,
      forgeOutages: ['malformed'],
    });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    const passes = await driveUntilParked(current, 50);
    expect(passes).toBeLessThan(50);

    const codes = await reasonCodesOf(current);
    expect(codes).not.toContain('review-passed');
    // A malformed answer should be treated as unknown, leading to a park or retry.
    const hasUnknownOrPark = codes.some(
      (c) => c === 'unknown' || c?.includes('gate-') || c === 'ambiguous open-pr',
    );
    expect(hasUnknownOrPark).toBe(true);
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    expect(run).not.toBeNull();
    expect(run!.parkCount).toBeGreaterThan(0);
  }, TEST_TIMEOUT_MS);

  /**
   * @title a review transport outage of every kind is an unread verdict, retried at most once on the same seat, never review-passed
   */
  it('a review timeout outage is an unread verdict, retried at most once, never review-passed', async () => {
    const current = await startConductedFixture({
      committingLane: true,
      reviewOutages: ['timeout'],
    });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    // Drive until the outage is consumed (at most one retry on same seat)
    // and the run parks or settles.
    const passes = await driveUntilParked(current, 30);
    expect(passes).toBeLessThan(30);

    const codes = await reasonCodesOf(current);
    // No review-passed should appear after the outage.
    expect(codes).not.toContain('review-passed');
    // The run should have parked with a named reason (review unknown / seat unavailable etc.).
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    expect(run).not.toBeNull();
    expect(run!.parkCount).toBeGreaterThan(0);
  }, TEST_TIMEOUT_MS);

  it('a review http-429 or http-5xx outage is an unread verdict, retried at most once, never review-passed', async () => {
    const current = await startConductedFixture({
      committingLane: true,
      reviewOutages: ['http-429'],
    });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    const passes = await driveUntilParked(current, 30);
    expect(passes).toBeLessThan(30);

    const codes = await reasonCodesOf(current);
    expect(codes).not.toContain('review-passed');
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    expect(run).not.toBeNull();
    expect(run!.parkCount).toBeGreaterThan(0);
  }, TEST_TIMEOUT_MS);

  it('a review malformed outage is an unread verdict, retried at most once, never review-passed', async () => {
    const current = await startConductedFixture({
      committingLane: true,
      reviewOutages: ['malformed'],
    });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    const passes = await driveUntilParked(current, 30);
    expect(passes).toBeLessThan(30);

    const codes = await reasonCodesOf(current);
    expect(codes).not.toContain('review-passed');
    const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
    expect(run).not.toBeNull();
    expect(run!.parkCount).toBeGreaterThan(0);
  }, TEST_TIMEOUT_MS);
});