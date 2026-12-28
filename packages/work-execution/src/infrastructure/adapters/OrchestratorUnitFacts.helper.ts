/**
 * A read-only helper over one operator tick directory: for each planned lane it
 * reads the fixed-name brief, notes, hold markers, review receipt and the day
 * state, and reduces them to the plain facts an orchestrator snapshot needs
 * (`OrchestratorSnapshotUnit`). Nothing is called by production code yet; the
 * later unit maps these facts into the snapshot.
 *
 * The directory is untrusted input at a boundary: it must be absolute and a
 * real directory on every path component, every file is opened without
 * following a link and without blocking, only regular files within a fixed
 * byte cap are accepted, and the bytes are decoded once into one closed
 * record. Nothing here throws: what cannot be read is `null`, never a pass,
 * and `merged` and `approvedOrder` still come from the caller's input.
 *
 * Hostile input, pinned explicitly. Every refusal below is a typed `null` fact
 * (or a typed `false` where the contract says so); no case throws a named
 * error and no case returns a pass:
 * - Bounded bytes: a file over 64 KiB (8 KiB for the day state) is refused
 *   before it is parsed and its facts are `null`; a brief folder of more than
 *   65536 entries is not listed further and `held` is `null`.
 * - Schema validation: bytes that are not UTF-8 or hold a NUL give `null`; a
 *   missing notes line gives `null` for its fact. No case throws.
 * - Exact keys: an unknown notes key is ignored; any other non-empty receipt
 *   line makes `reviewed` `null`.
 * - Reserved keys (`__proto__`, `constructor`, `prototype`): ignored in notes,
 *   `null` for a receipt. Lines are kept in typed records and compared as
 *   literals; no plain object is ever indexed by a file-supplied key.
 * - Array-like objects where an array is declared: not possible; the list
 *   inputs come from typed callers in this process.
 */

import { constants } from 'node:fs';
import { lstatSync, realpathSync } from 'node:fs';
import { open, opendir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { PLANNED_LANE_ID_PATTERN } from '../../domain/lane-plan-records.js';

/** The fixed prefix an approved work-order id carries (`orchestrator-policy.ts` uses the same). */
const WORK_ORDER_PREFIX = 'wo-fleet-v2-';
const MAX_FILE_BYTES = 65_536;
const MAX_DAY_STATE_BYTES = 8_192;
const MAX_DIR_ENTRIES = 65_536;
const HEX64 = /^[0-9a-f]{64}$/;
const NOTES_KEY_LINE = /^([A-Z][A-Z_]*):(.*)$/;
const TIER_VALUES: ReadonlyMap<string, '0' | '1' | '2'> = new Map([['0', '0'], ['1', '1'], ['2', '2']]);

/** One lane of the caller's plan input. */
export interface OrchestratorUnitFactsLane {
  readonly lane: string;
  readonly planTier: 0 | 1 | 2 | null;
  readonly merged: boolean;
}

/** One approved order of the caller's input; `ownedPaths` is null when unreadable. */
export interface OrchestratorUnitFactsOrder {
  readonly id: string;
  readonly ownedPaths: readonly string[] | null;
}

/** Everything `readUnitFacts` accepts; nothing else is read. */
export interface OrchestratorUnitFactsInput {
  readonly dir: string | null;
  readonly lanes: readonly OrchestratorUnitFactsLane[];
  readonly approvedOrders: readonly OrchestratorUnitFactsOrder[] | null;
  readonly openPullRequestFiles: readonly string[] | null;
  readonly sha256: (bytes: Uint8Array) => string;
}

/** The facts of one lane. Null means unknown, never a pass. */
export interface OrchestratorUnitFactsUnit {
  readonly lane: string;
  readonly title: string | null;
  readonly tierText: string | null;
  readonly tier2: boolean | null;
  readonly briefFiles: boolean | null;
  readonly held: boolean | null;
  readonly reviewed: boolean | null;
  readonly merged: boolean;
  readonly dependenciesMerged: boolean | null;
  readonly approvedOrder: boolean | null;
  readonly pathsFree: boolean | null;
}

/** The result of one directory read. */
export interface OrchestratorUnitFacts {
  readonly dayState: string | null;
  readonly units: readonly OrchestratorUnitFactsUnit[];
}

/** The decoded bytes and text of one file, produced once at the boundary. */
interface FileRecord {
  readonly bytes: Uint8Array;
  readonly text: string;
}

type FileRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'ok'; readonly record: FileRecord };

const ABSENT: FileRead = { kind: 'absent' };
const REFUSED: FileRead = { kind: 'refused' };

type DirectoryState = 'ok' | 'missing' | 'refused';

interface NotesFacts {
  title: string | null;
  tierText: string | null;
  tierKnown: boolean;
  depends: readonly string[] | null;
  owned: readonly string[] | null;
  ownedKnown: boolean;
}

interface ReceiptLines {
  lane: string | null;
  verdict: string | null;
  briefSha: string | null;
  notesSha: string | null;
  wellFormed: boolean;
}

/** The directory must be absolute, existing and a real directory on every component. */
function resolveTickDirectory(dir: string | null): string | null {
  if (dir === null || dir === '' || !isAbsolute(dir) || dir.includes('\0')) return null;
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(dir) === resolve(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** One bounded, link-refusing, non-blocking read of a regular file. */
async function readRecord(path: string, maxBytes: number): Promise<FileRead> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ABSENT : REFUSED;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) return REFUSED;
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) return REFUSED;
    const bytes = buffer.subarray(0, length);
    if (bytes.includes(0)) return REFUSED;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { kind: 'ok', record: { bytes, text } };
  } catch {
    return REFUSED;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** A fixed child folder must be a real directory on every component, never a link. */
function subdirectoryState(dir: string, name: string): DirectoryState {
  const full = join(dir, name);
  try {
    const stat = lstatSync(full);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return 'refused';
    return realpathSync(full) === full ? 'ok' : 'refused';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'refused';
  }
}

/** Reads a fixed file inside a checked child folder; a missing folder means the file is absent. */
async function readInSubdirectory(
  dir: string,
  subdirectory: string,
  state: DirectoryState,
  fileName: string,
  maxBytes: number,
): Promise<FileRead> {
  if (state === 'missing') return ABSENT;
  if (state === 'refused') return REFUSED;
  return readRecord(join(dir, subdirectory, fileName), maxBytes);
}

/** The brief folder's entry names once per call, or null when it cannot be listed or is over the cap. */
async function listBriefNames(dir: string): Promise<readonly string[] | null> {
  let handle;
  try {
    handle = await opendir(join(dir, 'briefs'));
  } catch {
    return null;
  }
  const names: string[] = [];
  try {
    for (;;) {
      const entry = await handle.read();
      if (entry === null) break;
      names.push(entry.name);
      if (names.length > MAX_DIR_ENTRIES) return null;
    }
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
  return names;
}

/** Only the four declared keys are read; every other line, unknown or reserved, is ignored. */
function parseNotesFacts(text: string): NotesFacts {
  const facts: NotesFacts = { title: null, tierText: null, tierKnown: false, depends: [], owned: null, ownedKnown: false };
  let titleSeen = false;
  let tierSeen = false;
  let dependsSeen = false;
  const depends: string[] = [];
  for (const line of text.split('\n')) {
    const match = NOTES_KEY_LINE.exec(line);
    if (match === null) continue;
    const key = match[1] as string;
    const value = (match[2] as string).trim();
    if (key === 'PR_TITLE') {
      if (titleSeen) facts.title = null;
      else facts.title = value === '' ? null : value;
      titleSeen = true;
    } else if (key === 'TIER') {
      if (tierSeen || TIER_VALUES.get(value) === undefined) facts.tierText = null;
      else facts.tierText = value;
      tierSeen = true;
    } else if (key === 'DEPENDS') {
      depends.push(...value.split(',').map((item) => item.trim()).filter((item) => item !== ''));
      dependsSeen = true;
    } else if (key === 'OWNED') {
      if (facts.ownedKnown) facts.owned = null;
      else facts.owned = value.split(',').map((item) => item.trim()).filter((item) => item !== '');
      facts.ownedKnown = true;
    }
  }
  facts.depends = dependsSeen ? depends : null;
  facts.tierKnown = tierSeen && facts.tierText !== null;
  return facts;
}

/** Exactly one of each required line, exact values, no unknown non-empty line; else not well formed. */
function parseReceiptLines(text: string): ReceiptLines {
  const lines: ReceiptLines = { lane: null, verdict: null, briefSha: null, notesSha: null, wellFormed: true };
  let laneSeen = false;
  let verdictSeen = false;
  let briefSeen = false;
  let notesSeen = false;
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    const match = /^([A-Za-z0-9-]+):(.*)$/.exec(raw);
    if (match === null) {
      lines.wellFormed = false;
      break;
    }
    const key = match[1] as string;
    const value = (match[2] as string).trim();
    if (key === 'Lane' && !laneSeen) {
      lines.lane = value;
      laneSeen = true;
    } else if (key === 'Verdict' && !verdictSeen) {
      lines.verdict = value;
      verdictSeen = true;
    } else if (key === 'Brief-SHA256' && !briefSeen) {
      lines.briefSha = HEX64.test(value) ? value : null;
      briefSeen = true;
    } else if (key === 'Notes-SHA256' && !notesSeen) {
      lines.notesSha = HEX64.test(value) ? value : null;
      notesSeen = true;
    } else {
      lines.wellFormed = false;
      break;
    }
  }
  if (!laneSeen || !verdictSeen || !briefSeen || !notesSeen) lines.wellFormed = false;
  return lines;
}

/** A receipt is verified only against the current bytes through the caller's `sha256`. */
function reviewedFact(receipt: FileRead, brief: FileRead, notes: FileRead, lane: string, sha256: (bytes: Uint8Array) => string): boolean | null {
  if (receipt.kind === 'refused' || brief.kind === 'refused' || notes.kind === 'refused') return null;
  if (receipt.kind === 'absent' || brief.kind === 'absent' || notes.kind === 'absent') return false;
  const lines = parseReceiptLines(receipt.record.text);
  if (!lines.wellFormed || lines.lane !== lane || lines.verdict !== 'PASS') return null;
  const briefSha = digestOf(brief.record.bytes, sha256);
  const notesSha = digestOf(notes.record.bytes, sha256);
  if (briefSha === null || notesSha === null) return null;
  return briefSha === lines.briefSha && notesSha === lines.notesSha;
}

function digestOf(bytes: Uint8Array, sha256: (bytes: Uint8Array) => string): string | null {
  try {
    return sha256(bytes);
  } catch {
    return null;
  }
}

/** Any known unmerged dependency wins; a dependency that names no input lane is unknown. */
function dependenciesMergedFact(facts: NotesFacts, lanes: readonly OrchestratorUnitFactsLane[]): boolean | null {
  if (facts.depends === null) return null;
  const ids = facts.depends.filter((id) => id !== 'none');
  if (ids.length === 0) return true;
  let unlisted = false;
  for (const id of ids) {
    const entry = lanes.find((lane) => lane.lane === id);
    if (entry === undefined) unlisted = true;
    else if (!entry.merged) return false;
  }
  return unlisted ? null : true;
}

/** False only when both tier sources are known, equal and not 2. */
function tier2Fact(facts: NotesFacts | null, planTier: 0 | 1 | 2 | null): boolean {
  if (facts === null || !facts.tierKnown || facts.tierText === null || planTier === null) return true;
  const tier = Number(facts.tierText);
  return tier === 2 || tier !== planTier;
}

/** A longer lane name owns an order it also fits, so a short lane never blocks on it. */
function orderOwnerLanes(
  lanes: readonly OrchestratorUnitFactsLane[],
  orders: readonly OrchestratorUnitFactsOrder[],
): readonly (string | null)[] {
  return orders.map((order) => {
    let best: string | null = null;
    for (const lane of lanes) {
      const longer = best === null || lane.lane.length > best.length;
      if (longer && order.id.startsWith(`${WORK_ORDER_PREFIX}${lane.lane.toLowerCase()}-`)) best = lane.lane;
    }
    return best;
  });
}

function pathsOverlap(one: string, other: string): boolean {
  return one === other || one.startsWith(`${other}/`) || other.startsWith(`${one}/`);
}

/** No owned path may overlap another lane's order paths or an open pull request file. */
function pathsFreeFact(
  owned: readonly string[] | null,
  lane: string,
  orders: readonly OrchestratorUnitFactsOrder[] | null,
  ownerships: readonly (string | null)[] | null,
  pullRequestFiles: readonly string[] | null,
): boolean | null {
  if (owned === null || orders === null || ownerships === null || pullRequestFiles === null) return null;
  if (orders.some((order) => order.ownedPaths === null)) return null;
  const others: string[] = [];
  orders.forEach((order, index) => {
    if (ownerships[index] !== lane) others.push(...(order.ownedPaths as readonly string[]));
  });
  const obstacles = [...others, ...pullRequestFiles];
  return owned.some((own) => obstacles.some((other) => pathsOverlap(own, other))) ? false : true;
}

function heldFact(names: readonly string[] | null, lane: string): boolean | null {
  if (names === null) return null;
  return names.some((name) => name === `${lane}.HELD` || name.startsWith(`${lane}.HOLD-`));
}

function briefFilesFact(dispatch: FileRead, notes: FileRead): boolean | null {
  if (dispatch.kind === 'refused' || notes.kind === 'refused') return null;
  return dispatch.kind === 'ok' && notes.kind === 'ok';
}

/** One lane's unit; a lane outside the allowed form reads nothing at all. */
async function unitFactsOf(
  laneInput: OrchestratorUnitFactsLane,
  lanes: readonly OrchestratorUnitFactsLane[],
  dir: string | null,
  briefsState: DirectoryState,
  receiptsState: DirectoryState,
  briefNames: readonly string[] | null,
  orders: readonly OrchestratorUnitFactsOrder[] | null,
  ownerships: readonly (string | null)[] | null,
  pullRequestFiles: readonly string[] | null,
  sha256: (bytes: Uint8Array) => string,
): Promise<OrchestratorUnitFactsUnit> {
  const { lane, merged } = laneInput;
  if (!PLANNED_LANE_ID_PATTERN.test(lane)) {
    return {
      lane,
      title: null,
      tierText: null,
      tier2: null,
      briefFiles: null,
      held: null,
      reviewed: null,
      merged,
      dependenciesMerged: null,
      approvedOrder: null,
      pathsFree: null,
    };
  }
  const dispatch =
    dir === null ? ABSENT : await readInSubdirectory(dir, 'briefs', briefsState, `${lane}.dispatch.md`, MAX_FILE_BYTES);
  const notes = dir === null ? ABSENT : await readInSubdirectory(dir, 'briefs', briefsState, `${lane}.notes.md`, MAX_FILE_BYTES);
  const receipt =
    dir === null ? ABSENT : await readInSubdirectory(dir, 'fable-receipts', receiptsState, `${lane}.receipt`, MAX_FILE_BYTES);
  const notesFacts = notes.kind === 'ok' ? parseNotesFacts(notes.record.text) : null;
  const approvedOrder = orders === null || ownerships === null ? null : ownerships.some((owner) => owner === lane);
  return {
    lane,
    title: notesFacts === null ? null : notesFacts.title,
    tierText: notesFacts === null ? null : notesFacts.tierText,
    tier2: tier2Fact(notesFacts, laneInput.planTier),
    briefFiles: dir === null ? null : briefFilesFact(dispatch, notes),
    held: heldFact(briefNames, lane),
    reviewed: dir === null ? null : reviewedFact(receipt, dispatch, notes, lane, sha256),
    merged,
    dependenciesMerged: notesFacts === null ? null : dependenciesMergedFact(notesFacts, lanes),
    approvedOrder,
    pathsFree: pathsFreeFact(notesFacts === null ? null : notesFacts.owned, lane, orders, ownerships, pullRequestFiles),
  };
}

/**
 * Reads one operator tick directory into the unit facts. It never throws and
 * never writes: what cannot be read is `null`, and `merged` and
 * `approvedOrder` still come from the input when the directory is unusable.
 */
export async function readUnitFacts(input: OrchestratorUnitFactsInput): Promise<OrchestratorUnitFacts> {
  const dir = resolveTickDirectory(input.dir);
  const briefsState: DirectoryState = dir === null ? 'refused' : subdirectoryState(dir, 'briefs');
  const receiptsState: DirectoryState = dir === null ? 'refused' : subdirectoryState(dir, 'fable-receipts');
  const briefNames = dir === null || briefsState !== 'ok' ? null : await listBriefNames(dir);
  const dayState = dir === null ? null : await dayStateOf(dir);
  const ownerships = input.approvedOrders === null ? null : orderOwnerLanes(input.lanes, input.approvedOrders);
  const units: OrchestratorUnitFactsUnit[] = [];
  for (const lane of input.lanes) {
    units.push(
      await unitFactsOf(
        lane,
        input.lanes,
        dir,
        briefsState,
        receiptsState,
        briefNames,
        input.approvedOrders,
        ownerships,
        input.openPullRequestFiles,
        input.sha256,
      ),
    );
  }
  return { dayState, units };
}

async function dayStateOf(dir: string): Promise<string | null> {
  const record = await readRecord(join(dir, 'day-state.md'), MAX_DAY_STATE_BYTES);
  return record.kind === 'ok' ? record.record.text : null;
}
