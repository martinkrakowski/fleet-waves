// POST /v1/orchestrators/[id]/retire: the presenting token's own session only.
import { forget } from "../../../../wiring/operator/activity-ring.js";
import { ownedSessionRoute } from "../../../../wiring/owned-session-route.js";

export default ownedSessionRoute(async (composition, orchestratorId, presentedTokenId) => {
  const result = await composition.retireOrchestratorSession.retireOrchestratorSession({ orchestratorId }, presentedTokenId);
  if (result.outcome === "retired") {
    forget(orchestratorId);
  }
  return result;
});
