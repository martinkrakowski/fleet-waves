/**
 * Reads and changes of the seats and the agy security mode in a setup draft.
 * Pure and browser-safe.
 *
 * The stored draft text is decoded once here, at the boundary, with the decoder
 * of `setup-client.ts`. A key this module does not know is kept unchanged in the
 * candidate, for the loader to judge on validate. The recommendation answer is
 * already decoded by `callSetupOperation("recommend", body)` and refused there
 * when it carries an unknown key; it is accepted here as `SetupRecommendation`.
 *
 * Every undecodable input is refused with the typed result
 * `{ ok: false, reason: "malformed" }`; no function in this module throws on
 * input.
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
  | { readonly ok: false; readonly reason: "malformed" };

const MALFORMED = { ok: false, reason: "malformed" } as const;

const SEAT_ROLES: readonly SetupSeatRole[] = ["implementer", "reviewer", "high-risk-reviewer"];
const SEAT_KEYS = ["id", "tool", "model", "variant", "roles", "costClass"] as const;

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

function decodeSeat(value: unknown): SetupSeat | null {
  if (!isRecord(value)) {
    return null;
  }
  return seatShape(pick(value, [...SEAT_KEYS]));
}

/** The typed seats of an already-decoded candidate, or `null` when malformed. */
export function seatsOf(candidate: Candidate): readonly SetupSeat[] | null {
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

/**
 * Decode draft text once at the boundary. Refuses with
 * `{ ok: false, reason: "malformed" }` when over `MAX_SETUP_TEXT_BYTES`,
 * unparseable, naming a reserved key, missing a required field, or carrying a
 * wrong type (including an array-like object where an array is declared).
 */
export function readSeats(text: string): SeatsRead {
  if (new TextEncoder().encode(text).byteLength > MAX_SETUP_TEXT_BYTES) {
    return MALFORMED;
  }
  const parsed = parseJson(text);
  if (parsed === null || !isRecord(parsed.value)) {
    return MALFORMED;
  }
  const seats = seatsOf(parsed.value);
  return seats === null ? MALFORMED : { ok: true, candidate: parsed.value, seats };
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

/** The `runner` block of one host in a candidate, or an empty record. */
function runnerOf(candidate: Candidate, hostName: string): Candidate {
  const hosts = isRecord(candidate.hosts) ? candidate.hosts : {};
  const host = hosts[hostName];
  if (!isRecord(host) || !isRecord(host.runner)) {
    return {};
  }
  return host.runner;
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
  const runner = runnerOf(candidate, hostName);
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
  const seats = candidate.seats.map((entry, at) => (at === index ? { ...(entry as Candidate), ...patch } : entry));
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

/** The difference between the current seats and a recommended catalogue. */
export function recommendationDiff(
  current: readonly SetupSeat[],
  recommended: readonly SetupSeat[],
): readonly string[] {
  const before = new Map(current.map((seat) => [seat.id, seat]));
  const after = new Map(recommended.map((seat) => [seat.id, seat]));
  const lines: string[] = [];
  for (const seat of recommended) {
    const old = before.get(seat.id);
    if (old === undefined) {
      lines.push(`add seat ${seat.id} (${seat.tool} ${seat.model})`);
    } else if (JSON.stringify(old) !== JSON.stringify(seat)) {
      lines.push(`change seat ${seat.id}`);
    }
  }
  for (const seat of current) {
    if (!after.has(seat.id)) {
      lines.push(`remove seat ${seat.id}`);
    }
  }
  return lines;
}

/** Apply a recommended catalogue's seats and chains to a candidate. */
export function applyRecommendation(candidate: Candidate, recommendation: SetupRecommendation): Candidate {
  if (recommendation.outcome !== "catalogue") {
    return candidate;
  }
  return { ...candidate, seats: recommendation.seats, chains: recommendation.chains };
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
  current: readonly SetupSeat[],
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
    changes: recommendationDiff(current, recommendation.seats),
  };
}
