/**
 * The pure boundary between an orchestrator model's answer text and the six
 * typed proposal values the conductor can later judge. The parser reads one
 * final `SHADOW-PROPOSALS ` line, decodes its JSON object (one list per
 * proposal kind plus an optional `watch_next` line) and validates every item
 * before returning a typed proposal. It performs no I/O and never throws.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

/** Orchestrator proposal (pre-seeded type shape; the OT-POLICY-PARSER unit adds parseOrchestratorProposals). */
export type OrchestratorProposal =
  | { kind: 'dispatch'; lane: string; reason: string }
  | { kind: 'stop'; runId: string; reason: string }
  | { kind: 'resume'; runId: string; reason: string }
  | { kind: 'close'; workOrderId: string; as: 'stopped'; reason: string }
  | { kind: 'ackFinding'; id: string; reason: string }
  | { kind: 'escalateToOwner'; text: string; reason: string };

/** The exact prefix of the model's final proposal line. */
const PROPOSAL_PREFIX = 'SHADOW-PROPOSALS ';

/** At most fifty proposals may be carried by one model answer. */
export const MAX_ORCHESTRATOR_PROPOSAL_ITEMS = 50;

/** A proposal reason is one non-empty line of at most 200 characters. */
export const MAX_ORCHESTRATOR_REASON_LENGTH = 200;

/** A finding id is a bounded, non-empty, one-line ASCII string. */
export const MAX_ORCHESTRATOR_FINDING_ID_LENGTH = 256;

/** Owner-facing escalation text is bounded like a reason. */
export const MAX_ORCHESTRATOR_ESCALATION_TEXT_LENGTH = 200;

/** Reasoning returned to the caller is capped at 64 KiB. */
export const MAX_ORCHESTRATOR_REASONING_LENGTH = 64 * 1024;

/** The `watch_next` hint is one bounded line. */
export const MAX_ORCHESTRATOR_WATCH_NEXT_LENGTH = 300;

/** The whole answer is bounded before it is split or scanned. */
export const MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH = 1024 * 1024;

const LANE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
const RUN_ID_PATTERN = /^run-[0-9A-Z]{26}$/;
const WORK_ORDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A finding id is an ASCII heading such as `2026-12-18 17:05 ET`. */
const FINDING_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 :._-]*$/;
const WORK_ORDER_PREFIX = 'wo-fleet-v2-';
const ADMIN_SUFFIX = '--admin';

const INPUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 1,
  maxKeys: 1,
  maxArrayLength: 1,
  maxNodes: 1,
  maxStringLength: MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH,
});

const DECODED_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: MAX_ORCHESTRATOR_PROPOSAL_ITEMS,
  maxNodes: 512,
  maxStringLength: 1024,
});

/** A named reason for every refusal; no input value is ever echoed. */
export type OrchestratorProposalRefusalReason =
  | 'no-proposal-line'
  | 'multiple-proposal-lines'
  | 'malformed-json'
  | 'unknown-key'
  | 'too-long'
  | 'malformed-item'
  | 'malformed-input';

/** The result of parsing an orchestrator model answer. */
export type OrchestratorProposalParseResult =
  | {
      readonly ok: true;
      readonly proposals: readonly OrchestratorProposal[];
      readonly reasoning: string;
      readonly watchNext: string | null;
      /** Acknowledgements whose id text does not have the finding id shape; dropped, never refusing the answer. */
      readonly droppedAcks: number;
    }
  | { readonly ok: false; readonly reason: OrchestratorProposalRefusalReason };

type Refusal = { readonly ok: false; readonly reason: OrchestratorProposalRefusalReason };
type Success<T> = { readonly ok: true; readonly value: T };

/**
 * The JSON decoder for the model's proposal line, supplied by the boundary.
 * The proposal payload is JSON-origin text (it arrives inside the model's
 * answer), so its decode belongs once at the boundary — never inside this pure
 * parser — exactly as the hostile-input snapshot's detector is injected. The
 * boundary binds this to the runtime JSON parser (or to the bounded reader in
 * `@fleet/shared` once it lands); the parser only invokes it and maps a throw
 * to `malformed-json`.
 */
export type OrchestratorProposalJsonDecoder = (payload: string) => unknown;

const WIRE_KINDS = ['dispatch', 'stop', 'resume', 'close', 'acks', 'escalate_to_owner'] as const;
type WireKind = (typeof WIRE_KINDS)[number];

const WATCH_NEXT_KEY = 'watch_next';

/** The item keys each wire kind carries; the kind itself is the list's key. */
const ALLOWED_KEYS: Readonly<Record<WireKind, readonly string[]>> = Object.freeze({
  dispatch: Object.freeze(['lane', 'reason']),
  stop: Object.freeze(['runId', 'reason']),
  resume: Object.freeze(['runId', 'reason']),
  close: Object.freeze(['workOrderId', 'as', 'reason']),
  acks: Object.freeze(['id', 'reason']),
  escalate_to_owner: Object.freeze(['text', 'reason']),
});

/**
 * The input detector rejects every object before reflection can observe it.
 * The expected input is a string, so every object is malformed anyway. The
 * limits object is the one known safe exception used while normalising the
 * snapshot bounds.
 */
function inputDetector(value: unknown): boolean {
  return value !== INPUT_LIMITS;
}

function refuse(reason: OrchestratorProposalRefusalReason): Refusal {
  return { ok: false, reason };
}

function snapshotInput(text: unknown): Success<string> | Refusal {
  const snapshot = snapshotPlainData(text, inputDetector, INPUT_LIMITS);
  if (!snapshot.ok) {
    return refuse(snapshot.reason === 'too-long' ? 'too-long' : 'malformed-input');
  }
  if (typeof snapshot.value !== 'string') {
    return refuse('malformed-input');
  }
  return { ok: true, value: snapshot.value };
}

interface ProposalLocation {
  readonly payload: string;
  readonly reasoning: string;
}

/** Locate the one proposal line and require it to be the final non-empty line. */
function locateProposal(text: string): Success<ProposalLocation> | Refusal {
  const lines = text.split('\n');
  let finalIndex = lines.length - 1;
  while (finalIndex >= 0 && lines[finalIndex].trim() === '') {
    finalIndex -= 1;
  }

  let proposalCount = 0;
  let proposalIndex = -1;
  let proposalStart = 0;
  let offset = 0;
  for (let index = 0; index <= finalIndex; index += 1) {
    const line = lines[index];
    if (line.startsWith(PROPOSAL_PREFIX)) {
      proposalCount += 1;
      if (proposalCount === 1) {
        proposalIndex = index;
        proposalStart = offset;
      }
    }
    offset += line.length + 1;
  }

  if (proposalCount === 0) {
    return refuse('no-proposal-line');
  }
  if (proposalCount > 1) {
    return refuse('multiple-proposal-lines');
  }
  if (proposalIndex !== finalIndex) {
    return refuse('no-proposal-line');
  }

  const payload = lines[proposalIndex].slice(PROPOSAL_PREFIX.length).trim();
  const reasoning = text.slice(0, proposalStart).slice(0, MAX_ORCHESTRATOR_REASONING_LENGTH);
  return { ok: true, value: { payload, reasoning } };
}

/** Decode the bounded payload through the boundary-injected decoder; JSON's own syntax rules decide malformed JSON. */
function decodeProposalJson(
  payload: string,
  decodeJson: OrchestratorProposalJsonDecoder,
): Success<unknown> | Refusal {
  try {
    const value = decodeJson(payload);
    return { ok: true, value };
  } catch {
    return refuse('malformed-json');
  }
}

/** Snapshot decoded JSON so every later read is from frozen plain data. */
function snapshotDecoded(value: unknown, isProxy: IsProxy): Success<unknown> | Refusal {
  const snapshot = snapshotPlainData(value, isProxy, DECODED_LIMITS);
  if (snapshot.ok) {
    return { ok: true, value: snapshot.value };
  }
  if (snapshot.reason === 'proxy' || snapshot.reason === 'detector-threw') {
    return refuse('malformed-input');
  }
  if (snapshot.reason === 'too-long' || snapshot.reason === 'too-many-items') {
    return refuse('too-long');
  }
  if (snapshot.reason === 'too-many-keys') {
    return refuse('unknown-key');
  }
  return refuse('malformed-item');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Refuse an extra key before reading any field; a missing key is malformed. */
function validateKeys(item: Record<string, unknown>, kind: WireKind): OrchestratorProposalRefusalReason | null {
  const allowed = ALLOWED_KEYS[kind];
  const keys = Object.keys(item);
  if (keys.some((key) => !allowed.includes(key))) {
    return 'unknown-key';
  }
  if (keys.length !== allowed.length) {
    return 'malformed-item';
  }
  return null;
}

type StringCheck = Success<string> | Refusal;

/**
 * Control, format and default-ignorable characters (bidi controls, zero-width
 * and joiner characters, U+034F and the like) plus the Unicode line and
 * paragraph separators.
 */
const FORBIDDEN_TEXT = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u2028\u2029]/u;

/** Format and default-ignorable characters that remain forbidden in a watch note. */
const FORBIDDEN_WATCH_TEXT = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2028\u2029]/u;

/** The line separators that make a watch note more than one line. */
const WATCH_LINE_SEPARATOR = /[\r\n\u2028\u2029]/u;

/** Whether text contains a character that could hide, reorder or break a line. */
function containsControlCharacter(value: string): boolean {
  return FORBIDDEN_TEXT.test(value);
}

/** Whether the watch note contains a format character that could hide its meaning. */
function containsHiddenWatchCharacter(value: string): boolean {
  return FORBIDDEN_WATCH_TEXT.test(value);
}

/** Removes C0 and C1 control characters from one watch note. */
function removeWatchControls(value: string): string {
  const output: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (!control) {
      output.push(value.charAt(index));
    }
  }
  return output.join('');
}

function checkReason(value: unknown): StringCheck {
  if (typeof value !== 'string' || value.length === 0 || containsControlCharacter(value)) {
    return refuse('malformed-item');
  }
  if (value.length > MAX_ORCHESTRATOR_REASON_LENGTH) {
    return refuse('too-long');
  }
  return { ok: true, value };
}

function checkFindingId(value: unknown): StringCheck {
  if (typeof value !== 'string' || value.length === 0) {
    return refuse('malformed-item');
  }
  if (value.length > MAX_ORCHESTRATOR_FINDING_ID_LENGTH) {
    return refuse('too-long');
  }
  if (!FINDING_ID_PATTERN.test(value)) {
    return refuse('malformed-item');
  }
  return { ok: true, value };
}

/**
 * An acknowledgement item whose `id` is a string that fails the finding id shape. Only `acks` may be dropped this way
 * (a free-text id from the model must not discard the rest of the answer). DECIDED: such an item is dropped and counted
 * even when its reason is empty or malformed as well, because the id is read first and the item is then not an
 * acknowledgement of any finding; a missing or non-string id, an item that is not a plain object (or a hostile one),
 * and every other kind still refuse the whole answer. An item that carries a key outside the acknowledgement shape is
 * never dropped either: an unknown key still refuses the whole answer with `unknown-key`.
 */
function hasMisshapenAckId(item: unknown): boolean {
  if (!isRecord(item)) {
    return false;
  }
  const keys = Object.keys(item);
  if (keys.some((key) => !ALLOWED_KEYS.acks.includes(key))) {
    return false;
  }
  const id = item['id'];
  return typeof id === 'string' && !checkFindingId(id).ok;
}

function checkEscalationText(value: unknown): StringCheck {
  if (typeof value !== 'string' || value.length === 0 || containsControlCharacter(value)) {
    return refuse('malformed-item');
  }
  if (value.length > MAX_ORCHESTRATOR_ESCALATION_TEXT_LENGTH) {
    return refuse('too-long');
  }
  return { ok: true, value };
}

function parseDispatch(item: Record<string, unknown>): Success<OrchestratorProposal> | Refusal {
  const lane = item['lane'];
  if (typeof lane !== 'string' || !LANE_PATTERN.test(lane) || lane.endsWith(ADMIN_SUFFIX)) {
    return refuse('malformed-item');
  }
  const reason = checkReason(item['reason']);
  if (!reason.ok) {
    return reason;
  }
  return { ok: true, value: { kind: 'dispatch', lane, reason: reason.value } };
}

function parseRunAction(
  item: Record<string, unknown>,
  kind: 'stop' | 'resume',
): Success<OrchestratorProposal> | Refusal {
  const runId = item['runId'];
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    return refuse('malformed-item');
  }
  const reason = checkReason(item['reason']);
  if (!reason.ok) {
    return reason;
  }
  return { ok: true, value: { kind, runId, reason: reason.value } };
}

function parseClose(item: Record<string, unknown>): Success<OrchestratorProposal> | Refusal {
  const workOrderId = item['workOrderId'];
  if (
    typeof workOrderId !== 'string'
    || !WORK_ORDER_PATTERN.test(workOrderId)
    || !workOrderId.startsWith(WORK_ORDER_PREFIX)
  ) {
    return refuse('malformed-item');
  }
  if (item['as'] !== 'stopped') {
    return refuse('malformed-item');
  }
  const reason = checkReason(item['reason']);
  if (!reason.ok) {
    return reason;
  }
  return { ok: true, value: { kind: 'close', workOrderId, as: 'stopped', reason: reason.value } };
}

function parseAckFinding(item: Record<string, unknown>): Success<OrchestratorProposal> | Refusal {
  const id = checkFindingId(item['id']);
  if (!id.ok) {
    return id;
  }
  const reason = checkReason(item['reason']);
  if (!reason.ok) {
    return reason;
  }
  return { ok: true, value: { kind: 'ackFinding', id: id.value, reason: reason.value } };
}

function parseEscalation(item: Record<string, unknown>): Success<OrchestratorProposal> | Refusal {
  const text = checkEscalationText(item['text']);
  if (!text.ok) {
    return text;
  }
  const reason = checkReason(item['reason']);
  if (!reason.ok) {
    return reason;
  }
  return { ok: true, value: { kind: 'escalateToOwner', text: text.value, reason: reason.value } };
}

/** Validate and map one wire item of the list keyed by `kind`. */
function parseProposalItem(kind: WireKind, item: unknown): Success<OrchestratorProposal> | Refusal {
  if (!isRecord(item)) {
    return refuse('malformed-item');
  }
  const keyFailure = validateKeys(item, kind);
  if (keyFailure !== null) {
    return refuse(keyFailure);
  }

  switch (kind) {
    case 'dispatch':
      return parseDispatch(item);
    case 'stop':
    case 'resume':
      return parseRunAction(item, kind);
    case 'close':
      return parseClose(item);
    case 'acks':
      return parseAckFinding(item);
    case 'escalate_to_owner':
      return parseEscalation(item);
  }
}

function checkWatchNext(value: unknown): Success<string | null> | Refusal {
  if (value === undefined) {
    return { ok: true, value: null };
  }
  if (
    typeof value !== 'string'
    || value.length === 0
    || WATCH_LINE_SEPARATOR.test(value)
  ) {
    return refuse('malformed-item');
  }
  // Hidden characters are looked for in the cleaned note: a removed control byte can join two surrogate halves.
  const cleaned = removeWatchControls(value);
  if (cleaned.length === 0 || containsHiddenWatchCharacter(cleaned)) {
    return refuse('malformed-item');
  }
  if (cleaned.length > MAX_ORCHESTRATOR_WATCH_NEXT_LENGTH) {
    return refuse('too-long');
  }
  return { ok: true, value: cleaned };
}

/** The proposals of one wire list and the acknowledgements dropped from it. */
interface ParsedWireList {
  readonly proposals: readonly OrchestratorProposal[];
  readonly droppedAcks: number;
}

/**
 * Parse the items of one wire list. An acknowledgement whose id has no finding id shape is dropped and counted
 * instead of refusing the answer; every other item refuses the whole answer.
 */
function parseWireList(kind: WireKind, list: unknown): Success<ParsedWireList> | Refusal {
  if (!Array.isArray(list)) {
    return refuse('malformed-item');
  }
  const proposals: OrchestratorProposal[] = [];
  let droppedAcks = 0;
  for (const item of list) {
    if (kind === 'acks' && hasMisshapenAckId(item)) {
      droppedAcks += 1;
      continue;
    }
    const parsed = parseProposalItem(kind, item);
    if (!parsed.ok) {
      return parsed;
    }
    proposals.push(parsed.value);
  }
  return { ok: true, value: { proposals, droppedAcks } };
}

/** Map the decoded object, keyed by kind, to typed proposals; every list key is required. */
function parseKeyedProposals(
  decoded: unknown,
): Success<{ proposals: OrchestratorProposal[]; watchNext: string | null; droppedAcks: number }> | Refusal {
  if (!isRecord(decoded)) {
    return refuse('malformed-item');
  }
  const keys = Object.keys(decoded);
  if (keys.some((key) => key !== WATCH_NEXT_KEY && !isWireKind(key))) {
    return refuse('unknown-key');
  }
  const proposals: OrchestratorProposal[] = [];
  let droppedAcks = 0;
  for (const kind of WIRE_KINDS) {
    const list = parseWireList(kind, decoded[kind]);
    if (!list.ok) {
      return list;
    }
    proposals.push(...list.value.proposals);
    droppedAcks += list.value.droppedAcks;
  }
  if (proposals.length > MAX_ORCHESTRATOR_PROPOSAL_ITEMS) {
    return refuse('too-long');
  }
  const watchNext = checkWatchNext(decoded[WATCH_NEXT_KEY]);
  if (!watchNext.ok) {
    return watchNext;
  }
  return { ok: true, value: { proposals, watchNext: watchNext.value, droppedAcks } };
}

function isWireKind(value: string): value is WireKind {
  return (WIRE_KINDS as readonly string[]).includes(value);
}

/**
 * Parse the model's answer text into typed OrchestratorProposal values.
 *
 * Exactly one final line beginning `SHADOW-PROPOSALS ` is accepted (trailing
 * blank lines and spaces are skipped). The JSON payload is one object with the
 * list keys `dispatch`, `stop`, `resume`, `close`, `acks` and `escalate_to_owner`
 * (all required, `[]` for nothing) and an optional one-line `watch_next`; at
 * most fifty proposals in total.
 * An acknowledgement whose id has no finding id shape is dropped and counted in
 * `droppedAcks` rather than refusing the whole answer; the watch note loses its
 * C0 and C1 control bytes, which are removed without a replacement.
 * The payload's JSON decode happens through `decodeJson`, injected by the
 * boundary so this pure function never performs the parse itself (the domain
 * ESLint ban and hostile-input ratchet therefore correctly see no `JSON.parse`
 * here). The decoded value is `unknown`, so the boundary also injects the
 * runtime's real `isProxy` detector, which is required: it runs on every
 * decoded object before any other operation on it, so a Proxy returned by the
 * decoder is refused with its traps never invoked. Every refusal is a named value and no input value is thrown or echoed.
 */
export function parseOrchestratorProposals(
  text: unknown,
  decodeJson: OrchestratorProposalJsonDecoder,
  isProxy: IsProxy,
): OrchestratorProposalParseResult {
  try {
    if (typeof isProxy !== 'function' || typeof decodeJson !== 'function') {
      return refuse('malformed-input');
    }
    const input = snapshotInput(text);
    if (!input.ok) {
      return input;
    }
    const location = locateProposal(input.value);
    if (!location.ok) {
      return location;
    }
    const decoded = decodeProposalJson(location.value.payload, decodeJson);
    if (!decoded.ok) {
      return decoded;
    }
    const snapshot = snapshotDecoded(decoded.value, isProxy);
    if (!snapshot.ok) {
      return snapshot;
    }
    const keyed = parseKeyedProposals(snapshot.value);
    if (!keyed.ok) {
      return keyed;
    }
    return {
      ok: true,
      proposals: Object.freeze(keyed.value.proposals),
      reasoning: location.value.reasoning,
      watchNext: keyed.value.watchNext,
      droppedAcks: keyed.value.droppedAcks,
    };
  } catch {
    return refuse('malformed-input');
  }
}
