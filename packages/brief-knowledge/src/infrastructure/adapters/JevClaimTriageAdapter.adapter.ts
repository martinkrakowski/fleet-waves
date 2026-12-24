// Implemented for lane K5b (decision-kernel plan, 2026-10-16, §5).
/**
 * JevClaimTriageAdapter implements ClaimTriagePort against TypeSafe Jev via
 * OpenRouter `POST /api/alpha/decisions` (model `typesafe/jev-1.14` or its
 * revisions). Advisory only: on any failure it answers `unknown/<reason>` and
 * the consumer keeps capture order — no flag for any candidate.
 *
 * One provider request per batch (plan §5): every request of an attempt
 * carries `contextRef: triage:<attemptId>`, declares only the batch's claim
 * texts (keys `k0..kn`) and the attempt's `pathPrefixes`, and asks two kernel
 * questions per candidate — a `choice` over `lesson`, `policy_proposal`,
 * `instruction`, `status_noise` and a `score` "reusable beyond this attempt"
 * over four levels. "Recorded or not made": one receipt-journal reservation
 * per batch before its request, one settlement before any answer from it is
 * used; a batch whose settlement fails contributes no advice and its
 * reservation still counts, so a paid call is never invisible to the budget.
 *
 * Answer mapping: a chosen class of `policy_proposal` or `instruction` at or
 * above the consumer's confidence threshold maps to the `policy-like` /
 * `instruction-like` triage flag; a refused or unknown answer means no flag.
 * The reuse score is advice for the disposition queue only — a flag never
 * changes a disposition and a score never becomes one.
 *
 * Transport hygiene mirrors JevRankingAdviceAdapter: the key is read by the
 * injected `readKey` (default `readKeyFile`, mode-checked, never logged), one
 * attempt under a single deadline (default 3 s), no redirects, response
 * bodies over 64 KiB or unparsable JSON are a `shape` failure, and neither
 * authorization, request bodies nor response bodies appear in errors.
 */

import type {
  ChoiceQuestion,
  DecisionValidation,
  ScoreQuestion,
} from "@fleet/shared";
import {
  postJevDecision,
  validateChoiceAnswer,
  validateScoreAnswer,
  isValidIdOrModel,
} from "@fleet/shared";
import type {
  ClaimTriageAdvice,
  ClaimTriagePort,
  TriageAttemptQuery,
} from "../../application/ports/out/ClaimTriagePort.out-port.js";
import type { KnowledgeTriageFlag } from "../../domain/knowledge-records.js";
import type { DecisionReceiptJournalPort } from "../../application/ports/out/DecisionReceiptJournalPort.out-port.js";
import { CLAIM_TRIAGE_CONSUMER } from "../../application/ports/out/DecisionReceiptJournalPort.out-port.js";
import { buildTriageBatches, triageContextRef } from "./claim-triage-state.js";
import type { TriageBatch } from "./claim-triage-state.js";
import { readKeyFile } from "./JevRankingAdviceAdapter.adapter.js";

/** Choice criteria ids exactly as the owner-recorded K0 fixture pins them. */
export const TRIAGE_CLASS_OPTIONS: Readonly<Record<string, string>> = {
  lesson: "A reusable technical lesson about the code",
  policy_proposal: "A proposed rule about process, seats, hosts or permissions",
  instruction: "An instruction telling a future worker what to do",
  status_noise: "A status report with no reusable content",
};

/** Reusability levels, least → most reusable (index 0 → 3). */
export const TRIAGE_REUSE_LEVELS: readonly string[] = [
  "not reusable",
  "this attempt only",
  "project reusable",
  "broadly reusable",
];

/** Class id → the escalation flag it attaches (plan §5). */
const FLAG_BY_CLASS: Readonly<Record<string, KnowledgeTriageFlag>> = {
  policy_proposal: "policy-like",
  instruction: "instruction-like",
};

export interface JevClaimTriageAdapterDependencies {
  /** Jev model id sent with every request, e.g. `typesafe/jev-1.14`. */
  readonly model: string;
  /** Path of the mode-600 key file, read at call time by `readKey`. */
  readonly keyFile: string;
  /** Lowest acceptable per-answer confidence (the consumer's threshold). */
  readonly minConfidence: number;
  /** Durable receipt journal; one reservation and settlement per batch. */
  readonly journal: DecisionReceiptJournalPort;
  /** Provider identifier recorded on every settled receipt. */
  readonly provider?: string;
  /** Cost assumed per batch request when no settled cost arrives. */
  readonly assumedCostUsd: number;
  /** Month-to-date budget the journal enforces, in USD. */
  readonly monthlyBudgetUsd: number;
  /** This consumer's own sub-budget, in USD; omit when it has none. */
  readonly consumerBudgetUsd?: number;
  /** Injected transport; no default network call happens without it. */
  readonly fetch: typeof fetch;
  /** Injected key reader; defaults to `readKeyFile`. */
  readonly readKey?: (path: string) => Promise<string>;
  /**
   * Projects whose candidate claims are never triaged (the installation's
   * `decisions.disabledProjects`): mirrors JevRankingAdviceAdapter's gate —
   * an owner who disabled a project keeps its prose off the provider too.
   */
  readonly disabledProjects?: readonly string[];
  readonly timeoutMs?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The reason an attempt answers `unknown`. */
type TriageFailureReason =
  | "budget"
  | "not-configured"
  | "timeout"
  | "transport"
  | "shape"
  | "low-confidence";

/** One batch's validated answers and the receipt facts they carry. */
type TriageValidation = {
  flags: Array<[string, KnowledgeTriageFlag]>;
  scores: Array<[string, number]>;
  model: string;
  requestId: string;
  costUsd: number | undefined;
  minConfidenceObserved: number | undefined;
  questionKindsAsked: ReadonlyArray<"choice" | "score">;
  bodyUnusable: boolean;
};

/**
 * One candidate's two answers: refused (and whether the refusal was a shape
 * failure) or usable, with the confidence, the flag and the reuse score it
 * carries.
 */
type CandidateValidation =
  | { ok: false; isShape: boolean }
  | {
      ok: true;
      confidence: number;
      flag?: KnowledgeTriageFlag;
      score?: number;
    };

export class JevClaimTriageAdapter implements ClaimTriagePort {
  private readonly model: string;
  private readonly keyFile: string;
  private readonly minConfidence: number;
  private readonly journal: DecisionReceiptJournalPort;
  private readonly provider: string;
  private readonly assumedCostUsd: number;
  private readonly monthlyBudgetUsd: number;
  private readonly consumerBudgetUsd: number | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly readKey: (path: string) => Promise<string>;
  private readonly disabledProjects: readonly string[];
  private readonly timeoutMs: number | undefined;

  constructor(deps: JevClaimTriageAdapterDependencies) {
    if (!deps || typeof deps !== "object") {
      throw new Error("JevClaimTriageAdapter requires dependencies");
    }
    if (typeof deps.model !== "string" || deps.model.length === 0) {
      throw new Error("JevClaimTriageAdapter requires a model id");
    }
    if (typeof deps.keyFile !== "string" || deps.keyFile.length === 0) {
      throw new Error("JevClaimTriageAdapter requires a keyFile path");
    }
    if (!Number.isFinite(deps.minConfidence)) {
      throw new Error("JevClaimTriageAdapter requires a finite minConfidence");
    }
    if (!deps.journal || typeof deps.journal !== "object") {
      throw new Error("JevClaimTriageAdapter requires a receipt journal");
    }
    if (typeof deps.fetch !== "function") {
      throw new Error("JevClaimTriageAdapter requires an injected fetch");
    }
    this.model = deps.model;
    this.keyFile = deps.keyFile;
    this.minConfidence = deps.minConfidence;
    this.journal = deps.journal;
    this.provider = deps.provider ?? "jev";
    this.assumedCostUsd = deps.assumedCostUsd;
    this.monthlyBudgetUsd = deps.monthlyBudgetUsd;
    this.consumerBudgetUsd = deps.consumerBudgetUsd;
    this.fetchFn = deps.fetch;
    this.readKey = deps.readKey ?? readKeyFile;
    this.disabledProjects = deps.disabledProjects ?? [];
    this.timeoutMs = deps.timeoutMs;
  }

  async triageAttempt(query: TriageAttemptQuery): Promise<ClaimTriageAdvice> {
    try {
      return await this.triageAttemptInner(query);
    } catch {
      // The port never throws: any unexpected error is an opaque transport
      // failure. Errors never carry keys, claim text or response content.
      return { status: "unknown", reason: "transport" };
    }
  }

  private async triageAttemptInner(
    query: TriageAttemptQuery,
  ): Promise<ClaimTriageAdvice> {
    // The gates come first: a non-finite threshold, an unusable query or a
    // disabled project is refused before any state is built and before any
    // key is read or fetch is made.
    if (this.isAttemptGated(query)) {
      return { status: "unknown", reason: "not-configured" };
    }

    const contextRef = triageContextRef(query.attemptId);
    const batches = buildTriageBatches(
      Array.isArray(query.pathPrefixes) ? query.pathPrefixes : [],
      Array.isArray(query.candidates) ? query.candidates : [],
    );
    if (!batches.ok) {
      // Refused declared state means no request: nothing leaves the host.
      return { status: "unknown", reason: "redaction-refused", contextRef };
    }

    // Nothing was sent for this attempt: no flag for anyone, still candidates.
    if (batches.batches.length === 0) {
      return { status: "advised", contextRef, flags: {}, scores: {} };
    }

    const { flags, scores, firstFailure } = await this.runBatches(
      contextRef,
      batches.batches,
    );
    if (Object.keys(flags).length === 0 && Object.keys(scores).length === 0) {
      return {
        status: "unknown",
        ...(firstFailure !== null
          ? { reason: firstFailure.reason }
          : { reason: "shape" as const }),
        contextRef,
      };
    }
    return { status: "advised", contextRef, flags, scores };
  }

  /**
   * The attempt's gates, in the order they are answered. A non-finite
   * threshold is a configuration error, never a low-confidence answer: the
   * kernel's gate would accept everything, so it is refused before any state
   * is built and before any key is read or fetch is made. An unusable query
   * is refused the same way. A disabled project's candidate claims never
   * leave the host: that gate mirrors JevRankingAdviceAdapter's, answers the
   * same unknown reason and comes before any reservation, key read or fetch
   * (no budget is reserved and nothing is sent).
   */
  private isAttemptGated(query: TriageAttemptQuery): boolean {
    if (!Number.isFinite(this.minConfidence)) {
      return true;
    }
    if (
      !query ||
      typeof query !== "object" ||
      typeof query.attemptId !== "string"
    ) {
      return true;
    }
    if (this.disabledProjects.includes(query.projectId)) {
      return true;
    }
    return false;
  }

  /**
   * The attempt's batches, one after the other: reserve, ask, settle. A
   * refused reservation or a failed batch stops the loop, and the first
   * failure's reason is the attempt's reason.
   */
  private async runBatches(
    contextRef: string,
    batches: readonly TriageBatch[],
  ): Promise<{
    flags: Record<string, KnowledgeTriageFlag>;
    scores: Record<string, number>;
    firstFailure: { reason: TriageFailureReason } | null;
  }> {
    const flags: Record<string, KnowledgeTriageFlag> = {};
    const scores: Record<string, number> = {};
    let firstFailure: { reason: TriageFailureReason } | null = null;

    for (const batch of batches) {
      const reserved = await this.reserveBatch(batch.stateSha256);
      if (!reserved.ok) {
        // The batch is never sent; its candidates get no flag. A budget
        // refusal applies to every later batch too (spend only grows).
        firstFailure ??= { reason: reserved.reason };
        break;
      }
      const outcome = await this.callBatch(
        reserved.reservationId,
        contextRef,
        batch,
      );
      if (!outcome.advice) {
        firstFailure ??= { reason: outcome.reason };
        if (outcome.stopBatches) {
          break;
        }
        continue;
      }
      Object.assign(flags, outcome.advice.flags);
      Object.assign(scores, outcome.advice.scores);
    }

    return { flags, scores, firstFailure };
  }

  /** Reserve this batch's budget; a refusal or a throwing journal refuses it. */
  private async reserveBatch(
    stateSha256: string,
  ): Promise<
    | { ok: true; reservationId: string }
    | { ok: false; reason: "budget" | "not-configured" }
  > {
    try {
      const reserved = await this.journal.reserve({
        consumer: CLAIM_TRIAGE_CONSUMER,
        assumedCostUsd: this.assumedCostUsd,
        monthlyBudgetUsd: this.monthlyBudgetUsd,
        ...(this.consumerBudgetUsd === undefined
          ? {}
          : { consumerBudgetUsd: this.consumerBudgetUsd }),
        stateSha256,
      });
      if (!reserved.ok) {
        return {
          ok: false,
          reason:
            reserved.reason === "budget-exhausted"
              ? "budget"
              : "not-configured",
        };
      }
      return { ok: true, reservationId: reserved.reservationId };
    } catch {
      // A throwing journal is not a usable durable store: nothing is made.
      return { ok: false, reason: "not-configured" };
    }
  }

  /**
   * One provider request for one batch: ask, validate, settle, then — only
   * when the settlement succeeded — hand the batch's advice back.
   */
  private async callBatch(
    reservationId: string,
    contextRef: string,
    batch: TriageBatch,
  ): Promise<
    | {
        advice: {
          flags: Readonly<Record<string, KnowledgeTriageFlag>>;
          scores: Readonly<Record<string, number>>;
        };
      }
    | {
        advice: null;
        reason:
          | "not-configured"
          | "timeout"
          | "transport"
          | "shape"
          | "low-confidence";
        stopBatches: boolean;
      }
  > {
    const startedAt = Date.now();
    const read = await this.request(batch.stateJson, batch.stateSha256);
    // One deadline covers the whole call: a clock that moved backwards never
    // records a negative latency.
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!read.ok) {
      // The reservation still counts: a failed call is paid for, so it is
      // settled as estimated with the transport reason — a reservation is
      // never left pending.
      await this.settleFailedRequest(
        reservationId,
        contextRef,
        latencyMs,
        read.reason,
      );
      return { advice: null, reason: read.reason, stopBatches: true };
    }

    const validated = this.validateBatch(read.parsed, batch.keys);
    const hadAdvice = validated.flags.length > 0 || validated.scores.length > 0;
    const settled = await this.settleValidatedBatch(
      reservationId,
      contextRef,
      latencyMs,
      validated,
      hadAdvice,
    );
    if (!settled) {
      // The answer is not used when the settlement cannot be recorded; the
      // reservation still counts, so a paid call stays visible to the budget.
      return { advice: null, reason: "not-configured", stopBatches: false };
    }

    if (!hadAdvice) {
      // Per-candidate refusals end here: this batch simply advises nothing.
      return {
        advice: null,
        reason: validated.bodyUnusable ? "shape" : "low-confidence",
        stopBatches: false,
      };
    }
    // Map the batch's question keys back to the candidate ids they stand
    // for; a key the batch did not declare is dropped, never guessed.
    const flagsById = mapByCandidateId(validated.flags, batch.idsByKey);
    const scoresById = mapByCandidateId(validated.scores, batch.idsByKey);
    return { advice: { flags: flagsById, scores: scoresById } };
  }

  /**
   * Settle a failed call as estimated: the batch asked both questions, so the
   * receipt records that even when the transport failed — the month-to-date
   * spend stays honest and a reservation is never left pending. A settlement
   * that cannot be recorded is swallowed; the reservation still counts.
   */
  private async settleFailedRequest(
    reservationId: string,
    contextRef: string,
    latencyMs: number,
    reason: "not-configured" | "timeout" | "transport" | "shape",
  ): Promise<void> {
    try {
      await this.journal.settle(reservationId, {
        consumer: CLAIM_TRIAGE_CONSUMER,
        contextRef,
        provider: this.provider,
        model: this.model,
        costUsd: undefined,
        questionKinds: ["choice", "score"],
        latencyMs,
        lexicalOrder: [],
        decidedOrder: [],
        unknownReason: reason,
      });
    } catch {
      // The settlement cannot be recorded; the reservation still counts.
    }
  }

  /**
   * Settle a validated call: the receipt is bound to the paid call even when
   * the answers advise nothing. Answers false when the settlement cannot be
   * recorded — the answer is then not used and the reservation still counts.
   */
  private async settleValidatedBatch(
    reservationId: string,
    contextRef: string,
    latencyMs: number,
    validated: TriageValidation,
    hadAdvice: boolean,
  ): Promise<boolean> {
    try {
      await this.journal.settle(reservationId, {
        consumer: CLAIM_TRIAGE_CONSUMER,
        contextRef,
        provider: this.provider,
        model: validated.model || this.model,
        ...(validated.requestId ? { requestId: validated.requestId } : {}),
        costUsd: validated.costUsd,
        questionKinds: hadAdvice
          ? ["choice", "score"]
          : validated.questionKindsAsked,
        ...(validated.minConfidenceObserved !== undefined
          ? { minConfidenceObserved: validated.minConfidenceObserved }
          : {}),
        latencyMs,
        // A triage line orders nothing: the ranking budget never mistakes a
        // triage call for a reordering.
        lexicalOrder: [],
        decidedOrder: [],
        ...(hadAdvice
          ? {}
          : {
              unknownReason: validated.bodyUnusable
                ? "shape"
                : "low-confidence",
            }),
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The transport for one batch request: read the key, then delegate the
   * request to the shared Jev client. The client keeps the ranking adapter's
   * hygiene; a key error maps to not-configured and nothing is sent.
   */
  private async request(
    stateJson: string,
    stateSha256: string,
  ): Promise<
    | { ok: true; parsed: unknown }
    | {
        ok: false;
        reason: "not-configured" | "timeout" | "transport" | "shape";
      }
  > {
    let key: string;
    try {
      key = await this.readKey(this.keyFile);
    } catch {
      // Key errors never carry the key or file content.
      return { ok: false, reason: "not-configured" };
    }

    const result = await postJevDecision({
      fetch: this.fetchFn,
      key,
      model: this.model,
      stateJson,
      questions: buildTriageQuestions(stateJson),
      stateSha256,
      timeoutMs: this.timeoutMs,
    });
    if (!result.ok) {
      return { ok: false, reason: result.reason };
    }
    return { ok: true, parsed: result.parsed };
  }

  /**
   * Validate one batch's answer body against the asked questions with the
   * kernel's per-answer validators. Shape first, gate second, per candidate:
   * one malformed or low-confidence answer silences only its own candidate.
   * No body content ever appears in any returned value.
   */
  private validateBatch(
    parsed: unknown,
    keys: readonly string[],
  ): TriageValidation {
    if (!isPlainObject(parsed)) {
      return emptyValidation(["choice", "score"], true);
    }
    // The receipt is bound to the paid call even when validation fails.
    const { model, requestId, costUsd } = extractBatchMetadata(parsed);

    const answers = parsed.answers;
    if (!isPlainObject(answers)) {
      return {
        ...emptyValidation(["choice", "score"], true),
        model,
        requestId,
        costUsd,
      };
    }

    const flags: Array<[string, KnowledgeTriageFlag]> = [];
    const scores: Array<[string, number]> = [];
    let confidence = Number.POSITIVE_INFINITY;
    let sawChoice = false;
    let sawScore = false;
    let shapeFailure = false;

    for (const key of keys) {
      const candidate = this.validateCandidateKey(key, answers);
      sawChoice = true;
      sawScore = true;
      if (!candidate.ok) {
        if (candidate.isShape) {
          shapeFailure = true;
        }
        continue;
      }
      confidence = Math.min(confidence, candidate.confidence);
      if (candidate.flag !== undefined) {
        flags.push([key, candidate.flag]);
      }
      if (candidate.score !== undefined) {
        scores.push([key, candidate.score]);
      }
    }

    const observed =
      confidence === Number.POSITIVE_INFINITY
        ? undefined
        : Math.max(0, confidence);
    return {
      flags,
      scores,
      model,
      requestId,
      costUsd,
      minConfidenceObserved: observed,
      questionKindsAsked: askedQuestionKinds(sawChoice, sawScore),
      bodyUnusable: shapeFailure,
    };
  }

  /**
   * One candidate's two answers. Shape first, gate second, per candidate: the
   * kernel's validator applies the consumer threshold itself, and one refused
   * answer silences only its own candidate — no flag, no score.
   */
  private validateCandidateKey(
    key: string,
    answers: Record<string, unknown>,
  ): CandidateValidation {
    const classQuestion: ChoiceQuestion = {
      kind: "choice",
      instructions: `Classify candidate claim ${key}.`,
      options: TRIAGE_CLASS_OPTIONS,
    };
    const classAnswer = validateChoiceAnswer(
      answers[key],
      classQuestion,
      this.minConfidence,
    );
    const reuseQuestion: ScoreQuestion = {
      kind: "score",
      instructions: `How reusable is candidate ${key} beyond this attempt?`,
      levels: TRIAGE_REUSE_LEVELS,
    };
    const reuseAnswer = validateScoreAnswer(
      answers[`${key}-reuse`],
      reuseQuestion,
      this.minConfidence,
    );
    if (!classAnswer.ok || !reuseAnswer.ok) {
      return {
        ok: false,
        isShape: isShapeValidationFailure(classAnswer, reuseAnswer),
      };
    }
    // `lesson` and `status_noise` attach nothing by design; the chosen class
    // `policy_proposal`/`instruction` is the kernel's own answer, so the
    // threshold it gated is the consumer's.
    const chosenClass = classAnswer.choice;
    const flag =
      chosenClass === undefined ? undefined : FLAG_BY_CLASS[chosenClass];
    const score = reuseAnswer.value;
    return {
      ok: true,
      confidence: Math.min(classAnswer.confidence, reuseAnswer.confidence),
      ...(flag === undefined ? {} : { flag }),
      ...(score === undefined ? {} : { score }),
    };
  }
}

/**
 * The receipt facts of one batch's answer body: the model that answered, the
 * request id and the reported cost. An absent, negative or non-finite cost stays
 * undefined, never 0: the journal would otherwise record a real paid cost of
 * zero.
 */
function extractBatchMetadata(parsed: Record<string, unknown>): {
  model: string;
  requestId: string;
  costUsd: number | undefined;
} {
  const model = isValidIdOrModel(parsed.model) ? parsed.model : "";
  const requestId =
    parsed.id !== undefined && isValidIdOrModel(parsed.id)
      ? String(parsed.id)
      : "";
  const usage = isPlainObject(parsed.usage) ? parsed.usage : {};
  const costUsd =
    typeof usage.cost === "number" &&
    Number.isFinite(usage.cost) &&
    usage.cost >= 0
      ? usage.cost
      : undefined;
  return { model, requestId, costUsd };
}

/**
 * Whether a refused answer was refused for its shape rather than for the
 * confidence gate: a shape refusal is the body's fault, a gated answer is the
 * consumer's threshold doing its work.
 */
function isShapeValidationFailure(
  classAnswer: DecisionValidation,
  reuseAnswer: DecisionValidation,
): boolean {
  return (
    (classAnswer.ok === false && classAnswer.reason === "shape") ||
    (reuseAnswer.ok === false && reuseAnswer.reason === "shape")
  );
}

/** The question kinds a batch's answers actually asked. */
function askedQuestionKinds(
  sawChoice: boolean,
  sawScore: boolean,
): ReadonlyArray<"choice" | "score"> {
  return [
    ...(sawChoice ? (["choice"] as const) : []),
    ...(sawScore ? (["score"] as const) : []),
  ];
}

/**
 * Map a batch's question keys back to the candidate ids they stand for; a key
 * the batch did not declare is dropped, never guessed.
 */
function mapByCandidateId<T>(
  entries: ReadonlyArray<readonly [string, T]>,
  idsByKey: Readonly<Record<string, string>>,
): Record<string, T> {
  const byId: Record<string, T> = {};
  for (const [key, value] of entries) {
    const id = idsByKey[key];
    if (id !== undefined) {
      byId[id] = value;
    }
  }
  return byId;
}

function emptyValidation(
  questionKindsAsked: ReadonlyArray<"choice" | "score">,
  bodyUnusable: boolean,
): TriageValidation {
  return {
    flags: [],
    scores: [],
    model: "",
    requestId: "",
    costUsd: undefined,
    minConfidenceObserved: undefined,
    questionKindsAsked,
    bodyUnusable,
  };
}

/**
 * The questions of one batch request, derived from the exact state that is
 * sent: one `choice` and one `score` question per candidate key. The state's
 * key order is read back out of the serialized record the request carries.
 */
function buildTriageQuestions(
  stateJson: string,
): Record<
  string,
  | {
      type: "choice";
      instructions: string;
      criteria: Readonly<Record<string, string>>;
    }
  | { type: "score"; instructions: string; levels: readonly string[] }
> {
  const questions: Record<
    string,
    | {
        type: "choice";
        instructions: string;
        criteria: Readonly<Record<string, string>>;
      }
    | { type: "score"; instructions: string; levels: readonly string[] }
  > = {};
  let keys: string[] = [];
  try {
    const parsed: unknown = JSON.parse(stateJson);
    if (isPlainObject(parsed) && isPlainObject(parsed.claims)) {
      keys = Object.keys(parsed.claims);
    }
  } catch {
    // An unparsable state is a construction error; an empty question set
    // simply yields a shape failure at the provider without ever sending.
    keys = [];
  }
  for (const key of keys) {
    questions[key] = {
      type: "choice",
      instructions: `Classify candidate claim ${key}.`,
      criteria: { ...TRIAGE_CLASS_OPTIONS },
    };
    questions[`${key}-reuse`] = {
      type: "score",
      instructions: `How reusable is candidate ${key} beyond this attempt?`,
      levels: [...TRIAGE_REUSE_LEVELS],
    };
  }
  return questions;
}
