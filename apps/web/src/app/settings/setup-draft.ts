/**
 * The unsaved setup values of this tab, kept in `sessionStorage` under one key.
 *
 * A save and a load check the stored text with one decoder, so a save never
 * writes what the next load refuses. The candidate is screened here as well:
 * secret shapes, bearer values, control characters, the telemetry salt and
 * bounded depth and size. The session id and the setup token are not part of a
 * draft.
 *
 * Browser-safe: no `node:*` imports.
 */

import { LANE_DIFF_SECRET_PATTERNS, namedSecretPatterns } from "@fleet/shared";

import { MAX_SETUP_TEXT_BYTES, isRecord, parseJson, shape, textList } from "./setup-client";
import type { SetupStorage } from "./setup-client";

export const SETUP_DRAFT_STORAGE_KEY = "fleet.setup.draft";

export type SetupDraft = {
  readonly version: 1;
  /** The hash of the file the draft was made from, or `absent`. */
  readonly baseHash: string;
  /** The names the API left out of the draft it sent. */
  readonly withheld: readonly string[];
  readonly updatedAtIso: string;
  readonly candidate: Readonly<Record<string, unknown>>;
};

const draftShape = shape("web.setup.draft", {
  version: { kind: "literal", value: 1 },
  baseHash: { kind: "string" },
  updatedAtIso: { kind: "string" },
}, ["withheld", "candidate"]);

const SALT_SETTING = "policy.telemetry.salt";
const MAX_CANDIDATE_DEPTH = 16;
const MAX_CANDIDATE_NODES = 4096;
const CONTROLS = /[\p{Cc}\u2028\u2029]/u;
const BEARER = /\bBearer(?:\s+Bearer\b)*\s+\S+/i;
/** A draft holds credential file paths by design, so the two path rules stay out. */
const PATH_RULES: ReadonlySet<string> = new Set(["home-credential-path", "agy-oauth-file"]);
/**
 * The registry rules carry their own boundaries. In particular, the canonical
 * key rule sees a key after a letter while leaving ordinary `task-` names out;
 * another leading boundary would hide the prefixed key.
 */
const SCREEN: readonly RegExp[] = [...namedSecretPatterns(), ...LANE_DIFF_SECRET_PATTERNS]
  .filter(({ name }) => !PATH_RULES.has(name))
  .map(({ regex }) => regex);

function screened(text: string): boolean {
  return CONTROLS.test(text) || BEARER.test(text) || SCREEN.some((pattern) => pattern.test(text));
}

function holdsSalt(candidate: Readonly<Record<string, unknown>>): boolean {
  const policy = candidate.policy;
  if (!isRecord(policy)) {
    return false;
  }
  const telemetry = policy.telemetry;
  return isRecord(telemetry) && Object.hasOwn(telemetry, "salt");
}

/** The candidate is level 1; every object, list and scalar counts as one node. */
function walkCandidate(value: unknown, level: number, count: { nodes: number }): boolean {
  if (level > MAX_CANDIDATE_DEPTH || count.nodes >= MAX_CANDIDATE_NODES) {
    return false;
  }
  count.nodes += 1;
  if (typeof value === "string") {
    return !screened(value);
  }
  if (Array.isArray(value)) {
    return value.every((entry) => walkCandidate(entry, level + 1, count));
  }
  if (!isRecord(value)) {
    return true;
  }
  for (const [key, child] of Object.entries(value)) {
    if (screened(key) || !walkCandidate(child, level + 1, count)) {
      return false;
    }
  }
  return true;
}

/** Whether the text is exactly what `toISOString` gives for its moment. */
function isIsoInstant(text: string): boolean {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text;
}

type JsonCursor = { readonly text: string; index: number };

function skipWhitespace(cursor: JsonCursor): void {
  while (cursor.index < cursor.text.length && /\s/.test(cursor.text[cursor.index] ?? "")) {
    cursor.index += 1;
  }
}

/** Reads one string token; the text is already known to parse as JSON. */
function readJsonString(cursor: JsonCursor): string {
  const start = cursor.index;
  cursor.index += 1;
  while (cursor.index < cursor.text.length) {
    const char = cursor.text[cursor.index];
    cursor.index += 1;
    if (char === "\\") {
      cursor.index += 1;
    } else if (char === '"') {
      break;
    }
  }
  return JSON.parse(cursor.text.slice(start, cursor.index)) as string;
}

function skipJsonValue(cursor: JsonCursor): boolean {
  skipWhitespace(cursor);
  const char = cursor.text[cursor.index];
  if (char === '"') {
    readJsonString(cursor);
    return false;
  }
  if (char === "{") {
    return skipJsonObject(cursor);
  }
  if (char === "[") {
    return skipJsonArray(cursor);
  }
  while (cursor.index < cursor.text.length && !/[\s,\]}]/.test(cursor.text[cursor.index] ?? "")) {
    cursor.index += 1;
  }
  return false;
}

function skipJsonObject(cursor: JsonCursor): boolean {
  cursor.index += 1;
  skipWhitespace(cursor);
  const keys = new Set<string>();
  if (cursor.text[cursor.index] === "}") {
    cursor.index += 1;
    return false;
  }
  while (cursor.index < cursor.text.length) {
    skipWhitespace(cursor);
    const key = readJsonString(cursor);
    if (keys.has(key)) {
      return true;
    }
    keys.add(key);
    skipWhitespace(cursor);
    cursor.index += 1;
    if (skipJsonValue(cursor)) {
      return true;
    }
    skipWhitespace(cursor);
    const separator = cursor.text[cursor.index];
    cursor.index += 1;
    if (separator === "}") {
      return false;
    }
  }
  return false;
}

function skipJsonArray(cursor: JsonCursor): boolean {
  cursor.index += 1;
  skipWhitespace(cursor);
  if (cursor.text[cursor.index] === "]") {
    cursor.index += 1;
    return false;
  }
  while (cursor.index < cursor.text.length) {
    if (skipJsonValue(cursor)) {
      return true;
    }
    skipWhitespace(cursor);
    const separator = cursor.text[cursor.index];
    cursor.index += 1;
    if (separator === "]") {
      return false;
    }
  }
  return false;
}

/** Whether any object repeats a key, which `JSON.parse` would silently overwrite. */
function hasRepeatedKeys(text: string): boolean {
  return skipJsonValue({ text, index: 0 });
}

function decodeDraft(text: string): SetupDraft | null {
  if (new TextEncoder().encode(text).byteLength > MAX_SETUP_TEXT_BYTES) {
    return null;
  }
  const parsed = parseJson(text);
  if (parsed === null || hasRepeatedKeys(text)) {
    return null;
  }
  const value = parsed.value;
  const head = draftShape(value);
  if (head === null || !isRecord(value)) {
    return null;
  }
  const withheld = textList(value.withheld);
  const { candidate } = value;
  if (withheld === null || withheld.length > 1 || withheld.some((name) => name !== SALT_SETTING)) {
    return null;
  }
  if (!isRecord(candidate)) {
    return null;
  }
  if (head.baseHash.trim() === "" || !isIsoInstant(head.updatedAtIso)) {
    return null;
  }
  if (screened(head.baseHash) || holdsSalt(candidate)) {
    return null;
  }
  if (!walkCandidate(candidate, 1, { nodes: 0 })) {
    return null;
  }
  return { ...head, withheld, candidate };
}

/** `false` when the draft breaks a rule or cannot be stored; an earlier one then stays. */
export function saveSetupDraft(draft: SetupDraft, storage?: SetupStorage): boolean {
  try {
    const text = JSON.stringify(draft);
    if (decodeDraft(text) === null) {
      return false;
    }
    (storage ?? globalThis.sessionStorage).setItem(SETUP_DRAFT_STORAGE_KEY, text);
    return true;
  } catch {
    return false;
  }
}

/** The stored draft, or `null` for anything absent or not exactly in the saved form. */
export function loadSetupDraft(storage?: SetupStorage): SetupDraft | null {
  try {
    const stored = (storage ?? globalThis.sessionStorage).getItem(SETUP_DRAFT_STORAGE_KEY);
    return stored === null ? null : decodeDraft(stored);
  } catch {
    return null;
  }
}
