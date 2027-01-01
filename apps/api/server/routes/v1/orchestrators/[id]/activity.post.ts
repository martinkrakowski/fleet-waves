// POST /v1/orchestrators/:id/activity: record one bounded tool-call summary for
// an active session registered by the presenting token; nothing is persisted.
import { createError, setResponseStatus } from "h3";

import { readObjectBody, routeParam } from "../../../../wiring/http-input.js";
import { parseActivitySummary, record, withdraw } from "../../../../wiring/operator/activity-ring.js";
import { getOperatorComposition } from "../../../../wiring/operator/composition.js";
import {
  errorEnvelope,
  forbiddenEnvelope,
  newOperationId,
  notFoundEnvelope,
  refusedEnvelope,
  successEnvelope,
} from "../../../../wiring/operator/errors.js";
import { holdsScope, presentedToken } from "../../../../wiring/presented-token.js";

const SCOPE_REASON = "the presenting token lacks the orchestrate scope";
const NOT_OWNER_REASON = "this session was registered by another token";
const RETIRED_REASON = "this session is retired";
const MAX_ACTIVITY_BODY_BYTES = 4096;

type SessionSnapshot = Awaited<
  ReturnType<
    ReturnType<typeof getOperatorComposition>["listOrchestratorSessions"]["listOrchestratorSessions"]
  >
>["sessions"];

/** Refuse unless the snapshot holds an active session registered by the presented token. */
function sessionRefusal(
  operationId: string,
  sessions: SessionSnapshot,
  orchestratorId: string,
  tokenId: string,
) {
  const found = sessions.find((entry) => entry.session.orchestratorId === orchestratorId);
  if (found === undefined) {
    return notFoundEnvelope(operationId);
  }
  if (found.session.registeredByTokenId !== tokenId) {
    return forbiddenEnvelope(operationId, NOT_OWNER_REASON);
  }
  if (found.session.status !== "active") {
    return refusedEnvelope(operationId, RETIRED_REASON);
  }
  return undefined;
}

async function snapshotSessions(): Promise<SessionSnapshot> {
  const { sessions } = await getOperatorComposition().listOrchestratorSessions.listOrchestratorSessions({});
  return sessions;
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const orchestratorId = routeParam(event, "id");
    const token = presentedToken(event);
    if (!holdsScope(token, "orchestrate")) {
      const failure = forbiddenEnvelope(operationId, SCOPE_REASON);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    const initialRefusal = sessionRefusal(
      operationId,
      await snapshotSessions(),
      orchestratorId,
      token.tokenId,
    );
    if (initialRefusal !== undefined) {
      setResponseStatus(event, initialRefusal.statusCode);
      return initialRefusal.body;
    }
    const body = await readObjectBody(event, { keepNowIso: true, maxBytes: MAX_ACTIVITY_BODY_BYTES });
    const parsed = parseActivitySummary(body);
    if (!parsed.ok) {
      throw createError({ statusCode: 400, statusMessage: parsed.reason });
    }
    // Re-check after the body is read, so a retirement committed while it was in
    // flight refuses the summary; the record call below then runs without an await.
    const finalRefusal = sessionRefusal(
      operationId,
      await snapshotSessions(),
      orchestratorId,
      token.tokenId,
    );
    if (finalRefusal !== undefined) {
      setResponseStatus(event, finalRefusal.statusCode);
      return finalRefusal.body;
    }
    record(orchestratorId, parsed.summary);
    // A retirement commits first and drops the summaries afterwards. This read starts after the
    // record, so it sees the retirement, or the retirement drops the summary after this read.
    let kept = false;
    try {
      const refusal = sessionRefusal(operationId, await snapshotSessions(), orchestratorId, token.tokenId);
      if (refusal !== undefined) {
        setResponseStatus(event, refusal.statusCode);
        return refusal.body;
      }
      kept = true;
    } finally {
      if (!kept) {
        withdraw(orchestratorId, parsed.summary);
      }
    }
    return successEnvelope(operationId, { outcome: "recorded" });
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
