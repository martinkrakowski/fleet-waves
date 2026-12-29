// What the files that drive a run to its acceptance, park and merge share: budgets, the journal
// readers and the ordered reason-code assertion.

import { promises as fs } from 'node:fs';

import { expect } from 'vitest';

import { type ConductedFixture } from './conducted.js';

export const TEST_TIMEOUT_MS = 150000;
export const HAPPY_PATH_PASS_BUDGET = 12;
// A pause between passes lets the lane end and the forge/review fakes answer
// instead of burning the pass budget on back-to-back waits.
export const PASS_PAUSE_MS = 750;

export interface DriveClock {
  readonly nowMs: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const SYSTEM_DRIVE_CLOCK: DriveClock = {
  nowMs: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface DrivePassesOptions {
  readonly maxPasses: number;
  readonly pauseMs?: number;
  readonly clock?: DriveClock;
  readonly isDone: () => Promise<boolean>;
  readonly runPass: () => Promise<{ readonly code: number }>;
  readonly afterPass?: (passNumber: number) => Promise<void>;
  readonly formatExhausted: (passes: number, elapsedMs: number) => Promise<string> | string;
}

function assertDriveBounds(maxPasses: number, pauseMs: number): void {
  if (!Number.isInteger(maxPasses) || maxPasses < 0) {
    throw new RangeError(`maxPasses must be a non-negative integer, got ${String(maxPasses)}`);
  }
  if (!Number.isFinite(pauseMs) || pauseMs < 0) {
    throw new RangeError(`pauseMs must be a non-negative finite number, got ${String(pauseMs)}`);
  }
}

function elapsedSince(clock: DriveClock, startedAtMs: number): number {
  const rawElapsed = clock.nowMs() - startedAtMs;
  return Number.isFinite(rawElapsed) && rawElapsed >= 0 ? rawElapsed : 0;
}

/** Drive conductor passes until `isDone` holds, bounded by `maxPasses` rather than wall-clock time. */
export async function drivePasses(options: DrivePassesOptions): Promise<number> {
  const {
    maxPasses,
    pauseMs = PASS_PAUSE_MS,
    clock = SYSTEM_DRIVE_CLOCK,
    isDone,
    runPass,
    afterPass,
    formatExhausted,
  } = options;
  assertDriveBounds(maxPasses, pauseMs);
  const startedAtMs = clock.nowMs();
  let passes = 0;
  for (;;) {
    if (await isDone()) {
      return passes;
    }
    if (passes >= maxPasses) {
      throw new Error(await formatExhausted(passes, elapsedSince(clock, startedAtMs)));
    }
    const pass = await runPass();
    if (pass.code !== 0) {
      throw new Error(`conductor pass ${passes + 1} exited with code ${pass.code}`);
    }
    passes += 1;
    await clock.sleep(pauseMs);
    if (afterPass !== undefined) {
      await afterPass(passes);
    }
  }
}

/** The last 600 bytes of the fixture's ocm-run stderr log, for a failure message. */
export async function ocmRunTailOf(current: ConductedFixture): Promise<string> {
  try {
    const text = await fs.readFile(current.ocmRunStderrLog, 'utf8');
    return text.slice(-600).replace(/\n/g, ' | ');
  } catch {
    return '(no ocm-run stderr log)';
  }
}

export function runRecordOf(current: ConductedFixture) {
  return current.runtime.conductor.laneRunRepository.get(current.runId);
}

export function journalOf(current: ConductedFixture) {
  return current.runtime.conductor.laneRunJournal.listForRun(current.runId);
}

/** The journal's result reason codes in record order. */
export async function resultReasonCodesOf(current: ConductedFixture): Promise<readonly string[]> {
  const entries = await journalOf(current);
  return entries
    .filter((entry) => entry.kind === 'result' && entry.reasonCode !== null)
    .map((entry) => entry.reasonCode as string);
}

/** `expected` must appear inside `actual` in order (a subsequence of reason codes). */
export function expectCodesInOrder(rawActual: readonly string[], expected: readonly string[]): void {
  // The gate and the brief-check review are opened in the same pass and run
  // concurrently, so their results land in either order; read a brief-check
  // result that precedes the gate result as if the gate came first.
  const actual: string[] = [];
  let retryPairDropped = false;
  for (let i = 0; i < rawActual.length; i += 1) {
    const code = rawActual[i] as string;
    if (code === 'collected') {
      retryPairDropped = false;
    }
    // Under host load the gate can come back unknown once and be retried; that
    // one adjacent pair, resolved by a passing gate, is noise. Anything else is not.
    if (
      !retryPairDropped &&
      code === 'gate-unknown' &&
      rawActual[i + 1] === 'gate-unknown-retried' &&
      rawActual[i + 2] === 'gate-passed'
    ) {
      retryPairDropped = true;
      i += 1;
      continue;
    }
    actual.push(code);
  }
  for (let i = 1; i + 2 < actual.length; i += 1) {
    if (actual[i - 1] === 'collected' && actual[i] === 'review-passed' && actual[i + 1] === 'gate-passed') {
      actual[i] = 'gate-passed';
      actual[i + 1] = 'review-passed';
    }
  }
  expect(
    actual.filter((code) => code === 'gate-unknown' || code === 'gate-unknown-retried'),
    `unrecognised or excessive gate retry codes in [${actual.join(', ')}]`,
  ).toEqual([]);
  let cursor = 0;
  for (const code of actual) {
    if (cursor < expected.length && code === expected[cursor]) {
      cursor += 1;
    }
  }
  expect(
    cursor,
    `expected the journal reasons [${expected.join(', ')}] in order inside [${actual.join(', ')}]`,
  ).toBe(expected.length);
}
