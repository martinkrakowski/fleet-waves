// Pure projection functions for the read tools (MX2-1; plan §3.7). Each
// function reads a /v1 use-case result (or one record inside it) defensively
// and returns an allow-list projection: every field not listed is dropped.
// A value of the wrong type is never coerced — it becomes null, or the entry
// is omitted from a list. These functions never throw and never touch the
// network, the filesystem or the process.

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === "string");
}

export interface AttemptSeatProjection {
  readonly seatId: string | null;
  readonly role: string | null;
  readonly seatIndex: number | null;
  readonly model: string | null;
  readonly tool: string | null;
  readonly variant: string | null;
  readonly agent: string | null;
}

export interface AttemptRunnerProjection {
  readonly kind: string | null;
  readonly model: string | null;
  readonly variant: string | null;
  readonly agent: string | null;
}

export interface AttemptUsageProjection {
  readonly source: string | null;
  readonly steps: number | null;
  readonly wallSeconds: number | null;
  readonly tokensInput: number | null;
  readonly tokensOutput: number | null;
  readonly tokensReasoning: number | null;
  readonly tokensCacheRead: number | null;
  readonly tokensCacheWrite: number | null;
  readonly costUsd: number | null;
  readonly model: string | null;
}

export interface AttemptProjection {
  readonly id: string | null;
  readonly workOrderId: string | null;
  readonly kind: string | null;
  readonly fixNumber: number | null;
  readonly priorAttemptId: string | null;
  readonly state: string | null;
  readonly outcome: string | null;
  readonly stopReason: string | null;
  readonly baseCommit: string | null;
  readonly createdAtIso: string | null;
  readonly updatedAtIso: string | null;
  readonly seat: AttemptSeatProjection | null;
  readonly runner: AttemptRunnerProjection | null;
  readonly usage: AttemptUsageProjection | null;
}

/** Project one attempt record. Dropped: worktree, brief, receipt, artifacts, runner host/port/hostName, seat override, usage reason/sessionId, seat plan, reviewer, owner references. */
export function projectAttempt(value: unknown): AttemptProjection {
  const record = asRecord(value);
  const seatSelection = asRecord(record?.seatSelection);
  const runner = asRecord(record?.runner);
  const usage = asRecord(record?.usage);
  return {
    id: asString(record?.id),
    workOrderId: asString(record?.workOrderId),
    kind: asString(record?.kind),
    fixNumber: asNumber(record?.fixNumber),
    priorAttemptId: asString(record?.priorAttemptId),
    state: asString(record?.state),
    outcome: asString(record?.outcome),
    stopReason: asString(record?.stopReason),
    baseCommit: asString(record?.baseCommit),
    createdAtIso: asString(record?.createdAtIso),
    updatedAtIso: asString(record?.updatedAtIso),
    seat: seatSelection
      ? {
          seatId: asString(seatSelection.seatId),
          role: asString(seatSelection.role),
          seatIndex: asNumber(seatSelection.seatIndex),
          model: asString(seatSelection.model),
          tool: asString(seatSelection.tool),
          variant: asString(seatSelection.variant),
          agent: asString(seatSelection.agent),
        }
      : null,
    runner: runner
      ? {
          kind: asString(runner.kind),
          model: asString(runner.model),
          variant: asString(runner.variant),
          agent: asString(runner.agent),
        }
      : null,
    usage: usage
      ? {
          source: asString(usage.source),
          steps: asNumber(usage.steps),
          wallSeconds: asNumber(usage.wallSeconds),
          tokensInput: asNumber(usage.tokensInput),
          tokensOutput: asNumber(usage.tokensOutput),
          tokensReasoning: asNumber(usage.tokensReasoning),
          tokensCacheRead: asNumber(usage.tokensCacheRead),
          tokensCacheWrite: asNumber(usage.tokensCacheWrite),
          costUsd: asNumber(usage.costUsd),
          model: asString(usage.model),
        }
      : null,
  };
}

export interface AttemptListItemProjection {
  readonly attempt: AttemptProjection;
  readonly workOrder: {
    readonly id: string | null;
    readonly projectId: string | null;
    readonly taskId: string | null;
    readonly laneId: string | null;
  } | null;
  readonly reservation: {
    readonly slotIndex: number | null;
    readonly held: true;
  } | null;
}

export type AttemptListProjection =
  | {
      readonly outcome: "listed";
      readonly total: number | null;
      readonly truncated: boolean | null;
      readonly attempts: AttemptListItemProjection[];
    }
  | { readonly outcome: string };

/** Project the attempts-list result. Dropped: reservation hostId/hostName, work-order repository/ownedPaths, any reason. */
export function projectAttemptList(result: unknown): AttemptListProjection {
  const record = asRecord(result);
  if (record?.outcome !== "listed") {
    return { outcome: asString(record?.outcome) ?? "unknown" };
  }
  const items = Array.isArray(record.attempts) ? record.attempts : [];
  const attempts: AttemptListItemProjection[] = items.flatMap((raw) => {
    const item = asRecord(raw);
    if (!item) {
      return [];
    }
    const workOrder = asRecord(item.workOrder);
    const reservation = asRecord(item.reservation);
    return [
      {
        attempt: projectAttempt(item.attempt),
        workOrder: workOrder
          ? {
              id: asString(workOrder.id),
              projectId: asString(workOrder.projectId),
              taskId: asString(workOrder.taskId),
              laneId: asString(workOrder.laneId),
            }
          : null,
        reservation: reservation
          ? { slotIndex: asNumber(reservation.slotIndex), held: true }
          : null,
      },
    ];
  });
  return {
    outcome: "listed",
    total: asNumber(record.total),
    truncated: asBoolean(record.truncated),
    attempts,
  };
}

export interface JournalEntryProjection {
  readonly id: string | null;
  readonly action: string | null;
  readonly status: string | null;
  readonly recordedAtIso: string | null;
  readonly stopReason: string | null;
  readonly authorizedBy: string | null;
}

export type JournalProjection =
  | {
      readonly outcome: "listed";
      readonly attemptId: string | null;
      readonly entries: JournalEntryProjection[];
    }
  | { readonly outcome: string; readonly attemptId?: string | null };

/** Project the attempt-journal result. Dropped: detail, sessionId, observedSessionIds, baseCommit, workOrderId. */
export function projectJournal(result: unknown): JournalProjection {
  const record = asRecord(result);
  if (record?.outcome !== "listed") {
    return {
      outcome: asString(record?.outcome) ?? "unknown",
      attemptId: asString(record?.attemptId),
    };
  }
  const entries = Array.isArray(record.entries) ? record.entries : [];
  return {
    outcome: "listed",
    attemptId: asString(record.attemptId),
    entries: entries.flatMap((raw) => {
      const entry = asRecord(raw);
      if (!entry) {
        return [];
      }
      return [
        {
          id: asString(entry.id),
          action: asString(entry.action),
          status: asString(entry.status),
          recordedAtIso: asString(entry.recordedAtIso),
          stopReason: asString(entry.stopReason),
          authorizedBy: asString(entry.authorizedBy),
        },
      ];
    }),
  };
}

export interface WorkOrderProjection {
  readonly id: string | null;
  readonly projectId: string | null;
  readonly taskId: string | null;
  readonly laneId: string | null;
  readonly baseCommit: string | null;
  readonly policyRevision: string | null;
  readonly risk: string | null;
  readonly state: string | null;
  readonly revision: number | null;
  readonly prerequisiteWorkOrderIds: string[];
  readonly createdAtIso: string | null;
  readonly updatedAtIso: string | null;
}

/**
 * The fan-out cost a work order carries (FANOUT-15). `null` means the
 * work order has no fan-out budget: absent, off or invalid is off.
 */
export interface FanOutCostProjection {
  readonly mode: "best-of-n";
  readonly n: number;
  readonly budgetUsd: number;
  readonly costLine: string;
}

/** The usage summary of a work order's attempts, with its fan-out cost line. */
export interface UsageSumProjection {
  readonly attempts: number;
  readonly measured: number;
  readonly notMeasured: number;
  readonly measuredUsd: number | null;
  readonly fanOut: FanOutCostProjection | null;
  readonly costLine: string | null;
}

/** The most attempt entries one usage sum reads; a longer list is refused whole. */
export const MAX_PROJECTION_ATTEMPTS = 1_000;

/** The fan-out multipliers a cost line may name. */
const FAN_OUT_N_MIN = 2;
const FAN_OUT_N_MAX = 3;

/**
 * Read one own property of a record without walking the prototype chain and
 * without letting a throwing getter or a Proxy trap escape: a value that
 * cannot be read is simply absent.
 */
function safeOwnProp(record: Record<string, unknown>, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) {
      return undefined;
    }
    return record[key];
  } catch {
    return undefined;
  }
}

/** A record or nothing: an array, a primitive or null is no record at all. */
function safeAsRecord(value: unknown): Record<string, unknown> | null {
  try {
    // `Array.isArray` throws on a revoked Proxy, so it sits inside the guard:
    // a value that cannot be interrogated is no record, never an exception.
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
  } catch {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Project the fan-out budget of a record: `"<N> first passes, cap $<budget>"`.
 * A budget that is absent, off, unreadable or out of range has no cost at
 * all, so the caller keeps the plain summary.
 */
export function projectFanOutCost(value: unknown): FanOutCostProjection | null {
  const record = safeAsRecord(value);
  if (record === null) {
    return null;
  }
  const mode = safeOwnProp(record, "fanOut");
  const n = safeOwnProp(record, "fanOutN");
  const budgetUsd = safeOwnProp(record, "fanOutBudgetUsd");
  if (mode !== "best-of-n" || typeof n !== "number" || !Number.isInteger(n)) {
    return null;
  }
  if (n < FAN_OUT_N_MIN || n > FAN_OUT_N_MAX) {
    return null;
  }
  if (
    typeof budgetUsd !== "number" ||
    !Number.isFinite(budgetUsd) ||
    budgetUsd <= 0
  ) {
    return null;
  }
  return {
    mode: "best-of-n",
    n,
    budgetUsd,
    costLine: `${n} first passes, cap $${budgetUsd.toFixed(2)}`,
  };
}

/**
 * Project the usage sum of a work order's attempts. An attempt is measured
 * only when its recorded usage names a measured source and carries a finite
 * non-negative cost: a free seat's `$0.00` is measured, an unreadable cost
 * is not measured and is never counted as zero. The cost line appears only
 * for a fan-out budget.
 */
export function projectUsageSum(
  attempts: unknown,
  fanOut?: unknown,
): UsageSumProjection {
  const projectedFanOut = projectFanOutCost(fanOut);
  let list: unknown[] | null = null;
  let count = 0;
  let unexamined = 0;
  try {
    // `Array.isArray` throws on a revoked Proxy, so it sits inside the guard:
    // a list that cannot be interrogated is refused whole, never an exception.
    if (Array.isArray(attempts)) {
      const length = attempts.length;
      list = attempts;
      count = Math.min(length, MAX_PROJECTION_ATTEMPTS);
      // Entries beyond the bound are not read, but they are counted as
      // attempts that were not measured, never dropped from the totals.
      unexamined = length - count;
    }
  } catch {
    list = null;
    count = 0;
    unexamined = 0;
  }
  let attemptsCount = unexamined;
  let measured = 0;
  let notMeasured = unexamined;
  let sumUsd = 0;
  if (list !== null) {
    for (let i = 0; i < count; i += 1) {
      attemptsCount += 1;
      let present = false;
      try {
        present = i in list;
      } catch {
        present = false;
      }
      if (!present) {
        // A hole is an attempt that was never measured.
        notMeasured += 1;
        continue;
      }
      let entry: Record<string, unknown> | null = null;
      try {
        entry = safeAsRecord(list[i]);
      } catch {
        entry = null;
      }
      if (entry === null) {
        notMeasured += 1;
        continue;
      }
      const usage = safeAsRecord(safeOwnProp(entry, "usage"));
      if (usage === null) {
        notMeasured += 1;
        continue;
      }
      const source = asString(safeOwnProp(usage, "source"));
      const costUsd = safeOwnProp(usage, "costUsd");
      if (
        source !== "opencode-db" &&
        source !== "opencode-api" &&
        source !== "agy-run"
      ) {
        notMeasured += 1;
        continue;
      }
      if (
        typeof costUsd !== "number" ||
        !Number.isFinite(costUsd) ||
        costUsd < 0
      ) {
        notMeasured += 1;
        continue;
      }
      // A cost that would make the running total non-finite is not added:
      // the item counts as not measured and the previous total is kept.
      if (!Number.isFinite(sumUsd + costUsd)) {
        notMeasured += 1;
        continue;
      }
      measured += 1;
      sumUsd += costUsd;
    }
  }
  const measuredUsd = measured > 0 ? sumUsd : null;
  let costLine: string | null = null;
  if (projectedFanOut !== null) {
    if (attemptsCount === 0) {
      costLine = `${projectedFanOut.costLine} · no attempts recorded`;
    } else if (measured === 0) {
      const label = attemptsCount === 1 ? "attempt" : "attempts";
      costLine = `${projectedFanOut.costLine} · not measured on any of ${attemptsCount} ${label}`;
    } else {
      const tail = notMeasured > 0 ? ` · ${notMeasured} not measured` : "";
      costLine = `${projectedFanOut.costLine} · $${sumUsd.toFixed(2)} measured over ${measured} of ${attemptsCount} attempts${tail}`;
    }
  }
  return {
    attempts: attemptsCount,
    measured,
    notMeasured,
    measuredUsd,
    fanOut: projectedFanOut,
    costLine,
  };
}

export interface ActiveReservationProjection {
  readonly id: string | null;
  readonly attemptId: string | null;
  readonly slotIndex: number | null;
  readonly held: boolean | null;
  readonly seatTool: string | null;
  readonly reservedAtIso: string | null;
}

export type WorkOrderResultProjection =
  | {
      readonly outcome: "found";
      readonly workOrder: WorkOrderProjection | null;
      readonly attempts: AttemptProjection[];
      readonly activeReservations: ActiveReservationProjection[];
      readonly usageSummary?: UsageSumProjection;
    }
  | { readonly outcome: string; readonly workOrderId: string | null };

/** Project the work-order result. Dropped: repository, ownedPaths, planRef, reservation host/ssh/port/worktreePath. */
export function projectWorkOrder(result: unknown): WorkOrderResultProjection {
  const record = asRecord(result);
  if (record?.outcome !== "found") {
    return {
      outcome: asString(record?.outcome) ?? "unknown",
      workOrderId: asString(record?.workOrderId),
    };
  }
  const workOrder = asRecord(record.workOrder);
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const reservations = Array.isArray(record.activeReservations)
    ? record.activeReservations
    : [];
  const found = {
    outcome: "found" as const,
    workOrder: workOrder
      ? {
          id: asString(workOrder.id),
          projectId: asString(workOrder.projectId),
          taskId: asString(workOrder.taskId),
          laneId: asString(workOrder.laneId),
          baseCommit: asString(workOrder.baseCommit),
          policyRevision: asString(workOrder.policyRevision),
          risk: asString(workOrder.risk),
          state: asString(workOrder.state),
          revision: asNumber(workOrder.revision),
          prerequisiteWorkOrderIds: stringList(
            workOrder.prerequisiteWorkOrderIds,
          ),
          createdAtIso: asString(workOrder.createdAtIso),
          updatedAtIso: asString(workOrder.updatedAtIso),
        }
      : null,
    attempts: attempts.map(projectAttempt),
    activeReservations: reservations.flatMap((raw) => {
      const reservation = asRecord(raw);
      if (!reservation) {
        return [];
      }
      return [
        {
          id: asString(reservation.id),
          attemptId: asString(reservation.attemptId),
          slotIndex: asNumber(reservation.slotIndex),
          held: asBoolean(reservation.held),
          seatTool: asString(reservation.seatTool),
          reservedAtIso: asString(reservation.reservedAtIso),
        },
      ];
    }),
  };
  // The usage summary appears only for a fan-out budget; without one the
  // projection keeps exactly the keys it always had.
  if (projectFanOutCost(record) === null) {
    return found;
  }
  return { ...found, usageSummary: projectUsageSum(attempts, record) };
}

export type AttemptResultProjection =
  | { readonly outcome: "found"; readonly attempt: AttemptProjection }
  | { readonly outcome: string; readonly attemptId: string | null };

/** Project the single-attempt result. Non-found outcomes pass through as `{ outcome, attemptId }` only; a reason is dropped. */
export function projectAttemptResult(result: unknown): AttemptResultProjection {
  const record = asRecord(result);
  if (record?.outcome !== "found") {
    return {
      outcome: asString(record?.outcome) ?? "unknown",
      attemptId: asString(record?.attemptId),
    };
  }
  return { outcome: "found", attempt: projectAttempt(record.attempt) };
}

export interface HeadVerificationProjection {
  readonly id: string | null;
  readonly procedureName: string | null;
  readonly result: string | null;
  readonly exitCode: number | null;
  readonly completedAtIso: string | null;
}

export interface HeadFindingCountsProjection {
  readonly total: number;
  readonly bySeverity: {
    readonly blocker: number;
    readonly major: number;
    readonly minor: number;
    readonly nit: number;
  };
  readonly unresolved: number;
}

export interface HeadReviewProjection {
  readonly id: string | null;
  readonly reviewerModel: string | null;
  readonly kind: string | null;
  readonly requestId: string | null;
  readonly result: string | null;
  readonly completedAtIso: string | null;
  readonly findings: HeadFindingCountsProjection;
}

export interface HeadEvidenceAssessmentProjection {
  readonly id: string | null;
  readonly projectId: string | null;
  readonly attemptId: string | null;
  readonly candidateHeadSha: string | null;
  readonly state: string | null;
  readonly policyRevision: string | null;
  readonly acceptanceReceiptId: string | null;
  readonly revision: number | null;
  readonly updatedAtIso: string | null;
  readonly requiredCheckCount: number;
  readonly blockerCount: number;
  readonly verification: HeadVerificationProjection[];
  readonly reviews: HeadReviewProjection[];
}

export type HeadEvidenceProjection =
  | {
      readonly outcome: "found";
      readonly assessment: HeadEvidenceAssessmentProjection;
    }
  | { readonly outcome: string; readonly assessment: null };

function projectVerificationReceipt(
  value: unknown,
): HeadVerificationProjection {
  const receipt = asRecord(value);
  return {
    id: asString(receipt?.id),
    procedureName: asString(receipt?.procedureName),
    result: asString(receipt?.result),
    exitCode: asNumber(receipt?.exitCode),
    completedAtIso: asString(receipt?.completedAtIso),
  };
}

/** Count one receipt's findings by severity plus the unresolved total; unknown severities land nowhere. */
function projectFindings(findings: unknown): HeadFindingCountsProjection {
  const bySeverity = { blocker: 0, major: 0, minor: 0, nit: 0 };
  let unresolved = 0;
  if (Array.isArray(findings)) {
    for (const raw of findings) {
      const finding = asRecord(raw);
      const severity = asString(finding?.severity);
      if (severity === "blocker") {
        bySeverity.blocker += 1;
      } else if (severity === "major") {
        bySeverity.major += 1;
      } else if (severity === "minor") {
        bySeverity.minor += 1;
      } else if (severity === "nit") {
        bySeverity.nit += 1;
      }
      if (asString(finding?.state) === "unresolved") {
        unresolved += 1;
      }
    }
  }
  // Every finding counts in `total`, whatever its severity, so `unresolved` can never exceed it; the buckets may sum to less.
  const total = Array.isArray(findings) ? findings.length : 0;
  return { total, bySeverity, unresolved };
}

function projectReviewReceipt(value: unknown): HeadReviewProjection {
  const receipt = asRecord(value);
  return {
    id: asString(receipt?.id),
    reviewerModel: asString(receipt?.reviewerModel),
    kind: asString(receipt?.kind),
    requestId: asString(receipt?.requestId),
    result: asString(receipt?.result),
    completedAtIso: asString(receipt?.completedAtIso),
    findings: projectFindings(receipt?.findings),
  };
}

/**
 * Project the head-evidence result (§3.7). Dropped: `implementerModel`,
 * `requestedReviewerModel`, `forgeEvidence`, receipt `hostId`, `coverage` and
 * `evidenceRef`, finding `summary`, `filePath`, `line`, finding states and
 * disposition reasons or evidence refs, and the blocker texts (counts only).
 */
export function projectHeadEvidence(result: unknown): HeadEvidenceProjection {
  const record = asRecord(result);
  if (record?.outcome !== "found") {
    return {
      outcome: asString(record?.outcome) ?? "unknown",
      assessment: null,
    };
  }
  const assessment = asRecord(record.assessment);
  const verification = Array.isArray(assessment?.verificationReceipts)
    ? assessment.verificationReceipts
    : [];
  const reviews = Array.isArray(assessment?.reviewReceipts)
    ? assessment.reviewReceipts
    : [];
  return {
    outcome: "found",
    assessment: {
      id: asString(assessment?.id),
      projectId: asString(assessment?.projectId),
      attemptId: asString(assessment?.attemptId),
      candidateHeadSha: asString(assessment?.candidateHeadSha),
      state: asString(assessment?.state),
      policyRevision: asString(assessment?.policyRevision),
      acceptanceReceiptId: asString(assessment?.acceptanceReceiptId),
      revision: asNumber(assessment?.revision),
      updatedAtIso: asString(assessment?.updatedAtIso),
      requiredCheckCount: stringList(assessment?.requiredChecks).length,
      blockerCount: stringList(assessment?.blockers).length,
      verification: verification.map(projectVerificationReceipt),
      reviews: reviews.map(projectReviewReceipt),
    },
  };
}

export interface QuestionOptionProjection {
  readonly id: string | null;
  readonly label: string | null;
  readonly consequence: string | null;
}

export interface QuestionBlockProjection {
  readonly kind: string | null;
  readonly ref: string | null;
}

export interface QuestionAnswerProjection {
  readonly shape: string | null;
  readonly optionId: string | null;
  readonly answeredVia: string | null;
  readonly answeredAt: string | null;
}

export interface QuestionAskedProjection {
  readonly source: "owner-question";
  readonly askedBy: string | null;
  readonly title: string | null;
  readonly body: string | null;
  readonly options: QuestionOptionProjection[];
  readonly recommendationBecause: string | null;
}

export interface QuestionProjection {
  readonly questionId: string | null;
  readonly revision: number | null;
  readonly state: string | null;
  readonly doorKind: string | null;
  readonly askedBy: string | null;
  readonly askedAt: string | null;
  readonly expiresAt: string | null;
  readonly linkedRequestId: string | null;
  readonly blocks: QuestionBlockProjection[];
  readonly recommendation: { readonly optionId: string | null };
  readonly answer: QuestionAnswerProjection | null;
  readonly asked: QuestionAskedProjection;
}

/**
 * Project one owner question (§3.7). The answer's `text`, `reason` and
 * `sessionId` are dropped — the owner's words belong to MX6c with a verified
 * session. The `asked` block carries the asker's text as data, never an
 * instruction: it is typed fields next to their `source`.
 */
export function projectQuestion(value: unknown): QuestionProjection {
  const record = asRecord(value);
  const recommendation = asRecord(record?.recommendation);
  const answer = asRecord(record?.answer);
  const blocks = Array.isArray(record?.blocks) ? record.blocks : [];
  const options = Array.isArray(record?.options) ? record.options : [];
  return {
    questionId: asString(record?.questionId),
    revision: asNumber(record?.revision),
    state: asString(record?.state),
    doorKind: asString(record?.doorKind),
    askedBy: asString(record?.askedBy),
    askedAt: asString(record?.askedAt),
    expiresAt: asString(record?.expiresAt),
    linkedRequestId: asString(record?.linkedRequestId),
    blocks: blocks.flatMap((raw) => {
      const block = asRecord(raw);
      if (!block) {
        return [];
      }
      return [{ kind: asString(block.kind), ref: asString(block.ref) }];
    }),
    recommendation: { optionId: asString(recommendation?.optionId) },
    answer: answer
      ? {
          shape: asString(answer.shape),
          optionId: asString(answer.optionId),
          answeredVia: asString(answer.answeredVia),
          answeredAt: asString(answer.answeredAt),
        }
      : null,
    asked: {
      source: "owner-question",
      askedBy: asString(record?.askedBy),
      title: asString(record?.title),
      body: asString(record?.body),
      options: options.flatMap((raw) => {
        const option = asRecord(raw);
        if (!option) {
          return [];
        }
        return [
          {
            id: asString(option.id),
            label: asString(option.label),
            consequence: asString(option.consequence),
          },
        ];
      }),
      recommendationBecause: asString(recommendation?.because),
    },
  };
}

/** Project the question-list result: `{ questions: [projectQuestion(…)] }`. */
export function projectQuestionList(result: unknown): {
  questions: QuestionProjection[];
} {
  const record = asRecord(result);
  const questions = Array.isArray(record?.questions) ? record.questions : [];
  return { questions: questions.map(projectQuestion) };
}

export type QuestionResultProjection =
  | { readonly outcome: "found"; readonly question: QuestionProjection }
  | { readonly outcome: string; readonly question: null };

/** Project the single-question result. Non-found outcomes carry no question text. */
export function projectQuestionResult(
  result: unknown,
): QuestionResultProjection {
  const record = asRecord(result);
  if (record?.outcome !== "found") {
    return { outcome: asString(record?.outcome) ?? "unknown", question: null };
  }
  return { outcome: "found", question: projectQuestion(record.question) };
}

export interface ProjectProfileSummaryProjection {
  readonly projectId: string | null;
  readonly displayName: string | null;
  readonly status: string | null;
  readonly defaultBranch: string | null;
  readonly policyRevision: string | null;
  readonly maxConcurrentLanes: number | null;
  readonly revision: number | null;
  readonly updatedAtIso: string | null;
}

/**
 * Project the project-list result (§3.7). Dropped: `repository`,
 * `designatedDispatcherHost`, `clones`, `gateProcedures`,
 * `defaultAllowedPathPrefixes`, `runnerCapabilities` and `lastProbe`.
 */
export function projectProjectList(result: unknown): {
  outcome: string | null;
  profiles: ProjectProfileSummaryProjection[];
} {
  const record = asRecord(result);
  const profiles = Array.isArray(record?.profiles) ? record.profiles : [];
  return {
    outcome: asString(record?.outcome),
    profiles: profiles.flatMap((raw) => {
      const profile = asRecord(raw);
      if (!profile) {
        return [];
      }
      return [
        {
          projectId: asString(profile.projectId),
          displayName: asString(profile.displayName),
          status: asString(profile.status),
          defaultBranch: asString(profile.defaultBranch),
          policyRevision: asString(profile.policyRevision),
          maxConcurrentLanes: asNumber(profile.maxConcurrentLanes),
          revision: asNumber(profile.revision),
          updatedAtIso: asString(profile.updatedAtIso),
        },
      ];
    }),
  };
}

export interface LaneRunRowProjection {
  readonly runId: string | null;
  readonly baseBranch: string | null;
  readonly workOrderId: string | null;
  readonly tier: string | null;
  readonly state: string | null;
  readonly round: number | null;
  readonly placement: string | null;
  readonly pendingStep: {
    readonly step: string | null;
    readonly reconciliation: string | null;
  } | null;
  readonly park: { readonly reason: string | null } | null;
  readonly leaseLapsed: boolean | null;
  readonly workOrderUnreadable: boolean | null;
  readonly overlapsWith: string[];
  readonly slot: { readonly slotIndex: number | null } | null;
  readonly admissionWait: string | null;
}

export interface LaneRunQueueProjection {
  readonly baseBranch: string | null;
  readonly runIds: string[];
}

export interface SessionStartMarkProjection {
  readonly runId: string | null;
  readonly step: string | null;
  readonly recordedAtIso: string | null;
  readonly gapMs: number | null;
  readonly underStagger: boolean | null;
}

export interface ConductorSummaryProjection {
  readonly observedAtIso: string | null;
  readonly halt: string | null;
  readonly driverLeaseLapsed: boolean | null;
  readonly admission: {
    readonly active: number | null;
    readonly inFlight: number | null;
    readonly maxActiveRuns: number | null;
  } | null;
  readonly caps: {
    readonly maxActiveRuns: number | null;
    readonly passConcurrency: number | null;
    readonly dispatchStaggerMs: number | null;
    readonly recordedAtIso: string | null;
  } | null;
  readonly trace: string | null;
}

export type LaneRunListProjection =
  | {
      readonly outcome: "listed";
      readonly observedAtIso: string | null;
      readonly halt: string | null;
      readonly driverLeaseLapsed: boolean | null;
      readonly admission: ConductorSummaryProjection["admission"];
      readonly caps: ConductorSummaryProjection["caps"];
      readonly trace: string | null;
      readonly truncated: boolean | null;
      readonly rows: LaneRunRowProjection[];
      readonly queues: LaneRunQueueProjection[];
      readonly sessionStarts: SessionStartMarkProjection[];
    }
  | { readonly outcome: string };

/** Project one conductor-schedule row. Dropped: hostName, packageKeys, park qualifier, any other field. */
function projectLaneRunRow(value: unknown): LaneRunRowProjection | null {
  const row = asRecord(value);
  if (!row) {
    return null;
  }
  const pendingStep = asRecord(row.pendingStep);
  const park = asRecord(row.park);
  const slot = asRecord(row.slot);
  return {
    runId: asString(row.runId),
    baseBranch: asString(row.baseBranch),
    workOrderId: asString(row.workOrderId),
    tier: asString(row.tier),
    state: asString(row.state),
    round: asNumber(row.round),
    placement: asString(row.placement),
    pendingStep: pendingStep
      ? {
          step: asString(pendingStep.step),
          reconciliation: asString(pendingStep.reconciliation),
        }
      : null,
    park: park ? { reason: asString(park.reason) } : null,
    leaseLapsed: asBoolean(row.leaseLapsed),
    workOrderUnreadable: asBoolean(row.workOrderUnreadable),
    overlapsWith: stringList(row.overlapsWith),
    slot: slot ? { slotIndex: asNumber(slot.slotIndex) } : null,
    admissionWait: asString(row.admissionWait),
  };
}

/** The schedule summary both the lane-run list and the conductor status carry. */
function projectConductorSummary(
  schedule: Record<string, unknown> | null | undefined,
): ConductorSummaryProjection {
  const admission = asRecord(schedule?.admission);
  const caps = asRecord(schedule?.caps);
  return {
    observedAtIso: asString(schedule?.observedAtIso),
    halt: asString(schedule?.halt),
    driverLeaseLapsed: asBoolean(schedule?.driverLeaseLapsed),
    admission: admission
      ? {
          active: asNumber(admission.active),
          inFlight: asNumber(admission.inFlight),
          maxActiveRuns: asNumber(admission.maxActiveRuns),
        }
      : null,
    caps: caps
      ? {
          maxActiveRuns: asNumber(caps.maxActiveRuns),
          passConcurrency: asNumber(caps.passConcurrency),
          dispatchStaggerMs: asNumber(caps.dispatchStaggerMs),
          recordedAtIso: asString(caps.recordedAtIso),
        }
      : null,
    trace: asString(schedule?.trace),
  };
}

/** Project the lane-run-list result. Dropped: hostName (rows and hosts), packageKeys, park qualifier, any other field. */
export function projectLaneRunList(result: unknown): LaneRunListProjection {
  const record = asRecord(result);
  if (record?.outcome !== "listed") {
    return { outcome: asString(record?.outcome) ?? "unknown" };
  }
  const schedule = asRecord(record.schedule);
  const rows = Array.isArray(schedule?.rows) ? schedule.rows : [];
  const queues = Array.isArray(schedule?.queues) ? schedule.queues : [];
  const sessionStarts = Array.isArray(schedule?.sessionStarts)
    ? schedule.sessionStarts
    : [];
  return {
    outcome: "listed",
    ...projectConductorSummary(schedule),
    truncated: asBoolean(record.truncated),
    rows: rows.flatMap((raw) => {
      const projected = projectLaneRunRow(raw);
      return projected ? [projected] : [];
    }),
    queues: queues.flatMap((raw) => {
      const queue = asRecord(raw);
      if (!queue) {
        return [];
      }
      return [
        {
          baseBranch: asString(queue.baseBranch),
          runIds: stringList(queue.runIds),
        },
      ];
    }),
    sessionStarts: sessionStarts.flatMap((raw) => {
      const mark = asRecord(raw);
      if (!mark) {
        return [];
      }
      return [
        {
          runId: asString(mark.runId),
          step: asString(mark.step),
          recordedAtIso: asString(mark.recordedAtIso),
          gapMs: asNumber(mark.gapMs),
          underStagger: asBoolean(mark.underStagger),
        },
      ];
    }),
  };
}

/** Count occurrences of non-empty keys: `["a", "a", "b"]` → `{ a: 2, b: 1 }`. */
function tally(keys: string[]): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const key of keys) {
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export type ConductorStatusProjection =
  | (ConductorSummaryProjection & {
      readonly outcome: "listed";
      readonly liveRuns: number;
      readonly byState: Record<string, number>;
      readonly byPlacement: Record<string, number>;
      readonly byPark: Record<string, number>;
      readonly byAdmissionWait: Record<string, number>;
    })
  | { readonly outcome: string };

/** Project the conductor-status result. Dropped: hostName (rows and hosts), packageKeys, park qualifier, any other field. */
export function projectConductorStatus(
  result: unknown,
): ConductorStatusProjection {
  const record = asRecord(result);
  if (record?.outcome !== "listed") {
    return { outcome: asString(record?.outcome) ?? "unknown" };
  }
  const schedule = asRecord(record.schedule);
  const rows = Array.isArray(schedule?.rows) ? schedule.rows : [];
  const liveRows = rows.flatMap((raw) => {
    const row = asRecord(raw);
    return row ? [row] : [];
  });
  return {
    outcome: "listed",
    ...projectConductorSummary(schedule),
    liveRuns: liveRows.length,
    byState: tally(liveRows.map((row) => asString(row.state) ?? "unknown")),
    byPlacement: tally(
      liveRows.map((row) => asString(row.placement) ?? "unknown"),
    ),
    byPark: tally(
      liveRows.flatMap((row) => {
        const reason = asString(asRecord(row.park)?.reason);
        return reason === null ? [] : [reason];
      }),
    ),
    byAdmissionWait: tally(
      liveRows.flatMap((row) => {
        const wait = asString(row.admissionWait);
        return wait === null ? [] : [wait];
      }),
    ),
  };
}

export interface TelemetryStatusProjection {
  readonly outcome: string | null;
  readonly enabled: boolean | null;
  readonly saltFingerprint: string | null;
  readonly recordedSaltFingerprint: string | null;
  readonly fingerprintMatch: boolean | null;
  readonly schemaVersion: number | null;
  readonly hashPrefix: string | null;
  readonly route: string | null;
  readonly lastExportAtIso: string | null;
  readonly spans: Record<string, number>;
  readonly counters: Record<string, number>;
}

/** An 8-hex fingerprint; anything else is not a fingerprint. */
const FINGERPRINT_PATTERN = /^[0-9a-f]{8}$/;

function asFingerprint(value: unknown): string | null {
  const text = asString(value);
  return text !== null && FINGERPRINT_PATTERN.test(text) ? text : null;
}

/** Keep only entries whose value is a finite number; a non-object becomes {}. */
function countMap(value: unknown): Record<string, number> {
  const record = asRecord(value);
  if (record === null) {
    return {};
  }
  const counts: Record<string, number> = Object.create(null);
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "number" && Number.isFinite(item)) {
      counts[key] = item;
    }
  }
  return counts;
}

/**
 * Project the telemetry-status result (MX8). Allow-list only: endpoint, token,
 * salt, projectName, host names and any future field never cross. A fingerprint
 * that is not 8 lowercase hex becomes null; spans/counters keep only finite
 * numbers; a missing object becomes {}. Never throws.
 */
export function projectTelemetryStatus(
  result: unknown,
): TelemetryStatusProjection {
  const record = asRecord(result);
  return {
    outcome: asString(record?.outcome),
    enabled: asBoolean(record?.enabled),
    saltFingerprint: asFingerprint(record?.saltFingerprint),
    recordedSaltFingerprint: asFingerprint(record?.recordedSaltFingerprint),
    fingerprintMatch: asBoolean(record?.fingerprintMatch),
    schemaVersion: asNumber(record?.schemaVersion),
    hashPrefix: asString(record?.hashPrefix),
    route: asString(record?.route),
    lastExportAtIso: asString(record?.lastExportAtIso),
    spans: countMap(record?.spans),
    counters: countMap(record?.counters),
  };
}

/** A hex digest: 64 lowercase hex digits. */
const HEX64_PATTERN = /^[0-9a-f]{64}$/;

function asHexDigest(value: unknown): string | null {
  const text = asString(value);
  return text !== null && HEX64_PATTERN.test(text) ? text : null;
}

export interface BriefPreviewSeatProjection {
  readonly id: string | null;
  readonly model: string | null;
  readonly tool: string | null;
  readonly variant: string | null;
  readonly agent: string | null;
  readonly on: string[];
}

function projectPreviewSeat(value: unknown): BriefPreviewSeatProjection {
  const seat = asRecord(value);
  return {
    id: asString(seat?.id),
    model: asString(seat?.model),
    tool: asString(seat?.tool),
    variant: asString(seat?.variant),
    agent: asString(seat?.agent),
    on: stringList(seat?.on),
  };
}

function projectPreviewSeatList(value: unknown): BriefPreviewSeatProjection[] {
  return Array.isArray(value) ? value.map(projectPreviewSeat) : [];
}

export type BriefPreviewProjection =
  | {
      readonly outcome: "previewed";
      readonly preview: {
        readonly attemptId: string | null;
        readonly briefDigest: string | null;
        readonly modelAssignment: {
          readonly model: string | null;
          readonly variant: string | null;
          readonly seatTool: string | null;
        };
        readonly seatPlan:
          | {
              readonly version: number | null;
              readonly "first-pass": BriefPreviewSeatProjection[];
              readonly fix: BriefPreviewSeatProjection[];
              readonly review: BriefPreviewSeatProjection[];
            }
          | null;
        readonly acceptance: {
          readonly commitRequired: boolean | null;
          readonly diffCheck: boolean | null;
          readonly commandCount: number | null;
          readonly commandDigests: string[];
        };
        readonly prNotesPresent: boolean | null;
        readonly selectedKnowledgeVersions: readonly {
          readonly knowledgeEntryId: string | null;
          readonly version: string | null;
        }[];
      };
    }
  | {
      readonly outcome: "rejected";
      readonly reasonClass: "acceptance-spec-shell" | null;
      readonly reason: string | null;
    }
  | { readonly outcome: string };

/**
 * Project the brief-preview result (MX7; plan §3.7): the acceptance spec
 * appears only as flags, a command count and one digest per command — never an
 * argv element, an owned path, an allowed path prefix, an expected-artifact
 * path or the worktree path. Dropped: every other field, including any argv
 * element, owned path, prefix, artifact path or worktree path, and a digest
 * that is not 64 hex digits.
 */
export function projectBriefPreview(result: unknown): BriefPreviewProjection {
  const record = asRecord(result);
  if (record?.outcome === "previewed") {
    const preview = asRecord(record.preview);
    const modelAssignment = asRecord(preview?.modelAssignment);
    const seatPlan = asRecord(preview?.seatPlan);
    const acceptance = asRecord(preview?.acceptance);
    const selected = Array.isArray(preview?.selectedKnowledgeVersions)
      ? preview.selectedKnowledgeVersions
      : [];
    return {
      outcome: "previewed",
      preview: {
        attemptId: asString(preview?.attemptId),
        briefDigest: asHexDigest(preview?.briefDigest),
        modelAssignment: {
          model: asString(modelAssignment?.model),
          variant: asString(modelAssignment?.variant),
          seatTool: asString(modelAssignment?.seatTool),
        },
        seatPlan: seatPlan
          ? {
              version: asNumber(seatPlan.version),
              "first-pass": projectPreviewSeatList(seatPlan["first-pass"]),
              fix: projectPreviewSeatList(seatPlan.fix),
              review: projectPreviewSeatList(seatPlan.review),
            }
          : null,
        acceptance: {
          commitRequired: asBoolean(acceptance?.commitRequired),
          diffCheck: asBoolean(acceptance?.diffCheck),
          commandCount: asNumber(acceptance?.commandCount),
          commandDigests: stringList(acceptance?.commandDigests).filter(
            (digest) => HEX64_PATTERN.test(digest),
          ),
        },
        prNotesPresent: asBoolean(preview?.prNotesPresent),
        selectedKnowledgeVersions: selected.map((entry) => {
          const knowledge = asRecord(entry);
          return {
            knowledgeEntryId: asString(knowledge?.knowledgeEntryId),
            version: asString(knowledge?.version),
          };
        }),
      },
    };
  }
  if (record?.outcome === "rejected") {
    const reason = asString(record.reason);
    return {
      outcome: "rejected",
      reasonClass:
        record.reasonClass === "acceptance-spec-shell"
          ? "acceptance-spec-shell"
          : null,
      reason: reason !== null ? reason.slice(0, 500) : null,
    };
  }
  return { outcome: asString(record?.outcome) ?? "unknown" };
}

/** One context proposal in the propose result (MX6c; plan §3.7). */
export interface ContextProposalProjection {
  readonly proposalId: string | null;
  readonly knowledgeEntryId: string | null;
  readonly version: string | null;
  readonly claimText: string | null;
  readonly proposedBecause: string | null;
}

export type ContextProposalsProjection =
  | {
      readonly outcome: "proposed";
      readonly proposals: ContextProposalProjection[];
      readonly rankingContextRef: string | null;
    }
  | { readonly outcome: "rejected"; readonly reason: string | null }
  | { readonly outcome: string };

/**
 * Project the context-propose result (MX6c; plan §3.7). Every field not
 * listed is dropped; a wrong-typed scalar becomes null and a malformed list
 * entry is omitted. Never throws.
 */
export function projectContextProposals(
  result: unknown,
): ContextProposalsProjection {
  const record = asRecord(result);
  if (record?.outcome === "proposed") {
    const rawProposals = Array.isArray(record.proposals) ? record.proposals : [];
    return {
      outcome: "proposed",
      proposals: rawProposals.flatMap((raw) => {
        const proposal = asRecord(raw);
        if (!proposal) {
          return [];
        }
        return [
          {
            proposalId: asString(proposal.proposalId),
            knowledgeEntryId: asString(proposal.knowledgeEntryId),
            version: asString(proposal.version),
            claimText: asString(proposal.claimText),
            proposedBecause: asString(proposal.proposedBecause),
          },
        ];
      }),
      rankingContextRef: asString(record.rankingContextRef),
    };
  }
  if (record?.outcome === "rejected") {
    const reason = asString(record.reason);
    return {
      outcome: "rejected",
      reason: reason !== null ? reason.slice(0, 500) : null,
    };
  }
  return { outcome: asString(record?.outcome) ?? "unknown" };
}

export type AskOwnerQuestionProjection =
  | { readonly outcome: "asked"; readonly question: QuestionProjection }
  | { readonly outcome: "exists"; readonly question: QuestionProjection }
  | { readonly outcome: "refused"; readonly reason: string | null }
  | { readonly outcome: string; readonly question: null };

/**
 * Project the owner-ask result (MX6c; plan §3.4.4, §3.7). The question is the
 * same allow-list projection the read tools use; a refusal carries only its
 * reason, capped at 500 characters. Never throws.
 */
export function projectAskOwnerQuestion(
  result: unknown,
): AskOwnerQuestionProjection {
  const record = asRecord(result);
  if (record?.outcome === "asked" || record?.outcome === "exists") {
    return { outcome: record.outcome, question: projectQuestion(record.question) };
  }
  if (record?.outcome === "refused") {
    const reason = asString(record.reason);
    return {
      outcome: "refused",
      reason: reason !== null ? reason.slice(0, 500) : null,
    };
  }
  return { outcome: asString(record?.outcome) ?? "unknown", question: null };
}

const SEAT_REASON_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function seatReasonCode(value: unknown): string | null {
  const reason = asString(value);
  if (reason === null || reason.length > 64) {
    return null;
  }
  return SEAT_REASON_PATTERN.test(reason) ? reason : null;
}

function projectSeatCatalogSeat(value: unknown) {
  const seat = asRecord(value);
  if (!seat) {
    return null;
  }
  return {
    id: asString(seat.id),
    tool: asString(seat.tool),
    model: asString(seat.model),
    variant: asString(seat.variant),
    agent: asString(seat.agent),
    costClass: asString(seat.costClass),
    health: asString(seat.health),
    state: asString(seat.state),
    until: asString(seat.until),
  };
}

function projectSeatCatalogChainStep(value: unknown) {
  const step = asRecord(value);
  if (!step) {
    return null;
  }
  return {
    seatId: asString(step.seatId),
    triggers: stringList(step.triggers),
  };
}

function projectSeatCatalogChains(value: unknown) {
  const chains = asRecord(value);
  if (!chains) {
    return null;
  }
  const projectSteps = (steps: unknown) => {
    if (!Array.isArray(steps)) {
      return [];
    }
    return steps.flatMap((raw) => {
      const projected = projectSeatCatalogChainStep(raw);
      return projected ? [projected] : [];
    });
  };
  return {
    implementer: projectSteps(chains.implementer),
    fix: projectSteps(chains.fix),
    reviewer: projectSteps(chains.reviewer),
  };
}

function unknownSeatCatalogProjection() {
  return {
    outcome: "unknown",
    reason: null,
    unhealthySeatIds: [],
    policy: null,
    seats: [],
    chains: null,
  };
}

/** Project the seat catalogue. Dropped: plan, seat reason text and every other field. */
export function projectSeatCatalog(result: unknown) {
  try {
    const record = asRecord(result);
    const catalog = asRecord(record?.catalog);
    const policy = asRecord(record?.policy);
    const seats = Array.isArray(catalog?.seats) ? catalog.seats : [];
    return {
      outcome: asString(record?.outcome) ?? "unknown",
      reason: seatReasonCode(record?.reason),
      unhealthySeatIds: stringList(record?.unhealthySeatIds),
      policy: policy
        ? {
            rotate: stringList(policy.rotate),
            cooldownMinutes: asNumber(policy.cooldownMinutes),
            observationCooldownMinutes: asNumber(
              policy.observationCooldownMinutes,
            ),
          }
        : null,
      seats: seats.flatMap((raw) => {
        const projected = projectSeatCatalogSeat(raw);
        return projected ? [projected] : [];
      }),
      chains: projectSeatCatalogChains(catalog?.chains),
    };
  } catch {
    return unknownSeatCatalogProjection();
  }
}

function projectSeatNextInput(value: unknown) {
  const input = asRecord(value);
  if (!input) {
    return null;
  }
  return {
    projectId: asString(input.projectId),
    role: asString(input.role),
    kind: asString(input.kind),
    workOrderId: asString(input.workOrderId),
    attemptId: asString(input.attemptId),
    round: asNumber(input.round),
    nowIso: asString(input.nowIso),
  };
}

function projectSeatNextSummary(value: unknown) {
  const seat = asRecord(value);
  if (!seat) {
    return null;
  }
  const mismatch = asRecord(seat.billingMismatch);
  return {
    id: asString(seat.id),
    model: asString(seat.model),
    tool: asString(seat.tool),
    variant: asString(seat.variant),
    agent: asString(seat.agent),
    on: stringList(seat.on),
    costClass: asString(seat.costClass),
    billing: asString(seat.billing),
    billingMismatch: mismatch
      ? {
          costClass: asString(mismatch.costClass),
          billing: asString(mismatch.billing),
        }
      : null,
  };
}

function projectSeatNextSkipped(value: unknown) {
  const skipped = asRecord(value);
  if (!skipped) {
    return null;
  }
  return {
    id: asString(skipped.id),
    reason: asString(skipped.reason),
    until: asString(skipped.until),
    observationId: asString(skipped.observationId),
  };
}

function projectSeatNextTicket(value: unknown) {
  const ticket = asRecord(value);
  if (!ticket) {
    return null;
  }
  return {
    read: asNumber(ticket.read),
    revision: asNumber(ticket.revision),
    advisory: asBoolean(ticket.advisory),
  };
}

function unknownSeatNextProjection() {
  return {
    outcome: "unknown",
    asOfIso: null,
    input: null,
    reason: null,
    pinReason: null,
    seatIndex: null,
    seat: null,
    fallbackChain: [],
    skipped: [],
    ticket: null,
    busyUnknown: null,
    startingSeatLine: null,
  };
}

/** Project the next-seat preview. Dropped: every field outside the named allow-list. */
export function projectSeatNext(result: unknown) {
  try {
    const record = asRecord(result);
    const fallbackChain = Array.isArray(record?.fallbackChain)
      ? record.fallbackChain
      : [];
    const skipped = Array.isArray(record?.skipped) ? record.skipped : [];
    return {
      outcome: asString(record?.outcome) ?? "unknown",
      asOfIso: asString(record?.asOfIso),
      input: projectSeatNextInput(record?.input),
      reason: seatReasonCode(record?.reason),
      pinReason: asString(record?.pinReason),
      seatIndex: asNumber(record?.seatIndex),
      seat: projectSeatNextSummary(record?.seat),
      fallbackChain: fallbackChain.flatMap((raw) => {
        const projected = projectSeatNextSummary(raw);
        return projected ? [projected] : [];
      }),
      skipped: skipped.flatMap((raw) => {
        const projected = projectSeatNextSkipped(raw);
        return projected ? [projected] : [];
      }),
      ticket: projectSeatNextTicket(record?.ticket),
      busyUnknown: asBoolean(record?.busyUnknown),
      startingSeatLine: asString(record?.startingSeatLine),
    };
  } catch {
    return unknownSeatNextProjection();
  }
}

function projectSeatAssignmentBilling(value: unknown) {
  const billing = asRecord(value);
  if (!billing) {
    return null;
  }
  return {
    status: asString(billing.status),
    billing: asString(billing.billing),
    costClass: asString(billing.costClass),
  };
}

function projectSeatAssignmentCooling(value: unknown) {
  const cooling = asRecord(value);
  if (!cooling) {
    return null;
  }
  return {
    reason: asString(cooling.reason),
    until: asString(cooling.until),
    observationId: asString(cooling.observationId),
  };
}

function projectSeatAssignmentImplementer(value: unknown) {
  const implementer = asRecord(value);
  if (!implementer) {
    return null;
  }
  return {
    attemptId: asString(implementer.attemptId),
    role: asString(implementer.role),
    round: asNumber(implementer.round),
    seatId: asString(implementer.seatId),
    tool: asString(implementer.tool),
    model: asString(implementer.model),
    variant: asString(implementer.variant),
    agent: asString(implementer.agent),
    familyCheck: asString(implementer.familyCheck),
    billing: projectSeatAssignmentBilling(implementer.billing),
    cooling: projectSeatAssignmentCooling(implementer.cooling),
  };
}

function projectSeatAssignmentReview(value: unknown) {
  const review = asRecord(value);
  if (!review) {
    return null;
  }
  return {
    attemptId: asString(review.attemptId),
    candidateHeadSha: asString(review.candidateHeadSha),
    kind: asString(review.kind),
    seatId: asString(review.seatId),
    model: asString(review.model),
    receiptId: asString(review.receiptId),
    requestId: asString(review.requestId),
    verdict: asString(review.verdict),
    familyCheck: asString(review.familyCheck),
  };
}

function seatFamilyRuleHolds(value: unknown): boolean | "unknown" | null {
  if (typeof value === "boolean") {
    return value;
  }
  return value === "unknown" ? "unknown" : null;
}

function unknownSeatAssignmentsProjection() {
  return {
    outcome: "unknown",
    workOrderId: null,
    projectId: null,
    familyRuleHolds: null,
    implementers: [],
    reviews: [],
  };
}

/** Project one work order's seat assignments through the named allow-list. */
export function projectSeatAssignments(result: unknown) {
  try {
    const record = asRecord(result);
    const implementers = Array.isArray(record?.implementers)
      ? record.implementers
      : [];
    const reviews = Array.isArray(record?.reviews) ? record.reviews : [];
    return {
      outcome: asString(record?.outcome) ?? "unknown",
      workOrderId: asString(record?.workOrderId),
      projectId: asString(record?.projectId),
      familyRuleHolds: seatFamilyRuleHolds(record?.familyRuleHolds),
      implementers: implementers.flatMap((raw) => {
        const projected = projectSeatAssignmentImplementer(raw);
        return projected ? [projected] : [];
      }),
      reviews: reviews.flatMap((raw) => {
        const projected = projectSeatAssignmentReview(raw);
        return projected ? [projected] : [];
      }),
    };
  } catch {
    return unknownSeatAssignmentsProjection();
  }
}

export interface CoordinationRequestProjection {
  readonly id: string | null;
  readonly projectId: string | null;
  readonly kind: string | null;
  readonly state: string | null;
  readonly actionScope: string | null;
  readonly expectedHeadSha: string | null;
  readonly policyRevision: string | null;
  readonly deliveryStatus: string | null;
  readonly revision: number | null;
  readonly createdAtIso: string | null;
  readonly updatedAtIso: string | null;
  readonly consumptionCount: number | null;
  readonly acknowledgementCount: number | null;
}

export interface CoordinationObservationProjection {
  readonly observationId: string | null;
  readonly projectId: string | null;
  readonly eventKind: string | null;
  readonly sourceAttemptId: string | null;
  readonly recordedAtIso: string | null;
  readonly payloadSummary: string | null;
}

export interface OutstandingCoordinationProjection {
  readonly undecidedProposals: CoordinationRequestProjection[] | null;
  readonly unknownActions: CoordinationRequestProjection[] | null;
  readonly unacknowledgedRelays: CoordinationRequestProjection[] | null;
  readonly undeliveredObservations: CoordinationObservationProjection[] | null;
}

function listLength(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null;
}

/** Project each object entry of a list; a value that is not a list is null. */
function projectRecords<T>(
  value: unknown,
  project: (record: Record<string, unknown>) => T,
): T[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.flatMap((raw) => {
    const record = asRecord(raw);
    return record ? [project(record)] : [];
  });
}

function projectCoordinationRequest(
  record: Record<string, unknown>,
): CoordinationRequestProjection {
  return {
    id: asString(record.id),
    projectId: asString(record.projectId),
    kind: asString(record.kind),
    state: asString(record.state),
    actionScope: asString(record.actionScope),
    expectedHeadSha: asString(record.expectedHeadSha),
    policyRevision: asString(record.policyRevision),
    deliveryStatus: asString(record.deliveryStatus),
    revision: asNumber(record.revision),
    createdAtIso: asString(record.createdAtIso),
    updatedAtIso: asString(record.updatedAtIso),
    consumptionCount: listLength(record.consumptions),
    acknowledgementCount: listLength(record.acknowledgements),
  };
}

function projectCoordinationObservation(
  record: Record<string, unknown>,
): CoordinationObservationProjection {
  return {
    observationId: asString(record.observationId),
    projectId: asString(record.projectId),
    eventKind: asString(record.eventKind),
    sourceAttemptId: asString(record.sourceAttemptId),
    recordedAtIso: asString(record.recordedAtIso),
    payloadSummary: asString(record.payloadSummary)?.slice(0, 500) ?? null,
  };
}

/**
 * Project the outstanding-coordination result: four lists of listed fields. A
 * list that cannot be read is null, never empty. Never throws.
 */
export function projectOutstandingCoordination(
  result: unknown,
): OutstandingCoordinationProjection {
  const record = asRecord(result);
  return {
    undecidedProposals: projectRecords(
      record?.undecidedProposals,
      projectCoordinationRequest,
    ),
    unknownActions: projectRecords(
      record?.unknownActions,
      projectCoordinationRequest,
    ),
    unacknowledgedRelays: projectRecords(
      record?.unacknowledgedRelays,
      projectCoordinationRequest,
    ),
    undeliveredObservations: projectRecords(
      record?.undeliveredObservations,
      projectCoordinationObservation,
    ),
  };
}

export interface ReaperFindingProjection {
  readonly findingId: string | null;
  readonly kind: string | null;
  readonly subject: string | null;
  readonly action: string | null;
  readonly state: string | null;
  readonly sightings: number | null;
  readonly firstSightingIso: string | null;
  readonly lastSightingIso: string | null;
  readonly revision: number | null;
}

export type ReaperFindingListProjection =
  | {
      readonly outcome: "listed";
      readonly store: string | null;
      readonly reason: string | null;
      readonly total: number | null;
      readonly truncated: boolean | null;
      readonly findings: ReaperFindingProjection[];
    }
  | {
      readonly outcome: string;
      readonly store: string | null;
      readonly reason: string | null;
    };

/**
 * Project the reaper-findings list. Every field outside the named allow-list
 * is dropped, a wrong-typed value becomes null and a non-record finding is
 * omitted. Never throws.
 */
export function projectReaperFindingList(
  result: unknown,
): ReaperFindingListProjection {
  try {
    const record = asRecord(result);
    if (record?.outcome !== "listed") {
      return {
        outcome: asString(record?.outcome) ?? "unknown",
        store: asString(record?.store),
        reason: asString(record?.reason),
      };
    }
    const findings = Array.isArray(record.findings) ? record.findings : [];
    return {
      outcome: "listed",
      store: asString(record.store),
      reason: asString(record.reason),
      total: asNumber(record.total),
      truncated: asBoolean(record.truncated),
      findings: findings.flatMap((raw) => {
        const finding = asRecord(raw);
        if (!finding) {
          return [];
        }
        return [
          {
            findingId: asString(finding.findingId),
            kind: asString(finding.kind),
            subject: asString(finding.subject),
            action: asString(finding.action),
            state: asString(finding.state),
            sightings: asNumber(finding.sightings),
            firstSightingIso: asString(finding.firstSightingIso),
            lastSightingIso: asString(finding.lastSightingIso),
            revision: asNumber(finding.revision),
          },
        ];
      }),
    };
  } catch {
    return { outcome: "unknown", store: null, reason: null };
  }
}

export type RequestTargetProjection =
  | { readonly attemptId: string | null }
  | { readonly workOrderId: string | null }
  | { readonly runId: string | null };

export interface RequestProjection {
  readonly requestId: string | null;
  readonly revision: number | null;
  readonly kind: string | null;
  readonly projectId: string | null;
  readonly target: RequestTargetProjection | null;
  readonly state: string | null;
  readonly createdAtIso: string | null;
  readonly expiresAtIso: string | null;
  readonly updatedAtIso: string | null;
  readonly deferredUntilIso: string | null;
}

export type RequestResultProjection =
  | {
      readonly outcome: "created" | "exists";
      readonly request: RequestProjection;
    }
  | { readonly outcome: "unknown" };

const REQUEST_TARGET_KEY = {
  "dispatch-attempt": "attemptId",
  "start-lane-run": "workOrderId",
  "prepare-fix": "attemptId",
  "request-review": "attemptId",
  "resume-run": "runId",
} as const;

const REQUEST_TARGET_KEYS = ["attemptId", "workOrderId", "runId"] as const;

const MALFORMED_TARGET = Symbol("malformed-target");

function projectRequestTarget(
  value: unknown,
  kind: string | null,
): RequestTargetProjection | null | typeof MALFORMED_TARGET {
  const target = asRecord(value);
  if (!target) {
    return null;
  }
  const recognizedTargetKeyCount = REQUEST_TARGET_KEYS.filter((key) =>
    Object.hasOwn(target, key),
  ).length;
  if (recognizedTargetKeyCount > 1) {
    return MALFORMED_TARGET;
  }
  const expected =
    kind !== null && Object.hasOwn(REQUEST_TARGET_KEY, kind)
      ? REQUEST_TARGET_KEY[kind as keyof typeof REQUEST_TARGET_KEY]
      : null;
  if (expected !== null) {
    if (Object.hasOwn(target, expected)) {
      return { [expected]: asString(target[expected]) } as RequestTargetProjection;
    }
    if (REQUEST_TARGET_KEYS.some((key) => Object.hasOwn(target, key))) {
      return MALFORMED_TARGET;
    }
    return null;
  }
  if (Object.hasOwn(target, "attemptId")) {
    return { attemptId: asString(target.attemptId) };
  }
  if (Object.hasOwn(target, "workOrderId")) {
    return { workOrderId: asString(target.workOrderId) };
  }
  if (Object.hasOwn(target, "runId")) {
    return { runId: asString(target.runId) };
  }
  return null;
}

/**
 * Project the answer of an orchestrator request write (MX6b): only the listed
 * fields of the request view cross, never a session id, a claim or any reason
 * text. An answer without a known outcome or without a request id reads as
 * `{ outcome: "unknown" }`. Never throws.
 */
export function projectRequestResult(
  result: unknown,
): RequestResultProjection {
  try {
    const record = asRecord(result);
    const outcome = asString(record?.outcome);
    if (outcome !== "created" && outcome !== "exists") {
      return { outcome: "unknown" };
    }
    const request = asRecord(record?.request);
    const requestId = asString(request?.requestId);
    if (requestId === null || requestId.trim().length === 0) {
      return { outcome: "unknown" };
    }
    const kind = asString(request?.kind);
    const target = projectRequestTarget(request?.target, kind);
    if (target === MALFORMED_TARGET) {
      return { outcome: "unknown" };
    }
    return {
      outcome,
      request: {
        requestId,
        revision: asNumber(request?.revision),
        kind,
        projectId: asString(request?.projectId),
        target,
        state: asString(request?.state),
        createdAtIso: asString(request?.createdAtIso),
        expiresAtIso: asString(request?.expiresAtIso),
        updatedAtIso: asString(request?.updatedAtIso),
        deferredUntilIso: asString(request?.deferredUntilIso),
      },
    };
  } catch {
    return { outcome: "unknown" };
  }
}
