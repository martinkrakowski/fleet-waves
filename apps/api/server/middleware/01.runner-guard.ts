// The runner guard runs after the setup guard and before `security.ts`. It owns the
// /runner path space: two disjoint credential classes (the static per-host runner
// credential on the pull and result classes, the per-lease job token on the job class), no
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
  type RunnerPathClass,
} from "../wiring/runner/runner-credentials.js";
import { readBoundedRawBody } from "../wiring/http-input.js";
import { getLeaseStore } from "../wiring/runner/runner-leases.js";
import {
  checkRunnerAuthRateLimit,
  declaredBodyTooLarge,
  isRunnerTransportAllowed,
  RUNNER_JOB_BODY_MAX_BYTES,
  RUNNER_PULL_BODY_MAX_BYTES,
  recordRunnerAuthFailure,
  runnerKeyDigest,
  runnerSourceKey,
} from "../wiring/runner/runner-limits.js";
import { matchesServiceCredential } from "../wiring/service-caller";
import { getActiveApiToken } from "../wiring/token";

const REFUSAL_BODIES = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  413: "Payload Too Large",
  429: "Too Many Requests",
} as const;

function refuse(event: H3Event, status: 400 | 401 | 403 | 404 | 413 | 429): { error: string } {
  setResponseStatus(event, status);
  setResponseHeader(event, "content-type", "application/json");
  setResponseHeader(event, "cache-control", "no-store");
  return { error: REFUSAL_BODIES[status] };
}

function tooManyRequests(event: H3Event, retryAfterSeconds: number): { error: string } {
  setResponseHeader(event, "retry-after", retryAfterSeconds);
  return refuse(event, 429);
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

/** A well-formed refusal that is about the credential itself ("unknown"); everything else is a server fault. */
function definitiveRefusal(result: unknown): boolean {
  if (ownData(result, "ok") !== false) {
    return false;
  }
  const reason = ownData(result, "reason");
  return reason === "unknown";
}

type Credential = { kind: "identity"; identity: RunnerIdentity } | { kind: "refused" } | { kind: "fault" };

/** A well-formed refusal is "refused"; no port, a throwing port or a malformed result is a server "fault". */
function authenticateRunner(token: string): Credential {
  const port = getRunnerCredentialPort();
  if (port === null) {
    return { kind: "fault" };
  }
  try {
    const result = port.authenticate(token);
    const identity = strictIdentity(result);
    if (identity !== null) {
      return { kind: "identity", identity };
    }
    return definitiveRefusal(result) ? { kind: "refused" } : { kind: "fault" };
  } catch {
    return { kind: "fault" };
  }
}

/** The shared bearer and the service credential are for /v1 only. */
function isApiCredential(token: string): boolean {
  return matchesSharedBearer(token) || matchesServiceCredential(token);
}

function matchesSharedBearer(token: string): boolean {
  const active = getActiveApiToken();
  if (active === null || active.length === 0) {
    return false;
  }
  return timingSafeEqual(digestOf(token), digestOf(active));
}

/** Count a failed authentication; `recorded` refusals feed the limiter, server faults never do. */
function failed(
  event: H3Event,
  status: 401 | 403,
  keys: { source: string; credentialId?: string },
  recorded: boolean,
): { error: string } {
  if (recorded) {
    recordRunnerAuthFailure(keys);
  }
  return refuse(event, status);
}

/** Unmounted unless configured: the credential port, and for jobs the verifier or for results a durable store.
 *  Checked before any origin, transport, limiter or credential work. */
function unmounted(pathClass: RunnerPathClass): boolean {
  if (getRunnerCredentialPort() === null) {
    return true;
  }
  if (pathClass === "job") {
    return getJobTokenVerifierPort() === null;
  }
  if (pathClass === "result") {
    return !getLeaseStore().durable;
  }
  return false;
}

export default defineEventHandler(async (event) => {
  const rawPath = event.path || "/";
  const pathClass = classifyRunnerPath(rawPath);
  if (pathClass === "not-runner") {
    return undefined;
  }
  if (pathClass === "unknown" || unmounted(pathClass)) {
    return refuse(event, 404);
  }
  const origin = getRequestHeader(event, "origin");
  if (typeof origin === "string" ? origin.trim().length > 0 : origin !== undefined) {
    return refuse(event, 403);
  }
  // Order: transport, source budget, declared size, bearer, credential budget, verification, body.
  if (!isRunnerTransportAllowed(event).ok) {
    return refuse(event, 403);
  }
  const source = runnerSourceKey(event);
  const sourceBudget = checkRunnerAuthRateLimit({ source });
  if (!sourceBudget.allowed) {
    return tooManyRequests(event, sourceBudget.retryAfterSeconds);
  }
  const bodyCap = pathClass === "job" ? RUNNER_JOB_BODY_MAX_BYTES : RUNNER_PULL_BODY_MAX_BYTES;
  if (declaredBodyTooLarge(event, bodyCap)) {
    setResponseHeader(event, "connection", "close");
    return refuse(event, 413);
  }
  const token = readBearerToken(getRequestHeader(event, "authorization"));
  if (token === null) {
    return failed(event, 401, { source }, true);
  }
  const jobId = pathClass === "job" ? jobIdOfRunnerPath(rawPath) : null;
  // Pull: the credential key is a digest of the presented token. Job: source plus job id, so one
  // source's bad bearers cannot lock another source out of the same job.
  const credentialId = pathClass === "job" ? runnerKeyDigest("job", source, jobId ?? "") : runnerKeyDigest("pull", token);
  const keys = { source, credentialId };
  const credentialBudget = checkRunnerAuthRateLimit(keys);
  if (!credentialBudget.allowed) {
    return tooManyRequests(event, credentialBudget.retryAfterSeconds);
  }

  if (pathClass === "pull" || pathClass === "result") {
    // An API credential is never a runner credential, even if its digest is listed.
    if (isApiCredential(token)) {
      return failed(event, 401, keys, true);
    }
    const credential = authenticateRunner(token);
    if (credential.kind !== "identity") {
      return failed(event, 401, keys, credential.kind === "refused");
    }
    const bodyRefusal = await readRunnerBody(event, bodyCap);
    if (bodyRefusal !== null) {
      return bodyRefusal;
    }
    setResponseHeader(event, "cache-control", "no-store");
    event.context.runnerRoute = { kind: pathClass, identity: credential.identity };
    return undefined;
  }

  // Job class: neither an API credential nor a runner credential is valid here.
  if (isApiCredential(token) || authenticateRunner(token).kind === "identity") {
    return failed(event, 403, keys, true);
  }
  const verifier = getJobTokenVerifierPort();
  if (verifier === null || jobId === null) {
    return failed(event, 401, keys, false);
  }
  let verified: unknown;
  try {
    verified = verifier.verify(token, jobId);
  } catch {
    return failed(event, 401, keys, false);
  }
  const verdict = ownData(verified, "ok");
  if (verdict !== true) {
    return failed(event, 401, keys, definitiveRefusal(verified));
  }
  const bodyRefusal = await readRunnerBody(event, bodyCap);
  if (bodyRefusal !== null) {
    return bodyRefusal;
  }
  setResponseHeader(event, "cache-control", "no-store");
  event.context.runnerRoute = { kind: "job" };
  return undefined;
});

/** Read the (already authenticated) body under the cap; a refusal is fixed, no-store and never counted. */
async function readRunnerBody(event: H3Event, cap: number): Promise<{ error: string } | null> {
  try {
    await readBoundedRawBody(event, cap);
    return null;
  } catch (error) {
    const status = ownData(error, "statusCode");
    return status === 413 ? refuse(event, 413) : refuse(event, 400);
  }
}
