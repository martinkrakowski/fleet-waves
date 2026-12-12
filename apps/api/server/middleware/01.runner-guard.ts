// The runner guard runs after the setup guard and before `security.ts`. It owns the
// /runner path space: two disjoint credential classes (the static per-host runner
// credential on the pull class, the per-lease job token on the job class), no
// shared API bearer, no browser origin. Every refusal is fixed-body and no-store.
import { createHash, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import type { H3Event } from "h3";
import { defineEventHandler, getRequestHeader, setResponseHeader, setResponseStatus } from "h3";

import {
  RUNNER_ID_PATTERN,
  classifyRunnerPath,
  getJobTokenVerifierPort,
  getRunnerCredentialPort,
  jobIdOfRunnerPath,
  readBearerToken,
  type RunnerIdentity,
} from "../wiring/runner/runner-credentials.js";
import { getActiveApiToken } from "../wiring/token";

function refuse(event: H3Event, status: 401 | 403 | 404): { error: string } {
  setResponseStatus(event, status);
  setResponseHeader(event, "content-type", "application/json");
  setResponseHeader(event, "cache-control", "no-store");
  return { error: status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Not Found" };
}

/** Own data-property value of a plain object, or undefined for anything else (accessor, proxy, throw). */
function ownData(value: unknown, key: string): unknown {
  try {
    if (typeof value !== "object" || value === null || types.isProxy(value)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function digestOf(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Identity of a successful port result, or null for any refusal or unexpected shape. */
function strictIdentity(result: unknown): RunnerIdentity | null {
  if (ownData(result, "ok") !== true) {
    return null;
  }
  const identity = ownData(result, "identity");
  const runnerId = ownData(identity, "runnerId");
  const hostScope = ownData(identity, "hostScope");
  if (
    typeof runnerId !== "string" ||
    typeof hostScope !== "string" ||
    !RUNNER_ID_PATTERN.test(runnerId) ||
    !RUNNER_ID_PATTERN.test(hostScope)
  ) {
    return null;
  }
  return { runnerId, hostScope };
}

function authenticateRunner(token: string): RunnerIdentity | null {
  const port = getRunnerCredentialPort();
  if (port === null) {
    return null;
  }
  try {
    return strictIdentity(port.authenticate(token));
  } catch {
    return null;
  }
}

function matchesSharedBearer(token: string): boolean {
  const active = getActiveApiToken();
  if (active === null || active.length === 0) {
    return false;
  }
  return timingSafeEqual(digestOf(token), digestOf(active));
}

export default defineEventHandler((event) => {
  const rawPath = event.path || "/";
  const pathClass = classifyRunnerPath(rawPath);
  if (pathClass === "not-runner") {
    return undefined;
  }
  if (pathClass === "unknown") {
    return refuse(event, 404);
  }
  const origin = getRequestHeader(event, "origin");
  if (typeof origin === "string" ? origin.trim().length > 0 : origin !== undefined) {
    return refuse(event, 403);
  }
  const token = readBearerToken(getRequestHeader(event, "authorization"));
  if (token === null) {
    return refuse(event, 401);
  }

  if (pathClass === "pull") {
    // The shared API bearer is never a runner credential, even if its digest is listed.
    if (matchesSharedBearer(token)) {
      return refuse(event, 401);
    }
    const identity = authenticateRunner(token);
    if (identity === null) {
      return refuse(event, 401);
    }
    setResponseHeader(event, "cache-control", "no-store");
    event.context.runnerRoute = { kind: "pull", identity };
    return undefined;
  }

  // Job class: neither the shared API bearer nor a runner credential is valid here.
  if (matchesSharedBearer(token) || authenticateRunner(token) !== null) {
    return refuse(event, 403);
  }
  const verifier = getJobTokenVerifierPort();
  const jobId = jobIdOfRunnerPath(rawPath);
  if (verifier === null || jobId === null) {
    return refuse(event, 401);
  }
  let verified: unknown;
  try {
    verified = verifier.verify(token, jobId);
  } catch {
    return refuse(event, 401);
  }
  if (ownData(verified, "ok") !== true) {
    return refuse(event, 401);
  }
  setResponseHeader(event, "cache-control", "no-store");
  event.context.runnerRoute = { kind: "job" };
  return undefined;
});
