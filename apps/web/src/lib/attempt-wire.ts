/**
 * The web's strict reading of the attempt record the API serves (list rows
 * and the inspect read). Only recorded facts are carried; the recorded host,
 * host name and port are deliberately not parsed.
 */

export interface RecordedRunner {
  /** The recorded runner tool, verbatim ("opencode", "agy", or a later kind). */
  readonly kind: string;
  readonly agent: string | null;
  readonly model: string | null;
  readonly variant: string | null;
}

export interface RecordedUsage {
  readonly source: "opencode-db" | "unavailable";
  readonly readAtIso: string;
  readonly steps: number | null;
  readonly wallSeconds: number | null;
  readonly tokensInput: number | null;
  readonly tokensOutput: number | null;
  readonly costUsd: number | null;
  readonly model: string | null;
  readonly reason: string | null;
}

export interface RecordedArtifacts {
  readonly headCommit: string;
  readonly commitCount: number; // commitsSinceBase.length
  readonly notes: "present" | "missing";
}

export interface RecordedAttemptWire {
  readonly id: string;
  readonly workOrderId: string;
  readonly kind: "initial" | "fix";
  readonly fixNumber: number;
  readonly priorAttemptId: string | null;
  readonly state: string;
  readonly outcome: string | null;
  readonly sessionId: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly runner: RecordedRunner | null;
  readonly usage: RecordedUsage | null;
  readonly artifacts: RecordedArtifacts | null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseRecordedRunner(
  value: unknown,
): RecordedRunner | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.kind !== "string" || value.kind.length === 0) {
    return undefined;
  }
  for (const field of ["agent", "model", "variant"] as const) {
    const v = value[field];
    if (v !== undefined && v !== null && typeof v !== "string") {
      return undefined;
    }
  }
  return {
    kind: value.kind,
    agent: typeof value.agent === "string" ? value.agent : null,
    model: typeof value.model === "string" ? value.model : null,
    variant: typeof value.variant === "string" ? value.variant : null,
  };
}

function isUsageSource(value: unknown): value is RecordedUsage["source"] {
  return value === "opencode-db" || value === "unavailable";
}

/** True when the field is absent (undefined or null) or a finite number. */
function isOptionalFiniteNumber(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** True when the field is absent (undefined or null) or a string. */
function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

/** Reads an optional number, absent fields become null. */
function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/** Reads an optional string, absent fields become null. */
function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

const USAGE_NUMERIC_FIELDS = [
  "steps",
  "wallSeconds",
  "tokensInput",
  "tokensOutput",
  "costUsd",
] as const;

const USAGE_STRING_FIELDS = ["model", "reason"] as const;

export function parseRecordedUsage(
  value: unknown,
): RecordedUsage | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (!isUsageSource(value.source)) {
    return undefined;
  }
  if (typeof value.readAtIso !== "string") {
    return undefined;
  }
  if (
    !USAGE_NUMERIC_FIELDS.every((field) =>
      isOptionalFiniteNumber(value[field]),
    )
  ) {
    return undefined;
  }
  if (!USAGE_STRING_FIELDS.every((field) => isOptionalString(value[field]))) {
    return undefined;
  }
  return {
    source: value.source,
    readAtIso: value.readAtIso,
    steps: asNullableNumber(value.steps),
    wallSeconds: asNullableNumber(value.wallSeconds),
    tokensInput: asNullableNumber(value.tokensInput),
    tokensOutput: asNullableNumber(value.tokensOutput),
    costUsd: asNullableNumber(value.costUsd),
    model: asNullableString(value.model),
    reason: asNullableString(value.reason),
  };
}

export function parseRecordedArtifacts(
  value: unknown,
): RecordedArtifacts | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.headCommit !== "string" || value.headCommit.length === 0) {
    return undefined;
  }
  if (
    !Array.isArray(value.commitsSinceBase) ||
    !value.commitsSinceBase.every((commit) => typeof commit === "string")
  ) {
    return undefined;
  }
  if (value.notes !== "present" && value.notes !== "missing") {
    return undefined;
  }
  return {
    headCommit: value.headCommit,
    commitCount: value.commitsSinceBase.length,
    notes: value.notes,
  };
}

function isAttemptKind(value: unknown): value is RecordedAttemptWire["kind"] {
  return value === "initial" || value === "fix";
}

/** True only for a number that is an integer of at least zero. */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** True only for exactly null or a string; undefined is refused. */
function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

interface RecordedAttemptBaseFields {
  readonly id: string;
  readonly workOrderId: string;
  readonly kind: "initial" | "fix";
  readonly fixNumber: number;
  readonly priorAttemptId: string | null;
  readonly state: string;
  readonly outcome: string | null;
  readonly sessionId: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

/**
 * Validates the attempt's base fields in the wire's own order. Properties are
 * read once here for validation only; they are read again when the parsed
 * attempt is assembled, after the sub-records have been parsed, so that
 * getter-backed inputs see the same access ordering as before.
 */
function attemptBaseFieldsAreValid(value: Record<string, unknown>): boolean {
  if (typeof value.id !== "string") return false;
  if (typeof value.workOrderId !== "string") return false;
  if (typeof value.state !== "string") return false;
  if (typeof value.createdAtIso !== "string") return false;
  if (typeof value.updatedAtIso !== "string") return false;
  if (!isAttemptKind(value.kind)) return false;
  if (!isNonNegativeInteger(value.fixNumber)) return false;
  if (!isNullableString(value.priorAttemptId)) return false;
  if (!isNullableString(value.outcome)) return false;
  if (!isNullableString(value.sessionId)) return false;
  return true;
}

/**
 * Re-reads the validated base fields from the record. Called only after the
 * sub-records have been parsed, mirroring the original access ordering.
 */
function readAttemptBaseFields(
  value: Record<string, unknown>,
): RecordedAttemptBaseFields {
  return {
    id: value.id as string,
    workOrderId: value.workOrderId as string,
    state: value.state as string,
    createdAtIso: value.createdAtIso as string,
    updatedAtIso: value.updatedAtIso as string,
    kind: value.kind as RecordedAttemptWire["kind"],
    fixNumber: value.fixNumber as number,
    priorAttemptId: value.priorAttemptId as string | null,
    outcome: value.outcome as string | null,
    sessionId: value.sessionId as string | null,
  };
}

interface RecordedAttemptSubRecords {
  readonly runner: RecordedRunner | null;
  readonly usage: RecordedUsage | null;
  readonly artifacts: RecordedArtifacts | null;
}

function parseAttemptSubRecords(
  value: Record<string, unknown>,
): RecordedAttemptSubRecords | null {
  const runner = parseRecordedRunner(value.runner);
  if (runner === undefined) {
    return null;
  }
  const usage = parseRecordedUsage(value.usage);
  if (usage === undefined) {
    return null;
  }
  const artifacts = parseRecordedArtifacts(value.artifacts);
  if (artifacts === undefined) {
    return null;
  }
  return { runner, usage, artifacts };
}

export function parseRecordedAttempt(
  value: unknown,
): RecordedAttemptWire | null {
  if (!isRecord(value)) {
    return null;
  }
  if (!attemptBaseFieldsAreValid(value)) {
    return null;
  }
  const subRecords = parseAttemptSubRecords(value);
  if (subRecords === null) {
    return null;
  }
  return { ...readAttemptBaseFields(value), ...subRecords };
}

export function usageCost(
  usage: RecordedUsage | null,
): { steps: number; minutes: number; usd: number } | null {
  if (
    usage === null ||
    usage.source !== "opencode-db" ||
    typeof usage.steps !== "number" ||
    typeof usage.wallSeconds !== "number" ||
    typeof usage.costUsd !== "number"
  ) {
    return null;
  }
  return {
    steps: usage.steps,
    minutes: Math.round(usage.wallSeconds / 60),
    usd: usage.costUsd,
  };
}
