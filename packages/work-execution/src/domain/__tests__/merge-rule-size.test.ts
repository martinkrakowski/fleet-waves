import { describe, expect, it } from 'vitest';

import {
  evaluateMergeSize,
  MERGE_SIZE_DEFAULT_LIMITS,
  type MergeSizeInput,
  type MergeSizeLimits,
  type MergeSizeFile,
} from '../merge-rule-size';

describe('evaluateMergeSize', () => {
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

  describe('passes without a warning at exactly 30 files and 1500 lines', () => {
    it('returns pass with no warnings at exactly 30 files and 1500 lines', () => {
      const input = makeInput({ changedFiles: 30, changedLines: 1500, description: '' });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: [], exception: 'none' });
    });
  });

  describe('warns above each limit and keeps the order of the warnings', () => {
    it('warns files-large when files exceed warnFiles', () => {
      const input = makeInput({ changedFiles: 31, changedLines: 1500, description: '' });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: ['files-large'], exception: 'none' });
    });

    it('warns lines-large when lines exceed warnLines', () => {
      const input = makeInput({ changedFiles: 30, changedLines: 1501, description: '' });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: ['lines-large'], exception: 'none' });
    });

    it('warns both in order when both exceed', () => {
      const input = makeInput({ changedFiles: 31, changedLines: 1501, description: '' });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: ['files-large', 'lines-large'], exception: 'none' });
    });
  });

  describe('refuses at 100 files and passes at 99', () => {
    it('refuses at 100 files', () => {
      const input = makeInput({ changedFiles: 100, changedLines: 1500, description: '' });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'refuse', reason: 'files-oversize', countedFiles: 100 });
    });

    it('passes at 99 files', () => {
      const input = makeInput({ changedFiles: 99, changedLines: 1500, description: '' });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: ['files-large'], exception: 'none' });
    });
  });

  describe('uses the limits it is given', () => {
    it('refuses with custom limits at 5 files', () => {
      const customLimits: MergeSizeLimits = { warnFiles: 1, warnLines: 1, refuseFiles: 5 };
      const input = makeInput({ changedFiles: 5, changedLines: 10, description: '', limits: customLimits });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'refuse', reason: 'files-oversize', countedFiles: 5 });
    });
  });

  describe('leaves out only the files its exception names and still refuses 100 others', () => {
    const files: MergeSizeFile[] = [
      ...Array.from({ length: 100 }, () => makeFile({ status: 'removed', changedLines: 20, generated: true })),
      ...Array.from({ length: 40 }, () => makeFile({ status: 'modified', changedLines: 50, generated: true })),
      ...Array.from({ length: 5 }, () => makeFile({ status: 'added', changedLines: 1, generated: false })),
    ];

    it('passes with both warnings for deletions exception', () => {
      const description = 'Size-exception: deletions, approved by the owner 2024-01-01: some text\r\n';
      const input = makeInput({
        changedFiles: 145,
        changedLines: 100 * 20 + 40 * 50 + 5 * 1,
        files,
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({
        outcome: 'pass',
        warnings: ['files-large', 'lines-large'],
        exception: 'deletions',
      });
    });

    it('refuses with countedFiles 105 for generated exception', () => {
      const description = 'Size-exception: generated, approved by the owner 2024-01-01: some text';
      const input = makeInput({
        changedFiles: 145,
        changedLines: 100 * 20 + 40 * 50 + 5 * 1,
        files,
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({
        outcome: 'refuse',
        reason: 'files-oversize',
        countedFiles: 105,
      });
    });

    it('passes without a warning for deletions and generated exception', () => {
      const description = 'Size-exception: deletions and generated, approved by the owner 2024-01-01: some text';
      const input = makeInput({
        changedFiles: 145,
        changedLines: 100 * 20 + 40 * 50 + 5 * 1,
        files,
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: [], exception: 'deletions and generated' });
    });

    it('refuses with countedFiles 100 for 3 removed plus 100 modified with deletions exception', () => {
      const extraFiles: MergeSizeFile[] = [
        ...Array.from({ length: 3 }, () => makeFile({ status: 'removed', changedLines: 20, generated: true })),
        ...Array.from({ length: 100 }, () => makeFile({ status: 'modified', changedLines: 20, generated: false })),
      ];
      const description = 'Size-exception: deletions, approved by the owner 2024-01-01: some text';
      const input = makeInput({
        changedFiles: 103,
        changedLines: 3 * 20 + 100 * 20,
        files: extraFiles,
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'refuse', reason: 'files-oversize', countedFiles: 100 });
    });
  });

  describe('is undecided when the description could not be read', () => {
    it('returns description-unreadable when description is null', () => {
      const input = makeInput({ changedFiles: 10, changedLines: 100, description: null });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'description-unreadable' });
    });
  });

  describe('is undecided when the listed files are fewer than the changed files or reach 3000', () => {
    it('returns files-incomplete when changed files exceed listed files', () => {
      const description = 'Size-exception: deletions, approved by the owner 2024-01-01: some text';
      const input = makeInput({
        changedFiles: 3,
        changedLines: 30,
        files: [makeFile({ status: 'removed' }), makeFile({ status: 'removed' })],
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'files-incomplete' });
    });

    it('returns files-incomplete when changed files equal 3000', () => {
      const description = 'Size-exception: deletions, approved by the owner 2024-01-01: some text';
      const files3000 = Array.from({ length: 3000 }, () => makeFile({ status: 'removed' }));
      const input = makeInput({
        changedFiles: 3000,
        changedLines: 3000,
        files: files3000,
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'files-incomplete' });
    });

    it('passes at 2999 removed files', () => {
      const description = 'Size-exception: deletions, approved by the owner 2024-01-01: some text';
      const files2999 = Array.from({ length: 2999 }, () => makeFile({ status: 'removed' }));
      const input = makeInput({
        changedFiles: 2999,
        changedLines: 2999,
        files: files2999,
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: [], exception: 'deletions' });
    });

    it('returns files-unreadable when files is null with an exception', () => {
      const description = 'Size-exception: deletions, approved by the owner 2024-01-01: some text';
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        files: null,
        description,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'files-unreadable' });
    });
  });

  describe('does not need the file list without an exception line', () => {
    it('passes with exception none when files is null and no exception line', () => {
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        files: null,
        description: 'A size-exception is not asked for.',
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'pass', warnings: [], exception: 'none' });
    });
  });

  describe('is undecided for a second or a misspelt exception line', () => {
    const validLine = 'Size-exception: deletions, approved by the owner 2024-01-01: some text';

    it('returns exception-malformed for the correct line twice', () => {
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        description: `${validLine}\n${validLine}`,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
    });

    it('returns exception-malformed for the line after "- "', () => {
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        description: `- ${validLine}`,
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
    });

    it('returns exception-malformed for the line with a small "s" at the start', () => {
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        description: 'size-exception: deletions, approved by the owner 2024-01-01: some text',
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
    });

    it('returns exception-malformed for "tests" as the kind', () => {
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        description: 'Size-exception: tests, approved by the owner 2024-01-01: some text',
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
    });

    it('returns exception-malformed for "today" as the date', () => {
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        description: 'Size-exception: deletions, approved by the owner today: some text',
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
    });

    it('returns exception-malformed for no text after the date and colon', () => {
      const input = makeInput({
        changedFiles: 10,
        changedLines: 100,
        description: 'Size-exception: deletions, approved by the owner 2024-01-01:',
      });
      const result = evaluateMergeSize(input);
      expect(result).toEqual({ outcome: 'undecided', reason: 'exception-malformed' });
    });
  });

  describe('is undecided for a limit or a count that is not usable', () => {
    const invalidNumbers = [-1, 1.5, Number.NaN];

    for (const invalid of invalidNumbers) {
      it(`returns limits-invalid when changedFiles is ${invalid}`, () => {
        const input = makeInput({ changedFiles: invalid as unknown as number, changedLines: 100, description: '' });
        const result = evaluateMergeSize(input);
        expect(result).toEqual({ outcome: 'undecided', reason: 'limits-invalid' });
      });

      it(`returns limits-invalid when changedLines is ${invalid}`, () => {
        const input = makeInput({ changedFiles: 10, changedLines: invalid as unknown as number, description: '' });
        const result = evaluateMergeSize(input);
        expect(result).toEqual({ outcome: 'undecided', reason: 'limits-invalid' });
      });

      it(`returns limits-invalid when a file's changedLines is ${invalid}`, () => {
        const input = makeInput({
          changedFiles: 10,
          changedLines: 100,
          files: [makeFile({ changedLines: invalid as unknown as number })],
          description: '',
        });
        const result = evaluateMergeSize(input);
        expect(result).toEqual({ outcome: 'undecided', reason: 'limits-invalid' });
      });
    }

    for (const limit of ['warnFiles', 'warnLines', 'refuseFiles'] as const) {
      it(`returns limits-invalid when ${limit} is 0`, () => {
        const customLimits: MergeSizeLimits = { ...MERGE_SIZE_DEFAULT_LIMITS, [limit]: 0 };
        const input = makeInput({ changedFiles: 10, changedLines: 100, description: '', limits: customLimits });
        const result = evaluateMergeSize(input);
        expect(result).toEqual({ outcome: 'undecided', reason: 'limits-invalid' });
      });
    }
  });
});