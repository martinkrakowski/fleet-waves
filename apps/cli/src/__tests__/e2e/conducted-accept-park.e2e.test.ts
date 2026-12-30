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

import { describe, expect, it } from 'vitest';

import {
  drivePasses,
  expectCodesInOrder,
  HAPPY_PATH_PASS_BUDGET,
  journalOf,
  ocmRunTailOf,
  resultReasonCodesOf,
  runRecordOf,
  SYSTEM_DRIVE_CLOCK,
  TEST_TIMEOUT_MS,
  type DriveClock,
} from './accept-park.js';
import { type ConductedFixture } from './conducted.js';
import { startFixture, stopFixturesAfterEach } from './live-fixtures.js';

// The same budget as the happy path: the lane's session stays active for the fake
// client's busy window, so the early passes only wait.
const TERMINATION_PASS_BUDGET = 12;

stopFixturesAfterEach();

function git(args: readonly string[], cwd: string): string {
  return String(execFileSync('git', [...args], { cwd, encoding: 'utf8', timeout: 20000 })).trim();
}

/**
 * Drive live passes until the run parks (or the pass cap is reached), recording
 * the acceptance receipts once the journal shows `collected`. Answers the
 * number of passes driven.
 */
async function driveUntilParked(
  current: ConductedFixture,
  maxPasses: number,
  clock: DriveClock = SYSTEM_DRIVE_CLOCK,
): Promise<number> {
  let receiptsRecorded = false;
  return drivePasses({
    maxPasses,
    clock,
    isDone: async () => {
      const run = await runRecordOf(current);
      return run !== null && run.parked !== null;
    },
    runPass: () => current.runPass(),
    afterPass: async () => {
      const entries = await journalOf(current);
      if (
        !receiptsRecorded &&
        entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'collected')
      ) {
        receiptsRecorded = await current.recordAcceptanceReceipts();
      }
    },
    formatExhausted: async (passes) =>
      `the run did not park within ${maxPasses} passes (${passes} driven, ocm-run: ${await ocmRunTailOf(current)}; journal: ` +
      `${(await resultReasonCodesOf(current)).join(',')})`,
  });
}

function fakeDriveClock() {
  let now = 0;
  const sleeps: number[] = [];
  const clock: DriveClock = {
    nowMs: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  };
  return { clock, sleeps };
}

describe('drivePasses', () => {
  it('stops as soon as isDone holds without exceeding maxPasses and sleeps once per pass', async () => {
    const { clock, sleeps } = fakeDriveClock();
    const afterPass: number[] = [];
    let passes = 0;
    let done = false;
    const driven = await drivePasses({
      maxPasses: 5,
      pauseMs: 25,
      clock,
      isDone: async () => done,
      runPass: async () => {
        passes += 1;
        if (passes === 2) {
          done = true;
        }
        return { code: 0 };
      },
      afterPass: async (passNumber) => {
        afterPass.push(passNumber);
      },
      formatExhausted: () => 'exhausted',
    });
    expect(driven).toBe(2);
    expect(passes).toBe(2);
    expect(sleeps).toEqual([25, 25]);
    expect(afterPass).toEqual([1, 2]);
  });

  it('does not abort early when the injected clock jumps far ahead', async () => {
    let passes = 0;
    const sleeps: number[] = [];
    const clock: DriveClock = {
      nowMs: () => (passes + 1) * 1_000_000_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    };
    const driven = await drivePasses({
      maxPasses: 3,
      pauseMs: 0,
      clock,
      isDone: async () => passes >= 3,
      runPass: async () => {
        passes += 1;
        return { code: 0 };
      },
      formatExhausted: () => 'exhausted',
    });
    expect(driven).toBe(3);
    expect(sleeps).toEqual([0, 0, 0]);
  });

  it('throws formatExhausted after maxPasses when isDone stays false', async () => {
    const { clock, sleeps } = fakeDriveClock();
    const exhausted: Array<{ passes: number; elapsedMs: number }> = [];
    await expect(
      drivePasses({
        maxPasses: 2,
        pauseMs: 10,
        clock,
        isDone: async () => false,
        runPass: async () => ({ code: 0 }),
        formatExhausted: (passes, elapsedMs) => {
          exhausted.push({ passes, elapsedMs });
          return `exhausted ${passes} after ${elapsedMs} ms`;
        },
      }),
    ).rejects.toThrow('exhausted 2 after 20 ms');
    expect(sleeps).toEqual([10, 10]);
    expect(exhausted).toEqual([{ passes: 2, elapsedMs: 20 }]);
  });

  it('handles maxPasses zero for both already-done and not-done runs', async () => {
    const { clock, sleeps } = fakeDriveClock();
    let runPasses = 0;
    let afterPasses = 0;
    const common = {
      maxPasses: 0,
      clock,
      runPass: async () => {
        runPasses += 1;
        return { code: 0 };
      },
      afterPass: async () => {
        afterPasses += 1;
      },
    };
    const done = await drivePasses({ ...common, isDone: async () => true, formatExhausted: () => 'exhausted' });
    expect(done).toBe(0);
    await expect(
      drivePasses({
        ...common,
        isDone: async () => false,
        formatExhausted: (passes, elapsedMs) => `exhausted ${passes} after ${elapsedMs} ms`,
      }),
    ).rejects.toThrow('exhausted 0 after 0 ms');
    expect(runPasses).toBe(0);
    expect(afterPasses).toBe(0);
    expect(sleeps).toEqual([]);
  });

  it('fails immediately when a pass returns a non-zero exit code', async () => {
    const { clock, sleeps } = fakeDriveClock();
    let runPasses = 0;
    let afterPasses = 0;
    await expect(
      drivePasses({
        maxPasses: 5,
        pauseMs: 10,
        clock,
        isDone: async () => false,
        runPass: async () => {
          runPasses += 1;
          return { code: runPasses === 1 ? 0 : 3 };
        },
        afterPass: async () => {
          afterPasses += 1;
        },
        formatExhausted: () => 'exhausted',
      }),
    ).rejects.toThrow('conductor pass 2 exited with code 3');
    expect(runPasses).toBe(2);
    expect(afterPasses).toBe(1);
    expect(sleeps).toEqual([10]);
  });

  it('refuses invalid maxPasses or pauseMs before running any pass', async () => {
    const { clock, sleeps } = fakeDriveClock();
    let callbacks = 0;
    const common = {
      clock,
      isDone: async () => {
        callbacks += 1;
        return false;
      },
      runPass: async () => {
        callbacks += 1;
        return { code: 0 };
      },
      formatExhausted: () => 'exhausted',
    };
    for (const maxPasses of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(drivePasses({ ...common, maxPasses })).rejects.toThrow(
        new RangeError(`maxPasses must be a non-negative integer, got ${String(maxPasses)}`),
      );
    }
    for (const pauseMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(drivePasses({ ...common, maxPasses: 2, pauseMs })).rejects.toThrow(
        new RangeError(`pauseMs must be a non-negative finite number, got ${String(pauseMs)}`),
      );
    }
    expect(callbacks).toBe(0);
    expect(sleeps).toEqual([]);
  });

  it('clamps non-monotonic or non-finite clock elapsed time to zero in formatExhausted', async () => {
    const elapsed: number[] = [];
    for (const later of [-500, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let reads = 0;
      const clock: DriveClock = {
        nowMs: () => {
          reads += 1;
          return reads === 1 ? 100 : later;
        },
        sleep: async () => {},
      };
      await expect(
        drivePasses({
          maxPasses: 1,
          clock,
          isDone: async () => false,
          runPass: async () => ({ code: 0 }),
          formatExhausted: (_passes, elapsedMs) => {
            elapsed.push(elapsedMs);
            return `elapsed ${elapsedMs}`;
          },
        }),
      ).rejects.toThrow('elapsed 0');
    }
    expect(elapsed).toEqual([0, 0, 0, 0]);
  });
});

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

  it('scenario 4: a refused fix-prepare parks the run within two passes (KF-9)', async () => {
    const current = await startFixture({ committingLane: true, reviewVerdicts: ['PASS', 'FAIL'] });
    const startResult = await current.start(1);
    expect(startResult.code).toBe(0);

    // Drive passes until parked; once the attempt is collected, break
    // the fix brief's placement (chmod 0555 on the worktree's `.lane` folder) so the
    // fix round's brief write fails on the host.
    let placementFailed = false;
    let reviewFailedPass: number | null = null;
    const parkPass = await drivePasses({
      maxPasses: TERMINATION_PASS_BUDGET,
      isDone: async () => {
        const run = await runRecordOf(current);
        return run !== null && run.parked !== null;
      },
      runPass: () => current.runPass(),
      afterPass: async (passNumber) => {
        const codes = await resultReasonCodesOf(current);
        // The attempt's brief is already placed once it is collected, and the gate (now detached) can
        // finish in the same pass as the reviews and the fix prepare, so waiting for `review-passed` could
        // arrive after the fix prepare. Break the placement as soon as the collection exists.
        if (!placementFailed && (codes.includes('collected') || codes.includes('review-passed'))) {
          await current.makeFixPlacementFail();
          placementFailed = true;
        }
        if (reviewFailedPass === null && codes.includes('review-failed')) {
          reviewFailedPass = passNumber;
        }
      },
      formatExhausted: async (passes) =>
        `the refused fix-prepare did not park within ${TERMINATION_PASS_BUDGET} passes (ocm-run: ${await ocmRunTailOf(current)}) ` +
        `(${passes} driven, journal: ${(await resultReasonCodesOf(current)).join(',')})`,
    });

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
    expect(parkPass - (reviewFailedPass as unknown as number)).toBeLessThanOrEqual(2);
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
