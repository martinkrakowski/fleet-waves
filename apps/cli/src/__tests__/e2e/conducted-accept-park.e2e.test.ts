// Lane Q1c: scenarios 4-5 of the production-quality plan §4.1, driven for
// real over ssh to localhost. Everything below is skipped unless
// FLEET_E2E_SSH=1; with it a conducted run walks the post-dispatch pipeline
// — collect, gate, brief-check, code-review, accept, open-PR, CI — through
// the real `bin/ocm-run`, the fixture's fake opencode server and a fake lane
// that commits and ends. Every scenario is bounded to 150 s and every fixture
// is stopped (which also restores any fix-placement chmod and PATH) even on
// failure.

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startConductedFixture, type ConductedFixture } from './conducted.js';

const TEST_TIMEOUT_MS = 150000;
const HAPPY_PATH_PASS_BUDGET = 12;
// The same budget as the happy path: the lane's session stays active for the fake
// client's busy window, so the early passes only wait.
const TERMINATION_PASS_BUDGET = 12;
// A pause between passes lets the lane end and the forge/review fakes answer
// instead of burning the pass budget on back-to-back waits.
const PASS_PAUSE_MS = 750;
/** The run-driving loop's own wall-clock budget inside the 150 s scenario bound. */
const DRIVE_BUDGET_MS = 120000;

const liveFixtures = new Set<ConductedFixture>();

async function startFixture(options?: Parameters<typeof startConductedFixture>[0]) {
  const current = await startConductedFixture(options);
  liveFixtures.add(current);
  return current;
}

afterEach(async () => {
  // LIFO: a later fixture stacked its PATH entries on top of an earlier one;
  // each stop is isolated so one failure never skips another fixture's cleanup.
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

/** The last 600 bytes of the fixture's ocm-run stderr log, for a failure message. */
async function ocmRunTailOf(current: ConductedFixture): Promise<string> {
  try {
    const text = await fs.readFile(current.ocmRunStderrLog, 'utf8');
    return text.slice(-600).replace(/\n/g, ' | ');
  } catch {
    return '(no ocm-run stderr log)';
  }
}

function runRecordOf(current: ConductedFixture) {
  return current.runtime.conductor.laneRunRepository.get(current.runId);
}

function journalOf(current: ConductedFixture) {
  return current.runtime.conductor.laneRunJournal.listForRun(current.runId);
}

/** The journal's result reason codes in record order. */
async function resultReasonCodesOf(current: ConductedFixture): Promise<readonly string[]> {
  const entries = await journalOf(current);
  return entries
    .filter((entry) => entry.kind === 'result' && entry.reasonCode !== null)
    .map((entry) => entry.reasonCode as string);
}

/** `expected` must appear inside `actual` in order (a subsequence of reason codes). */
function expectCodesInOrder(rawActual: readonly string[], expected: readonly string[]): void {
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

function git(args: readonly string[], cwd: string): string {
  return String(execFileSync('git', [...args], { cwd, encoding: 'utf8', timeout: 20000 })).trim();
}

/**
 * Drive live passes until the run parks (or the budget runs out), recording
 * the acceptance receipts once the journal shows `collected`. Answers the
 * number of passes driven.
 */
async function driveUntilParked(current: ConductedFixture, maxPasses: number): Promise<number> {
  const deadline = Date.now() + DRIVE_BUDGET_MS;
  let receiptsRecorded = false;
  let passes = 0;
  for (;;) {
    const run = await runRecordOf(current);
    if (run !== null && run.parked !== null) {
      return passes;
    }
    if (passes >= maxPasses || Date.now() >= deadline) {
      throw new Error(
        `the run did not park within ${maxPasses} passes (${passes} driven, ocm-run: ${await ocmRunTailOf(current)}; journal: ` +
        `${(await resultReasonCodesOf(current)).join(',')})`,
      );
    }
    const pass = await current.runPass();
    expect(pass.code).toBe(0);
    passes += 1;
    await new Promise((resolve) => setTimeout(resolve, PASS_PAUSE_MS));
    const entries = await journalOf(current);
    if (
      !receiptsRecorded &&
      entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'collected')
    ) {
      receiptsRecorded = await current.recordAcceptanceReceipts();
    }
  }
}


/**
 * Drive live passes until `done()` holds (or the budget runs out), recording the
 * acceptance receipts once the journal shows `collected`. Answers the passes driven.
 */
async function driveUntil(
  current: ConductedFixture,
  maxPasses: number,
  what: string,
  done: () => Promise<boolean>,
): Promise<number> {
  const deadline = Date.now() + DRIVE_BUDGET_MS;
  let receiptsRecorded = false;
  let passes = 0;
  for (;;) {
    if (await done()) {
      return passes;
    }
    if (passes >= maxPasses || Date.now() >= deadline) {
      throw new Error(
        `${what} did not happen within ${maxPasses} passes (${passes} driven, ocm-run: ${await ocmRunTailOf(current)}; journal: ` +
        `${(await resultReasonCodesOf(current)).join(',')})`,
      );
    }
    const pass = await current.runPass();
    expect(pass.code).toBe(0);
    passes += 1;
    await new Promise((resolve) => setTimeout(resolve, PASS_PAUSE_MS));
    const entries = await journalOf(current);
    if (
      !receiptsRecorded &&
      entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'collected')
    ) {
      receiptsRecorded = await current.recordAcceptanceReceipts();
    }
  }
}

/** True once the run has journalled its merge-enqueue intent (the hand-off to the queue). */
async function enqueueIntentOf(current: ConductedFixture) {
  const entries = await journalOf(current);
  return entries.find((entry) => entry.kind === 'intent' && entry.key !== null && entry.key.includes('/merge-enqueue@')) ?? null;
}

async function conductStatesOf(current: ConductedFixture): Promise<readonly string[]> {
  const entries = await journalOf(current);
  return entries.filter((entry) => entry.kind === 'conduct').map((entry) => entry.state as string);
}

async function queueEntriesOf(current: ConductedFixture) {
  const deadlineIso = new Date(Date.now() + 60_000).toISOString();
  return current.runtime.execution.mergeQueueRepository.listMergeEntries({ deadlineIso });
}

describe('expectCodesInOrder', () => {
  const expected = ['collected', 'gate-passed', 'review-passed', 'review-passed'];

  it('accepts one gate retry pair resolved by a passing gate after a brief-check result', () => {
    expect(() =>
      expectCodesInOrder(
        ['collected', 'review-passed', 'gate-unknown', 'gate-unknown-retried', 'gate-passed', 'review-passed'],
        expected,
      ),
    ).not.toThrow();
  });

  it('accepts one gate retry pair resolved by a passing gate before the reviews', () => {
    expect(() =>
      expectCodesInOrder(
        ['collected', 'gate-unknown', 'gate-unknown-retried', 'gate-passed', 'review-passed', 'review-passed'],
        expected,
      ),
    ).not.toThrow();
  });

  it('refuses a lone gate-unknown', () => {
    expect(() =>
      expectCodesInOrder(['collected', 'gate-unknown', 'gate-passed', 'review-passed', 'review-passed'], expected),
    ).toThrow();
  });

  it('refuses two retry pairs after one collected', () => {
    expect(() =>
      expectCodesInOrder(
        [
          'collected',
          'gate-unknown',
          'gate-unknown-retried',
          'gate-unknown',
          'gate-unknown-retried',
          'gate-passed',
          'review-passed',
          'review-passed',
        ],
        expected,
      ),
    ).toThrow();
  });

  it('refuses a retry pair that is not immediately followed by gate-passed', () => {
    expect(() =>
      expectCodesInOrder(
        ['collected', 'gate-unknown', 'gate-unknown-retried', 'review-passed', 'gate-passed', 'review-passed'],
        expected,
      ),
    ).toThrow();
  });

  it('refuses a missing review-passed', () => {
    expect(() =>
      expectCodesInOrder(['collected', 'gate-unknown', 'gate-unknown-retried', 'gate-passed', 'review-passed'], expected),
    ).toThrow();
  });
});

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')('conducted accept + park over ssh (Q1c)', () => {
  it('scenario 5: a conducted run reaches the owner-merge park through gate, reviews, acceptance and open-PR', async () => {
    const current = await startFixture({ committingLane: true });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    await driveUntilParked(current, HAPPY_PATH_PASS_BUDGET);

    // The whole post-dispatch walk journalled its reason codes in order.
    expectCodesInOrder(await resultReasonCodesOf(current), [
      'dispatch-started',
      'collected',
      'gate-passed',
      'review-passed',
      'review-passed',
      'accepted',
      'pr-opened',
      'premerge-success',
    ]);

    // The lane's commit: exactly one, on the run's branch, inside the owned package.
    const worktrees = readdirSync(current.worktreeRoot).filter((name) => /^[0-9a-f]{32}$/.test(name));
    expect(worktrees).toHaveLength(1);
    const worktreePath = path.join(current.worktreeRoot, worktrees[0]);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath);
    expect(branch).toBe(`fleet/${current.runId}`);
    const commits = git(['rev-list', `${current.baseCommit}..HEAD`], worktreePath)
      .split('\n')
      .filter((line) => line.length > 0);
    expect(commits).toHaveLength(1);
    const changed = git(['diff', '--name-only', current.baseCommit, 'HEAD'], worktreePath)
      .split('\n')
      .filter((line) => line.length > 0);
    expect(changed).toEqual(['packages/example/README.md']);

    // The run parked for the owner's merge, with the stub PR's number.
    const run = await runRecordOf(current);
    expect(run).not.toBeNull();
    expect(run!.prNumber).toBe(7);
    expect(run!.parked).toMatchObject({
      reason: 'owner-merge',
      qualifier: null,
      parkedFrom: 'merging',
    });
    expect(run!.parkCount).toBe(1);

    // The `gh` stub saw exactly two calls: the PR create for the run's
    // branch, then the KS7a-2 premerge commit-status post on the worktree
    // head — and no merge. Scenario 5 is a Tier 1 run, and the brief's tier
    // rule releases Tier 1's merging hold even with no pre-merge receipt, so
    // the single post is already terminal: `success` with the fixed Tier 1
    // description (no `pending` phase exists for Tier 1).
    const head = git(['rev-parse', 'HEAD'], worktreePath);
    const ghLines = (await fs.readFile(current.ghArgvLog, 'utf8'))
      .split('\n')
      .filter((line) => line.length > 0);
    expect(ghLines).toHaveLength(2);

    expect(ghLines[0]).toContain('pr create');
    expect(ghLines[0]).toContain(`--head fleet/${current.runId}`);
    expect(ghLines[0]).not.toContain('merge');

    const statusLine = ghLines[1]!;
    expect(statusLine).toContain('-X POST');
    expect(statusLine).toContain(`repos/example-owner/example-repo/statuses/${head}`);
    expect(statusLine).toContain('-f state=success');
    expect(statusLine).toContain('-f context=premerge');
    expect(statusLine).toContain('-f description=not required for tier 1');

    // A later status read of that head reports the posted `premerge` success.
    const statusRead = execFileSync(
      'gh',
      ['api', `repos/example-owner/example-repo/commits/${head}/status`],
      {
        env: { ...process.env, PATH: `${current.ghPathBin}:${process.env.PATH ?? ''}` },
        encoding: 'utf8',
        timeout: 20000,
      },
    );
    const reported = JSON.parse(statusRead) as {
      statuses: Array<{ state: string; context: string }>;
    };
    expect(reported.statuses).toHaveLength(1);
    expect(reported.statuses[0]).toMatchObject({ state: 'success', context: 'premerge' });

    // The park raised one attention item and asked one keyed owner question.
    const attention = await current.runtime.coordination.attentionItemRepository.list({
      projectId: 'project-example-1',
    });
    expect(attention).toHaveLength(1);
    const questions = await current.runtime.coordination.ownerQuestionRepository.list();
    expect(questions).toHaveLength(1);

    // The fake lane's session ended by itself, interrupted at most once.
    const stateResponse = await fetch(`${current.fakeOpencodeUrl}/__state`);
    const state = (await stateResponse.json()) as {
      sessions: Record<string, string>;
      interrupts: string[];
    };
    expect(Object.values(state.sessions)).toEqual(['ended']);
    expect(state.interrupts.length).toBeLessThanOrEqual(1);
  }, TEST_TIMEOUT_MS);

  it('scenario 6 (KS7b): with auto-merge on, a run enqueues its PR on the merge queue, waits there and reaches merged once the queue merges it', async () => {
    const current = await startFixture({ committingLane: true, autoMerge: true });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    await driveUntil(current, HAPPY_PATH_PASS_BUDGET, 'the merge hand-off', async () => (await enqueueIntentOf(current)) !== null);

    // The run handed its PR to the queue and is waiting there: one queued entry,
    // the run's own, with no merge result journalled and no merge call on the forge.
    const intent = (await enqueueIntentOf(current))!;
    const entries = await queueEntriesOf(current);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      state: 'queued',
      pullRequest: 7,
      runId: current.runId,
      enqueuedBy: 'conductor',
      repository: { owner: 'example-owner', repo: 'example-repo' },
      entryId: intent.mintedId,
    });
    for (let waited = 0; waited < 2; waited += 1) {
      const pass = await current.runPass();
      expect(pass.code).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, PASS_PAUSE_MS));
    }
    expect(await queueEntriesOf(current)).toHaveLength(1);
    expect((await runRecordOf(current))!.parked).toBeNull();
    expect(await conductStatesOf(current)).not.toContain('merged');
    expect(
      (await journalOf(current)).filter((entry) => entry.kind === 'result' && entry.key === intent.key),
    ).toEqual([]);
    const ghBefore = await fs.readFile(current.ghArgvLog, 'utf8');
    expect(ghBefore).not.toContain('pr merge');

    // The daemon's merge pass merges the entry. The run reads the queue's answer and
    // journals it, but the forge still reads the PR open: the run waits, never merged.
    await current.settleQueueEntry({ state: 'merged' });
    await driveUntil(current, HAPPY_PATH_PASS_BUDGET, 'the queue answer being journalled', async () =>
      (await resultReasonCodesOf(current)).includes('merged'),
    );
    for (let waited = 0; waited < 2; waited += 1) {
      const pass = await current.runPass();
      expect(pass.code).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, PASS_PAUSE_MS));
    }
    expect(await conductStatesOf(current)).not.toContain('merged');
    // The forge then reads the PR merged and the run ends.
    await current.markPullRequestMerged();
    await driveUntil(current, HAPPY_PATH_PASS_BUDGET, 'the run reaching merged', async () =>
      (await conductStatesOf(current)).includes('merged'),
    );
    expectCodesInOrder(await resultReasonCodesOf(current), [
      'dispatch-started', 'collected', 'gate-passed', 'review-passed', 'review-passed', 'accepted', 'pr-opened', 'premerge-success', 'merged',
    ]);
    const run = await runRecordOf(current);
    expect(run!.parked).toBeNull();
    expect((await fs.readFile(current.ghArgvLog, 'utf8'))).not.toContain('pr merge');
  }, TEST_TIMEOUT_MS);

  it('scenario 7 (KS7b): a queue drop for a conflict with a round left sends the run to fixing', async () => {
    const current = await startFixture({ committingLane: true, autoMerge: true });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    await driveUntil(current, HAPPY_PATH_PASS_BUDGET, 'the merge hand-off', async () => (await enqueueIntentOf(current)) !== null);
    await current.settleQueueEntry({ state: 'dropped', reason: 'conflict' });
    await driveUntil(current, HAPPY_PATH_PASS_BUDGET, 'the run entering fixing', async () =>
      (await conductStatesOf(current)).includes('fixing'),
    );

    const journal = await journalOf(current);
    const dropped = journal.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'merge-dropped');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ outcome: 'completed', detail: 'conflict' });
    expect(await conductStatesOf(current)).not.toContain('merged');
    // The fix round is the run's own business from here: this fixture's reviews passed, so there
    // are no findings to hand over and the fix prepare itself may refuse (KF-9, scenario 4). Any
    // park therefore comes from `fixing`, never from the merge.
    const parked = (await runRecordOf(current))!.parked;
    if (parked !== null) {
      expect(parked.parkedFrom).toBe('fixing');
    }
  }, TEST_TIMEOUT_MS);

  it('scenario 4: a refused fix-prepare parks the run within two passes (KF-9)', async () => {
    const current = await startFixture({ committingLane: true, reviewVerdicts: ['PASS', 'FAIL'] });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    // Drive passes until parked; once the attempt is collected, break
    // the fix brief's placement (chmod 0444 on the worktree's brief) so the
    // fix round's `tee` fails on the host.
    const deadline = Date.now() + DRIVE_BUDGET_MS;
    let placementFailed = false;
    let reviewFailedPass: number | null = null;
    let passes = 0;
    for (;;) {
      const run = await runRecordOf(current);
      if (run !== null && run.parked !== null) {
        break;
      }
      if (passes >= TERMINATION_PASS_BUDGET || Date.now() >= deadline) {
        throw new Error(
          `the refused fix-prepare did not park within ${TERMINATION_PASS_BUDGET} passes (ocm-run: ${await ocmRunTailOf(current)}) ` +
          `(${passes} driven, journal: ${(await resultReasonCodesOf(current)).join(',')})`,
        );
      }
      const pass = await current.runPass();
      expect(pass.code).toBe(0);
      passes += 1;
      await new Promise((resolve) => setTimeout(resolve, PASS_PAUSE_MS));
      const codes = await resultReasonCodesOf(current);
      // The attempt's brief is already placed once it is collected, and the gate (now detached) can
      // finish in the same pass as the reviews and the fix prepare, so waiting for `review-passed` could
      // arrive after the fix prepare. Break the placement as soon as the collection exists.
      if (!placementFailed && (codes.includes('collected') || codes.includes('review-passed'))) {
        await current.makeFixPlacementFail();
        placementFailed = true;
      }
      if (reviewFailedPass === null && codes.includes('review-failed')) {
        reviewFailedPass = passes;
      }
    }
    const parkPass = passes;

    // The journal: review-failed, then exactly one prepare-refused under a
    // round-1 prepare key, then the spent-key park.
    const entries = await journalOf(current);
    const reviewFailedIndex = entries.findIndex((entry) => entry.kind === 'result' && entry.reasonCode === 'review-failed');
    expect(reviewFailedIndex).toBeGreaterThanOrEqual(0);
    const prepareRefusalIndexes = entries
      .map((entry, index) => ({ entry, index }))
      .filter(
        ({ entry }) =>
          entry.kind === 'result' &&
          entry.reasonCode === 'prepare-refused' &&
          entry.key !== null &&
          entry.key.startsWith(`${current.runId}/r1/prepare/`),
      )
      .map(({ index }) => index);
    expect(prepareRefusalIndexes).toHaveLength(1);
    const parkedConductIndex = entries.findIndex((entry) => entry.kind === 'conduct' && entry.state === 'parked');
    // In order: the failed review, then the one refused fix-prepare, then the park.
    expect(reviewFailedIndex).toBeLessThan(prepareRefusalIndexes[0]!);
    expect(prepareRefusalIndexes[0]!).toBeLessThan(parkedConductIndex);

    const run = await runRecordOf(current);
    expect(run).not.toBeNull();
    expect(run!.parked).toMatchObject({ reason: 'step-refused', qualifier: 'prepare' });
    expect(run!.parkCount).toBe(1);

    // A `parked` conduct entry was journalled.
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.state === 'parked')).toBe(true);

    // The park raised one attention item (no owner question for step-refused).
    const attention = await current.runtime.coordination.attentionItemRepository.list({
      projectId: 'project-example-1',
    });
    expect(attention).toHaveLength(1);

    // No identical intent was re-sent and no duplicate-key refusal appeared.
    const intentKeys = entries
      .filter((entry) => entry.kind === 'intent' && entry.key !== null)
      .map((entry) => entry.key as string);
    expect(new Set(intentKeys).size).toBe(intentKeys.length);
    expect(codesOf(entries).includes('duplicate-key')).toBe(false);

    // From the review-failed journal entry to the park: at most two passes.
    expect(reviewFailedPass).not.toBeNull();
    expect(parkPass - (reviewFailedPass as number)).toBeLessThanOrEqual(2);
  }, TEST_TIMEOUT_MS);

  it('scenario 8 (GUX1b): two concurrent fixtures keep private gate job roots and both reach the owner-merge park', async () => {
    const [first, second] = await Promise.all([
      startFixture({ committingLane: true }),
      startFixture({ committingLane: true }),
    ]);

    expect(first.gateJobsRoot).not.toBe(second.gateJobsRoot);
    for (const fixture of [first, second]) {
      const relative = path.relative(fixture.dir, fixture.gateJobsRoot);
      expect(relative.length).toBeGreaterThan(0);
      expect(relative.startsWith('..') || path.isAbsolute(relative)).toBe(false);
    }

    const starts = await Promise.all([first.start(1), second.start(1)]);
    expect(starts.map((result) => result.code)).toEqual([0, 0]);

    await Promise.all([
      driveUntilParked(first, HAPPY_PATH_PASS_BUDGET),
      driveUntilParked(second, HAPPY_PATH_PASS_BUDGET),
    ]);

    for (const fixture of [first, second]) {
      expectCodesInOrder(await resultReasonCodesOf(fixture), [
        'dispatch-started',
        'collected',
        'gate-passed',
        'review-passed',
        'review-passed',
        'accepted',
        'pr-opened',
        'premerge-success',
      ]);
      const run = await runRecordOf(fixture);
      expect(run).not.toBeNull();
      expect(run!.parked).toMatchObject({ reason: 'owner-merge' });
    }

    await first.stop();
    await expect(fs.access(first.dir)).rejects.toThrow();
    await expect(fs.access(first.gateJobsRoot)).rejects.toThrow();
    await expect(fs.access(second.gateJobsRoot)).resolves.toBeUndefined();
  }, TEST_TIMEOUT_MS);
});

/** Every result reason code of one journal, in record order. */
function codesOf(entries: readonly { kind: string; reasonCode: string | null }[]): string[] {
  return entries
    .filter((entry) => entry.kind === 'result' && entry.reasonCode !== null)
    .map((entry) => entry.reasonCode as string);
}
