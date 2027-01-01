import { expect, it } from 'vitest';

import {
  evaluateMergeSize,
  MERGE_SIZE_DEFAULT_LIMITS,
  type MergeSizeInput,
  type MergeSizeLimits,
  type MergeSizeFile,
} from '../merge-rule-size';

const DELETIONS_EXCEPTION = 'Size-exception: deletions, approved by the owner 2024-01-01: some text';
const GENERATED_EXCEPTION = 'Size-exception: generated, approved by the owner 2024-01-01: some text';
const DELETIONS_AND_GENERATED_EXCEPTION =
  'Size-exception: deletions and generated, approved by the owner 2024-01-01: some text';

const baseInput: MergeSizeInput = {
  changedFiles: 0,
  changedLines: 0,
  files: null,
  description: '',
  limits: MERGE_SIZE_DEFAULT_LIMITS,
};

function makeInput(overrides: Partial<MergeSizeInput>): MergeSizeInput {
  return { ...baseInput, ...overrides };
}

function makeFile(overrides: Partial<MergeSizeFile>): MergeSizeFile {
  return { status: 'modified', changedLines: 1, generated: false, ...overrides };
}

it('passes without a warning at exactly 30 files and 1500 lines', () => {
  expect(evaluateMergeSize(makeInput({ changedFiles: 30, changedLines: 1500, description: '' }))).toEqual(
    { outcome: 'pass', warnings: [], exception: 'none' },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 31, changedLines: 1500, description: '' }))).toEqual(
    { outcome: 'pass', warnings: ['files-large'], exception: 'none' },
  );
});

it('warns above each limit and keeps the order of the warnings', () => {
  expect(evaluateMergeSize(makeInput({ changedFiles: 31, changedLines: 1500, description: '' }))).toEqual(
    { outcome: 'pass', warnings: ['files-large'], exception: 'none' },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 30, changedLines: 1501, description: '' }))).toEqual(
    { outcome: 'pass', warnings: ['lines-large'], exception: 'none' },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 31, changedLines: 1501, description: '' }))).toEqual(
    { outcome: 'pass', warnings: ['files-large', 'lines-large'], exception: 'none' },
  );
});

it('refuses at 100 files and passes at 99', () => {
  expect(evaluateMergeSize(makeInput({ changedFiles: 100, changedLines: 1500, description: '' }))).toEqual(
    { outcome: 'refuse', reason: 'files-oversize', countedFiles: 100 },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 99, changedLines: 1500, description: '' }))).toEqual(
    { outcome: 'pass', warnings: ['files-large'], exception: 'none' },
  );
});

it('uses the limits it is given', () => {
  const customLimits: MergeSizeLimits = { warnFiles: 1, warnLines: 1, refuseFiles: 5 };
  expect(evaluateMergeSize(makeInput({ changedFiles: 5, changedLines: 10, description: '', limits: customLimits }))).toEqual(
    { outcome: 'refuse', reason: 'files-oversize', countedFiles: 5 },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 5, changedLines: 10, description: '' }))).toEqual(
    { outcome: 'pass', warnings: [], exception: 'none' },
  );
});

it('leaves out only the files its exception names and still refuses 100 others', () => {
  const files: MergeSizeFile[] = [
    ...Array.from({ length: 100 }, () => makeFile({ status: 'removed', changedLines: 20, generated: true })),
    ...Array.from({ length: 40 }, () => makeFile({ status: 'modified', changedLines: 50, generated: true })),
    ...Array.from({ length: 5 }, () => makeFile({ status: 'added', changedLines: 1, generated: false })),
  ];
  const changedLines = 100 * 20 + 40 * 50 + 5;
  const deletionsDescription = `  ${DELETIONS_EXCEPTION}  \r\n`;

  expect(evaluateMergeSize(makeInput({ changedFiles: 145, changedLines, files, description: deletionsDescription }))).toEqual(
    { outcome: 'pass', warnings: ['files-large', 'lines-large'], exception: 'deletions' },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 145, changedLines, files, description: GENERATED_EXCEPTION }))).toEqual(
    { outcome: 'refuse', reason: 'files-oversize', countedFiles: 105 },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 145, changedLines, files, description: DELETIONS_AND_GENERATED_EXCEPTION }))).toEqual(
    { outcome: 'pass', warnings: [], exception: 'deletions and generated' },
  );

  const otherFiles: MergeSizeFile[] = [
    ...Array.from({ length: 3 }, () => makeFile({ status: 'removed', changedLines: 20, generated: true })),
    ...Array.from({ length: 100 }, () => makeFile({ status: 'modified', changedLines: 20, generated: false })),
  ];
  expect(
    evaluateMergeSize(makeInput({
      changedFiles: 103,
      changedLines: 3 * 20 + 100 * 20,
      files: otherFiles,
      description: DELETIONS_EXCEPTION,
    })),
  ).toEqual({ outcome: 'refuse', reason: 'files-oversize', countedFiles: 100 });
});

it('is undecided when the description could not be read', () => {
  expect(evaluateMergeSize(makeInput({ changedFiles: 10, changedLines: 100, description: null }))).toEqual(
    { outcome: 'undecided', reason: 'description-unreadable' },
  );
  expect(evaluateMergeSize(makeInput({ changedFiles: 1, changedLines: 1, description: '' }))).toEqual(
    { outcome: 'pass', warnings: [], exception: 'none' },
  );
});

it('is undecided when the listed files are fewer than the changed files or reach 3000', () => {
  expect(evaluateMergeSize(makeInput({
    changedFiles: 3,
    changedLines: 3,
    files: [makeFile({ status: 'removed' }), makeFile({ status: 'removed' })],
    description: DELETIONS_EXCEPTION,
  }))).toEqual({ outcome: 'undecided', reason: 'files-incomplete' });
  expect(evaluateMergeSize(makeInput({
    changedFiles: 3000,
    changedLines: 3000,
    files: Array.from({ length: 3000 }, () => makeFile({ status: 'removed' })),
    description: DELETIONS_EXCEPTION,
  }))).toEqual({ outcome: 'undecided', reason: 'files-incomplete' });
  expect(evaluateMergeSize(makeInput({
    changedFiles: 2999,
    changedLines: 2999,
    files: Array.from({ length: 2999 }, () => makeFile({ status: 'removed' })),
    description: DELETIONS_EXCEPTION,
  }))).toEqual({ outcome: 'pass', warnings: [], exception: 'deletions' });
  expect(evaluateMergeSize(makeInput({
    changedFiles: 10,
    changedLines: 100,
    files: null,
    description: DELETIONS_EXCEPTION,
  }))).toEqual({ outcome: 'undecided', reason: 'files-unreadable' });
});

it('does not need the file list without an exception line', () => {
  expect(evaluateMergeSize(makeInput({
    changedFiles: 10,
    changedLines: 100,
    files: null,
    description: 'A size-exception is not asked for.',
  }))).toEqual({ outcome: 'pass', warnings: [], exception: 'none' });
  expect(evaluateMergeSize(makeInput({
    changedFiles: 10,
    changedLines: 100,
    files: null,
    description: DELETIONS_EXCEPTION,
  }))).toEqual({ outcome: 'undecided', reason: 'files-unreadable' });
});

it('is undecided for a second or a misspelt exception line', () => {
  expect(evaluateMergeSize(makeInput({
    description: `${DELETIONS_EXCEPTION}\n${DELETIONS_EXCEPTION}`,
  }))).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
  expect(evaluateMergeSize(makeInput({ description: `- ${DELETIONS_EXCEPTION}` }))).toEqual(
    { outcome: 'undecided', reason: 'exception-malformed' },
  );
  expect(evaluateMergeSize(makeInput({
    description: 'size-exception: deletions, approved by the owner 2024-01-01: some text',
  }))).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
  expect(evaluateMergeSize(makeInput({
    description: 'Size-exception: tests, approved by the owner 2024-01-01: some text',
  }))).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
  expect(evaluateMergeSize(makeInput({
    description: 'Size-exception: deletions, approved by the owner today: some text',
  }))).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
  expect(evaluateMergeSize(makeInput({
    description: 'Size-exception: deletions, approved by the owner 2024-01-01:',
  }))).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
  expect(evaluateMergeSize(makeInput({
    changedFiles: 1,
    changedLines: 1,
    files: [makeFile({})],
    description: DELETIONS_EXCEPTION,
  }))).toEqual({ outcome: 'pass', warnings: [], exception: 'deletions' });
});

it('is undecided for a limit or a count that is not usable', () => {
  for (const invalid of [-1, 1.5, Number.NaN]) {
    expect(evaluateMergeSize(makeInput({ changedFiles: invalid, changedLines: 100, description: '' }))).toEqual(
      { outcome: 'undecided', reason: 'limits-invalid' },
    );
    expect(evaluateMergeSize(makeInput({ changedFiles: 10, changedLines: invalid, description: '' }))).toEqual(
      { outcome: 'undecided', reason: 'limits-invalid' },
    );
    expect(evaluateMergeSize(makeInput({
      changedFiles: 10,
      changedLines: 100,
      files: [makeFile({ changedLines: invalid })],
      description: '',
    }))).toEqual({ outcome: 'undecided', reason: 'limits-invalid' });
  }

  for (const limit of ['warnFiles', 'warnLines', 'refuseFiles'] as const) {
    const invalidLimits: MergeSizeLimits = { ...MERGE_SIZE_DEFAULT_LIMITS, [limit]: 0 };
    expect(evaluateMergeSize(makeInput({
      changedFiles: 10,
      changedLines: 100,
      description: '',
      limits: invalidLimits,
    }))).toEqual({ outcome: 'undecided', reason: 'limits-invalid' });
  }

  expect(evaluateMergeSize(makeInput({ changedFiles: 10, changedLines: 100, description: '' }))).toEqual(
    { outcome: 'pass', warnings: [], exception: 'none' },
  );
});
