// Handlers of the two /runner routes as plain functions over decoded input. The runner guard has
// already authenticated the request, so these only validate the body and act on the lease store.
// Every refusal is a fixed status; nothing in a response echoes request content.
import { decodeJobProtocolFrame, type JobProtocolFrame } from "@fleet/hostd-protocol";

import { RUNNER_ID_PATTERN, type RunnerIdentity } from "./runner-credentials.js";
import { getLeaseStore, readPullVerbs, type BatchFrame } from "./runner-leases.js";
import { getRunnerLivenessStore } from "./runner-liveness.js";

export const MAX_FRAME_LINES = 4096;

export type RouteAnswer =
  | { readonly status: 200; readonly body: string; readonly contentType: string }
  | { readonly status: 204 }
  | { readonly status: 400 | 401 | 409 | 413 };

const BAD: RouteAnswer = { status: 400 };

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** POST /runner/v1/leases: body is hostd's `{"v":1,"verbs":[...]}`; answers ndjson frames or 204. */
export function handlePull(identity: RunnerIdentity, raw: Buffer | undefined): RouteAnswer {
  if (raw === undefined || raw.byteLength === 0) {
    return BAD;
  }
  const verbs = readPullVerbs(parseJson(raw.toString("utf8")));
  if (verbs === null) {
    return BAD;
  }
  try {
    if (typeof identity === "object" && identity !== null && !Array.isArray(identity)) {
      const runnerId = identity.runnerId;
      if (typeof runnerId === "string" && RUNNER_ID_PATTERN.test(runnerId)) {
        getRunnerLivenessStore().record(runnerId);
      }
    }
  } catch {
    // an unreadable identity records nothing; the lease store refuses it below
  }
  const frames = getLeaseStore().take(identity, verbs);
  if (frames === null) {
    return { status: 204 };
  }
  return { status: 200, contentType: "application/x-ndjson", body: frames.map((frame) => `${JSON.stringify(frame)}\n`).join("") };
}

type RunnerFrame = Extract<JobProtocolFrame, { type: "log.chunk" | "artifact" | "lease.renew" }>;

function decodeLines(raw: Buffer | undefined, jobId: string): RunnerFrame[] | null {
  if (raw === undefined || raw.byteLength === 0) {
    return null;
  }
  const text = raw.toString("utf8");
  if (!text.endsWith("\n")) {
    return null;
  }
  const lines = text.slice(0, -1).split("\n");
  if (lines.length > MAX_FRAME_LINES) {
    return null;
  }
  const frames: RunnerFrame[] = [];
  for (const line of lines) {
    const decoded = decodeJobProtocolFrame(parseJson(line));
    if (!decoded.ok) {
      return null;
    }
    const frame = decoded.value;
    if ((frame.type !== "log.chunk" && frame.type !== "artifact" && frame.type !== "lease.renew") || frame.jobId !== jobId) {
      return null;
    }
    frames.push(frame);
  }
  return frames;
}

/**
 * POST /runner/v1/jobs/<jobId>/frames. All lines are decoded first; then the whole batch is checked and applied
 * atomically by the store, synchronously after the guard's awaited body read: the bearer must still be the lease's
 * current token, each frame's lease and epoch the current ones, and the sink charge must fit. Nothing is applied otherwise.
 */
export function handleFrames(jobId: string, bearer: string | null, raw: Buffer | undefined): RouteAnswer {
  const frames = decodeLines(raw, jobId);
  if (frames === null) {
    return BAD;
  }
  if (bearer === null) {
    return { status: 401 };
  }
  const batch: BatchFrame[] = frames.map((frame) =>
    frame.type === "lease.renew"
      ? { kind: "renew", frame }
      : {
          kind: "chunk",
          frame,
          chunk:
            frame.type === "artifact"
              ? { type: "artifact", name: frame.name, offset: frame.offset, final: frame.final, data: Buffer.from(frame.data.b64, "base64") }
              : { type: "log.chunk", name: frame.stream, offset: frame.offset, data: Buffer.from(frame.data.b64, "base64") },
        },
  );
  const result = getLeaseStore().applyBatch(jobId, bearer, batch);
  if (result === "unknown") {
    return { status: 401 };
  }
  if (result === "stale") {
    return { status: 409 };
  }
  if (result === "full") {
    return { status: 413 };
  }
  return { status: 200, contentType: "application/json", body: "{}" };
}
