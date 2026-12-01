/**
 * Unit tests for the lifecycle operation record (LCY2A23): the reader's
 * hostile-input refusals and the pure transitions. Every hostile shape is a
 * typed refusal — the snapshot with the injected detector runs FIRST, so a
 * transparent forwarding Proxy is refused with zero trap calls and no getter
 * ever runs. Pure; no store, no port, no clock.
 */

import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  MAX_LIFECYCLE_OPERATION_STEPS,
  type LifecycleOperationRecord,
  abandon,
  complete,
  readLifecycleOperationRecord,
  recordIntent,
  recordResult,
} from "./lifecycle-operation.js";

const TS = "2026-11-05T12:00:00.000Z";
const TS2 = "2026-11-05T12:00:01.000Z";
const OPERATION_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

function validStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "quiesce-writers", intentAtIso: TS2, ...overrides };
}

function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    operationId: OPERATION_ID,
    kind: "drain",
    scope: "train",
    reason: "planned maintenance",
    startedAtIso: TS,
    steps: [validStep()],
    status: "started",
    ...overrides,
  };
}

/**
 * A transparent forwarding Proxy over `target`: every trap forwards to the
 * target and counts itself, so any reflection the reader performs is visible.
 */
function forwardingProxy(target: object): { proxy: object; trapCalls: () => number } {
  let calls = 0;
  const bump = (): void => {
    calls += 1;
  };
  const proxy = new Proxy(target, {
    get: (t, key, receiver) => {
      bump();
      return Reflect.get(t, key, receiver);
    },
    has: (t, key) => {
      bump();
      return Reflect.has(t, key);
    },
    getPrototypeOf: (t) => {
      bump();
      return Reflect.getPrototypeOf(t);
    },
    getOwnPropertyDescriptor: (t, key) => {
      bump();
      return Reflect.getOwnPropertyDescriptor(t, key);
    },
    ownKeys: (t) => {
      bump();
      return Reflect.ownKeys(t);
    },
  });
  return { proxy, trapCalls: () => calls };
}

function readOk(input: unknown): LifecycleOperationRecord {
  const read = readLifecycleOperationRecord(input, types.isProxy);
  if (!read.ok) {
    throw new Error(`expected a valid record, refused with: ${read.error}`);
  }
  return read.record;
}

describe("readLifecycleOperationRecord", () => {
  it("accepts a valid record and rebuilds it typed", () => {
    const read = readLifecycleOperationRecord(validRecord(), types.isProxy);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.record).toEqual({
      version: 1,
      operationId: OPERATION_ID,
      kind: "drain",
      scope: "train",
      reason: "planned maintenance",
      startedAtIso: TS,
      steps: [{ name: "quiesce-writers", intentAtIso: TS2 }],
      status: "started",
    });
    // An optional field present is kept; scope and deadline shapes are accepted.
    const withDeadline = readOk(validRecord({ deadlineAtIso: TS2, scope: "host:worker-1.example" }));
    expect(withDeadline.deadlineAtIso).toBe(TS2);
    expect(withDeadline.scope).toBe("host:worker-1.example");
    const withResult = readOk(
      validRecord({
        steps: [validStep({ result: { outcome: "skipped", recordedAtIso: TS, reason: "not needed" } })],
      }),
    );
    expect(withResult.steps[0]?.result).toEqual({
      outcome: "skipped",
      recordedAtIso: TS,
      reason: "not needed",
    });
  });

  it("refuses null, undefined, wrong primitives and non-records", () => {
    for (const bad of [null, undefined, 42, "str", true, [], ["step"]]) {
      expect(readLifecycleOperationRecord(bad, types.isProxy)).toEqual({
        ok: false,
        error: expect.any(String),
      });
    }
  });

  it("refuses malformed records without echoing input", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["version", validRecord({ version: 2 })],
      ["operationId", validRecord({ operationId: "ULID-SENTINEL-NOT" })],
      ["kind", validRecord({ kind: "kind-sentinel-EV1L" })],
      ["scope", validRecord({ scope: "scope-sentinel-EV1L" })],
      ["startedAtIso", validRecord({ startedAtIso: "2026-02-31T10:00:00Z" })],
      ["deadlineAtIso", validRecord({ deadlineAtIso: "2026-02-31T10:00:00Z" })],
      ["blank reason", validRecord({ reason: "   " })],
      // The reason must already be trimmed: padding is refused, never trimmed off.
      ["padded reason", validRecord({ reason: " reason " })],
      ["leading reason", validRecord({ reason: " reason" })],
      ["trailing reason", validRecord({ reason: "reason " })],
      ["control reason", validRecord({ reason: "bad\u0000secret-EV1L" })],
      ["long reason", validRecord({ reason: "x".repeat(257) })],
      ["status", validRecord({ status: "running" })],
      ["extra key", { ...validRecord(), unexpected: 1 }],
      ["missing key", (() => {
        const missing = validRecord();
        delete missing["reason"];
        return missing;
      })()],
      [
        "duplicate step name",
        validRecord({ steps: [validStep(), validStep({ intentAtIso: TS })] }),
      ],
      ["bad step name", validRecord({ steps: [validStep({ name: "Bad_Step" })] })],
      ["bad step time", validRecord({ steps: [validStep({ intentAtIso: "2026-02-31T10:00:00Z" })] })],
      ["extra step key", validRecord({ steps: [{ ...validStep(), unexpected: 1 }] })],
      ["missing step key", validRecord({ steps: [{ name: "quiesce-writers" }] })],
      [
        "bad result outcome",
        validRecord({ steps: [validStep({ result: { outcome: "bogus", recordedAtIso: TS } })] }),
      ],
      [
        "bad result time",
        validRecord({
          steps: [validStep({ result: { outcome: "ok", recordedAtIso: "2026-02-31T10:00:00Z" } })],
        }),
      ],
    ];
    for (const [label, bad] of cases) {
      const read = readLifecycleOperationRecord(bad, types.isProxy);
      expect(read.ok, label).toBe(false);
      if (!read.ok) {
        // The fixed error never echoes the offending value.
        expect(read.error, label).not.toMatch(/EV1L|SENTINEL|2026-02-31|bad\\u0000|x{257}/);
      }
    }
  });

  it("refuses a transparent forwarding Proxy record without running any trap", () => {
    // Top level, with the real detector and with a stand-in detector.
    const top = forwardingProxy(validRecord());
    expect(readLifecycleOperationRecord(top.proxy, types.isProxy)).toEqual({
      ok: false,
      error: "untrusted-input",
    });
    expect(top.trapCalls()).toBe(0);
    const standIn = forwardingProxy(validRecord());
    expect(readLifecycleOperationRecord(standIn.proxy, (value) => value === standIn.proxy)).toEqual(
      { ok: false, error: "untrusted-input" },
    );
    expect(standIn.trapCalls()).toBe(0);

    // The same Proxy one level down, as the steps array.
    const stepsProxy = forwardingProxy([validStep()]);
    expect(
      readLifecycleOperationRecord(validRecord({ steps: stepsProxy.proxy }), types.isProxy),
    ).toEqual({ ok: false, error: "untrusted-input" });
    expect(stepsProxy.trapCalls()).toBe(0);

    // And as a step object.
    const stepProxy = forwardingProxy(validStep());
    expect(
      readLifecycleOperationRecord(validRecord({ steps: [stepProxy.proxy] }), types.isProxy),
    ).toEqual({ ok: false, error: "untrusted-input" });
    expect(stepProxy.trapCalls()).toBe(0);
  });

  it("never runs a throwing getter on any field", () => {
    let runs = 0;
    const getter = (): string => {
      runs += 1;
      throw new Error("must not run");
    };
    for (const key of ["operationId", "scope", "steps", "reason", "startedAtIso"]) {
      const withGetter: Record<string, unknown> = validRecord();
      Object.defineProperty(withGetter, key, { enumerable: true, get: getter });
      expect(readLifecycleOperationRecord(withGetter, types.isProxy).ok).toBe(false);
    }
    const stepWithGetter: Record<string, unknown> = validRecord();
    const step: Record<string, unknown> = {};
    Object.defineProperty(step, "name", { enumerable: true, get: getter });
    stepWithGetter["steps"] = [step];
    expect(readLifecycleOperationRecord(stepWithGetter, types.isProxy).ok).toBe(false);
    expect(runs).toBe(0);
  });

  it("refuses a valid lifecycle operation that carries an own __proto__ key", () => {
    const polluted: Record<string, unknown> = validRecord();
    Object.defineProperty(polluted, "__proto__", {
      value: "proto-sentinel-EV1L",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const read = readLifecycleOperationRecord(polluted, types.isProxy);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error).not.toContain("proto-sentinel-EV1L");
    }
    // The same record without that key is accepted: the own key is the only defect.
    expect(readLifecycleOperationRecord(validRecord(), types.isProxy).ok).toBe(true);
    // The other polluting names are extra keys and are refused too.
    for (const key of ["constructor", "prototype"]) {
      expect(readLifecycleOperationRecord({ ...validRecord(), [key]: 1 }, types.isProxy).ok).toBe(
        false,
      );
    }
  });

  it("refuses non-array and sparse steps", () => {
    const base = validRecord();
    // An enormous array-like `length` is refused without iterating: the
    // throwing index getter must never run.
    let enormousRuns = 0;
    const enormous: Record<string, unknown> = { length: 2 ** 32 };
    Object.defineProperty(enormous, "0", {
      enumerable: true,
      get: () => {
        enormousRuns += 1;
        throw new Error("must not run");
      },
    });
    for (const steps of [{}, "steps", { length: 1, 0: validStep() }, enormous]) {
      expect(readLifecycleOperationRecord({ ...base, steps }, types.isProxy).ok).toBe(false);
    }
    expect(enormousRuns).toBe(0);
    // An array with a hole is refused without reading around it.
    const hole: Record<string, unknown>[] = [validStep()];
    hole[2] = validStep({ name: "close-books" });
    expect(readLifecycleOperationRecord({ ...base, steps: hole }, types.isProxy).ok).toBe(false);
    expect(1 in hole).toBe(false);
  });

  it("refuses steps beyond MAX_LIFECYCLE_OPERATION_STEPS", () => {
    const stepAt = (index: number): Record<string, unknown> => ({
      name: `step-${index}`,
      intentAtIso: TS2,
    });
    const tooMany = Array.from({ length: MAX_LIFECYCLE_OPERATION_STEPS + 1 }, (_, i) => stepAt(i));
    expect(readLifecycleOperationRecord(validRecord({ steps: tooMany }), types.isProxy).ok).toBe(
      false,
    );
    // At the cap the record reads; appending one more step is the budget refusal.
    const atCap = Array.from({ length: MAX_LIFECYCLE_OPERATION_STEPS }, (_, i) => stepAt(i));
    const op = readOk(validRecord({ steps: atCap }));
    expect(op.steps).toHaveLength(MAX_LIFECYCLE_OPERATION_STEPS);
    expect(recordIntent(op, "one-step-too-many", TS2)).toEqual({
      ok: false,
      reason: "step-budget-exceeded",
    });
    // Below the cap the intent is recorded.
    const underCap = Array.from(
      { length: MAX_LIFECYCLE_OPERATION_STEPS - 1 },
      (_, i) => stepAt(i),
    );
    const under = readOk(validRecord({ steps: underCap }));
    const recorded = recordIntent(under, "fits-under-the-cap", TS2);
    expect(recorded.ok).toBe(true);
    if (recorded.ok) {
      expect(recorded.operation.steps).toHaveLength(MAX_LIFECYCLE_OPERATION_STEPS);
    }
  });
});

describe("lifecycle operation transitions", () => {
  it("records an intent on a started operation without mutating the argument", () => {
    const started = readOk(validRecord());
    const recorded = recordIntent(started, "close-books", TS2);
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) {
      return;
    }
    expect(recorded.changed).toBe(true);
    expect(recorded.operation).not.toBe(started);
    expect(recorded.operation.steps).toEqual([
      { name: "quiesce-writers", intentAtIso: TS2 },
      { name: "close-books", intentAtIso: TS2 },
    ]);
    // The argument is untouched.
    expect(started.steps).toHaveLength(1);
  });

  it("refuses an invalid intent with invalid-input", () => {
    const started = readOk(validRecord());
    expect(recordIntent(started, "Bad_Step", TS2)).toEqual({ ok: false, reason: "invalid-input" });
    expect(recordIntent(started, "close-books", "2026-02-31T10:00:00Z")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("replaying a completed step is a no-op", () => {
    const started = readOk(validRecord());
    const done = recordResult(started, "quiesce-writers", { outcome: "ok", recordedAtIso: TS }, types.isProxy);
    expect(done.ok).toBe(true);
    if (!done.ok) {
      return;
    }
    // Keyed by step name: a completed step replays as a no-op for both transitions.
    expect(recordIntent(done.operation, "quiesce-writers", TS2)).toEqual({
      ok: true,
      operation: done.operation,
      changed: false,
    });
    expect(
      recordResult(done.operation, "quiesce-writers", { outcome: "failed", recordedAtIso: TS }, types.isProxy),
    ).toEqual({ ok: true, operation: done.operation, changed: false });
    expect(done.operation.steps[0]?.result?.outcome).toBe("ok");
  });

  it("refuses an already-pending step with step-already-pending", () => {
    const started = readOk(validRecord());
    expect(recordIntent(started, "quiesce-writers", TS2)).toEqual({
      ok: false,
      reason: "step-already-pending",
    });
  });

  it("records a result on the snapshot, never on the original argument", () => {
    const started = readOk(validRecord());
    const result: Record<string, unknown> = {
      outcome: "ok",
      recordedAtIso: TS,
      reason: "drained cleanly",
    };
    const recorded = recordResult(started, "quiesce-writers", result, types.isProxy);
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) {
      return;
    }
    expect(recorded.changed).toBe(true);
    expect(recorded.operation.steps[0]?.result).toEqual({
      outcome: "ok",
      recordedAtIso: TS,
      reason: "drained cleanly",
    });
    // Mutating the argument afterwards cannot change the stored result.
    result["outcome"] = "failed";
    result["reason"] = "mutated after the call";
    expect(recorded.operation.steps[0]?.result).toEqual({
      outcome: "ok",
      recordedAtIso: TS,
      reason: "drained cleanly",
    });
    expect(started.steps[0]?.result).toBeUndefined();
  });

  it("recordResult returns the typed refusal for a Proxy result whose get trap throws and never reads the original", () => {
    const started = readOk(validRecord());
    let getTraps = 0;
    const target = { outcome: "ok", recordedAtIso: TS };
    const proxy = new Proxy(target, {
      get: () => {
        getTraps += 1;
        throw new Error("must not run");
      },
      // The descriptors stay valid, as on a forwarded Proxy.
      getOwnPropertyDescriptor: (t, key) => Reflect.getOwnPropertyDescriptor(t, key),
      ownKeys: (t) => Reflect.ownKeys(t),
      getPrototypeOf: (t) => Reflect.getPrototypeOf(t),
      has: (t, key) => Reflect.has(t, key),
    });
    expect(recordResult(started, "quiesce-writers", proxy, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(getTraps).toBe(0);
    // The stored step is untouched: the Proxy never became the result.
    expect(started.steps[0]?.result).toBeUndefined();
  });

  it("refuses a result with a throwing getter on the input with invalid-input, never reading the getter", () => {
    const started = readOk(validRecord());
    let getterRuns = 0;
    const getter = (): string => {
      getterRuns += 1;
      throw new Error("must not run");
    };
    const withGetter: Record<string, unknown> = { outcome: "ok", recordedAtIso: TS };
    Object.defineProperty(withGetter, "outcome", { enumerable: true, get: getter });
    // The snapshot reads the field through its descriptor, so the accessor is
    // refused without ever running the getter.
    expect(recordResult(started, "quiesce-writers", withGetter, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(getterRuns).toBe(0);
    // A throwing getter on any other field of the result is refused the same way.
    const reasonGetter: Record<string, unknown> = { outcome: "ok", recordedAtIso: TS };
    Object.defineProperty(reasonGetter, "reason", { enumerable: true, get: getter });
    expect(recordResult(started, "quiesce-writers", reasonGetter, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(getterRuns).toBe(0);
  });

  it("refuses a result that carries an own __proto__ key with invalid-input", () => {
    const started = readOk(validRecord());
    const polluted: Record<string, unknown> = { outcome: "ok", recordedAtIso: TS };
    Object.defineProperty(polluted, "__proto__", {
      value: "proto-sentinel-EV1L",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(recordResult(started, "quiesce-writers", polluted, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    // The stored step is untouched and the refusal never echoes the key's value.
    expect(started.steps[0]?.result).toBeUndefined();
    // The same result without that key is accepted: the own key is the only defect.
    expect(
      recordResult(started, "quiesce-writers", { outcome: "ok", recordedAtIso: TS }, types.isProxy)
        .ok,
    ).toBe(true);
  });

  it("refuses an invalid result with invalid-input", () => {
    const started = readOk(validRecord());
    for (const bad of [
      null,
      undefined,
      42,
      "str",
      { outcome: "bogus", recordedAtIso: TS },
      { outcome: "ok" },
      { outcome: "ok", recordedAtIso: "2026-02-31T10:00:00Z" },
      { outcome: "ok", recordedAtIso: TS, unexpected: 1 },
    ]) {
      expect(recordResult(started, "quiesce-writers", bad, types.isProxy)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
    expect(recordResult(started, "missing-step", { outcome: "ok", recordedAtIso: TS }, types.isProxy))
      .toEqual({ ok: false, reason: "step-not-found" });
  });

  it("completes and abandons a started operation once", () => {
    const started = readOk(validRecord());
    const done = complete(started);
    expect(done).toEqual({
      ok: true,
      operation: { ...started, status: "completed" },
      changed: true,
    });
    if (!done.ok) {
      return;
    }
    expect(complete(done.operation)).toEqual({ ok: true, operation: done.operation, changed: false });
    expect(abandon(done.operation)).toEqual({ ok: false, reason: "operation-already-completed" });

    const halted = readOk(validRecord());
    const abandoned = abandon(halted);
    expect(abandoned).toEqual({
      ok: true,
      operation: { ...halted, status: "abandoned" },
      changed: true,
    });
    if (!abandoned.ok) {
      return;
    }
    expect(abandon(abandoned.operation)).toEqual({
      ok: true,
      operation: abandoned.operation,
      changed: false,
    });
    expect(complete(abandoned.operation)).toEqual({
      ok: false,
      reason: "operation-already-abandoned",
    });
  });

  it("refuses transitions when the operation is not active", () => {
    const completed = complete(readOk(validRecord()));
    expect(completed.ok).toBe(true);
    if (!completed.ok) {
      return;
    }
    expect(recordIntent(completed.operation, "close-books", TS2)).toEqual({
      ok: false,
      reason: "operation-not-active",
    });
    expect(
      recordResult(completed.operation, "close-books", { outcome: "ok", recordedAtIso: TS }, types.isProxy),
    ).toEqual({ ok: false, reason: "operation-not-active" });
    const abandoned = abandon(readOk(validRecord()));
    expect(abandoned.ok).toBe(true);
    if (!abandoned.ok) {
      return;
    }
    expect(recordIntent(abandoned.operation, "close-books", TS2)).toEqual({
      ok: false,
      reason: "operation-not-active",
    });
    expect(
      recordResult(abandoned.operation, "close-books", { outcome: "ok", recordedAtIso: TS }, types.isProxy),
    ).toEqual({ ok: false, reason: "operation-not-active" });
  });
});
