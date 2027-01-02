// GET /v1/attempts/:id/tail: chunked JSON lines of one attempt's journal and,
// when a port is composed, its session events. Bearer, Origin and scope checks
// are the security middleware's.
import { resolveLiveTailContent } from "@fleet/installation";
import { defineEventHandler, getQuery, setResponseStatus, type H3Event } from "h3";
import { routeParam } from "../../../../wiring/http-input";
import { presentedToken } from "../../../../wiring/presented-token";
import { isFleetApiRuntimeConfigured } from "../../../../wiring/runtime";
import { createAttemptTailReader } from "../../../../wiring/tail/attempt-tail";
import { hasTailStreamRoom, TailStream } from "../../../../wiring/tail/tail-stream";
import { workComposition, type WorkComposition } from "../../../../wiring/work/composition";
import {
  envelope,
  mapWorkError,
  newOperationId,
  NOT_IMPLEMENTED_CODE,
  NOT_IMPLEMENTED_STATUS,
  TOO_MANY_STREAMS_CODE,
  TOO_MANY_STREAMS_STATUS,
} from "../../../../wiring/work/errors";

function refuse(event: H3Event, status: number, code: string) {
  setResponseStatus(event, status);
  return envelope(newOperationId(), code);
}

function atStreamCap(tokenId: string): boolean {
  return !hasTailStreamRoom(tokenId);
}

/** One journal listing decides, before any byte, whether the attempt can be tailed. */
async function journalRefusal(event: H3Event, composition: WorkComposition, attemptId: string) {
  try {
    const result = await composition.listAttemptJournal.listAttemptJournal({ attemptId });
    return result.outcome === "not-found" ? refuse(event, 404, "NOT_FOUND") : null;
  } catch (error) {
    const mapping = mapWorkError(error);
    return mapping
      ? refuse(event, mapping.status, mapping.code)
      : refuse(event, 503, "STORE_UNAVAILABLE");
  }
}

function streamTail(
  event: H3Event,
  composition: WorkComposition,
  attemptId: string,
  ownerTokenId: string,
): Promise<void> {
  const res = event.node.res;
  const rawAfter = getQuery(event).after;
  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.flushHeaders();
  const read = createAttemptTailReader({
    loadAttempt: async () => {
      const result = await composition.inspectAttempt.execute({ attemptId });
      return result.outcome === "found" ? result.attempt : null;
    },
    listJournal: (request) => composition.listAttemptJournal.listAttemptJournal(request),
    ...(composition.laneSessionEvents ? { sessionEvents: composition.laneSessionEvents } : {}),
    contentPolicy: resolveLiveTailContent(composition.installation?.policy),
    onControl: (...line) => {
      const [control, reason] = line;
      if (stream.isOpen && !res.destroyed) {
        res.write(`${JSON.stringify({ control, reason })}\n`);
      }
    },
  });
  const stream = new TailStream({
    read,
    after: typeof rawAfter === "string" ? rawAfter : null,
    allowedSources: ["conductor", "runner"],
    ownerTokenId,
    sink: {
      write: (chunk) => res.write(chunk),
      end: () => {
        res.end();
      },
    },
    isLive: () => workComposition() === composition,
  });
  res.on("drain", () => stream.drain());
  return new Promise<void>((resolve) => {
    res.once("close", () => {
      stream.close();
      resolve();
    });
    stream.start();
  });
}

export default defineEventHandler(async (event) => {
  const attemptId = routeParam(event, "id");
  if (!isFleetApiRuntimeConfigured()) {
    return refuse(event, NOT_IMPLEMENTED_STATUS, NOT_IMPLEMENTED_CODE);
  }
  const { tokenId } = presentedToken(event);
  if (atStreamCap(tokenId)) {
    return refuse(event, TOO_MANY_STREAMS_STATUS, TOO_MANY_STREAMS_CODE);
  }
  const composition = workComposition();
  const refusal = await journalRefusal(event, composition, attemptId);
  if (refusal !== null) {
    return refusal;
  }
  // Other streams may have opened during the listing.
  if (atStreamCap(tokenId)) {
    return refuse(event, TOO_MANY_STREAMS_STATUS, TOO_MANY_STREAMS_CODE);
  }
  if (event.node.res.destroyed || event.node.req.destroyed) {
    if (!event.node.res.writableEnded) {
      event.node.res.end();
    }
    return;
  }
  return streamTail(event, composition, attemptId, tokenId);
});
