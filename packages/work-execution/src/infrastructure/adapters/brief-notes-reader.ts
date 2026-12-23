// The one boundary reader for the `KEY: value` notes text that comes with a
// brief. The text is untrusted: its size is bounded before it is parsed, only
// the declared fields are returned and a refusal never echoes the input.
// To be removed once briefs carry the plan sidecar.

import { types } from 'node:util';

import { containsSecretShape } from '@fleet/shared';

import { parseBriefDepends } from '../../domain/brief-answer.js';

const MAX_BYTES = 65_536;
const MAX_PATHS = 64;
const MAX_GATE_COMMANDS = 32;
const KEY_LINE = /^([A-Z][A-Z_]*):(.*)$/;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,19}$/;
const CONTROL_CHARACTER = /\p{Cc}/u;
const DRIVE_PREFIX = /^[A-Za-z]:/;
const REQUIRED_KEYS = ['ID', 'TIER', 'OWNED', 'ALLOWED', 'GATE', 'DEPENDS'] as const;
const TIERS: ReadonlyMap<string, 0 | 1 | 2> = new Map([
  ['0', 0],
  ['1', 1],
  ['2', 2],
]);
const NEW_MARKER = ' (new)';

export interface BriefNotes {
  readonly id: string;
  readonly tier: 0 | 1 | 2;
  readonly owned: string[];
  readonly allowed: string[];
  readonly gateCommands: string[];
  readonly depends: string[];
}

export type BriefNotesRefusal =
  | 'not-a-string'
  | 'too-large'
  | 'secret-shaped'
  | 'duplicate-key'
  | 'missing-key'
  | 'bad-id'
  | 'bad-tier'
  | 'bad-path'
  | 'bad-gate'
  | 'bad-depends';

export type BriefNotesResult =
  | { readonly ok: true; readonly notes: BriefNotes }
  | { readonly ok: false; readonly reason: BriefNotesRefusal };

interface KeyLines {
  /** The rest of the line of each key seen. */
  readonly values: ReadonlyMap<string, string>;
  readonly gateLines: readonly string[];
  readonly repeated: boolean;
}

function refuse(reason: BriefNotesRefusal): BriefNotesResult {
  return { ok: false, reason };
}

function isRequiredKey(key: string): boolean {
  return (REQUIRED_KEYS as readonly string[]).includes(key);
}

function scanKeyLines(text: string): KeyLines {
  const values = new Map<string, string>();
  const gateLines: string[] = [];
  let repeated = false;
  let inGate = false;
  for (const line of text.split(/\r?\n/)) {
    const match = KEY_LINE.exec(line);
    const key = match?.[1];
    const value = match?.[2] ?? line;
    if (key !== undefined) {
      repeated ||= isRequiredKey(key) && values.has(key);
      values.set(key, value);
      inGate = key === 'GATE';
    }
    if (inGate && value.trim() !== '') {
      gateLines.push(value.trim());
    }
  }
  return { values, gateLines, repeated };
}

/** Index scan, so a long run of backticks costs one pass. */
function stripBackticks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '`') {
    start += 1;
  }
  while (end > start && text[end - 1] === '`') {
    end -= 1;
  }
  return text.slice(start, end);
}

function stripNewMarker(text: string): string {
  return text.endsWith(NEW_MARKER) ? text.slice(0, -NEW_MARKER.length).trim() : text;
}

/** The marker may stand inside or outside the backticks. */
function cleanPath(entry: string): string {
  return stripNewMarker(stripBackticks(stripNewMarker(entry.trim())).trim());
}

function isRepoRelative(path: string): boolean {
  if (path === '' || path.startsWith('/') || DRIVE_PREFIX.test(path)) {
    return false;
  }
  if (path.includes('\\') || CONTROL_CHARACTER.test(path)) {
    return false;
  }
  return !path.split('/').some((segment) => segment === '.' || segment === '..');
}

function readPaths(value: string): string[] | null {
  const entries = value.split(',');
  if (entries.length > MAX_PATHS) {
    return null;
  }
  const paths = entries.map(cleanPath);
  return paths.every(isRepoRelative) ? paths : null;
}

function readFields(lines: KeyLines): BriefNotesResult {
  const field = (key: (typeof REQUIRED_KEYS)[number]): string => lines.values.get(key) ?? '';
  const id = field('ID').trim();
  if (!ID_PATTERN.test(id)) {
    return refuse('bad-id');
  }
  const tier = TIERS.get(field('TIER').trim());
  if (tier === undefined) {
    return refuse('bad-tier');
  }
  const owned = readPaths(field('OWNED'));
  const allowed = readPaths(field('ALLOWED'));
  if (owned === null || allowed === null) {
    return refuse('bad-path');
  }
  const gateCommands = [...lines.gateLines];
  if (gateCommands.length === 0 || gateCommands.length > MAX_GATE_COMMANDS) {
    return refuse('bad-gate');
  }
  const depends = parseBriefDepends(field('DEPENDS'), types.isProxy);
  if (!depends.ok) {
    return refuse('bad-depends');
  }
  const notes = { id, tier, owned, allowed, gateCommands, depends: [...depends.units] };
  return { ok: true, notes };
}

/** Read the text of a brief notes file into typed fields. */
export function readBriefNotes(text: unknown): BriefNotesResult {
  if (typeof text !== 'string') {
    return refuse('not-a-string');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
    return refuse('too-large');
  }
  if (containsSecretShape(text)) {
    return refuse('secret-shaped');
  }
  const lines = scanKeyLines(text);
  if (lines.repeated) {
    return refuse('duplicate-key');
  }
  if (!REQUIRED_KEYS.every((key) => lines.values.has(key))) {
    return refuse('missing-key');
  }
  return readFields(lines);
}
