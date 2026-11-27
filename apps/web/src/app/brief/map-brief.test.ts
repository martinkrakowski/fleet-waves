import { describe, expect, it } from "vitest";
import type { WorkOrderBriefEntry } from "./brief-wire";
import {
  MAX_WORK_ORDER_ENTRIES,
  MAX_WORK_ORDER_LIST_LENGTH,
  MAX_WORK_ORDER_STRING_LENGTH as MAX_LENGTH,
  formatBriefDigest,
  parseWorkOrderBriefListEnvelope,
  selectWorkOrderEntry,
} from "./map-brief";

const MAX_LIST = MAX_WORK_ORDER_LIST_LENGTH;
import { WORK_ORDER_BRIEF_LIST_FIXTURE } from "./fixture";

function baseWorkOrder(): Record<string, unknown> {
  return {
    id: "wo-0144",
    projectId: "proj-fleet",
    taskId: "task-144",
    laneId: "lane-3",
    state: "ready",
    revision: 2,
    baseCommit: "0f4c1aa2",
    baseBranch: "main",
    policyRevision: "pol-7",
    risk: "standard",
    ownedPaths: ["apps/web/src/app/brief"],
    prerequisiteWorkOrderIds: [],
    createdAtIso: "2026-10-27T09:00:00.000Z",
    updatedAtIso: "2026-10-27T10:00:00.000Z",
  };
}

function baseAttempt(): Record<string, unknown> {
  return {
    id: "at-0301",
    workOrderId: "wo-0144",
    kind: "initial",
    fixNumber: 0,
    state: "completed",
    outcome: "completed",
    baseCommit: "0f4c1aa2",
    briefDigest: "digest-of-the-frozen-brief",
    ownerDecisionReferences: ["dec-19"],
    createdAtIso: "2026-10-27T09:30:00.000Z",
    updatedAtIso: "2026-10-27T09:59:00.000Z",
  };
}

/** A one-entry envelope built from the raw fields given as overrides. */
function rawEnvelope(entryOverrides: Record<string, unknown> = {}): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    workOrder: baseWorkOrder(),
    latestAttempt: baseAttempt(),
    briefMarkdown: "# wo-0144\n\nBody.",
    ...entryOverrides,
  };
  return { operationId: "op-wo-list", code: "OK", result: { entries: [entry] } };
}

function envelope(entryOverrides: Record<string, unknown> = {}): unknown {
  return rawEnvelope(entryOverrides);
}

describe("parseWorkOrderBriefListEnvelope", () => {
  /** The fixture wrapped in the envelope the API boundary would send. */
  const fixtureEnvelope = {
    code: "OK",
    result: WORK_ORDER_BRIEF_LIST_FIXTURE,
  };

  it("parses the test-only wire fixture", () => {
    const parsed = parseWorkOrderBriefListEnvelope(fixtureEnvelope);
    expect(parsed).not.toBeNull();
    expect(parsed?.entries).toHaveLength(2);
    expect(parsed?.entries[0]?.workOrder.id).toBe("wo-0144");
    expect(parsed?.entries[0]?.latestAttempt?.briefDigest).toBe(
      "digest-of-the-frozen-brief",
    );
    expect(parsed?.entries[1]?.latestAttempt).toBeNull();
    expect(parsed?.entries[1]?.briefMarkdown).toBeNull();
  });

  it("parses a valid minimal envelope", () => {
    const parsed = parseWorkOrderBriefListEnvelope(envelope());
    expect(parsed).not.toBeNull();
    const entry = (parsed as { entries: WorkOrderBriefEntry[] }).entries[0]!;
    expect(entry.workOrder.baseBranch).toBe("main");
    expect(entry.workOrder.risk).toBe("standard");
    expect(entry.workOrder.pullRequestTitle).toBeUndefined();
  });

  it("refuses null, undefined, primitives, and non-object envelopes", () => {
    for (const value of [null, undefined, 42, "envelope", true]) {
      expect(parseWorkOrderBriefListEnvelope(value)).toBeNull();
    }
  });

  it("refuses a missing or wrong envelope code and a missing result", () => {
    const ok = rawEnvelope();
    expect(parseWorkOrderBriefListEnvelope({ ...ok, code: undefined })).toBeNull();
    expect(parseWorkOrderBriefListEnvelope({ code: 7, result: ok.result })).toBeNull();
    expect(parseWorkOrderBriefListEnvelope({ code: "OK" })).toBeNull();
  });

  it("refuses non-array entries and non-array string lists", () => {
    expect(
      parseWorkOrderBriefListEnvelope({ code: "OK", result: { entries: "many" } }),
    ).toBeNull();
    expect(
      parseWorkOrderBriefListEnvelope({ code: "OK", result: { entries: {} } }),
    ).toBeNull();
    // ownedPaths as a non-array
    const badOwned = envelope({ workOrder: { ...baseWorkOrder(), ownedPaths: "apps/web" } });
    expect(parseWorkOrderBriefListEnvelope(badOwned)).toBeNull();
    // prerequisiteWorkOrderIds as a non-array
    const badPrereq = envelope({
      workOrder: { ...baseWorkOrder(), prerequisiteWorkOrderIds: "none" },
    });
    expect(parseWorkOrderBriefListEnvelope(badPrereq)).toBeNull();
    // ownerDecisionReferences as a non-array
    const badRefs = envelope({
      latestAttempt: { ...baseAttempt(), ownerDecisionReferences: "dec-19" },
    });
    expect(parseWorkOrderBriefListEnvelope(badRefs)).toBeNull();
  });

  it("refuses sparse arrays with holes", () => {
    const entry = rawEnvelope().result;
    const holed: unknown[] = [];
    holed[1] = entry;
    const envelopeWithHole = { code: "OK", result: { entries: holed } };
    expect(parseWorkOrderBriefListEnvelope(envelopeWithHole)).toBeNull();
    // a hole inside ownedPaths
    const owned: string[] = [];
    owned[1] = "apps/web";
    const badOwned = envelope({ workOrder: { ...baseWorkOrder(), ownedPaths: owned } });
    expect(parseWorkOrderBriefListEnvelope(badOwned)).toBeNull();
    // a hole inside ownerDecisionReferences
    const refs: string[] = [];
    refs[1] = "dec-19";
    const badRefs = envelope({
      latestAttempt: { ...baseAttempt(), ownerDecisionReferences: refs },
    });
    expect(parseWorkOrderBriefListEnvelope(badRefs)).toBeNull();
  });

  it("refuses arrays where objects are expected", () => {
    expect(parseWorkOrderBriefListEnvelope([])).toBeNull();
    expect(parseWorkOrderBriefListEnvelope({ code: "OK", result: [rawEnvelope()] })).toBeNull();
    expect(
      parseWorkOrderBriefListEnvelope({ code: "OK", result: { entries: [[rawEnvelope()]] } }),
    ).toBeNull();
  });

  it("refuses objects with getter properties without invoking them", () => {
    let invoked = false;
    const giddy = {
      get code() {
        invoked = true;
        return "OK";
      },
      result: { entries: [] },
    };
    expect(parseWorkOrderBriefListEnvelope(giddy)).toBeNull();
    expect(invoked).toBe(false);
    const entryProxy = new Proxy(
      { workOrder: baseWorkOrder(), latestAttempt: baseAttempt(), briefMarkdown: null },
      {
        getOwnPropertyDescriptor(): PropertyDescriptor {
          return {
            get(): unknown {
              invoked = true;
              return "x";
            },
            enumerable: true,
            configurable: true,
          };
        },
      },
    );
    const giddyEntry = { code: "OK", result: { entries: [entryProxy] } };
    expect(parseWorkOrderBriefListEnvelope(giddyEntry)).toBeNull();
    expect(invoked).toBe(false);
  });

  it("refuses oversized entries lists above the bound", () => {
    const entry = (rawEnvelope().result as { entries: unknown[] }).entries[0];
    const oversized = {
      code: "OK",
      result: {
        entries: Array.from({ length: MAX_WORK_ORDER_ENTRIES + 1 }, () => entry),
      },
    };
    expect(parseWorkOrderBriefListEnvelope(oversized)).toBeNull();
    const atBound = {
      code: "OK",
      result: {
        entries: Array.from({ length: MAX_WORK_ORDER_ENTRIES }, () => entry),
      },
    };
    expect(parseWorkOrderBriefListEnvelope(atBound)).not.toBeNull();
  });

  it("refuses missing required entry and attempt fields", () => {
    const noAttempt = envelope({ latestAttempt: undefined });
    expect(parseWorkOrderBriefListEnvelope(noAttempt)).toBeNull();
    const noMarkdown = envelope({ briefMarkdown: undefined });
    expect(parseWorkOrderBriefListEnvelope(noMarkdown)).toBeNull();
    const noRefs = envelope({
      latestAttempt: { ...baseAttempt(), ownerDecisionReferences: undefined },
    });
    expect(parseWorkOrderBriefListEnvelope(noRefs)).toBeNull();
  });

  it("refuses oversized nullable strings and oversized string lists", () => {
    const longOutcome = envelope({
      latestAttempt: { ...baseAttempt(), outcome: "x".repeat(MAX_LENGTH + 1) },
    });
    expect(parseWorkOrderBriefListEnvelope(longOutcome)).toBeNull();
    const longDigest = envelope({
      latestAttempt: { ...baseAttempt(), briefDigest: "x".repeat(MAX_LENGTH + 1) },
    });
    expect(parseWorkOrderBriefListEnvelope(longDigest)).toBeNull();
    const longList = envelope({
      workOrder: {
        ...baseWorkOrder(),
        ownedPaths: Array.from({ length: MAX_LIST + 1 }, () => "apps/web"),
      },
    });
    expect(parseWorkOrderBriefListEnvelope(longList)).toBeNull();
  });

  it("refuses accessor array elements and inherited getters without invoking them", () => {
    let invoked = false;
    const element: unknown[] = [];
    Object.defineProperty(element, 0, {
      get() {
        invoked = true;
        return "apps/web";
      },
      enumerable: true,
      configurable: true,
    });
    const getterElement = envelope({ workOrder: { ...baseWorkOrder(), ownedPaths: element } });
    expect(parseWorkOrderBriefListEnvelope(getterElement)).toBeNull();
    expect(invoked).toBe(false);
    const inherited = Object.create({ code: "OK" }) as Record<string, unknown>;
    inherited.result = { entries: [] };
    expect(parseWorkOrderBriefListEnvelope(inherited)).toBeNull();
  });

  it("refuses inherited getters on missing fields without invoking them", () => {
    let invoked = false;
    const trapField = "id";
    Object.defineProperty(Object.prototype, trapField, {
      get() {
        invoked = true;
        return "wo-inherited";
      },
      configurable: true,
      enumerable: false,
    });
    try {
      const withoutId = baseWorkOrder();
      delete withoutId[trapField];
      const record = envelope({ workOrder: withoutId });
      expect(parseWorkOrderBriefListEnvelope(record)).toBeNull();
      expect(invoked).toBe(false);
    } finally {
      delete (Object.prototype as Record<string, unknown>)[trapField];
    }
  });

  it("refuses arrays with an own Symbol.iterator accessor without invoking it", () => {
    let invoked = false;
    const installIteratorGetter = (array: unknown[]): void => {
      Object.defineProperty(array, Symbol.iterator, {
        get() {
          invoked = true;
          return Array.prototype[Symbol.iterator];
        },
        configurable: true,
        enumerable: false,
      });
    };
    const paths = ["apps/web"];
    installIteratorGetter(paths);
    const getterIterator = envelope({ workOrder: { ...baseWorkOrder(), ownedPaths: paths } });
    expect(parseWorkOrderBriefListEnvelope(getterIterator)).toBeNull();
    expect(invoked).toBe(false);
    const raw = rawEnvelope();
    const entries = (raw.result as { entries: unknown[] }).entries;
    installIteratorGetter(entries);
    const getterEntries = { code: "OK", result: { entries } };
    expect(parseWorkOrderBriefListEnvelope(getterEntries)).toBeNull();
    expect(invoked).toBe(false);
  });

  it("refuses wrong primitives instead of coercing defaults", () => {
    const badRevision = envelope({ workOrder: { ...baseWorkOrder(), revision: "2" } });
    expect(parseWorkOrderBriefListEnvelope(badRevision)).toBeNull();
    const badRisk = envelope({ workOrder: { ...baseWorkOrder(), risk: "low" } });
    expect(parseWorkOrderBriefListEnvelope(badRisk)).toBeNull();
    const badDigest = envelope({ latestAttempt: { ...baseAttempt(), briefDigest: 7 } });
    expect(parseWorkOrderBriefListEnvelope(badDigest)).toBeNull();
    const badBlank = envelope({ workOrder: { ...baseWorkOrder(), id: "" } });
    expect(parseWorkOrderBriefListEnvelope(badBlank)).toBeNull();
  });
});

describe("selectWorkOrderEntry", () => {
  it("picks the requested id and falls back to the first entry", () => {
    const parsed = parseWorkOrderBriefListEnvelope({
      code: "OK",
      result: WORK_ORDER_BRIEF_LIST_FIXTURE,
    });
    const entries = parsed?.entries ?? [];
    expect(selectWorkOrderEntry(entries, "wo-0145")?.workOrder.id).toBe("wo-0145");
    expect(selectWorkOrderEntry(entries, "wo-nope")?.workOrder.id).toBe("wo-0144");
    expect(selectWorkOrderEntry(entries)?.workOrder.id).toBe("wo-0144");
    expect(selectWorkOrderEntry([], "wo-0144")).toBeNull();
  });
});

describe("formatBriefDigest", () => {
  it("renders null as not recorded", () => {
    expect(formatBriefDigest(null)).toBe("not recorded");
    expect(formatBriefDigest("")).toBe("not recorded");
    expect(formatBriefDigest("digest-of-the-frozen-brief")).toBe(
      "digest-of-the-frozen-brief",
    );
    expect(formatBriefDigest("digest-of-the-frozen-brief")).not.toContain("sha256:");
    expect(formatBriefDigest("digest-of-the-frozen-brief")).not.toContain("sample:");
  });
});
