/**
 * SR7-r3b: `POST /v1/seats/observations` and `GET /v1/work-orders/:id/seats`
 * over the seat observation write and the read-only seat assignment read.
 * The write is wired only with a durable state dir; the read opens every
 * store read-only and never raises attention. The route handlers run in
 * process over an h3 event built on a stream-backed request: no socket, no
 * timer. The observation clock is fixed by an explicit `observedAtIso` in the
 * body; the read's cooling window is evaluated against the wall clock, so every
 * test freezes the `Date` clock at a fixed instant one minute after the
 * observation, well inside the cooldown window.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { types } from "node:util";
import { createEvent, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { parseInstallation, type FleetInstallation } from "@fleet/installation";
import {
  AttemptRepositoryAdapter,
  ExecutionJournalAdapter,
  SeatCatalogAdapter,
  SeatObservationRepositoryAdapter,
  SeatTicketRepositoryAdapter,
  WorkOrderRepositoryAdapter,
  type AttemptRecord,
  type WorkOrderRecord,
} from "@fleet/work-execution";
import {
  ReadSeatAssignmentsUseCase,
  RecordSeatObservationUseCase,
  type RecordSeatObservationDependencies,
} from "@fleet/work-execution/use-cases";

import { requiredScope } from "../server/wiring/route-scopes.js";
import {
  configureWorkComposition,
  createConfiguredWorkComposition,
} from "../server/wiring/work/composition.js";

const NOW = "2026-12-08T10:00:00.000Z";
const OBSERVED_AT = "2026-12-09T10:00:00.000Z";
const FROZEN_AT = "2026-12-09T10:01:00.000Z";
const HEAD_SHA = "c".repeat(40);
const PROJECT = "project-observations-1";
const WORK_ORDER_ID = "wo-observations-1";
const HOSTILE = "MARK-HOSTILE-INPUT";
const SECRET_PATH = "/srv/secret/MARK-SECRET-PATH/store.json";

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: PROJECT,
  taskId: "task-observations-1",
  laneId: "lane-observations-1",
  repository: "example/repo",
  baseCommit: "a".repeat(40),
  ownedPaths: [],
  policyRevision: "policy-observations-1",
  prerequisiteWorkOrderIds: [],
  state: "reviewing",
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: "att-observed-1",
    workOrderId: WORK_ORDER_ID,
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: "/srv/fleet/worktrees/att-observed-1",
    baseCommit: "b".repeat(40),
    state: "running",
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatSelection: {
      role: "first-pass",
      seatIndex: 0,
      seatId: "impl-a",
      model: "opencode/model-a",
      tool: "opencode",
      variant: null,
      agent: null,
    },
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

interface InstallationOptions {
  readonly observationCooldownMinutes?: number;
}

/** One valid v2 installation: two implementer seats, one reviewer, one local opencode host. */
function installationFixture(options: InstallationOptions = {}): FleetInstallation {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: "none" },
    hosts: {
      here: {
        transport: "local",
        worktreeRoot: "/srv/fleet/worktrees",
        roles: ["orchestrator", "lane-runner", "verifier"],
        runner: { kind: "opencode", port: 46000, maxLanes: 2 },
      },
    },
    seats: [
      {
        id: "impl-a",
        tool: "opencode",
        model: "opencode/model-a",
        roles: ["implementer"],
        costClass: "paid",
      },
      {
        id: "impl-b",
        tool: "opencode",
        model: "opencode/model-b",
        roles: ["implementer"],
        costClass: "paid",
      },
      {
        id: "rev-a",
        tool: "opencode",
        model: "openrouter/vendor/review-model",
        roles: ["reviewer"],
        costClass: "paid",
      },
    ],
    chains: {
      implementer: [{ seatId: "impl-a" }, { seatId: "impl-b" }],
      reviewer: [{ seatId: "rev-a" }],
    },
    ...(options.observationCooldownMinutes !== undefined
      ? { policy: { seats: { observationCooldownMinutes: options.observationCooldownMinutes } } }
      : {}),
  });
  if (!parsed.ok) {
    throw new Error(`test installation failed to parse: ${JSON.stringify(parsed.errors)}`);
  }
  return parsed.installation;
}

/** Every file in the directory with its bytes, so a request that writes or moves anything shows up. */
function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    out[name] = readFileSync(join(dir, name), "utf8");
  }
  return out;
}

interface Envelope {
  operationId: string;
  code: string;
  result: Record<string, unknown> | null;
}

interface Reply {
  status: number;
  text: string;
  body: Envelope;
}

/** Runs one route handler over an h3 event whose request body is the given text. */
async function invoke(
  handler: EventHandler,
  method: string,
  params: Record<string, string>,
  body?: string,
): Promise<Reply> {
  const bytes = body === undefined ? undefined : Buffer.from(body, "utf8");
  const req = Readable.from(bytes === undefined ? [] : [bytes]) as unknown as IncomingMessage;
  req.method = method;
  req.url = "/";
  req.headers =
    bytes === undefined
      ? {}
      : { "content-type": "application/json", "content-length": String(bytes.byteLength) };
  const res = { statusCode: 200, statusMessage: "" } as unknown as ServerResponse;
  const event = createEvent(req, res);
  event.context.params = params;
  const payload = (await handler(event)) as Envelope;
  return { status: res.statusCode, text: JSON.stringify(payload), body: payload };
}

describe("seat observation and work-order seat routes", () => {
  let tempDir: string;
  let observationsPost: EventHandler;
  let seatAssignmentsGet: EventHandler;

  beforeAll(async () => {
    observationsPost = (await import("../server/routes/v1/seats/observations.post.js")).default;
    seatAssignmentsGet = (await import("../server/routes/v1/work-orders/[id]/seats.get.js")).default;
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(FROZEN_AT));
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-observations-test-"));
    configureWorkComposition(null);
  });

  afterEach(() => {
    configureWorkComposition(null);
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function post(payload: unknown): Promise<Reply> {
    return invoke(observationsPost, "POST", {}, JSON.stringify(payload));
  }

  function postRaw(text: string): Promise<Reply> {
    return invoke(observationsPost, "POST", {}, text);
  }

  function getSeats(workOrderId: string): Promise<Reply> {
    return invoke(seatAssignmentsGet, "GET", { id: workOrderId });
  }

  function configure(options: { installation?: FleetInstallation } = {}): void {
    configureWorkComposition({ stateDir: tempDir, ...options });
  }

  /** The configured composition with its seat use cases replaced by stubs. */
  function configureStubs(
    stubs: Partial<Pick<ReturnType<typeof createConfiguredWorkComposition>, "recordSeatObservation" | "readSeatAssignments">>,
  ): void {
    configureWorkComposition({ ...createConfiguredWorkComposition({ stateDir: tempDir }), ...stubs });
  }

  /** A real record use case over the durable stores, with a fixed clock and id mint. */
  function recordUseCase(
    overrides: Partial<RecordSeatObservationDependencies> = {},
  ): RecordSeatObservationUseCase {
    let minted = 0;
    return new RecordSeatObservationUseCase({
      observations: new SeatObservationRepositoryAdapter({ stateDir: tempDir }),
      attempts: new AttemptRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
      isProxy: types.isProxy,
      nowIso: () => NOW,
      mintObservationId: () => {
        minted += 1;
        return `obs-minted-${minted}`;
      },
      observationCooldownMinutes: 30,
      ...overrides,
    });
  }

  async function seedWorkOrder(): Promise<void> {
    await new WorkOrderRepositoryAdapter({ stateDir: tempDir }).saveWorkOrder(WORK_ORDER);
  }

  async function seedAttempt(attempt: AttemptRecord = attemptFixture()): Promise<void> {
    await new AttemptRepositoryAdapter({ stateDir: tempDir }).saveAttempt(attempt);
  }

  const observationFor = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    seatId: "impl-a",
    outcome: "rate-limited",
    subject: { attemptId: "att-observed-1" },
    observationId: "obs-explicit-1",
    observedAtIso: OBSERVED_AT,
    ...overrides,
  });

  describe("POST /v1/seats/observations", () => {
    it("POST /v1/seats/observations returns 501 when unconfigured", async () => {
      const res = await post(observationFor());
      expect(res.status).toBe(501);
      expect(res.body.code).toBe("NOT_IMPLEMENTED");
      expect(res.body.result).toBeNull();
    });

    it("POST /v1/seats/observations returns 501 without a durable state dir", async () => {
      configureWorkComposition({ installation: installationFixture() });
      const res = await post(observationFor());
      expect(res.status).toBe(501);
      expect(res.body.code).toBe("NOT_IMPLEMENTED");
      expect(res.body.result).toBeNull();
      expect(res.text).not.toContain(HOSTILE);
    });

    it("POST /v1/seats/observations records through the composed use case with via set server-side", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      const res = await post(observationFor());
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      expect(res.body.result).toMatchObject({
        outcome: "recorded",
        cooling: true,
        observation: {
          observationId: "obs-explicit-1",
          seatId: "impl-a",
          observedAtIso: OBSERVED_AT,
          subject: { attemptId: "att-observed-1" },
          via: "mcp",
        },
      });
    });

    it("POST /v1/seats/observations rejects caller-supplied via and sets via server-side", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      const before = snapshotDir(tempDir);
      for (const extra of [{ via: "cli" }, { via: "mcp" }, { nowIso: NOW }]) {
        const res = await post(observationFor(extra));
        expect(res.status, JSON.stringify(extra)).toBe(400);
        expect(res.body.code, JSON.stringify(extra)).toBe("INVALID_REQUEST");
        expect(res.body.result, JSON.stringify(extra)).toEqual({
          outcome: "refused",
          code: "invalid-input",
        });
      }
      expect(snapshotDir(tempDir)).toEqual(before);
    });

    it("POST /v1/seats/observations passes via mcp and dryRun as the third argument without forwarding dryRun", async () => {
      const calls: Array<{ input: unknown; via: unknown; options: unknown }> = [];
      const useCase = recordUseCase();
      configureStubs({
        recordSeatObservation: {
          execute: async (input, via, options) => {
            calls.push({ input, via, options });
            return useCase.execute(input, via, options);
          },
        },
      });
      await seedWorkOrder();
      await seedAttempt();
      const res = await post(observationFor({ dryRun: true }));
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0].via).toBe("mcp");
      expect(calls[0].options).toEqual({ dryRun: true });
      expect(calls[0].input).not.toHaveProperty("dryRun");
    });

    it("POST /v1/seats/observations dryRun validates without writing", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      const before = snapshotDir(tempDir);
      const res = await post(observationFor({ dryRun: true }));
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      expect(res.body.result).toMatchObject({ outcome: "dry-run", wouldCool: true, duplicate: false });
      expect(snapshotDir(tempDir)).toEqual(before);
      expect(readdirSync(tempDir)).not.toContain("seat-observations.json");
    });

    it("POST /v1/seats/observations rejects array, null, and invalid JSON bodies", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      for (const text of ["[]", "[{}]", "{not json"]) {
        const res = await postRaw(text);
        expect(res.status, text).toBe(400);
        expect(res.body.code, text).toBe("INVALID_REQUEST");
        expect(res.body.result, text).toBeNull();
        expect(res.text, text).not.toContain(HOSTILE);
      }
      // A JSON null is read as an absent body; the use case then refuses the empty request.
      const nullBody = await postRaw("null");
      expect(nullBody.status).toBe(400);
      expect(nullBody.body.code).toBe("INVALID_REQUEST");
      expect(nullBody.body.result).toEqual({ outcome: "refused", code: "invalid-input" });
    });

    it("POST /v1/seats/observations refuses oversized body with 413", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      const oversized = JSON.stringify({ seatId: "impl-a", padding: "x".repeat(70 * 1024) });
      const res = await postRaw(oversized);
      expect(res.status).toBe(413);
      expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
      expect(res.body.result).toBeNull();
    });

    it("POST /v1/seats/observations refuses non-boolean dryRun", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      const before = snapshotDir(tempDir);
      for (const dryRun of ["true", 1, null]) {
        const res = await post(observationFor({ dryRun }));
        expect(res.status, JSON.stringify(dryRun)).toBe(400);
        expect(res.body.code, JSON.stringify(dryRun)).toBe("INVALID_REQUEST");
        expect(res.body.result, JSON.stringify(dryRun)).toBeNull();
      }
      expect(snapshotDir(tempDir)).toEqual(before);
    });

    it("POST /v1/seats/observations refuses Proxy and throwing-getter payloads without crashing", async () => {
      const hostileProxy = new Proxy(
        { seatId: "impl-a" },
        {
          getPrototypeOf() {
            throw new Error(SECRET_PATH);
          },
          get() {
            throw new Error(SECRET_PATH);
          },
        },
      );
      const hostileGetter = {
        get seatId(): never {
          throw new Error(SECRET_PATH);
        },
      };
      for (const hostile of [hostileProxy, hostileGetter]) {
        configureStubs({
          recordSeatObservation: {
            execute: async (_input, via, options) =>
              createConfiguredWorkComposition({ stateDir: tempDir }).recordSeatObservation.execute(
                hostile,
                via,
                options,
              ),
          },
        });
        const res = await post(observationFor());
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("INVALID_REQUEST");
        expect(res.body.result).toEqual({ outcome: "refused", code: "invalid-input" });
        expect(res.text).not.toContain("MARK-SECRET-PATH");
      }
    });

    it("POST /v1/seats/observations returns 404 for missing subject", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      const attempt = await post(observationFor({ subject: { attemptId: "att-missing" } }));
      expect(attempt.status).toBe(404);
      expect(attempt.body.code).toBe("NOT_FOUND");
      expect(attempt.body.result).toEqual({ outcome: "refused", code: "subject-not-found" });
      const review = await post(observationFor({ subject: { reviewRequestId: "req-missing" } }));
      expect(review.status).toBe(404);
      expect(review.body.code).toBe("NOT_FOUND");
      expect(review.body.result).toEqual({ outcome: "refused", code: "subject-not-found" });
    });

    it("POST /v1/seats/observations returns 409 on seat-mismatch and subject-has-result", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      await seedAttempt(attemptFixture({ id: "att-ended-1", state: "ended" }));
      const mismatch = await post(observationFor({ seatId: "impl-b" }));
      expect(mismatch.status).toBe(409);
      expect(mismatch.body.code).toBe("CONFLICT");
      expect(mismatch.body.result).toEqual({ outcome: "refused", code: "seat-mismatch" });
      const ended = await post(observationFor({ subject: { attemptId: "att-ended-1" } }));
      expect(ended.status).toBe(409);
      expect(ended.body.code).toBe("CONFLICT");
      expect(ended.body.result).toEqual({ outcome: "refused", code: "subject-has-result" });
    });

    it("POST /v1/seats/observations returns duplicate without re-recording", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      const first = await post(observationFor());
      expect(first.body.result).toMatchObject({ outcome: "recorded" });
      const before = snapshotDir(tempDir);

      const sameId = await post(observationFor());
      expect(sameId.status).toBe(200);
      expect(sameId.body.result).toMatchObject({
        outcome: "duplicate",
        cooling: false,
        reason: "duplicate-observation-id",
      });
      expect(snapshotDir(tempDir)).toEqual(before);

      // A new id inside the open window is answered as a duplicate and kept for the audit trail.
      const windowOpen = await post(observationFor({ observationId: "obs-explicit-2" }));
      expect(windowOpen.status).toBe(200);
      expect(windowOpen.body.result).toMatchObject({
        outcome: "duplicate",
        cooling: false,
        reason: "window-already-cooling",
      });
      expect(JSON.parse(snapshotDir(tempDir)["seat-observations.json"]!)).toHaveLength(2);
    });

    it("POST /v1/seats/observations maps not-wired to 501 and store/clock errors to 503", async () => {
      await seedWorkOrder();
      await seedAttempt();

      configureStubs({ recordSeatObservation: recordUseCase() });
      const notWired = await post(observationFor({ subject: { reviewRequestId: "req-1" } }));
      expect(notWired.status).toBe(501);
      expect(notWired.body.code).toBe("NOT_IMPLEMENTED");
      expect(notWired.body.result).toEqual({ outcome: "refused", code: "not-wired" });

      configureStubs({
        recordSeatObservation: recordUseCase({
          observations: {
            listSeatObservations: async () => {
              throw new Error(SECRET_PATH);
            },
            appendSeatObservation: async () => {
              throw new Error(SECRET_PATH);
            },
          },
        }),
      });
      const store = await post(observationFor());
      expect(store.status).toBe(503);
      expect(store.body.code).toBe("STORE_UNAVAILABLE");
      expect(store.body.result).toEqual({ outcome: "refused", code: "store-error" });
      expect(store.text).not.toContain("MARK-SECRET-PATH");

      configureStubs({
        recordSeatObservation: recordUseCase({
          nowIso: () => {
            throw new Error(SECRET_PATH);
          },
        }),
      });
      const clock = await post(observationFor({ observedAtIso: undefined }));
      expect(clock.status).toBe(503);
      expect(clock.body.code).toBe("STORE_UNAVAILABLE");
      expect(clock.body.result).toEqual({ outcome: "refused", code: "clock-error" });
      expect(clock.text).not.toContain("MARK-SECRET-PATH");
    });

    it("POST /v1/seats/observations returns bare 500 INTERNAL_ERROR on unexpected throw", async () => {
      configureStubs({
        recordSeatObservation: {
          execute: async () => {
            throw new Error(`boom ${SECRET_PATH}`);
          },
        },
      });
      const res = await post(observationFor());
      expect(res.status).toBe(500);
      expect(res.body.code).toBe("INTERNAL_ERROR");
      expect(res.body.result).toBeNull();
      expect(res.text).not.toContain("boom");
      expect(res.text).not.toContain("MARK-SECRET-PATH");
    });
  });

  describe("GET /v1/work-orders/:id/seats", () => {
    it("GET /v1/work-orders/:id/seats returns 501 when unconfigured", async () => {
      const res = await getSeats(WORK_ORDER_ID);
      expect(res.status).toBe(501);
      expect(res.body.code).toBe("NOT_IMPLEMENTED");
      expect(res.body.result).toBeNull();
    });

    it("GET /v1/work-orders/:id/seats returns found with implementers and cooling-observed after an observation", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      const before = await getSeats(WORK_ORDER_ID);
      expect(before.status).toBe(200);
      expect(before.body.code).toBe("OK");
      expect(before.body.result).toMatchObject({
        outcome: "found",
        workOrderId: WORK_ORDER_ID,
        projectId: PROJECT,
        reviews: [],
      });
      const beforeImplementers = (before.body.result as { implementers: Array<Record<string, unknown>> }).implementers;
      expect(beforeImplementers).toHaveLength(1);
      expect(beforeImplementers[0]).toMatchObject({ attemptId: "att-observed-1", seatId: "impl-a", cooling: null });

      const recorded = await post(observationFor());
      expect(recorded.body.result).toMatchObject({ outcome: "recorded" });

      const after = await getSeats(WORK_ORDER_ID);
      expect(after.status).toBe(200);
      const afterImplementers = (after.body.result as { implementers: Array<Record<string, unknown>> }).implementers;
      expect(afterImplementers[0]).toMatchObject({
        attemptId: "att-observed-1",
        seatId: "impl-a",
        cooling: { reason: "cooling-observed", observationId: "obs-explicit-1" },
      });
    });

    it("GET /v1/work-orders/:id/seats returns a review assignment read from a receipt at the attempt head", async () => {
      const installation = installationFixture();
      configure({ installation });
      await seedWorkOrder();
      await seedAttempt(
        attemptFixture({
          artifacts: {
            headCommit: HEAD_SHA,
            commitsSinceBase: [],
            collectedArtifactPaths: [],
            notes: "present",
          },
          reviewerSeat: "rev-a",
        }),
      );
      configureStubs({
        readSeatAssignments: new ReadSeatAssignmentsUseCase({
          workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
          attemptRepo: new AttemptRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
          seatCatalog: new SeatCatalogAdapter(installation),
          seatTicketRepo: new SeatTicketRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
          seatObservationRepo: new SeatObservationRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
          executionJournal: new ExecutionJournalAdapter({ stateDir: tempDir, readOnly: true }),
          reviewRequest: {
            findLatestReceiptOfKind: async (request) =>
              request.kind === "code-review"
                ? {
                    outcome: "found",
                    receipt: {
                      receiptId: "rcpt-review-1",
                      requestId: "req-review-1",
                      kind: "code-review",
                      reviewerModel: "openrouter/vendor/review-model",
                      candidateHeadSha: HEAD_SHA,
                      verdict: "passed",
                      findings: [],
                    },
                  }
                : { outcome: "not-found" },
          },
          isProxy: types.isProxy,
          nowIso: () => FROZEN_AT,
        }),
      });
      const res = await getSeats(WORK_ORDER_ID);
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      expect(res.body.result).toMatchObject({
        outcome: "found",
        workOrderId: WORK_ORDER_ID,
        reviews: [
          {
            attemptId: "att-observed-1",
            candidateHeadSha: HEAD_SHA,
            kind: "code-review",
            seatId: "rev-a",
            model: "openrouter/vendor/review-model",
            receiptId: "rcpt-review-1",
            requestId: "req-review-1",
            verdict: "passed",
            familyCheck: "pass",
          },
        ],
        familyRuleHolds: true,
      });
    });

    it("GET /v1/work-orders/:id/seats never writes or raises attention on a read", async () => {
      configure({ installation: installationFixture({ observationCooldownMinutes: 30 }) });
      await seedWorkOrder();
      await seedAttempt();
      const before = snapshotDir(tempDir);
      const res = await getSeats(WORK_ORDER_ID);
      expect(res.status).toBe(200);
      expect(snapshotDir(tempDir)).toEqual(before);
    });

    it("GET /v1/work-orders/:id/seats rejects invalid route parameters with 400", async () => {
      configure({ installation: installationFixture() });
      // Values as the router hands them over: malformed percent-encoding, a
      // control character, and the dot segments the route refuses.
      for (const param of ["%E0%A4%A", "\n", "\u001f", ".", ".."]) {
        const res = await getSeats(param);
        expect(res.status, JSON.stringify(param)).toBe(400);
        expect(res.body.code, JSON.stringify(param)).toBe("INVALID_REQUEST");
        expect(res.body.result, JSON.stringify(param)).toBeNull();
        expect(res.text, JSON.stringify(param)).not.toContain(param);
      }
    });

    it("GET /v1/work-orders/:id/seats returns 400 on rejected workOrderId", async () => {
      configure({ installation: installationFixture() });
      const res = await getSeats("   ");
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_REQUEST");
      expect(res.body.result).toBeNull();
    });

    it("GET /v1/work-orders/:id/seats returns 404 for unknown work order", async () => {
      configure({ installation: installationFixture() });
      const res = await getSeats("wo-observations-missing");
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
      expect(res.body.result).toBeNull();
    });

    it("GET /v1/work-orders/:id/seats returns 503 on unavailable store or clock", async () => {
      configure({ installation: installationFixture() });
      writeFileSync(join(tempDir, "work-orders.json"), `{ not json ${SECRET_PATH}`);
      const corrupt = await getSeats(WORK_ORDER_ID);
      expect(corrupt.status).toBe(503);
      expect(corrupt.body.code).toBe("STORE_UNAVAILABLE");
      expect(corrupt.body.result).toBeNull();
      expect(corrupt.text).not.toContain("MARK-SECRET-PATH");
      expect(corrupt.text).not.toContain(tempDir);

      configureStubs({
        readSeatAssignments: {
          execute: async () => ({ outcome: "unavailable", reason: "fact-gathering-unreadable" }),
        },
      });
      const clock = await getSeats(WORK_ORDER_ID);
      expect(clock.status).toBe(503);
      expect(clock.body.code).toBe("STORE_UNAVAILABLE");
      expect(clock.body.result).toBeNull();
    });

    it("GET /v1/work-orders/:id/seats refuses Proxy and throwing-getter inputs without crashing", async () => {
      const hostileProxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error(SECRET_PATH);
          },
          get() {
            throw new Error(SECRET_PATH);
          },
        },
      );
      const hostileGetter = {
        get workOrderId(): never {
          throw new Error(SECRET_PATH);
        },
      };
      for (const hostile of [hostileProxy, hostileGetter]) {
        configureStubs({
          readSeatAssignments: {
            execute: async () =>
              createConfiguredWorkComposition({ stateDir: tempDir }).readSeatAssignments.execute(hostile),
          },
        });
        const res = await getSeats(WORK_ORDER_ID);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("INVALID_REQUEST");
        expect(res.body.result).toBeNull();
        expect(res.text).not.toContain("MARK-SECRET-PATH");
      }
    });

    it("GET /v1/work-orders/:id/seats returns bare 500 INTERNAL_ERROR on unexpected throw", async () => {
      configureStubs({
        readSeatAssignments: {
          execute: async () => {
            throw new Error(`boom ${SECRET_PATH}`);
          },
        },
      });
      const res = await getSeats(WORK_ORDER_ID);
      expect(res.status).toBe(500);
      expect(res.body.code).toBe("INTERNAL_ERROR");
      expect(res.body.result).toBeNull();
      expect(res.text).not.toContain("boom");
      expect(res.text).not.toContain("MARK-SECRET-PATH");
    });
  });

  describe("scopes", () => {
    it("requiredScope maps seat observation and work-order seat assignment routes and fails closed on unmapped methods", () => {
      expect(requiredScope("POST", "/v1/seats/observations")).toBe("operate");
      expect(requiredScope("GET", "/v1/seats/observations")).toBeNull();
      expect(requiredScope("GET", `/v1/work-orders/${WORK_ORDER_ID}/seats`)).toBe("read");
      expect(requiredScope("POST", `/v1/work-orders/${WORK_ORDER_ID}/seats`)).toBeNull();
    });
  });
});
