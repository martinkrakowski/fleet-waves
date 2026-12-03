/**
 * Coverage readers turn a check's full combined output into `CheckCoverage`.
 * A reader that finds no count returns `{ ran: false, reason: 'no count in
 * output' }`; they never run anything.
 */

import type { CheckCoverage, CoverageUnitKind } from '../../domain/check-coverage.js';

export type CoverageReaderName = 'vitest-summary' | 'hexagen-lint-json' | 'eslint-json';

/** The one unit kind each reader produces; a declaration with another kind is malformed. */
export const COVERAGE_READER_UNIT_KINDS: Readonly<Record<CoverageReaderName, CoverageUnitKind>> = {
  'vitest-summary': 'tests',
  'hexagen-lint-json': 'files',
  'eslint-json': 'files',
};

export const COVERAGE_READER_NAMES: readonly CoverageReaderName[] = [
  'vitest-summary', 'hexagen-lint-json', 'eslint-json',
];

const NO_COUNT: CheckCoverage = { ran: false, reason: 'no count in output' };

const ESC = String.fromCodePoint(0x1b);
const ANSI_SGR = new RegExp(ESC + '\\[[0-9;]*m', 'g');

export function isCoverageReaderName(value: unknown): value is CoverageReaderName {
  return COVERAGE_READER_NAMES.includes(value as CoverageReaderName);
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_SGR, '');
}

/** A turbo cache replay never counts as a run, in either wording. */
function hasTurboCacheReplay(lines: readonly string[]): boolean {
  return lines.some(
    (line) => /cache hit, replaying/i.test(line) || line.trim().includes('FULL TURBO'),
  );
}

/** Sums the executed counts of ` | `-separated parts; `null` on any invalid part. */
function sumExecutedVitestParts(partsText: string): number | null {
  let executed = 0;
  for (const part of partsText.split(' | ')) {
    const match = /^(\d+) (failed|passed|expected fail|skipped|todo)$/.exec(part);
    if (match === null) {
      return null;
    }
    if (match[2] !== 'skipped' && match[2] !== 'todo') {
      executed += Number(match[1]);
    }
  }
  return executed;
}

/**
 * Executes tests reported by one `Tests  ` summary line, or `null` when the
 * line is not a well-formed vitest tests summary. `no tests` counts as `0`.
 */
function parseVitestTestsLine(rawLine: string): number | null {
  const line = rawLine.trimEnd();
  const at = line.indexOf('Tests  ');
  if (at === -1 || (at > 0 && line[at - 1] !== ' ')) {
    return null;
  }
  const rest = line.slice(at + 'Tests  '.length).trim();
  if (rest === 'no tests') {
    return 0;
  }
  if (!rest.endsWith(')')) {
    return null;
  }
  const open = rest.lastIndexOf(' (');
  if (open === -1) {
    return null;
  }
  const totalText = rest.slice(open + 2, rest.length - 1);
  if (!/^\d+$/.test(totalText)) {
    return null;
  }
  return sumExecutedVitestParts(rest.slice(0, open));
}

/**
 * A declared vitest-summary procedure should run with `--force` (or a
 * non-cached task). A replay never counts.
 */
export function readVitestSummaryCoverage(output: string): CheckCoverage {
  const lines = stripAnsi(output).split('\n');
  if (hasTurboCacheReplay(lines)) {
    return { ran: false, reason: 'turbo cache replay' };
  }
  let found = false;
  let total = 0;
  for (const rawLine of lines) {
    const executed = parseVitestTestsLine(rawLine);
    if (executed === null) {
      continue;
    }
    found = true;
    total += executed;
  }
  if (!found) {
    return { ...NO_COUNT };
  }
  if (!Number.isSafeInteger(total)) {
    return { ran: false, reason: 'count out of range' };
  }
  return { ran: true, unitKind: 'tests', units: total };
}

export function readHexagenLintJsonCoverage(output: string): CheckCoverage {
  let filesScanned: number | undefined;
  for (const rawLine of stripAnsi(output).split('\n')) {
    const open = rawLine.indexOf('{');
    if (open === -1) {
      continue;
    }
    const candidate = rawLine.slice(open).trim();
    if (!candidate.endsWith('}')) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.introduced) || !Array.isArray(record.fresh)) {
      continue;
    }
    const scanned = record.filesScanned;
    if (typeof scanned !== 'number' || !Number.isSafeInteger(scanned) || scanned < 0) {
      continue;
    }
    filesScanned = scanned;
  }
  return filesScanned === undefined
    ? { ...NO_COUNT }
    : { ran: true, unitKind: 'files', units: filesScanned };
}

type EslintFileEntry = { filePath: string; messages: unknown[] };

/** Every element of an accepted ESLint JSON array must look like a file record. */
function isValidEslintFileEntry(element: unknown): element is EslintFileEntry {
  return (
    typeof element === 'object' &&
    element !== null &&
    typeof (element as { filePath?: unknown }).filePath === 'string' &&
    Array.isArray((element as { messages?: unknown }).messages)
  );
}

/**
 * The ESLint JSON array on one output line, or `undefined` when the line
 * carries no well-formed array of file entries.
 */
function parseEslintJsonLine(rawLine: string): unknown[] | undefined {
  const open = rawLine.indexOf('[');
  if (open === -1) {
    return undefined;
  }
  const candidate = rawLine.slice(open).trim();
  if (!candidate.endsWith(']')) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || !parsed.every(isValidEslintFileEntry)) {
    return undefined;
  }
  return parsed;
}

/** The single `File ignored...` warning ESLint emits for skipped files. */
function isIgnoredEslintEntry(messages: unknown[]): boolean {
  return (
    messages.length === 1 &&
    (messages[0] as { ruleId?: unknown }).ruleId === null &&
    typeof (messages[0] as { message?: unknown }).message === 'string' &&
    (messages[0] as { message: string }).message.startsWith('File ignored')
  );
}

export function readEslintJsonCoverage(output: string): CheckCoverage {
  let accepted: unknown[] | undefined;
  for (const rawLine of stripAnsi(output).split('\n')) {
    const parsed = parseEslintJsonLine(rawLine);
    if (parsed !== undefined) {
      accepted = parsed;
    }
  }
  if (accepted === undefined) {
    return { ...NO_COUNT };
  }
  let units = 0;
  for (const element of accepted) {
    if (!isIgnoredEslintEntry((element as EslintFileEntry).messages)) {
      units += 1;
    }
  }
  return { ran: true, unitKind: 'files', units };
}

export function readCheckCoverage(reader: CoverageReaderName, output: string): CheckCoverage {
  try {
    switch (reader) {
      case 'vitest-summary':
        return readVitestSummaryCoverage(output);
      case 'hexagen-lint-json':
        return readHexagenLintJsonCoverage(output);
      case 'eslint-json':
        return readEslintJsonCoverage(output);
    }
  } catch {
    return { ran: false, reason: 'coverage reader failed' };
  }
}
