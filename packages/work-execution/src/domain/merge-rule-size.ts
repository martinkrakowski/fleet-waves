export interface MergeSizeLimits {
  readonly warnFiles: number;
  readonly warnLines: number;
  readonly refuseFiles: number;
}

export const MERGE_SIZE_DEFAULT_LIMITS: MergeSizeLimits = { warnFiles: 30, warnLines: 1500, refuseFiles: 100 };

/** The forge lists at most this many files of a pull request, so an exception for more cannot be checked. */
export const MERGE_SIZE_MAX_LISTED_FILES = 3000;

export interface MergeSizeFile {
  readonly status: string;
  readonly changedLines: number;
  readonly generated: boolean;
}

export interface MergeSizeInput {
  readonly changedFiles: number;
  readonly changedLines: number;
  /** Every changed file; null when the list could not be read. */
  readonly files: readonly MergeSizeFile[] | null;
  /** The empty text for a pull request without one; null when it could not be read. */
  readonly description: string | null;
  readonly limits: MergeSizeLimits;
}

export type MergeSizeException = 'none' | 'deletions' | 'generated' | 'deletions and generated';

export type MergeSizeUndecidedReason =
  | 'description-unreadable' | 'exception-malformed' | 'files-unreadable' | 'files-incomplete' | 'limits-invalid';
export type MergeSizeResult =
  | { readonly outcome: 'pass'; readonly warnings: readonly ('files-large' | 'lines-large')[]; readonly exception: MergeSizeException }
  | { readonly outcome: 'refuse'; readonly reason: 'files-oversize'; readonly countedFiles: number }
  | { readonly outcome: 'undecided'; readonly reason: MergeSizeUndecidedReason };

/** Every character that a reader of the description may take as the end of a line. */
// eslint-disable-next-line no-control-regex -- the separators of the control range end a line too
const LINE_END = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;
/** The dotless and the dotted capital i count as an i, as they do for a reader that ignores case. */
const EXCEPTION_LINE = /^[^\p{L}\p{N}_]*s[iıİ]ze-except[iıİ]on[^\p{L}\p{N}_]*:/iu;
// eslint-disable-next-line no-control-regex -- the unit separator is no reason
const EXCEPTION_FORM = /^Size-exception: (deletions|generated|deletions and generated), approved by the owner \d{4}-\d{2}-\d{2}: *[^\s\x1f].*$/;

/** A space at the end of a line; a byte order mark is a character like any other. */
function isOuterSpace(character: string): boolean {
  return character === '\x1f' || (character !== '\uFEFF' && character.trim() === '');
}

/** A line without the spaces around it, in one walk from each end. */
function trimLine(line: string): string {
  let start = 0;
  let end = line.length;
  while (start < end && isOuterSpace(line.charAt(start))) {
    start += 1;
  }
  while (end > start && isOuterSpace(line.charAt(end - 1))) {
    end -= 1;
  }
  return line.slice(start, end);
}

function exceptionOf(description: string): MergeSizeException | 'malformed' {
  const lines = description.split(LINE_END).map((line) => trimLine(line)).filter((line) => EXCEPTION_LINE.test(line));
  if (lines.length === 0) {
    return 'none';
  }
  const match = lines.length === 1 ? EXCEPTION_FORM.exec(lines[0]!) : null;
  return match === null ? 'malformed' : (match[1] as MergeSizeException);
}

function isLeftOut(file: MergeSizeFile, exception: MergeSizeException): boolean {
  return file.status === 'removed' ? exception.startsWith('deletions') : file.generated && exception.endsWith('generated');
}

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

function numbersAreUsable({ changedFiles, changedLines, files, limits }: MergeSizeInput): boolean {
  const counts = [changedFiles, changedLines, ...(files ?? []).map((file) => file.changedLines)];
  const limitValues = [limits.warnFiles, limits.warnLines, limits.refuseFiles];
  return counts.every(isCount) && limitValues.every((limit) => isCount(limit) && limit > 0);
}

function judgeCounts(
  countedFiles: number, countedLines: number, exception: MergeSizeException, limits: MergeSizeLimits,
): MergeSizeResult {
  if (countedFiles >= limits.refuseFiles) {
    return { outcome: 'refuse', reason: 'files-oversize', countedFiles };
  }
  const warnings: ('files-large' | 'lines-large')[] = [];
  if (countedFiles > limits.warnFiles) {
    warnings.push('files-large');
  }
  if (countedLines > limits.warnLines) {
    warnings.push('lines-large');
  }
  return { outcome: 'pass', warnings, exception };
}

export function evaluateMergeSize(input: MergeSizeInput): MergeSizeResult {
  const { changedFiles, files, description, limits } = input;
  if (!numbersAreUsable(input)) {
    return { outcome: 'undecided', reason: 'limits-invalid' };
  }
  if (description === null) {
    return { outcome: 'undecided', reason: 'description-unreadable' };
  }
  const exception = exceptionOf(description);
  if (exception === 'malformed') {
    return { outcome: 'undecided', reason: 'exception-malformed' };
  }
  if (exception === 'none') {
    return judgeCounts(changedFiles, input.changedLines, exception, limits);
  }
  if (files === null) {
    return { outcome: 'undecided', reason: 'files-unreadable' };
  }
  if (files.length !== changedFiles || files.length >= MERGE_SIZE_MAX_LISTED_FILES) {
    return { outcome: 'undecided', reason: 'files-incomplete' };
  }
  const counted = files.filter((file) => !isLeftOut(file, exception));
  return judgeCounts(counted.length, counted.reduce((sum, file) => sum + file.changedLines, 0), exception, limits);
}