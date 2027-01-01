/**
 * The shadow observer and client against the real runner job handlers, the real lease store and the host agent's
 * real `lane.dispatch` handler with its non-launching shadow launcher. Only HTTP and the host's pull loop are replaced.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ShadowLedgerFileAdapter } from "@fleet/work-execution";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShadowPullClient, type ShadowPullFetch } from "../../../../cli/src/shadow-pull-client.js";
import { hasUnfinishedShadowJob, ShadowPullObserver } from "../../../../cli/src/shadow-pull-observer.js";
import { createLaneDispatchHandler } from "../../../../hostd/src/handlers/lane-dispatch.js";
import { createShadowLaneLauncher } from "../../../../hostd/src/handlers/shadow-launcher.js";
import { envelope, newOperationId } from "../work/errors.js";
import { handleCancelRunnerJob, handleGetRunnerJobStatus, handleSubmitRunnerJob, type RunnerJobAnswer, type RunnerJobDeps } from "./runner-jobs.js";
import { LeaseStore, OUTCOME_ARTIFACT_NAME } from "./runner-leases.js";

const REPOSITORY = "https://example.test/owner/repository.git";
const TARGET = { runnerId: "runner-1", hostScope: "scope-1" };
const JOB_ID = "attempt-1.s1";

describe("shadow pull against the real runner job handlers", () => {
  let dir = "";
  let worktree = "";
  let clock = 0;
  let store: LeaseStore;
  let ledger: ShadowLedgerFileAdapter;
  let posts = 0;

  beforeEach(() => {
    // The ledger's files are real, so a pass may take long on a busy host; its time limits are tested with the observer.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    dir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-v2-shadow-real-")));
    worktree = join(dir, "worktrees", "a");
    mkdirSync(join(worktree, ".lane"), { recursive: true });
    writeFileSync(join(worktree, ".lane", "brief.md"), "brief");
    clock = Date.parse("2026-12-19T10:00:00.000Z");
    posts = 0;
    store = new LeaseStore({ now: () => clock });
    ledger = new ShadowLedgerFileAdapter({ stateDir: join(dir, "state") });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const file = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };

  /** The route files' own composition of a handler's answer. */
  const routed = (answer: RunnerJobAnswer): Response =>
    Response.json(answer.status >= 400 ? answer.body : envelope(newOperationId(), "OK", answer.body), { status: answer.status });

  const routes: ShadowPullFetch = async (url, init) => {
    const deps: RunnerJobDeps = {
      store,
      registry: { resolveRunnerTarget: (repository) => (repository === REPOSITORY ? TARGET : null) },
    };
    const [, , resource, jobId, action] = new URL(url).pathname.split("/").map(decodeURIComponent);
    if (init.method === "GET" && resource === "runners") return Response.json(envelope(newOperationId(), "OK", [{ runnerId: "runner-1", ageMs: 5 }]));
    if (init.method === "GET") return routed(handleGetRunnerJobStatus(jobId ?? "", deps));
    if (action === "cancel") return routed(handleCancelRunnerJob(jobId ?? "", deps));
    posts += 1;
    return routed(handleSubmitRunnerJob(JSON.parse(String(init.body)), deps));
  };

  function client(fetchImpl: ShadowPullFetch): ShadowPullClient {
    return new ShadowPullClient({
      baseUrl: "https://api.example.test",
      operateTokenFile: file("operate", "A".repeat(40)),
      readTokenFile: file("read", "B".repeat(40)),
      registryPath: file(
        "registry.json",
        JSON.stringify({ schemaVersion: 1, runners: [{ runnerId: "runner-1", host: "host-1", leaseScope: "scope-1", credentialFile: "/runner/credential" }] }),
      ),
      hasUnfinishedJob: (runnerId) => hasUnfinishedShadowJob(ledger, runnerId),
      fetchImpl,
    });
  }
  const observe = (fetchImpl: ShadowPullFetch = routes): Promise<readonly string[]> => {
    const api = client(fetchImpl);
    return new ShadowPullObserver({ ledger, producer: api, admission: api, now: () => new Date(clock) }).observe();
  };

  /** One dispatch start as the runner decorator records it: the brief is the absolute path of the real start. */
  async function recordStart(over: Record<string, unknown> = {}): Promise<void> {
    const appended = await ledger.appendPending({
      attemptId: "attempt-1",
      runId: "run-1",
      runnerId: "runner-1",
      baseCommit: "a".repeat(40),
      sshSessionId: "session-1",
      at: new Date(clock).toISOString(),
      repository: REPOSITORY,
      worktree,
      briefRef: join(worktree, ".lane", "brief.md"),
      seat: { agent: "lane", model: "provider/model-1", variant: null },
      timeoutSeconds: 600,
      ...over,
    });
    expect(appended.ok).toBe(true);
  }

  /** The host agent's part: pull one job, run it through the real handler, post its outcome. */
  async function runOnHost(): Promise<void> {
    const frames = store.take(TARGET, ["lane.dispatch"]) ?? [];
    const grant = frames.find((frame) => frame.type === "lease.grant");
    const job = frames.find((frame) => frame.type === "job");
    if (grant?.type !== "lease.grant" || job?.type !== "job") throw new Error("no job was offered");
    const outcome = await createLaneDispatchHandler({
      config: {
        ok: true,
        config: { worktreeRoots: [join(dir, "worktrees")], auditLogPath: join(dir, "audit.jsonl"), gateStateDir: join(dir, "gate") },
      },
      registeredRepositories: new Set([REPOSITORY]),
      launcher: createShadowLaneLauncher(),
    }).handle(job.args);
    const { jobId, leaseId, epoch, jobToken } = grant;
    const chunk = { type: "artifact", name: OUTCOME_ARTIFACT_NAME, offset: 0, final: true, data: Buffer.from(JSON.stringify(outcome)) } as const;
    expect(store.applyBatch(jobId, jobToken, [{ kind: "chunk", frame: { jobId, leaseId, epoch }, chunk }])).toBe("ok");
  }

  async function results(): Promise<string[]> {
    const read = await ledger.readEntries();
    return read.ok ? read.entries.flatMap((entry) => (entry.kind === "shadow-result" ? [`${entry.state} ${entry.outcome} ${entry.reason}`] : [])) : [read.reason];
  }

  it("a recorded start is admitted, queued, refused by the shadow launcher and recorded with that reason", async () => {
    await recordStart();
    await expect(observe()).resolves.toEqual([]);
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "pending" });
    await expect(observe()).resolves.toEqual([]);
    expect(await results()).toEqual([]);

    await runOnHost();
    await expect(observe()).resolves.toEqual([]);
    expect(await results()).toEqual(["refused refused shadow-mode-not-launched"]);
    expect(posts).toBe(1);
  });

  it("a submit whose answer was lost is found by its status and never sent again", async () => {
    await recordStart();
    const lost: ShadowPullFetch = async (url, init) => {
      const response = await routes(url, init);
      if (init.method === "POST") throw new Error("connection reset");
      return response;
    };
    await expect(observe(lost)).resolves.toEqual(["submit-unconfirmed"]);
    await runOnHost();
    await expect(observe()).resolves.toEqual([]);
    expect(await results()).toEqual(["refused refused shadow-mode-not-launched"]);
    expect(posts).toBe(1);
  });

  it("a job no runner takes is cancelled at its time limit and never granted afterwards", async () => {
    await recordStart();
    await observe();
    clock += 180_000;
    await observe();
    expect(await results()).toEqual(["timeout timeout cancel-cancelled"]);
    expect(store.take(TARGET)).toBeNull();
    await observe();
    expect(await results()).toHaveLength(1);
  });

  it("an unknown repository and a brief outside the worktree are refused by the real submit handler", async () => {
    await recordStart({ repository: "https://example.test/owner/other.git" });
    await observe();
    await recordStart({ briefRef: "/elsewhere/brief.md" });
    await observe();
    expect(await results()).toEqual(["refused not-submitted submit-not-admitted", "refused not-submitted submit-invalid-request"]);
    expect(store.take(TARGET)).toBeNull();
  });
});
