/**
 * MUTPROOF-1 (SX22): pure rules for a mutation proof. `partitionDiff` splits a
 * colourless `git diff` into its source and test parts; `judgeMutation` decides
 * whether two test runs, one with the change and one without its source part,
 * prove the tests. Pure: no I/O, and every input is a checked primitive.
 */

/** The largest diff this rule will read. */
export const MUTATION_DIFF_MAX_LENGTH = 4_000_000;

export type MutationRunResult = 'pass' | 'fail' | 'error' | 'timeout';

export type MutationVerdict = 'proves' | 'vacuous' | 'inconclusive' | 'not-applicable';

export type MutationReason =
  | 'invalid-input'
  | 'no-source-change'
  | 'binary-source-only'
  | 'baseline-not-green'
  | 'mutated-run-broke'
  | 'no-tests-selected'
  | 'test-failed-without-change'
  | 'test-count-changed'
  | 'binary-source-not-reverted'
  | 'test-passed-without-change';

export interface MutationJudgement {
  readonly verdict: MutationVerdict;
  readonly reason: MutationReason;
}

export type PartitionFailure = {
  readonly ok: false;
  readonly reason: 'invalid-input' | 'too-large' | 'malformed';
};

export interface PartitionSuccess {
  readonly ok: true;
  readonly sourcePatch: string;
  readonly testPatch: string;
  readonly sourceSections: number;
  readonly testSections: number;
  readonly binarySourceSections: number;
}

export type PartitionResult = PartitionSuccess | PartitionFailure;

const INVALID_PARTITION: PartitionFailure = { ok: false, reason: 'invalid-input' };
const TOO_LARGE: PartitionFailure = { ok: false, reason: 'too-large' };
const MALFORMED: PartitionFailure = { ok: false, reason: 'malformed' };
const EMPTY_PARTITION: PartitionSuccess = {
  ok: true,
  sourcePatch: '',
  testPatch: '',
  sourceSections: 0,
  testSections: 0,
  binarySourceSections: 0,
};

const INVALID_JUDGEMENT: MutationJudgement = { verdict: 'inconclusive', reason: 'invalid-input' };
const NOT_APPLICABLE: MutationJudgement = { verdict: 'not-applicable', reason: 'no-source-change' };
const BINARY_SOURCE_ONLY: MutationJudgement = { verdict: 'inconclusive', reason: 'binary-source-only' };
const BASELINE_NOT_GREEN: MutationJudgement = { verdict: 'inconclusive', reason: 'baseline-not-green' };
const MUTATED_RUN_BROKE: MutationJudgement = { verdict: 'inconclusive', reason: 'mutated-run-broke' };
const NO_TESTS_SELECTED: MutationJudgement = { verdict: 'inconclusive', reason: 'no-tests-selected' };
const PROVES: MutationJudgement = { verdict: 'proves', reason: 'test-failed-without-change' };
const TEST_COUNT_CHANGED: MutationJudgement = { verdict: 'inconclusive', reason: 'test-count-changed' };
const BINARY_SOURCE_NOT_REVERTED: MutationJudgement = {
  verdict: 'inconclusive',
  reason: 'binary-source-not-reverted',
};
const VACUOUS: MutationJudgement = { verdict: 'vacuous', reason: 'test-passed-without-change' };

interface Section {
  lines: string[];
  headerPath: string | null;
  dashPaths: string[];
  renamePaths: string[];
  binary: boolean;
  hunkOld: number;
  hunkNew: number;
  inHunk: boolean;
}

interface Finalized {
  text: string;
  isTest: boolean;
  isBinary: boolean;
}

interface Tally {
  sourceParts: string[];
  testParts: string[];
  sourceSections: number;
  testSections: number;
  binarySourceSections: number;
}

interface ScanState {
  tally: Tally;
  current: Section | null;
}

type HunkStep = 'consumed' | 'finished' | 'malformed';

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function readInt(line: string, start: number): { value: number; end: number } | null {
  if (start >= line.length || !isDigit(line.charCodeAt(start))) {
    return null;
  }
  let end = start;
  while (end < line.length && isDigit(line.charCodeAt(end))) {
    end++;
  }
  const value = Number(line.slice(start, end));
  if (!Number.isSafeInteger(value)) {
    return null;
  }
  return { value, end };
}

function readHunkField(line: string, start: number): { count: number; end: number } | null {
  const first = readInt(line, start);
  if (first === null) {
    return null;
  }
  let end = first.end;
  let count = 1;
  if (line[end] === ',') {
    const second = readInt(line, end + 1);
    if (second === null) {
      return null;
    }
    count = second.value;
    end = second.end;
  }
  return { count, end };
}

function parseHunkHeader(line: string): [number, number] | null {
  if (!line.startsWith('@@ ')) {
    return null;
  }
  let i = 3;
  if (line[i] !== '-') {
    return null;
  }
  const oldField = readHunkField(line, i + 1);
  if (oldField === null) {
    return null;
  }
  i = oldField.end;
  if (line[i] !== ' ') {
    return null;
  }
  i++;
  if (line[i] !== '+') {
    return null;
  }
  const newField = readHunkField(line, i + 1);
  if (newField === null) {
    return null;
  }
  // The header closes with ` @@`, at end of line or before git's section context.
  const closing = line.slice(newField.end);
  if (!closing.startsWith(' @@')) {
    return null;
  }
  const context = closing.slice(3);
  if (context.length > 0 && context[0] !== ' ') {
    return null;
  }
  return [oldField.count, newField.count];
}

function consumeHunkLine(section: Section, line: string): boolean {
  if (line.startsWith(' ')) {
    if (section.hunkOld === 0 || section.hunkNew === 0) {
      return false;
    }
    section.hunkOld--;
    section.hunkNew--;
    return true;
  }
  if (line.startsWith('-')) {
    if (section.hunkOld === 0) {
      return false;
    }
    section.hunkOld--;
    return true;
  }
  if (line.startsWith('+')) {
    if (section.hunkNew === 0) {
      return false;
    }
    section.hunkNew--;
    return true;
  }
  return false;
}

function stepHunk(raw: string, line: string, section: Section): HunkStep {
  if (line.startsWith('\\')) {
    section.lines.push(raw);
    return 'consumed';
  }
  if (section.hunkOld === 0 && section.hunkNew === 0) {
    return 'finished';
  }
  if (!consumeHunkLine(section, line)) {
    return 'malformed';
  }
  section.lines.push(raw);
  return 'consumed';
}

function readQuoted(rest: string): { text: string; end: number } | null {
  if (rest[0] !== '"') {
    return null;
  }
  let i = 1;
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { text: rest.slice(1, i), end: i + 1 };
    }
    i++;
  }
  return null;
}

function pathFromMarker(line: string, marker: string): string | null {
  let rest = line.slice(marker.length);
  if (rest.endsWith('\r')) {
    rest = rest.slice(0, -1);
  }
  if (rest === '/dev/null') {
    return null;
  }
  if (rest.startsWith('"')) {
    const quoted = readQuoted(rest);
    return quoted === null ? null : quoted.text;
  }
  const tab = rest.indexOf('\t');
  if (tab !== -1) {
    rest = rest.slice(0, tab);
  }
  return rest.length === 0 ? null : rest;
}

const PATH_MARKERS: ReadonlyArray<{ readonly prefix: string; readonly rename: boolean }> = [
  { prefix: '--- ', rename: false },
  { prefix: '+++ ', rename: false },
  { prefix: 'rename from ', rename: true },
  { prefix: 'rename to ', rename: true },
  { prefix: 'copy from ', rename: true },
  { prefix: 'copy to ', rename: true },
];

function readPathLine(section: Section, line: string): void {
  for (const marker of PATH_MARKERS) {
    if (line.startsWith(marker.prefix)) {
      const path = pathFromMarker(line, marker.prefix);
      if (path !== null) {
        if (marker.rename) {
          section.renamePaths.push(path);
        } else {
          section.dashPaths.push(path);
        }
      }
      return;
    }
  }
}

function firstToken(rest: string): { token: string; end: number } | null {
  if (rest.length === 0) {
    return null;
  }
  if (rest[0] === '"') {
    const quoted = readQuoted(rest);
    return quoted === null ? null : { token: quoted.text, end: quoted.end };
  }
  const space = rest.indexOf(' ');
  const end = space === -1 ? rest.length : space;
  return { token: rest.slice(0, end), end };
}

function normalizeHeaderPath(path: string): string | null {
  if (path.startsWith('a/')) {
    return path.slice(2);
  }
  if (path.startsWith('b/')) {
    return path.slice(2);
  }
  return null;
}

/**
 * `diff --git a/<p> b/<p>` where `<p>` contains spaces: the two halves are
 * equal, so the length fixes the split. One linear comparison, no backtracking.
 */
function identicalHeaderPath(rest: string): string | null {
  if (!rest.startsWith('a/')) {
    return null;
  }
  const remaining = rest.length - 5;
  if (remaining <= 0 || remaining % 2 !== 0) {
    return null;
  }
  const split = 2 + remaining / 2;
  if (rest[split] !== ' ' || rest[split + 1] !== 'b' || rest[split + 2] !== '/') {
    return null;
  }
  const left = rest.slice(2, split);
  const right = rest.slice(split + 3);
  return left === right ? left : null;
}

function parseHeaderPaths(line: string): string | null {
  const rest = line.slice('diff --git '.length);
  const first = firstToken(rest);
  if (first !== null) {
    const afterFirst = rest.slice(first.end).trimStart();
    const second = firstToken(afterFirst);
    if (second !== null) {
      const left = normalizeHeaderPath(first.token);
      const right = normalizeHeaderPath(second.token);
      if (left !== null && right !== null && left === right) {
        return left;
      }
    }
  }
  return identicalHeaderPath(rest);
}

function isTestPath(path: string): boolean {
  const parts = path.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (part === '__tests__' || part === 'tests' || part === 'test') {
      return true;
    }
  }
  const fileName = parts[parts.length - 1];
  return fileName.includes('.test.') || fileName.includes('.spec.');
}

function finalizeSection(section: Section): Finalized | null {
  if (section.inHunk && (section.hunkOld > 0 || section.hunkNew > 0)) {
    return null;
  }
  let paths: string[];
  if (section.dashPaths.length > 0) {
    paths = section.dashPaths;
  } else if (section.renamePaths.length > 0) {
    paths = section.renamePaths;
  } else if (section.headerPath !== null) {
    paths = [section.headerPath];
  } else {
    return null;
  }
  if (paths.length === 0) {
    return null;
  }
  return {
    text: section.lines.join(''),
    isTest: paths.every(isTestPath),
    isBinary: section.binary,
  };
}

function addSection(tally: Tally, finalized: Finalized): void {
  if (finalized.isTest) {
    tally.testParts.push(finalized.text);
    tally.testSections++;
  } else if (finalized.isBinary) {
    tally.binarySourceSections++;
  } else {
    tally.sourceParts.push(finalized.text);
    tally.sourceSections++;
  }
}

function startSection(raw: string, line: string, state: ScanState): boolean {
  const current = state.current;
  if (current !== null) {
    const finalized = finalizeSection(current);
    if (finalized === null) {
      return false;
    }
    addSection(state.tally, finalized);
  }
  state.current = {
    lines: [raw],
    headerPath: parseHeaderPaths(line),
    dashPaths: [],
    renamePaths: [],
    binary: false,
    hunkOld: 0,
    hunkNew: 0,
    inHunk: false,
  };
  return true;
}

function startHunk(line: string, section: Section): boolean {
  const counts = parseHunkHeader(line);
  if (counts === null) {
    return false;
  }
  section.inHunk = true;
  section.hunkOld = counts[0];
  section.hunkNew = counts[1];
  return true;
}

function handleLine(raw: string, line: string, state: ScanState): boolean {
  const current = state.current;
  if (current !== null && current.inHunk) {
    const step = stepHunk(raw, line, current);
    if (step === 'malformed') {
      return false;
    }
    if (step === 'consumed') {
      return true;
    }
    current.inHunk = false;
  }
  if (line.startsWith('diff --git ')) {
    return startSection(raw, line, state);
  }
  if (line.startsWith('diff --cc')) {
    return false;
  }
  if (current === null) {
    return false;
  }
  current.lines.push(raw);
  if (line.startsWith('@@ ')) {
    return startHunk(line, current);
  }
  readPathLine(current, line);
  if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
    current.binary = true;
  }
  return true;
}

function parseDiff(diff: string): PartitionResult {
  const state: ScanState = {
    tally: {
      sourceParts: [],
      testParts: [],
      sourceSections: 0,
      testSections: 0,
      binarySourceSections: 0,
    },
    current: null,
  };
  let pos = 0;
  while (pos < diff.length) {
    let end = diff.indexOf('\n', pos);
    if (end === -1) {
      end = diff.length;
    } else {
      end++;
    }
    const raw = diff.slice(pos, end);
    const line = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    pos = end;
    if (!handleLine(raw, line, state)) {
      return MALFORMED;
    }
  }
  const current = state.current;
  if (current !== null) {
    const finalized = finalizeSection(current);
    if (finalized === null) {
      return MALFORMED;
    }
    addSection(state.tally, finalized);
  }
  const tally = state.tally;
  return {
    ok: true,
    sourcePatch: tally.sourceParts.join(''),
    testPatch: tally.testParts.join(''),
    sourceSections: tally.sourceSections,
    testSections: tally.testSections,
    binarySourceSections: tally.binarySourceSections,
  };
}

/**
 * The source part and the test part of a colourless `git diff`, byte for byte.
 * A non-string, an over-long string or an unreadable diff is a typed refusal.
 */
export function partitionDiff(diff: unknown): PartitionResult {
  if (typeof diff !== 'string') {
    return INVALID_PARTITION;
  }
  if (diff.length > MUTATION_DIFF_MAX_LENGTH) {
    return TOO_LARGE;
  }
  if (diff.length === 0) {
    return EMPTY_PARTITION;
  }
  return parseDiff(diff);
}

function readCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function readResult(value: unknown): MutationRunResult | null {
  if (typeof value !== 'string') {
    return null;
  }
  if (value === 'pass' || value === 'fail' || value === 'error' || value === 'timeout') {
    return value;
  }
  return null;
}

/**
 * Decide what two test runs prove, in the table's order. The first matching
 * row wins; anything not understood is inconclusive, never proof.
 */
export function judgeMutation(
  sourceSections: unknown,
  binarySourceSections: unknown,
  baselineResult: unknown,
  baselineTestsRun: unknown,
  mutatedResult: unknown,
  mutatedTestsRun: unknown,
): MutationJudgement {
  const source = readCount(sourceSections);
  const binaries = readCount(binarySourceSections);
  const baseline = readResult(baselineResult);
  const baselineCount = readCount(baselineTestsRun);
  const mutated = readResult(mutatedResult);
  const mutatedCount = readCount(mutatedTestsRun);
  if (
    source === null ||
    binaries === null ||
    baseline === null ||
    baselineCount === null ||
    mutated === null ||
    mutatedCount === null
  ) {
    return INVALID_JUDGEMENT;
  }
  if (source === 0 && binaries === 0) {
    return NOT_APPLICABLE;
  }
  if (source === 0) {
    return BINARY_SOURCE_ONLY;
  }
  if (baseline !== 'pass' || baselineCount === 0) {
    return BASELINE_NOT_GREEN;
  }
  if (mutated === 'error' || mutated === 'timeout') {
    return MUTATED_RUN_BROKE;
  }
  if (mutatedCount === 0) {
    return NO_TESTS_SELECTED;
  }
  if (mutated === 'fail' && mutatedCount > 0) {
    return PROVES;
  }
  if (baselineCount !== mutatedCount) {
    return TEST_COUNT_CHANGED;
  }
  if (binaries > 0) {
    return BINARY_SOURCE_NOT_REVERTED;
  }
  return VACUOUS;
}
