import {
  postWriteOperation,
  type PostWriteOperationOptions,
  type PostWriteOperationResult,
} from "../web-session";

export const OWNER_ITEM_WITHDRAW_REASONS = ["no-longer-needed", "duplicate", "superseded"] as const;
export type OwnerItemWithdrawReason = (typeof OWNER_ITEM_WITHDRAW_REASONS)[number];

export type ResolveOwnerItemWebAction =
  | { readonly action: "done" }
  | { readonly action: "withdraw"; readonly reason: OwnerItemWithdrawReason };

export type BoardActionFailureCode =
  | "refused"
  | "not-found"
  | "forbidden"
  | "not-implemented"
  | "timeout"
  | "network"
  | "malformed"
  | "rate-limited"
  | "unavailable";

export type BoardActionOutcome =
  | { readonly ok: true; readonly outcome: "resolved" | "unchanged"; readonly revision: number }
  | { readonly ok: false; readonly code: BoardActionFailureCode; readonly reason: string };

/** The `ok: false` member of `BoardActionOutcome`, shared by every write helper. */
export type WriteActionFailure = Extract<BoardActionOutcome, { readonly ok: false }>;

export type ProxySender = (options: PostWriteOperationOptions) => Promise<PostWriteOperationResult>;

export type ResolvableOwnerItemKind = "secret" | "backup" | "other";

export interface OwnerItemConfirmBody {
  readonly does: string;
  readonly doesNot: string;
  readonly route: string;
}

const RESOLVABLE_KINDS: readonly string[] = ["secret", "backup", "other"];
const RESOLUTION_ROUTE = "live: POST /v1/owner-items/:id/resolution (operate scope, via web proxy)";
const TIMEOUT_PATTERN = /abort|timeout|timed out/i;
const NO_SESSION_PATTERN = /no web session/i;

export function isWithdrawReason(value: unknown): value is OwnerItemWithdrawReason {
  return typeof value === "string" && (OWNER_ITEM_WITHDRAW_REASONS as readonly string[]).includes(value);
}

export function canResolveOwnerItem(
  item: { readonly origin?: unknown; readonly kind?: unknown } | null | undefined,
): boolean {
  try {
    if (item === null || item === undefined) {
      return false;
    }
    const origin = item.origin;
    const kind = item.kind;
    return origin === "owner-item" && typeof kind === "string" && RESOLVABLE_KINDS.includes(kind);
  } catch {
    return false;
  }
}

export function resolveConfirmBody(
  kind: ResolvableOwnerItemKind,
  subject: string | null,
): OwnerItemConfirmBody {
  return {
    does: "records that you did " + kind + ": " + (subject ?? "owner item") + "; the item leaves Waiting",
    doesNot: "does not merge, create a secret or take a backup",
    route: RESOLUTION_ROUTE,
  };
}

export function withdrawConfirmBody(
  kind: ResolvableOwnerItemKind,
  subject: string | null,
  reason: OwnerItemWithdrawReason | string,
): OwnerItemConfirmBody {
  return {
    does:
      "withdraws " +
      kind +
      ": " +
      (subject ?? "owner item") +
      (isWithdrawReason(reason) ? " (" + reason + ")" : "") +
      "; the item leaves Waiting",
    doesNot: "does not merge, create a secret, take a backup, or resolve the underlying need",
    route: RESOLUTION_ROUTE,
  };
}

function refusal(code: BoardActionFailureCode, reason: string): WriteActionFailure {
  return { ok: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envelopeReason(body: unknown): string | null {
  if (!isRecord(body)) {
    return null;
  }
  const result = body.result;
  if (isRecord(result) && typeof result.reason === "string" && result.reason.length > 0) {
    return result.reason;
  }
  return null;
}

function thrownCode(error: unknown): "timeout" | "network" {
  try {
    if (isRecord(error) || error instanceof Error) {
      const name = (error as { readonly name?: unknown }).name;
      if (name === "AbortError" || name === "TimeoutError") {
        return "timeout";
      }
      const message = (error as { readonly message?: unknown }).message;
      if (typeof message === "string" && TIMEOUT_PATTERN.test(message)) {
        return "timeout";
      }
    }
  } catch {
    return "network";
  }
  return "network";
}

function mapSuccessBody(body: unknown): BoardActionOutcome {
  if (!isRecord(body) || typeof body.code !== "string") {
    return refusal("malformed", "the answer was not a recognised envelope");
  }
  if (body.code !== "OK") {
    return refusal("malformed", "the answer carried an unexpected code");
  }
  const result = body.result;
  if (!isRecord(result)) {
    return refusal("malformed", "the answer carried no result");
  }
  const { outcome, revision } = result;
  if (
    (outcome !== "resolved" && outcome !== "unchanged") ||
    typeof revision !== "number" ||
    !Number.isFinite(revision)
  ) {
    return refusal("malformed", "the answer result was not a recognised resolution");
  }
  return { ok: true, outcome, revision };
}

/**
 * Map one failed proxy result to the shared write failure outcome. The single
 * copy of the failure mapping: every write helper reuses this instead of
 * keeping its own status table.
 */
export function mapWriteFailure(
  result: Extract<PostWriteOperationResult, { ok: false }>,
): WriteActionFailure {
  const status = result.status;
  const reason = envelopeReason(result.body) ?? result.error;
  if (status === null) {
    if (NO_SESSION_PATTERN.test(result.error)) {
      return refusal("forbidden", result.error);
    }
    if (TIMEOUT_PATTERN.test(result.error)) {
      return refusal("timeout", result.error);
    }
    return refusal("network", result.error);
  }
  if (status === 401 || status === 403) {
    return refusal("forbidden", reason);
  }
  if (status === 404) {
    return refusal("not-found", reason);
  }
  if (status === 400 || status === 422) {
    return refusal("refused", reason);
  }
  if (status === 429) {
    return refusal("rate-limited", reason);
  }
  if (status === 501) {
    return refusal("not-implemented", reason);
  }
  if (status >= 500) {
    return refusal("unavailable", reason);
  }
  return refusal("malformed", reason);
}

/**
 * Build the failure outcome for a thrown send: a timeout stays a timeout and
 * everything else is a network failure. Both mean the write may have happened.
 */
export function thrownWriteFailure(error: unknown): WriteActionFailure {
  return thrownCode(error) === "timeout"
    ? refusal("timeout", "the request timed out")
    : refusal("network", "the request failed");
}

/** Codes whose failure leaves whether the write happened unknown. */
const UNCERTAIN_CODES: readonly BoardActionFailureCode[] = [
  "timeout",
  "network",
  "unavailable",
  "malformed",
];

/**
 * True only for the failure codes that mean the proxy may or may not have
 * recorded the write (a timeout, a network failure, an unavailable API or an
 * unreadable answer). Every other code is a refusal that sent nothing through.
 */
export function writeMayHaveHappened(code: BoardActionFailureCode): boolean {
  return UNCERTAIN_CODES.includes(code);
}

export interface BoardActionBanner {
  readonly tone: "ok" | "warn" | "danger";
  readonly text: string;
}

/**
 * The banner for one owner-item outcome. A failure that leaves the write
 * uncertain never claims that nothing was recorded.
 */
export function resolveOutcomeBanner(result: BoardActionOutcome): BoardActionBanner {
  if (result.ok) {
    return {
      tone: "ok",
      text:
        result.outcome === "resolved"
          ? "Recorded; the item leaves Waiting."
          : "Already resolved; nothing was changed.",
    };
  }
  if (writeMayHaveHappened(result.code)) {
    return {
      tone: "warn",
      text:
        "This may or may not have been recorded (" +
        result.code +
        "): " +
        result.reason +
        ". Reload the page and check before you try again.",
    };
  }
  return { tone: "danger", text: "Not recorded (" + result.code + "): " + result.reason };
}

/**
 * Resolve one owner item through the same-origin write proxy. Never throws and
 * never reports success before the typed envelope arrives.
 */
export async function resolveOwnerItemViaProxy(
  itemId: string,
  payload: ResolveOwnerItemWebAction,
  options?: { readonly sendProxy?: ProxySender; readonly timeoutMs?: number },
): Promise<BoardActionOutcome> {
  const trimmedId = typeof itemId === "string" ? itemId.trim() : "";
  if (trimmedId.length === 0) {
    return refusal("refused", "owner item id is required");
  }
  let action: ResolveOwnerItemWebAction;
  if (payload?.action === "withdraw") {
    if (!isWithdrawReason(payload.reason)) {
      return refusal("refused", "withdraw reason is required");
    }
    action = { action: "withdraw", reason: payload.reason };
  } else if (payload?.action === "done") {
    action = { action: "done" };
  } else {
    return refusal("refused", "owner item action is required");
  }

  const send: ProxySender = options?.sendProxy ?? postWriteOperation;
  let result: PostWriteOperationResult;
  try {
    result = await send({
      operationId: "resolveOwnerItem",
      params: { id: trimmedId },
      payload: action,
      timeoutMs: options?.timeoutMs,
    });
  } catch (error) {
    return thrownWriteFailure(error);
  }
  if (!isRecord(result)) {
    return refusal("malformed", "the proxy answer was not recognised");
  }
  if (result.ok === true) {
    return mapSuccessBody(result.body);
  }
  return mapWriteFailure(result);
}
