import type { H3Event } from "h3";
import type { ListOwnerItemsRequest } from "@fleet/operator-coordination";
import { getOperatorComposition } from "../../../wiring/operator/composition.js";
import { errorEnvelope, newOperationId, successEnvelope } from "../../../wiring/operator/errors.js";
import { readQueryRecord } from "../../../wiring/http-input.js";
import { isFleetApiRuntimeConfigured } from "../../../wiring/runtime.js";

/**
 * GET /v1/owner-items: the read-only owner item list. The use case checks the
 * whole request: every query key reaches it and an unknown one is refused
 * there, except `nowIso`, which the shared query reader drops on every route.
 * The read-only composition never writes or quarantines a damaged store.
 */
export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    if (!isFleetApiRuntimeConfigured()) {
      throw new Error("Not implemented: OwnerItemRepository");
    }
    const query = readQueryRecord(event);
    const result = await getOperatorComposition().listOwnerItemsReadOnly.listOwnerItems(
      query as ListOwnerItemsRequest,
    );
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
