// Runner credential class: two disjoint credentials guard the /runner path space.
// The static per-host runner credential is authenticated from a digest file and is
// valid only on the pull class; the per-lease job token is verified by a separate
// port (absent by default, so every job token is refused until one is configured).

export interface RunnerIdentity {
  readonly runnerId: string;
  readonly hostScope: string;
}

export type RunnerAuthRefusal = "unconfigured" | "missing" | "malformed" | "unknown" | "unavailable";

export type RunnerAuthResult =
  | { readonly ok: true; readonly identity: RunnerIdentity }
  | { readonly ok: false; readonly reason: RunnerAuthRefusal };

/** Implementations must not throw; the guard also treats a throw or unexpected shape as a refusal. */
export interface RunnerCredentialPort {
  authenticate(token: string): RunnerAuthResult;
  /** The runners that hold a credential now; none when that cannot be told. Without it no runner counts as holding one. */
  runnerIds?(): ReadonlySet<string>;
}

export type JobTokenAuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: RunnerAuthRefusal };

/** Implementations must not throw; the guard also treats a throw or unexpected shape as a refusal. */
export interface JobTokenVerifierPort {
  verify(token: string, jobId: string): JobTokenAuthResult;
}

export const RUNNER_PULL_PATH = "/runner/v1/leases";
export const RUNNER_RESULT_PATH = "/runner/v1/results";
export const RUNNER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const RUNNER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

const BEARER_PREFIX = "Bearer ";
const MAX_PATH_LENGTH = 2048;
function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}
const JOB_SEGMENT_PATTERN = /^[A-Za-z0-9._~:-]+$/;

let runnerCredentialPort: RunnerCredentialPort | null = null;
let jobTokenVerifierPort: JobTokenVerifierPort | null = null;

export function configureRunnerCredentialPort(port: RunnerCredentialPort | null): void {
  runnerCredentialPort = port;
}

export function getRunnerCredentialPort(): RunnerCredentialPort | null {
  return runnerCredentialPort;
}

export function configureJobTokenVerifierPort(port: JobTokenVerifierPort | null): void {
  jobTokenVerifierPort = port;
}

export function getJobTokenVerifierPort(): JobTokenVerifierPort | null {
  return jobTokenVerifierPort;
}

export type RunnerPathClass = "pull" | "result" | "job" | "unknown" | "not-runner";

function strippedPath(rawPath: string): string {
  const queryAt = rawPath.indexOf("?");
  return queryAt === -1 ? rawPath : rawPath.slice(0, queryAt);
}

/** Job id of a `/runner/v1/jobs/<jobId>/...` path, or null when the path is not a well-formed job path. */
export function jobIdOfRunnerPath(rawPath: unknown): string | null {
  if (typeof rawPath !== "string" || rawPath.length > MAX_PATH_LENGTH) {
    return null;
  }
  const segments = strippedPath(rawPath).split("/");
  // "", "runner", "v1", "jobs", <jobId>, <at least one more>
  if (
    segments.length < 6 ||
    segments[0] !== "" ||
    segments[1] !== "runner" ||
    segments[2] !== "v1" ||
    segments[3] !== "jobs"
  ) {
    return null;
  }
  if (!RUNNER_ID_PATTERN.test(segments[4] ?? "")) {
    return null;
  }
  for (let i = 4; i < segments.length; i++) {
    const segment = segments[i] ?? "";
    if (segment === "." || segment === ".." || !JOB_SEGMENT_PATTERN.test(segment)) {
      return null;
    }
  }
  return segments[4] ?? null;
}

/** Whether a path with one or more leading `/` characters sits inside the runner space. */
function isRunnerSpace(rawPath: string): boolean {
  let start = 0;
  while (rawPath.charCodeAt(start) === 47) {
    start += 1;
  }
  if (start === 0) {
    return false;
  }
  const tail = rawPath.slice(start, start + 7).toLowerCase();
  return tail === "runner" || tail.startsWith("runner/") || tail.startsWith("runner?");
}

/**
 * Classifies a raw request path. Anything beginning with one or more `/` characters
 * followed by `runner` belongs to the runner space; inside it only the exact pull
 * and result paths and well-formed job paths are known, everything else is "unknown".
 */
export function classifyRunnerPath(rawPath: unknown): RunnerPathClass {
  if (typeof rawPath !== "string" || !isRunnerSpace(rawPath)) {
    return "not-runner";
  }
  if (rawPath.length > MAX_PATH_LENGTH) {
    return "unknown";
  }
  const path = strippedPath(rawPath);
  if (hasControlChar(rawPath) || path.includes("%") || path.includes("\\")) {
    return "unknown";
  }
  if (path === RUNNER_PULL_PATH) {
    return "pull";
  }
  if (path === RUNNER_RESULT_PATH) {
    return "result";
  }
  return jobIdOfRunnerPath(path) === null ? "unknown" : "job";
}

/** The token of an exact `Bearer <token>` header, or null for anything else. */
export function readBearerToken(header: unknown): string | null {
  if (typeof header !== "string" || header.length > BEARER_PREFIX.length + 256) {
    return null;
  }
  if (!header.startsWith(BEARER_PREFIX)) {
    return null;
  }
  const token = header.slice(BEARER_PREFIX.length);
  return RUNNER_TOKEN_PATTERN.test(token) ? token : null;
}
