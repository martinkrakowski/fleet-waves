/**
 * Read-only classification of legacy systemd user timer unit files. The input
 * text is decoded once at the boundary, validated completely, and then only
 * the decoded copy is read. Environment lines are skipped before their values
 * are looked at, and every returned field is fixed or a validated unit name.
 */
import { types } from 'node:util';

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';

export const MAX_TIMER_UNITS = 256;
export const MAX_UNIT_BYTES = 64 * 1024;

const UNIT_NAME_PATTERN = /^[A-Za-z0-9@_.-]{1,128}$/;
const UNMAPPED_SUMMARY = 'Legacy user timer has no mapped daemon job.';

export type LegacyTimerCommandClass =
  | 'train-tick'
  | 'train-watchdog'
  | 'retry-dispatch'
  | 'sentinel'
  | 'stop-after-merge'
  | 'unknown';

export interface LegacyTimerUnitInput {
  readonly unitName: string;
  readonly serviceContent: string;
}

export interface LegacyTimerInventoryEntry {
  readonly unitName: string;
  readonly commandClass: LegacyTimerCommandClass;
  readonly daemonJob: 'merge-pass' | 'unmapped';
}

export interface UnmappedTimerAttention {
  readonly key: string;
  readonly unitName: string;
  readonly summary: string;
}

export type LegacyTimerInventoryResult =
  | {
      readonly ok: true;
      readonly entries: readonly LegacyTimerInventoryEntry[];
      readonly unmappedAttention: readonly UnmappedTimerAttention[];
    }
  | { readonly ok: false; readonly reason: 'invalid-input' };

interface TimerMapping {
  readonly commandClass: LegacyTimerCommandClass;
  readonly daemonJob: 'merge-pass' | 'unmapped';
}

const SCRIPT_TABLE: ReadonlyMap<string, TimerMapping> = new Map([
  ['tick', { commandClass: 'train-tick', daemonJob: 'merge-pass' }],
  ['train-watchdog', { commandClass: 'train-watchdog', daemonJob: 'unmapped' }],
  ['retry-dispatch', { commandClass: 'retry-dispatch', daemonJob: 'unmapped' }],
  ['sentinel', { commandClass: 'sentinel', daemonJob: 'unmapped' }],
  ['stop-after-merge', { commandClass: 'stop-after-merge', daemonJob: 'unmapped' }],
]);

const INVALID_INPUT: LegacyTimerInventoryResult = { ok: false, reason: 'invalid-input' };

function hasLoneSurrogate(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) as number;
    if (code >= 0xd800 && code <= 0xdfff) return true;
  }
  return false;
}

function isWellFormedText(text: string): boolean {
  return !hasLoneSurrogate(text);
}

function hasExactKeys(item: unknown): item is Record<string, unknown> {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
  const keys = Object.keys(item);
  return keys.length === 2 && Object.hasOwn(item, 'unitName') && Object.hasOwn(item, 'serviceContent');
}

interface DecodedUnit {
  readonly unitName: string;
  readonly serviceContent: string;
}

/** Validates every item before any line is split; null when anything is outside the shape. */
function decodeUnits(units: unknown): readonly DecodedUnit[] | null {
  const snapshot = snapshotPlainData(units, types.isProxy, {
    maxDepth: 4,
    maxKeys: 8,
    maxArrayLength: MAX_TIMER_UNITS,
    maxNodes: 2048,
    maxStringLength: MAX_UNIT_BYTES,
  });
  if (!snapshot.ok || !Array.isArray(snapshot.value)) return null;

  const decoded: DecodedUnit[] = [];
  const names = new Set<string>();
  for (const item of snapshot.value) {
    if (!hasExactKeys(item)) return null;
    const unitName = item['unitName'];
    const serviceContent = item['serviceContent'];
    if (typeof unitName !== 'string' || typeof serviceContent !== 'string') return null;
    if (!UNIT_NAME_PATTERN.test(unitName) || containsSecretShape(unitName)) return null;
    if (!isWellFormedText(serviceContent)) return null;
    if (Buffer.byteLength(serviceContent, 'utf8') > MAX_UNIT_BYTES) return null;
    if (names.has(unitName)) return null;
    names.add(unitName);
    decoded.push({ unitName, serviceContent });
  }
  return decoded;
}

function stripQuotes(word: string): string {
  if (word.length >= 2) {
    const first = word[0];
    const last = word[word.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return word.slice(1, -1);
  }
  return word;
}

/** The last path segment without `.sh` of the first word ending in `.sh`, or null. */
function scriptNameOf(command: string): string | null {
  for (const raw of command.split(/\s+/)) {
    if (raw === '') continue;
    const word = stripQuotes(raw);
    if (!word.endsWith('.sh')) continue;
    const segment = word.slice(word.lastIndexOf('/') + 1);
    const name = segment.slice(0, -'.sh'.length);
    return name === '' ? null : name;
  }
  return null;
}

const ENVIRONMENT_LINE = /^[ \t]*Environment(?:File)?[ \t]*=/;
const EXEC_START_LINE = /^[ \t]*ExecStart[ \t]*=/;
const COMMENT_LINE = /^[ \t]*[#;]/;

function commandClassOf(serviceContent: string): LegacyTimerCommandClass {
  let execLines = 0;
  let execCommand = '';
  let continued = false;
  let activeKind: 'none' | 'environment' | 'other' = 'none';
  let activeText = '';
  let activeContinued = false;

  const recordExecStart = (line: string): void => {
    if (!EXEC_START_LINE.test(line)) return;
    execLines += 1;
    if (execLines === 1) execCommand = line.slice(line.indexOf('=') + 1).trim();
  };
  const finishActive = (): void => {
    if (activeKind === 'other') {
      // Only a continued command line leaves the command unclear: a continued
      // description or another directive says nothing about the command line.
      if (activeContinued && EXEC_START_LINE.test(activeText)) continued = true;
      recordExecStart(activeText);
    }
    activeKind = 'none';
    activeText = '';
    activeContinued = false;
  };

  for (const rawLine of serviceContent.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (activeKind === 'none' && COMMENT_LINE.test(line)) continue;
    const trimmedEnd = line.trimEnd();
    const continues = trimmedEnd.endsWith('\\');
    const piece = continues ? trimmedEnd.slice(0, -1) : line;

    if (activeKind === 'environment') {
      if (!continues) activeKind = 'none';
      continue;
    }
    if (activeKind === 'other') {
      if (continues) {
        activeText += ` ${piece}`;
      } else {
        activeText += ` ${line}`;
        finishActive();
      }
      continue;
    }
    // Environment lines and their values are never read or kept.
    if (ENVIRONMENT_LINE.test(line)) {
      if (continues) activeKind = 'environment';
      continue;
    }
    if (continues) {
      activeKind = 'other';
      activeText = piece;
      activeContinued = true;
    } else {
      recordExecStart(line);
    }
  }
  finishActive();

  if (continued || execLines !== 1 || execCommand === '') return 'unknown';
  const scriptName = scriptNameOf(execCommand);
  if (scriptName === null) return 'unknown';
  return SCRIPT_TABLE.get(scriptName)?.commandClass ?? 'unknown';
}

function daemonJobOf(commandClass: LegacyTimerCommandClass): 'merge-pass' | 'unmapped' {
  if (commandClass === 'train-tick') return 'merge-pass';
  return 'unmapped';
}

function compareUnitNames(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function classifyLegacyTimerUnits(units: readonly LegacyTimerUnitInput[]): LegacyTimerInventoryResult {
  try {
    const decoded = decodeUnits(units);
    if (decoded === null) return INVALID_INPUT;

    const entries: LegacyTimerInventoryEntry[] = decoded.map((unit) => {
      const commandClass = commandClassOf(unit.serviceContent);
      return {
        unitName: unit.unitName,
        commandClass,
        daemonJob: daemonJobOf(commandClass),
      };
    });
    entries.sort((a, b) => compareUnitNames(a.unitName, b.unitName));

    const unmappedAttention: UnmappedTimerAttention[] = entries
      .filter((entry) => entry.daemonJob === 'unmapped')
      .map((entry) => ({
        key: `legacy-timer-unmapped:${entry.unitName}`,
        unitName: entry.unitName,
        summary: UNMAPPED_SUMMARY,
      }));

    return { ok: true, entries, unmappedAttention };
  } catch {
    return INVALID_INPUT;
  }
}
