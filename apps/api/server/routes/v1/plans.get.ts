import type { H3Event } from "h3";
import { PLAN_PROJECT_ID_PATTERN } from "@fleet/work-execution";
import { isFleetApiRuntimeConfigured } from "../../wiring/runtime";
import { workComposition } from "../../wiring/work/composition";
import { errorEnvelope, newOperationId, successEnvelope } from "../../wiring/operator/errors";
import { readQueryRecord } from "../../wiring/http-input";

const QUERY_NAMES: ReadonlySet<string> = new Set(["projectId"]);

// The names as sent: the query parser and `readQueryRecord` drop some of them.
function hasUnknownQueryName(path: string): boolean {
  const start = path.indexOf("?");
  const query = start === -1 ? "" : path.slice(start + 1);
  return [...new URLSearchParams(query).keys()].some((name) => !QUERY_NAMES.has(name));
}

/**
 * GET /v1/plans: the read-only lane plans. `projectId` is the only accepted
 * query key; anything else is refused here before the repository is read. An
 * unconfigured runtime answers 501, never an empty list.
 */
export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    const query = readQueryRecord(event);
    const keys = Object.keys(query);
    if (hasUnknownQueryName(event.path) || keys.some((key) => !QUERY_NAMES.has(key))) {
      return successEnvelope(operationId, {
        outcome: "refused",
        code: "invalid-request",
        reason: "only projectId is accepted",
      });
    }
    const projectId = query.projectId;
    if (
      projectId !== undefined &&
      (typeof projectId !== "string" || !PLAN_PROJECT_ID_PATTERN.test(projectId))
    ) {
      return successEnvelope(operationId, {
        outcome: "refused",
        code: "invalid-request",
        reason: "projectId must be a valid project id",
      });
    }
    if (!isFleetApiRuntimeConfigured()) {
      // Without a configured store "no plans" would be a made-up answer.
      throw new Error("Not implemented: LanePlanRepository");
    }
    const plans = await workComposition().lanePlanReadOnlyRepo.listLanePlans(projectId);
    return successEnvelope(operationId, { outcome: "read", plans });
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
