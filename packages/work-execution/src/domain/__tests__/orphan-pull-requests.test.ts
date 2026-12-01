// H21: the pure classification of open pull requests against the conductor's runs.
import { describe, expect, it } from 'vitest';

import { classifyOpenPullRequests, conductedRunIdOfHead, labelOfCause } from '../orphan-pull-requests.js';
import type { OrphanRunFact } from '../orphan-pull-requests.js';

const RUN_A = 'run-01M8FT9GBQHY1HS152SX1ETR8T';
const RUN_B = 'run-01M8SBQQ43V73EZHRAKZM9DBFZ';
const RUN_C = 'run-01M8KEJKESHTPHTH5X186Y15TH';

function run(overrides: Partial<OrphanRunFact> & { runId: string }): OrphanRunFact {
  return { workOrderId: 'wo-a', state: 'stopped', prNumber: null, ...overrides };
}

function head(number: number, runId: string) {
  return { number, headRef: `fleet/${runId}`, baseRef: 'main' };
}

describe('conductedRunIdOfHead', () => {
  it('reads only fleet/<runId>', () => {
    expect(conductedRunIdOfHead(`fleet/${RUN_A}`)).toBe(RUN_A);
    expect(conductedRunIdOfHead(`salvage/${RUN_A}`)).toBeNull();
    expect(conductedRunIdOfHead('fleet/run-short')).toBeNull();
    expect(conductedRunIdOfHead('salvage/fc8h')).toBeNull();
    expect(conductedRunIdOfHead(`fleet/${RUN_A}/x`)).toBeNull();
  });
});

describe('classifyOpenPullRequests', () => {
  it('a stopped run with no other run of its work order is an orphan (run-stopped)', () => {
    const findings = classifyOpenPullRequests([head(1428, RUN_A)], [run({ runId: RUN_A, prNumber: 1428 })]);
    expect(findings).toEqual([
      {
        kind: 'orphan',
        number: 1428,
        runId: RUN_A,
        workOrderId: 'wo-a',
        cause: 'run-stopped',
        successorRunId: null,
        successorPrNumber: null,
      },
    ]);
  });

  it('a stopped run whose work order was re-dispatched is superseded and names the new pull request', () => {
    const findings = classifyOpenPullRequests(
      [head(10, RUN_A)],
      [run({ runId: RUN_A, prNumber: 10 }), run({ runId: RUN_B, state: 'watching-ci', prNumber: 11 })],
    );
    expect(findings[0]).toMatchObject({ kind: 'orphan', cause: 'run-superseded', successorRunId: RUN_B, successorPrNumber: 11 });
    expect(labelOfCause('run-superseded')).toBe('superseded');
    expect(labelOfCause('run-stopped')).toBe('orphaned');
  });

  it('a stopped successor does not supersede', () => {
    const findings = classifyOpenPullRequests(
      [head(10, RUN_A)],
      [run({ runId: RUN_A, prNumber: 10 }), run({ runId: RUN_B, state: 'stopped' })],
    );
    expect(findings[0]).toMatchObject({ cause: 'run-stopped' });
  });

  it('an older live run of the same work order is not a successor: the stopped pull request stays run-stopped', () => {
    const findings = classifyOpenPullRequests(
      [head(10, RUN_B)],
      [run({ runId: RUN_A, state: 'watching-ci', prNumber: 11 }), run({ runId: RUN_B, prNumber: 10 })],
    );
    expect(findings[0]).toMatchObject({ cause: 'run-stopped', successorRunId: null });
  });

  it('a successor carrying the very same pull request is a hand-over, not an orphan', () => {
    const findings = classifyOpenPullRequests(
      [head(10, RUN_A)],
      [run({ runId: RUN_A, prNumber: 10 }), run({ runId: RUN_B, state: 'running', prNumber: 10 })],
    );
    expect(findings).toEqual([{ kind: 'live', number: 10, runId: RUN_B }]);
  });

  it('a merged run with its pull request still open is flagged; an unknown run is flagged', () => {
    const findings = classifyOpenPullRequests(
      [head(1, RUN_A), head(2, RUN_B)],
      [run({ runId: RUN_A, state: 'merged', prNumber: 1 })],
    );
    expect(findings[0]).toMatchObject({ cause: 'run-merged-pr-open' });
    expect(findings[1]).toMatchObject({ cause: 'run-unknown', workOrderId: null });
  });

  it('parked and in-flight runs are live (the stall attention covers parked ones)', () => {
    const findings = classifyOpenPullRequests(
      [head(1, RUN_A), head(2, RUN_B)],
      [run({ runId: RUN_A, state: 'parked' }), run({ runId: RUN_B, state: 'watching-ci', workOrderId: 'wo-b' })],
    );
    expect(findings.map((finding) => finding.kind)).toEqual(['live', 'live']);
  });

  it('other branches are reported and never judged, including a look-alike prefix', () => {
    const findings = classifyOpenPullRequests(
      [
        { number: 1408, headRef: 'salvage/fc8h', baseRef: 'main' },
        { number: 1414, headRef: 'hexagen/h5-pin-0.17.0', baseRef: 'main' },
        { number: 1193, headRef: 'plan/shell-to-platform', baseRef: 'main' },
        { number: 5, headRef: `fleet/${RUN_C}-x`, baseRef: 'main' },
      ],
      [],
    );
    expect(findings.every((finding) => finding.kind === 'not-conducted')).toBe(true);
  });
});
