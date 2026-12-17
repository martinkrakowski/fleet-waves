import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { laneRunOwnedPathsOverlap } from './lane-run-packages.js';

/**
 * Keys that must never survive into a fan-out result: an own `__proto__`,
 * `constructor` or `prototype` key anywhere in the untrusted input is a
 * prototype-pollution attempt and is refused, never returned as a seat,
 * winner or part. The snapshot output is a null-prototype frozen record, so
 * these keys survive snapshotting as ordinary own keys and are refused here.
 */
const POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const DEFAULT_SEAT_COUNT = 2;
const MAX_SEAT_COUNT = 3;
const MAX_SUB_LANES = 3;
const MIN_SUB_LANES = 2;
const SPLIT_REPOSITORY = 'split-parent';

/**
 * Whether a supplied detector is a trusted function. An omitted or
 * non-function detector is refused: defaulting to a no-op `() => false`
 * would snapshot a Proxy while its traps run and could accept
 * trap-controlled data.
 */
function isTrustedDetector(isProxy: unknown): isProxy is IsProxy {
  return typeof isProxy === 'function';
}

/**
 * Whether a snapshotted value is a plain record. `snapshotPlainData` emits
 * frozen null-prototype records for plain objects, frozen dense arrays for
 * arrays, and primitives for `null`/booleans/numbers/strings, so this check
 * alone separates records from arrays and from every non-object snapshot.
 */
/**
 * The trusted detector a caller injected. `isTrustedDetector` has already
 * refused a non-function one, so this is the injected function itself; every
 * call site reads the detector through it, never the raw argument twice.
 */
function proxyDetectorOf(isProxy: IsProxy): IsProxy {
  return isProxy;
}

/**
 * Whether two underlying model families count as the same family. This is the
 * shape of the optional `sameFamily` callback `selectFanOutSeats` accepts;
 * the default is exact string equality of the derived families.
 */
export type FanOutSameFamily = (left: string, right: string) => boolean;

/** The default family equality: two families are the same exactly when equal. */
function defaultSameFamily(left: string, right: string): boolean {
  return left === right;
}

/**
 * Whether a candidate is a non-Proxy function. A detector that throws or
 * answers anything but `false` is an unknown state and counts as a refusal.
 */
function isNonProxyFunction(candidate: unknown, detector: IsProxy): boolean {
  try {
    if (typeof candidate !== 'function') {
      return false;
    }
    return detector(candidate) === false;
  } catch {
    return false;
  }
}

/**
 * Whether any already selected family is the same as `family` under the
 * supplied callback. `null` means the callback threw, which is refused rather
 * than treated as a distinct or a matching family.
 */
function matchesSelectedFamily(
  selected: readonly string[],
  family: string,
  sameFamily: FanOutSameFamily,
): boolean | null {
  try {
    return selected.some((candidate) => sameFamily(candidate, family));
  } catch {
    return null;
  }
}

function isRecordSnapshot(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks a snapshotted value and, through records and arrays, every nested value. */
function hasNoPollutingKeys(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.every((item) => hasNoPollutingKeys(item));
  }
  if (!isRecordSnapshot(value)) {
    return true;
  }
  return Object.keys(value).every(
    (key) => !POLLUTING_KEYS.has(key) && hasNoPollutingKeys(value[key]),
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** A repository-relative path: no surrounding whitespace, no empty, `.` or `..` segment. */
function isUsablePath(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim() === value
    && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isPathList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => isUsablePath(item));
}

function isIdList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => isNonEmptyString(item));
}

/**
 * The literal tree root a parent owned path names: a trailing glob segment
 * (`/**`, `/*` or `*`) and any trailing `/` are stripped, because valid owned
 * paths include globs and a part path on or below a glob's root is contained
 * by it. A parent that reduces to nothing (for example a bare `*`) names no
 * tree and contains nothing.
 */
function parentRootOf(parent: string): string | null {
  let root = parent.replace(/\/+$/u, '');
  root = root.replace(/\/\*\*$|\/\*$|\*$/u, '');
  return root === '' ? null : root;
}

/**
 * Whether a part path is contained by a parent owned path: equal to the
 * parent's glob-stripped root or below it on a `/` boundary. A trailing glob
 * on the parent (`packages/app-a/**`) does not make a literal part path below
 * that root (`packages/app-a/src`) outside the parent.
 */
function isWithin(path: string, parent: string): boolean {
  const root = parentRootOf(parent);
  if (root === null) {
    return false;
  }
  return path === root || path.startsWith(`${root}/`);
}

/**
 * The underlying model family of a model id. This is a copy of
 * `underlyingModelFamily` in `@fleet/evidence-and-acceptance` (and of the
 * installation copy): the domain may not import another context, so the
 * three bodies are kept identical and must change together.
 */
function underlyingModelFamily(model: string): string {
  let value = model.trim().toLowerCase();
  const hashIndex = value.indexOf('#');
  if (hashIndex !== -1) {
    value = value.slice(0, hashIndex);
  }
  const separatorIndex = value.lastIndexOf('/');
  if (separatorIndex !== -1) {
    value = value.slice(separatorIndex + 1);
  }
  const specialIndex = value.search(/[:@]/);
  if (specialIndex !== -1) {
    value = value.slice(0, specialIndex);
  }
  const letters = /^[a-z]*/.exec(value);
  return letters === null ? '' : letters[0];
}

/**
 * The underlying model family of a seat entry, or `null` when the entry is not a
 * seat record with a non-empty string `tool` and `model` whose model yields a
 * non-empty family.
 */
function seatFamilyOf(entry: unknown): string | null {
  if (!isRecordSnapshot(entry) || !isNonEmptyString(entry.tool) || !isNonEmptyString(entry.model)) {
    return null;
  }
  const family = underlyingModelFamily(entry.model);
  return family === '' ? null : family;
}

/**
 * selectFanOutSeats – pick N seats for a best-of-N fan-out, in plan order, with
 * pairwise distinct underlying model families. `seatCount` defaults to 2 and
 * must be an integer from 2 to 3. An optional `sameFamily` callback replaces
 * the default family equality; when provided it must be a non-Proxy function
 * and is refused with `{ ok: false, reason: 'invalid-input', detail:
 * 'sameFamily must be a non-Proxy function' }` before it is ever invoked —
 * a `null` or non-function `sameFamily` is refused the same way, and an
 * `undefined` `sameFamily` uses the default. A detector that throws or answers
 * anything but `false` for the callback refuses it the same way, and a callback
 * that throws while comparing families yields `{ kind: 'invalid-input' }`.
 * Untrusted input is read ONLY once
 * through snapshotPlainData; the injected isProxy detector is required and
 * must be a trusted function — an omitted or non-function detector is refused
 * (`invalid-input`) rather than defaulted to a no-op, so no Proxy's traps ever
 * run. Every seat entry is validated, not only the selected ones. Every
 * refusal is a typed result; never throws.
 */
export function selectFanOutSeats(
  input: unknown,
  isProxy: IsProxy,
  seatCount?: number,
  sameFamilyCandidate?: FanOutSameFamily,
):
  | { kind: 'invalid-input' }
  | { kind: 'fan-out-seats-exhausted' }
  | { kind: 'ok'; seats: readonly string[] }
  | { ok: false; reason: 'invalid-input'; detail: 'sameFamily must be a non-Proxy function' } {
  const wanted = seatCount === undefined ? DEFAULT_SEAT_COUNT : seatCount;
  if (!Number.isInteger(wanted) || wanted < DEFAULT_SEAT_COUNT || wanted > MAX_SEAT_COUNT) {
    return { kind: 'invalid-input' };
  }
  if (!isTrustedDetector(isProxy)) {
    return { kind: 'invalid-input' };
  }
  const detector = proxyDetectorOf(isProxy);
  if (sameFamilyCandidate !== undefined && !isNonProxyFunction(sameFamilyCandidate, detector)) {
    return { ok: false, reason: 'invalid-input', detail: 'sameFamily must be a non-Proxy function' };
  }
  const sameFamily = sameFamilyCandidate ?? defaultSameFamily;
  const snap = snapshotPlainData(input, isProxy);
  if (!snap.ok || !isRecordSnapshot(snap.value) || !hasNoPollutingKeys(snap.value)) {
    return { kind: 'invalid-input' };
  }
  const record = snap.value;
  const seatIds = Object.keys(record);
  if (seatIds.length === 0) {
    return { kind: 'invalid-input' };
  }
  const seats: string[] = [];
  const families: string[] = [];
  for (const seatId of seatIds) {
    const family = seatFamilyOf(record[seatId]);
    if (family === null) {
      return { kind: 'invalid-input' };
    }
    if (seats.length < wanted) {
      const matched = matchesSelectedFamily(families, family, sameFamily);
      if (matched === null) {
        return { kind: 'invalid-input' };
      }
      if (!matched) {
        families.push(family);
        seats.push(seatId);
      }
    }
  }
  if (seats.length < wanted) {
    return { kind: 'fan-out-seats-exhausted' };
  }
  return { kind: 'ok', seats };
}

/**
 * selectFanOutWinner – choose one winner from the candidate seats.  The
 * candidates must be a plain dense array (an array-like record with a lying
 * `length` is a record and is refused) and every candidate must be a plain
 * record carrying a non-empty string `id` and, when present, a numeric
 * `weight`; the winner is the first candidate's `id`.  Untrusted input is read
 * ONLY once through snapshotPlainData; the injected isProxy detector is
 * required and must be a trusted function — an omitted or non-function
 * detector is refused (`invalid`) rather than defaulted to a no-op, so no
 * Proxy's traps ever run.  Every refusal is a typed result; never throws.
 */
export function selectFanOutWinner(
  candidates: unknown,
  isProxy: IsProxy,
): { kind: 'invalid'; winner?: string } | { kind: 'ok'; winner: string } {
  if (!isTrustedDetector(isProxy)) {
    return { kind: 'invalid' };
  }
  const snap = snapshotPlainData(candidates, isProxy);
  if (!snap.ok || !Array.isArray(snap.value) || !hasNoPollutingKeys(snap.value)) {
    return { kind: 'invalid' };
  }
  const items: readonly unknown[] = snap.value;
  if (items.length === 0) {
    return { kind: 'invalid' };
  }
  for (const item of items) {
    if (!isRecordSnapshot(item) || !isNonEmptyString(item.id)) {
      return { kind: 'invalid' };
    }
    if (item.weight !== undefined && typeof item.weight !== 'number') {
      return { kind: 'invalid' };
    }
  }
  const winner = (items[0] as { readonly id: string }).id;
  return { kind: 'ok', winner };
}

/** One declared part of an auto-split: its owned paths and the parts it lands after. */
interface DeclaredPart {
  readonly partId: string;
  readonly ownedPaths: readonly string[];
  readonly landsAfter: readonly string[];
}

function declaredPartOf(value: unknown): DeclaredPart | null {
  if (!isRecordSnapshot(value)) {
    return null;
  }
  const { partId, ownedPaths, landsAfter } = value;
  if (!isNonEmptyString(partId) || !isPathList(ownedPaths) || ownedPaths.length === 0 || !isIdList(landsAfter)) {
    return null;
  }
  return { partId, ownedPaths, landsAfter };
}

/** The merge order of the parts, or `null` when a dependency names a missing part or the graph has a cycle. */
function mergeOrderOf(parts: readonly DeclaredPart[]): readonly string[] | null {
  const order: string[] = [];
  const placed = new Set<string>();
  let remaining: readonly DeclaredPart[] = parts;
  while (remaining.length > 0) {
    const ready = remaining.find((part) => part.landsAfter.every((id) => placed.has(id)));
    if (ready === undefined) {
      return null;
    }
    order.push(ready.partId);
    placed.add(ready.partId);
    remaining = remaining.filter((part) => part !== ready);
  }
  return order;
}

/**
 * planAutoSplit – check a declared partition of a parent's owned paths. The
 * input is a plain record with `parentOwnedPaths` (a non-empty list of usable
 * paths, trailing globs allowed) and `parts` (at least 2 records, each with a
 * unique non-empty `partId`, a non-empty `ownedPaths` list and a `landsAfter`
 * list of part ids). `maxSubLanes`, when given, is the policy's effective cap:
 * an integer from 2 to 3 bounds the part count and any cap outside that range
 * is refused; when omitted the cap is 3. Refusals, in order: `split-invalid`
 * for shape, count above the effective cap, duplicate ids and paths outside
 * the parent; `split-overlap` when two parts overlap under
 * `laneRunOwnedPathsOverlap`; `split-incomplete` when a parent path has no part
 * path under it; `split-cycle` when `landsAfter` names a missing part or the
 * dependencies form a cycle. On success the merge order is returned. Untrusted
 * input is read ONLY once through snapshotPlainData; the injected isProxy
 * detector is required and must be a trusted function — an omitted or
 * non-function detector is refused (`split-invalid`) rather than defaulted to
 * a no-op, so no Proxy's traps ever run. Never throws.
 */
export function planAutoSplit(
  input: unknown,
  isProxy: IsProxy,
  maxSubLanes?: number,
):
  | { kind: 'split-invalid' | 'split-overlap' | 'split-incomplete' | 'split-cycle' }
  | { kind: 'ok'; mergeOrder: readonly string[] } {
  const cap = maxSubLanes === undefined ? MAX_SUB_LANES : maxSubLanes;
  if (!Number.isInteger(cap) || cap < MIN_SUB_LANES || cap > MAX_SUB_LANES) {
    return { kind: 'split-invalid' };
  }
  if (!isTrustedDetector(isProxy)) {
    return { kind: 'split-invalid' };
  }
  const snap = snapshotPlainData(input, isProxy);
  if (!snap.ok || !isRecordSnapshot(snap.value) || !hasNoPollutingKeys(snap.value)) {
    return { kind: 'split-invalid' };
  }
  const { parentOwnedPaths, parts: partValues } = snap.value;
  if (
    !isPathList(parentOwnedPaths)
    || parentOwnedPaths.length === 0
    || !Array.isArray(partValues)
    || partValues.length < MIN_SUB_LANES
    || partValues.length > cap
  ) {
    return { kind: 'split-invalid' };
  }
  const parts: DeclaredPart[] = [];
  for (const value of partValues) {
    const part = declaredPartOf(value);
    if (part === null) {
      return { kind: 'split-invalid' };
    }
    parts.push(part);
  }
  if (new Set(parts.map((part) => part.partId)).size !== parts.length) {
    return { kind: 'split-invalid' };
  }
  for (const part of parts) {
    for (const path of part.ownedPaths) {
      if (!parentOwnedPaths.some((parent) => isWithin(path, parent))) {
        return { kind: 'split-invalid' };
      }
    }
  }
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      const overlap = laneRunOwnedPathsOverlap(
        { repository: SPLIT_REPOSITORY, ownedPaths: parts[i].ownedPaths },
        { repository: SPLIT_REPOSITORY, ownedPaths: parts[j].ownedPaths },
      );
      if (overlap) {
        return { kind: 'split-overlap' };
      }
    }
  }
  const complete = parentOwnedPaths.every((parent) =>
    parts.some((part) => part.ownedPaths.some((path) => isWithin(path, parent))),
  );
  if (!complete) {
    return { kind: 'split-incomplete' };
  }
  const mergeOrder = mergeOrderOf(parts);
  if (mergeOrder === null) {
    return { kind: 'split-cycle' };
  }
  return { kind: 'ok', mergeOrder };
}
