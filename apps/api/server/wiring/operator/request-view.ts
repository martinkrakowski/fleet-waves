import type { OrchestratorRequestRecord } from "@fleet/operator-coordination";

/**
 * What the API sends of one stored orchestrator request: a new object built
 * from named fields only, never the record as it is stored.
 */
export function requestView(record: OrchestratorRequestRecord) {
  return {
    requestId: record.requestId,
    revision: record.revision,
    kind: record.kind,
    projectId: record.projectId,
    target: targetView(record.target),
    requestedBy: { via: record.requestedBy.via },
    createdAtIso: record.createdAtIso,
    expiresAtIso: record.expiresAtIso,
    updatedAtIso: record.updatedAtIso,
    state: record.state,
    claimCount: record.claimCount,
    deferredUntilIso: record.deferredUntilIso,
    reason: record.reason === null ? null : { reasonKind: record.reason.reasonKind },
    linked: linkedView(record.linked),
  };
}

function targetView(target: OrchestratorRequestRecord["target"]) {
  if ("attemptId" in target) {
    return { attemptId: target.attemptId };
  }
  if ("workOrderId" in target) {
    return { workOrderId: target.workOrderId };
  }
  return { runId: target.runId };
}

function linkedView(linked: OrchestratorRequestRecord["linked"]) {
  if (linked === null) {
    return null;
  }
  return "attemptId" in linked ? { attemptId: linked.attemptId } : { runId: linked.runId };
}
