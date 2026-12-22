import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobProtocolFrame } from "@fleet/hostd-protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuditLog } from "../../../../hostd/src/audit-log.js";
import { createLaneDispatchHandler, type LaneDispatchLaunchRequest } from "../../../../hostd/src/handlers/lane-dispatch.js";
import { MIN_TRANSPORT_QUEUE, handlerExecutor, runJobLoop } from "../../../../hostd/src/job-loop.js";
import { createProcessGroup } from "../../../../hostd/src/process-group.js";
import { createPullTransport, type HttpClient } from "../../../../hostd/src/pull-transport.js";
import {
  MAX_FRAMES_PER_PULL,
  MAX_QUEUED_JOBS,
  OUTCOME_ARTIFACT_NAME,
  LeaseStore,
  resetLeaseStore,
  type BatchFrame,
  type RunnerTarget,
} from "./runner-leases.js";
import {
  configureRunnerRegistry,
  handleCancelRunnerJob,
  handleGetRunnerJobStatus,
  handleSubmitRunnerJob,
  RUNNER_REGISTRY_FILE_NAME,
  resetRunnerRegistry,
  START_LEASE_TTL_MS,
  START_MAX_QUEUE_AGE_MS,
  type RunnerJobAnswer,
  type RunnerJobDeps,
  type RunnerRegistry,
} from "./runner-jobs.js";
import { handleFrames, handlePull } from "./runner-routes.js";

const TARGET: RunnerTarget = { runnerId: "runner-1", hostScope: "host-1" };
const registry: RunnerRegistry = { resolveRunnerTarget: (repository) => (repository === "org/repo" ? TARGET : null) };
const FIXED = {
  400: "Bad Request",
  404: "Not Found",
  409: "Conflict",
  429: "Too Many Requests",
  503: "Service Unavailable",
} as const;

let store: LeaseStore;
const deps = (over: Partial<RunnerJobDeps> = {}): RunnerJobDeps => ({ store, registry, ...over });

beforeEach(() => {
  vi.stubEnv("FLEET_STATE_DIR", "");
  store = resetLeaseStore();
  resetRunnerRegistry();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetRunnerRegistry();
});

const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  repository: "org/repo",
  worktree: "/work/a",
  briefRef: ".lane/brief.md",
  attemptId: "attempt-1",
  jobId: "job-1",
  leaseId: "lease-1",
  epoch: 1,
  seat: { model: "provider/model-1", agent: "lane" },
  timeoutSeconds: 600,
  baseCommit: "a".repeat(40),
  ...over,
});

function expectRefusal(result: RunnerJobAnswer, status: keyof typeof FIXED): void {
  expect(result.status).toBe(status);
  expect(result.body).toEqual({ error: FIXED[status] });
  expect(result.headers["cache-control"]).toBe("no-store");
  expect(result.headers["content-type"]).toBe("application/json");
}

function grantOf(frames: readonly JobProtocolFrame[] | null): Extract<JobProtocolFrame, { type: "lease.grant" }> {
  const grant = frames?.find((frame) => frame.type === "lease.grant");
  if (grant === undefined || grant.type !== "lease.grant") {
    throw new Error("no grant frame");
  }
  return grant;
}

const outcomeBatch = (jobId: string, leaseId: string, epoch: number, payload: unknown): BatchFrame[] => [
  {
    kind: "chunk",
    frame: { jobId, leaseId, epoch },
    chunk: { type: "artifact", name: OUTCOME_ARTIFACT_NAME, offset: 0, final: true, data: Buffer.from(JSON.stringify(payload)) },
  },
];

describe("runner jobs: submit", () => {
  it("body runner id is a 400", () => {
    const secret = "runner-evil-canary";
    for (const extra of [
      { runnerId: secret },
      { host: secret },
      { hostScope: secret },
      { argv: [secret] },
      { env: { KEY: secret } },
      { command: secret },
      { token: secret },
      { credential: secret },
    ]) {
      const result = handleSubmitRunnerJob(body(extra), deps());
      expectRefusal(result, 400);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    const getter = {};
    Object.defineProperty(getter, "repository", {
      enumerable: true,
      get() {
        throw new Error(secret);
      },
    });
    for (const bad of [null, undefined, "text", 7, [], [body()], getter, body({ epoch: 0 }), body({ jobId: "../x" })]) {
      const result = handleSubmitRunnerJob(bad, deps());
      expectRefusal(result, 400);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(store.take(TARGET)).toBeNull();

    const refusing = { enqueue: () => ({ ok: false, reason: "invalid" }) } as unknown as LeaseStore;
    expectRefusal(handleSubmitRunnerJob(body(), deps({ store: refusing })), 400);
  });

  it("unknown runner is 404", () => {
    expectRefusal(handleSubmitRunnerJob(body({ repository: "org/other" }), deps()), 404);
    expectRefusal(handleSubmitRunnerJob(body(), deps({ registry: { resolveRunnerTarget: () => null } })), 404);
    expectRefusal(
      handleSubmitRunnerJob(body(), deps({ registry: { resolveRunnerTarget: () => { throw new Error("org/repo secret"); } } })),
      404,
    );
    const malformed = (value: unknown): RunnerRegistry => ({ resolveRunnerTarget: () => value as RunnerTarget });
    for (const entry of [undefined, "runner-1", { runnerId: 5, hostScope: "host-1" }, { runnerId: "runner-1" }, { runnerId: "../x", hostScope: "h" }]) {
      expectRefusal(handleSubmitRunnerJob(body(), deps({ registry: malformed(entry) })), 404);
    }
    // No registry configured: every repository is unknown.
    expectRefusal(handleSubmitRunnerJob(body(), { store }), 404);
    expect(store.take(TARGET)).toBeNull();
  });

  it("queues the lane dispatch for the registry's runner and nobody else", () => {
    const result = handleSubmitRunnerJob(body({ seat: { model: "provider/model-1", agent: "lane", variant: "high" } }), deps());
    expect(result.status).toBe(202);
    expect(result.body).toEqual({ jobId: "job-1", status: "queued" });
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(store.take({ runnerId: "runner-2", hostScope: "host-1" })).toBeNull();
    expect(store.take({ runnerId: "runner-1", hostScope: "host-2" })).toBeNull();
    const frames = store.take(TARGET);
    expect(frames?.map((frame) => frame.type)).toEqual(["lease.grant", "job"]);
    const job = frames?.[1];
    expect(job).toMatchObject({ type: "job", verb: "lane.dispatch", jobId: "job-1", leaseId: "lease-1", epoch: 1 });
    expect(job?.type === "job" ? job.args : null).toEqual({
      repository: "org/repo",
      worktree: "/work/a",
      briefRef: ".lane/brief.md",
      attemptId: "attempt-1",
      jobId: "job-1",
      leaseId: "lease-1",
      epoch: 1,
      seat: { model: "provider/model-1", agent: "lane", variant: "high" },
      timeoutSeconds: 600,
      baseCommit: "a".repeat(40),
    });
  });

  it("uses the process registry when none is injected", () => {
    configureRunnerRegistry(registry);
    expect(handleSubmitRunnerJob(body(), { store }).status).toBe(202);
    expect(store.take(TARGET)).not.toBeNull();
  });

  it("reads the owner-placed registry file in the state directory by default", () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "runner-registry-")));
    try {
      vi.stubEnv("FLEET_STATE_DIR", stateDir);
      // No file: every repository is unknown.
      expectRefusal(handleSubmitRunnerJob(body(), { store }), 404);

      const file = join(stateDir, RUNNER_REGISTRY_FILE_NAME);
      writeFileSync(file, "# owner file\norg/repo runner-1 host-1\norg/other runner-2 host-2\n", { mode: 0o600 });
      expect(handleSubmitRunnerJob(body(), { store }).status).toBe(202);
      expect(store.take({ runnerId: "runner-2", hostScope: "host-2" })).toBeNull();
      expect(store.take(TARGET)).not.toBeNull();
      expectRefusal(handleSubmitRunnerJob(body({ repository: "org/unlisted", jobId: "job-2", leaseId: "lease-2" }), { store }), 404);

      // Group or world access, a malformed line, a duplicate repository or a bad id each make the whole file unusable.
      chmodSync(file, 0o644);
      expectRefusal(handleSubmitRunnerJob(body({ jobId: "job-3", leaseId: "lease-3" }), { store }), 404);
      for (const content of [
        "org/repo runner-1\n",
        "org/repo runner-1 host-1 extra\n",
        "org/repo runner-1 host-1\norg/repo runner-2 host-1\n",
        "org/repo ../x host-1\n",
        "org/repo runner-1 host-1\nbroken\n",
      ]) {
        writeFileSync(file, content, { mode: 0o600 });
        chmodSync(file, 0o600);
        expectRefusal(handleSubmitRunnerJob(body({ jobId: "job-4", leaseId: "lease-4" }), { store }), 404);
      }

      // A symlink is never followed.
      writeFileSync(join(stateDir, "real"), "org/repo runner-1 host-1\n", { mode: 0o600 });
      rmSync(file);
      symlinkSync(join(stateDir, "real"), file);
      expectRefusal(handleSubmitRunnerJob(body({ jobId: "job-5", leaseId: "lease-5" }), { store }), 404);
    } finally {
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("a repository on two hosts resolves to the runner of the named host, and to none without a name", () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "runner-registry-")));
    try {
      vi.stubEnv("FLEET_STATE_DIR", stateDir);
      writeFileSync(join(stateDir, RUNNER_REGISTRY_FILE_NAME), "org/repo runner-1 host-1\norg/repo runner-2 host-2\n", { mode: 0o600 });
      expectRefusal(handleSubmitRunnerJob(body(), { store }), 404);
      expectRefusal(handleSubmitRunnerJob(body(), { store, hostName: "host-3" }), 404);
      expect(handleSubmitRunnerJob(body(), { store, hostName: "host-2" }).status).toBe(202);
      expect(store.take(TARGET)).toBeNull();
      expect(store.take({ runnerId: "runner-2", hostScope: "host-2" })).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("a start has a short lease of its own and a short time in the queue; a shadow job waits longer", () => {
    let clock = 1_000_000;
    store = new LeaseStore({ now: () => clock });
    const submit = (jobId: string) => handleSubmitRunnerJob(body({ attemptId: "attempt-1", jobId, timeoutSeconds: 86_400 }), { store, registry }).status;
    expect(submit("attempt-1.p1")).toBe(202);
    const grant = store.take(TARGET)?.[0];
    expect(grant).toMatchObject({ type: "lease.grant", expiresAt: clock + START_LEASE_TTL_MS });
    expect([submit("attempt-1.p2"), submit("attempt-1.s1")]).toEqual([202, 202]);
    clock += START_MAX_QUEUE_AGE_MS;
    expect([store.outcomeOf("attempt-1.p2").state, store.outcomeOf("attempt-1.s1").state]).toEqual(["absent", "pending"]);
  });

  it("replayed epoch is 409 and duplicate job is 409", () => {
    expect(handleSubmitRunnerJob(body(), deps()).status).toBe(202);
    expectRefusal(handleSubmitRunnerJob(body(), deps()), 409);
    expect(store.take(TARGET)).not.toBeNull();
    expectRefusal(handleSubmitRunnerJob(body(), deps()), 409);
    expectRefusal(handleSubmitRunnerJob(body({ leaseId: "lease-2" }), deps()), 409);
    expect(handleSubmitRunnerJob(body({ leaseId: "lease-2", epoch: 2 }), deps()).status).toBe(202);
  });

  it("answers 409 for a cancelled job id", () => {
    expect(handleSubmitRunnerJob(body(), deps()).status).toBe(202);
    expect(handleCancelRunnerJob("job-1", deps()).status).toBe(200);
    expectRefusal(handleSubmitRunnerJob(body(), deps()), 409);
    expectRefusal(handleSubmitRunnerJob(body({ leaseId: "lease-2", epoch: 2 }), deps()), 409);
    expect(store.take(TARGET)).toBeNull();
    expect(handleSubmitRunnerJob(body({ jobId: "job-2" }), deps()).status).toBe(202);
  });

  it("queue full is 429", () => {
    for (let index = 0; index < MAX_QUEUED_JOBS; index += 1) {
      expect(handleSubmitRunnerJob(body({ jobId: `job-${index}` }), deps()).status).toBe(202);
    }
    expectRefusal(handleSubmitRunnerJob(body({ jobId: "job-overflow" }), deps()), 429);
  });

  it("a lease store that throws or answers an unknown reason refuses", () => {
    const throwing = { enqueue: () => { throw new Error("boom"); } } as unknown as LeaseStore;
    expectRefusal(handleSubmitRunnerJob(body(), deps({ store: throwing })), 503);
    const odd = { enqueue: () => ({ ok: false, reason: "something-new" }) } as unknown as LeaseStore;
    expectRefusal(handleSubmitRunnerJob(body(), deps({ store: odd })), 503);
  });
});

describe("runner jobs: status", () => {
  it("outcome is readable through status after release", () => {
    handleSubmitRunnerJob(body(), deps());
    const queued = handleGetRunnerJobStatus("job-1", deps());
    expect(queued.status).toBe(200);
    expect(queued.body).toEqual({ jobId: "job-1", state: "pending", outcome: null });
    expect(queued.headers["cache-control"]).toBe("no-store");

    const grant = grantOf(store.take(TARGET));
    expect(handleGetRunnerJobStatus("job-1", deps()).body).toEqual({ jobId: "job-1", state: "pending", outcome: null });

    const payload = { ok: true, result: { outcome: "started", sessionId: "ses_1", reason: null } };
    expect(store.applyBatch("job-1", grant.jobToken, outcomeBatch("job-1", "lease-1", 1, payload))).toBe("ok");
    const done = handleGetRunnerJobStatus("job-1", deps());
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ jobId: "job-1", state: "complete", outcome: payload });
    expect(done.headers["cache-control"]).toBe("no-store");
    expect(JSON.stringify(done)).not.toContain(grant.jobToken);
  });

  it("reports a failed job's outcome code and a refused dispatch result", () => {
    // Every failure code the hostd job loop can end a job with (`JobEndCode` minus the success code `ok`).
    const failureCodes = [
      "unknown-verb",
      "unsupported-version",
      "invalid-args",
      "path-refused",
      "not-registered",
      "stale-epoch",
      "busy",
      "internal",
      "cancelled",
      "lease-stale",
      "lease-lost",
      "refused-verb",
      "audit-failed",
      "transport-failed",
    ] as const;
    for (const code of [...failureCodes, { ok: true, result: { outcome: "refused", sessionId: null, reason: "not allowed" } }]) {
      const payload = typeof code === "string" ? { ok: false, code } : code;
      const read = () => ({ state: "complete", bytes: Buffer.from(JSON.stringify(payload)) });
      const result = handleGetRunnerJobStatus("job-1", deps({ readOutcome: read as never }));
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ jobId: "job-1", state: "complete", outcome: payload });
    }
  });

  it("reports an outcome too large to capture without a body", () => {
    handleSubmitRunnerJob(body(), deps());
    const grant = grantOf(store.take(TARGET));
    const huge = { ok: true, result: { filler: "x".repeat(2 * 1024 * 1024) } };
    store.applyBatch("job-1", grant.jobToken, outcomeBatch("job-1", "lease-1", 1, huge));
    const result = handleGetRunnerJobStatus("job-1", deps());
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ jobId: "job-1", state: "too-large", outcome: null });
  });

  it("invalid jobId path parameter is a 400", () => {
    const canary = "canary-job";
    const bad = ["", ".", "..", "a/b", "a\nb", "a\u0000b", "-a", "a b", "a%2Fb", `${canary}~`, "x".repeat(129), undefined, null, 7, {}];
    for (const jobId of bad) {
      for (const result of [handleGetRunnerJobStatus(jobId as string, deps()), handleCancelRunnerJob(jobId as string, deps())]) {
        expectRefusal(result, 400);
        expect(JSON.stringify(result)).not.toContain(canary);
      }
    }
  });

  it("unknown job status is 404", () => {
    expectRefusal(handleGetRunnerJobStatus("job-unknown", deps()), 404);
  });

  it("outcome reader failure refuses instead of reporting success", () => {
    handleSubmitRunnerJob(body(), deps());
    const complete = (bytes: unknown) => ({ state: "complete", bytes });
    const readers: Array<() => unknown> = [
      () => { throw new Error("reader secret"); },
      () => undefined,
      () => null,
      () => ({ state: "bogus" }),
      () => ({}),
      () => complete(undefined),
      () => complete("not bytes"),
      () => complete(Buffer.from("not json")),
      () => complete(Buffer.from("[1]")),
      () => complete(Buffer.from("null")),
      () => complete(Buffer.from("{}")),
      () => complete(Buffer.from('{"anything":"goes"}')),
      () => complete(Buffer.from('{"ok":true}')),
      () => complete(Buffer.from('{"ok":true,"result":{}}')),
      () => complete(Buffer.from('{"ok":true,"result":{"outcome":"bogus","sessionId":null,"reason":null}}')),
      () => complete(Buffer.from('{"ok":true,"result":{"outcome":"started","sessionId":null,"reason":null}}')),
      () => complete(Buffer.from('{"ok":true,"result":{"outcome":"refused","sessionId":null,"reason":null},"extra":1}')),
      () => complete(Buffer.from('{"ok":"yes","result":{"outcome":"refused","sessionId":null,"reason":null}}')),
      () => complete(Buffer.from('{"ok":false}')),
      () => complete(Buffer.from('{"ok":false,"code":7}')),
      () => complete(Buffer.from('{"ok":false,"code":"has space"}')),
      () => complete(Buffer.from('{"ok":false,"code":"made-up"}')),
      () => complete(Buffer.from('{"ok":false,"code":"MADE-UP"}')),
      () => complete(Buffer.from('{"ok":false,"code":"timeout"}')),
      () => complete(Buffer.from('{"ok":false,"code":"busy","extra":1}')),
    ];
    for (const reader of readers) {
      const result = handleGetRunnerJobStatus("job-1", deps({ readOutcome: reader as never }));
      expectRefusal(result, 503);
      expect(JSON.stringify(result)).not.toContain("secret");
    }
    const throwing = { outcomeOf: () => { throw new Error("boom"); } } as unknown as LeaseStore;
    expectRefusal(handleGetRunnerJobStatus("job-1", { store: throwing }), 503);
  });
});

describe("runner jobs: cancel", () => {
  it("cancel queues a cancel frame", () => {
    handleSubmitRunnerJob(body(), deps());
    store.take(TARGET);
    const result = handleCancelRunnerJob("job-1", deps());
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ jobId: "job-1", status: "cancel-queued" });
    expect(result.headers["cache-control"]).toBe("no-store");
    const frames = store.take(TARGET);
    expect(frames).toHaveLength(1);
    expect(frames?.[0]).toMatchObject({ type: "cancel", reason: "operator", jobId: "job-1", leaseId: "lease-1", epoch: 1 });

    expectRefusal(handleCancelRunnerJob("job-unknown", deps()), 404);
  });

  it("cancel for a finished job is 404", () => {
    handleSubmitRunnerJob(body(), deps());
    const grant = grantOf(store.take(TARGET));
    store.applyBatch("job-1", grant.jobToken, outcomeBatch("job-1", "lease-1", 1, { ok: true, result: {} }));
    expectRefusal(handleCancelRunnerJob("job-1", deps()), 404);
  });

  it("cancel for a submitted job that is not yet leased drops it and it is never granted", () => {
    expect(handleSubmitRunnerJob(body(), deps()).status).toBe(202);
    expect(handleCancelRunnerJob("job-1", deps()).status).toBe(200);
    expect(store.take(TARGET)).toBeNull();
    expectRefusal(handleCancelRunnerJob("job-1", deps()), 404);
  });

  it("cancel when frame buffer is full returns 409", () => {
    handleSubmitRunnerJob(body(), deps());
    store.take(TARGET);
    for (let index = 0; index < MAX_FRAMES_PER_PULL; index += 1) {
      expect(handleCancelRunnerJob("job-1", deps()).status).toBe(200);
    }
    expectRefusal(handleCancelRunnerJob("job-1", deps()), 409);
  });

  it("a lease store that throws refuses", () => {
    const throwing = { cancel: () => { throw new Error("boom"); } } as unknown as LeaseStore;
    expectRefusal(handleCancelRunnerJob("job-1", { store: throwing }), 503);
  });
});

describe("runner jobs: pull to status", () => {
  let dir: string;
  let worktree: string;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "runner-jobs-")));
    worktree = join(dir, "wt", "a");
    mkdirSync(join(worktree, ".lane"), { recursive: true });
    writeFileSync(join(worktree, ".lane", "brief.md"), "brief");
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("full pull-to-status loop against the hostd job loop with a fake launcher", async () => {
    const launched: LaneDispatchLaunchRequest[] = [];
    const handler = createLaneDispatchHandler({
      config: { ok: true, config: { worktreeRoots: [join(dir, "wt")], auditLogPath: join(dir, "audit.jsonl"), gateStateDir: join(dir, "gate") } },
      registeredRepositories: new Set(["org/repo"]),
      launcher: {
        launch: async (request) => {
          launched.push(request);
          return { outcome: "started", sessionId: "ses_1", reason: null };
        },
      },
    });
    const submit = handleSubmitRunnerJob(body({ worktree }), deps());
    expect(submit.status).toBe(202);
    expect(handleGetRunnerJobStatus("job-1", deps()).body).toEqual({ jobId: "job-1", state: "pending", outcome: null });

    const client: HttpClient = {
      async request(request) {
        const path = new URL(request.url).pathname;
        const raw = Buffer.from(request.body);
        const header = request.headers["authorization"] ?? "";
        const bearer = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
        const frames = /^\/runner\/v1\/jobs\/([^/]+)\/frames$/.exec(path);
        const reply = path === "/runner/v1/leases" ? handlePull(TARGET, raw) : handleFrames(frames?.[1] ?? "", bearer, raw);
        return { status: reply.status, body: reply.status === 200 ? Buffer.from(reply.body) : new Uint8Array() };
      },
    };
    const transport = createPullTransport({
      client,
      auth: {
        credentialHeaders: (use) => ({ authorization: `Bearer ${use.kind === "job" ? use.jobToken : "p".repeat(40)}` }),
      },
      baseUrl: "http://127.0.0.1:1",
      verbs: ["lane.dispatch"],
      pollIntervalMs: 5,
      requestTimeoutMs: 5_000,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      maxQueued: MIN_TRANSPORT_QUEUE + 6,
    });
    const ends = await runJobLoop({
      transport,
      executor: handlerExecutor(new Map([["lane.dispatch", handler]])),
      registered: new Set(["lane.dispatch"]),
      admittedWriteVerbs: new Set(["lane.dispatch"]),
      audit: createAuditLog({ append: async () => undefined }),
      group: createProcessGroup(),
      now: Date.now,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      maxJobs: 1,
    });

    expect(ends).toEqual([{ jobId: "job-1", epoch: 1, end: "ok" }]);
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ repository: "org/repo", worktree, jobId: "job-1", leaseId: "lease-1", epoch: 1 });
    const status = handleGetRunnerJobStatus("job-1", deps());
    expect(status.status).toBe(200);
    expect(status.body).toEqual({
      jobId: "job-1",
      state: "complete",
      outcome: { ok: true, result: { outcome: "started", sessionId: "ses_1", reason: null } },
    });
    expectRefusal(handleCancelRunnerJob("job-1", deps()), 404);
  });
});
