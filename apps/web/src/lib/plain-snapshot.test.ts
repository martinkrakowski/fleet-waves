import { describe, expect, it } from "vitest";
import { snapshotPlainArray, snapshotPlainRecord } from "./plain-snapshot";

const KEYS = ["a", "b"] as const;

function revoked(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function holey(): unknown[] {
  const a: unknown[] = ["a", "a"];
  delete a[0];
  return a;
}

describe("snapshotPlainRecord", () => {
  it("copies allowed own data properties into a null-prototype record", () => {
    const out = snapshotPlainRecord({ a: 1, b: "x" }, KEYS);
    expect(out).not.toBeNull();
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect({ ...out }).toEqual({ a: 1, b: "x" });
    expect({ ...snapshotPlainRecord(Object.create(null), KEYS) }).toEqual({});
  });

  it("refuses null, undefined, and primitives", () => {
    for (const v of [null, undefined, 1, "s", true, 1n, Symbol("s")]) {
      expect(snapshotPlainRecord(v, KEYS)).toBeNull();
    }
  });

  it("refuses arrays, functions and non-plain prototypes", () => {
    expect(snapshotPlainRecord([], KEYS)).toBeNull();
    expect(snapshotPlainRecord(() => 1, KEYS)).toBeNull();
    expect(snapshotPlainRecord(new Map(), KEYS)).toBeNull();
    expect(snapshotPlainRecord(Object.create({ a: 1 }), KEYS)).toBeNull();
  });

  it("refuses over-64 keys, symbol keys, disallowed keys, and __proto__ / constructor / prototype", () => {
    const many: Record<string, number> = {};
    for (let i = 0; i < 65; i++) many[`k${i}`] = i;
    const allowed = Object.keys(many);
    expect(snapshotPlainRecord(many, allowed)).toBeNull();
    const sixtyFour = Object.fromEntries(allowed.slice(0, 64).map((k) => [k, 1]));
    expect(snapshotPlainRecord(sixtyFour, allowed)).not.toBeNull();
    expect(snapshotPlainRecord({ a: 1, [Symbol("s")]: 2 }, KEYS)).toBeNull();
    expect(snapshotPlainRecord({ a: 1, z: 2 }, KEYS)).toBeNull();
    const withProto = JSON.parse('{"a":1,"__proto__":{"b":2}}') as unknown;
    expect(snapshotPlainRecord(withProto, [...KEYS, "__proto__"])).toBeNull();
    expect(
      snapshotPlainRecord({ constructor: 1 }, ["constructor"]),
    ).toBeNull();
    expect(snapshotPlainRecord({ prototype: 1 }, ["prototype"])).toBeNull();
  });

  it("refuses getters without invoking them", () => {
    let calls = 0;
    const hostile = {
      get a() {
        calls += 1;
        return 1;
      },
    };
    expect(snapshotPlainRecord(hostile, KEYS)).toBeNull();
    const setterOnly = {
      set a(_v: number) {
        calls += 1;
      },
    };
    expect(snapshotPlainRecord(setterOnly, KEYS)).toBeNull();
    expect(calls).toBe(0);
  });

  it("returns null for a revoked Proxy; verifies throwing get trap is never consulted", () => {
    expect(snapshotPlainRecord(revoked({ a: 1 }), KEYS)).toBeNull();
    let gets = 0;
    const live = new Proxy(
      { a: 1 },
      {
        get() {
          gets += 1;
          throw new Error("get trap consulted");
        },
      },
    );
    expect({ ...snapshotPlainRecord(live, KEYS) }).toEqual({ a: 1 });
    expect(gets).toBe(0);
    const throwing = new Proxy(
      { a: 1 },
      {
        ownKeys() {
          throw new Error("boom");
        },
      },
    );
    expect(snapshotPlainRecord(throwing, KEYS)).toBeNull();
  });
});

describe("snapshotPlainArray", () => {
  it("copies a plain array", () => {
    const src = ["a", 1, null];
    const out = snapshotPlainArray(src);
    expect(out).toEqual(src);
    expect(out).not.toBe(src);
    expect(snapshotPlainArray([])).toEqual([]);
  });

  it("refuses null, undefined, and primitives", () => {
    for (const v of [null, undefined, 1, "ab", true, Symbol("s")]) {
      expect(snapshotPlainArray(v)).toBeNull();
    }
  });

  it("refuses array-likes and non-arrays", () => {
    expect(snapshotPlainArray({ length: 1, 0: "a" })).toBeNull();
    expect(snapshotPlainArray(new Set(["a"]))).toBeNull();
  });

  it("refuses array holes", () => {
    expect(snapshotPlainArray(holey())).toBeNull();
    const sparse: unknown[] = ["a"];
    sparse.length = 3;
    expect(snapshotPlainArray(sparse)).toBeNull();
  });

  it("refuses length above 1024 before enumeration", () => {
    let reads = 0;
    const big = new Proxy(new Array(1025), {
      getOwnPropertyDescriptor(target, key) {
        if (key !== "length") reads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(snapshotPlainArray(big)).toBeNull();
    expect(reads).toBe(0);
    expect(snapshotPlainArray(new Array(1024).fill(0))).toHaveLength(1024);
    expect(snapshotPlainArray([1, 2, 3], 2)).toBeNull();
  });

  it("refuses extra own keys on an array", () => {
    const named: unknown[] = ["a"];
    Object.defineProperty(named, "constructor", { value: 1, enumerable: true });
    expect(snapshotPlainArray(named)).toBeNull();
    const symbolic = ["a"] as unknown[] & Record<symbol, unknown>;
    symbolic[Symbol("s")] = 1;
    expect(snapshotPlainArray(symbolic)).toBeNull();
  });

  it("refuses getters without invoking them", () => {
    let calls = 0;
    const arr = ["a", "b"];
    Object.defineProperty(arr, 1, {
      get() {
        calls += 1;
        return "b";
      },
      enumerable: true,
      configurable: true,
    });
    expect(snapshotPlainArray(arr)).toBeNull();
    expect(calls).toBe(0);
  });

  it("returns null for a revoked Proxy; verifies throwing get trap is never consulted", () => {
    expect(snapshotPlainArray(revoked([]))).toBeNull();
    let gets = 0;
    const live = new Proxy(["a"], {
      get() {
        gets += 1;
        throw new Error("get trap consulted");
      },
    });
    // Array.isArray sees through a Proxy; reading is by descriptor only.
    expect(snapshotPlainArray(live)).toEqual(["a"]);
    expect(gets).toBe(0);
  });
});
