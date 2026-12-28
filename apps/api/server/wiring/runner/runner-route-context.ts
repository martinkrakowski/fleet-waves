// Glue between the runner guard's request context and the runner route handlers.
import type { H3Event } from "h3";
import { setResponseHeader, setResponseStatus } from "h3";

import type { RunnerIdentity } from "./runner-credentials.js";
import type { RouteAnswer } from "./runner-routes.js";

const BODIES = { 400: "Bad Request", 401: "Unauthorized", 404: "Not Found", 409: "Conflict", 413: "Payload Too Large", 503: "Service Unavailable" } as const;

type Route =
  | { readonly kind: "pull"; readonly identity: RunnerIdentity }
  | { readonly kind: "result"; readonly identity: RunnerIdentity }
  | { readonly kind: "job" };

/** The context the guard set for this request when it is of `kind`; null when the guard did not pass it. */
export function runnerRoute<K extends Route["kind"]>(event: H3Event, kind: K): Extract<Route, { kind: K }> | null {
  const route = (event.context as { runnerRoute?: Route }).runnerRoute;
  return route !== undefined && route.kind === kind ? (route as Extract<Route, { kind: K }>) : null;
}

export function refusal(event: H3Event, status: keyof typeof BODIES): { error: string } {
  setResponseStatus(event, status);
  setResponseHeader(event, "content-type", "application/json");
  setResponseHeader(event, "cache-control", "no-store");
  return { error: BODIES[status] };
}

export function answerRunner(event: H3Event, answer: RouteAnswer): string | { error: string } | null {
  setResponseHeader(event, "cache-control", "no-store");
  if (answer.status === 204) {
    setResponseStatus(event, 204);
    return null;
  }
  if (answer.status === 200) {
    setResponseStatus(event, 200);
    setResponseHeader(event, "content-type", answer.contentType);
    return answer.body;
  }
  return refusal(event, answer.status);
}
