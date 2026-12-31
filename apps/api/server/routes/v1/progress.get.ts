import { createError, type H3Event } from "h3";
import { workComposition } from "../../wiring/work/composition";
import { errorEnvelope, newOperationId, successEnvelope } from "../../wiring/operator/errors";
import { readQueryRecord } from "../../wiring/http-input";

/**
 * The largest raw query this route parses, in bytes. The use case answers at
 * most 100 project ids of at most 128 characters, and every one of them is
 * carried as `projectIds=<id>`, so a request it can answer holds at most
 * 13,999 bytes of query; this bound sits above that. A longer query is
 * refused before anything is parsed, so the route never reads an unbounded
 * input.
 */
const MAX_RAW_QUERY_BYTES = 14 * 1024;

/** Keys the query parser drops before the use case can refuse them. */
const RESERVED_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

/** The raw query of the request, or an empty string when it carries none. */
function rawQueryOf(event: H3Event): string {
  const path = event.path;
  const start = path.indexOf("?");
  return start === -1 ? "" : path.slice(start + 1);
}

/**
 * Decode one raw query key name the way the query parser decodes it: `+`
 * becomes a space, a percent escape is decoded, and a malformed escape is
 * left as written.
 */
function decodeKeyName(raw: string): string {
  const spaced = raw.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

/**
 * True when the raw query names a key the query parser drops (`__proto__`,
 * `constructor`), which would otherwise turn into a valid empty query. The
 * names are read from the bounded raw query itself, so the query is never
 * parsed a second time.
 */
function namesReservedKey(rawQuery: string): boolean {
  for (const parameter of rawQuery.split("&")) {
    const separator = parameter.indexOf("=");
    const rawName = separator === -1 ? parameter : parameter.slice(0, separator);
    if (RESERVED_KEYS.includes(decodeKeyName(rawName))) {
      return true;
    }
  }
  return false;
}

/** `projectIds` is one query value or a repeated one; absent means every project. */
function projectIdsOf(query: Record<string, unknown>): readonly string[] {
  const value = query.projectIds;
  if (value === undefined) {
    return [];
  }
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value as readonly string[];
  }
  return value as unknown as readonly string[];
}

export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    const rawQuery = rawQueryOf(event);
    if (Buffer.byteLength(rawQuery, "utf8") > MAX_RAW_QUERY_BYTES) {
      const failure = errorEnvelope(
        operationId,
        createError({ statusCode: 413, statusMessage: "Query too large" }),
      );
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    const query = readQueryRecord(event);
    const request = {
      ...query,
      nowIso: new Date().toISOString(),
      projectIds: projectIdsOf(query),
    };
    if (namesReservedKey(rawQuery)) {
      // Restore an own reserved key the parser dropped so the use case refuses it.
      Object.defineProperty(request, "constructor", {
        value: "invalid",
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    const result = await workComposition().readFeatureProgress.readFeatureProgress(request);
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
