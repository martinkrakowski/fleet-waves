// Shared glue of the three /v1/runner-jobs route files: status, headers and fixed bodies. The route files
// check their scope themselves, and first that the runtime is configured: the security middleware lets every
// request through while it is not, so without that check a request would arrive unauthenticated; nothing here echoes any part of the request.
import type { H3Event } from "h3";
import { setResponseHeader, setResponseStatus } from "h3";

import { readObjectBody, routeParam } from "../http-input.js";
import type { RunnerJobAnswer } from "./runner-jobs.js";

const FIXED_BODIES = {
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  413: "Payload Too Large",
  429: "Too Many Requests",
  501: "Not Implemented",
  503: "Service Unavailable",
} as const;

export type RunnerJobRouteRefusal = keyof typeof FIXED_BODIES;

export type RunnerJobOutcome =
  | { readonly ok: true; readonly result: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly refusal: { readonly error: string } };

function setJsonHeaders(event: H3Event): void {
  setResponseHeader(event, "content-type", "application/json");
  setResponseHeader(event, "cache-control", "no-store");
}

/** A fixed refusal: status, json content type, no-store and a body that names only the status. */
export function refuseRunnerJob(event: H3Event, status: RunnerJobRouteRefusal): { error: string } {
  setResponseStatus(event, status);
  setJsonHeaders(event);
  return { error: FIXED_BODIES[status] };
}

/** Applies a handler's answer to the response: its status and the fixed headers; a refusal keeps its fixed body. */
export function applyRunnerJobAnswer(event: H3Event, answer: RunnerJobAnswer): RunnerJobOutcome {
  setResponseStatus(event, answer.status);
  setJsonHeaders(event);
  if (answer.status >= 400) {
    const error = answer.body.error;
    return { ok: false, refusal: { error: typeof error === "string" ? error : FIXED_BODIES[503] } };
  }
  return { ok: true, result: answer.body };
}

/** The request body as an object; a read failure is a fixed 413 or 400 status, never the error text. */
export async function readRunnerJobBody(
  event: H3Event,
): Promise<{ readonly body: Record<string, unknown> } | { readonly status: 400 | 413 }> {
  try {
    return { body: await readObjectBody(event, { keepNowIso: true }) };
  } catch (error) {
    const statusCode = typeof error === "object" && error !== null ? (error as { statusCode?: unknown }).statusCode : undefined;
    return { status: statusCode === 413 ? 413 : 400 };
  }
}

/** The jobId path parameter; null when it is absent or malformed (a fixed 400 for the caller). */
export function readRunnerJobId(event: H3Event): string | null {
  try {
    return routeParam(event, "jobId");
  } catch {
    return null;
  }
}
