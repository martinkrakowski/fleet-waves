// A process-local ring of short tool-call summaries per orchestrator session.
// Nothing is written to disk and only the four closed fields are accepted.
import { isSecretShaped } from "@fleet/work-execution";

/** One short summary of a tool call; tool arguments and output are never accepted. */
export interface ActivitySummary {
  readonly toolName: string;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly atIso: string;
}

/** A typed refusal never throws and never echoes the input. */
export type ActivityParseResult =
  | { readonly ok: true; readonly summary: ActivitySummary }
  | { readonly ok: false; readonly reason: string };

const MAX_SUMMARIES_PER_SESSION = 100;
const MAX_SESSIONS = 64;
const MAX_TOOL_NAME_LENGTH = 128;
const MAX_DURATION_MS = 86_400_000;
const MIN_EXIT_CODE = -255;
const MAX_EXIT_CODE = 255;
const TOOL_NAME_RE = /^[A-Za-z0-9._:-]+$/;
// Exact-key check: no reserved name (`__proto__`, `constructor`, `prototype`) is a field.
const FIELDS = new Set(["toolName", "durationMs", "exitCode", "atIso"]);

const sessions = new Map<string, ActivitySummary[]>();

function refusal(reason: string): ActivityParseResult {
  return { ok: false, reason };
}

/** Canonical UTC ISO-8601: the exact output of `toISOString()` (milliseconds and `Z`). */
function isCanonicalIso(value: string): boolean {
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

function parseToolName(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_TOOL_NAME_LENGTH ||
    !TOOL_NAME_RE.test(value) ||
    isSecretShaped(value)
  ) {
    return null;
  }
  return value;
}

function parseDurationMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_DURATION_MS) {
    return null;
  }
  return value;
}

function parseExitCode(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_EXIT_CODE ||
    value > MAX_EXIT_CODE
  ) {
    return undefined;
  }
  return value;
}

/** True when the body owns exactly the four declared fields and no reserved or extra key. */
function hasExactFields(body: Record<string, unknown>): boolean {
  const keys = Object.keys(body);
  return keys.length === FIELDS.size && keys.every((key) => FIELDS.has(key));
}

/** Validate the closed four-key body; every refusal is a typed result. */
export function parseActivitySummary(body: Record<string, unknown>): ActivityParseResult {
  if (!hasExactFields(body)) {
    return refusal("activity body has an unexpected set of keys");
  }
  const toolName = parseToolName(body.toolName);
  if (toolName === null) {
    return refusal("activity toolName is invalid");
  }
  const durationMs = parseDurationMs(body.durationMs);
  if (durationMs === null) {
    return refusal("activity durationMs is invalid");
  }
  const exitCode = parseExitCode(body.exitCode);
  if (exitCode === undefined) {
    return refusal("activity exitCode is invalid");
  }
  if (typeof body.atIso !== "string" || !isCanonicalIso(body.atIso)) {
    return refusal("activity atIso is invalid");
  }
  return { ok: true, summary: { toolName, durationMs, exitCode, atIso: body.atIso } };
}

/** Append one validated summary; drop the oldest summary or session past the bounds. */
export function record(orchestratorId: string, summary: ActivitySummary): void {
  const existing = sessions.get(orchestratorId);
  if (existing !== undefined) {
    existing.push(summary);
    if (existing.length > MAX_SUMMARIES_PER_SESSION) {
      existing.splice(0, existing.length - MAX_SUMMARIES_PER_SESSION);
    }
    return;
  }
  if (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) {
      sessions.delete(oldest);
    }
  }
  sessions.set(orchestratorId, [summary]);
}

/** A copy of one session's summaries in recording order; an absent session has none. */
export function list(orchestratorId: string): readonly ActivitySummary[] {
  return [...(sessions.get(orchestratorId) ?? [])];
}

/** Drop every summary of one session; an unknown session is left alone. */
export function forget(orchestratorId: string): void {
  sessions.delete(orchestratorId);
}

/** Take back exactly this recorded summary object; equal summaries of other requests stay. */
export function withdraw(orchestratorId: string, summary: ActivitySummary): void {
  const remaining = (sessions.get(orchestratorId) ?? []).filter((entry) => entry !== summary);
  if (remaining.length === 0) {
    sessions.delete(orchestratorId);
  } else {
    sessions.set(orchestratorId, remaining);
  }
}

/** Test-only reset of the process-local ring. */
export function resetActivityRing(): void {
  sessions.clear();
}
