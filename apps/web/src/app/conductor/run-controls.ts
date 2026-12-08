import { postWriteOperation, type PostWriteOperationOptions } from "../../lib/web-session";
import type { StopMode } from "./map-schedule";

export const RUN_CONTROL_TIMEOUT_MS = 5000;

export type RunControlOutcome =
  | { readonly status: "ok"; readonly outcome: string }
  | { readonly status: "already-requested"; readonly runId: string; readonly mode: StopMode }
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "not-found"; readonly runId: string }
  | { readonly status: "busy"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string };

export type RunControlOptions = Pick<
  PostWriteOperationOptions,
  "storage" | "fetchImpl" | "timeoutMs"
>;

type PlainRecord = Readonly<Record<string, unknown>>;

const UNEXPECTED_SHAPE: RunControlOutcome = {
  status: "unavailable",
  reason: "unexpected response shape",
};

function asPlainRecord(value: unknown): PlainRecord | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
    return value as PlainRecord;
  } catch {
    return null;
  }
}

function readProperty(record: PlainRecord | null, key: string): unknown {
  if (record === null) {
    return undefined;
  }
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isStopMode(value: unknown): value is StopMode {
  return value === "graceful" || value === "force";
}

interface Envelope {
  readonly code: string;
  readonly result: PlainRecord | null;
}

function readEnvelope(body: unknown): Envelope | null {
  const record = asPlainRecord(body);
  const code = nonEmptyString(readProperty(record, "code"));
  if (code === null) {
    return null;
  }
  return { code, result: asPlainRecord(readProperty(record, "result")) };
}

function mapRefusalEnvelope(envelope: Envelope, runId: string | null): RunControlOutcome {
  const reason = nonEmptyString(readProperty(envelope.result, "reason"));
  switch (envelope.code) {
    case "BUSY":
      return { status: "busy", reason: reason ?? "busy" };
    case "NOT_FOUND":
      if (runId !== null) {
        return { status: "not-found", runId };
      }
      break;
    case "INVALID_REQUEST":
    case "CONFLICT":
      return { status: "refused", reason: reason ?? "refused" };
    default:
      break;
  }
  return {
    status: "unavailable",
    reason: reason ?? nonEmptyString(readProperty(envelope.result, "error")) ?? envelope.code,
  };
}

async function postRunControl(
  options: PostWriteOperationOptions,
  runId: string | null,
  mapOk: (result: PlainRecord | null) => RunControlOutcome,
): Promise<RunControlOutcome> {
  const response = await postWriteOperation(options);
  const envelope = readEnvelope(readProperty(response as unknown as PlainRecord, "body"));
  if (!response.ok) {
    if (envelope === null || envelope.code === "OK") {
      return { status: "unavailable", reason: response.error };
    }
    return mapRefusalEnvelope(envelope, runId);
  }
  if (envelope === null) {
    return UNEXPECTED_SHAPE;
  }
  if (envelope.code === "OK") {
    return mapOk(envelope.result);
  }
  return mapRefusalEnvelope(envelope, runId);
}

function transportOptions(options: RunControlOptions): Partial<PostWriteOperationOptions> {
  return {
    timeoutMs: options.timeoutMs ?? RUN_CONTROL_TIMEOUT_MS,
    ...(options.storage === undefined ? {} : { storage: options.storage }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  };
}

function mapHaltOk(result: PlainRecord | null): RunControlOutcome {
  const outcome = nonEmptyString(readProperty(result, "outcome"));
  if (readProperty(result, "halted") !== true || outcome === null) {
    return UNEXPECTED_SHAPE;
  }
  return { status: "ok", outcome };
}

function mapStopOk(
  result: PlainRecord | null,
  runId: string,
  mode: StopMode,
): RunControlOutcome {
  const outcome = readProperty(result, "outcome");
  const resultRunId = readProperty(result, "runId");
  const resultMode = readProperty(result, "mode");
  if (resultRunId !== runId || !isStopMode(resultMode)) {
    return UNEXPECTED_SHAPE;
  }
  if (outcome === "stop-recorded" && resultMode === mode) {
    return { status: "ok", outcome: "stop-recorded" };
  }
  if (
    outcome === "already-requested" &&
    (resultMode === mode || (mode === "graceful" && resultMode === "force"))
  ) {
    return { status: "already-requested", runId, mode: resultMode };
  }
  return UNEXPECTED_SHAPE;
}

export function submitConductorHalt(
  options: RunControlOptions = {},
): Promise<RunControlOutcome> {
  return postRunControl(
    {
      ...transportOptions(options),
      operationId: "conductorHalt",
      // POST /v1/runs/halt feeds the body (plus its own nowIso) straight into
      // ConductorHaltPort.set, which accepts exactly { halted, nowIso }: any
      // other key, and a body without halted, is refused as invalid-request.
      payload: { halted: true },
    },
    null,
    mapHaltOk,
  );
}

export function submitRunStop(
  runId: string,
  mode: StopMode,
  expectedRevision: number,
  options: RunControlOptions = {},
): Promise<RunControlOutcome> {
  return postRunControl(
    {
      ...transportOptions(options),
      operationId: "runStop",
      params: { runId },
      payload: { mode, expectedRevision },
    },
    runId,
    (result) => mapStopOk(result, runId, mode),
  );
}
