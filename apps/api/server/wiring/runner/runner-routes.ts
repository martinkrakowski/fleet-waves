// Handlers of the two /runner routes as plain functions over decoded input. The runner guard has
// already authenticated the request, so these only validate the body and act on the lease store.
// Every refusal is a fixed status; nothing in a response echoes request content.
import { decodeJobProtocolFrame, type JobProtocolFrame } from "@fleet/hostd-protocol";

import type { RunnerIdentity } from "./runner-credentials.js";
import { getLeaseStore, readPullVerbs } from "./runner-leases.js";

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
 * POST /runner/v1/jobs/<jobId>/frames. All lines are decoded first; then, synchronously and after the
 * guard's awaited body read, every frame's lease is re-checked as live before any frame is applied.
 */
export function handleFrames(jobId: string, raw: Buffer | undefined): RouteAnswer {
  const frames = decodeLines(raw, jobId);
  if (frames === null) {
    return BAD;
  }
  const store = getLeaseStore();
  for (const frame of frames) {
    if (!store.isLive(frame.jobId, frame.leaseId, frame.epoch)) {
      return { status: 409 };
    }
  }
  for (const frame of frames) {
    if (frame.type === "lease.renew") {
      // The renewal frame, token included, goes only to the store.
      const result = store.renew(frame);
      if (result === "unknown") {
        return { status: 401 };
      }
      if (result === "stale") {
        return { status: 409 };
      }
      continue;
    }
    const data = Buffer.from(frame.data.b64, "base64");
    const name = frame.type === "artifact" ? frame.name : frame.stream;
    const result = store.append(frame.jobId, frame.leaseId, frame.epoch, { type: frame.type, name, offset: frame.offset, data });
    if (result === "full") {
      return { status: 413 };
    }
    if (result === "stale") {
      return { status: 409 };
    }
  }
  return { status: 200, contentType: "application/json", body: "{}" };
}
