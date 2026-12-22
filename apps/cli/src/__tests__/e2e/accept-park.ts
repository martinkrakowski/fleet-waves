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
/** The run-driving loop's own wall-clock budget inside the 150 s scenario bound. */
export const DRIVE_BUDGET_MS = 120000;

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
