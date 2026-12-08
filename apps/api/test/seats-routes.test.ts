/**
 * SR7-r3a: `GET /v1/seats` and `GET /v1/seats/next` over the read-only seat
 * catalogue and seat preview use cases. Both routes only read: the stores they
 * touch are opened read-only, so a malformed file is reported unreadable and
 * never quarantined, and no corrupt-ticket attention item is ever raised.
 * Requests go through the h3 web handler in process: no socket, no timer.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toWebHandler, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { parseInstallation, type FleetInstallation } from "@fleet/installation";
import { SeatCatalogAdapter, WorkOrderRepositoryAdapter } from "@fleet/work-execution";
import type { WorkOrderRecord } from "@fleet/work-execution";
import { ReadSeatCatalogUseCase } from "@fleet/work-execution/use-cases";

import { requiredScope } from "../server/wiring/route-scopes.js";
import {
  configureWorkComposition,
  createConfiguredWorkComposition,
  type WorkComposition,
} from "../server/wiring/work/composition.js";

const NOW = "2026-12-08T10:00:00.000Z";
const PROJECT = "project-seats-1";
const OTHER_PROJECT = "project-seats-2";
const WORK_ORDER_ID = "wo-seats-1";
const HOSTILE = "MARK-HOSTILE-INPUT";
const SECRET_PATH = "/srv/secret/MARK-SECRET-PATH/store.json";

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: PROJECT,
  taskId: "task-seats-1",
  laneId: "lane-seats-1",
  repository: "example/repo",
  baseCommit: "a".repeat(40),
  ownedPaths: [],
  policyRevision: "policy-seats-1",
  prerequisiteWorkOrderIds: [],
  state: "reviewing",
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

interface InstallationOptions {
  readonly maxLanes?: number;
  readonly implementerHealth?: "healthy" | "unhealthy";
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
        runner: {
          kind: "opencode",
          port: 46000,
          ...(options.maxLanes !== undefined ? { maxLanes: options.maxLanes } : {}),
        },
      },
    },
    seats: [
      {
        id: "impl-a",
        tool: "opencode",
        model: "opencode/model-a",
        roles: ["implementer"],
        costClass: "paid",
        ...(options.implementerHealth !== undefined ? { health: options.implementerHealth } : {}),
      },
      {
        id: "impl-b",
        tool: "opencode",
        model: "opencode/model-b",
        roles: ["implementer"],
        costClass: "paid",
        ...(options.implementerHealth !== undefined ? { health: options.implementerHealth } : {}),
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
  });
  if (!parsed.ok) {
    throw new Error(`test installation failed to parse: ${JSON.stringify(parsed.errors)}`);
  }
  return parsed.installation;
}

/** Every file in the directory with its bytes, so a GET that writes or moves anything shows up. */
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

describe("seat routes", () => {
  let tempDir: string;
  let webHandler: (request: Request) => Promise<Response>;
  let seatsGet: EventHandler;
  let nextGet: EventHandler;

  beforeAll(async () => {
    seatsGet = (await import("../server/routes/v1/seats/index.get.js")).default;
    nextGet = (await import("../server/routes/v1/seats/next.get.js")).default;
  });

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-seats-test-"));
    configureWorkComposition(null);
    const app = createApp();
    const router = createRouter();
    router.get("/v1/seats", eventHandler((event) => seatsGet(event)));
    router.get("/v1/seats/next", eventHandler((event) => nextGet(event)));
    app.use(router.handler);
    webHandler = toWebHandler(app);
  });

  afterEach(() => {
    configureWorkComposition(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function get(path: string): Promise<{ status: number; text: string; body: Envelope }> {
    const response = await webHandler(new Request(`http://localhost${path}`));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Envelope };
  }

  function configure(options: { installation?: FleetInstallation } = {}): void {
    configureWorkComposition({ stateDir: tempDir, ...options });
  }

  /** The configured composition with its seat use cases replaced by stubs. */
  function configureStubs(stubs: Partial<Pick<WorkComposition, "readSeatCatalog" | "previewSeatSelection">>): void {
    configureWorkComposition({ ...createConfiguredWorkComposition({ stateDir: tempDir }), ...stubs });
  }

  async function seedWorkOrder(record: WorkOrderRecord = WORK_ORDER): Promise<void> {
    await new WorkOrderRepositoryAdapter({ stateDir: tempDir }).saveWorkOrder(record);
  }

  const nextQuery = (extra = ""): string => `/v1/seats/next?projectId=${PROJECT}&role=first-pass${extra}`;

  describe("GET /v1/seats", () => {
    it("GET /v1/seats returns unknown not-wired when unconfigured", async () => {
      const res = await get("/v1/seats");
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      expect(res.body.result).toEqual({ outcome: "unknown", reason: "not-wired" });
    });

    it("answers the catalogue, plan, unhealthy seats and defaulted policy", async () => {
      configure({ installation: installationFixture() });
      const before = snapshotDir(tempDir);
      const res = await get("/v1/seats");
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      const result = res.body.result as {
        outcome: string;
        plan: Record<string, Array<{ id: string }>>;
        unhealthySeatIds: string[];
        policy: unknown;
      };
      expect(result.outcome).toBe("ok");
      expect(result.plan["first-pass"].map((seat) => seat.id)).toEqual(["impl-a", "impl-b"]);
      expect(result.plan.review.map((seat) => seat.id)).toEqual(["rev-a"]);
      expect(result.unhealthySeatIds).toEqual([]);
      expect(result.policy).toEqual({
        rotate: [],
        cooldownMinutes: 60,
        observationCooldownMinutes: 0,
      });
      expect(snapshotDir(tempDir)).toEqual(before);
    });

    it("reports unhealthy seats from the catalogue", async () => {
      configure({ installation: installationFixture({ implementerHealth: "unhealthy" }) });
      const res = await get("/v1/seats");
      expect(res.status).toBe(200);
      expect(res.body.result?.unhealthySeatIds).toEqual(["impl-a", "impl-b"]);
    });

    it("GET /v1/seats reports absent catalog without defaulting", async () => {
      configure();
      const res = await get("/v1/seats");
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      expect(res.body.result?.outcome).toBe("absent");
      expect(res.body.result).not.toHaveProperty("catalog");
      expect(res.body.result).not.toHaveProperty("plan");
    });

    it("GET /v1/seats reports unknown on malformed catalog or non-array seats", async () => {
      const throwing = {
        get seats(): never {
          throw new Error(SECRET_PATH);
        },
      };
      for (const source of [{ seats: "not-an-array" }, { chains: "not-an-object" }, throwing]) {
        configureStubs({
          readSeatCatalog: new ReadSeatCatalogUseCase({ seatCatalog: new SeatCatalogAdapter(source) }),
        });
        const res = await get("/v1/seats");
        expect(res.status).toBe(200);
        expect(res.body.code).toBe("OK");
        expect(res.body.result?.outcome).toBe("unknown");
        expect(res.text).not.toContain("MARK-SECRET-PATH");
      }
    });

    it("rejects unexpected query keys on GET /v1/seats", async () => {
      configure({ installation: installationFixture() });
      for (const query of [`?${HOSTILE}=1`, "?nowIso=2026-12-08T10:00:00.000Z", "?role=review"]) {
        const res = await get(`/v1/seats${query}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("INVALID_REQUEST");
        expect(res.body.result).toBeNull();
        expect(res.text).not.toContain(HOSTILE);
      }
    });
  });

  describe("GET /v1/seats/next", () => {
    it("GET /v1/seats/next returns 501 not-wired when unconfigured", async () => {
      const res = await get(nextQuery());
      expect(res.status).toBe(501);
      expect(res.body.code).toBe("NOT_IMPLEMENTED");
      expect(res.body.result).toEqual({ outcome: "refused", reason: "not-wired" });

      const invalid = await get("/v1/seats/next?role=first-pass");
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe("INVALID_REQUEST");
    });

    it("selects the first rotation seat for an implementer role with its starting line", async () => {
      configure({ installation: installationFixture({ maxLanes: 2 }) });
      const res = await get(nextQuery());
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      const result = res.body.result as {
        outcome: string;
        seatIndex: number;
        seat: { id: string; costClass: string; billing: string };
        fallbackChain: Array<{ id: string }>;
        startingSeatLine: string;
        busyUnknown: boolean;
        ticket: unknown;
      };
      expect(result.outcome).toBe("selected");
      expect(result.seatIndex).toBe(0);
      expect(result.seat.id).toBe("impl-a");
      expect(result.seat.costClass).toBe("paid");
      expect(result.fallbackChain.map((seat) => seat.id)).toEqual(["impl-b"]);
      expect(result.startingSeatLine).toBe("Starting seat: impl-a (opencode/model-a on opencode)");
      expect(result.busyUnknown).toBe(false);
      expect(result.ticket).toBeNull();
    });

    it("selects a review seat and parses a numeric round", async () => {
      configure({ installation: installationFixture({ maxLanes: 2 }) });
      const res = await get(`/v1/seats/next?projectId=${PROJECT}&role=review&kind=code-review&round=1`);
      expect(res.status).toBe(200);
      const result = res.body.result as {
        outcome: string;
        seat: { id: string };
        input: { role: string; kind: string; round: number };
      };
      expect(result.outcome).toBe("selected");
      expect(result.seat.id).toBe("rev-a");
      expect(result.input).toMatchObject({ role: "review", kind: "code-review", round: 1 });
    });

    it("answers for a registered work order of the project", async () => {
      configure({ installation: installationFixture({ maxLanes: 2 }) });
      await seedWorkOrder();
      const res = await get(nextQuery(`&workOrderId=${WORK_ORDER_ID}`));
      expect(res.status).toBe(200);
      expect(res.body.result?.outcome).toBe("selected");
    });

    it("never writes or creates a store file on a successful preview", async () => {
      configure({ installation: installationFixture({ maxLanes: 2 }) });
      await seedWorkOrder();
      const before = snapshotDir(tempDir);
      const res = await get(nextQuery(`&workOrderId=${WORK_ORDER_ID}`));
      expect(res.status).toBe(200);
      expect(snapshotDir(tempDir)).toEqual(before);
      expect(readdirSync(tempDir)).not.toContain("seat-tickets.json");
    });

    it("GET /v1/seats/next rejects invalid query parameters with 400", async () => {
      configure({ installation: installationFixture() });
      const queries = [
        "",
        "?role=first-pass",
        `?projectId=${PROJECT}`,
        `?projectId=${PROJECT}&role=${HOSTILE}`,
        `?projectId=${PROJECT}&role=first-pass&kind=code-review`,
        `?projectId=${PROJECT}&role=review&kind=${HOSTILE}`,
        `?projectId=${PROJECT}&role=review&round=${HOSTILE}`,
        `?projectId=${PROJECT}&role=review&round=-1`,
        `?projectId=${PROJECT}&role=review&round=1.5`,
        `?projectId=${PROJECT}&role=review&round=99999999999999999999`,
        `?projectId=${PROJECT}&role=review&round=1&round=2`,
        `?projectId=${PROJECT}&role=first-pass&${HOSTILE}=1`,
        `?projectId=..&role=first-pass`,
      ];
      for (const query of queries) {
        const res = await get(`/v1/seats/next${query}`);
        expect(res.status, query).toBe(400);
        expect(res.body.code, query).toBe("INVALID_REQUEST");
        expect(res.body.result, query).toEqual({ outcome: "refused", reason: "invalid-request" });
        expect(res.text, query).not.toContain(HOSTILE);
      }
    });

    it("refuses stubbed invalid-request payloads without crashing", async () => {
      configureStubs({
        readSeatCatalog: {
          execute: async () => ({ outcome: "unknown", reason: "invalid-request" }),
        },
        previewSeatSelection: {
          execute: async () => ({
            outcome: "refused",
            asOfIso: NOW,
            input: { projectId: "", role: "first-pass" },
            reason: "invalid-request",
            seat: null,
            fallbackChain: [],
            skipped: [],
            ticket: null,
            busyUnknown: false,
            startingSeatLine: null,
          }),
        },
      });
      const seats = await get("/v1/seats");
      expect(seats.status).toBe(400);
      expect(seats.body.code).toBe("INVALID_REQUEST");
      const next = await get(nextQuery());
      expect(next.status).toBe(400);
      expect(next.body.code).toBe("INVALID_REQUEST");
      expect(next.body.result).toEqual({ outcome: "refused", reason: "invalid-request" });
    });

    it("maps every other stubbed refusal reason to a fixed status without echoing it", async () => {
      const refusal = (reason: string) => ({
        outcome: "refused" as const,
        asOfIso: NOW,
        input: { projectId: PROJECT, role: "first-pass" as const },
        reason,
        seat: null,
        fallbackChain: [] as [],
        skipped: [] as [],
        ticket: null,
        busyUnknown: false,
        startingSeatLine: null,
      });
      const cases: Array<[string, number, string, string]> = [
        ["work-order-not-found", 404, "NOT_FOUND", "work-order-not-found"],
        ["not-wired", 501, "NOT_IMPLEMENTED", "not-wired"],
        ["store-unreadable", 503, "STORE_UNAVAILABLE", "store-unreadable"],
        ["clock-unavailable", 503, "STORE_UNAVAILABLE", "clock-unavailable"],
        ["corrupt-ticket-store", 503, "STORE_UNAVAILABLE", "corrupt-ticket-store"],
        [`Cannot read ${SECRET_PATH}`, 503, "STORE_UNAVAILABLE", "unknown"],
      ];
      for (const [reason, status, code, echoed] of cases) {
        configureStubs({ previewSeatSelection: { execute: async () => refusal(reason) } });
        const res = await get(nextQuery());
        expect(res.status, reason).toBe(status);
        expect(res.body.code, reason).toBe(code);
        expect(res.body.result, reason).toEqual({ outcome: "refused", reason: echoed });
        expect(res.text, reason).not.toContain("MARK-SECRET-PATH");
      }
    });

    it("GET /v1/seats/next returns 404 when workOrderId is not found", async () => {
      configure({ installation: installationFixture() });
      await seedWorkOrder({ ...WORK_ORDER, id: "wo-seats-other", projectId: OTHER_PROJECT });

      const unknown = await get(nextQuery("&workOrderId=wo-seats-missing"));
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe("NOT_FOUND");
      expect(unknown.body.result).toEqual({ outcome: "refused", reason: "work-order-not-found" });

      const otherProject = await get(nextQuery("&workOrderId=wo-seats-other"));
      expect(otherProject.status).toBe(404);
      expect(otherProject.body.code).toBe("NOT_FOUND");
      expect(otherProject.text).not.toContain(OTHER_PROJECT);
    });

    it("GET /v1/seats/next returns 503 on unreadable store without mutating disk", async () => {
      const cases: Array<{ file: string; query: string }> = [
        { file: "work-orders.json", query: nextQuery(`&workOrderId=${WORK_ORDER_ID}`) },
        { file: "attempts.json", query: nextQuery() },
        { file: "seat-tickets.json", query: nextQuery() },
        { file: "seat-observations.json", query: nextQuery() },
      ];
      for (const { file, query } of cases) {
        rmSync(tempDir, { recursive: true, force: true });
        mkdirSync(tempDir, { recursive: true });
        configure({ installation: installationFixture({ maxLanes: 2 }) });
        await seedWorkOrder();
        writeFileSync(join(tempDir, file), `{ not json ${HOSTILE}`);
        const before = snapshotDir(tempDir);

        const res = await get(query);
        expect(res.status, file).toBe(503);
        expect(res.body.code, file).toBe("STORE_UNAVAILABLE");
        expect(res.body.result, file).toEqual({ outcome: "refused", reason: "store-unreadable" });
        expect(res.text, file).not.toContain(HOSTILE);
        expect(res.text, file).not.toContain(tempDir);
        // A GET never quarantines or rewrites the malformed file, and adds none.
        expect(snapshotDir(tempDir), file).toEqual(before);
      }
    });

    it("GET /v1/seats/next sets busyUnknown when capacity cannot be proven", async () => {
      // Unreadable reservations file (the execution journal's capacity store):
      // capacity is unknown, never free.
      configure({ installation: installationFixture({ maxLanes: 2 }) });
      writeFileSync(join(tempDir, "reservations.json"), "{ not json");
      const before = snapshotDir(tempDir);
      const unreadable = await get(nextQuery());
      expect(unreadable.status).toBe(200);
      expect(unreadable.body.result?.outcome).toBe("selected");
      expect(unreadable.body.result?.busyUnknown).toBe(true);
      expect(snapshotDir(tempDir)).toEqual(before);

      // A host that declares no maxLanes: capacity is unknown, never free.
      rmSync(join(tempDir, "reservations.json"));
      configure({ installation: installationFixture() });
      const undeclared = await get(nextQuery());
      expect(undeclared.status).toBe(200);
      expect(undeclared.body.result?.outcome).toBe("selected");
      expect(undeclared.body.result?.busyUnknown).toBe(true);
    });

    it("GET /v1/seats/next returns exhausted when all seats are unavailable", async () => {
      configure({ installation: installationFixture({ maxLanes: 2, implementerHealth: "unhealthy" }) });
      const res = await get(nextQuery());
      expect(res.status).toBe(200);
      expect(res.body.code).toBe("OK");
      expect(res.body.result?.outcome).toBe("exhausted");
      expect(res.body.result?.seat).toBeNull();
    });
  });

  describe("scopes and unexpected failures", () => {
    it("requires the read scope on both seat GET routes", () => {
      expect(requiredScope("GET", "/v1/seats")).toBe("read");
      expect(requiredScope("GET", "/v1/seats/")).toBe("read");
      expect(requiredScope("GET", "/v1/seats/next")).toBe("read");
    });

    it("fails closed on unmapped seat method/path combinations", () => {
      expect(requiredScope("POST", "/v1/seats")).toBeNull();
      expect(requiredScope("POST", "/v1/seats/next")).toBeNull();
      expect(requiredScope("PATCH", "/v1/seats")).toBeNull();
      expect(requiredScope("GET", "/v1/seats/next/extra")).toBeNull();
      expect(requiredScope("GET", "/v1/seats/other")).toBeNull();
    });

    it("seat routes return bare 500 INTERNAL_ERROR on unexpected throw", async () => {
      configureStubs({
        readSeatCatalog: {
          execute: async () => {
            throw new Error(`boom ${SECRET_PATH}`);
          },
        },
        previewSeatSelection: {
          execute: async () => {
            throw new Error(`boom ${SECRET_PATH}`);
          },
        },
      });
      for (const path of ["/v1/seats", nextQuery()]) {
        const res = await get(path);
        expect(res.status, path).toBe(500);
        expect(res.body.code, path).toBe("INTERNAL_ERROR");
        expect(res.body.result, path).toBeNull();
        expect(res.text, path).not.toContain("boom");
        expect(res.text, path).not.toContain("MARK-SECRET-PATH");
      }
    });

    it("maps a Not implemented throw to 501 NOT_IMPLEMENTED", async () => {
      configureStubs({
        readSeatCatalog: {
          execute: async () => {
            throw new Error(`Not implemented: ReadSeatCatalog ${SECRET_PATH}`);
          },
        },
        previewSeatSelection: {
          execute: async () => {
            throw new Error(`Not implemented: PreviewSeatSelection ${SECRET_PATH}`);
          },
        },
      });
      for (const path of ["/v1/seats", nextQuery()]) {
        const res = await get(path);
        expect(res.status, path).toBe(501);
        expect(res.body.code, path).toBe("NOT_IMPLEMENTED");
        expect(res.body.result, path).toBeNull();
        expect(res.text, path).not.toContain("MARK-SECRET-PATH");
      }
    });
  });
});
