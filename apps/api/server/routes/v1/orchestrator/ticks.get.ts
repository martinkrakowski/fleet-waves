import { defineEventHandler, getQuery, setResponseStatus } from "h3";
import { workComposition } from "../../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId } from "../../../wiring/work/errors";

const MAX_RAW_QUERY_BYTES = 1024;
const RESERVED_KEY_TOKENS: readonly string[] = ["__proto__", "constructor", "prototype"];
const PARAMETER_PATTERN = /([^=]+)=?(.*)/;

/**
 * Decode one raw query key name the way the query parser decodes it: `+`
 * becomes a space, a percent escape is decoded, and a malformed escape is
 * left as written. Decoding the name is enough to recognise a reserved key;
 * the values are decoded once, by the codec at the use-case boundary.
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
 * The key names of a raw query, as the parser sees them: the query is split
 * on `&` and the name of a parameter is the text before its first `=`.
 */
function rawQueryKeyNames(query: string): readonly string[] {
  return query.split("&").map((parameter) => {
    const matched = PARAMETER_PATTERN.exec(parameter);
    return matched === null ? "" : decodeKeyName(matched[1]);
  });
}

/**
 * Bound the raw query bytes and refuse reserved key names before parsing:
 * the query parser drops `__proto__` and `constructor`, so without this check
 * they would silently turn into a valid empty query. The names are decoded
 * here as well, because a percent-encoded name (`%5F%5Fproto%5F%5F`) is the
 * reserved name to the parser, which would drop it just the same. No value
 * decoding happens here; the single codec at the use-case boundary decodes
 * the surviving query.
 */
function rawQueryRefused(url: string | undefined): boolean {
  if (url === undefined) {
    return false;
  }
  const index = url.indexOf("?");
  if (index === -1) {
    return false;
  }
  const query = url.slice(index + 1);
  if (Buffer.byteLength(query, "utf8") > MAX_RAW_QUERY_BYTES) {
    return true;
  }
  if (RESERVED_KEY_TOKENS.some((token) => query.includes(token))) {
    return true;
  }
  return rawQueryKeyNames(query).some((name) => RESERVED_KEY_TOKENS.includes(name));
}

// GET /v1/orchestrator/ticks — read-only orchestrator tick journal view. No
// query lists the newest summaries; ?id=tick-<ULID> returns one tick with its
// redacted reasoning. An invalid query is 400 without echoing input, a missing
// tick is 404, and an absent journal or an ok read is 200. A read that passed
// over an unfinished journal line says `complete: false`, in the list, in the
// single tick and in the 404. There is no mutation route.
export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    if (rawQueryRefused(event.node.req.url)) {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    const result = await workComposition().readOrchestratorTicks.execute(getQuery(event));
    if (result.outcome === "unknown") {
      if (result.reason === "invalid-request") {
        setResponseStatus(event, 400);
        return envelope(operationId, "INVALID_REQUEST");
      }
      setResponseStatus(event, 503);
      return envelope(operationId, "STORE_UNAVAILABLE");
    }
    if (result.outcome === "not-found") {
      setResponseStatus(event, 404);
      return result.complete
        ? envelope(operationId, "NOT_FOUND")
        : envelope(operationId, "NOT_FOUND", result);
    }
    return envelope(operationId, "OK", result);
  } catch (error) {
    const mapping = mapWorkError(error);
    if (mapping) {
      setResponseStatus(event, mapping.status);
      return envelope(operationId, mapping.code);
    }
    setResponseStatus(event, 500);
    return envelope(operationId, "INTERNAL_ERROR");
  }
});
