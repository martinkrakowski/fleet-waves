import {
  attempts,
  workOrders,
  type AttemptSummary,
  type CapacityState,
  type WorkOrderSummary,
} from "./fixture";

export const STATE_ORDER: Record<string, number> = {
  unknown: 0,
  blocked: 1,
  active: 2,
  queued: 3,
  accepted: 4,
  failed: 5,
  ended: 6
};
export const STATE_FILTERS = [
  "",
  "unknown",
  "blocked",
  "active",
  "queued",
  "accepted",
  "failed",
  "ended"
];

/**
 * The recorded-row state table. A recorded row is a journal statement, never
 * a runner observation: unknown states stay unknown and ended states never
 * claim collected artifacts that were not recorded.
 */
export function recordedStateSummary(
  state: string | undefined,
  capacity: CapacityState | null,
): [word: string, note: string] {
  switch (state) {
    case "intent-recorded":
      if (capacity === null) {
        return ["queued", "intent recorded · slot not read on this page"];
      }
      return capacity === "held"
        ? ["queued", "intent recorded · slot reserved · not yet dispatching"]
        : ["queued", "intent recorded · waiting for a slot"];
    case "dispatching":
      return ["active", "dispatching · recorded, not observed"];
    case "running":
      return ["active", "running · recorded, not observed"];
    case "reconciling":
      return ["unknown", "reconciling · no runner answer recorded yet"];
    case "blocked":
      return ["blocked", "blocked · recorded"];
    case "ended":
      return ["ended", "ended · artifacts not collected"];
    case "collected":
      return ["ended", "ended · collected"];
    case "cancelled":
      return ["ended", "cancelled"];
    default:
      return ["unknown", `unrecognised recorded state ${state}`];
  }
}

function recordedSummary(a: AttemptSummary): [word: string, note: string] {
  return recordedStateSummary(a.recordedState, a.capacity);
}

function hasPendingDecision(a: AttemptSummary): boolean {
  return a.receipts.decision !== null && a.receipts.decision.pending;
}

function isRunnerSilent(a: AttemptSummary): boolean {
  return a.facts.reachable === "unknown" || a.facts.ended === "unknown";
}

function silentNote(a: AttemptSummary): string {
  return a.lastKnown ? `runner silent since ${a.lastKnown.at}` : "runner silent";
}

function hasFailedVerification(a: AttemptSummary): boolean {
  return a.receipts.verification !== null && !a.receipts.verification.pass;
}

function activeNote(a: AttemptSummary): string {
  return `running · ${a.cost ? `${a.cost.minutes} lane min` : ""}`;
}

function endedSummary(a: AttemptSummary): [word: string, note: string] {
  if (a.facts.ended === "yes") {
    return [
      "ended",
      a.facts.collected === "yes"
        ? "ended · collected"
        : "ended · artifacts not collected"
    ];
  }
  return ["ended", "ended"];
}

export function summary(a: AttemptSummary): [word: string, note: string] {
  if (hasPendingDecision(a)) {
    return ["blocked", `waiting on decision ${a.receipts.decision?.id}`];
  }
  if (a.basis === "recorded") {
    return recordedSummary(a);
  }
  if (isRunnerSilent(a)) {
    return ["unknown", silentNote(a)];
  }
  if (a.capacity === "pending") {
    return ["queued", "intent recorded · waiting for a slot"];
  }
  if (a.receipts.acceptance) {
    return ["accepted", `accepted at ${a.receipts.acceptance.head}`];
  }
  if (hasFailedVerification(a)) {
    return ["failed", `check failed at ${a.receipts.verification?.head}`];
  }
  if (a.facts.active === "yes") {
    return ["active", activeNote(a)];
  }
  return endedSummary(a);
}

export const woOf = (
  a: AttemptSummary,
  woMap: Record<string, WorkOrderSummary> = workOrders,
): WorkOrderSummary =>
  Object.hasOwn(woMap, a.wo)
    ? woMap[a.wo]
    : {
        project: "(unknown)",
        task: `work order ${a.wo} (record missing)`,
        lane: "",
      };

export const attemptsOf = (wo: string, list: AttemptSummary[] = attempts) =>
  list.filter((a) => a.wo === wo);
export function attemptIdHref(id: string): string {
  return `/attempt?id=${encodeURIComponent(id)}`;
}
export const attemptHref = (a: AttemptSummary) => attemptIdHref(a.id);
export function liveViewHref(a: AttemptSummary): string | null {
  return a.id.trim() === "" ? null : attemptHref(a);
}
export function observedLine(a: AttemptSummary, note: string): string {
  const verb = a.basis === "recorded" ? "recorded" : "observed";
  return `${verb} ${a.observedAt} · ${a.observedFrom} · ${note}`;
}
export function unknownAttention(
  a: AttemptSummary,
  note: string,
): { title: string; detail: string } {
  if (a.basis === "recorded") {
    return {
      title: "state not established",
      detail: `${note} · ${
        a.slot === null ? "no slot recorded" : `slot ${a.slot} recorded as held`
      } · reconcile asks the runner`,
    };
  }
  return {
    title: "runner did not answer",
    detail: `${note} · ${
      a.slot === null ? "no slot recorded" : `slot ${a.slot} stays held`
    } · reconcile returns 409, not a guess`,
  };
}
export function kpiScopeNote(
  total: number,
  shown: number,
  truncated: boolean,
): string | null {
  return truncated ? `counted over the newest ${shown} of ${total}` : null;
}
export const isLive = (a: AttemptSummary) =>
  a.basis !== "recorded" && a.facts.active === "yes" && a.facts.ended === "no";

export function queuePos(
  a: AttemptSummary,
  list: AttemptSummary[] = attempts,
): number {
  const q = list
    .filter((x) => x.capacity === "pending")
    .sort((x, y) => (x.queuedAt ?? "").localeCompare(y.queuedAt ?? ""));
  return q.findIndex((x) => x.id === a.id) + 1;
}

function isTerminalRecordedState(state: string | undefined): boolean {
  return state === "ended" || state === "collected" || state === "cancelled";
}

function noSessionBase(a: AttemptSummary): string {
  if (a.capacity === "unrecorded") {
    return "no session recorded · no slot recorded";
  }
  if (a.basis === "recorded" && !isTerminalRecordedState(a.recordedState)) {
    return "no session recorded · no slot recorded";
  }
  if (a.basis === "recorded") {
    return "ended · no slot held";
  }
  return "ended · slot released";
}

function laneBase(a: AttemptSummary, list: AttemptSummary[]): string {
  const portPart = a.port !== null ? ` · port ${a.port}` : "";
  const slotPart = a.slot !== null ? ` · slot ${a.slot}` : "";
  if (a.capacity === "pending") {
    const boundPart =
      a.queueBound !== null ? `${a.queueBound} bound · ` : "";
    return `queued #${queuePos(a, list)} · ${boundPart}no session`;
  }
  if (a.session) {
    return `${a.session}${portPart}${slotPart}`;
  }
  if (a.capacity === "held") {
    return `no session recorded${slotPart}`;
  }
  return noSessionBase(a);
}

function silentSuffix(a: AttemptSummary): string {
  if (a.facts.reachable === "unknown" && a.lastKnown) {
    return ` · silent since ${a.lastKnown.at}`;
  }
  return "";
}

export function laneIdLine(
  a: AttemptSummary,
  list: AttemptSummary[] = attempts,
): string {
  const base = laneBase(a, list);
  return `${a.id} · ${base}${silentSuffix(a)} · ${a.wo}`;
}
