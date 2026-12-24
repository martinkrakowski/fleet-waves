import { defineEventHandler, setResponseStatus, type H3Event } from "h3";
import type { ListReaperFindingsResult } from "@fleet/work-execution";
import { workComposition } from "../../../wiring/work/composition";
import {
  envelope,
  mapWorkError,
  newOperationId,
} from "../../../wiring/work/errors";
import { readQueryRecord } from "../../../wiring/http-input";

// GET /v1/reaper/findings — the open reaper findings, bounded by ?limit=.
// Read-only: a rejected query is a client error, and an unreadable store is
// answered as listed with `store: "unreadable"` and a fixed reason code.

/** Keys the query parser drops before the use case can refuse them. */
const RESERVED_KEYS = ["__proto__", "constructor", "prototype"];

function hasReservedKey(event: H3Event): boolean {
  const query = event.path.slice(event.path.indexOf("?") + 1);
  const keys = new URLSearchParams(query);
  return RESERVED_KEYS.some((key) => keys.has(key));
}

/** The response as named fields, so a field added to the result is not sent unasked. */
function findingsView(result: ListReaperFindingsResult): object {
  if (result.outcome === "rejected") {
    return { outcome: result.outcome, reason: result.reason };
  }
  return {
    outcome: result.outcome,
    store: result.store,
    findings: result.findings.map((finding) => ({
      findingId: finding.findingId,
      kind: finding.kind,
      subject: finding.subject,
      action: finding.action,
      state: finding.state,
      sightings: finding.sightings,
      firstSightingIso: finding.firstSightingIso,
      lastSightingIso: finding.lastSightingIso,
      revision: finding.revision,
    })),
    total: result.total,
    truncated: result.truncated,
    ...(result.store === "unreadable" ? { reason: result.reason } : {}),
  };
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    if (hasReservedKey(event)) {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST", {
        outcome: "rejected",
        reason: "invalid-request",
      });
    }
    const result = await workComposition().listReaperFindings.execute(
      readQueryRecord(event),
    );
    if (result.outcome === "listed") {
      return envelope(operationId, "OK", findingsView(result));
    }
    setResponseStatus(event, 400);
    return envelope(operationId, "INVALID_REQUEST", findingsView(result));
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
