// Lane DT13: the replan-digest daemon job.
/**
 * Reads the previous status read-only, decides once per UTC calendar day,
 * runs the replan dry-run when due, and never writes anything: the tick's own
 * status write records the outcome. Every failure path is deterministic and
 * never throws.
 */
import { containsSecretShape } from "@fleet/shared";
import { computeCallBudget, isZonedIsoDateTime } from "@fleet/work-execution";
import type {
  DaemonJobOutcome,
  DaemonJobPassRequest,
  DaemonJobPort,
  DaemonStatusPort,
} from "@fleet/work-execution";

/** The job's normal call budget: the tick deadline can only shorten it. */
const REPLAN_DIGEST_TIMEOUT_MS = 2_000;

/** A reason code the job may propagate back: lowercase kebab, no secret shape. */
const SAFE_REASON_CODE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** The dry-run result the replan use case reports (CR8-lite shape). */
export interface ProposeReplanDryRunResult {
  readonly outcome: "completed" | "refused";
  readonly reasonCode?: string;
}

/** The dry-run-only replan seam: it never merges and never writes. */
export interface ProposeReplanDryRunPort {
  proposeReplan(input: {
    readonly deadlineIso: string;
  }): Promise<ProposeReplanDryRunResult>;
}

export interface ReplanDigestJobDependencies {
  /** The status store, opened read-only: the job never writes. */
  readonly status: Pick<DaemonStatusPort, "read">;
  /** The replan dry-run; absent the job skips with `replan-unavailable`. */
  readonly proposeReplan?: ProposeReplanDryRunPort;
}

interface ValidClock {
  readonly nowIso: string;
  readonly deadlineIso: string;
}

/** True when the value is a non-null object that is not an array. */
function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the value is a plain object (an ordinary object or a null prototype). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isObjectRecord(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Reads and validates both clock fields; a throwing getter yields null. */
function readClock(request: unknown): ValidClock | null {
  try {
    if (!isObjectRecord(request)) {
      return null;
    }
    const nowIso: unknown = request.nowIso;
    const deadlineIso: unknown = request.deadlineIso;
    if (!isZonedIsoDateTime(nowIso) || !isZonedIsoDateTime(deadlineIso)) {
      return null;
    }
    return { nowIso, deadlineIso };
  } catch {
    return null;
  }
}

/** The UTC calendar day of an ISO timestamp, or null when it cannot be parsed. */
function utcDay(iso: unknown): string | null {
  if (typeof iso !== "string") {
    return null;
  }
  try {
    return new Date(iso).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

/** True when the status read shows a completed replan digest on the given UTC day. */
function completedReplanDigestToday(read: unknown, today: string): boolean {
  try {
    if (!isObjectRecord(read) || read.status !== "ok") {
      return false;
    }
    const record: unknown = read.record;
    if (!isPlainRecord(record) || !Array.isArray(record.jobs)) {
      return false;
    }
    const finishedDay = utcDay(record.finishedAtIso);
    if (finishedDay === null || finishedDay !== today) {
      return false;
    }
    for (const entry of record.jobs) {
      if (
        isObjectRecord(entry) &&
        entry.jobId === "replan-digest" &&
        entry.outcome === "completed"
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** True when the refusal code is safe to propagate. */
function isSafeReasonCode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SAFE_REASON_CODE_PATTERN.test(value) &&
    !containsSecretShape(value)
  );
}

/** The dry-run answer -> the job outcome: completed, a sanitized refusal, or malformed. */
function normalizeProposeReplanResult(result: unknown): DaemonJobOutcome {
  try {
    if (!isObjectRecord(result)) {
      return { outcome: "refused", reasonCode: "replan-malformed" };
    }
    const outcome: unknown = result.outcome;
    if (outcome === "completed") {
      return { outcome: "completed", progressed: false };
    }
    if (outcome !== "refused") {
      return { outcome: "refused", reasonCode: "replan-malformed" };
    }
    const reasonCode: unknown = result.reasonCode;
    return {
      outcome: "refused",
      reasonCode: isSafeReasonCode(reasonCode) ? reasonCode : "replan-refused",
    };
  } catch {
    return { outcome: "refused", reasonCode: "replan-malformed" };
  }
}

/** The once-per-UTC-day replan digest job, registered last in the daemon tick. */
export class ReplanDigestJob implements DaemonJobPort {
  readonly jobId = "replan-digest";
  readonly leaseScope = "replan-digest";

  constructor(private readonly deps: ReplanDigestJobDependencies) {}

  async pass(request: DaemonJobPassRequest): Promise<DaemonJobOutcome> {
    const clock = readClock(request);
    if (clock === null) {
      return { outcome: "refused", reasonCode: "invalid-clock" };
    }
    if (this.deps.proposeReplan === undefined) {
      return { outcome: "skipped", reasonCode: "replan-unavailable" };
    }
    const today = utcDay(clock.nowIso);
    if (today !== null && (await this.alreadyDigestedToday(today))) {
      return { outcome: "skipped", reasonCode: "already-digested-today" };
    }
    const budget = computeCallBudget({
      nowIso: clock.nowIso,
      deadlineIso: clock.deadlineIso,
      normalTimeoutMs: REPLAN_DIGEST_TIMEOUT_MS,
    });
    if (!budget.allowed) {
      return { outcome: "budget-exhausted", progressed: false };
    }
    try {
      const result = await this.deps.proposeReplan.proposeReplan({
        deadlineIso: clock.deadlineIso,
      });
      return normalizeProposeReplanResult(result);
    } catch {
      return { outcome: "refused", reasonCode: "replan-failed" };
    }
  }

  /** Reads the previous status; every unreadable or malformed shape means "not run today". */
  private async alreadyDigestedToday(today: string): Promise<boolean> {
    try {
      const read: unknown = await this.deps.status.read();
      return completedReplanDigestToday(read, today);
    } catch {
      return false;
    }
  }
}
