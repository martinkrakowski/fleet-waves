/**
 * The API fix path reads the seat-health marks: a fix seat whose credential
 * key is marked on every opencode lane host is held back when the
 * installation asks for it. The marks are read only; the store is never
 * written, and a store that cannot be read holds no seat back.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseInstallation, type FleetInstallation } from "@fleet/installation";
import {
  AttemptRepositoryAdapter,
  SeatHealthStoreAdapter,
  type AttemptRecord,
  type SeatPlanProps,
} from "@fleet/work-execution";

import { createConfiguredWorkComposition, type WorkComposition } from "./composition.js";

const NOW = "2026-12-20T08:00:00.000Z";
const PRIOR_ID = "att-prior-1";
const FIX_ID = "att-fix-1";
const WORK_ORDER_ID = "wo-seat-health-1";
const HEALTH_FILE = "seat-health.json";

/** The lane's frozen seat plan: two fix seats, the first one on the `acme` provider. */
const SEAT_PLAN: SeatPlanProps = {
  version: 1,
  "first-pass": [{ id: "fix-a", model: "acme/model-a", tool: "opencode" }],
  fix: [
    { id: "fix-a", model: "acme/model-a", tool: "opencode" },
    { id: "fix-b", model: "beta/model-b", tool: "opencode" },
  ],
  review: [],
};

/** The collected first pass the fix round follows. */
function priorAttempt(): AttemptRecord {
  return {
    id: PRIOR_ID,
    workOrderId: WORK_ORDER_ID,
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: "/srv/fleet/worktrees/wo-seat-health-1",
    baseCommit: "a".repeat(40),
    state: "collected",
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatPlan: SEAT_PLAN,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

interface InstallationOptions {
  readonly skipUnhealthySeatKeys?: boolean;
  /** An agy lane host beside the opencode ones. */
  readonly withAgyLaneHost?: boolean;
}

/**
 * One installation with two opencode lane hosts, one orchestrator host and,
 * on demand, one agy lane host: only the opencode lane hosts judge a marked
 * seat.
 */
function installationFixture(options: InstallationOptions = {}): FleetInstallation {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: "none" },
    hosts: {
      "orch-1": {
        transport: "local",
        worktreeRoot: "/srv/fleet/worktrees",
        roles: ["orchestrator", "verifier"],
        runner: { kind: "opencode", port: 46001 },
      },
      "lane-1": {
        transport: "local",
        worktreeRoot: "/srv/fleet/worktrees",
        roles: ["lane-runner"],
        runner: { kind: "opencode", port: 46002 },
      },
      "lane-2": {
        transport: "local",
        worktreeRoot: "/srv/fleet/worktrees",
        roles: ["lane-runner"],
        runner: { kind: "opencode", port: 46003 },
      },
      ...(options.withAgyLaneHost === true
        ? {
            "lane-agy": {
              transport: "local",
              worktreeRoot: "/srv/fleet/worktrees",
              roles: ["lane-runner"],
              runner: { kind: "agy", port: 46004, agyMode: "edit-only" },
            },
          }
        : {}),
    },
    seats: [
      {
        id: "fix-a",
        tool: "opencode",
        model: "acme/model-a",
        roles: ["implementer"],
        costClass: "paid",
      },
      {
        id: "fix-b",
        tool: "opencode",
        model: "beta/model-b",
        roles: ["implementer"],
        costClass: "paid",
      },
    ],
    chains: {
      implementer: [{ seatId: "fix-a" }, { seatId: "fix-b" }],
      fix: [{ seatId: "fix-a" }, { seatId: "fix-b" }],
    },
    policy: { seats: { skipUnhealthySeatKeys: options.skipUnhealthySeatKeys ?? false } },
  });
  if (!parsed.ok) {
    throw new Error(`test installation failed to parse: ${JSON.stringify(parsed.errors)}`);
  }
  return parsed.installation;
}

/** The seat-health store with one mark per named host. */
function healthFile(marks: readonly string[]): string {
  return JSON.stringify({
    version: 1,
    revision: 1,
    marks: marks.map((key) => ({
      key,
      markedAtIso: NOW,
      code: "provider-billing",
      lastProbeAtIso: null,
    })),
    cleared: [],
  });
}

describe("the fix path and the seat-health marks", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "fleet-api-seat-health-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function seedPriorAttempt(): Promise<void> {
    await new AttemptRepositoryAdapter({ stateDir }).saveAttempt(priorAttempt());
  }

  /** The fix seat the prepared attempt was bound to; null when it was refused. */
  async function preparedSeatId(composition: WorkComposition): Promise<string | null> {
    const prepared = await composition.prepareFixAttempt.execute({
      fixAttemptId: FIX_ID,
      workOrderId: WORK_ORDER_ID,
      priorAttemptId: PRIOR_ID,
      numberedFixes: ["re-run the gate after the wiring change"],
    });
    expect(prepared.outcome).toBe("prepared");
    if (prepared.outcome !== "prepared") {
      return null;
    }
    return prepared.attempt.seatSelection?.seatId ?? null;
  }

  it("skips a fix seat marked unhealthy on every opencode lane host when skipUnhealthySeatKeys is true", async () => {
    // The mark holds on both opencode lane hosts: the first fix seat's
    // credential is refused everywhere a lane may run.
    writeFileSync(
      join(stateDir, HEALTH_FILE),
      healthFile(["acme|opencode@lane-1", "acme|opencode@lane-2"]),
    );
    await seedPriorAttempt();
    const composition = createConfiguredWorkComposition({
      stateDir,
      installation: installationFixture({ skipUnhealthySeatKeys: true }),
    });
    expect(await preparedSeatId(composition)).toBe("fix-b");
  });

  it("does not skip a fix seat marked on only some opencode lane hosts", async () => {
    // The mark holds on one opencode lane host only: it says nothing about
    // the other one, so the seat is still given.
    writeFileSync(join(stateDir, HEALTH_FILE), healthFile(["acme|opencode@lane-1"]));
    await seedPriorAttempt();
    const composition = createConfiguredWorkComposition({
      stateDir,
      installation: installationFixture({ skipUnhealthySeatKeys: true }),
    });
    expect(await preparedSeatId(composition)).toBe("fix-a");
  });

  it("does not skip a marked fix seat when skipUnhealthySeatKeys is false", async () => {
    writeFileSync(
      join(stateDir, HEALTH_FILE),
      healthFile(["acme|opencode@lane-1", "acme|opencode@lane-2"]),
    );
    await seedPriorAttempt();
    const load = vi.spyOn(SeatHealthStoreAdapter.prototype, "load");
    const composition = createConfiguredWorkComposition({
      stateDir,
      installation: installationFixture({ skipUnhealthySeatKeys: false }),
    });
    expect(await preparedSeatId(composition)).toBe("fix-a");
    // The switch is off: the marks are not even read.
    expect(load).not.toHaveBeenCalled();
  });

  it("ignores non-opencode and non-lane-runner hosts when judging marked fix seats", async () => {
    // The mark holds on every opencode lane host and on nothing else: the
    // agy lane host and the orchestrator host are no opencode lane hosts, so
    // they are not judged and the seat is held back.
    writeFileSync(
      join(stateDir, HEALTH_FILE),
      healthFile(["acme|opencode@lane-1", "acme|opencode@lane-2"]),
    );
    await seedPriorAttempt();
    const composition = createConfiguredWorkComposition({
      stateDir,
      installation: installationFixture({
        skipUnhealthySeatKeys: true,
        withAgyLaneHost: true,
      }),
    });
    expect(await preparedSeatId(composition)).toBe("fix-b");
  });

  it("leaves a malformed seat-health store untouched and prepares a fix without health skipping", async () => {
    const file = join(stateDir, HEALTH_FILE);
    writeFileSync(file, "{ not json");
    await seedPriorAttempt();
    const composition = createConfiguredWorkComposition({
      stateDir,
      installation: installationFixture({ skipUnhealthySeatKeys: true }),
    });
    // The marks advise: a store that cannot be read names no seat.
    expect(await preparedSeatId(composition)).toBe("fix-a");
    // The store is read only: the damaged file stays as it was and is not
    // moved aside.
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(readdirSync(stateDir).filter((name) => name.includes(HEALTH_FILE))).toEqual([HEALTH_FILE]);
  });

  it("prepares a fix attempt without a durable state directory", async () => {
    const load = vi.spyOn(SeatHealthStoreAdapter.prototype, "load");
    const prior = priorAttempt();
    // Without a state directory the attempt store is in memory, so the store
    // itself answers for the prior attempt.
    vi.spyOn(AttemptRepositoryAdapter.prototype, "findAttemptById").mockImplementation(
      async (attemptId: string) => (attemptId === PRIOR_ID ? prior : null),
    );
    vi.spyOn(AttemptRepositoryAdapter.prototype, "listAttemptsByWorkOrder").mockResolvedValue([prior]);
    const composition = createConfiguredWorkComposition({
      installation: installationFixture({ skipUnhealthySeatKeys: true }),
    });
    expect(await preparedSeatId(composition)).toBe("fix-a");
    // There is no store to read without a state directory.
    expect(load).not.toHaveBeenCalled();
    // A blank state directory is no state directory either: the composition
    // is built without a seat-health store.
    expect(() => createConfiguredWorkComposition({ stateDir: "   " })).not.toThrow();
  });
});
