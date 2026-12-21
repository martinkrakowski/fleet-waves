/**
 * Pure evaluator that picks which candidate units to queue for dispatch.
 *
 * Every candidate is either selected, refused with exactly one typed reason,
 * or deferred (eligible, but beyond the requested maximum count). Refusal
 * precedence is fixed: hold, already-merged, live-run, dependency-unmerged,
 * path-overlap, tier2-limit, size. A candidate whose own fields cannot be
 * read is refused as `malformed` before any other check, because none of the
 * other reasons can be decided for it.
 *
 * Selection order: a unit that another candidate depends on goes first, then
 * lower tier before higher, then by id. A dependency counts as met only when
 * it is in the merged set; a merely selected dependency does not unblock its
 * dependents. Whether two paths overlap is decided only by the admission
 * predicate `laneRunOwnedPathsOverlap`, so a unit selected here is not turned
 * away there for its paths. Already-selected candidates claim their paths, so
 * the first selected wins. The Tier 2 limit counts running plus already-selected runs.
 *
 * Hostile input is snapshotted once with `snapshotPlainData` before it is
 * read. The accepted input has at most 1000 candidates, 64 paths and 32
 * dependencies per candidate, and 2000 running paths. The function never
 * throws; a bad input returns a typed refusal of the whole call.
 *
 * Cost: O(C log C) for the single sort, plus one pass over candidates. Each
 * path check costs O(depth) map lookups (depth <= 128 by the 256 character
 * path limit) and one predicate call over the at most 2 * depth + 1 claims
 * they find, so the total is O((C*64 + 2000) * 128) at most.
 */
import { snapshotPlainData } from "@fleet/shared";
import type { IsProxy, PlainDataLimits } from "@fleet/shared";
import {
  isSharedAppendPath,
  isSyncGeneratedBarrelPath,
  laneRunOwnedPathsOverlap,
  ownedRootOf,
} from "./lane-run-packages.js";

/** Largest accepted candidate list. */
export const QUEUE_MAX_CANDIDATES = 1000;
/** Largest accepted owned-path list of one candidate. */
export const QUEUE_MAX_PATHS_PER_UNIT = 64;
/** Largest accepted dependency list of one candidate. */
export const QUEUE_MAX_DEPENDENCIES_PER_UNIT = 32;
/** Largest accepted list of running paths. */
export const QUEUE_MAX_RUNNING_PATHS = 2000;
/** Largest accepted list of merged or live unit ids. */
export const QUEUE_MAX_ID_SET = 5000;

const MAX_STRING = 256;

/** Why one candidate was not selected, in precedence order. */
export type QueueRefusalReason =
  | "hold"
  | "already-merged"
  | "live-run"
  | "dependency-unmerged"
  | "path-overlap"
  | "tier2-limit"
  | "size"
  | "malformed";

/** One refused candidate. `id` is `#<index>` when the candidate has no usable id. */
export interface QueueRefusal {
  readonly id: string;
  readonly reason: QueueRefusalReason;
  /** The hold token, only for a `hold` refusal that carries one. */
  readonly holdReason: string | null;
}

/** The typed result of an evaluation. */
export type QueueEvaluation =
  | {
      readonly ok: true;
      readonly selected: readonly string[];
      readonly deferred: readonly string[];
      readonly refused: readonly QueueRefusal[];
    }
  | { readonly ok: false; readonly reason: "invalid-input" | "over-bound" };

const INVALID: QueueEvaluation = Object.freeze({
  ok: false,
  reason: "invalid-input",
});
const OVER_BOUND: QueueEvaluation = Object.freeze({
  ok: false,
  reason: "over-bound",
});

const SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 16,
  maxArrayLength: QUEUE_MAX_ID_SET + 1,
  maxNodes: 250_000,
  maxStringLength: MAX_STRING,
});

interface Unit {
  readonly id: string;
  readonly tier: number;
  readonly dependsOn: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly hasHold: boolean;
  readonly holdReason: string | null;
  readonly size: number;
  readonly unblocker: boolean;
}

interface Settings {
  readonly merged: ReadonlySet<string>;
  readonly live: ReadonlySet<string>;
  readonly tier2Running: number;
  readonly tier2Limit: number;
  readonly maxCount: number;
  readonly maxSize: number;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOKEN_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const CANDIDATE_KEYS = [
  "id",
  "tier",
  "dependsOn",
  "ownedPaths",
  "hasHold",
  "holdReason",
  "declaredSizeEstimate",
];
const INPUT_KEYS = [
  "candidates",
  "mergedUnitIds",
  "liveUnitIds",
  "runningPaths",
  "tier2Running",
  "tier2Limit",
  "maxCount",
  "maxSizeEstimate",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_STRING &&
    ID_PATTERN.test(value)
  );
}

/**
 * An owned path this evaluator can decide on, as written, else null. Its root
 * is the one the admission predicate uses (`ownedRootOf`: trailing slashes and
 * one trailing glob segment stripped). Refused rather than guessed: a padded
 * path or segment, any glob outside a trailing whole segment (the predicate
 * would read `a/b*` as `a/b`), a `?`, brace or `!` pattern, an empty, `.` or `..` segment, a backslash or a
 * control character. Square brackets are literal: route files are named so.
 */
function readOwnedPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_STRING) {
    return null;
  }
  const root = ownedRootOf(value);
  if (root === null || !value.startsWith(root) || /[*?{}!\\]/u.test(root)) {
    return null;
  }
  const suffix = value.slice(root.length);
  if ((suffix !== "" && !suffix.startsWith("/")) || hasControlCharacter(root)) {
    return null;
  }
  const clean = root
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && part.trim() === part);
  return clean && value.trim() === value ? value : null;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function readList(
  value: unknown,
  max: number,
  canon: (item: unknown) => string | null,
  allowDuplicates = false,
): string[] | null {
  if (!Array.isArray(value) || value.length > max) {
    return null;
  }
  const items: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const key = canon(item);
    if (key === null) {
      return null;
    }
    if (seen.has(key)) {
      if (allowDuplicates) {
        continue;
      }
      return null;
    }
    seen.add(key);
    items.push(key);
  }
  return items;
}

function idOf(item: unknown): string | null {
  return isValidId(item) ? item : null;
}

function readUnit(value: unknown): Unit | null {
  if (!isRecord(value) || !hasExactKeys(value, CANDIDATE_KEYS)) {
    return null;
  }
  const dependsOn = readList(
    value.dependsOn,
    QUEUE_MAX_DEPENDENCIES_PER_UNIT,
    idOf,
  );
  const ownedPaths = readList(
    value.ownedPaths,
    QUEUE_MAX_PATHS_PER_UNIT,
    readOwnedPath,
    true,
  );
  const holdReason = value.holdReason;
  const holdOk =
    holdReason === null ||
    (typeof holdReason === "string" &&
      holdReason.length <= 64 &&
      TOKEN_PATTERN.test(holdReason));
  const tier = value.tier;
  if (
    !isValidId(value.id) ||
    dependsOn === null ||
    ownedPaths === null ||
    ownedPaths.length === 0 ||
    typeof value.hasHold !== "boolean" ||
    !holdOk ||
    !(tier === 0 || tier === 1 || tier === 2) ||
    !isCount(value.declaredSizeEstimate) ||
    dependsOn.includes(value.id)
  ) {
    return null;
  }
  return {
    id: value.id,
    tier,
    dependsOn,
    ownedPaths,
    hasHold: value.hasHold,
    holdReason: holdReason as string | null,
    size: value.declaredSizeEstimate,
    unblocker: false,
  };
}

/**
 * The claimed paths, indexed by root so that one check hands the predicate only
 * the claims near a path. The index never decides an overlap. A sync-generated
 * barrel holds nothing exclusive in the predicate, so it is not kept.
 */
class PathClaims {
  /** Per root, at most one shared append claim and one other claim: the only distinction the predicate draws. */
  private readonly byRoot = new Map<string, string[]>();
  /** Per proper ancestor of a claimed root, one claim below it. */
  private readonly below = new Map<string, string>();

  overlaps(path: string): boolean {
    const near: string[] = [];
    let root = ownedRootOf(path) ?? "";
    const descendant = this.below.get(root);
    if (descendant !== undefined) {
      near.push(descendant);
    }
    while (root !== "") {
      near.push(...(this.byRoot.get(root) ?? []));
      root = root.slice(0, Math.max(root.lastIndexOf("/"), 0));
    }
    return (
      near.length > 0 &&
      laneRunOwnedPathsOverlap(
        { repository: "", ownedPaths: [path] },
        { repository: "", ownedPaths: near },
      )
    );
  }

  claim(path: string): void {
    const root = ownedRootOf(path);
    if (root === null || isSyncGeneratedBarrelPath(path)) {
      return;
    }
    const held = this.byRoot.get(root) ?? [];
    if (!held.some((other) => isSharedAppendPath(other) === isSharedAppendPath(path))) {
      this.byRoot.set(root, [...held, path]);
    }
    // An ancestor already listed has all of its own ancestors listed too.
    let ancestor = root.slice(0, Math.max(root.lastIndexOf("/"), 0));
    while (ancestor !== "" && !this.below.has(ancestor)) {
      this.below.set(ancestor, path);
      ancestor = ancestor.slice(0, Math.max(ancestor.lastIndexOf("/"), 0));
    }
  }
}

function refuse(unit: Unit, reason: QueueRefusalReason): QueueRefusal {
  return Object.freeze({
    id: unit.id,
    reason,
    holdReason: reason === "hold" ? unit.holdReason : null,
  });
}

/** The first static refusal of a unit, or null. Order is the documented precedence. */
function staticRefusal(unit: Unit, settings: Settings): QueueRefusalReason | null {
  if (unit.hasHold) {
    return "hold";
  }
  if (settings.merged.has(unit.id)) {
    return "already-merged";
  }
  if (settings.live.has(unit.id)) {
    return "live-run";
  }
  if (unit.dependsOn.some((dependency) => !settings.merged.has(dependency))) {
    return "dependency-unmerged";
  }
  return null;
}

function compareUnits(left: Unit, right: Unit): number {
  if (left.unblocker !== right.unblocker) {
    return left.unblocker ? -1 : 1;
  }
  if (left.tier !== right.tier) {
    return left.tier - right.tier;
  }
  if (left.id === right.id) {
    return 0;
  }
  return left.id < right.id ? -1 : 1;
}

function readSettings(input: Record<string, unknown>): Settings | null {
  const merged = readList(input.mergedUnitIds, QUEUE_MAX_ID_SET, idOf);
  const live = readList(input.liveUnitIds, QUEUE_MAX_ID_SET, idOf);
  const { tier2Running, tier2Limit, maxCount, maxSizeEstimate } = input;
  if (
    merged === null ||
    live === null ||
    !isCount(tier2Running) ||
    !isCount(tier2Limit) ||
    !isCount(maxCount) ||
    !isCount(maxSizeEstimate)
  ) {
    return null;
  }
  return {
    merged: new Set(merged),
    live: new Set(live),
    tier2Running,
    tier2Limit,
    maxCount,
    maxSize: maxSizeEstimate,
  };
}

interface Parsed {
  readonly units: readonly Unit[];
  readonly malformed: readonly QueueRefusal[];
}

/** The candidate's own id when it is a valid own data property, else `#<index>`. */
function fallbackId(item: unknown, index: number): string {
  if (isRecord(item) && Object.keys(item).includes("id") && isValidId(item.id)) {
    return item.id;
  }
  return `#${index}`;
}

/** Split candidates into readable units and `malformed` refusals; duplicate ids are all malformed. */
function parseCandidates(raw: readonly unknown[]): Parsed {
  const read = raw.map((item) => readUnit(item));
  const counts = new Map<string, number>();
  raw.forEach((item, index) => {
    const id = fallbackId(item, index);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  });
  const dependedOn = new Set<string>();
  for (const unit of read) {
    for (const dependency of unit?.dependsOn ?? []) {
      dependedOn.add(dependency);
    }
  }
  const units: Unit[] = [];
  const malformed: QueueRefusal[] = [];
  read.forEach((unit, index) => {
    const id = fallbackId(raw[index], index);
    if (unit === null || (counts.get(id) ?? 0) > 1) {
      malformed.push(
        Object.freeze({
          id,
          reason: "malformed",
          holdReason: null,
        }),
      );
      return;
    }
    units.push({ ...unit, unblocker: dependedOn.has(unit.id) });
  });
  return { units, malformed };
}

function readRunningPaths(value: unknown): PathClaims | null {
  const paths = readList(value, QUEUE_MAX_RUNNING_PATHS, readOwnedPath, true);
  if (paths === null) {
    return null;
  }
  const claims = new PathClaims();
  for (const path of paths) {
    claims.claim(path);
  }
  return claims;
}

function select(
  ordered: readonly Unit[],
  settings: Settings,
  claims: PathClaims,
  refused: QueueRefusal[],
): { selected: string[]; deferred: string[] } {
  const selected: string[] = [];
  const deferred: string[] = [];
  let tier2 = settings.tier2Running;
  for (const unit of ordered) {
    let reason: QueueRefusalReason | null = null;
    if (unit.ownedPaths.some((path) => claims.overlaps(path))) {
      reason = "path-overlap";
    } else if (unit.tier === 2 && tier2 >= settings.tier2Limit) {
      reason = "tier2-limit";
    } else if (unit.size > settings.maxSize) {
      reason = "size";
    }
    if (reason !== null) {
      refused.push(refuse(unit, reason));
    } else if (selected.length >= settings.maxCount) {
      deferred.push(unit.id);
    } else {
      selected.push(unit.id);
      tier2 += unit.tier === 2 ? 1 : 0;
      unit.ownedPaths.forEach((path) => claims.claim(path));
    }
  }
  return { selected, deferred };
}

/**
 * Evaluate queue candidates. `input` is one plain object with exactly the own
 * data properties `candidates` (each: `id`, `tier` 0..2, `dependsOn`,
 * `ownedPaths`, `hasHold`, `holdReason` token or null, `declaredSizeEstimate`
 * a non-negative integer), `mergedUnitIds`, `liveUnitIds` (merged ids and ids
 * with a live run or non-terminal work order), `runningPaths` (owned paths of
 * every running or parked run), `tier2Running`, `tier2Limit`, `maxCount` and
 * `maxSizeEstimate`. `isProxy` must be a trusted Proxy detector. Any missing
 * or unreadable top-level input returns `invalid-input` for the whole call;
 * an unreadable candidate is refused as `malformed`.
 */
export function evaluateQueueCandidates(
  input: unknown,
  isProxy: IsProxy,
): QueueEvaluation {
  try {
    const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return snapshot.reason === "too-many-items" ? OVER_BOUND : INVALID;
    }
    const value: unknown = snapshot.value;
    if (!isRecord(value) || !hasExactKeys(value, INPUT_KEYS)) {
      return INVALID;
    }
    const raw = value.candidates;
    if (!Array.isArray(raw)) {
      return INVALID;
    }
    if (raw.length > QUEUE_MAX_CANDIDATES) {
      return OVER_BOUND;
    }
    const settings = readSettings(value);
    const claims = readRunningPaths(value.runningPaths);
    if (settings === null || claims === null) {
      return INVALID;
    }
    const { units, malformed } = parseCandidates(raw);
    const refused: QueueRefusal[] = [...malformed];
    const eligible: Unit[] = [];
    for (const unit of units) {
      const reason = staticRefusal(unit, settings);
      if (reason === null) {
        eligible.push(unit);
      } else {
        refused.push(refuse(unit, reason));
      }
    }
    const { selected, deferred } = select(
      eligible.sort(compareUnits),
      settings,
      claims,
      refused,
    );
    return Object.freeze({
      ok: true,
      selected: Object.freeze(selected),
      deferred: Object.freeze(deferred),
      refused: Object.freeze(refused),
    });
  } catch {
    return INVALID;
  }
}
