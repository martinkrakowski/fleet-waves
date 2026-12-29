// Producer, status and cancel handler logic for /v1/runner-jobs as plain functions over decoded input.
// The runner and host scope of a job come only from the owner-placed registry entry resolved by the
// request's repository, never from the request body. Every refusal is a fixed status with a fixed body;
// nothing in a response echoes request content, ids or error text, and no handler throws.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

import { decodeLaneDispatchArgs, decodeLaneDispatchResult, HOSTD_ERROR_CODES, type JsonObject, type LaneDispatchArgs } from "@fleet/hostd-protocol";

import { getLeaseStore, type LeaseSpec, type LeaseStore, type OutcomeRead, type RunnerTarget } from "./runner-leases.js";

const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_REGISTRY_ID_LENGTH = 128;
/** `lane.dispatch` starts a lane and answers; the lease covers that start, never the hours the lane then runs. */
export const START_LEASE_TTL_MS = 120_000;
/** A real start nobody took in this time is dropped, so none begins long after its submitter stopped waiting. */
export const START_MAX_QUEUE_AGE_MS = 60_000;
const MAX_REGISTRY_FILE_BYTES = 65536;
const MAX_REGISTRY_LINES = 256;
/**
 * The closed set of failure codes the hostd job loop can end a job with and so can write into a
 * captured outcome's `{ ok: false, code }` payload: the protocol's error codes plus the job loop's
 * own end codes (`JobEndCode` in apps/hostd/src/job-loop.ts, minus the success code `ok`). A code
 * outside this set is a malformed outcome: the status handler refuses it instead of reporting the
 * job complete.
 */
const FAILURE_CODES: ReadonlySet<string> = new Set([
  ...HOSTD_ERROR_CODES,
  "cancelled",
  "lease-stale",
  "lease-lost",
  "refused-verb",
  "audit-failed",
  "transport-failed",
]);

const REPOSITORY_NAME_PATTERN = /^[\x21-\x7e]+$/;
/**
 * The owner-placed registry file inside the state directory: one `<repository> <runnerId> <hostScope>` per line, at
 * most one line per repository and host scope. A repository whose lanes run on two hosts has two lines, and the host
 * scope of a line is the installation's name of that host.
 */
export const RUNNER_REGISTRY_FILE_NAME = "runner-registry";

const REFUSAL_BODIES = {
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  429: "Too Many Requests",
  503: "Service Unavailable",
} as const;

export type RunnerJobRefusalStatus = keyof typeof REFUSAL_BODIES;

export interface RunnerJobAnswer {
  readonly status: number;
  readonly headers: { readonly "content-type": "application/json"; readonly "cache-control": "no-store" };
  readonly body: Readonly<Record<string, unknown>>;
}

/** The owner-placed registry: which runner and host scope serve a repository. */
export interface RunnerRegistry {
  /** With a host name, only the runner of that host; without one, only a repository's single runner. */
  resolveRunnerTarget(repository: string, hostName?: string): RunnerTarget | null;
}

export interface RunnerJobDeps {
  readonly store?: LeaseStore;
  readonly registry?: RunnerRegistry;
  /** The host the job must run on. */
  readonly hostName?: string;
  /** When the attempt of the job was created, in milliseconds, as the conductor's records have it. */
  readonly createdAt?: number;
  /** Reads the captured outcome of a job; defaults to the lease store's reader. */
  readonly readOutcome?: (jobId: string) => OutcomeRead;
}

let configuredRegistry: RunnerRegistry | null = null;

/** Replace the process registry (startup and tests); null falls back to the owner-placed file registry. */
export function configureRunnerRegistry(registry: RunnerRegistry | null): void {
  configuredRegistry = registry;
}

export function resetRunnerRegistry(): void {
  configuredRegistry = null;
}

function answer(status: number, body: Readonly<Record<string, unknown>>): RunnerJobAnswer {
  return { status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body };
}

function refuse(status: RunnerJobRefusalStatus): RunnerJobAnswer {
  return answer(status, { error: REFUSAL_BODIES[status] });
}

/** A fixed refusal, for the callers that check a request before it reaches a handler here. */
export function refuseRunnerJobAnswer(status: RunnerJobRefusalStatus): RunnerJobAnswer {
  return refuse(status);
}

function isRegistryId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_REGISTRY_ID_LENGTH && JOB_ID_PATTERN.test(value);
}

function parseRegistryFile(bytes: Buffer): ReadonlyMap<string, readonly RunnerTarget[]> | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length > MAX_REGISTRY_LINES) {
    return null;
  }
  const entries = new Map<string, RunnerTarget[]>();
  for (const line of lines) {
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const fields = line.split(" ");
    if (fields.length !== 3) {
      return null;
    }
    const [repository, runnerId, hostScope] = fields as [string, string, string];
    if (
      repository.length > MAX_REGISTRY_ID_LENGTH ||
      !REPOSITORY_NAME_PATTERN.test(repository) ||
      !isRegistryId(runnerId) ||
      !isRegistryId(hostScope) ||
      entries.get(repository)?.some((target) => target.hostScope === hostScope) === true
    ) {
      return null;
    }
    entries.set(repository, [...(entries.get(repository) ?? []), { runnerId, hostScope }]);
  }
  return entries;
}

/**
 * Registry over one owner-placed file. The file is re-read on every lookup, so removing an entry takes
 * effect at once; a missing, unreadable, foreign-owned, group/world-accessible, oversized or malformed
 * file knows no repository.
 */
export function createRunnerRegistryFile(filePath: string): RunnerRegistry {
  return {
    resolveRunnerTarget(repository: string, hostName?: string): RunnerTarget | null {
      let fd: number | null = null;
      try {
        fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stats = fstatSync(fd);
        if (!stats.isFile() || stats.size > MAX_REGISTRY_FILE_BYTES || (stats.mode & 0o177) !== 0) {
          return null;
        }
        if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
          return null;
        }
        const buffer = Buffer.alloc(MAX_REGISTRY_FILE_BYTES + 1);
        let total = 0;
        while (total < buffer.length) {
          const read = readSync(fd, buffer, total, buffer.length - total, null);
          if (read === 0) {
            break;
          }
          total += read;
        }
        if (total > MAX_REGISTRY_FILE_BYTES) {
          return null;
        }
        const targets = parseRegistryFile(buffer.subarray(0, total))?.get(repository) ?? [];
        const fitting = hostName === undefined ? targets : targets.filter((target) => target.hostScope === hostName);
        return fitting.length === 1 ? (fitting[0] ?? null) : null;
      } catch {
        return null;
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // nothing to report: the result is already decided
          }
        }
      }
    },
  };
}

/** The default registry: the owner-placed file in the state directory, or none when no state directory is set. */
function defaultRegistry(): RunnerRegistry | null {
  const stateDir = process.env.FLEET_STATE_DIR?.trim();
  return stateDir === undefined || stateDir === "" || !stateDir.startsWith("/")
    ? null
    : createRunnerRegistryFile(join(stateDir, RUNNER_REGISTRY_FILE_NAME));
}

/** The registry entry for the repository, or null when it is absent, unreadable or malformed. */
function resolveTarget(repository: string, deps: RunnerJobDeps): RunnerTarget | null {
  try {
    const registry = deps.registry ?? configuredRegistry ?? defaultRegistry();
    if (registry === null) {
      return null;
    }
    const target: unknown = registry.resolveRunnerTarget(repository, deps.hostName);
    if (typeof target !== "object" || target === null) {
      return null;
    }
    const { runnerId, hostScope } = target as { runnerId?: unknown; hostScope?: unknown };
    return isRegistryId(runnerId) && isRegistryId(hostScope) ? { runnerId, hostScope } : null;
  } catch {
    return null;
  }
}

function jobFrameArgs(args: LaneDispatchArgs): JsonObject {
  return {
    repository: args.repository,
    worktree: args.worktree,
    briefRef: args.briefRef,
    attemptId: args.attemptId,
    jobId: args.jobId,
    leaseId: args.leaseId,
    epoch: args.epoch,
    seat: {
      model: args.seat.model,
      ...(args.seat.agent === undefined ? {} : { agent: args.seat.agent }),
      ...(args.seat.variant === undefined ? {} : { variant: args.seat.variant }),
    },
    timeoutSeconds: args.timeoutSeconds,
    baseCommit: args.baseCommit,
  };
}

function decodeArgs(rawBody: unknown): LaneDispatchArgs | null {
  try {
    const decoded = decodeLaneDispatchArgs(rawBody);
    return decoded.ok ? decoded.value : null;
  } catch {
    return null;
  }
}

/** POST /v1/runner-jobs: queue one lane dispatch for the runner the registry names for the repository. */
export function handleSubmitRunnerJob(rawBody: unknown, deps: RunnerJobDeps = {}): RunnerJobAnswer {
  try {
    const args = decodeArgs(rawBody);
    if (args === null) {
      return refuse(400);
    }
    const target = resolveTarget(args.repository, deps);
    if (target === null) {
      return refuse(404);
    }
    const spec: LeaseSpec = {
      jobId: args.jobId,
      leaseId: args.leaseId,
      epoch: args.epoch,
      ttlMs: START_LEASE_TTL_MS,
      ...(args.jobId.startsWith(`${args.attemptId}.p`) ? { maxQueueAgeMs: START_MAX_QUEUE_AGE_MS } : {}),
      ...(deps.createdAt === undefined ? {} : { createdAt: deps.createdAt }),
      trailing: [{ type: "job", verb: "lane.dispatch", args: jobFrameArgs(args) }],
    };
    const result = (deps.store ?? getLeaseStore()).enqueue(target, spec);
    if (result.ok === true) {
      return answer(202, { jobId: args.jobId, status: "queued" });
    }
    switch (result.reason) {
      case "invalid":
        return refuse(400);
      case "duplicate":
      case "stale-epoch":
      case "cancelled":
        return refuse(409);
      // Nothing was queued by this request, and unlike a 409 it says nothing about an earlier one.
      case "recovering":
      case "queue-full":
        return refuse(429);
      default:
        return refuse(503);
    }
  } catch {
    return refuse(503);
  }
}

type ReadState = { readonly state: "pending" | "too-large" | "absent" } | { readonly state: "complete"; readonly outcome: JsonObject };

/** The captured payload is `{ ok: true, result }` with a lane-dispatch result, or `{ ok: false, code }` with a code from the job loop's closed set; nothing else. */
function isOutcomePayload(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const keys = Object.keys(parsed).sort((a, b) => Number(a > b) - Number(a < b)).join(",");
  const { ok, result, code } = parsed as { ok?: unknown; result?: unknown; code?: unknown };
  if (ok === true) {
    return keys === "ok,result" && decodeLaneDispatchResult(result).ok;
  }
  return ok === false && keys === "code,ok" && typeof code === "string" && FAILURE_CODES.has(code);
}

/** A malformed or unreadable result is null, never a state. */
function readState(read: unknown): ReadState | null {
  if (typeof read !== "object" || read === null) {
    return null;
  }
  const state = (read as { state?: unknown }).state;
  if (state === "pending" || state === "too-large" || state === "absent") {
    return { state };
  }
  if (state !== "complete") {
    return null;
  }
  const bytes = (read as { bytes?: unknown }).bytes;
  if (!(bytes instanceof Uint8Array)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return isOutcomePayload(parsed) ? { state: "complete", outcome: parsed as JsonObject } : null;
  } catch {
    return null;
  }
}

/** GET /v1/runner-jobs/<jobId>: the job's state and, once captured, its outcome. */
export function handleGetRunnerJobStatus(jobId: string, deps: RunnerJobDeps = {}): RunnerJobAnswer {
  try {
    if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) {
      return refuse(400);
    }
    const read = (deps.readOutcome ?? ((id: string) => (deps.store ?? getLeaseStore()).outcomeOf(id)))(jobId);
    const state = readState(read);
    if (state === null) {
      return refuse(503);
    }
    if (state.state === "absent") {
      return refuse(404);
    }
    return answer(200, { jobId, state: state.state, outcome: state.state === "complete" ? state.outcome : null });
  } catch {
    return refuse(503);
  }
}

/** POST /v1/runner-jobs/<jobId>/cancel: queue a cancel frame for the job's next pull. */
export function handleCancelRunnerJob(jobId: string, deps: RunnerJobDeps = {}): RunnerJobAnswer {
  try {
    if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) {
      return refuse(400);
    }
    const store = deps.store ?? getLeaseStore();
    if (store.cancel(jobId, "operator")) {
      return answer(200, { jobId, status: "cancel-queued" });
    }
    // A cancel of a queued job succeeds above (the store drops it and remembers it). What is left
    // is a leased job whose pending frames are full (conflict) or a job that is not live: 404 like
    // an unknown one. An empty script succeeds exactly for a live lease (full or not) and changes nothing.
    return store.outcomeOf(jobId).state === "pending" && store.script(jobId, []) ? refuse(409) : refuse(404);
  } catch {
    return refuse(503);
  }
}
