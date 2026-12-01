/**
 * Unit tests for the drain marker (LCY2A23): the reader's hostile-input
 * refusals and the three-state view. Every hostile shape is a typed refusal —
 * the snapshot with the injected detector runs FIRST, so a transparent
 * forwarding Proxy is refused with zero trap calls and no getter ever runs.
 * Pure; no store, no port, no clock.
 */

import { types } from "node:util";
import { describe, expect, it } from "vitest";

import { isDrainActive, readDrainMarkerRecord } from "./drain-marker.js";

const TS = "2026-11-05T12:00:00.000Z";
const OPERATION_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

function validMarker(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    scope: "installation",
    operationId: OPERATION_ID,
    writtenAtIso: TS,
    reason: "draining for maintenance",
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

describe("readDrainMarkerRecord", () => {
  it("accepts a valid marker and rebuilds it typed", () => {
    const read = readDrainMarkerRecord(validMarker(), types.isProxy);
    expect(read).toEqual({
      ok: true,
      record: {
        version: 1,
        scope: "installation",
        operationId: OPERATION_ID,
        writtenAtIso: TS,
        reason: "draining for maintenance",
      },
    });
    // Every scope shape is accepted.
    for (const scope of ["installation", "conductor", "train", "host:worker-1", "container:ci-2"]) {
      expect(readDrainMarkerRecord(validMarker({ scope }), types.isProxy).ok).toBe(true);
    }
  });

  it("refuses malformed drain markers", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["version", validMarker({ version: 2 })],
      ["operationId", validMarker({ operationId: "ULID-SENTINEL-NOT" })],
      ["scope", validMarker({ scope: "scope-sentinel-EV1L" })],
      ["empty host scope", validMarker({ scope: "host:" })],
      ["bad host scope name", validMarker({ scope: "host:bad name!" })],
      ["writtenAtIso", validMarker({ writtenAtIso: "2026-02-31T10:00:00Z" })],
      ["blank reason", validMarker({ reason: "   " })],
      ["control reason", validMarker({ reason: "bad\u0000secret-EV1L" })],
      ["long reason", validMarker({ reason: "x".repeat(257) })],
      ["extra key", { ...validMarker(), unexpected: 1 }],
      ["missing key", (() => {
        const missing = validMarker();
        delete missing["reason"];
        return missing;
      })()],
    ];
    for (const [label, bad] of cases) {
      const read = readDrainMarkerRecord(bad, types.isProxy);
      expect(read.ok, label).toBe(false);
      if (!read.ok) {
        // The fixed error never echoes the offending value.
        expect(read.error, label).not.toMatch(/EV1L|SENTINEL|2026-02-31|x{257}/);
      }
    }
    // Null, undefined and wrong primitives are refused too.
    for (const bad of [null, undefined, 42, "str", true, []]) {
      expect(readDrainMarkerRecord(bad, types.isProxy)).toEqual({
        ok: false,
        error: expect.any(String),
      });
    }
  });

  it("refuses a transparent forwarding Proxy record without running any trap", () => {
    // Top level, with the real detector and with a stand-in detector.
    const top = forwardingProxy(validMarker());
    expect(readDrainMarkerRecord(top.proxy, types.isProxy)).toEqual({
      ok: false,
      error: "untrusted-input",
    });
    expect(top.trapCalls()).toBe(0);
    const standIn = forwardingProxy(validMarker());
    expect(readDrainMarkerRecord(standIn.proxy, (value) => value === standIn.proxy)).toEqual({
      ok: false,
      error: "untrusted-input",
    });
    expect(standIn.trapCalls()).toBe(0);
  });

  it("never runs a throwing getter on any field", () => {
    let runs = 0;
    const getter = (): string => {
      runs += 1;
      throw new Error("must not run");
    };
    for (const key of ["version", "scope", "operationId", "writtenAtIso", "reason"]) {
      const withGetter: Record<string, unknown> = validMarker();
      Object.defineProperty(withGetter, key, { enumerable: true, get: getter });
      expect(readDrainMarkerRecord(withGetter, types.isProxy).ok).toBe(false);
    }
    expect(runs).toBe(0);
  });

  it("refuses a valid drain marker that carries an own __proto__ key", () => {
    const polluted: Record<string, unknown> = validMarker();
    Object.defineProperty(polluted, "__proto__", {
      value: "proto-sentinel-EV1L",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const read = readDrainMarkerRecord(polluted, types.isProxy);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error).not.toContain("proto-sentinel-EV1L");
    }
    // The same marker without that key is accepted: the own key is the only defect.
    expect(readDrainMarkerRecord(validMarker(), types.isProxy).ok).toBe(true);
    // The other polluting names are extra keys and are refused too.
    for (const key of ["constructor", "prototype"]) {
      expect(readDrainMarkerRecord({ ...validMarker(), [key]: 1 }, types.isProxy).ok).toBe(false);
    }
  });
});

describe("isDrainActive", () => {
  it("unknown is never treated as clear", () => {
    expect(isDrainActive({ state: "clear", record: null })).toBe(false);
    const read = readDrainMarkerRecord(validMarker(), types.isProxy);
    if (!read.ok) {
      throw new Error(`expected a valid marker, refused with: ${read.error}`);
    }
    expect(isDrainActive({ state: "draining", record: read.record })).toBe(true);
    expect(isDrainActive({ state: "unknown" })).toBe(true);
  });
});
