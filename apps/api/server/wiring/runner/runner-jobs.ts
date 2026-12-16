// Producer, status and cancel handler logic for /v1/runner-jobs as plain functions over decoded input.
// The runner and host scope of a job come only from the owner-placed registry entry resolved by the
// request's repository, never from the request body. Every refusal is a fixed status with a fixed body;
// nothing in a response echoes request content, ids or error text, and no handler throws.
import { decodeLaneDispatchArgs, type JsonObject, type LaneDispatchArgs } from "@fleet/hostd-protocol";

import { getLeaseStore, type LeaseSpec, type LeaseStore, type OutcomeRead, type RunnerTarget } from "./runner-leases.js";

const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_REGISTRY_ID_LENGTH = 128;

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
  resolveRunnerTarget(repository: string): RunnerTarget | null;
}

export interface RunnerJobDeps {
  readonly store?: LeaseStore;
  readonly registry?: RunnerRegistry;
  /** Reads the captured outcome of a job; defaults to the lease store's reader. */
  readonly readOutcome?: (jobId: string) => OutcomeRead;
}

let configuredRegistry: RunnerRegistry | null = null;

/** Replace the process registry (startup and tests); null leaves every repository unknown. */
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

function isRegistryId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_REGISTRY_ID_LENGTH && JOB_ID_PATTERN.test(value);
}

/** The registry entry for the repository, or null when it is absent, unreadable or malformed. */
function resolveTarget(repository: string, deps: RunnerJobDeps): RunnerTarget | null {
  try {
    const registry = deps.registry ?? configuredRegistry;
    if (registry === null) {
      return null;
    }
    const target: unknown = registry.resolveRunnerTarget(repository);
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
      ttlMs: args.timeoutSeconds * 1000,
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
        return refuse(409);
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
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return { state: "complete", outcome: parsed as JsonObject };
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
    // A job still waiting for its lease, or whose pending frames are full, is known but cannot take a cancel now.
    return store.outcomeOf(jobId).state === "pending" ? refuse(409) : refuse(404);
  } catch {
    return refuse(503);
  }
}
