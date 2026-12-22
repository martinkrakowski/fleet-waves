// Lane CO17: one brief-author seat session per brief.
/**
 * Fact pack, one read-only seat session, `parseBriefAnswer`, `lintBrief`, then
 * only the dispatch text is frozen through `PrepareBriefPackagePort`. Every
 * failure is a typed refusal or an unknown outcome carrying ids and codes
 * only; the notes text is never passed on, written or returned. Pure
 * application code: no filesystem, no subprocess, no clock, no randomness.
 */

import { lintBrief, parseBriefAnswer } from '../../domain/brief-answer.js';
import type {
  AuthorBriefPort,
  AuthorBriefRefusalReason,
  AuthorBriefRequest,
  AuthorBriefResult,
} from '../ports/in/AuthorBriefPort.in-port.js';
import type { BuildFactPackFact, BuildFactPackPort, BuildFactPackRefusalReason } from '../ports/in/BuildFactPackPort.in-port.js';
import type { PrepareBriefPackagePort, PrepareBriefPackageRequest } from '../ports/in/PrepareBriefPackagePort.in-port.js';
import { BRIEF_AUTHOR_SESSION_UNAVAILABLE } from '../ports/out/BriefAuthoringPort.out-port.js';
import type { BriefAuthoringPort, BriefAuthorSessionRequest, BriefAuthorSessionResult } from '../ports/out/BriefAuthoringPort.out-port.js';

export interface AuthorBriefDependencies {
  readonly factPack: BuildFactPackPort;
  readonly briefAuthoring: BriefAuthoringPort;
  readonly prepareBriefPackage: PrepareBriefPackagePort;
}

const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;
const FACT_KINDS: ReadonlySet<string> = new Set(['file-list', 'file-range', 'matching-lines']);
const MAX_FACTS_COUNT = 1024;
const FACT_PACK_REFUSAL_REASONS: ReadonlySet<string> = new Set<BuildFactPackRefusalReason>([
  'invalid-request', 'fact-absent', 'fact-unreadable', 'fact-oversized', 'pack-too-large', 'secret-shaped',
]);
const SESSION_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set<string>(BRIEF_AUTHOR_SESSION_UNAVAILABLE);
const FREEZE_REASON_CLASSES: ReadonlySet<string> = new Set(['acceptance-spec-shell']);
const DETAIL_CODE_PATTERN = /^[a-z0-9-]+$/;

const INVALID_REQUEST: AuthorBriefResult = { outcome: 'refused', reason: 'invalid-request', detail: null };

const RETRY_INSTRUCTION = 'Begin your answer with the ===NOTES=== marker line and put no text before it.';

type SeatAttempt =
  | { readonly ok: true; readonly parsed: { dispatch: string; notes: string } }
  | { readonly ok: false; readonly result: AuthorBriefResult; readonly code: string; readonly retryable: boolean };

/** Attach the failed-attempt codes to a result that follows a retry. */
function withFailedAttempts(result: AuthorBriefResult, failedAttempts: readonly string[]): AuthorBriefResult {
  return { ...result, failedAttempts };
}

function refuse(reason: AuthorBriefRefusalReason, detail: string | null): AuthorBriefResult {
  return {
    outcome: 'refused',
    reason,
    detail: detail !== null && DETAIL_CODE_PATTERN.test(detail) ? detail : null,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

type PrepareInput = Omit<PrepareBriefPackageRequest, 'proseMarkdown'>;

/** The request fields, each read exactly once, so a getter cannot answer twice. */
interface Snapshot {
  readonly workOrderId: string;
  readonly laneId: string;
  readonly prepare: PrepareInput;
  readonly repositoryPath: string;
  readonly commit: string;
  readonly facts: readonly BuildFactPackFact[];
  readonly model: string;
  readonly variant: string | undefined;
  readonly agent: string | undefined;
  readonly checkoutPath: string;
  readonly briefsDir: string;
}

/** Snapshot and validate a runtime request; null when it is not a valid request. Throws only on a hostile getter. */
function snapshotRequest(request: unknown): Snapshot | null {
  if (!isPlainObject(request)) {
    return null;
  }
  const { workOrderId, laneId, prepare, factPack, seat, checkoutPath, briefsDir } = request;
  if (!isNonEmptyString(workOrderId) || !isNonEmptyString(laneId)
    || !isNonEmptyString(checkoutPath) || !isNonEmptyString(briefsDir)
    || !isPlainObject(prepare) || !isPlainObject(factPack) || !isPlainObject(seat)) {
    return null;
  }
  const { repositoryPath, commit, facts } = factPack;
  const { model, variant, agent } = seat;
  if (!isNonEmptyString(repositoryPath) || typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)
    || !Array.isArray(facts) || !isNonEmptyString(model) || !isOptionalString(variant) || !isOptionalString(agent)) {
    return null;
  }
  const factCount = facts.length;
  if (factCount > MAX_FACTS_COUNT) {
    return null;
  }
  const copied: BuildFactPackFact[] = [];
  for (let index = 0; index < factCount; index += 1) {
    if (!Object.hasOwn(facts, index)) {
      return null;
    }
    const fact: unknown = facts[index];
    if (!isPlainObject(fact)) {
      return null;
    }
    const kind = fact.kind;
    const label = fact.label;
    if (typeof kind !== 'string' || !FACT_KINDS.has(kind) || !isNonEmptyString(label)) {
      return null;
    }
    copied.push(fact as unknown as BuildFactPackFact);
  }
  if (prepare.workOrderId !== workOrderId || prepare.laneId !== laneId || prepare.baseCommit !== commit) {
    return null;
  }
  return {
    workOrderId, laneId, repositoryPath, commit, facts: copied, model, variant, agent, checkoutPath, briefsDir,
    prepare: prepare as unknown as PrepareInput,
  };
}

export class AuthorBriefUseCase implements AuthorBriefPort {
  private readonly factPack: BuildFactPackPort;
  private readonly briefAuthoring: BriefAuthoringPort;
  private readonly prepareBriefPackage: PrepareBriefPackagePort;

  public constructor(dependencies: AuthorBriefDependencies) {
    this.factPack = dependencies.factPack;
    this.briefAuthoring = dependencies.briefAuthoring;
    this.prepareBriefPackage = dependencies.prepareBriefPackage;
  }

  public async authorBrief(request: AuthorBriefRequest): Promise<AuthorBriefResult> {
    let snapshot: Snapshot | null;
    try {
      snapshot = snapshotRequest(request);
    } catch {
      return INVALID_REQUEST;
    }
    if (snapshot === null) {
      return INVALID_REQUEST;
    }
    return this.run(snapshot);
  }

  /** One seat session and its typed mapping; every failure carries its code and whether it alone permits a retry. */
  private async askSeat(
    seat: (r: BriefAuthorSessionRequest) => Promise<BriefAuthorSessionResult>,
    request: Snapshot,
    sessionKey: string,
    prompt: string,
    retry: boolean,
  ): Promise<SeatAttempt> {
    const { workOrderId, laneId, commit } = request;
    let session: unknown;
    try {
      session = await seat({
        sessionKey, workOrderId, laneId, baseCommit: commit,
        checkoutPath: request.checkoutPath, briefsDir: request.briefsDir,
        prompt, model: request.model,
        ...(request.variant !== undefined ? { variant: request.variant } : {}),
        ...(request.agent !== undefined ? { agent: request.agent } : {}),
        ...(retry ? { retry: true as const } : {}),
      });
    } catch {
      return { ok: false, result: { outcome: 'unknown', reason: 'seat-call-failed' }, code: 'seat-call-failed', retryable: false };
    }
    try {
      if (!isPlainObject(session)) {
        return { ok: false, result: { outcome: 'unknown', reason: 'seat-call-failed' }, code: 'seat-call-failed', retryable: false };
      }
      const outcome = session.outcome;
      if (outcome === 'unavailable') {
        const reason = session.reason;
        const detail = typeof reason === 'string' && SESSION_UNAVAILABLE_REASONS.has(reason) ? reason : null;
        const code = detail ?? 'session-failed';
        return { ok: false, result: refuse('seat-unavailable', detail), code, retryable: false };
      }
      if (outcome !== 'answered') {
        return { ok: false, result: { outcome: 'unknown', reason: 'seat-call-failed' }, code: 'seat-call-failed', retryable: false };
      }
      const returnedSessionKey: unknown = (session as { readonly sessionKey?: unknown }).sessionKey;
      if (returnedSessionKey !== undefined && returnedSessionKey !== sessionKey) {
        return { ok: false, result: refuse('seat-unavailable', 'session-failed'), code: 'session-failed', retryable: false };
      }
      const answer = session.answer;
      if (typeof answer !== 'string' || answer.trim().length === 0) {
        return { ok: false, result: refuse('seat-unavailable', 'session-empty'), code: 'session-empty', retryable: false };
      }
      const parsed = parseBriefAnswer(answer);
      if (!parsed.ok) {
        return parsed.reason === 'secret-shaped'
          ? { ok: false, result: refuse('secret-shaped', null), code: 'secret-shaped', retryable: false }
          : {
              ok: false,
              result: refuse('parse-violation', parsed.reason),
              code: parsed.reason,
              retryable: parsed.reason === 'text-before-notes-marker',
            };
      }
      return { ok: true, parsed: { dispatch: parsed.dispatch, notes: parsed.notes } };
    } catch {
      return { ok: false, result: { outcome: 'unknown', reason: 'seat-call-failed' }, code: 'seat-call-failed', retryable: false };
    }
  }

  private async run(request: Snapshot): Promise<AuthorBriefResult> {
    const { workOrderId, laneId, commit } = request;

    let pack: unknown;
    try {
      pack = await this.factPack.buildFactPack({
        laneId, repositoryPath: request.repositoryPath, commit, facts: request.facts,
      });
    } catch {
      return refuse('fact-pack-refused', 'invalid-request');
    }
    let prompt: string | null = null;
    try {
      if (!isPlainObject(pack)) {
        return refuse('fact-pack-refused', null);
      }
      if (pack.outcome === 'built') {
        const candidatePrompt = pack.prompt;
        if (!isNonEmptyString(candidatePrompt)) {
          return refuse('fact-pack-refused', null);
        }
        prompt = candidatePrompt;
      } else if (pack.outcome === 'refused') {
        const refusal = pack.refusal;
        const detail = isPlainObject(refusal) && typeof refusal.reason === 'string'
          && FACT_PACK_REFUSAL_REASONS.has(refusal.reason)
          ? refusal.reason
          : null;
        return refuse('fact-pack-refused', detail);
      } else {
        return refuse('fact-pack-refused', null);
      }
    } catch {
      return refuse('fact-pack-refused', null);
    }
    if (prompt === null) {
      return refuse('fact-pack-refused', null);
    }

    const sessionKey = `brief-author/${workOrderId}/${laneId}@${commit.slice(0, 12)}`;
    const authoring = this.briefAuthoring;
    if (authoring.authorBriefSession === undefined) {
      return refuse('seat-unavailable', 'session-not-supported');
    }
    const seat = authoring.authorBriefSession.bind(authoring);
    let attempt = await this.askSeat(seat, request, sessionKey, prompt, false);
    let failedAttempts: readonly string[] = [];
    if (!attempt.ok && attempt.retryable) {
      const first = attempt.code;
      const second = await this.askSeat(seat, request, `${sessionKey}/retry`, `${prompt}\n${RETRY_INSTRUCTION}`, true);
      failedAttempts = second.ok ? [first] : [first, second.code];
      attempt = second;
    }
    if (!attempt.ok) {
      return failedAttempts.length > 0 ? withFailedAttempts(attempt.result, failedAttempts) : attempt.result;
    }
    const parsed = attempt.parsed;
    const tag = (result: AuthorBriefResult): AuthorBriefResult =>
      failedAttempts.length > 0 ? withFailedAttempts(result, failedAttempts) : result;

    const lint = lintBrief(parsed.dispatch);
    if (!lint.ok) {
      return tag(refuse('lint-violation', lint.findings[0]?.rule ?? null));
    }

    // Only the dispatch text is frozen: the notes never leave `parsed`.
    let frozen: unknown;
    try {
      frozen = await this.prepareBriefPackage.prepareBriefPackage({ ...request.prepare, proseMarkdown: parsed.dispatch });
    } catch {
      return tag({ outcome: 'unknown', reason: 'session-outcome-unknown' });
    }
    try {
      if (!isPlainObject(frozen)) {
        return tag({ outcome: 'unknown', reason: 'session-outcome-unknown' });
      }
      if (frozen.outcome === 'prepared') {
        const prepared = frozen.prepared;
        if (!isPlainObject(prepared) || !isNonEmptyString(prepared.attemptId) || !isNonEmptyString(prepared.briefDigest)) {
          return tag({ outcome: 'unknown', reason: 'session-outcome-unknown' });
        }
        return tag({
          outcome: 'authored',
          attemptId: prepared.attemptId,
          briefDigest: prepared.briefDigest,
          sessionKey,
        });
      }
      if (frozen.outcome !== 'rejected') {
        return tag({ outcome: 'unknown', reason: 'session-outcome-unknown' });
      }
      const reasonClass = frozen.reasonClass;
      const detail = typeof reasonClass === 'string' && FREEZE_REASON_CLASSES.has(reasonClass)
        ? reasonClass
        : null;
      return tag(refuse('freeze-rejected', detail));
    } catch {
      return tag({ outcome: 'unknown', reason: 'session-outcome-unknown' });
    }
  }
}
