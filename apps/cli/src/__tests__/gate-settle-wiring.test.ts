/**
 * CLI-boundary tests for the gate settle setting: `gateSettleMs` is validated by
 * `createFleetCliRuntime` and reaches the composed `GatePredicateAdapter`; an omitted
 * setting leaves the adapter default. No process is spawned.
 */

import { describe, expect, it } from "vitest";

import type { FleetInstallation } from "@fleet/installation";

import { createFleetCliRuntime } from "../composition.js";
import { CliUsageError } from "../commands/payload.js";
import { E2E_GATE_SETTLE_MS } from "./e2e/fixture.js";

/** Reads the settle the composed gate's predicate adapter holds (private by type, present at runtime). */
function composedGateSettleMs(runtime: ReturnType<typeof createFleetCliRuntime>): unknown {
  const gate = runtime.execution.attemptGate as unknown as {
    deps?: { gatePredicates?: { gateSettleMs?: unknown } };
  };
  return gate.deps?.gatePredicates?.gateSettleMs;
}

describe("policy.conductor.gateSequence wiring", () => {
  it("reaches the composed gate only as true, and is off without an installation or the key", () => {
    const sequenceOf = (conductor?: object): unknown => {
      const runtime = createFleetCliRuntime(
        conductor === undefined
          ? {}
          : {
              installation: {
                schemaVersion: 2,
                hosts: {
                  local: {
                    transport: "local",
                    worktreeRoot: "/tmp/fleet-gate-sequence-worktrees",
                    roles: ["orchestrator", "lane-runner"],
                    runner: {
                      kind: "opencode",
                      port: 46000,
                      capabilities: {
                        networkEgressRestricted: true,
                        cpuAndMemoryLimited: true,
                        processTreeTermination: true,
                        filesystemScope: "scoped-worktree",
                      },
                    },
                  },
                },
                forge: { mode: "none" },
                policy: { conductor: { enabled: true, ...conductor } },
              } as FleetInstallation,
            },
      );
      const gate = runtime.execution.attemptGate as unknown as {
        deps?: { gatePredicates?: { gateSequence?: unknown } };
      };
      return gate.deps?.gatePredicates?.gateSequence;
    };
    expect(sequenceOf()).toBe(false);
    expect(sequenceOf({})).toBe(false);
    expect(sequenceOf({ gateSequence: false })).toBe(false);
    expect(sequenceOf({ gateSequence: true })).toBe(true);
  });
});

describe("gateSettleMs wiring", () => {
  it("omitting gateSettleMs leaves GatePredicateAdapter at the 10000 ms default", () => {
    const runtime = createFleetCliRuntime({});
    expect(composedGateSettleMs(runtime)).toBe(10_000);
  });

  it("configured gateSettleMs reaches GatePredicateAdapter through createFleetCliRuntime", () => {
    const runtime = createFleetCliRuntime({ gateSettleMs: 500 });
    expect(composedGateSettleMs(runtime)).toBe(500);
  });

  it("malformed gateSettleMs values are refused with CliUsageError", () => {
    const throwing = {};
    Object.defineProperty(throwing, "gateSettleMs", {
      enumerable: true,
      get: () => {
        throw new Error("boom");
      },
    });
    const bad: unknown[] = [
      0,
      -1,
      500.5,
      30_001,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "500",
      null,
    ];
    for (const value of bad) {
      expect(() => createFleetCliRuntime({ gateSettleMs: value as number })).toThrow(CliUsageError);
    }
    expect(() => createFleetCliRuntime(throwing)).toThrow(CliUsageError);
  });

  it("gateSettleMs is read once and the validated value is what reaches the adapter", () => {
    let reads = 0;
    const options = {};
    Object.defineProperty(options, "gateSettleMs", {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 500 : -1;
      },
    });
    const runtime = createFleetCliRuntime(options);
    expect(composedGateSettleMs(runtime)).toBe(500);
    expect(reads).toBe(1);
  });

  it("e2e fixture exports gateSettleMs of 500 ms", () => {
    expect(E2E_GATE_SETTLE_MS).toBe(500);
  });
});
