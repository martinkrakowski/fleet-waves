/**
 * Reads and changes of the seats and the agy security mode in a setup draft.
 * Pure and browser-safe.
 *
 * The stored draft text is decoded once here, at the boundary, with the decoder
 * of `setup-client.ts`. A key this module does not know is kept unchanged in the
 * candidate, for the loader to judge on validate. A chain that is not an array
 * of steps with a seat id refuses the draft at that boundary, because the merge
 * never writes over a chain it cannot read. The recommendation answer is already decoded by
 * `callSetupOperation("recommend", body)` and refused there when it carries an
 * unknown key; it is accepted here as `SetupRecommendation`.
 *
 * Every undecodable input is refused with the typed result
 * `{ ok: false, reason: "malformed" }`, and one nested deeper than
 * `MAX_CANDIDATE_DEPTH` with the reason `"too-deep"`; no function in this module
 * throws on input read that way.
 */

import { MAX_SETUP_TEXT_BYTES, isRecord, parseJson, shape } from "../setup-client";
import type { SetupRecommendation, SetupSeat, SetupSeatRole } from "../setup-types";

/** Version of the security text shipped with this build (copied from `@fleet/installation`). */
export const AGY_SECURITY_TEXT_VERSION = "2026-10-16.1";

/** The security text shown before the agy mode question (copied from `@fleet/installation`). */
export const AGY_SECURITY_TEXT = [
  "agy runner security text:",
  "",
  "1. Recommendation: use `full` only inside a container or VM with a scoped",
  "   worktree mount and restricted network egress. Otherwise use `edit-only`.",
  "2. What `full` can do: run any command as the runner's user, read anything",
  "   that user can read, reach the network where egress allows, and use",
  "   credentials in its environment or home directory.",
  "3. What fleet still enforces: the runner environment allow-list (D5), the",
  "   declared isolation floor and dispatch refusal (D4/O8), independent review",
  "   by a different model family, verification, and acceptance rules (CI",
  "   evidence when forge mode is `github`; receipt-only when it is `none`, D6).",
  "4. What fleet cannot enforce: anything inside the runner user's reach;",
  "   declarations are statements.",
  "5. Confirmation: the developer types `full` to choose it. A checkbox is",
  "   never enough. A hand-written acknowledgement record cannot be told apart",
  "   from a real one.",
].join("\n");

export type Candidate = Readonly<Record<string, unknown>>;
export type AgyAcknowledgement = { readonly textVersion: string; readonly acceptedAt: string };
export type AgyMode = "edit-only" | "full";

export type SeatsRead =
  | { readonly ok: true; readonly candidate: Candidate; readonly seats: readonly SetupSeat[] }
  | { readonly ok: false; readonly reason: "malformed" | "too-deep" };

/** The most levels of lists and records in a candidate, itself included. A real draft needs fewer than ten. */
export const MAX_CANDIDATE_DEPTH = 64;

const MALFORMED = { ok: false, reason: "malformed" } as const;
const TOO_DEEP = { ok: false, reason: "too-deep" } as const;

const SEAT_ROLES: readonly SetupSeatRole[] = ["implementer", "reviewer", "high-risk-reviewer"];
const SEAT_KEYS = ["id", "tool", "model", "variant", "roles", "costClass"] as const;
const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const seatShape = shape("web.setup.candidate-seat", {
  id: { kind: "string" },
  tool: { kind: "string" },
  model: { kind: "string" },
  variant: { optional: { kind: "string" } },
  roles: { kind: "array", items: { kind: "enum", values: [...SEAT_ROLES] } },
  costClass: { kind: "enum", values: ["free", "plan-quota", "paid"] },
});

function pick(value: Candidate, keys: readonly string[]): Candidate {
  return Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key)));
}

function keptEntries(value: Candidate, excluded: readonly string[]): Candidate {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !excluded.includes(key) && !RESERVED_KEYS.has(key)),
  );
}

/** UTF-16 code-unit order, the same on every machine. The keys of one record are never equal. */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : 1;
}

/** One text for equal values, whatever the order of their keys. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort(byCodeUnit)
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function recommendedKeys(seat: Candidate): Candidate {
  return Object.fromEntries(SEAT_KEYS.filter((key) => seat[key] !== undefined).map((key) => [key, seat[key]]));
}

function decodeSeat(value: unknown): SetupSeat | null {
  if (!isRecord(value)) {
    return null;
  }
  return seatShape(pick(value, [...SEAT_KEYS]));
}

/** The typed seats of an already-decoded candidate, or `null` when malformed. */
export function seatsOf(candidate: Candidate): readonly SetupSeat[] | null {
  if (!Object.hasOwn(candidate, "seats")) {
    return [];
  }
  if (!Array.isArray(candidate.seats)) {
    return null;
  }
  const seats: SetupSeat[] = [];
  for (const entry of candidate.seats) {
    const seat = decodeSeat(entry);
    if (seat === null) {
      return null;
    }
    seats.push(seat);
  }
  return seats;
}

function isContainer(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/**
 * Whether a value holds more levels than `MAX_CANDIDATE_DEPTH`. It goes level by
 * level and never calls itself, so it runs before anything that does (the
 * reviver of `parseJson`, `JSON.stringify`, `canonical`).
 */
function isTooDeep(value: unknown): boolean {
  let level = [value].filter(isContainer);
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > MAX_CANDIDATE_DEPTH) {
      return true;
    }
    level = level.flatMap((entry) => Object.values(entry)).filter(isContainer);
  }
  return false;
}

/** The value of a JSON text, or `undefined` when it does not parse. Used only to count its levels. */
function plainJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The chains of a candidate, read once. */
type ChainsOf = {
  /** Whether the container of the chains is a record (or absent). */
  readonly ok: boolean;
  /** The role chains that can be read. */
  readonly readable: Readonly<Record<string, readonly unknown[] | undefined>>;
  /** The roles whose chain cannot be read. */
  readonly unreadable: readonly string[];
};

/**
 * The chains of a candidate. A role whose chain is not an array (an array-like
 * object, a string, a null) cannot be read and is named; a container that is
 * not a record holds no chain at all.
 */
function chainsOf(candidate: Candidate): ChainsOf {
  if (!Object.hasOwn(candidate, "chains")) {
    return { ok: true, readable: {}, unreadable: [] };
  }
  const chains = candidate.chains;
  if (!isRecord(chains)) {
    return { ok: false, readable: {}, unreadable: [] };
  }
  const readable: Record<string, readonly unknown[] | undefined> = {};
  const unreadable: string[] = [];
  for (const [role, value] of Object.entries(chains)) {
    if (Array.isArray(value)) {
      readable[role] = value;
    } else {
      unreadable.push(role);
    }
  }
  return { ok: true, readable, unreadable };
}

function isChainStep(step: unknown): boolean {
  return isRecord(step) && typeof step.seatId === "string";
}

/**
 * Decode draft text once at the boundary. Refuses with
 * `{ ok: false, reason: "malformed" }` when over `MAX_SETUP_TEXT_BYTES`,
 * unparseable, naming a reserved key, missing a required field, or carrying a
 * wrong type (including an array-like object where an array is declared).
 * A chain that is not an array, or holds a step that is not a record with a
 * seat id, refuses the draft as well: it cannot be read, so no merge may write
 * over it. Text nested too deep is refused with the reason `"too-deep"`.
 */
export function readSeats(text: string): SeatsRead {
  if (new TextEncoder().encode(text).byteLength > MAX_SETUP_TEXT_BYTES) {
    return MALFORMED;
  }
  if (isTooDeep(plainJson(text))) {
    return TOO_DEEP;
  }
  const parsed = parseJson(text);
  if (parsed === null || !isRecord(parsed.value)) {
    return MALFORMED;
  }
  const seats = seatsOf(parsed.value);
  const chains = chainsOf(parsed.value);
  if (seats === null || !chains.ok || chains.unreadable.length > 0) {
    return MALFORMED;
  }
  if (!Object.values(chains.readable).every((steps) => steps?.every(isChainStep))) {
    return MALFORMED;
  }
  return { ok: true, candidate: parsed.value, seats };
}

/** `readSeats` for a candidate already in memory; its levels are counted before it is written as text. */
export function readCandidateSeats(candidate: Candidate): SeatsRead {
  return isTooDeep(candidate) ? TOO_DEEP : readSeats(JSON.stringify(candidate));
}

/** Whether a runner block declares the `agy` kind. */
export function isAgyRunner(runner: unknown): boolean {
  return isRecord(runner) && runner.kind === "agy";
}

/**
 * The exact isolation floor `full` requires: a scoped worktree filesystem,
 * restricted network egress, and process-tree termination.
 * `cpuAndMemoryLimited` is not part of the floor.
 */
export function declaresIsolationFloor(capabilities: unknown): boolean {
  return (
    isRecord(capabilities) &&
    capabilities.filesystemScope === "scoped-worktree" &&
    capabilities.networkEgressRestricted === true &&
    capabilities.processTreeTermination === true
  );
}

/** Whether an agy runner may be offered `full` mode; ignores non-agy runners. */
export function allowsFullMode(runner: unknown): boolean {
  return isAgyRunner(runner) && declaresIsolationFloor(isRecord(runner) ? runner.capabilities : undefined);
}

/**
 * An acknowledgement of the shipped security text, returned only for the exact
 * typed word `full` (never for `FULL`, padded text or a checkbox).
 */
export function buildAcknowledgement(typed: string, nowIso: string): AgyAcknowledgement | null {
  return typed === "full" ? { textVersion: AGY_SECURITY_TEXT_VERSION, acceptedAt: nowIso } : null;
}

function withRunner(candidate: Candidate, hostName: string, runner: Candidate): Candidate {
  const hosts = isRecord(candidate.hosts) ? candidate.hosts : {};
  const host = isRecord(hosts[hostName]) ? (hosts[hostName] as Candidate) : {};
  return { ...candidate, hosts: { ...hosts, [hostName]: { ...host, runner } } };
}

/**
 * Set one host's agy mode and acknowledgement in the draft candidate.
 * `full` is written only when the isolation floor is declared and the exact
 * word `full` produces an acknowledgement; `edit-only` drops any acknowledgement.
 */
export function setAgyRunnerMode(
  candidate: Candidate,
  hostName: string,
  mode: AgyMode,
  typed: string,
  nowIso: string,
): Candidate {
  const hosts = isRecord(candidate.hosts) ? candidate.hosts : {};
  const host = hosts[hostName];
  if (!isRecord(host) || !isRecord(host.runner) || !isAgyRunner(host.runner)) {
    return candidate;
  }
  const runner = host.runner;
  if (mode === "full") {
    const acknowledgement = buildAcknowledgement(typed, nowIso);
    if (acknowledgement === null || !allowsFullMode(runner)) {
      return candidate;
    }
    return withRunner(candidate, hostName, { ...runner, agyMode: "full", agyAcknowledgement: acknowledgement });
  }
  const next: Record<string, unknown> = { ...runner, agyMode: "edit-only" };
  delete next.agyAcknowledgement;
  return withRunner(candidate, hostName, next);
}

export type SeatPatch = Partial<Pick<SetupSeat, "id" | "tool" | "model" | "variant" | "roles" | "costClass">>;

/** Change one seat by index, leaving every other key of the seat and candidate unchanged. */
export function updateSeat(candidate: Candidate, index: number, patch: SeatPatch): Candidate {
  if (!Array.isArray(candidate.seats) || !isRecord(candidate.seats[index])) {
    return candidate;
  }
  const seats = candidate.seats.map((entry, at) => {
    if (at !== index) {
      return entry;
    }
    const next: Record<string, unknown> = { ...(entry as Candidate) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    return next;
  });
  return { ...candidate, seats };
}

/** Toggle `policy.useFreeSeats` in the candidate. */
export function setUseFreeSeats(candidate: Candidate, enabled: boolean): Candidate {
  const policy = isRecord(candidate.policy) ? candidate.policy : {};
  return { ...candidate, policy: { ...policy, useFreeSeats: enabled } };
}

export type SeatViolations = {
  readonly byIndex: Readonly<Record<number, readonly string[]>>;
  readonly unmatched: readonly string[];
};

const SEAT_POSITION = /^seats\[(\d+)\](?=[.:]|$)/;

function seatIndex(violation: string): number | null {
  const match = SEAT_POSITION.exec(violation);
  return match === null ? null : Number(match[1]);
}

/**
 * Attach each validation violation to the seat at the index named by its
 * position (such as `seats[2]`), not by seat id. A violation whose index does
 * not name a visible seat is kept in `unmatched`.
 */
export function matchSeatViolations(violations: readonly string[], seats: readonly SetupSeat[]): SeatViolations {
  const byIndex: Record<number, string[]> = {};
  const unmatched: string[] = [];
  for (const violation of violations) {
    const index = seatIndex(violation);
    if (index !== null && index < seats.length) {
      byIndex[index] = [...(byIndex[index] ?? []), violation];
    } else {
      unmatched.push(violation);
    }
  }
  return { byIndex, unmatched };
}

function mergeSeat(existing: unknown, recommended: SetupSeat): Candidate {
  const kept = isRecord(existing) ? keptEntries(existing, [...SEAT_KEYS]) : {};
  const merged: Record<string, unknown> = { ...kept };
  for (const key of SEAT_KEYS) {
    const value = (recommended as Candidate)[key];
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

function mergeChainStep(existing: Candidate | undefined, seatId: string): Candidate {
  if (existing === undefined) {
    return { seatId };
  }
  return { ...keptEntries(existing, ["seatId"]), seatId };
}

function mergeChain(current: readonly unknown[], recommended: readonly { readonly seatId: string }[]): Candidate[] {
  const bySeat = new Map<string, Candidate>();
  for (const step of current) {
    if (isRecord(step) && typeof step.seatId === "string" && !bySeat.has(step.seatId)) {
      bySeat.set(step.seatId, step);
    }
  }
  return recommended.map((step) => mergeChainStep(bySeat.get(step.seatId), step.seatId));
}

/**
 * Apply a recommended catalogue's seats and chains to a candidate.
 *
 * A role whose chain cannot be read keeps the value it has: the merge never
 * writes over a chain it cannot read, so nothing of the draft is lost.
 */
export function applyRecommendation(candidate: Candidate, recommendation: SetupRecommendation): Candidate {
  if (recommendation.outcome !== "catalogue") {
    return candidate;
  }
  const currentSeats = Array.isArray(candidate.seats) ? candidate.seats : [];
  const firstSeat = new Map<string, Candidate>();
  for (const entry of currentSeats) {
    if (isRecord(entry) && typeof entry.id === "string" && !firstSeat.has(entry.id)) {
      firstSeat.set(entry.id, entry);
    }
  }
  const seats = recommendation.seats.map((seat) => mergeSeat(firstSeat.get(seat.id), seat));
  const current = chainsOf(candidate);
  const chains: Record<string, unknown> = {
    ...(isRecord(candidate.chains) ? keptEntries(candidate.chains, []) : {}),
  };
  for (const [role, steps] of Object.entries(recommendation.chains)) {
    if (current.unreadable.includes(role)) {
      continue;
    }
    chains[role] = mergeChain(current.readable[role] ?? [], steps ?? []);
  }
  return { ...candidate, seats, chains };
}

function duplicateSeatIds(...lists: (readonly unknown[])[]): readonly string[] {
  const duplicates = new Set<string>();
  for (const list of lists) {
    const seen = new Set<string>();
    for (const entry of list) {
      if (isRecord(entry) && typeof entry.id === "string") {
        if (seen.has(entry.id)) {
          duplicates.add(entry.id);
        }
        seen.add(entry.id);
      }
    }
  }
  return [...duplicates];
}

function groupById(entries: readonly unknown[]): Map<string, unknown[]> {
  const byId = new Map<string, unknown[]>();
  for (const entry of entries) {
    if (isRecord(entry) && typeof entry.id === "string") {
      byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry]);
    }
  }
  return byId;
}

function keptSeatStates(id: string, matches: readonly unknown[], reported: Set<string>): readonly string[] {
  const lines: string[] = [];
  for (const old of matches) {
    const state = isRecord(old) && typeof old.state === "string" ? old.state : null;
    const key = `keep:${id}:${state}`;
    if (state !== null && state !== "active" && !reported.has(key)) {
      reported.add(key);
      lines.push(`keep seat ${id} as ${state}`);
    }
  }
  return lines;
}

function seatDiffLines(currentSeats: readonly unknown[], recommended: readonly SetupSeat[]): readonly string[] {
  const byId = groupById(currentSeats);
  const reported = new Set<string>();
  const lines: string[] = [];
  for (const seat of recommended) {
    const matches = byId.get(seat.id) ?? [];
    if (matches.length === 0) {
      lines.push(`add seat ${seat.id} (${seat.tool} ${seat.model})`);
      continue;
    }
    const target = canonical(recommendedKeys(seat));
    const changed = matches.some((old) => canonical(recommendedKeys(old as Candidate)) !== target);
    if (changed && !reported.has(`change:${seat.id}`)) {
      reported.add(`change:${seat.id}`);
      lines.push(`change seat ${seat.id}`);
    }
    lines.push(...keptSeatStates(seat.id, matches, reported));
  }
  const recommendedIds = new Set(recommended.map((seat) => seat.id));
  for (const entry of currentSeats) {
    if (
      isRecord(entry) &&
      typeof entry.id === "string" &&
      !recommendedIds.has(entry.id) &&
      !reported.has(`remove:${entry.id}`)
    ) {
      reported.add(`remove:${entry.id}`);
      lines.push(`remove seat ${entry.id}`);
    }
  }
  return lines;
}

/** A kept priority as it is shown; the draft may hold any value there until the loader has judged it. */
function priorityText(priority: unknown): string {
  return typeof priority === "string" ? priority : canonical(priority);
}

function keptChainStepLines(merged: readonly Candidate[], current: readonly unknown[]): readonly string[] {
  const bySeat = new Map<string, Candidate>();
  for (const step of current) {
    if (isRecord(step) && typeof step.seatId === "string" && !bySeat.has(step.seatId)) {
      bySeat.set(step.seatId, step);
    }
  }
  const lines: string[] = [];
  for (const step of merged) {
    const existing = bySeat.get(String(step.seatId));
    if (existing === undefined) {
      continue;
    }
    if (typeof existing.state === "string" && existing.state !== "active") {
      lines.push(`keep chain step ${step.seatId} as ${existing.state}`);
    }
    if (existing.priority !== undefined) {
      lines.push(`keep chain step ${step.seatId} with priority ${priorityText(existing.priority)}`);
    }
  }
  return lines;
}

function chainDiffLines(
  role: string,
  current: readonly unknown[] | undefined,
  recommended: readonly { readonly seatId: string }[],
): readonly string[] {
  if (current === undefined) {
    return [`add chain ${role}`];
  }
  const merged = mergeChain(current, recommended);
  const lines: string[] = [];
  if (canonical(current) !== canonical(merged)) {
    const before = current
      .map((step) => (isRecord(step) && typeof step.seatId === "string" ? step.seatId : "?"))
      .join(", ");
    const after = recommended.map((step) => step.seatId).join(", ");
    lines.push(`change chain ${role}: ${before} -> ${after}`);
  }
  lines.push(...keptChainStepLines(merged, current));
  return lines;
}

/**
 * The difference between the candidate's seats and chains and a recommended
 * catalogue. A role whose chain cannot be read is named as malformed: it is
 * not an added chain, and the recommendation does not replace it.
 */
export function recommendationDiff(
  candidate: Candidate,
  recommendation: SetupRecommendation,
): readonly string[] {
  if (recommendation.outcome !== "catalogue") {
    return [];
  }
  const currentSeats = Array.isArray(candidate.seats) ? candidate.seats : [];
  const lines: string[] = duplicateSeatIds(currentSeats, recommendation.seats).map(
    (id) => `duplicate seat id ${id}`,
  );
  lines.push(...seatDiffLines(currentSeats, recommendation.seats));
  const current = chainsOf(candidate);
  for (const [role, steps] of Object.entries(recommendation.chains)) {
    if (current.unreadable.includes(role)) {
      lines.push(`malformed chain ${role}`);
      continue;
    }
    lines.push(...chainDiffLines(role, current.readable[role], steps ?? []));
  }
  return lines;
}

export type RecommendationView =
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "no-catalogue"; readonly reasons: readonly string[]; readonly skipped: readonly string[] }
  | {
      readonly kind: "catalogue";
      readonly seats: readonly SetupSeat[];
      readonly reasons: Readonly<Record<string, string>>;
      readonly skipped: readonly string[];
      readonly changes: readonly string[];
    };

/** What the seats step shows for a recommendation answer already decoded by `setup-client.ts`. */
export function recommendationView(
  recommendation: SetupRecommendation | null,
  recommendError: string | null,
  candidate: Candidate,
): RecommendationView {
  if (recommendError !== null) {
    return { kind: "unavailable", reason: recommendError };
  }
  if (recommendation === null) {
    return { kind: "unavailable", reason: "No recommendation has been requested." };
  }
  if (recommendation.outcome === "no-valid-catalogue") {
    return { kind: "no-catalogue", reasons: recommendation.reasons, skipped: recommendation.skipped };
  }
  return {
    kind: "catalogue",
    seats: recommendation.seats,
    reasons: recommendation.reasons,
    skipped: recommendation.skipped,
    changes: recommendationDiff(candidate, recommendation),
  };
}
