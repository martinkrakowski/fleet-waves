/**
 * The tier a planning document declares for one work unit, compared with the
 * tier a run carries. Declarations are read from bold heading lines, `Tier`
 * tables and `Disposition` tables. Only `match` is agreement: an absent unit,
 * conflicting declarations and refused input never default to a tier.
 *
 * The input is read once through `snapshotPlainData`. Cost is one linear pass
 * over the document, holding at most 8 line numbers and one capped source line.
 */

import { snapshotPlainData, type IsProxy, type PlainDataRefusalReason } from '@fleet/shared';

export type DeclaredTier = 0 | 1 | 2;

type RefusedReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'invalid-document'
  | 'document-too-large'
  | 'invalid-unit'
  | 'invalid-carried-tier';

export type DeclaredRunTierResult =
  | { readonly outcome: 'match'; readonly tier: 1 | 2; readonly line: number; readonly sourceLine: string }
  | { readonly outcome: 'disagree'; readonly carried: 1 | 2; readonly declared: DeclaredTier; readonly line: number; readonly sourceLine: string }
  | { readonly outcome: 'unknown'; readonly reason: 'unit-absent' | 'conflicting-declarations'; readonly lines: readonly number[] }
  | { readonly outcome: 'refused'; readonly reason: RefusedReason };

export const MAX_DECLARED_TIER_DOCUMENT_LENGTH = 1_048_576;

const MAX_REPORTED_LINES = 8;
const MAX_SOURCE_LINE_LENGTH = 500;

const UNIT_ID = /^[A-Z]$|^[A-Z][A-Za-z0-9-]{0,30}[A-Za-z0-9]$/;
const TOKEN_CHARACTER = /^[A-Za-z0-9-]$/;
/** Maximal runs of `TOKEN_CHARACTER`, so that every rule shares one token boundary. */
const TOKEN_RUN = /[A-Za-z0-9-]+/g;
/** A tier written as one token; the second group is a suffix, which makes it ambiguous. */
const JOINED_TIER = /^(?:T|[Tt]ier-?)([012])(?!\d)(.*)$/;
const SPACED_TIER = /^([012])(?!\d)(.*)$/;
const TIER_WORD = /^[Tt]iers?$/;
const SINGLE_DIGIT = /^\d$/;
/** A digit after `×` counts units; it names no tier. */
const COUNT_SIGN = '×';
const WHITESPACE = /\s/;
const ONLY_WHITESPACE = /^\s+$/;
const CLAUSE_PUNCTUATION = /[,;:.]/;
const DIGIT = /\d/;
const LEADING_TIER = /^Tier [012](?!\d)/;
/** A dropped or merged row may still name a tier, so only a row starting with `keep` outlives the word. */
const RETIRING_WORD = /\b(?:drop|merg)/i;
const KEPT_ROW = /^[*_~\s]*keep\b/i;
/** Indentation, the fence itself, and whatever follows it on the line. */
const CODE_FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
/** A closing fence sits at most this far from the margin, or from an indented opener. */
const FENCE_INDENT_SLACK = 3;
const BLANK = /^[ \t]*$/;
const SEPARATOR_CELL = /^:?-+:?$/;
const CELL_DIVIDER = /(?<!\\)\|/;

type Declaration = DeclaredTier | 'ambiguous';

interface Request {
  readonly documentText: string;
  readonly unitId: string;
  readonly carriedTier: 1 | 2;
}

interface TableColumns {
  readonly kind: 'tier' | 'disposition';
  readonly unit: number;
  readonly value: number;
}

/** `undefined`: not inside a table. `null`: inside a table that declares nothing. */
type TableState = TableColumns | null | undefined;

interface Findings {
  readonly lines: number[];
  tier: DeclaredTier | undefined;
  sourceLine: string;
  conflicting: boolean;
}

function refused(reason: RefusedReason): DeclaredRunTierResult {
  return { outcome: 'refused', reason };
}

function snapshotRefusal(reason: PlainDataRefusalReason, path: string | null): RefusedReason {
  // The limits are constants, so `invalid-limits` means the injected detector
  // threw or misreported while reading them.
  if (reason === 'accessor' || reason === 'hostile' || reason === 'detector-threw' || reason === 'invalid-limits') {
    return 'hostile-input';
  }
  if (reason === 'proxy') {
    if (path === null) return 'hostile-input';
    if (path === 'documentText') return 'invalid-document';
    if (path === 'carriedTier') return 'invalid-carried-tier';
  }
  if (reason === 'too-long' && path === 'documentText') {
    return 'document-too-large';
  }
  return 'invalid-input';
}

function hasExactKeys(value: object): boolean {
  const keys = Object.keys(value);
  return keys.length === 3
    && keys.includes('documentText')
    && keys.includes('unitId')
    && keys.includes('carriedTier');
}

function readRequest(input: unknown, isProxy: IsProxy): Request | RefusedReason {
  const snapshot = snapshotPlainData(input, isProxy, {
    maxDepth: 1,
    maxKeys: 3,
    maxArrayLength: 0,
    maxNodes: 8,
    maxStringLength: MAX_DECLARED_TIER_DOCUMENT_LENGTH,
  });
  if (!snapshot.ok) return snapshotRefusal(snapshot.reason, snapshot.path);
  const { value } = snapshot;
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !hasExactKeys(value)) {
    return 'invalid-input';
  }
  return readFields(value as Readonly<Record<string, unknown>>);
}

function readFields(record: Readonly<Record<string, unknown>>): Request | RefusedReason {
  const { documentText, unitId, carriedTier } = record;
  if (typeof documentText !== 'string') return 'invalid-document';
  if (documentText.length > MAX_DECLARED_TIER_DOCUMENT_LENGTH) return 'document-too-large';
  if (typeof unitId !== 'string' || !UNIT_ID.test(unitId)) return 'invalid-unit';
  if (carriedTier !== 1 && carriedTier !== 2) return 'invalid-carried-tier';
  return { documentText, unitId, carriedTier };
}

function isBoundary(character: string | undefined): boolean {
  return character === undefined || !TOKEN_CHARACTER.test(character);
}

function containsToken(text: string, token: string): boolean {
  let at = text.indexOf(token);
  while (at !== -1) {
    if (isBoundary(text[at - 1]) && isBoundary(text[at + token.length])) return true;
    at = text.indexOf(token, at + 1);
  }
  return false;
}

interface TierMention {
  readonly tier: string;
  readonly suffix: string;
  /** A slash stands between the tier word and its digit. */
  readonly slashed: boolean;
  /** A suffixed word reached across punctuation, which may be prose. */
  readonly loose: boolean;
  readonly start: number;
  readonly end: number;
}

function tierMention(
  text: string,
  run: RegExpExecArray,
  next: RegExpExecArray | undefined,
): TierMention | undefined {
  const spaced = TIER_WORD.test(run[0]);
  const source = spaced ? next : run;
  const found = source && (spaced ? SPACED_TIER : JOINED_TIER).exec(source[0]);
  if (!source || !found) return undefined;
  const [, tier = '', suffix = ''] = found;
  const gap = spaced ? text.slice(run.index + run[0].length, source.index) : '';
  return {
    tier,
    suffix,
    slashed: gap.includes('/'),
    loose: suffix !== '' && !DIGIT.test(suffix) && !ONLY_WHITESPACE.test(gap) && CLAUSE_PUNCTUATION.test(gap),
    start: run.index,
    end: source.index + source[0].length,
  };
}

/** A loose mention adds no doubt when the same tier is also named outright. */
function withoutProse(mentions: readonly TierMention[]): TierMention[] {
  const firm = new Set(mentions.filter(({ loose }) => !loose).map(({ tier }) => tier));
  return mentions.filter(({ loose, tier }) => !loose || !firm.has(tier));
}

/**
 * The nearest non-space character from `at`, walking by `step`. Only whitespace
 * is stepped over, so calls between tokens stay linear over the whole text.
 */
function nearestCharacter(text: string, at: number, step: 1 | -1): string | undefined {
  let index = at;
  while (WHITESPACE.test(text[index] ?? '')) index += step;
  return text[index];
}

function hasAlternative(text: string, mention: TierMention): boolean {
  return mention.slashed
    || mention.suffix !== ''
    || nearestCharacter(text, mention.start - 1, -1) === '/'
    || nearestCharacter(text, mention.end, 1) === '/';
}

function isDoubtful(text: string, runs: readonly RegExpExecArray[], mentions: readonly TierMention[]): boolean {
  const tier = mentions[0]?.tier;
  return mentions.some((mention) => mention.tier !== tier || hasAlternative(text, mention))
    || runs.some(({ 0: word, index }) =>
      SINGLE_DIGIT.test(word) && word !== tier && nearestCharacter(text, index - 1, -1) !== COUNT_SIGN);
}

/**
 * The one rule for a heading parenthetical or a disposition cell. Text that
 * names a tier is ambiguous when any other tier or lone digit differs from it,
 * or a tier carries a slash or a suffix.
 */
function namedTier(text: string): Declaration | undefined {
  const runs = Array.from(text.matchAll(TOKEN_RUN));
  const mentions = withoutProse(runs.flatMap((run, index) => tierMention(text, run, runs[index + 1]) ?? []));
  const [first] = mentions;
  if (first === undefined) return undefined;
  return isDoubtful(text, runs, mentions) ? 'ambiguous' : (Number(first.tier) as DeclaredTier);
}

/** A `Tier` cell also names a tier with a bare digit, which `2 (data)` alone does not declare. */
function isDoubtfulTierCell(cell: string): boolean {
  const runs = Array.from(cell.matchAll(TOKEN_RUN));
  const mentions = runs.flatMap((run) => {
    const found = SPACED_TIER.exec(run[0]) ?? JOINED_TIER.exec(run[0]);
    if (!found) return [];
    const [, tier = '', suffix = ''] = found;
    return [{ tier, suffix, slashed: false, loose: false, start: run.index, end: run.index + run[0].length }];
  });
  return mentions.length > 0 && isDoubtful(cell, runs, mentions);
}

/** Top-level parentheticals; one left open runs to the end of the line. */
function parentheticals(line: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < line.length; at += 1) {
    if (line[at] === '(') {
      if (depth === 0) start = at + 1;
      depth += 1;
    } else if (line[at] === ')' && depth > 0) {
      depth -= 1;
      if (depth === 0) found.push(line.slice(start, at));
    }
  }
  if (depth > 0) found.push(line.slice(start));
  return found;
}

function headingDeclarations(line: string, unitId: string): Declaration[] {
  const text = line.trimStart();
  if (!text.startsWith(`**${unitId}`) || !isBoundary(text[unitId.length + 2])) return [];
  return parentheticals(text).flatMap((content): Declaration[] => {
    const named = namedTier(content);
    if (named === undefined) return [];
    return named === 'ambiguous' || LEADING_TIER.test(content) ? [named] : [];
  });
}

function tableCells(line: string): string[] {
  const cells = line.trim().split(CELL_DIVIDER);
  cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map((cell) => cell.trim());
}

function tableColumns(header: readonly string[]): TableColumns | null {
  const unit = header.indexOf('Unit');
  const tier = header.indexOf('Tier');
  if (tier !== -1) {
    const tierUnit = unit === -1 ? header.indexOf('Lane') : unit;
    return tierUnit === -1 ? null : { kind: 'tier', unit: tierUnit, value: tier };
  }
  const disposition = header.indexOf('Disposition');
  return disposition === -1 || unit === -1 ? null : { kind: 'disposition', unit, value: disposition };
}

function tierRowDeclaration(unitCell: string, tierCell: string, unitId: string): Declaration[] {
  if (unitCell !== unitId && !unitCell.startsWith(`${unitId}:`)) return [];
  if (tierCell === '0' || tierCell === '1' || tierCell === '2') {
    return [Number(tierCell) as DeclaredTier];
  }
  return isDoubtfulTierCell(tierCell) ? ['ambiguous'] : [];
}

function isRetired(disposition: string): boolean {
  return RETIRING_WORD.test(disposition) && !KEPT_ROW.test(disposition);
}

function dispositionRowDeclaration(unitCell: string, disposition: string, unitId: string): Declaration[] {
  if (!containsToken(unitCell, unitId) || isRetired(disposition)) return [];
  const named = namedTier(disposition);
  if (named === undefined) return [];
  // Only a `T` token declares from a cell; spelled-out tiers can only raise doubt.
  return named === 'ambiguous' || containsToken(disposition, `T${named}`) ? [named] : [];
}

function rowDeclarations(columns: TableColumns, cells: readonly string[], unitId: string): Declaration[] {
  const unitCell = cells[columns.unit] ?? '';
  const valueCell = cells[columns.value] ?? '';
  return columns.kind === 'tier'
    ? tierRowDeclaration(unitCell, valueCell, unitId)
    : dispositionRowDeclaration(unitCell, valueCell, unitId);
}

function readLine(
  line: string,
  table: TableState,
  unitId: string,
): { readonly table: TableState; readonly declarations: readonly Declaration[] } {
  if (!line.trimStart().startsWith('|')) {
    return { table: undefined, declarations: headingDeclarations(line, unitId) };
  }
  const cells = tableCells(line);
  if (cells.every((cell) => SEPARATOR_CELL.test(cell))) return { table, declarations: [] };
  if (table === undefined) return { table: tableColumns(cells), declarations: [] };
  return { table, declarations: table === null ? [] : rowDeclarations(table, cells, unitId) };
}

function record(findings: Findings, declaration: Declaration, line: number, source: string): void {
  if (findings.lines.length < MAX_REPORTED_LINES && findings.lines.at(-1) !== line) {
    findings.lines.push(line);
  }
  if (declaration === 'ambiguous') {
    findings.conflicting = true;
  } else if (findings.tier === undefined) {
    findings.tier = declaration;
    findings.sourceLine = source.slice(0, MAX_SOURCE_LINE_LENGTH);
  } else if (findings.tier !== declaration) {
    findings.conflicting = true;
  }
}

/** The open code fence, if any. */
interface Fence {
  readonly marker: string;
  readonly indent: number;
}

function closesFence(open: Fence, indent: number, marker: string, rest: string): boolean {
  const nearMargin = open.indent <= FENCE_INDENT_SLACK
    ? indent <= FENCE_INDENT_SLACK
    : Math.abs(indent - open.indent) <= FENCE_INDENT_SLACK;
  // A marker starts with the open one only if it has its character and at least its length.
  return nearMargin && marker.startsWith(open.marker) && BLANK.test(rest);
}

function nextFence(open: Fence | undefined, line: string): Fence | undefined {
  const found = CODE_FENCE.exec(line);
  if (!found) return open;
  const [, margin = '', marker = '', rest = ''] = found;
  const indent = margin.replaceAll('\t', '    ').length;
  if (open) return closesFence(open, indent, marker, rest) ? undefined : open;
  // A backtick in the info string makes the line an inline code span.
  return marker.startsWith('`') && rest.includes('`') ? undefined : { marker, indent };
}

function scanDocument(documentText: string, unitId: string): Findings {
  const findings: Findings = { lines: [], tier: undefined, sourceLine: '', conflicting: false };
  let table: TableState;
  let lineNumber = 0;
  let fence: Fence | undefined;
  for (const raw of documentText.split('\n')) {
    lineNumber += 1;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    fence = nextFence(fence, line);
    const read = readLine(line, table, unitId);
    table = read.table;
    for (const declaration of read.declarations) {
      // An example inside a code fence is never taken as a tier.
      record(findings, fence ? 'ambiguous' : declaration, lineNumber, line);
    }
  }
  return findings;
}

function compare(findings: Findings, carried: 1 | 2): DeclaredRunTierResult {
  const { lines, tier: declared, sourceLine, conflicting } = findings;
  if (conflicting) return { outcome: 'unknown', reason: 'conflicting-declarations', lines };
  const [line] = lines;
  if (declared === undefined || line === undefined) {
    return { outcome: 'unknown', reason: 'unit-absent', lines: [] };
  }
  return declared === carried
    ? { outcome: 'match', tier: carried, line, sourceLine }
    : { outcome: 'disagree', carried, declared, line, sourceLine };
}

export function checkDeclaredRunTier(
  input: unknown,
  isProxy: IsProxy = () => false,
): DeclaredRunTierResult {
  const request = readRequest(input, isProxy);
  if (typeof request === 'string') return refused(request);
  return compare(scanDocument(request.documentText, request.unitId), request.carriedTier);
}
