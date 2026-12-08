/**
 * SR7-r3b: `POST /v1/seats/observations` and `GET /v1/work-orders/:id/seats`
 * over the external seat-observation write and the read-only seat-assignment
 * read. The POST never trusts a caller-supplied `via` and answers 501 without
 * a durable state dir; the GET is read-only end to end. Requests go through
 * the h3 web handler in process: no socket, no timer.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { types } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createEvent,
  createRouter,
  eventHandler,
  type EventHandler,
  type H3Event,
} from "h3";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { parseInstallation, resolveSeatsPolicy, type FleetInstallation } from "@fleet/installation";
import {
  AttemptRepositoryAdapter,
  ExecutionJournalAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  SeatCatalogAdapter,
  SeatObservationRepositoryAdapter,
  SeatTicketRepositoryAdapter,
  WorkOrderRepositoryAdapter,
  type AttemptRecord,
  type WorkOrderRecord,
} from "@fleet/work-execution";
import {
  RecordSeatObservationUseCase,
  ReadSeatAssignmentsUseCase,
} from "@fleet/work-execution/use-cases";
import type {
  RecordSeatObservationResult,
  ReviewSeatAssignment,
} from "@fleet/work-execution";

import { requiredScope } from "../server/wiring/route-scopes.js";
import {
  configureWorkComposition,
  createConfiguredWorkComposition,
  type WorkComposition,
} from "../server/wiring/work/composition.js";

const NOW = "2026-12-08T10:00:00.000Z";
const MINTED_OBSERVATION_ID = "obs-minted-1";
const OBSERVATION_COOLDOWN_MINUTES = 90;
const PROJECT = "project-seats-obs-1";
const WORK_ORDER_ID = "wo-seats-obs-1";
const ATTEMPT_ID = "attempt-seats-obs-1";
const HEAD = "a".repeat(40);
const HOSTILE = "MARK-HOSTILE-INPUT";
const SECRET_PATH = "/srv/secret/MARK-SECRET-PATH/store.json";

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: PROJECT,
  taskId: "task-seats-obs-1",
  laneId: "lane-seats-obs-1",
  repository: "example/repo",
  baseCommit: HEAD,
  ownedPaths: [],
  policyRevision: "policy-seats-obs-1",
  prerequisiteWorkOrderIds: [],
  state: "approved",
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function attemptRecord(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: "/srv/wt/attempt-seats-obs-1",
    baseCommit: HEAD,
    state: "running",
    revision: 1,
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: null,
    seatSelection: IMPL_SEAT,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

const IMPL_SEAT = {
  role: "first-pass" as const,
  seatIndex: 0,
  seatId: "impl-a",
  model: "opencode/model-a",
  tool: "opencode",
  variant: null,
  agent: null,
};

/** One valid v2 installation with a nonzero observation cooldown. */
function installationFixture(): FleetInstallation {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: "none" },
    hosts: {
      here: {
        transport: "local",
        worktreeRoot: "/srv/fleet/worktrees",
        roles: ["orchestrator", "lane-runner", "verifier"],
        runner: { kind: "opencode", port: 46000 },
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
    ],
    chains: {
      implementer: [{ seatId: "impl-a" }, { seatId: "impl-b" }],
    },
    policy: { seats: { cooldownMinutes: 60, observationCooldownMinutes: 90 } },
  });
  if (!parsed.ok) {
    throw new Error(`test installation failed to parse: ${JSON.stringify(parsed.errors)}`);
  }
  return parsed.installation;
}

function observationBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seatId: "impl-a",
    outcome: "rate-limited",
    subject: { attemptId: ATTEMPT_ID },
    ...extra,
  };
}

/** Every file in the directory with its bytes, so any write shows up. */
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

describe("seat observation and work-order seat routes", () => {
  let tempDir: string;
  let route: EventHandler;
  let observationsPost: EventHandler;
  let seatsGet: EventHandler;

  beforeAll(async () => {
    [observationsPost, seatsGet] = await Promise.all([
      import("../server/routes/v1/seats/observations.post.js").then((m) => m.default),
      import("../server/routes/v1/work-orders/[id]/seats.get.js").then((m) => m.default),
    ]);
  });

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-seats-obs-test-"));
    configureWorkComposition(null);
    const app = createApp();
    const router = createRouter();
    router.post("/v1/seats/observations", eventHandler((event) => observationsPost(event)));
    router.get("/v1/work-orders/:id/seats", eventHandler((event) => seatsGet(event)));
    app.use(router.handler);
    route = router.handler;
  });

  afterEach(() => {
    configureWorkComposition(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * A h3 event over a minimal node request/response pair: no socket, no
   * listener, no timer. The body is pre-attached in h3's raw-body slot so the
   * route reads it twice (bounded read, then JSON parse) without a stream.
   */
  function syntheticEvent(method: string, url: string, body?: Buffer): H3Event {
    const headers: Record<string, string> = { host: "localhost" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(body.byteLength);
    }
    const req = { method, url, headers } as unknown as IncomingMessage;
    const res = { statusCode: 200, statusMessage: "" } as unknown as ServerResponse;
    const event = createEvent(req, res);
    if (body !== undefined) {
      event._requestBody = body as unknown as NonNullable<H3Event["_requestBody"]>;
    }
    return event;
  }

  async function call(
    method: string,
    path: string,
    body?: string,
  ): Promise<{ status: number; text: string; body: Envelope }> {
    const event = syntheticEvent(method, path, body === undefined ? undefined : Buffer.from(body));
    const result = await route(event);
    const text = JSON.stringify(result ?? null);
    return { status: event.node.res.statusCode, text, body: result as Envelope };
  }

  const post = (body: unknown): Promise<{ status: number; text: string; body: Envelope }> =>
    call("POST", "/v1/seats/observations", typeof body === "string" ? body : JSON.stringify(body));

  const get = (id: string): Promise<{ status: number; text: string; body: Envelope }> =>
    call("GET", `/v1/work-orders/${id}/seats`);

  function configure(options: { stateDir?: string } = {}): void {
    const stateDir = options.stateDir;
    if (stateDir === undefined) {
      configureWorkComposition({ installation: installationFixture() });
      return;
    }
    configureWorkComposition({
      ...createConfiguredWorkComposition({
        stateDir,
        installation: installationFixture(),
      }),
      ...deterministicSeatUseCases(stateDir),
    });
  }

  /**
   * The composition's seat use cases rebuilt over the same temp-dir stores
   * with a fixed clock and a fixed observation id: every recorded timestamp
   * and minted id in the tests is deterministic.
   */
  function deterministicSeatUseCases(
    stateDir: string,
  ): Pick<WorkComposition, "recordSeatObservation" | "readSeatAssignments"> {
    const installation = installationFixture();
    return {
      recordSeatObservation: new RecordSeatObservationUseCase({
        observations: new SeatObservationRepositoryAdapter({ stateDir }),
        attempts: new AttemptRepositoryAdapter({ stateDir }),
        isProxy: types.isProxy,
        nowIso: () => NOW,
        mintObservationId: () => MINTED_OBSERVATION_ID,
        observationCooldownMinutes: OBSERVATION_COOLDOWN_MINUTES,
      }),
      readSeatAssignments: new ReadSeatAssignmentsUseCase({
        workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir, readOnly: true }),
        attemptRepo: new AttemptRepositoryAdapter({ stateDir, readOnly: true }),
        seatCatalog: new SeatCatalogAdapter(installation),
        seatTicketRepo: new SeatTicketRepositoryAdapter({ stateDir, readOnly: true }),
        seatObservationRepo: new SeatObservationRepositoryAdapter({ stateDir, readOnly: true }),
        executionJournal: new ExecutionJournalAdapter({ stateDir, readOnly: true }),
        seatsPolicy: resolveSeatsPolicy(installation.policy),
        isProxy: types.isProxy,
        nowIso: () => NOW,
      }),
    };
  }

  /** The configured composition, seat use cases fixed-clock, before stubbing. */
  function configuredBase(): WorkComposition {
    return {
      ...createConfiguredWorkComposition({
        stateDir: tempDir,
        installation: installationFixture(),
      }),
      ...deterministicSeatUseCases(tempDir),
    };
  }

  /** The configured composition with the seat use cases replaced by stubs. */
  function configureStubs(
    stubs: Partial<Pick<WorkComposition, "recordSeatObservation" | "readSeatAssignments">>,
  ): void {
    configureWorkComposition({
      ...configuredBase(),
      ...stubs,
    });
  }

  async function seedState(attempt: AttemptRecord = attemptRecord()): Promise<void> {
    await new WorkOrderRepositoryAdapter({ stateDir: tempDir }).saveWorkOrder(WORK_ORDER);
    await new AttemptRepositoryAdapter({ stateDir: tempDir }).saveAttempt(attempt);
  }

  const refused = (
    code: Extract<RecordSeatObservationResult, { outcome: "refused" }>["code"],
  ): RecordSeatObservationResult => ({
    outcome: "refused",
    code,
    reason: "stub",
  });

  describe("POST /v1/seats/observations", () => {
    it("POST /v1/seats/observations returns 501 when unconfigured", async () => {
      const res = await post(observationBody());
      expect(res.status).toBe(501);
      expect(res.body.code).toBe("NOT_IMPLEMENTED");
      expect(res.body.result).toBeNull();
      expect(readdirSync(tempDir)).toEqual([]);
    });

    it("POST /v1/seats/observations returns 501 without a durable state dir", async () => {
      configure();
      const res = await post(observationBody());
      expect(res.status).toBe(501);
      expect(res.body.code).toBe("NOT_IMPLEMENTED");
      expect(res.body.result).toBeNull();
    });

    it("POST /v1/seats/observations records an observation and sets via server-side", async () => {
      configure({ stateDir: tempDir });
      await seedState();
      const res = await post(observationBody());
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      const result = res.body.result as {
        outcome: string;
        observation: { via: string; seatId: string; outcome: string; observationId: string };
        cooling: boolean;
      };
      expect(result.outcome).toBe("recorded");
      expect(result.observation.via).toBe("mcp");
      expect(result.observation.seatId).toBe("impl-a");
      expect(result.observation.outcome).toBe("rate-limited");
      expect(result.observation.observationId).toBe(MINTED_OBSERVATION_ID);
      expect(result.cooling).toBe(true);
      expect(await new SeatObservationRepositoryAdapter({ stateDir: tempDir }).listSeatObservations()).toHaveLength(1);
    });

    it("POST /v1/seats/observations rejects caller-supplied via and sets via server-side", async () => {
      configure({ stateDir: tempDir });
      await seedState();
      const rejected = await post(observationBody({ via: "cli" }));
      expect(rejected.status).toBe(400);
      expect(rejected.body.code).toBe("INVALID_REQUEST");
      expect(rejected.body.result).toEqual({ outcome: "refused", code: "invalid-input" });
      expect(rejected.text).not.toContain("cli");

      const recorded = await post(observationBody());
      expect(recorded.status).toBe(200);
      const result = recorded.body.result as { observation: { via: string } };
      expect(result.observation.via).toBe("mcp");
    });

    it("POST /v1/seats/observations returns duplicate without re-recording", async () => {
      configure({ stateDir: tempDir });
      await seedState();
      const first = await post(observationBody({ observationId: "obs-dup-1" }));
      expect(first.status).toBe(200);
      expect(first.body.result?.outcome).toBe("recorded");
      const second = await post(observationBody({ observationId: "obs-dup-1" }));
      expect(second.status).toBe(200);
      expect(second.body.code).toBe("OK");
      const result = second.body.result as {
        outcome: string;
        cooling: boolean;
        observation: { observationId: string };
      };
      expect(result.outcome).toBe("duplicate");
      expect(result.cooling).toBe(false);
      expect(result.observation.observationId).toBe("obs-dup-1");
      expect(await new SeatObservationRepositoryAdapter({ stateDir: tempDir }).listSeatObservations()).toHaveLength(1);
    });

    it("POST /v1/seats/observations returns duplicate for an active cooldown window with a different observation id", async () => {
      configure({ stateDir: tempDir });
      await seedState();
      const first = await post(observationBody({ observationId: "obs-win-1", observedAtIso: NOW }));
      expect(first.status).toBe(200);
      expect(first.body.result?.outcome).toBe("recorded");
      const second = await post(observationBody({ observationId: "obs-win-2", observedAtIso: NOW }));
      expect(second.status).toBe(200);
      expect(second.body.code).toBe("OK");
      const result = second.body.result as {
        outcome: string;
        cooling: boolean;
        observation: { observationId: string };
      };
      expect(result.outcome).toBe("duplicate");
      expect(result.cooling).toBe(false);
      expect(result.observation.observationId).toBe("obs-win-2");
    });

    it("POST /v1/seats/observations dryRun validates without writing", async () => {
      configure({ stateDir: tempDir });
      await seedState();
      const before = snapshotDir(tempDir);
      const res = await post(observationBody({ dryRun: true }));
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      const result = res.body.result as {
        outcome: string;
        wouldCool: boolean;
        observation: { via: string };
      };
      expect(result.outcome).toBe("dry-run");
      expect(result.wouldCool).toBe(true);
      expect(result.observation.via).toBe("mcp");
      expect(snapshotDir(tempDir)).toEqual(before);
      expect(await new SeatObservationRepositoryAdapter({ stateDir: tempDir }).listSeatObservations()).toEqual([]);
    });

    it("POST /v1/seats/observations rejects array, null, and invalid JSON bodies", async () => {
      configure({ stateDir: tempDir });
      for (const body of ["[]", "null", `{ not json ${HOSTILE}`]) {
        const res = await post(body);
        expect(res.status, body).toBe(400);
        expect(res.body.code, body).toBe("INVALID_REQUEST");
        expect(res.text, body).not.toContain(HOSTILE);
      }
    });

    it("POST /v1/seats/observations refuses oversized body with 413", async () => {
      configure({ stateDir: tempDir });
      const res = await post(JSON.stringify({ pad: "x".repeat(65 * 1024) }));
      expect(res.status).toBe(413);
      expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
      expect(res.body.result).toBeNull();
    });

    it("POST /v1/seats/observations refuses non-boolean dryRun", async () => {
      configure({ stateDir: tempDir });
      for (const dryRun of ["true", 1, null]) {
        const res = await post(observationBody({ dryRun }));
        expect(res.status, String(dryRun)).toBe(400);
        expect(res.body.code, String(dryRun)).toBe("INVALID_REQUEST");
        expect(res.body.result, String(dryRun)).toBeNull();
      }
    });

    it("POST /v1/seats/observations rejects nowIso and unexpected body keys", async () => {
      configure({ stateDir: tempDir });
      await seedState();
      for (const extra of [{ nowIso: NOW }, { [HOSTILE]: 1 }]) {
        const res = await post(observationBody(extra));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("INVALID_REQUEST");
        expect(res.body.result).toEqual({ outcome: "refused", code: "invalid-input" });
        expect(res.text).not.toContain(HOSTILE);
      }
    });

    it("POST /v1/seats/observations returns 404 for missing subject", async () => {
      configure({ stateDir: tempDir });
      const res = await post(observationBody());
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
      expect(res.body.result).toEqual({ outcome: "refused", code: "subject-not-found" });
    });

    it("POST /v1/seats/observations returns 404 for a missing review request subject", async () => {
      // The lane-run stores are wired but hold no run, so no review request
      // intent carries the id: the real subject check answers subject-not-found.
      configureStubs({
        recordSeatObservation: {
          execute: (input, via, options) =>
            new RecordSeatObservationUseCase({
              observations: new SeatObservationRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
              attempts: new AttemptRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
              runRepo: new LaneRunRepositoryAdapter({ stateDir: tempDir, readOnly: true }),
              runJournal: new LaneRunJournalAdapter({ stateDir: tempDir, readOnly: true }),
              isProxy: types.isProxy,
              nowIso: () => NOW,
              mintObservationId: () => MINTED_OBSERVATION_ID,
              observationCooldownMinutes: OBSERVATION_COOLDOWN_MINUTES,
            }).execute(input, via, options),
        },
      });
      const res = await post(observationBody({ subject: { reviewRequestId: "req-missing" } }));
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
      expect(res.body.result).toEqual({ outcome: "refused", code: "subject-not-found" });
      expect(res.text).not.toContain("req-missing");
    });

    it("POST /v1/seats/observations returns 409 on seat-mismatch and subject-has-result", async () => {
      configure({ stateDir: tempDir });
      await seedState(
        attemptRecord({ seatSelection: { ...IMPL_SEAT, seatId: "impl-b", model: "opencode/model-b" } }),
      );
      const mismatch = await post(observationBody());
      expect(mismatch.status).toBe(409);
      expect(mismatch.body.code).toBe("CONFLICT");
      expect(mismatch.body.result).toEqual({ outcome: "refused", code: "seat-mismatch" });

      await new AttemptRepositoryAdapter({ stateDir: tempDir }).saveAttempt(
        attemptRecord({ id: "attempt-done", state: "collected" }),
      );
      const done = await post(
        observationBody({ subject: { attemptId: "attempt-done" } }),
      );
      expect(done.status).toBe(409);
      expect(done.body.code).toBe("CONFLICT");
      expect(done.body.result).toEqual({ outcome: "refused", code: "subject-has-result" });
    });

    it("POST /v1/seats/observations maps not-wired to 501 and store/clock errors to 503", async () => {
      for (const code of ["not-wired", "store-error", "clock-error"] as const) {
        configureStubs({ recordSeatObservation: { execute: async () => refused(code) } });
        const status = code === "not-wired" ? 501 : 503;
        const envelopeCode = code === "not-wired" ? "NOT_IMPLEMENTED" : "STORE_UNAVAILABLE";
        const res = await post(observationBody());
        expect(res.status, code).toBe(status);
        expect(res.body.code, code).toBe(envelopeCode);
        expect(res.body.result, code).toEqual({ outcome: "refused", code });
      }
    });

    it("POST /v1/seats/observations refuses Proxy and throwing-getter payloads without crashing", async () => {
      const base = configuredBase();
      await seedState();
      /** An own accessor whose getter throws when the snapshot reads it. */
      const throwingGetterInput = (): Record<string, unknown> => {
        const hostile = { ...observationBody() } as Record<string, unknown>;
        Object.defineProperty(hostile, "seatId", {
          get() {
            throw new Error(`boom ${SECRET_PATH}`);
          },
          enumerable: true,
          configurable: true,
        });
        return hostile;
      };
      const cases: ReadonlyArray<[string, WorkComposition["recordSeatObservation"]]> = [
        [
          "proxy",
          {
            execute: async (input) =>
              base.recordSeatObservation.execute(
                new Proxy(input as object, {
                  get(target, key) {
                    if (key === "seatId") {
                      throw new Error(`boom ${SECRET_PATH}`);
                    }
                    return Reflect.get(target, key);
                  },
                }),
                "mcp",
              ),
          },
        ],
        [
          "accessor-getter",
          {
            execute: async () => base.recordSeatObservation.execute(throwingGetterInput(), "mcp"),
          },
        ],
      ];
      for (const [label, stub] of cases) {
        configureStubs({ recordSeatObservation: stub });
        const res = await post(observationBody());
        expect(res.status, label).toBe(400);
        expect(res.body.code, label).toBe("INVALID_REQUEST");
        expect(res.body.result, label).toEqual({ outcome: "refused", code: "invalid-input" });
        expect(res.text, label).not.toContain("boom");
        expect(res.text, label).not.toContain("MARK-SECRET-PATH");
      }
    });

    it("POST /v1/seats/observations returns bare 500 INTERNAL_ERROR on unexpected throw", async () => {
      configureStubs({
        recordSeatObservation: {
          execute: async () => {
            throw new Error(`boom ${SECRET_PATH}`);
          },
        },
      });
      const res = await post(observationBody());
      expect(res.status).toBe(500);
      expect(res.body.code).toBe("INTERNAL_ERROR");
      expect(res.body.result).toBeNull();
      expect(res.text).not.toContain("boom");
      expect(res.text).not.toContain("MARK-SECRET-PATH");
    });
  });

  describe("GET /v1/work-orders/:id/seats", () => {
    it("GET /v1/work-orders/:id/seats returns 501 when unconfigured", async () => {
      const res = await get(WORK_ORDER_ID);
      expect(res.status).toBe(501);
      expect(res.body.code).toBe("NOT_IMPLEMENTED");
      expect(res.body.result).toBeNull();
    });

    it("GET /v1/work-orders/:id/seats returns the implementer with cooling-observed after an observation", async () => {
      configure({ stateDir: tempDir });
      await seedState(
        attemptRecord({
          seatSelection: IMPL_SEAT,
          runner: { kind: "opencode", remotePort: 46000, host: null, agent: "lane", model: "opencode/model-a", variant: null },
        }),
      );
      const before = await get(WORK_ORDER_ID);
      expect(before.status).toBe(200);
      expect(before.body.code).toBe("OK");
      const found = before.body.result as {
        outcome: string;
        workOrderId: string;
        implementers: Array<{ seatId: string; cooling: Record<string, unknown> | null }>;
        reviews: unknown[];
      };
      expect(found.outcome).toBe("found");
      expect(found.workOrderId).toBe(WORK_ORDER_ID);
      expect(found.implementers[0].seatId).toBe("impl-a");
      expect(found.implementers[0].cooling).toBeNull();

      const recorded = await new SeatObservationRepositoryAdapter({ stateDir: tempDir }).appendSeatObservation({
        version: 1,
        observationId: "obs-cool-1",
        seatId: "impl-a",
        outcome: "rate-limited",
        observedAtIso: NOW,
        subject: { attemptId: ATTEMPT_ID },
        via: "mcp",
      });
      expect(recorded).toBe("appended");

      const after = await get(WORK_ORDER_ID);
      expect(after.status).toBe(200);
      const cooled = after.body.result as typeof found;
      expect(cooled.implementers[0].cooling).toMatchObject({
        reason: "cooling-observed",
        observationId: "obs-cool-1",
      });
      expect(after.body.code).toBe("OK");
    });

    it("GET /v1/work-orders/:id/seats passes review rows through unchanged", async () => {
      const reviewRow = {
        attemptId: ATTEMPT_ID,
        candidateHeadSha: HEAD,
        kind: "code-review",
        seatId: "impl-a",
        model: null,
        receiptId: null,
        requestId: "req-1",
        verdict: null,
        familyCheck: "unknown",
      } satisfies ReviewSeatAssignment;
      configureStubs({
        readSeatAssignments: {
          execute: async () => ({
            outcome: "found",
            workOrderId: WORK_ORDER_ID,
            projectId: PROJECT,
            implementers: [],
            reviews: [reviewRow],
            familyRuleHolds: "unknown",
          }),
        },
      });
      const res = await get(WORK_ORDER_ID);
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      const result = res.body.result as { outcome: string; reviews: Array<Record<string, unknown>> };
      expect(result.outcome).toBe("found");
      expect(result.reviews).toEqual([reviewRow]);
    });

    it("GET /v1/work-orders/:id/seats rejects invalid route parameters with 400", async () => {
      configure({ stateDir: tempDir });
      // A bare dot segment no longer needs a client excuse: the synthetic
      // request hands the path to the router verbatim, so `.`, `..`,
      // malformed percent-encoding and control characters all reach
      // routeParam and are refused with 400, never echoed.
      for (const id of [".", "..", "%zz", "%0a"]) {
        const res = await get(id);
        expect(res.status, id).toBe(400);
        expect(res.body.code, id).toBe("INVALID_REQUEST");
        expect(res.body.result, id).toBeNull();
        expect(res.text, id).not.toContain(id);
      }
    });

    it("GET /v1/work-orders/:id/seats returns 400 on rejected workOrderId", async () => {
      configureStubs({
        readSeatAssignments: {
          execute: async () => ({ outcome: "rejected", reason: "workOrderId must be a non-empty string" }),
        },
      });
      const res = await get(WORK_ORDER_ID);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_REQUEST");
      expect(res.body.result).toBeNull();
    });

    it("GET /v1/work-orders/:id/seats returns 404 for unknown work order", async () => {
      configure({ stateDir: tempDir });
      await seedState();
      const res = await get("wo-seats-missing");
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
      expect(res.body.result).toBeNull();
      expect(res.text).not.toContain("wo-seats-missing");
    });

    it("GET /v1/work-orders/:id/seats returns 503 on unavailable store or clock", async () => {
      configureStubs({
        readSeatAssignments: {
          execute: async () => ({ outcome: "unavailable", reason: `corrupt store at ${SECRET_PATH}` }),
        },
      });
      const res = await get(WORK_ORDER_ID);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("STORE_UNAVAILABLE");
      expect(res.body.result).toBeNull();
      expect(res.text).not.toContain("MARK-SECRET-PATH");
    });

    it("GET /v1/work-orders/:id/seats refuses Proxy and throwing-getter inputs without crashing", async () => {
      const base = configuredBase();
      await seedState();
      /** An own accessor whose getter throws when the snapshot reads it. */
      const throwingGetterInput = (): Record<string, unknown> => {
        const hostile = { workOrderId: WORK_ORDER_ID } as Record<string, unknown>;
        Object.defineProperty(hostile, "workOrderId", {
          get() {
            throw new Error(`boom ${SECRET_PATH}`);
          },
          enumerable: true,
          configurable: true,
        });
        return hostile;
      };
      const cases: ReadonlyArray<[string, WorkComposition["readSeatAssignments"]]> = [
        [
          "proxy",
          {
            execute: async (input) =>
              base.readSeatAssignments.execute(
                new Proxy(input as object, {
                  get(target, key) {
                    if (key === "workOrderId") {
                      throw new Error(`boom ${SECRET_PATH}`);
                    }
                    return Reflect.get(target, key);
                  },
                }),
              ),
          },
        ],
        [
          "accessor-getter",
          {
            execute: async () => base.readSeatAssignments.execute(throwingGetterInput()),
          },
        ],
      ];
      for (const [label, stub] of cases) {
        configureStubs({ readSeatAssignments: stub });
        const res = await get(WORK_ORDER_ID);
        expect(res.status, label).toBe(400);
        expect(res.body.code, label).toBe("INVALID_REQUEST");
        expect(res.body.result, label).toBeNull();
        expect(res.text, label).not.toContain("boom");
        expect(res.text, label).not.toContain("MARK-SECRET-PATH");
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
      const res = await get(WORK_ORDER_ID);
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
