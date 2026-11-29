/**
 * Tests for the pure outside-organisation admission decision (FC3C,
 * hardened by FC3K).
 *
 * Cost bound under test: `decideOutsideTenantAdmission` performs exactly
 * one super-constant step — the `Reflect.ownKeys` enumeration that makes
 * the exact five-key check possible (via `snapshotPlainData` and the key
 * screen) — which is O(N) in the gate's own key count. Every other check
 * is O(1) or bounded: a fixed 5-key descriptor pass, three bounded field
 * checks, one id-pattern test and a descriptor-only array pass of at
 * most 32 `blockerReceiptIds` items.
 *
 * Every test title states what it asserts, and its body proves it. A
 * constant `{ admitted: false }` implementation fails the admit cases;
 * an identity `(id) => ({ admitted: true })` fails every refusal case.
 */

import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_ORGANIZATION_ID,
  decideOutsideTenantAdmission,
  type AdmissionGateRecord,
} from "../index.js";

/**
 * The trusted detector every caller must supply (`node:util`'s real one),
 * adapted to the domain's `IsProxy` signature.
 */
const isProxy = (value: unknown): boolean => types.isProxy(value as object);

/** A valid, open gate; individual tests mutate a shallow copy. */
const openGate: AdmissionGateRecord = {
  state: "open",
  recordedBy: "operator",
  recordedAtIso: "2026-05-04T12:00:00Z",
  entryId: "entry-1",
  blockerReceiptIds: ["receipt-1"],
};

const OTHER_ORG = "other-org";

/** Build an oversized string at runtime; no oversized literal appears. */
const filler = (unit: string, count: number): string => unit.repeat(count);

/** Assert a decision is a refusal and return its reason for further checks. */
const reasonOf = (decision: ReturnType<typeof decideOutsideTenantAdmission>): string => {
  expect(decision.admitted).toBe(false);
  return decision.admitted ? "" : decision.reason;
};

describe("decideOutsideTenantAdmission refuses hostile organizationId inputs", () => {
  const hostileIds: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a number", 7],
    ["a boolean", true],
    ["an object", {}],
    ["an array", ["default"]],
    ["an empty string", ""],
    ["a string with a space", "other org"],
    ["an uppercase id", "Other-Org"],
    ["a path traversal id", "../etc"],
    ["a leading dash id", "-org"],
    ["an oversized id", filler("a", 65)],
  ];

  for (const [label, value] of hostileIds) {
    it(`refuses non-string, malformed, or oversized organizationId: ${label}`, () => {
      const decision = decideOutsideTenantAdmission(value, openGate, isProxy);
      expect(decision).toEqual({ admitted: false, reason: "invalid-organization-id" });
    });
  }
});

describe("decideOutsideTenantAdmission refuses hostile gate inputs", () => {
  const hostileGates: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["the string 'open'", "open"],
    ["the string 'closed'", "closed"],
    ["true", true],
    ["1", 1],
    ["an empty array", []],
    ["an array of the five keys", ["state", "recordedBy", "recordedAtIso", "entryId", "blockerReceiptIds"]],
    ["an array-like", { length: 0 }],
    ["an array-like with the keys", { length: 5, state: "open" }],
    ["a Date", new Date("2026-05-04T12:00:00Z")],
    ["a Map", new Map()],
    ["a function", (): void => undefined],
    ["an empty object", {}],
    ["an object missing recordedBy", { state: "open", recordedAtIso: openGate.recordedAtIso, entryId: "entry-1", blockerReceiptIds: ["receipt-1"] }],
    ["an object missing recordedAtIso", { state: "open", recordedBy: "operator", entryId: "entry-1", blockerReceiptIds: ["receipt-1"] }],
    ["an object missing state", { recordedBy: "operator", recordedAtIso: openGate.recordedAtIso, entryId: "entry-1", blockerReceiptIds: ["receipt-1"] }],
    ["an object missing entryId", { state: "open", recordedBy: "operator", recordedAtIso: openGate.recordedAtIso, blockerReceiptIds: ["receipt-1"] }],
    ["an object missing blockerReceiptIds", { state: "open", recordedBy: "operator", recordedAtIso: openGate.recordedAtIso, entryId: "entry-1" }],
    ["an object with an extra key", { ...openGate, extra: 1 }],
    ["an object with a symbol key", Object.assign({}, openGate, { [Symbol("x")]: 1 })],
    [
      "an object with a non-enumerable key",
      Object.defineProperties({ ...openGate }, { hidden: { value: 1, enumerable: false } }),
    ],
  ];

  for (const [label, gate] of hostileGates) {
    it(`refuses hostile gate input ${label} without throwing`, () => {
      const decision = decideOutsideTenantAdmission(OTHER_ORG, gate, isProxy);
      expect(decision).toEqual({ admitted: false, reason: "invalid-gate" });
    });
  }
});

describe("decideOutsideTenantAdmission refuses the old three-key gate record", () => {
  it("refuses the old three-key open record { state, recordedBy, recordedAtIso } as invalid-gate", () => {
    // The pre-FC3K record shape opens nothing: the exact five-key check
    // fails closed on the missing `entryId` and `blockerReceiptIds`.
    const legacy = {
      state: "open",
      recordedBy: "operator",
      recordedAtIso: openGate.recordedAtIso,
    };
    expect(decideOutsideTenantAdmission(OTHER_ORG, legacy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });
});

describe("decideOutsideTenantAdmission refuses missing or undefined entryId", () => {
  it("refuses a four-key object missing entryId as invalid-gate", () => {
    const missing = {
      state: "open",
      recordedBy: "operator",
      recordedAtIso: openGate.recordedAtIso,
      blockerReceiptIds: ["receipt-1"],
    };
    expect(decideOutsideTenantAdmission(OTHER_ORG, missing, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses entryId: undefined as invalid-gate (snapshot refuses the undefined value)", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, entryId: undefined }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-gate" });
  });
});

describe("decideOutsideTenantAdmission never invokes a getter", () => {
  it("refuses gate with accessor getter without invoking it", () => {
    let getterCalled = false;
    const gate = {
      get state(): string {
        getterCalled = true;
        return "open";
      },
      recordedBy: "operator",
      recordedAtIso: openGate.recordedAtIso,
      entryId: "entry-1",
      blockerReceiptIds: ["receipt-1"],
    };
    const decision = decideOutsideTenantAdmission(OTHER_ORG, gate, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-gate" });
    expect(getterCalled).toBe(false);
  });

  it("refuses a blockerReceiptIds array with a getter at index 0 without invoking it", () => {
    let getterCalled = false;
    const receipts: string[] = ["receipt-1"];
    Object.defineProperty(receipts, "0", {
      enumerable: true,
      get(): string {
        getterCalled = true;
        return "receipt-1";
      },
    });
    const gate = { ...openGate, blockerReceiptIds: receipts };
    const decision = decideOutsideTenantAdmission(OTHER_ORG, gate, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-blocker-receipts" });
    expect(getterCalled).toBe(false);
  });
});

/** A two-slot array whose index 0 is a hole and whose index 1 is a valid receipt id. */
function withHole(): unknown[] {
  const holey: unknown[] = [];
  holey.length = 2;
  holey[1] = "receipt-1";
  return holey;
}

describe("decideOutsideTenantAdmission refuses gate key-set violations", () => {
  it("refuses gate with extra, missing, non-enumerable, or prototype-polluting keys", () => {
    const valid = { ...openGate };
    expect(reasonOf(decideOutsideTenantAdmission(OTHER_ORG, { ...valid, extra: 1 }, isProxy))).toBe("invalid-gate");
    expect(reasonOf(decideOutsideTenantAdmission(OTHER_ORG, { state: "open" }, isProxy))).toBe("invalid-gate");
    expect(
      reasonOf(
        decideOutsideTenantAdmission(
          OTHER_ORG,
          Object.defineProperties({ ...valid }, { recordedBy: { value: "operator", enumerable: false } }),
          isProxy,
        ),
      ),
    ).toBe("invalid-gate");
    const polluted = JSON.parse(
      `{"state":"open","recordedBy":"operator","recordedAtIso":"2026-05-04T12:00:00Z","entryId":"entry-1","blockerReceiptIds":["receipt-1"],"__proto__":{}}`,
    );
    expect(reasonOf(decideOutsideTenantAdmission(OTHER_ORG, polluted, isProxy))).toBe("invalid-gate");
    const prototyped = JSON.parse(
      `{"state":"open","recordedBy":"operator","recordedAtIso":"2026-05-04T12:00:00Z","entryId":"entry-1","blockerReceiptIds":["receipt-1"],"prototype":1}`,
    );
    expect(reasonOf(decideOutsideTenantAdmission(OTHER_ORG, prototyped, isProxy))).toBe("invalid-gate");
    const constructed = JSON.parse(
      `{"state":"open","recordedBy":"operator","recordedAtIso":"2026-05-04T12:00:00Z","entryId":"entry-1","blockerReceiptIds":["receipt-1"],"constructor":1}`,
    );
    expect(reasonOf(decideOutsideTenantAdmission(OTHER_ORG, constructed, isProxy))).toBe("invalid-gate");
  });

  it.each(["extra", "constructor", "prototype", "__proto__"])(
    "refuses a five-key gate whose blockerReceiptIds key is replaced by %s as invalid-gate",
    (name) => {
      const swapped = JSON.parse(
        `{"state":"open","recordedBy":"operator","recordedAtIso":"2026-05-04T12:00:00Z","entryId":"entry-1","${name}":["receipt-1"]}`,
      );
      expect(decideOutsideTenantAdmission(OTHER_ORG, swapped, isProxy)).toEqual({
        admitted: false,
        reason: "invalid-gate",
      });
    },
  );
});

describe("decideOutsideTenantAdmission refuses hostile Proxy gates without throwing", () => {
  it("refuses a Proxy whose getOwnPropertyDescriptor trap throws", () => {
    const target = { ...openGate };
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(): PropertyDescriptor | undefined {
        throw new Error("never surfaced");
      },
    });
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a Proxy whose ownKeys trap throws", () => {
    const target = { ...openGate };
    const proxy = new Proxy(target, {
      ownKeys(): ArrayLike<string> {
        throw new Error("never surfaced");
      },
    });
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a Proxy that reports an extra own key the target does not have", () => {
    const target = { ...openGate };
    const proxy = new Proxy(target, {
      ownKeys(): ArrayLike<string> {
        return ["state", "recordedBy", "recordedAtIso", "entryId", "blockerReceiptIds", "extra"];
      },
    });
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a Proxy that reports a symbol key among the five keys", () => {
    const target = { ...openGate };
    const hidden = Symbol("hidden");
    const proxy = new Proxy(target, {
      ownKeys(): ArrayLike<string | symbol> {
        return ["state", "recordedBy", hidden];
      },
    });
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a Proxy whose getPrototypeOf trap throws", () => {
    const target = { ...openGate };
    const proxy = new Proxy(target, {
      getPrototypeOf(): object | null {
        throw new Error("never surfaced");
      },
    });
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a revoked Proxy without throwing", () => {
    const target = { ...openGate };
    const { proxy, revoke } = Proxy.revocable(target, {});
    revoke();
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a Proxy that reports five unrelated keys while fabricating valid descriptors", () => {
    const target = { ...openGate };
    const fakeDescriptor: PropertyDescriptor = {
      enumerable: true,
      value: "open",
      writable: true,
      configurable: true,
    };
    const proxy = new Proxy(target, {
      ownKeys(): ArrayLike<string> {
        return ["a", "b", "c", "d", "e"];
      },
      getOwnPropertyDescriptor(): PropertyDescriptor {
        return fakeDescriptor;
      },
    });
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a Proxy reporting a non-data accessor descriptor for state", () => {
    const target = { ...openGate };
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(target_, key): PropertyDescriptor | undefined {
        if (key === "state") {
          return {
            enumerable: true,
            get(): string {
              return "open";
            },
          };
        }
        return Object.getOwnPropertyDescriptor(target_, key);
      },
    });
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a Proxy array as blockerReceiptIds when the detector reports it", () => {
    const receipts = new Proxy(["receipt-1"], {});
    // A detector that reports the receipts Proxy while still reporting a
    // locally built Proxy as a Proxy (so it passes the trust screen).
    const receiptsDetector = (value: unknown): boolean => value === receipts || isProxy(value);
    const decision = decideOutsideTenantAdmission(
      OTHER_ORG,
      { ...openGate, blockerReceiptIds: receipts },
      receiptsDetector,
    );
    expect(decision).toEqual({ admitted: false, reason: "invalid-blocker-receipts" });
  });

  it("refuses a Proxy array whose getOwnPropertyDescriptor trap throws without throwing", () => {
    const target: string[] = ["receipt-1"];
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(): PropertyDescriptor {
        throw new Error("never surfaced");
      },
    });
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, blockerReceiptIds: proxy }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-blocker-receipts" });
  });
});

describe("decideOutsideTenantAdmission refuses hostile entryId values", () => {
  const hostileEntryIds: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["a number", 123],
    ["an object", {}],
    ["an empty string", ""],
    ["a string with a space", "entry 1"],
    ["a string with a slash", "entry/1"],
    ["a string with a dollar", "entry$1"],
    ["an oversized string of 129 characters", filler("e", 129)],
  ];

  for (const [label, value] of hostileEntryIds) {
    it(`refuses non-string, empty, oversized, or malformed entryId: ${label}`, () => {
      const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, entryId: value }, isProxy);
      expect(decision).toEqual({ admitted: false, reason: "invalid-entry-id" });
    });
  }

  it("accepts an entryId of exactly 128 characters", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, {
      ...openGate,
      entryId: filler("e", 128),
    }, isProxy);
    expect(decision).toEqual({ admitted: true });
  });

  it("refuses a malformed entryId on a closed gate as invalid-entry-id, not gate-closed", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, state: "closed", entryId: "bad id" }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-entry-id" });
  });
});

describe("decideOutsideTenantAdmission refuses hostile blockerReceiptIds values", () => {
  const hostileReceipts: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "r1"],
    ["an array-like object", { length: 1, 0: "receipt-1" }],
    ["an empty array for an open gate", []],
    ["a 33-entry array", Array.from({ length: 33 }, (_, i) => `receipt-${i}`)],
    ["an array with a duplicate receipt id", ["receipt-1", "receipt-1"]],
    ["an array with an empty receipt id", [""]],
    ["an array with an oversized receipt id of 129 characters", [filler("r", 129)]],
    ["an array with a malformed receipt id", ["receipt 1"]],
    ["an array with a malformed receipt id containing a slash", ["receipt/1"]],
    ["a sparse array with a hole", withHole()],
    ["an array with an extra own key", Object.assign(["receipt-1"], { extra: 1 })],
  ];

  for (const [label, value] of hostileReceipts) {
    it(`refuses non-array, oversized, duplicate, malformed, hole, or extra-key blockerReceiptIds: ${label}`, () => {
      const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, blockerReceiptIds: value }, isProxy);
      const reason = reasonOf(decision);
      expect(["invalid-blocker-receipts", "missing-blocker-receipts"]).toContain(reason);
      if (value !== null && Array.isArray(value) && (value as unknown[]).length === 0) {
        expect(reason).toBe("missing-blocker-receipts");
      } else {
        expect(reason).toBe("invalid-blocker-receipts");
      }
    });
  }

  it("refuses an array with a symbol own key as invalid-blocker-receipts", () => {
    const receipts: unknown = Object.assign(["receipt-1"], { [Symbol("x")]: 1 });
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, blockerReceiptIds: receipts }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-blocker-receipts" });
  });

  it("refuses an empty blockerReceiptIds on an open gate as missing-blocker-receipts", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, blockerReceiptIds: [] }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "missing-blocker-receipts" });
  });

  it("refuses a sparse array with a hole as invalid-blocker-receipts", () => {
    const holey: unknown = withHole();
    expect(0 in (holey as unknown[])).toBe(false);
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, blockerReceiptIds: holey }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-blocker-receipts" });
  });

  it("accepts a 32-entry blockerReceiptIds array of unique ids", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, {
      ...openGate,
      blockerReceiptIds: Array.from({ length: 32 }, (_, i) => `receipt-${i}`),
    }, isProxy);
    expect(decision).toEqual({ admitted: true });
  });

  it("refuses malformed blockerReceiptIds on a closed gate as invalid-blocker-receipts, not gate-closed", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, {
      ...openGate,
      state: "closed",
      blockerReceiptIds: ["bad id"],
    }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "invalid-blocker-receipts" });
  });
});

describe("decideOutsideTenantAdmission refuses closed gates that carry valid ids", () => {
  it("refuses a closed gate with a valid entryId and an empty blockerReceiptIds as gate-closed", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, state: "closed", blockerReceiptIds: [] }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "gate-closed" });
  });

  it("refuses a closed gate with a valid entryId and non-empty blockerReceiptIds as gate-closed", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, state: "closed" }, isProxy);
    expect(decision).toEqual({ admitted: false, reason: "gate-closed" });
  });
});

describe("decideOutsideTenantAdmission refuses non-open gate states", () => {
  const hostileStates: ReadonlyArray<readonly [string, unknown, string]> = [
    ["'OPEN'", "OPEN", "invalid-gate-state"],
    ["'opened'", "opened", "invalid-gate-state"],
    ["true", true, "invalid-gate-state"],
    ["1", 1, "invalid-gate-state"],
    ["an empty string", "", "invalid-gate-state"],
    ["null", null, "invalid-gate-state"],
    ["undefined", undefined, "invalid-gate"],
  ];

  for (const [label, state, reason] of hostileStates) {
    it(`refuses non-open state variant ${label} for a non-default organisation`, () => {
      const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, state }, isProxy);
      expect(decision).toEqual({ admitted: false, reason });
    });
  }
});

describe("decideOutsideTenantAdmission refuses hostile recordedBy values", () => {
  const hostileRecordedBy: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a number", 1],
    ["an object", {}],
    ["an empty string", ""],
    ["a whitespace-only string", "   "],
    ["an oversized string of 257 characters", filler("a", 257)],
  ];

  for (const [label, value] of hostileRecordedBy) {
    it(`refuses non-string, empty, whitespace-only, or oversized recordedBy: ${label}`, () => {
      const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, recordedBy: value }, isProxy);
      if (value === undefined) {
        expect(decision).toEqual({ admitted: false, reason: "invalid-gate" });
      } else {
        expect(decision).toEqual({ admitted: false, reason: "invalid-recorded-by" });
      }
    });
  }

  it("accepts a recordedBy of exactly 256 characters", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, {
      ...openGate,
      recordedBy: filler("a", 256),
    }, isProxy);
    expect(decision).toEqual({ admitted: true });
  });
});

describe("decideOutsideTenantAdmission refuses hostile recordedAtIso values", () => {
  const hostileIso: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a number", 0],
    ["an unparseable string", "not-a-date"],
    ["a missing timezone", "2026-05-04T12:00:00"],
    ["an invalid calendar date", "2026-02-31T00:00:00Z"],
    ["an impossible month", "2026-13-01T00:00:00Z"],
    ["an impossible hour", "2026-05-04T24:00:00Z"],
    ["an empty string", ""],
    ["an oversized string", `2026-05-04T12:00:00Z${filler("0", 10)}`],
  ];

  for (const [label, value] of hostileIso) {
    it(`refuses non-string, unparseable, missing-zone, or invalid calendar recordedAtIso: ${label}`, () => {
      const decision = decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, recordedAtIso: value }, isProxy);
      if (value === undefined) {
        expect(decision).toEqual({ admitted: false, reason: "invalid-gate" });
      } else {
        expect(decision).toEqual({ admitted: false, reason: "invalid-recorded-at" });
      }
    });
  }

  it("accepts a calendar-valid zoned ISO timestamp with a fractional second and offset", () => {
    const decision = decideOutsideTenantAdmission(OTHER_ORG, {
      ...openGate,
      recordedAtIso: "2026-05-04T12:00:00.123456789+02:00",
    }, isProxy);
    expect(decision).toEqual({ admitted: true });
  });
});

describe("decideOutsideTenantAdmission never echoes refused values", () => {
  it("carries no organizationId, entryId, or receipt id in any refusal reason", () => {
    const entryId = "secret-entry";
    const receipt = "secret-receipt";
    const hostileGates: unknown[] = [
      null,
      undefined,
      "open",
      {},
      { ...openGate, entryId: "bad id" },
      { ...openGate, blockerReceiptIds: [receipt, receipt] },
      { ...openGate, state: "closed" },
      { ...openGate, state: "weird" },
      { ...openGate, recordedBy: "" },
      { ...openGate, recordedAtIso: "nope" },
      { ...openGate, entryId: `${entryId} but malformed` },
    ];
    for (const gate of hostileGates) {
      const decision = decideOutsideTenantAdmission(`org-${receipt}`, gate, isProxy);
      expect(decision.admitted).toBe(false);
      if (!decision.admitted) {
        expect(decision.reason).not.toContain(receipt);
        expect(decision.reason).not.toContain(entryId);
        expect(decision.reason).not.toContain("org-");
      }
    }
  });
});

describe("decideOutsideTenantAdmission paired admit and refuse cases", () => {
  it("admits valid non-default organisation with open gate", () => {
    expect(decideOutsideTenantAdmission(OTHER_ORG, openGate, isProxy)).toEqual({ admitted: true });
  });

  it("refuses valid non-default organisation with closed gate", () => {
    expect(decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, state: "closed" }, isProxy)).toEqual({
      admitted: false,
      reason: "gate-closed",
    });
  });

  it("admits DEFAULT_ORGANIZATION_ID even when gate is closed", () => {
    expect(
      decideOutsideTenantAdmission(DEFAULT_ORGANIZATION_ID, { ...openGate, state: "closed" }, isProxy),
    ).toEqual({ admitted: true });
  });

  it("admits DEFAULT_ORGANIZATION_ID without inspecting a hostile gate at all", () => {
    expect(decideOutsideTenantAdmission(DEFAULT_ORGANIZATION_ID, null, isProxy)).toEqual({ admitted: true });
  });

  it("admits a valid open gate when isProxy is omitted (two-argument callers keep working)", () => {
    expect(decideOutsideTenantAdmission(OTHER_ORG, openGate)).toEqual({ admitted: true });
  });

  it("refuses with a typed result, never a throw, when isProxy throws", () => {
    const throwing = (): boolean => {
      throw new Error("never surfaced");
    };
    expect(decideOutsideTenantAdmission(OTHER_ORG, openGate, throwing)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a valid gate when the supplied detector reports it as a Proxy", () => {
    expect(decideOutsideTenantAdmission(OTHER_ORG, openGate, () => true)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses a gate Proxy when a trusted detector reports it", () => {
    const proxy = new Proxy({ ...openGate }, {});
    expect(decideOutsideTenantAdmission(OTHER_ORG, proxy, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-gate",
    });
  });

  it("refuses the same organisation when the open gate carries a malformed recordedAtIso", () => {
    expect(decideOutsideTenantAdmission(OTHER_ORG, { ...openGate, recordedAtIso: "not-a-date" }, isProxy)).toEqual({
      admitted: false,
      reason: "invalid-recorded-at",
    });
  });
});
