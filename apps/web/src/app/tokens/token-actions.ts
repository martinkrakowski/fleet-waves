import {
  postWriteOperation,
  type PostWriteOperationResult,
} from "../../lib/web-session";
import { isSafePathParam } from "../../lib/write-operations";
import {
  buildCreatePayload,
  parseOnceShown,
  parseRevoked,
} from "./tokens-view";

export interface TokenWriteRequest {
  readonly operationId: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly payload?: unknown;
}

export type TokenWriteSender = (
  request: TokenWriteRequest,
) => Promise<PostWriteOperationResult>;

export type TokenActionFailureCode =
  | "unauthenticated"
  | "forbidden"
  | "not-found"
  | "not-implemented"
  | "refused"
  | "unavailable"
  | "malformed";

export interface TokenActionFailure {
  readonly ok: false;
  readonly code: TokenActionFailureCode;
  readonly reason: string;
}

export interface OnceShownActionSuccess {
  readonly ok: true;
  readonly code: "ok";
  readonly id: string;
  readonly secret: string;
  readonly expiresAt: string;
}

export interface RevokedActionSuccess {
  readonly ok: true;
  readonly code: "ok";
  readonly id: string;
  readonly revokedAt: string;
}

export type TokenActionResult = TokenActionFailure | OnceShownActionSuccess | RevokedActionSuccess;

function failure(code: TokenActionFailureCode, reason: string): TokenActionFailure {
  return { ok: false, code, reason };
}

function safeReason(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 200) {
    return fallback;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      (codePoint < 0x20 ||
        (codePoint >= 0x7f && codePoint <= 0x9f) ||
        codePoint === 0x2028 ||
        codePoint === 0x2029)
    ) {
      return fallback;
    }
  }
  return value;
}

function mapFailure(answer: {
  readonly status?: unknown;
  readonly error?: unknown;
}): TokenActionFailure {
  const status = answer.status;
  if (status === null) {
    const reason = safeReason(answer.error, "the request failed");
    if (/no web session/i.test(reason)) {
      return failure("unauthenticated", reason);
    }
    return failure("unavailable", reason);
  }
  if (status === 401) {
    return failure("unauthenticated", safeReason(answer.error, "the web session is not authenticated"));
  }
  if (status === 403) {
    return failure("forbidden", safeReason(answer.error, "the request was refused"));
  }
  if (status === 404) {
    return failure("not-found", safeReason(answer.error, "the token was not found"));
  }
  if (status === 400 || status === 422) {
    return failure("refused", safeReason(answer.error, "the request was refused"));
  }
  if (status === 501) {
    return failure(
      "not-implemented",
      safeReason(answer.error, "the token route is not implemented"),
    );
  }
  if (status === 429 || (typeof status === "number" && status >= 500)) {
    return failure("unavailable", safeReason(answer.error, "the token service is unavailable"));
  }
  return failure("malformed", "the proxy answer was not recognised");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

async function sendForToken(
  send: TokenWriteSender,
  request: TokenWriteRequest,
): Promise<{
  readonly ok: true;
  readonly body: unknown;
} | TokenActionFailure> {
  let answer: unknown;
  try {
    answer = await send(request);
  } catch {
    return failure("unavailable", "the request failed");
  }
  if (!isRecord(answer)) {
    return failure("malformed", "the proxy answer was not recognised");
  }

  let accepted: unknown;
  let status: unknown;
  let error: unknown;
  try {
    accepted = answer["ok"];
    status = answer["status"];
    error = answer["error"];
  } catch {
    return failure("malformed", "the proxy answer was not recognised");
  }
  if (accepted !== true) {
    return mapFailure({ status, error });
  }
  if (
    typeof status !== "number" ||
    status < 200 ||
    status >= 300 ||
    !("body" in answer)
  ) {
    return failure("malformed", "the proxy answer was not recognised");
  }
  return { ok: true, body: answer["body"] };
}

export async function createApiToken(
  draft: unknown,
  send: TokenWriteSender = postWriteOperation,
): Promise<TokenActionResult> {
  const payload = buildCreatePayload(draft);
  if (payload === null) {
    return failure("refused", "the token draft is not valid");
  }
  const answer = await sendForToken(send, {
    operationId: "createApiToken",
    params: {},
    payload,
  });
  if (!answer.ok) {
    return answer;
  }
  const parsed = parseOnceShown(answer.body);
  if (parsed.outcome !== "ok") {
    return failure("malformed", "the proxy answer was not recognised");
  }
  return {
    ok: true,
    code: "ok",
    id: parsed.id,
    secret: parsed.secret,
    expiresAt: parsed.expiresAt,
  };
}

export async function rotateApiToken(
  id: unknown,
  send: TokenWriteSender = postWriteOperation,
): Promise<TokenActionResult> {
  if (!isSafePathParam(id)) {
    return failure("refused", "the token id is missing or unsafe");
  }
  const answer = await sendForToken(send, {
    operationId: "rotateApiToken",
    params: { id },
    payload: {},
  });
  if (!answer.ok) {
    return answer;
  }
  const parsed = parseOnceShown(answer.body);
  if (parsed.outcome !== "ok") {
    return failure("malformed", "the proxy answer was not recognised");
  }
  return {
    ok: true,
    code: "ok",
    id: parsed.id,
    secret: parsed.secret,
    expiresAt: parsed.expiresAt,
  };
}

export async function revokeApiToken(
  id: unknown,
  send: TokenWriteSender = postWriteOperation,
): Promise<TokenActionResult> {
  if (!isSafePathParam(id)) {
    return failure("refused", "the token id is missing or unsafe");
  }
  const answer = await sendForToken(send, {
    operationId: "revokeApiToken",
    params: { id },
    payload: {},
  });
  if (!answer.ok) {
    return answer;
  }
  const parsed = parseRevoked(answer.body);
  if (parsed.outcome !== "ok") {
    return failure("malformed", "the proxy answer was not recognised");
  }
  return {
    ok: true,
    code: "ok",
    id: parsed.id,
    revokedAt: parsed.revokedAt,
  };
}
