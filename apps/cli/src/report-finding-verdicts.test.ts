/** `report finding-verdicts`: the period, the run order, the stores and the flag boundary. */
import { describe, expect, it } from 'vitest';

import type {
  EvidenceAssessmentRecord,
  ReviewFindingRecord,
  ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import type { AttemptRecord, LaneRunRecord } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import type { FindingLineEvidence, FindingLineEvidenceRequest } from './finding-line-evidence.js';
import type { CliIo } from './index.js';
import { findingVerdictsCommand } from './report-finding-verdicts.js';
import type { FindingVerdictsDocument } from './report-finding-verdicts.js';
import { reportCommand } from './report.js';

const NOW = new Date('2026-12-21T00:00:00.000Z');
const HEAD_1 = 'a'.repeat(40);
const HEAD_2 = 'b'.repeat(40);
const HEAD_3 = 'c'.repeat(40);
const WORKTREE = '/work/run-a';
const GIT_DIR = '/repo/.git';

interface Counters {
  runs: number;
  attempts: number;
  assessments: number;
}

type AssessmentEntry = EvidenceAssessmentRecord | 'throws';

interface RuntimeOptions {
  readonly runs?: readonly LaneRunRecord[];
  readonly attempts?: readonly AttemptRecord[];
  readonly assessments?: ReadonlyMap<string, AssessmentEntry>;
  readonly runsThrow?: boolean;
  readonly counters?: Counters;
}

function runtimeOf(options: RuntimeOptions): FleetCliRuntime {
  const counters = options.counters;
  return {
    conductor: {
      laneRunRepository: {
        list: async () => {
          if (counters !== undefined) {
            counters.runs += 1;
          }
          if (options.runsThrow === true) {
            throw new Error('runs unreadable');
          }
          return options.runs ?? [];
        },
      },
    },
    execution: {
      attemptRepository: {
        listAllAttempts: async () => {
          if (counters !== undefined) {
            counters.attempts += 1;
          }
          return options.attempts ?? [];
        },
      },
    },
    evidence: {
      evidenceAssessmentRepository: {
        findAssessmentById: async (assessmentId: string): Promise<EvidenceAssessmentRecord | null> => {
          if (counters !== undefined) {
            counters.assessments += 1;
          }
          const entry = options.assessments?.get(assessmentId);
          if (entry === 'throws') {
            throw new Error('assessment unreadable');
          }
          return entry ?? null;
        },
      },
    },
  } as unknown as FleetCliRuntime;
}

function ioOf(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text: string) => {
        stdout.push(text);
      },
      stderr: (text: string) => {
        stderr.push(text);
      },
    },
    stdout,
    stderr,
  };
}

const runRecord = (runId: string, attemptIds: readonly string[]): LaneRunRecord =>
  ({ runId, attemptIds }) as unknown as LaneRunRecord;

const attemptRecord = (id: string, worktreePath: string, updatedAtIso: string): AttemptRecord =>
  ({ id, worktreePath, updatedAtIso }) as unknown as AttemptRecord;

const findingRecord = (overrides: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord => ({
  findingId: 'f-1',
  severity: 'major',
  summary: 'the parser drops the last line',
  filePath: 'src/a.ts',
  line: 10,
  state: 'unresolved',
  dispositionReason: null,
  dispositionEvidenceRef: null,
  ...overrides,
});

const receiptRecord = (overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord =>
  ({
    id: 'r-1',
    candidateHeadSha: HEAD_1,
    reviewerModel: 'model-a',
    kind: 'code-review',
    completedAtIso: '2026-12-18T00:00:00.000Z',
    findings: [],
    ...overrides,
  }) as ReviewReceiptRecord;

const assessmentRecord = (
  attemptId: string,
  candidateHeadSha: string,
  reviewReceipts: readonly ReviewReceiptRecord[],
): EvidenceAssessmentRecord =>
  ({
    id: `assessment-${attemptId}`,
    attemptId,
    candidateHeadSha,
    reviewReceipts,
  }) as unknown as EvidenceAssessmentRecord;

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function runFindingVerdicts(
  argv: readonly string[],
  options: RuntimeOptions,
  readLineEvidence?: (request: FindingLineEvidenceRequest) => Promise<FindingLineEvidence>,
): Promise<RunResult> {
  const { io, stdout, stderr } = ioOf();
  const code = await findingVerdictsCommand(argv, io, runtimeOf(options), {
    now: NOW,
    readLineEvidence,
  });
  return { code, out: stdout.join(''), err: stderr.join('') };
}

async function runReport(argv: readonly string[], options: RuntimeOptions): Promise<RunResult> {
  const { io, stdout, stderr } = ioOf();
  const code = await reportCommand(argv, io, runtimeOf(options), { now: () => NOW });
  return { code, out: stdout.join(''), err: stderr.join('') };
}

function recordingReader(
  answer: (request: FindingLineEvidenceRequest) => FindingLineEvidence = () => 'unchanged',
): {
  readonly read: (request: FindingLineEvidenceRequest) => Promise<FindingLineEvidence>;
  readonly requests: FindingLineEvidenceRequest[];
} {
  const requests: FindingLineEvidenceRequest[] = [];
  return {
    requests,
    read: async (request) => {
      requests.push(request);
      return answer(request);
    },
  };
}

describe('report finding-verdicts', () => {
  it('prints one row per reviewer, kind and class with columns that add up', async () => {
    const assessments = new Map<string, AssessmentEntry>([
      [
        'assessment-a1',
        assessmentRecord('a1', HEAD_1, [
          receiptRecord({
            id: 'r-1',
            findings: [
              findingRecord({ findingId: 'f-1', state: 'fixed', dispositionEvidenceRef: 'commit:abc' }),
              findingRecord({
                findingId: 'f-2',
                summary: 'lint error in foo',
                severity: 'minor',
                filePath: 'src/b.ts',
                line: 5,
                state: 'refuted',
                dispositionReason: 'the lint runs later',
              }),
              findingRecord({
                findingId: 'f-3',
                summary: 'the harness lost a case',
                severity: 'blocker',
                filePath: 'src/c.ts',
                line: 7,
                state: 'out-of-scope',
                dispositionEvidenceRef: 'followup:later',
              }),
              findingRecord({
                findingId: 'f-4',
                summary: 'a quiet finding',
                severity: 'nit',
                filePath: 'src/d.ts',
                line: 3,
                state: 'out-of-scope',
              }),
              findingRecord({ findingId: 'f-5', summary: 'the parser skips blank lines', filePath: 'src/e.ts', line: 4 }),
              findingRecord({
                findingId: 'f-6',
                summary: 'an open finding',
                severity: 'minor',
                filePath: `${WORKTREE}/src/f.ts`,
                line: 6,
              }),
            ],
          }),
          receiptRecord({
            id: 'r-2',
            reviewerModel: 'model-b',
            kind: 'pre-merge',
            completedAtIso: '2026-12-18T01:00:00.000Z',
            findings: [findingRecord({ findingId: 'g-1', summary: 'the harness helper', filePath: null, line: null })],
          }),
        ]),
      ],
      [
        'assessment-a2',
        assessmentRecord('a2', HEAD_2, [
          receiptRecord({
            id: 'r-3',
            candidateHeadSha: HEAD_2,
            completedAtIso: '2026-12-19T00:00:00.000Z',
            findings: [
              findingRecord({ findingId: 'h-1', summary: 'a later note', severity: 'nit', filePath: 'src/zzz.ts', line: 100 }),
            ],
          }),
          receiptRecord({
            id: 'r-4',
            candidateHeadSha: HEAD_2,
            completedAtIso: '2026-12-10T00:00:00.000Z',
            findings: [findingRecord({ findingId: 'i-1', summary: 'lint in an old review', severity: 'minor' })],
          }),
        ]),
      ],
      // A stale run is skipped before this assessment is read: the entry would throw.
      ['assessment-c1', 'throws'],
    ]);
    const reader = recordingReader((request) => (request.filePath === 'src/e.ts' ? 'changed' : 'unchanged'));

    const { code, out, err } = await runFindingVerdicts(
      ['--since', '2026-12-14T00:00:00.000Z', '--until', '2026-12-21T00:00:00.000Z', '--git-dir', GIT_DIR],
      {
        runs: [runRecord('run-a', ['a1', 'a2']), runRecord('run-old', ['c1'])],
        attempts: [
          attemptRecord('a1', WORKTREE, '2026-12-19T00:00:00.000Z'),
          attemptRecord('a2', WORKTREE, '2026-12-20T00:00:00.000Z'),
          attemptRecord('c1', '/work/run-old', '2026-11-01T00:00:00.000Z'),
        ],
        assessments,
      },
      reader.read,
    );

    expect(err).toBe('');
    expect(code).toBe(0);
    const document = JSON.parse(out) as FindingVerdictsDocument;
    expect(document.outcome).toBe('completed');
    expect(document.gitRead).toBe(true);
    expect(document.rows).toEqual([
      {
        reviewerModel: 'model-a', kind: 'code-review', cause: 'other',
        findings: 5, fixedConfirmed: 1, fixedLinesChanged: 1, wrong: 0, deferred: 0, outOfScope: 1, open: 2,
      },
      {
        reviewerModel: 'model-a', kind: 'code-review', cause: 'harness-gap',
        findings: 1, fixedConfirmed: 0, fixedLinesChanged: 0, wrong: 0, deferred: 1, outOfScope: 0, open: 0,
      },
      {
        reviewerModel: 'model-a', kind: 'code-review', cause: 'lint',
        findings: 1, fixedConfirmed: 0, fixedLinesChanged: 0, wrong: 1, deferred: 0, outOfScope: 0, open: 0,
      },
      {
        reviewerModel: 'model-b', kind: 'pre-merge', cause: 'harness-gap',
        findings: 1, fixedConfirmed: 0, fixedLinesChanged: 0, wrong: 0, deferred: 0, outOfScope: 0, open: 1,
      },
    ]);
    for (const row of document.rows) {
      const columns = row.fixedConfirmed + row.fixedLinesChanged + row.wrong + row.deferred + row.outOfScope + row.open;
      expect(columns).toBe(row.findings);
    }
    expect(document.totals).toMatchObject({
      runs: 2,
      runsSkipped: 1,
      attempts: 2,
      attemptsWithoutAssessment: 0,
      reviews: 3,
      findings: 8,
      fixedConfirmed: 1,
      fixedLinesChanged: 1,
      wrong: 1,
      deferred: 1,
      outOfScope: 1,
      open: 3,
    });
    for (const row of document.rows) {
      expect(document.markdown).toContain(`| ${row.reviewerModel} | ${row.kind} | ${row.cause} | ${row.findings} |`);
    }
    expect(document.markdown).toContain('the finding was followed to a later head, which does not prove that it was right');
  });

  it('refuses when a store cannot be read instead of reporting zero findings', async () => {
    const unreadableRuns = await runFindingVerdicts([], { runsThrow: true });
    expect(unreadableRuns.code).toBe(1);
    expect(JSON.parse(unreadableRuns.out)).toEqual({ outcome: 'refused', reason: 'stores-unreadable' });

    const assessments = new Map<string, AssessmentEntry>([['assessment-a1', 'throws']]);
    const unreadableAssessment = await runFindingVerdicts([], {
      runs: [runRecord('run-a', ['a1'])],
      attempts: [attemptRecord('a1', WORKTREE, '2026-12-19T00:00:00.000Z')],
      assessments,
    });
    expect(unreadableAssessment.code).toBe(1);
    expect(JSON.parse(unreadableAssessment.out)).toEqual({ outcome: 'refused', reason: 'stores-unreadable' });
    expect(unreadableAssessment.out).not.toContain('"rows"');
  });

  it('takes the next head from the same run only', async () => {
    const reader = recordingReader();
    const assessments = new Map<string, AssessmentEntry>([
      [
        'assessment-a1',
        assessmentRecord('a1', HEAD_1, [
          receiptRecord({ id: 'r-a1', findings: [findingRecord({ findingId: 'f-a1', filePath: 'src/a.ts', line: 5 })] }),
        ]),
      ],
      [
        'assessment-b1',
        assessmentRecord('b1', HEAD_2, [
          receiptRecord({
            id: 'r-b1',
            candidateHeadSha: HEAD_2,
            findings: [findingRecord({ findingId: 'f-b1', filePath: 'src/a.ts', line: 5 })],
          }),
        ]),
      ],
      [
        'assessment-a2',
        assessmentRecord('a2', HEAD_3, [
          receiptRecord({
            id: 'r-a2',
            candidateHeadSha: HEAD_3,
            findings: [findingRecord({ findingId: 'f-a2', filePath: 'src/a.ts', line: 5 })],
          }),
        ]),
      ],
    ]);

    const { code, out } = await runFindingVerdicts(['--git-dir', GIT_DIR], {
      runs: [runRecord('run-a', ['a1', 'a2']), runRecord('run-b', ['b1'])],
      // Newest state first: another run's attempt sits between the two attempts of run-a.
      attempts: [
        attemptRecord('a1', WORKTREE, '2026-12-19T00:00:00.000Z'),
        attemptRecord('b1', '/work/run-b', '2026-12-19T12:00:00.000Z'),
        attemptRecord('a2', WORKTREE, '2026-12-20T00:00:00.000Z'),
      ],
      assessments,
    }, reader.read);

    expect(code).toBe(0);
    expect((JSON.parse(out) as FindingVerdictsDocument).gitRead).toBe(true);
    expect(reader.requests.map((request) => [request.headSha, request.nextHeadSha])).toEqual([[HEAD_1, HEAD_3]]);
  });

  it('says that git was not read when no git directory is given', async () => {
    const reader = recordingReader();
    const assessments = new Map<string, AssessmentEntry>([
      [
        'assessment-a1',
        assessmentRecord('a1', HEAD_1, [
          receiptRecord({ findings: [findingRecord({ findingId: 'f-1', filePath: 'src/a.ts', line: 5 })] }),
        ]),
      ],
      ['assessment-a2', assessmentRecord('a2', HEAD_2, [])],
    ]);

    const { code, out } = await runFindingVerdicts([], {
      runs: [runRecord('run-a', ['a1', 'a2'])],
      attempts: [
        attemptRecord('a1', WORKTREE, '2026-12-19T00:00:00.000Z'),
        attemptRecord('a2', WORKTREE, '2026-12-20T00:00:00.000Z'),
      ],
      assessments,
    }, reader.read);

    expect(code).toBe(0);
    expect(reader.requests).toEqual([]);
    const document = JSON.parse(out) as FindingVerdictsDocument;
    expect(document.gitRead).toBe(false);
    expect(document.totals.open).toBe(1);
    expect(document.markdown).toContain('Git was not read');
  });

  it('never prints the text of a finding', async () => {
    const summary = 'FINDING-TEXT-SENTINEL about a harness gap';
    const reason = 'REASON-TEXT-SENTINEL';
    const assessments = new Map<string, AssessmentEntry>([
      [
        'assessment-a1',
        assessmentRecord('a1', HEAD_1, [
          receiptRecord({
            findings: [findingRecord({ findingId: 'f-1', summary, state: 'refuted', dispositionReason: reason })],
          }),
        ]),
      ],
    ]);

    const { code, out } = await runFindingVerdicts([], {
      runs: [runRecord('run-a', ['a1'])],
      attempts: [attemptRecord('a1', WORKTREE, '2026-12-19T00:00:00.000Z')],
      assessments,
    });

    expect(code).toBe(0);
    const document = JSON.parse(out) as FindingVerdictsDocument;
    expect(document.rows).toHaveLength(1);
    expect(document.rows[0]?.cause).toBe('harness-gap');
    expect(document.rows[0]?.reviewerModel).toBe('model-a');
    expect(out).not.toContain(summary);
    expect(out).not.toContain(reason);
    expect(document.markdown).not.toContain(summary);
    expect(document.markdown).not.toContain(reason);
  });

  it('exits 2 for an unknown flag and for a time without a zone', async () => {
    for (const argv of [
      ['finding-verdicts', '--nope', 'x'],
      ['finding-verdicts', '--__proto__', 'x'],
      ['finding-verdicts', '--constructor', 'x'],
      ['finding-verdicts', '--since', '2026-12-01T00:00:00'],
    ]) {
      const counters: Counters = { runs: 0, attempts: 0, assessments: 0 };
      const { code, err } = await runReport(argv, { counters });
      expect(code).toBe(2);
      expect(err).toMatch(/^[^\n]+\n$/);
      expect(err).toContain('finding-verdicts');
      expect(counters).toEqual({ runs: 0, attempts: 0, assessments: 0 });
    }
  });

  it('exits 2 for a repeated flag, a missing value and an oversized value before any store is read', async () => {
    for (const argv of [
      ['finding-verdicts', '--since', '2026-12-01T00:00:00Z', '--since', '2026-12-02T00:00:00Z'],
      ['finding-verdicts', '--until'],
      // 2,049 characters, 4,098 UTF-8 bytes: the bound is bytes, not characters.
      ['finding-verdicts', '--git-dir', 'é'.repeat(2049)],
    ]) {
      const counters: Counters = { runs: 0, attempts: 0, assessments: 0 };
      const { code, err } = await runReport(argv, { counters });
      expect(code).toBe(2);
      expect(err).toMatch(/^[^\n]+\n$/);
      expect(counters).toEqual({ runs: 0, attempts: 0, assessments: 0 });
    }
  });
});
