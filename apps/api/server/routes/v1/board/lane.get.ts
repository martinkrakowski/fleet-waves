import type { H3Event } from "h3";
import type { ReadBoardLaneResult } from "@fleet/work-execution";
import { workComposition } from "../../../wiring/work/composition";
import {
  errorEnvelope,
  newOperationId,
  successEnvelope,
  type OperatorEnvelope,
} from "../../../wiring/operator/errors";
import { readQueryRecord } from "../../../wiring/http-input";

/** The lane read's own refused answer; its codes are the use case's. */
type RefusedLaneRead = Extract<ReadBoardLaneResult, { readonly outcome: "refused" }>;

/** One route answer: the status it carries and the envelope's three fields. */
interface LaneAnswer {
  readonly status: number;
  readonly body: OperatorEnvelope;
}

/**
 * The refusal codes the route answers. The four the caller can fix are a
 * client error; a stored board that cannot be derived is a fault of this
 * service, not of the request. The switch carries no default, so a new
 * refusal code does not compile unseen.
 */
function refusalAnswer(operationId: string, result: RefusedLaneRead): LaneAnswer {
  switch (result.code) {
    case "invalid-request":
    case "malformed-ref":
    case "short-label-ref":
    case "ambiguous-ref":
      return { status: 400, body: { operationId, code: "INVALID_REQUEST", result } };
    case "invalid-board":
      return { status: 500, body: { operationId, code: "INTERNAL_ERROR", result } };
  }
}

/**
 * The query's `nodeCap` as a number when it is a plain digit string; every
 * other value goes on unchanged, so the use case refuses it there.
 */
function nodeCapOf(query: Record<string, unknown>): Record<string, unknown> {
  const value = query.nodeCap;
  if (typeof value === "string" && /^\d{1,6}$/.test(value)) {
    return { nodeCap: Number(value) };
  }
  return {};
}

/**
 * GET /v1/board/lane: the read-only single-lane waits-for view — one lane
 * card, what it waits for and what it unblocks. The use case checks the whole
 * query record, so every other query key reaches it and is refused there; the
 * time is always the server's. The route writes nothing and calls no forge.
 *
 * Who sees what: the same as GET /v1/board. A token with the `read` scope
 * reads every project of the installation; the route holds no limit of its
 * own by project or organisation, and a `projectId` key is refused.
 */
export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    const query = readQueryRecord(event);
    const result = await workComposition().readBoardLane.execute({
      ...query,
      ...nodeCapOf(query),
      nowIso: new Date().toISOString(),
    });
    if (result.outcome === "read") {
      return successEnvelope(operationId, result);
    }
    if (result.outcome === "not-found") {
      setResponseStatus(event, 404);
      return { operationId, code: "NOT_FOUND", result };
    }
    const answer = refusalAnswer(operationId, result);
    setResponseStatus(event, answer.status);
    return answer.body;
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
