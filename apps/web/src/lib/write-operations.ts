/**
 * UI-T6b: the fixed write-operation map skeleton.
 *
 * The write proxy forwards only operations named in `WRITE_OPERATIONS`; there
 * is no path passthrough. The map starts empty (zero write operations enabled),
 * so every `POST /api/write` is refused with 403 until a consumer unit adds its
 * own entries. Every future entry must declare its HTTP method and the session
 * scope it requires; `orchestrate` and `hook` are never writable scopes here.
 */

export type WriteHttpMethod = "POST" | "PATCH";

export type WriteOperationScope = "message" | "operate" | "verdict";

export interface WriteOperationSpec {
  readonly id: string;
  readonly method: WriteHttpMethod;
  readonly scope: WriteOperationScope;
  readonly buildPath: (params: Readonly<Record<string, string>>) => string | null;
}

/**
 * Build the path builder for one attempt-scoped W5a operation. The only path
 * parameter is the attempt id; an absent or unsafe id yields null so the proxy
 * refuses the write.
 */
function attemptOperationPath(suffix: string) {
  return (params: Readonly<Record<string, string>>): string | null => {
    const attemptId = params["attemptId"];
    if (!isSafePathParam(attemptId)) {
      return null;
    }
    return `/v1/attempts/${attemptId}/${suffix}`;
  };
}

/**
 * Build the path builder for the finding-scoped W8b operation. The only path
 * parameter is the finding id; an absent or unsafe id yields null so the
 * proxy refuses the write.
 */
function findingOperationPath(suffix: string) {
  return (params: Readonly<Record<string, string>>): string | null => {
    const findingId = params["id"];
    if (!isSafePathParam(findingId)) {
      return null;
    }
    return `/v1/findings/${findingId}/${suffix}`;
  };
}

/**
 * Build the path builder for the project-scoped operation. The only path
 * parameter is the project id, percent-encoded as one segment; an absent or
 * unsafe id yields null so the proxy refuses the write.
 */
function projectOperationPath(suffix: string) {
  return (params: Readonly<Record<string, string>>): string | null => {
    const projectId = params["projectId"];
    if (!isSafeProjectId(projectId)) {
      return null;
    }
    return `/v1/projects/${encodeURIComponent(projectId)}/${suffix}`;
  };
}

/**
 * The production registry. `W5a` owns the three attempt actions and `W8b`
 * owns the finding-disposition action; the remaining consumer units (W5b,
 * W7b, TD7, WB13b, KA5) add their own entries later. There is no path
 * passthrough: only these ids are forwardable.
 */
export const WRITE_OPERATIONS: Readonly<Record<string, WriteOperationSpec>> = Object.freeze({
  reconcile: {
    id: "reconcile",
    method: "POST",
    scope: "operate",
    buildPath: attemptOperationPath("reconcile"),
  },
  stop: {
    id: "stop",
    method: "POST",
    scope: "operate",
    buildPath: attemptOperationPath("stop"),
  },
  collect: {
    id: "collect",
    method: "POST",
    scope: "operate",
    buildPath: attemptOperationPath("artifacts"),
  },
  recordFindingDisposition: {
    id: "recordFindingDisposition",
    method: "POST",
    scope: "operate",
    buildPath: findingOperationPath("disposition"),
  },
  acceptance: {
    id: "acceptance",
    method: "POST",
    scope: "operate",
    buildPath: attemptOperationPath("acceptance"),
  },
  conductorHalt: {
    id: "conductorHalt",
    method: "POST",
    scope: "operate",
    buildPath: () => "/v1/runs/halt",
  },
  runStop: {
    id: "runStop",
    method: "POST",
    scope: "operate",
    buildPath: (params) =>
      isSafePathParam(params["runId"]) ? `/v1/runs/${params["runId"]}/stop` : null,
  },
  resolveOwnerItem: {
    id: "resolveOwnerItem",
    method: "POST",
    scope: "operate",
    buildPath: (params) =>
      isSafePathParam(params["id"]) ? `/v1/owner-items/${params["id"]}/resolution` : null,
  },
  createApiToken: {
    id: "createApiToken",
    method: "POST",
    scope: "operate",
    buildPath: () => "/v1/tokens",
  },
  rotateApiToken: {
    id: "rotateApiToken",
    method: "POST",
    scope: "operate",
    buildPath: (params) =>
      isSafePathParam(params["id"]) ? `/v1/tokens/${params["id"]}/rotate` : null,
  },
  revokeApiToken: {
    id: "revokeApiToken",
    method: "POST",
    scope: "operate",
    buildPath: (params) =>
      isSafePathParam(params["id"]) ? `/v1/tokens/${params["id"]}/revoke` : null,
  },
  answerOwnerQuestion: {
    id: "answerOwnerQuestion",
    method: "POST",
    scope: "message",
    buildPath: (params) =>
      isSafePathParam(params["id"]) ? `/v1/questions/${params["id"]}/answers` : null,
  },
  probeProject: {
    id: "probeProject",
    method: "POST",
    scope: "operate",
    buildPath: projectOperationPath("probe"),
  },
  retireProject: {
    id: "retireProject",
    method: "POST",
    scope: "operate",
    buildPath: projectOperationPath("retire"),
  },
});

/** Keys that must never be looked up on a registry or params record. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const PATH_PARAM_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_PATH_PARAM_LENGTH = 128;

/**
 * A path parameter is safe when it is a string of 1..128 characters drawn from
 * `[A-Za-z0-9._-]` and is neither "." nor "..". This rejects "/", "\", "?",
 * "#", whitespace, control characters, and traversal segments.
 */
export function isSafePathParam(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  if (value.length < 1 || value.length > MAX_PATH_PARAM_LENGTH) {
    return false;
  }
  if (!PATH_PARAM_PATTERN.test(value)) {
    return false;
  }
  return value !== "." && value !== "..";
}

/**
 * A project id is free text of 1..128 characters that is sent percent-encoded.
 * "/", "\\", "?", "." and "..", control characters, blank values and unpaired
 * surrogates are refused. The API server cuts the path at a decoded "?".
 */
export function isSafeProjectId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_PATH_PARAM_LENGTH) {
    return false;
  }
  if (value.trim() === "" || value === "." || value === "..") {
    return false;
  }
  // \p{Cs} matches only unpaired surrogates under the "u" flag.
  return !/[/\\?\p{Cc}\p{Cs}]/u.test(value);
}

const PROJECT_TARGET_PATH_PATTERN = /^\/v1\/projects\/([^/]+)\/(?:probe|retire)$/;

/** True when `segment` is exactly the encoding of a safe project id. */
function isEncodedProjectId(segment: string): boolean {
  try {
    const projectId = decodeURIComponent(segment);
    return isSafeProjectId(projectId) && encodeURIComponent(projectId) === segment;
  } catch {
    return false;
  }
}

const TARGET_PATH_PATTERN = /^\/v1\/[A-Za-z0-9._/-]+$/;
const MAX_TARGET_PATH_LENGTH = 512;

/**
 * A target path is safe when it is a string of at most 512 characters matching
 * `/^\/v1\/[A-Za-z0-9._/-]+$/`, has no ".." anywhere, has no "." segment, no
 * empty segment (no "//" and no trailing "/"), and every "/"-delimited segment
 * after "/v1/" passes `isSafePathParam`. The project probe and retire paths are
 * the exception: their id segment must be the exact encoding of a safe project id.
 */
export function isSafeTargetPath(path: unknown): path is string {
  if (typeof path !== "string") {
    return false;
  }
  const project = PROJECT_TARGET_PATH_PATTERN.exec(path);
  if (project !== null) {
    return isEncodedProjectId(project[1]!);
  }
  if (path.length === 0 || path.length > MAX_TARGET_PATH_LENGTH) {
    return false;
  }
  if (!TARGET_PATH_PATTERN.test(path)) {
    return false;
  }
  if (path.includes("..")) {
    return false;
  }
  const segments = path.slice("/v1/".length).split("/");
  for (const segment of segments) {
    if (segment.length === 0) {
      // "//" in the middle or a trailing "/".
      return false;
    }
    if (!isSafePathParam(segment)) {
      // Includes the "." segment.
      return false;
    }
  }
  return true;
}

/**
 * Resolve a write operation by id against a registry (default: the production
 * map). Non-strings, empty strings, prototype-polluting ids, and ids the
 * registry does not own all resolve to null — the caller can never reach an
 * inherited property through this lookup.
 */
export function lookupWriteOperation(
  operationId: unknown,
  registry: Readonly<Record<string, WriteOperationSpec>> = WRITE_OPERATIONS,
): WriteOperationSpec | null {
  if (typeof operationId !== "string" || operationId.length === 0) {
    return null;
  }
  if (FORBIDDEN_KEYS.has(operationId)) {
    return null;
  }
  if (!Object.hasOwn(registry, operationId)) {
    return null;
  }
  const spec = registry[operationId];
  if (spec === null || typeof spec !== "object") {
    return null;
  }
  return spec;
}
