/**
 * WEBPROJ-1: web client helpers for probing and retiring a project through
 * the same-origin write proxy (`POST /v1/projects/:id/probe` and
 * `POST /v1/projects/:id/retire`, operate scope).
 *
 * A probe answer carries more fields than this helper returns, so the body is
 * read once with plain checks and only the fields of the typed outcome are
 * copied. The helper never throws and never reports an uncertain result as
 * success or as "nothing happened".
 */

import { postWriteOperation, type PostWriteOperationResult } from "../web-session";
import { isSafePathParam } from "../write-operations";
import {
  mapWriteFailure,
  thrownWriteFailure,
  writeMayHaveHappened,
  type ProxySender,
  type WriteActionFailure,
} from "./board-actions";

export type ProjectProbeWorst = "pass" | "unknown" | "fail";

/** The failure member shared by the project probe and retire helpers. */
export type ProjectActionFailure = Omit<WriteActionFailure, "code"> & {
  readonly code: WriteActionFailure["code"] | "busy";
  readonly happened: "no" | "unknown";
};

export type ProjectProbeOutcome =
  | {
      readonly ok: true;
      readonly outcome: "probed";
      readonly recorded: boolean;
      readonly worst: ProjectProbeWorst;
    }
  | ProjectActionFailure;

export type ProjectRetireOutcome =
  | { readonly ok: true; readonly outcome: "retired"; readonly revision: number }
  | ProjectActionFailure;

export interface ProjectActionConfirmBody {
  readonly does: string;
  readonly doesNot: string;
  readonly route: string;
}

export interface ProjectActionOptions {
  readonly sendProxy?: ProxySender;
  readonly timeoutMs?: number;
}

const PROBE_ROUTE = "live: POST /v1/projects/:id/probe (operate scope, via web proxy)";
const RETIRE_ROUTE = "live: POST /v1/projects/:id/retire (operate scope, via web proxy)";
const PROBE_TIMEOUT_MS = 120_000;
const MAX_PROBE_CHECKS = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function actionFailure(
  code: ProjectActionFailure["code"],
  reason: string,
  happened: "no" | "unknown",
): ProjectActionFailure {
  return { ok: false, code, reason, happened };
}

function mappedFailure(code: WriteActionFailure["code"], reason: string): ProjectActionFailure {
  return actionFailure(code, reason, writeMayHaveHappened(code) ? "unknown" : "no");
}

function malformedOutcome(reason: string): ProjectActionFailure {
  return actionFailure("malformed", reason, "unknown");
}

/** The confirmation body for the read-only project probe. */
export function probeConfirmBody(projectId: string): ProjectActionConfirmBody {
  return {
    does:
      "runs read-only checks on the hosts of project " +
      projectId +
      " and tries to store the receipt, which can be refused when the profile changes meanwhile",
    doesNot: "changes no file there",
    route: PROBE_ROUTE,
  };
}

/** The confirmation body for retiring a project profile. */
export function retireConfirmBody(projectId: string): ProjectActionConfirmBody {
  return {
    does: "new work orders for project " + projectId + " are refused from then on",
    doesNot: "deletes nothing, stops no running work, and no command brings a retired project back",
    route: RETIRE_ROUTE,
  };
}

function readProbeWorst(checks: unknown): ProjectProbeWorst | null {
  if (!Array.isArray(checks) || checks.length > MAX_PROBE_CHECKS) {
    return null;
  }
  let worst: ProjectProbeWorst = "pass";
  for (const check of checks) {
    if (!isRecord(check)) {
      return null;
    }
    const result = check["result"];
    if (result !== "pass" && result !== "unknown" && result !== "fail") {
      return null;
    }
    if (result === "fail") {
      worst = "fail";
    } else if (result === "unknown" && worst !== "fail") {
      worst = "unknown";
    }
  }
  return checks.length === 0 ? "unknown" : worst;
}

function mapProbeSuccessBody(body: unknown, projectId: string): ProjectProbeOutcome {
  if (!isRecord(body) || body["code"] !== "OK") {
    return malformedOutcome("the answer was not a recognised envelope");
  }
  const result = body["result"];
  if (!isRecord(result) || result["outcome"] !== "probed") {
    return malformedOutcome("the answer result was not a recognised probe record");
  }
  if (result["projectId"] !== projectId) {
    return malformedOutcome("the answer result did not match the requested project");
  }
  const recorded = result["recorded"];
  const report = result["report"];
  if (typeof recorded !== "boolean" || !isRecord(report)) {
    return malformedOutcome("the answer result was not a recognised probe record");
  }
  const worst = readProbeWorst(report["checks"]);
  if (worst === null) {
    return malformedOutcome("the answer report checks were not recognised");
  }
  return { ok: true, outcome: "probed", recorded, worst };
}

function mapRetireSuccessBody(body: unknown, projectId: string): ProjectRetireOutcome {
  if (!isRecord(body) || body["code"] !== "OK") {
    return malformedOutcome("the answer was not a recognised envelope");
  }
  const result = body["result"];
  if (!isRecord(result) || result["outcome"] !== "retired") {
    return malformedOutcome("the answer result was not a recognised retire record");
  }
  const profile = result["profile"];
  if (!isRecord(profile)) {
    return malformedOutcome("the answer result was not a recognised retire record");
  }
  if (profile["projectId"] !== projectId) {
    return malformedOutcome("the answer result did not match the requested project");
  }
  const revision = profile["revision"];
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
    return malformedOutcome("the answer result was not a recognised retire record");
  }
  return { ok: true, outcome: "retired", revision };
}

type FailedProxyResult = Extract<PostWriteOperationResult, { readonly ok: false }>;

function mapProbeFailure(result: FailedProxyResult): ProjectActionFailure {
  const status = result.status;
  const mapped = mapWriteFailure(result);
  if (status === 409 || status === 429) {
    return actionFailure("busy", mapped.reason, "no");
  }
  return mappedFailure(mapped.code, mapped.reason);
}

function mapRetireFailure(result: FailedProxyResult): ProjectActionFailure {
  const mapped = mapWriteFailure(result);
  return mappedFailure(mapped.code, mapped.reason);
}

function finishProbe(result: unknown, projectId: string): ProjectProbeOutcome {
  try {
    if (!isRecord(result)) {
      return malformedOutcome("the proxy answer was not recognised");
    }
    if (result["ok"] === true) {
      return mapProbeSuccessBody(result["body"], projectId);
    }
    return mapProbeFailure(result as unknown as FailedProxyResult);
  } catch {
    return malformedOutcome("the proxy answer was not recognised");
  }
}

function finishRetire(result: unknown, projectId: string): ProjectRetireOutcome {
  try {
    if (!isRecord(result)) {
      return malformedOutcome("the proxy answer was not recognised");
    }
    if (result["ok"] === true) {
      return mapRetireSuccessBody(result["body"], projectId);
    }
    return mapRetireFailure(result as unknown as FailedProxyResult);
  } catch {
    return malformedOutcome("the proxy answer was not recognised");
  }
}

/**
 * Probe one project through the same-origin write proxy. The probe runs
 * several remote commands, so it waits 120 seconds unless the caller names a
 * timeout. Never throws.
 */
export async function probeProjectViaProxy(
  projectId: string,
  options?: ProjectActionOptions,
): Promise<ProjectProbeOutcome> {
  if (!isSafePathParam(projectId)) {
    return actionFailure("refused", "project id must be a safe path parameter", "no");
  }
  const send: ProxySender = options?.sendProxy ?? postWriteOperation;
  let result: unknown;
  try {
    result = await send({
      operationId: "probeProject",
      params: { projectId },
      payload: {},
      timeoutMs: options?.timeoutMs ?? PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    return { ...thrownWriteFailure(error), happened: "unknown" };
  }
  return finishProbe(result, projectId);
}

/**
 * Retire one project profile through the same-origin write proxy, naming the
 * revision the caller read. Never throws.
 */
export async function retireProjectViaProxy(
  projectId: string,
  expectedRevision: number,
  options?: ProjectActionOptions,
): Promise<ProjectRetireOutcome> {
  if (!isSafePathParam(projectId)) {
    return actionFailure("refused", "project id must be a safe path parameter", "no");
  }
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return actionFailure(
      "refused",
      "the expected revision must be a non-negative integer",
      "no",
    );
  }
  const send: ProxySender = options?.sendProxy ?? postWriteOperation;
  let result: unknown;
  try {
    result = await send({
      operationId: "retireProject",
      params: { projectId },
      payload: { expectedRevision },
      timeoutMs: options?.timeoutMs,
    });
  } catch (error) {
    return { ...thrownWriteFailure(error), happened: "unknown" };
  }
  return finishRetire(result, projectId);
}
