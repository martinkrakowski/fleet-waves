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
/** The second group catches a slash alternative or a suffix, which makes the tier ambiguous. */
const HEADING_TIER = /\(Tier ([012])(?!\d)(\s*\/|[A-Za-z-])?/g;
const SLASHED_TIER = /\bT[012]\s*\/|\/\s*T[012]\b/;
/** A dropped or merged row may still name a tier, usually another unit's. */
const RETIRED_ROW = /^[*_~\s]*(?:drop|merge)|\bmerges?\s*(?:→|->)/i;
const AMBIGUOUS_TIER_CELL = /^[012](\s*\/\s*[012])+$/;
const SEPARATOR_CELL = /^:?-+:?$/;
const CELL_DIVIDER = /(?<!\\)\|/;

const DISPOSITION_TOKENS: readonly (readonly [string, DeclaredTier])[] = [
  ['T0', 0],
  ['T1', 1],
  ['T2', 2],
];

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

function headingDeclarations(line: string, unitId: string): Declaration[] {
  const text = line.trimStart();
  if (!text.startsWith(`**${unitId}`) || !isBoundary(text[unitId.length + 2])) return [];
  return Array.from(text.matchAll(HEADING_TIER), (found): Declaration =>
    found[2] === undefined ? (Number(found[1]) as DeclaredTier) : 'ambiguous');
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
  return AMBIGUOUS_TIER_CELL.test(tierCell) ? ['ambiguous'] : [];
}

function dispositionRowDeclaration(unitCell: string, disposition: string, unitId: string): Declaration[] {
  if (!containsToken(unitCell, unitId) || RETIRED_ROW.test(disposition)) return [];
  if (SLASHED_TIER.test(disposition)) return ['ambiguous'];
  const tiers = DISPOSITION_TOKENS
    .filter(([token]) => containsToken(disposition, token))
    .map(([, tier]) => tier);
  return tiers.length > 1 ? ['ambiguous'] : tiers;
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

function scanDocument(documentText: string, unitId: string): Findings {
  const findings: Findings = { lines: [], tier: undefined, sourceLine: '', conflicting: false };
  let table: TableState;
  let lineNumber = 0;
  for (const raw of documentText.split('\n')) {
    lineNumber += 1;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const read = readLine(line, table, unitId);
    table = read.table;
    for (const declaration of read.declarations) {
      record(findings, declaration, lineNumber, line);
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
