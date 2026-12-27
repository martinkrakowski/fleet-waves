/**
 * The shell rules of the first-run settings page: the first draft, the steps
 * that are visible, the banner of a broken setup session and the request that
 * asks for a seat recommendation.
 *
 * The stored draft is decoded once at its boundary by `loadSetupDraft`. Every
 * helper here receives that decoded value and uses only plain data. A stored
 * value is refused with a typed result, never with a thrown error:
 *
 * - text over `MAX_SETUP_TEXT_BYTES` is refused by `loadSetupDraft` with
 *   `null`, before it is parsed, and `firstRunDraft` uses the initial draft;
 * - unparseable text, a missing field, `null` and a wrong type are likewise
 *   refused by `loadSetupDraft` with `null`, and `firstRunDraft` uses the
 *   initial draft;
 * - a wrong type inside a candidate is not made into a value: a malformed
 *   `hosts` value hides the agy step, and a malformed `tools` value leaves the
 *   candidate unchanged;
 * - an unknown candidate key is kept in the candidate;
 * - a reserved key at any depth makes `loadSetupDraft` return `null`;
 * - an array-like object where an array is declared is not an array: a stored
 *   list is refused with `null`, and a candidate tool list is left unchanged.
 *
 * The helpers themselves return typed values and never throw.
 *
 * Browser-safe: no `node:*` imports, no clock, no storage and no network.
 */

import type { StepItem, StepState } from "@fleet/ui";

import { isRecord } from "./setup-client";
import type { SetupDraft } from "./setup-draft";
import { isAgyRunner } from "./steps/seat-helpers";
import { failureText } from "./steps/review-helpers";
import type {
  SetupDetection,
  SetupFailureReason,
  SetupModelList,
  SetupSignIn,
  SetupToolId,
} from "./setup-types";

export type SettingsCandidate = Readonly<Record<string, unknown>>;

export type SettingsStepId =
  | "profile-hosts"
  | "tools"
  | "isolation"
  | "agy-security"
  | "seats"
  | "forge"
  | "verification"
  | "waves"
  | "shelf-credentials"
  | "review";

const STEPS_BEFORE_AGY: readonly SettingsStepId[] = ["profile-hosts", "tools", "isolation"];
const STEPS_AFTER_AGY: readonly SettingsStepId[] = [
  "seats",
  "forge",
  "verification",
  "waves",
  "shelf-credentials",
  "review",
];

const STEP_LABELS: Readonly<Record<SettingsStepId, string>> = {
  "profile-hosts": "Profile and hosts",
  tools: "Tools",
  isolation: "Isolation",
  "agy-security": "Security and agy mode",
  seats: "Seats",
  forge: "Forge",
  verification: "Verification",
  waves: "Waves",
  "shelf-credentials": "Shelf and credentials",
  review: "Review and write",
};

/** The empty draft of an installation file that does not exist yet. */
export function initialDraft(nowIso: string): SetupDraft {
  return {
    version: 1,
    baseHash: "absent",
    withheld: [],
    updatedAtIso: nowIso,
    candidate: { schemaVersion: 2, hosts: {} },
  };
}

/**
 * The stored first-run draft, or the initial draft when the stored one was made
 * from an existing file. An unreadable stored draft is already `null` at the
 * boundary and therefore produces the initial draft.
 */
export function firstRunDraft(stored: SetupDraft | null, nowIso: string): SetupDraft {
  return stored?.baseHash === "absent" ? stored : initialDraft(nowIso);
}

function hasAgyRunner(candidate: SettingsCandidate): boolean {
  if (!isRecord(candidate.hosts)) {
    return false;
  }
  return Object.values(candidate.hosts).some(
    (host) => isRecord(host) && isAgyRunner(host.runner),
  );
}

/** The steps of the first run, with the agy step only when a runner needs it. */
export function visibleSteps(candidate: SettingsCandidate): readonly SettingsStepId[] {
  return [
    ...STEPS_BEFORE_AGY,
    ...(hasAgyRunner(candidate) ? (["agy-security"] as const) : []),
    ...STEPS_AFTER_AGY,
  ];
}

function stepState(index: number, activeAt: number): StepState {
  if (index < activeAt) {
    return "done";
  }
  if (index === activeAt) {
    return "active";
  }
  return "pending";
}

/**
 * The stepper items for the visible steps. Earlier steps are done, the active
 * one is active and later ones are pending. When the active step is no longer
 * visible, the first step becomes active.
 */
export function stepItems(
  steps: readonly string[],
  activeId: string | null | undefined,
): StepItem[] {
  if (steps.length === 0) {
    return [];
  }
  const requested = activeId === undefined || activeId === null ? -1 : steps.indexOf(activeId);
  const activeAt = requested < 0 ? 0 : requested;
  return steps.map((id, index) => ({
    id,
    label: STEP_LABELS[id as SettingsStepId] ?? id,
    state: stepState(index, activeAt),
  }));
}

function candidateTools(candidate: SettingsCandidate): readonly string[] | null {
  const value = candidate.tools;
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const tools: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const tool = value[index];
    if (typeof tool !== "string") {
      return null;
    }
    tools.push(tool);
  }
  return tools;
}

/**
 * The candidate with every detected installed tool added. Tools already in the
 * candidate and tools the detection does not know are never removed.
 */
export function withDetectedTools(
  candidate: SettingsCandidate,
  detection: SetupDetection,
): SettingsCandidate {
  const held = candidateTools(candidate);
  if (held === null) {
    return candidate;
  }
  const added: string[] = [];
  const seen = new Set(held);
  for (const tool of detection.enabledTools) {
    if (tool.installed && !seen.has(tool.id)) {
      seen.add(tool.id);
      added.push(tool.id);
    }
  }
  if (added.length === 0) {
    return candidate;
  }
  return { ...candidate, tools: [...held, ...added] };
}

export type RecommendModel = {
  readonly id: string;
  readonly variant?: string;
};

export type RecommendModels = Readonly<
  Record<string, readonly RecommendModel[] | "unknown">
>;

export type RecommendBody = {
  readonly tools: readonly {
    readonly id: SetupToolId;
    readonly signIn: SetupSignIn;
  }[];
  readonly models: RecommendModels;
  readonly policy: { readonly useFreeSeats?: false };
};

function modelEntries(models: SetupModelList): readonly RecommendModel[] | "unknown" {
  if (models === "unknown") {
    return models;
  }
  const listed = "source" in models ? models.models : models;
  return listed.flatMap((model): readonly RecommendModel[] =>
    model.variants !== undefined && model.variants.length > 0
      ? model.variants.map((variant) => ({ id: model.id, variant }))
      : [{ id: model.id }],
  );
}

/** The body of the recommendation request, as the recommender expects it. */
export function recommendBody(
  detection: SetupDetection,
  candidate: SettingsCandidate,
): RecommendBody {
  const tools = detection.enabledTools.map((tool) => ({
    id: tool.id,
    signIn: tool.signIn,
  }));
  const models: Record<string, readonly RecommendModel[] | "unknown"> = {};
  for (const tool of detection.enabledTools) {
    models[tool.id] = modelEntries(tool.models);
  }
  const freeSeatsOff =
    isRecord(candidate.policy) && candidate.policy.useFreeSeats === false;
  return {
    tools,
    models,
    policy: freeSeatsOff ? { useFreeSeats: false } : {},
  };
}

/** The banner that explains why the setup session cannot be used. */
export function sessionBanner(reason: SetupFailureReason): string {
  if (reason === "already-open") {
    return "Setup is already open in another tab. Stop that setup run, then run `fleet-v2 setup --ui` again and open the new address.";
  }
  if (reason === "session-expired" || reason === "missing-session") {
    return "Restart `fleet-v2 setup --ui` and open the new address in this same tab; the draft is kept in this tab only.";
  }
  if (reason === "not-setup-mode") {
    return "Editing runs in setup mode. Start `fleet-v2 setup --ui` and open the address it prints.";
  }
  return failureText(reason);
}
