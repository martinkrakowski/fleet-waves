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
 * Every read is anchored to a checked directory handle, never to a path that
 * is checked and used later. The tick directory is opened once without
 * following a link, each fixed child folder is opened through that handle,
 * and each file is opened through the child handle. On Linux the anchor is
 * `/proc/self/fd/<n>`, so replacing a checked folder with a link (or with
 * another folder) after the check cannot redirect a later read out of the
 * directory. A host without descriptor paths has no anchor and is refused:
 * nothing is read there rather than read through an unchecked path.
 *
 * Hostile input, pinned explicitly. Every refusal below is a typed `null` fact
 * (or a typed `false` where the contract says so); no case throws a named
 * error and no case returns a pass:
 * - Bounded bytes: a file over 64 KiB (8 KiB for the day state) is refused
 *   before it is parsed and its facts are `null`; a brief folder of more than
 *   65536 entries is not listed further and `held` is `null`.
 * - Schema validation: bytes that are not UTF-8 or hold a NUL give `null`; a
 *   missing notes line gives `null` for its fact. No case throws.
 * - Approved orders: a list with a hole, or an order with a malformed id, plan
 *   reference or owned paths, makes the order facts unknown; unknown work is
 *   never a free path.
 * - Exact keys: an unknown notes key is ignored; any other non-empty receipt
 *   line makes `reviewed` `null`.
 * - Reserved keys (`__proto__`, `constructor`, `prototype`): ignored in notes,
 *   `null` for a receipt. Lines are kept in typed records and compared as
 *   literals; no plain object is ever indexed by a file-supplied key.
 * - Array-like objects where an array is declared: not possible; the list
 *   inputs come from typed callers in this process.
 */

import { constants, existsSync, realpathSync } from 'node:fs';
import { open, opendir, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { ID_TOKEN_PATTERN } from '../../domain/held-work-order.js';
import {
  PLAN_ID_PATTERN,
  PLAN_PROJECT_ID_PATTERN,
  PLANNED_LANE_ID_PATTERN,
} from '../../domain/lane-plan-records.js';

/** The fixed prefix an approved work-order id carries (`orchestrator-policy.ts` uses the same). */
const WORK_ORDER_PREFIX = 'wo-fleet-v2-';
const MAX_FILE_BYTES = 65_536;
const MAX_DAY_STATE_BYTES = 8_192;
const MAX_DIR_ENTRIES = 65_536;
const HEX64 = /^[0-9a-f]{64}$/;
/** Every line ending counts, so a file with CR endings cannot hide a line. */
const LINE_END = /\r\n|\r|\n/;
const NOTES_KEY_LINE = /^([A-Z][A-Z_]*):(.*)$/;
const TIER_VALUES: ReadonlyMap<string, '0' | '1' | '2'> = new Map([['0', '0'], ['1', '1'], ['2', '2']]);
/** Linux descriptor paths: the only way to address a directory through its own open handle. */
const DESCRIPTOR_DIRECTORY = '/proc/self/fd';
const DESCRIPTOR_PATHS_SUPPORTED = process.platform === 'linux' && existsSync(DESCRIPTOR_DIRECTORY);
/** A directory is opened read-only, as a directory, and never through a link. */
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** One lane of the caller's plan input; `projectId` and `planId` scope its brief and order facts. */
export interface OrchestratorUnitFactsLane {
  readonly projectId?: string;
  readonly planId?: string;
  readonly lane: string;
  readonly planTier: 0 | 1 | 2 | null;
  readonly merged: boolean;
}

/**
 * One approved order of the caller's input; `ownedPaths` is null when unreadable.
 * A list of owned paths that is empty, sparse or not comparable is not a usable order.
 */
export interface OrchestratorUnitFactsOrder {
  readonly id: string;
  readonly ownedPaths: readonly string[] | null;
  readonly planRef?: { readonly projectId: string; readonly planId: string; readonly laneId: string } | null;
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
  readonly projectId?: string;
  readonly planId?: string;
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

/** A directory pinned by its own open handle; every child read goes through it. */
interface PinnedDirectory {
  readonly handle: FileHandle;
  /** `/proc/self/fd/<fd>`: the anchored path of the pinned directory. */
  readonly base: string;
}

/** A fixed child folder: opened and pinned, absent, or refused. */
type Subdirectory =
  | { readonly state: 'ok'; readonly directory: PinnedDirectory }
  | { readonly state: 'missing' }
  | { readonly state: 'refused' };

const REFUSED_SUBDIRECTORY: Subdirectory = { state: 'refused' };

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

/** The anchored path of a pinned directory: it always names that directory's inode. */
function descriptorPath(handle: FileHandle): string {
  return join(DESCRIPTOR_DIRECTORY, String(handle.fd));
}

/**
 * The tick directory, pinned by an open handle: absolute, existing, a real
 * directory on every path component and never a link. The handle, not the
 * path, is what every later read goes through, so replacing the path after
 * the check cannot redirect a read.
 */
async function openTickDirectory(dir: string | null): Promise<PinnedDirectory | null> {
  if (dir === null || dir === '' || !isAbsolute(dir) || dir.includes('\0')) return null;
  if (!DESCRIPTOR_PATHS_SUPPORTED) return null;
  const canonical = resolve(dir);
  let handle: FileHandle | null = null;
  let pinned = false;
  try {
    handle = await open(canonical, DIRECTORY_FLAGS);
    const stat = await handle.stat();
    if (!stat.isDirectory()) return null;
    const base = descriptorPath(handle);
    // The opened inode must be the one the canonical path names: a path that
    // runs through a link, or a directory replaced after the open, differs.
    if (realpathSync(base) !== canonical) return null;
    pinned = true;
    return { handle, base };
  } catch {
    return null;
  } finally {
    if (handle !== null && !pinned) await handle.close().catch(() => undefined);
  }
}

/**
 * A fixed child folder, opened through the pinned parent and never through a
 * link. A folder that is not there is `missing`; anything else that cannot be
 * opened is `refused`.
 */
async function openSubdirectory(parent: PinnedDirectory, name: string): Promise<Subdirectory> {
  let handle: FileHandle | null = null;
  let pinned = false;
  try {
    handle = await open(join(parent.base, name), DIRECTORY_FLAGS);
    const stat = await handle.stat();
    if (!stat.isDirectory()) return { state: 'refused' };
    pinned = true;
    return { state: 'ok', directory: { handle, base: descriptorPath(handle) } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { state: code === 'ENOENT' ? 'missing' : 'refused' };
  } finally {
    if (handle !== null && !pinned) await handle.close().catch(() => undefined);
  }
}

/** One bounded, link-refusing, non-blocking read of a regular file. */
async function readRecord(base: string, fileName: string, maxBytes: number): Promise<FileRead> {
  let handle;
  try {
    handle = await open(join(base, fileName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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

/** Reads a fixed file inside a pinned child folder; a missing folder means the file is absent. */
async function readInSubdirectory(subdirectory: Subdirectory, fileName: string, maxBytes: number): Promise<FileRead> {
  if (subdirectory.state === 'missing') return ABSENT;
  if (subdirectory.state === 'refused') return REFUSED;
  return readRecord(subdirectory.directory.base, fileName, maxBytes);
}

/** The brief folder's entry names once per call, or null when it cannot be listed or is over the cap. */
async function listBriefNames(base: string): Promise<readonly string[] | null> {
  let handle;
  try {
    handle = await opendir(base);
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

/** The trimmed items of a comma separated line, or null when one is blank: such a list is unknown, not `none`. */
function listItems(value: string): string[] | null {
  const items = value.split(',').map((item) => item.trim());
  return items.includes('') ? null : items;
}

/** The characters a file or folder name of a repository path may have here; brackets name route folders. */
const PLAIN_NAME = /^[A-Za-z0-9._@+()[\]-]+$/;

/** One path below the repository root that can be compared part by part; any other form is unknown, never free. */
function isPlainPath(path: string): boolean {
  return path.split('/').every((part) => PLAIN_NAME.test(part) && part !== '.' && part !== '..');
}

/** A dense list holds a value at every index; a hole is missing work, never an absent item. */
function isDenseList(values: readonly unknown[]): boolean {
  for (let index = 0; index < values.length; index += 1) {
    if (!Object.hasOwn(values, index)) return false;
  }
  return true;
}

/**
 * The paths without a trailing slash, or null when the list is empty, sparse or one is no plain path
 * inside the repository. The owned paths of a unit and of a work order both pass here before they are compared.
 */
export function comparablePaths(paths: readonly string[]): string[] | null {
  if (!isDenseList(paths)) return null;
  const bare = paths.map((path) => path.replace(/\/$/, ''));
  return bare.length > 0 && bare.every(isPlainPath) ? bare : null;
}

/** The comparable paths of one order, or null when its list is empty, sparse or not comparable. */
function comparableOrderPaths(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const paths: unknown[] = value;
  if (!isDenseList(paths)) return null;
  const plain: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string') return null;
    plain.push(path);
  }
  return comparablePaths(plain);
}

function ownedPathItems(value: string): string[] | null {
  const items = listItems(value);
  return items === null ? null : comparablePaths(items);
}

/** Only the four declared keys are read; every other line, unknown or reserved, is ignored. */
function parseNotesFacts(text: string): NotesFacts {
  const facts: NotesFacts = { title: null, tierText: null, tierKnown: false, depends: [], owned: null, ownedKnown: false };
  let titleSeen = false;
  let tierSeen = false;
  let dependsSeen = false;
  let dependsBlank = false;
  const depends: string[] = [];
  for (const line of text.split(LINE_END)) {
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
      const items = listItems(value);
      if (items === null) dependsBlank = true;
      else depends.push(...items);
      dependsSeen = true;
    } else if (key === 'OWNED') {
      if (facts.ownedKnown) facts.owned = null;
      else facts.owned = ownedPathItems(value);
      facts.ownedKnown = true;
    }
  }
  facts.depends = dependsSeen && !dependsBlank ? depends : null;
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
  for (const raw of text.split(LINE_END)) {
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
  if (!laneSeen || !verdictSeen || lines.briefSha === null || lines.notesSha === null) lines.wellFormed = false;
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

/** The scoped key of one lane; ids never contain `/`, so it splits back exactly. */
function laneKeyOf(lane: OrchestratorUnitFactsLane): string {
  return `${lane.projectId ?? ''}/${lane.planId ?? ''}/${lane.lane}`;
}

/** Any known unmerged dependency wins; a dependency outside this plan is unknown. */
function dependenciesMergedFact(
  facts: NotesFacts,
  context: ReadContext,
  projectId: string | undefined,
  planId: string | undefined,
): boolean | null {
  if (facts.depends === null) return null;
  const ids = facts.depends.filter((id) => id !== 'none');
  if (ids.length === 0) return true;
  let unlisted = false;
  for (const id of ids) {
    const entry = context.lanes.find(
      (lane) =>
        lane.lane === id &&
        (projectId === undefined || lane.projectId === projectId) &&
        (planId === undefined || lane.planId === planId),
    );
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

function orderPrefixMatches(orderId: string, lane: string): boolean {
  return orderId.startsWith(`${WORK_ORDER_PREFIX}${lane.toLowerCase()}-`);
}

function strictOwnerOf(
  lanes: readonly OrchestratorUnitFactsLane[],
  order: OrchestratorUnitFactsOrder,
  ref: { readonly projectId: string; readonly planId: string; readonly laneId: string },
): string | null {
  const match = lanes.find(
    (lane) =>
      lane.projectId === ref.projectId &&
      lane.planId === ref.planId &&
      lane.lane === ref.laneId,
  );
  return match === undefined ? null : laneKeyOf(match);
}

/** Longest lane name that fits an order id, over all lanes. */
function longestFittingName(lanes: readonly OrchestratorUnitFactsLane[], orderId: string): string | null {
  let best: string | null = null;
  for (const lane of lanes) {
    if ((best === null || lane.lane.length > best.length) && orderPrefixMatches(orderId, lane.lane)) {
      best = lane.lane;
    }
  }
  return best;
}

/** Case-insensitive lane-name counts, matching how `orderPrefixMatches` reads order ids. */
function orderNameCounts(lanes: readonly OrchestratorUnitFactsLane[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const lane of lanes) {
    const name = lane.lane.toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/** The longest fitting name owns an order only when that name is unique. */
function prefixOwnerOf(
  lanes: readonly OrchestratorUnitFactsLane[],
  counts: ReadonlyMap<string, number>,
  orderId: string,
): string | null {
  const name = longestFittingName(lanes, orderId);
  if (name === null || counts.get(name.toLowerCase()) !== 1) return null;
  const owner = lanes.find((lane) => lane.lane === name);
  return owner === undefined ? null : laneKeyOf(owner);
}

/** Each order's owning lane key; an order with a planRef is attributed strictly. */
function orderOwnerLanes(
  lanes: readonly OrchestratorUnitFactsLane[],
  orders: readonly OrchestratorUnitFactsOrder[],
  counts: ReadonlyMap<string, number>,
): readonly (string | null)[] {
  return orders.map((order) => {
    if (order.planRef !== undefined && order.planRef !== null) {
      return strictOwnerOf(lanes, order, order.planRef);
    }
    return prefixOwnerOf(lanes, counts, order.id);
  });
}

/** Colliding lane keys that an order without a planRef cannot safely attribute. */
function ambiguousLaneKeys(
  lanes: readonly OrchestratorUnitFactsLane[],
  orders: readonly OrchestratorUnitFactsOrder[],
  counts: ReadonlyMap<string, number>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const lane of lanes) {
    if ((counts.get(lane.lane.toLowerCase()) ?? 0) === 1) continue;
    const unscoped = orders.some(
      (order) =>
        (order.planRef === undefined || order.planRef === null) &&
        longestFittingName(lanes, order.id)?.toLowerCase() === lane.lane.toLowerCase(),
    );
    if (unscoped) keys.add(laneKeyOf(lane));
  }
  return keys;
}

function pathsOverlap(one: string, other: string): boolean {
  return one === other || one.startsWith(`${other}/`) || other.startsWith(`${one}/`);
}

/** No owned path may overlap another lane's order paths or an open pull request file. */
function pathsFreeFact(
  owned: readonly string[] | null,
  laneKey: string,
  orders: readonly OrchestratorUnitFactsOrder[] | null,
  ownerships: readonly (string | null)[] | null,
  pullRequestFiles: readonly string[] | null,
): boolean | null {
  if (owned === null || orders === null || ownerships === null || pullRequestFiles === null) return null;
  const others: string[] = [];
  for (const [index, order] of orders.entries()) {
    const paths = comparableOrderPaths(order.ownedPaths);
    if (paths === null) return null;
    if (ownerships[index] !== laneKey) others.push(...paths);
  }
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

/** All-null disk facts, keeping the caller's identity and merged flag. */
function unknownUnit(lane: OrchestratorUnitFactsLane): OrchestratorUnitFactsUnit {
  return {
    projectId: lane.projectId,
    planId: lane.planId,
    lane: lane.lane,
    title: null,
    tierText: null,
    tier2: null,
    briefFiles: null,
    held: null,
    reviewed: null,
    merged: lane.merged,
    dependenciesMerged: null,
    approvedOrder: null,
    pathsFree: null,
  };
}

/** The shared facts of one `readUnitFacts` call. */
interface ReadContext {
  readonly lanes: readonly OrchestratorUnitFactsLane[];
  readonly laneNameCounts: ReadonlyMap<string, number>;
  readonly flatBriefs: Subdirectory;
  readonly flatReceipts: Subdirectory;
  readonly flatBriefNames: readonly string[] | null;
  readonly orders: readonly OrchestratorUnitFactsOrder[] | null;
  readonly ownerships: readonly (string | null)[] | null;
  readonly ambiguousKeys: ReadonlySet<string>;
  readonly pullRequestFiles: readonly string[] | null;
  readonly sha256: (bytes: Uint8Array) => string;
}

/** One lane's unit; every file is read through the pinned handles given here. */
async function unitFactsOf(
  laneInput: OrchestratorUnitFactsLane,
  briefs: Subdirectory,
  receipts: Subdirectory,
  briefNames: readonly string[] | null,
  context: ReadContext,
): Promise<OrchestratorUnitFactsUnit> {
  const { lane, merged } = laneInput;
  const dispatch = await readInSubdirectory(briefs, `${lane}.dispatch.md`, MAX_FILE_BYTES);
  const notes = await readInSubdirectory(briefs, `${lane}.notes.md`, MAX_FILE_BYTES);
  const receipt = await readInSubdirectory(receipts, `${lane}.receipt`, MAX_FILE_BYTES);
  const notesFacts = notes.kind === 'ok' ? parseNotesFacts(notes.record.text) : null;
  const key = laneKeyOf(laneInput);
  const shared = context.ambiguousKeys.has(key);
  return {
    projectId: laneInput.projectId,
    planId: laneInput.planId,
    lane,
    title: notesFacts === null ? null : notesFacts.title,
    tierText: notesFacts === null ? null : notesFacts.tierText,
    tier2: tier2Fact(notesFacts, laneInput.planTier),
    briefFiles: briefFilesFact(dispatch, notes),
    held: heldFact(briefNames, lane),
    reviewed: reviewedFact(receipt, dispatch, notes, lane, context.sha256),
    merged,
    dependenciesMerged:
      notesFacts === null
        ? null
        : dependenciesMergedFact(notesFacts, context, laneInput.projectId, laneInput.planId),
    approvedOrder: shared || context.orders === null || context.ownerships === null
      ? null
      : context.ownerships.some((owner) => owner === key),
    pathsFree: shared
      ? null
      : pathsFreeFact(notesFacts === null ? null : notesFacts.owned, key, context.orders, context.ownerships, context.pullRequestFiles),
  };
}

/** A scoped folder, opened level by level through pinned parent handles. */
async function openScopedSubdirectory(
  parent: Subdirectory,
  projectId: string,
  planId: string,
): Promise<Subdirectory> {
  if (parent.state !== 'ok') return parent;
  const project = await openSubdirectory(parent.directory, projectId);
  if (project.state !== 'ok') return project;
  try {
    return await openSubdirectory(project.directory, planId);
  } finally {
    await closeSubdirectory(project);
  }
}

function hasFlatBriefFor(names: readonly string[], lane: string): boolean {
  return names.some(
    (name) =>
      name === `${lane}.dispatch.md` ||
      name === `${lane}.notes.md` ||
      name === `${lane}.HELD` ||
      name.startsWith(`${lane}.HOLD-`),
  );
}

/** A shared lane with a missing scoped folder never reads the ambiguous flat folder. */
async function scopedMissingUnit(
  lane: OrchestratorUnitFactsLane,
  context: ReadContext,
): Promise<OrchestratorUnitFactsUnit> {
  if ((context.laneNameCounts.get(lane.lane) ?? 0) === 1) {
    return unitFactsOf(lane, context.flatBriefs, context.flatReceipts, context.flatBriefNames, context);
  }
  if (context.flatBriefNames === null || hasFlatBriefFor(context.flatBriefNames, lane.lane)) {
    return unknownUnit(lane);
  }
  const missing: Subdirectory = { state: 'missing' };
  const unit = await unitFactsOf(lane, missing, missing, [], context);
  return { ...unit, held: null, pathsFree: null };
}

interface LaneGroup {
  readonly projectId: string | undefined;
  readonly planId: string | undefined;
  readonly indices: number[];
}

/** Scoped groups in their first-seen order; each lane keeps its original index. */
function laneGroupsOf(lanes: readonly OrchestratorUnitFactsLane[]): readonly LaneGroup[] {
  const groups: LaneGroup[] = [];
  const byScope = new Map<string, LaneGroup>();
  lanes.forEach((lane, index) => {
    const scope = `${lane.projectId ?? ''}/${lane.planId ?? ''}`;
    let group = byScope.get(scope);
    if (group === undefined) {
      group = { projectId: lane.projectId, planId: lane.planId, indices: [] };
      byScope.set(scope, group);
      groups.push(group);
    }
    group.indices.push(index);
  });
  return groups;
}

/** Reads one scope's lanes with at most two pinned child folders open at a time. */
async function readGroup(
  group: LaneGroup,
  units: (OrchestratorUnitFactsUnit | null)[],
  context: ReadContext,
): Promise<void> {
  if (group.projectId === undefined || group.planId === undefined) {
    for (const index of group.indices) {
      units[index] = await unitFactsOf(
        context.lanes[index]!,
        context.flatBriefs,
        context.flatReceipts,
        context.flatBriefNames,
        context,
      );
    }
    return;
  }
  const briefs = await openScopedSubdirectory(context.flatBriefs, group.projectId, group.planId);
  const receipts = await openScopedSubdirectory(context.flatReceipts, group.projectId, group.planId);
  try {
    const scopedNames = briefs.state === 'ok' ? await listBriefNames(briefs.directory.base) : null;
    for (const index of group.indices) {
      const lane = context.lanes[index]!;
      if (briefs.state === 'refused') {
        units[index] = unknownUnit(lane);
      } else if (briefs.state === 'ok') {
        units[index] = await unitFactsOf(lane, briefs, receipts, scopedNames, context);
      } else {
        units[index] = await scopedMissingUnit(lane, context);
      }
    }
  } finally {
    await closeSubdirectory(briefs);
    await closeSubdirectory(receipts);
  }
}

/** Closes a pinned child folder; a folder that was never opened holds nothing. */
async function closeSubdirectory(subdirectory: Subdirectory): Promise<void> {
  if (subdirectory.state !== 'ok') return;
  await subdirectory.directory.handle.close().catch(() => undefined);
}

function isValidPlanRef(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.projectId === 'string' &&
    PLAN_PROJECT_ID_PATTERN.test(ref.projectId) &&
    typeof ref.planId === 'string' &&
    PLAN_ID_PATTERN.test(ref.planId) &&
    typeof ref.laneId === 'string' &&
    PLANNED_LANE_ID_PATTERN.test(ref.laneId)
  );
}

function isValidOrder(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const order = value as Record<string, unknown>;
  if (typeof order.id !== 'string' || !ID_TOKEN_PATTERN.test(order.id)) return false;
  if (order.ownedPaths !== null && comparableOrderPaths(order.ownedPaths) === null) return false;
  return isValidPlanRef(order.planRef);
}

/** A hole in the list is a missing order, never an absent one; the whole list is then unknown. */
function validOrders(orders: unknown): orders is readonly OrchestratorUnitFactsOrder[] {
  try {
    return Array.isArray(orders) && isDenseList(orders) && orders.every(isValidOrder);
  } catch {
    // A field that cannot be read makes its order, and so the list, unknown.
    return false;
  }
}

function validInputs(lanes: readonly OrchestratorUnitFactsLane[]): boolean {
  const keys = new Set<string>();
  for (const lane of lanes) {
    const scoped = lane.projectId !== undefined || lane.planId !== undefined;
    if (scoped && (lane.projectId === undefined || lane.planId === undefined)) return false;
    if (
      scoped &&
      (!PLAN_PROJECT_ID_PATTERN.test(lane.projectId as string) || !PLAN_ID_PATTERN.test(lane.planId as string))
    ) {
      return false;
    }
    if (!PLANNED_LANE_ID_PATTERN.test(lane.lane)) return false;
    const key = laneKeyOf(lane);
    if (keys.has(key)) return false;
    keys.add(key);
  }
  return true;
}

/**
 * Reads one operator tick directory into the unit facts. It never throws and
 * never writes: what cannot be read is `null`, and `merged` and
 * `approvedOrder` still come from the input when the directory is unusable.
 */
export async function readUnitFacts(input: OrchestratorUnitFactsInput): Promise<OrchestratorUnitFacts> {
  if (!validInputs(input.lanes)) {
    return { dayState: null, units: input.lanes.map(unknownUnit) };
  }
  const root = await openTickDirectory(input.dir);
  const flatBriefs = root === null ? REFUSED_SUBDIRECTORY : await openSubdirectory(root, 'briefs');
  const flatReceipts = root === null ? REFUSED_SUBDIRECTORY : await openSubdirectory(root, 'fable-receipts');
  try {
    const flatBriefNames = flatBriefs.state === 'ok' ? await listBriefNames(flatBriefs.directory.base) : null;
    const dayState = root === null ? null : await dayStateOf(root.base);
    const orders = validOrders(input.approvedOrders) ? input.approvedOrders : null;
    const lowercaseCounts = orderNameCounts(input.lanes);
    const ownerships = orders === null ? null : orderOwnerLanes(input.lanes, orders, lowercaseCounts);
    const laneNameCounts = new Map<string, number>();
    for (const lane of input.lanes) laneNameCounts.set(lane.lane, (laneNameCounts.get(lane.lane) ?? 0) + 1);
    const context: ReadContext = {
      lanes: input.lanes,
      laneNameCounts,
      flatBriefs,
      flatReceipts,
      flatBriefNames,
      orders,
      ownerships,
      ambiguousKeys: orders === null
        ? new Set<string>()
        : ambiguousLaneKeys(input.lanes, orders, lowercaseCounts),
      pullRequestFiles: input.openPullRequestFiles,
      sha256: input.sha256,
    };
    const units: (OrchestratorUnitFactsUnit | null)[] = new Array(input.lanes.length).fill(null);
    for (const group of laneGroupsOf(input.lanes)) {
      await readGroup(group, units, context);
    }
    return { dayState, units: units.map((unit, index) => unit ?? unknownUnit(input.lanes[index]!)) };
  } finally {
    await closeSubdirectory(flatBriefs);
    await closeSubdirectory(flatReceipts);
    if (root !== null) await root.handle.close().catch(() => undefined);
  }
}

async function dayStateOf(base: string): Promise<string | null> {
  const record = await readRecord(base, 'day-state.md', MAX_DAY_STATE_BYTES);
  return record.kind === 'ok' ? record.record.text : null;
}
