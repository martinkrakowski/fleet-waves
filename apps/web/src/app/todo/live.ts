/**
 * Server-side loader for the To-do page's live data layer.
 *
 * Reads `GET /v1/todo` once through the web API client. An unconfigured
 * boundary, a 501 answer or a missing reader shows the not-configured state;
 * every other failed or malformed read shows an error with its reason. The
 * page never shows sample rows, and an incomplete read stays listed with its
 * unread notice.
 */

import {
  createFleetWebApiClient,
  type FleetWebApiClient,
} from "../../lib/api-client";
import {
  MAX_ARRAY_LENGTH,
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../../lib/plain-snapshot";
import { TODO_PATH } from "../../lib/api/todo";
import { NOT_IMPLEMENTED_STATUS } from "../../lib/api/transport";
import { NOT_CONFIGURED_REASON } from "../attempt/live";
import type {
  OwnerTodoCounts,
  OwnerTodoEntry,
  OwnerTodoList,
  OwnerTodoSourceReading,
} from "./todo-wire";

export type TodoData =
  | { readonly view: "listed"; readonly list: OwnerTodoList }
  | { readonly view: "empty" }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured"; readonly reason: string };

const TODO_NOT_CONFIGURED_REASON =
  "api boundary is not configured or GET /v1/todo is not served";
const TODO_SHAPE_REASON =
  "api boundary returned an unexpected todo shape for /v1/todo";
const SOURCE_MAX_COUNT = 256;
const SOURCE_STRING_MAX_LENGTH = 2048;

const ENVELOPE_KEYS = ["operationId", "code", "result"] as const;
const RESULT_KEYS = [
  "schemaVersion",
  "readAtIso",
  "sources",
  "complete",
  "counts",
  "parksWithoutItem",
  "entries",
] as const;
const COUNT_KEYS = ["total", "gating", "yours", "clearsItself"] as const;
const SOURCE_KEYS = [
  "source",
  "repository",
  "readAtIso",
  "status",
  "reason",
] as const;

type EnvelopeRead =
  | { readonly ok: true; readonly list: OwnerTodoList }
  | { readonly ok: false; readonly reason: string };

function shapeError(): EnvelopeRead {
  return { ok: false, reason: TODO_SHAPE_REASON };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isBoundedNullableString(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" && value.length <= SOURCE_STRING_MAX_LENGTH)
  );
}

function readCounts(raw: unknown): OwnerTodoCounts | null {
  const counts = snapshotPlainRecord(raw, COUNT_KEYS);
  if (counts === null) return null;
  if (
    !isNonNegativeSafeInteger(counts.total) ||
    !isNonNegativeSafeInteger(counts.gating) ||
    !isNonNegativeSafeInteger(counts.yours) ||
    !isNonNegativeSafeInteger(counts.clearsItself)
  ) {
    return null;
  }
  return {
    total: counts.total,
    gating: counts.gating,
    yours: counts.yours,
    clearsItself: counts.clearsItself,
  };
}

function readSourceRow(raw: unknown): OwnerTodoSourceReading | null {
  const row = snapshotPlainRecord(raw, SOURCE_KEYS);
  if (row === null) return null;
  if (
    typeof row.source !== "string" ||
    row.source.length > SOURCE_STRING_MAX_LENGTH
  ) {
    return null;
  }
  if (row.status !== "read" && row.status !== "not-read") return null;
  if (!isBoundedNullableString(row.repository)) return null;
  if (!isBoundedNullableString(row.readAtIso)) return null;
  const rawReason = row.reason;
  let reason: string | null;
  if (rawReason === undefined || rawReason === null) {
    reason = null;
  } else if (
    typeof rawReason === "string" &&
    rawReason.length <= SOURCE_STRING_MAX_LENGTH
  ) {
    reason = rawReason;
  } else {
    return null;
  }
  return {
    source: row.source,
    repository: row.repository,
    readAtIso: row.readAtIso,
    status: row.status,
    reason,
  };
}

function readSources(raw: unknown): OwnerTodoSourceReading[] | null {
  const items = snapshotPlainArray(raw, SOURCE_MAX_COUNT);
  if (items === null) return null;
  const sources: OwnerTodoSourceReading[] = [];
  for (const item of items) {
    const row = readSourceRow(item);
    if (row === null) return null;
    sources.push(row);
  }
  return sources;
}

function readEnvelope(raw: unknown): EnvelopeRead {
  const envelope = snapshotPlainRecord(raw, ENVELOPE_KEYS);
  if (envelope === null) return shapeError();
  if (typeof envelope.code === "string" && envelope.code !== "OK") {
    return {
      ok: false,
      reason: `api boundary answered ${envelope.code} for ${TODO_PATH}`,
    };
  }
  if (
    typeof envelope.operationId !== "string" ||
    envelope.code !== "OK" ||
    envelope.result === undefined
  ) {
    return shapeError();
  }
  const result = snapshotPlainRecord(envelope.result, RESULT_KEYS);
  if (result === null) return shapeError();
  if (result.schemaVersion !== 1) return shapeError();
  if (typeof result.readAtIso !== "string") return shapeError();
  if (typeof result.complete !== "boolean") return shapeError();
  const counts = readCounts(result.counts);
  if (counts === null) return shapeError();
  const sources = readSources(result.sources);
  if (sources === null) return shapeError();
  const entries = snapshotPlainArray(result.entries, MAX_ARRAY_LENGTH);
  if (entries === null) return shapeError();
  const parksWithoutItem = result.parksWithoutItem;
  if (
    parksWithoutItem !== null &&
    !isNonNegativeSafeInteger(parksWithoutItem)
  ) {
    return shapeError();
  }
  return {
    ok: true,
    list: {
      schemaVersion: 1,
      readAtIso: result.readAtIso,
      sources,
      complete:
        result.complete &&
        sources.every((source) => source.status === "read"),
      counts,
      parksWithoutItem,
      entries: entries as readonly OwnerTodoEntry[],
    },
  };
}

function notConfigured(): TodoData {
  return { view: "not-configured", reason: TODO_NOT_CONFIGURED_REASON };
}

export async function loadTodoData(
  client: Pick<FleetWebApiClient, "fetchTodo"> = createFleetWebApiClient(),
): Promise<TodoData> {
  const fetchTodo = client.fetchTodo;
  if (fetchTodo === undefined) {
    return notConfigured();
  }
  const endpoint = await fetchTodo(null);
  if (endpoint.source === "fixture-fallback") {
    if (
      endpoint.fallbackReason === NOT_CONFIGURED_REASON ||
      endpoint.status === NOT_IMPLEMENTED_STATUS
    ) {
      return notConfigured();
    }
    return {
      view: "error",
      reason:
        endpoint.fallbackReason ?? "the api client gave no fallback reason",
    };
  }
  const parsed = readEnvelope(endpoint.data);
  if (!parsed.ok) {
    return { view: "error", reason: parsed.reason };
  }
  const list = parsed.list;
  if (
    list.entries.length === 0 &&
    list.complete &&
    !(list.parksWithoutItem !== null && list.parksWithoutItem > 0)
  ) {
    return { view: "empty" };
  }
  return { view: "listed", list };
}
