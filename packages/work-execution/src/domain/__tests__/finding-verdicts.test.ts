/** The finding verdicts: pure, first rule wins, and every column of a summary row adds up. */
import { describe, expect, it } from 'vitest';

import { deriveFindingVerdicts, summariseFindingVerdicts } from '../finding-verdicts.js';
import type {
  FindingVerdictEntry,
  FindingVerdictFinding,
  FindingVerdictReview,
  FindingVerdictRun,
} from '../finding-verdicts.js';

const finding = (overrides: Partial<FindingVerdictFinding> = {}): FindingVerdictFinding => ({
  findingId: 'f-1',
  severity: 'major',
  summary: 'the parser drops the last line',
  filePath: 'src/parser.ts',
  line: 10,
  state: 'unresolved',
  dispositionReason: null,
  dispositionEvidenceRef: null,
  cause: 'review-finding',
  lineEvidence: 'changed',
  ...overrides,
});

const review = (overrides: Partial<FindingVerdictReview> = {}): FindingVerdictReview => ({
  receiptId: 'receipt-1',
  headSha: 'head-1',
  reviewerModel: 'model-a',
  kind: 'code-review',
  completedAtIso: '2026-01-01T00:00:00.000Z',
  findings: [],
  ...overrides,
});

const run = (reviews: readonly FindingVerdictReview[]): FindingVerdictRun => ({ runId: 'run-1', reviews });

const resolvedMark = (findingId: string, filePath: string | null = 'src/parser.ts'): FindingVerdictFinding =>
  finding({ findingId: `mark-${findingId}`, severity: 'nit', summary: `[resolved] ${findingId}`, filePath, line: null });

const outcomesOf = (entries: readonly FindingVerdictEntry[]): readonly (readonly [string, string])[] =>
  entries.map((entry) => [entry.verdict, entry.basis] as const);

describe('deriveFindingVerdicts', () => {
  it('calls a finding confirmed only when its lines changed and the next review of that kind marks it resolved', () => {
    const confirmed = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding()] }),
        review({ receiptId: 'r-2', completedAtIso: '2026-01-01T01:00:00.000Z', findings: [resolvedMark('f-1')] }),
      ]),
    ]);
    expect(confirmed[0]).toMatchObject({ findingId: 'f-1', verdict: 'fixed', basis: 'confirmed' });

    // The resolved mark of another kind is not a confirmation, so the lines alone speak.
    const anotherKind = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding()] }),
        review({
          receiptId: 'r-2',
          kind: 'pre-merge',
          completedAtIso: '2026-01-01T01:00:00.000Z',
          findings: [resolvedMark('f-1')],
        }),
      ]),
    ]);
    expect(outcomesOf(anotherKind)).toEqual([['fixed', 'lines-changed'], ['open', 'no-evidence']]);
  });

  it('keeps a finding open when it is marked resolved but its lines did not change', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding({ lineEvidence: 'unchanged' })] }),
        review({ receiptId: 'r-2', completedAtIso: '2026-01-01T01:00:00.000Z', findings: [resolvedMark('f-1')] }),
      ]),
    ]);
    expect(outcomesOf(entries)).toEqual([['open', 'no-evidence'], ['open', 'no-evidence']]);
  });

  it('calls a finding wrong only with a recorded reason', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({
          findings: [
            finding({ findingId: 'f-1', state: 'refuted', dispositionReason: 'the check runs later', lineEvidence: 'unchanged' }),
            finding({ findingId: 'f-2', state: 'refuted', dispositionReason: '   ', lineEvidence: 'unchanged' }),
            finding({ findingId: 'f-3', state: 'refuted', dispositionReason: null, lineEvidence: 'unchanged' }),
          ],
        }),
      ]),
    ]);
    expect(outcomesOf(entries)).toEqual([
      ['wrong', 'rejected-with-reason'],
      ['open', 'no-evidence'],
      ['open', 'no-evidence'],
    ]);
  });

  it('calls a recorded fix fixed only with an evidence reference', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({
          findings: [
            finding({ findingId: 'f-1', state: 'fixed', dispositionEvidenceRef: 'commit:abc', lineEvidence: 'unchanged' }),
            finding({ findingId: 'f-2', state: 'fixed', dispositionEvidenceRef: '  ', lineEvidence: 'unchanged' }),
            finding({ findingId: 'f-3', state: 'fixed', dispositionEvidenceRef: null, lineEvidence: 'unchanged' }),
          ],
        }),
      ]),
    ]);
    expect(outcomesOf(entries)).toEqual([
      ['fixed', 'recorded'],
      ['open', 'no-evidence'],
      ['open', 'no-evidence'],
    ]);
  });

  it('keeps a finding open when the later head is missing or unreadable', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({
          findings: [
            finding({ findingId: 'f-1', lineEvidence: 'unreadable' }),
            finding({ findingId: 'f-2', lineEvidence: 'no-later-head' }),
            finding({ findingId: 'f-3', lineEvidence: 'unchanged' }),
          ],
        }),
      ]),
    ]);
    expect(outcomesOf(entries)).toEqual([
      ['open', 'unreadable'],
      ['open', 'no-later-head'],
      ['open', 'no-evidence'],
    ]);
  });

  it('keeps a finding open when a later review of that kind raises it again near the same line', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding({ line: 10 })] }),
        review({
          receiptId: 'r-2',
          completedAtIso: '2026-01-01T01:00:00.000Z',
          findings: [finding({ findingId: 'again', severity: 'major', line: 12 })],
        }),
      ]),
    ]);
    expect(entries[0]).toMatchObject({ findingId: 'f-1', verdict: 'open', basis: 'no-evidence' });
  });

  it('reads a repeat from an equivalent spelling of the same file path', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding({ filePath: './src/parser.ts', line: 10 })] }),
        review({
          receiptId: 'r-2',
          completedAtIso: '2026-01-01T01:00:00.000Z',
          findings: [finding({ findingId: 'again', severity: 'major', filePath: 'src/parser.ts', line: 12 })],
        }),
      ]),
    ]);
    expect(entries[0]).toMatchObject({ findingId: 'f-1', verdict: 'open', basis: 'no-evidence' });

    const reverse = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding({ filePath: 'src/parser.ts', line: 10 })] }),
        review({
          receiptId: 'r-2',
          completedAtIso: '2026-01-01T01:00:00.000Z',
          findings: [finding({ findingId: 'again', severity: 'major', filePath: './src/parser.ts', line: 12 })],
        }),
      ]),
    ]);
    expect(reverse[0]).toMatchObject({ findingId: 'f-1', verdict: 'open', basis: 'no-evidence' });
  });

  it('reads a repeat only for a blocker or major of the same kind near the same file line', () => {
    const verdictWithLater = (later: Partial<FindingVerdictFinding>, kind = 'code-review') => {
      const entries = deriveFindingVerdicts([
        run([
          review({ receiptId: 'r-1', findings: [finding({ line: 10 })] }),
          review({
            receiptId: 'r-2',
            kind,
            completedAtIso: '2026-01-01T01:00:00.000Z',
            findings: [finding({ findingId: 'later', ...later })],
          }),
        ]),
      ]);
      return entries[0];
    };

    expect(verdictWithLater({ line: 13 })).toMatchObject({ verdict: 'open' });
    expect(verdictWithLater({ line: 14 })).toMatchObject({ verdict: 'fixed', basis: 'lines-changed' });
    expect(verdictWithLater({ severity: 'minor', line: 11 })).toMatchObject({ verdict: 'fixed', basis: 'lines-changed' });
    expect(verdictWithLater({ line: 11 }, 'pre-merge')).toMatchObject({ verdict: 'fixed', basis: 'lines-changed' });
    expect(verdictWithLater({ filePath: 'src/other.ts', line: 11 })).toMatchObject({
      verdict: 'fixed',
      basis: 'lines-changed',
    });
  });

  it('tells a recorded follow-up from a finding outside the change', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({
          findings: [
            finding({
              findingId: 'f-1',
              state: 'out-of-scope',
              dispositionEvidenceRef: 'followup:report-command',
              lineEvidence: 'unchanged',
            }),
            finding({
              findingId: 'f-2',
              state: 'out-of-scope',
              dispositionEvidenceRef: 'scope: not this lane',
              lineEvidence: 'unchanged',
            }),
            finding({ findingId: 'f-3', state: 'out-of-scope', dispositionEvidenceRef: null, lineEvidence: 'unchanged' }),
          ],
        }),
      ]),
    ]);
    expect(outcomesOf(entries)).toEqual([
      ['deferred', 'follow-up'],
      ['out-of-scope', 'scope-rule'],
      ['out-of-scope', 'scope-rule'],
    ]);
  });

  it('adds the verdict columns of every row up to its findings', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({
          receiptId: 'r-1',
          findings: [
            finding({ findingId: 'f-1' }),
            finding({ findingId: 'f-2', state: 'fixed', dispositionEvidenceRef: 'commit:abc' }),
            finding({ findingId: 'f-3', line: 20 }),
            finding({ findingId: 'f-4', line: 30 }),
            finding({ findingId: 'f-5', state: 'refuted', dispositionReason: 'not a defect' }),
            finding({ findingId: 'f-6', state: 'out-of-scope', dispositionEvidenceRef: 'followup:later' }),
            finding({ findingId: 'f-7', state: 'out-of-scope', dispositionEvidenceRef: null }),
            finding({ findingId: 'f-8', lineEvidence: 'unreadable' }),
          ],
        }),
        review({
          receiptId: 'r-2',
          completedAtIso: '2026-01-01T01:00:00.000Z',
          findings: [resolvedMark('f-1'), finding({ findingId: 'raise-1', severity: 'blocker', line: 31 })],
        }),
      ]),
    ]);
    const rows = summariseFindingVerdicts(entries);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      reviewerModel: 'model-a',
      kind: 'code-review',
      cause: 'review-finding',
      findings: 10,
      fixedConfirmed: 2,
      fixedLinesChanged: 2,
      wrong: 1,
      deferred: 1,
      outOfScope: 1,
      open: 3,
    });
    for (const row of rows) {
      const columns =
        row.fixedConfirmed + row.fixedLinesChanged + row.wrong + row.deferred + row.outOfScope + row.open;
      expect(columns).toBe(row.findings);
    }
  });

  it('groups the summary by reviewer model, kind and cause, most findings first', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({
          receiptId: 'r-1',
          reviewerModel: 'model-b',
          findings: [finding({ cause: 'style' })],
        }),
        review({
          receiptId: 'r-2',
          reviewerModel: 'model-a',
          kind: 'pre-merge',
          completedAtIso: '2026-01-01T01:00:00.000Z',
          findings: [finding({ findingId: 'g-1', cause: 'logic' }), finding({ findingId: 'g-2', cause: 'logic', line: 100 })],
        }),
        review({
          receiptId: 'r-3',
          reviewerModel: 'model-a',
          completedAtIso: '2026-01-01T02:00:00.000Z',
          findings: [finding({ findingId: 'g-3', cause: 'style' })],
        }),
      ]),
    ]);
    const rows = summariseFindingVerdicts(entries);
    expect(rows.map((row) => [row.reviewerModel, row.kind, row.cause, row.findings])).toEqual([
      ['model-a', 'pre-merge', 'logic', 2],
      ['model-a', 'code-review', 'style', 1],
      ['model-b', 'code-review', 'style', 1],
    ]);
  });

  it('orders a run by completion time and then receipt id before looking for the next review', () => {
    const byTime = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-late', completedAtIso: '2026-01-01T02:00:00.000Z', findings: [resolvedMark('f-1')] }),
        review({ receiptId: 'r-early', completedAtIso: '2026-01-01T01:00:00.000Z', findings: [finding()] }),
      ]),
    ]);
    expect(byTime[0]).toMatchObject({ receiptId: 'r-early', verdict: 'fixed', basis: 'confirmed' });

    const byReceipt = deriveFindingVerdicts([
      run([review({ receiptId: 'r-2', findings: [resolvedMark('f-1')] }), review({ receiptId: 'r-1', findings: [finding()] })]),
    ]);
    expect(byReceipt[0]).toMatchObject({ receiptId: 'r-1', verdict: 'fixed', basis: 'confirmed' });
  });

  it('treats an empty or whitespace-only file path as having no file', () => {
    for (const filePath of ['', '   ']) {
      const lone = deriveFindingVerdicts([
        run([review({ findings: [finding({ filePath, line: 10, lineEvidence: 'changed' })] })]),
      ]);
      expect(lone[0]).toMatchObject({ verdict: 'open' });

      const marked = deriveFindingVerdicts([
        run([
          review({ receiptId: 'r-1', findings: [finding({ filePath, line: 10, lineEvidence: 'changed' })] }),
          review({
            receiptId: 'r-2',
            completedAtIso: '2026-01-01T01:00:00.000Z',
            findings: [resolvedMark('f-1', filePath)],
          }),
        ]),
      ]);
      expect(marked[0]).toMatchObject({ verdict: 'open' });
      expect(marked[0].basis).not.toBe('confirmed');
    }

    const noLine = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding({ line: null })] }),
        review({ receiptId: 'r-2', completedAtIso: '2026-01-01T01:00:00.000Z', findings: [resolvedMark('f-1')] }),
      ]),
    ]);
    expect(noLine[0]).toMatchObject({ verdict: 'open' });
  });

  it('gives a repeated finding id one entry per receipt', () => {
    const entries = deriveFindingVerdicts([
      run([
        review({ receiptId: 'r-1', findings: [finding()] }),
        review({ receiptId: 'r-2', completedAtIso: '2026-01-01T01:00:00.000Z', findings: [finding()] }),
      ]),
    ]);
    expect(entries.map((entry) => [entry.receiptId, entry.findingId, entry.verdict, entry.basis])).toEqual([
      ['r-1', 'f-1', 'open', 'no-evidence'],
      ['r-2', 'f-1', 'fixed', 'lines-changed'],
    ]);
  });

  it('never lets one run receipt supply evidence for a finding of another run', () => {
    const entries = deriveFindingVerdicts([
      {
        runId: 'run-1',
        reviews: [
          review({ receiptId: 'r-1a', findings: [finding()] }),
          review({
            receiptId: 'r-1b',
            completedAtIso: '2026-01-01T01:00:00.000Z',
            findings: [finding({ findingId: 'again', severity: 'blocker', line: 10 })],
          }),
        ],
      },
      {
        runId: 'run-2',
        reviews: [
          review({ receiptId: 'r-2', completedAtIso: '2026-01-01T02:00:00.000Z', findings: [resolvedMark('f-1')] }),
        ],
      },
    ]);
    // Run 2's resolved mark must not turn run 1's repeated finding into a confirmation.
    expect(entries[0]).toMatchObject({ runId: 'run-1', verdict: 'open', basis: 'no-evidence' });
  });
});
