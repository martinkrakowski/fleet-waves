import { readFileSync } from "node:fs";

import { AlertBox, Banner, Button, Card, Select, Switch, TextInput } from "@fleet/ui";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { MAX_SETUP_TEXT_BYTES, isRecord, parseJson } from "../setup-client";
import type { SetupRecommendation, SetupSeat } from "../setup-types";
import { readHostEntries } from "./host-helpers";
import {
  AGY_SECURITY_TEXT,
  AGY_SECURITY_TEXT_VERSION,
  allowsFullMode,
  applyRecommendation,
  buildAcknowledgement,
  matchSeatViolations,
  MAX_CANDIDATE_DEPTH,
  readSeats,
  recommendationDiff,
  recommendationView,
  seatsOf,
  setAgyRunnerMode,
  setUseFreeSeats,
  updateSeat,
} from "./seat-helpers";
import { StepAgySecurity } from "./step-agy-security";
import { StepSeats } from "./step-seats";
import type { Candidate } from "./seat-helpers";
import type { StepSeatsProps } from "./step-seats";

// Components are called as functions; state lives in the slots of the current call.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], next: 0 }));

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useState: (initial: unknown) => {
    const { slots } = hooks;
    const at = hooks.next++;
    if (at >= slots.length) {
      slots[at] = initial;
    }
    return [slots[at], (value: unknown) => void (slots[at] = value)];
  },
}));

type Props = Record<string, unknown> & { readonly children?: ReactNode };

function render<P>(component: (props: P) => ReactNode, props: P, slots: unknown[]): ReactNode {
  hooks.slots = slots;
  hooks.next = 0;
  return component(props);
}

/** Every element of a type in a rendered tree, without rendering the elements themselves. */
function find(node: ReactNode, type: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) {
    return node.flatMap((child: ReactNode) => find(child, type));
  }
  if (typeof node !== "object" || node === null || !("props" in node)) {
    return [];
  }
  const element = node as ReactElement<Props>;
  return [...(element.type === type ? [element] : []), ...find(element.props.children, type)];
}

const call = (element: ReactElement<Props> | undefined, name: string, ...args: unknown[]) =>
  (element?.props[name] as (...values: unknown[]) => void)(...args);

const MALFORMED = { ok: false, reason: "malformed" } as const;
const ISO = "2026-12-26T12:00:00.000Z";

function runnerOf(candidate: Candidate, name: string): Candidate {
  const hosts = candidate.hosts;
  const host = isRecord(hosts) ? hosts[name] : undefined;
  return isRecord(host) && isRecord(host.runner) ? host.runner : {};
}

const seatsIn = (candidate: Candidate): readonly unknown[] => candidate.seats as readonly unknown[];

const SEAT_A: SetupSeat = {
  id: "alpha",
  tool: "opencode",
  model: "claude-sonnet",
  roles: ["implementer"],
  costClass: "plan-quota",
};
const SEAT_B: SetupSeat = {
  id: "beta",
  tool: "agy",
  model: "glm",
  variant: "4.6",
  roles: ["reviewer", "high-risk-reviewer"],
  costClass: "paid",
};

const candidateText = (seats: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ seats, ...extra });

const FLOOR = {
  filesystemScope: "scoped-worktree",
  networkEgressRestricted: true,
  cpuAndMemoryLimited: false,
  processTreeTermination: true,
};

const AGY_HOST = {
  transport: "local",
  worktreeRoot: "/work",
  roles: ["orchestrator", "lane-runner"],
  runner: { kind: "agy", port: 46000, agyMode: "edit-only", capabilities: FLOOR },
};

function draftOf(candidate: Record<string, unknown>) {
  return {
    version: 1 as const,
    baseHash: "absent",
    withheld: [],
    updatedAtIso: ISO,
    candidate,
  };
}

describe("security text", () => {
  it("matches the shipped security text and version source", () => {
    const source = readFileSync(
      new URL("../../../../../../packages/installation/src/agy-security.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("export const AGY_SECURITY_TEXT = [");
    const end = source.indexOf("].join('\\n');", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const lines = [...source.slice(start, end).matchAll(/^ {2}'((?:[^'\\]|\\.)*)',$/gm)].map((match) =>
      JSON.parse(`"${match[1].replace(/\\'/g, "'").replace(/"/g, '\\"')}"`),
    );
    expect(lines.join("\n")).toBe(AGY_SECURITY_TEXT);
    expect(source).toContain(`AGY_SECURITY_TEXT_VERSION = '${AGY_SECURITY_TEXT_VERSION}'`);
  });

  it("allows full mode only when scoped-worktree, restricted egress, and process-tree termination are declared, without requiring cpuAndMemoryLimited", () => {
    expect(allowsFullMode({ kind: "agy", capabilities: FLOOR })).toBe(true);
    expect(allowsFullMode({ kind: "agy", capabilities: { ...FLOOR, cpuAndMemoryLimited: true } })).toBe(true);
    expect(
      allowsFullMode({
        kind: "agy",
        capabilities: { filesystemScope: "scoped-worktree", networkEgressRestricted: true, processTreeTermination: true },
      }),
    ).toBe(true);
    for (const capabilities of [
      { ...FLOOR, filesystemScope: "inherited-directory" },
      { ...FLOOR, networkEgressRestricted: false },
      { ...FLOOR, processTreeTermination: false },
      { ...FLOOR, networkEgressRestricted: undefined },
      undefined,
    ]) {
      expect(allowsFullMode({ kind: "agy", capabilities }), JSON.stringify(capabilities)).toBe(false);
    }
    expect(allowsFullMode({ kind: "opencode", capabilities: FLOOR })).toBe(false);
    expect(allowsFullMode({ capabilities: FLOOR })).toBe(false);
    expect(allowsFullMode(null)).toBe(false);
  });

  it("writes an acknowledgement only for the typed word", () => {
    expect(buildAcknowledgement("full", ISO)).toEqual({
      textVersion: AGY_SECURITY_TEXT_VERSION,
      acceptedAt: ISO,
    });
    for (const typed of ["FULL", "Full", " full", "full ", "full\n", "", "yes", "edit-only"]) {
      expect(buildAcknowledgement(typed, ISO), JSON.stringify(typed)).toBeNull();
    }
    const candidate = { hosts: { box: AGY_HOST } };
    expect(setAgyRunnerMode(candidate, "box", "full", "FULL", ISO)).toBe(candidate);
    expect(setAgyRunnerMode(candidate, "box", "full", "yes", ISO)).toBe(candidate);
    const unsafe = { hosts: { box: { ...AGY_HOST, runner: { ...AGY_HOST.runner, capabilities: { ...FLOOR, processTreeTermination: false } } } } };
    expect(setAgyRunnerMode(unsafe, "box", "full", "full", ISO)).toBe(unsafe);
    const full = setAgyRunnerMode(candidate, "box", "full", "full", ISO);
    expect(runnerOf(full, "box")).toMatchObject({
      agyMode: "full",
      agyAcknowledgement: { textVersion: AGY_SECURITY_TEXT_VERSION, acceptedAt: ISO },
    });
    const editOnly = setAgyRunnerMode(full, "box", "edit-only", "", ISO);
    expect(runnerOf(editOnly, "box").agyMode).toBe("edit-only");
    expect(runnerOf(editOnly, "box").agyAcknowledgement).toBeUndefined();
  });
});

describe("candidate decoding (all refusals are typed { ok: false, reason: 'malformed' }, never thrown)", () => {
  it("refuses candidate input over the byte limit before parsing", () => {
    const base = candidateText([SEAT_A]);
    const atLimit = base + " ".repeat(MAX_SETUP_TEXT_BYTES - base.length);
    expect(readSeats(atLimit).ok).toBe(true);
    expect(readSeats(`${atLimit} `)).toEqual(MALFORMED);
  });

  describe("a value nested deep in a chain step", () => {
    const TOO_DEEP = { ok: false, reason: "too-deep" } as const;
    // The candidate, `chains`, the chain and its step are the first four levels.
    const LEVELS_ABOVE = 4;
    const nest: Readonly<Record<string, (levels: number) => string>> = {
      objects: (levels) => `${'{"a":'.repeat(levels - 1)}{}${"}".repeat(levels - 1)}`,
      arrays: (levels) => "[".repeat(levels) + "]".repeat(levels),
    };
    const textAt = (kind: string, levels: number): string =>
      `{"seats":[${JSON.stringify(SEAT_A)}],"chains":{"implementer":[{"seatId":"alpha","extra":${nest[kind]?.(levels - LEVELS_ABOVE)}}]}}`;
    const recommendation = {
      outcome: "catalogue",
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha" }] },
      reasons: {},
      skipped: [],
    } as unknown as SetupRecommendation;
    const stepOf = (text: string) =>
      render(
        StepSeats,
        {
          draft: draftOf(JSON.parse(text) as Record<string, unknown>),
          onChange: vi.fn(),
          recommendation,
          recommendError: null,
          onRecommend: vi.fn(),
          recommending: false,
          violations: [],
        } satisfies StepSeatsProps,
        [],
      );

    it.each(["objects", "arrays"])("is read, compared and merged at the limit of levels: %s", (kind) => {
      const read = readSeats(textAt(kind, MAX_CANDIDATE_DEPTH));
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(recommendationDiff(read.candidate, recommendation)).toEqual([]);
        expect(applyRecommendation(read.candidate, recommendation)).toEqual(read.candidate);
      }
      expect(find(stepOf(textAt(kind, MAX_CANDIDATE_DEPTH)), Banner)).toEqual([]);
    });

    it.each([
      ["objects", MAX_CANDIDATE_DEPTH + 1],
      ["objects", 3_000],
      ["arrays", MAX_CANDIDATE_DEPTH + 1],
      ["arrays", 3_000],
      ["arrays", 100_000],
    ])("is refused as too deep: %s, %d levels", (kind, levels) => {
      expect(readSeats(textAt(kind, levels))).toEqual(TOO_DEEP);
    });

    it.each([
      ["objects", MAX_CANDIDATE_DEPTH + 1],
      ["objects", 3_000],
      ["objects", 100_000],
      ["arrays", MAX_CANDIDATE_DEPTH + 1],
      ["arrays", 3_000],
      ["arrays", 100_000],
    ])("is named by the step and never thrown into the page: %s, %d levels", (kind, levels) => {
      const banner = stepOf(textAt(kind, levels)) as ReactElement<Props>;
      expect(banner.type).toBe(Banner);
      expect(banner.props.children).toBe(`The draft is nested deeper than ${MAX_CANDIDATE_DEPTH} levels.`);
    });

    it("does not count brackets inside a text, nor many values side by side", () => {
      const wide = { seats: [SEAT_A], note: "[{".repeat(500), list: Array.from({ length: 500 }, () => [{}]) };
      expect(readSeats(JSON.stringify(wide)).ok).toBe(true);
    });
  });

  it.each([
    ["a null", null],
    ["a number", 7],
    ["a string", "alpha"],
    ["an array", ["alpha"]],
    ["an object without a seat id", { state: "inactive" }],
    ["an object whose seat id is not a string", { seatId: 7 }],
  ])("refuses a draft whose chain holds %s as a step", (_what, step) => {
    for (const chain of [[step], [{ seatId: "alpha" }, step]]) {
      expect(readSeats(JSON.stringify({ seats: [SEAT_A], chains: { implementer: chain } }))).toEqual(MALFORMED);
      expect(readSeats(JSON.stringify({ seats: [SEAT_A], chains: { implementer: [], fix: chain } }))).toEqual(MALFORMED);
    }
  });

  it("refuses unparseable text, a missing field, a null and a wrong type", () => {
    const texts = [
      "{",
      "null",
      "[]",
      candidateText(null),
      candidateText([SEAT_A, null]),
      candidateText([{ ...SEAT_A, costClass: undefined }]),
      candidateText([{ ...SEAT_A, id: null }]),
      candidateText([{ ...SEAT_A, roles: "implementer" }]),
      candidateText([{ ...SEAT_A, costClass: 5 }]),
      candidateText([{ ...SEAT_A, variant: 3 }]),
      candidateText({ 0: SEAT_A, length: 1 }),
    ];
    for (const text of texts) {
      expect(readSeats(text), text).toEqual(MALFORMED);
    }
  });

  it("keeps unknown keys unchanged in the candidate", () => {
    const candidate = { schemaVersion: 2, extra: 7, seats: [{ ...SEAT_A, reviewApiModel: "wire" }] };
    const read = readSeats(JSON.stringify(candidate));
    expect(read).toEqual({ ok: true, candidate, seats: [SEAT_A] });
    if (read.ok) {
      const edited = updateSeat(read.candidate, 0, { model: "glm" });
      expect(edited).toEqual({
        schemaVersion: 2,
        extra: 7,
        seats: [{ ...SEAT_A, reviewApiModel: "wire", model: "glm" }],
      });
    }
  });

  it("refuses reserved keys at any depth", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(readSeats(`{"seats":[],"${key}":1}`), key).toEqual(MALFORMED);
      expect(readSeats(`{"seats":[{"${key}":1}]}`), key).toEqual(MALFORMED);
      expect(readSeats(`{"seats":[${JSON.stringify(SEAT_A)}],"chains":{"${key}":[]}}`), key).toEqual(MALFORMED);
      expect(
        readSeats(`{"seats":[${JSON.stringify(SEAT_A)}],"chains":{"implementer":[{"seatId":"alpha","${key}":1}]}}`),
        key,
      ).toEqual(MALFORMED);
    }
  });

  it("refuses an array-like object where an array is declared", () => {
    expect(readSeats(JSON.stringify({ seats: { 0: SEAT_A, length: 1 } }))).toEqual(MALFORMED);
    expect(readSeats(JSON.stringify({ seats: [{ ...SEAT_A, roles: { 0: "implementer", length: 1 } }] }))).toEqual(
      MALFORMED,
    );
  });

  it("refuses a draft whose chain is not an array", () => {
    const texts = [
      JSON.stringify({ seats: [SEAT_A], chains: { implementer: { 0: { seatId: "alpha" }, length: 1 } } }),
      JSON.stringify({ seats: [SEAT_A], chains: { implementer: "not-an-array" } }),
      JSON.stringify({ seats: [SEAT_A], chains: { implementer: null } }),
      JSON.stringify({ seats: [SEAT_A], chains: { implementer: { seatId: "alpha" } } }),
      JSON.stringify({ seats: [SEAT_A], chains: null }),
      JSON.stringify({ seats: [SEAT_A], chains: [] }),
    ];
    for (const text of texts) {
      expect(readSeats(text), text).toEqual(MALFORMED);
    }
    const readable = readSeats(
      JSON.stringify({ seats: [SEAT_A], chains: { implementer: [{ seatId: "alpha" }], fix: [] } }),
    );
    expect(readable.ok).toBe(true);
    expect(readSeats(JSON.stringify({ seats: [SEAT_A], chains: {} })).ok).toBe(true);
  });

  it("an absent seats key reads as no seats", () => {
    expect(readSeats(JSON.stringify({ policy: { useFreeSeats: false } }))).toEqual({
      ok: true,
      candidate: { policy: { useFreeSeats: false } },
      seats: [],
    });
    expect(seatsOf({})).toEqual([]);
    expect(seatsOf({ seats: [SEAT_A] })).toEqual([SEAT_A]);
  });

  it("a present seats value that is not an array is malformed", () => {
    expect(readSeats(JSON.stringify({ seats: null }))).toEqual(MALFORMED);
    expect(readSeats(JSON.stringify({ seats: "alpha" }))).toEqual(MALFORMED);
    expect(readSeats(JSON.stringify({ seats: { 0: SEAT_A, length: 1 } }))).toEqual(MALFORMED);
    expect(seatsOf({ seats: undefined })).toBeNull();
  });
});

describe("policy violations", () => {
  it("never drops a violation", () => {
    const violations = [
      "seats[1].model: unknown model",
      "seats[2].id: no seat at this index",
      "forge.mode: required",
    ];
    const matched = matchSeatViolations(violations, [SEAT_A, SEAT_B]);
    expect(matched.byIndex).toEqual({ 1: ["seats[1].model: unknown model"] });
    expect(matched.unmatched).toEqual(["seats[2].id: no seat at this index", "forge.mode: required"]);
    const many = matchSeatViolations(
      ["seats[0]: duplicate id", "seats[0].roles: free seat alone", "other"],
      [SEAT_A, SEAT_B],
    );
    expect(many.byIndex[0]).toEqual(["seats[0]: duplicate id", "seats[0].roles: free seat alone"]);
    expect(many.unmatched).toEqual(["other"]);
  });
});

describe("recommendation", () => {
  const catalogue: SetupRecommendation = {
    version: "1",
    outcome: "catalogue",
    seats: [SEAT_A, SEAT_B],
    chains: { implementer: [{ seatId: "alpha" }], reviewer: [{ seatId: "beta" }] },
    reasons: { alpha: "free plan seat", beta: "different model family" },
    skipped: ["tool grok skipped: signed out"],
  };

  it("keeps seats when a recommendation cannot be read", () => {
    expect(recommendationView(null, "malformed", { seats: [SEAT_A] })).toEqual({
      kind: "unavailable",
      reason: "malformed",
    });
    expect(recommendationView(null, null, { seats: [SEAT_A] })).toEqual({ kind: "none" });
    expect(applyRecommendation({ seats: [SEAT_A] }, { ...catalogue, outcome: "no-valid-catalogue", reasons: ["none"], skipped: [] })).toEqual({
      seats: [SEAT_A],
    });
    const onChange = vi.fn();
    const tree = render(
      StepSeats,
      {
        draft: draftOf({ seats: [SEAT_A] }),
        onChange,
        recommendation: null,
        recommendError: "malformed",
        onRecommend: vi.fn(),
        recommending: false,
        violations: [],
      } satisfies StepSeatsProps,
      [],
    );
    const section = tree as ReactElement<Props>;
    const panelElement = (section.props.children as ReactNode[]).flat().find((node): node is ReactElement<Props> =>
      typeof node === "object" && node !== null && "props" in node && (node as ReactElement<Props>).props.view !== undefined,
    );
    const panel = render(panelElement?.type as (props: Props) => ReactNode, panelElement?.props as Props, []);
    expect(find(panel, Banner)[0]?.props.children).toBe("malformed");
    const seatElement = (section.props.children as ReactNode[]).flat().find((node): node is ReactElement<Props> =>
      typeof node === "object" && node !== null && "props" in node && (node as ReactElement<Props>).props.index !== undefined,
    );
    const seat = render(seatElement?.type as (props: Props) => ReactNode, seatElement?.props as Props, []);
    expect(find(seat, TextInput).some((input) => input.props.value === "alpha")).toBe(true);
    expect(find(panel, Button).some((node) => node.props.children === "Apply recommendation")).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows recommendation reasons and a difference before it is applied", () => {
    const candidate = { seats: [SEAT_A] };
    const view = recommendationView(catalogue, null, candidate);
    expect(view).toMatchObject({
      kind: "catalogue",
      reasons: { alpha: "free plan seat", beta: "different model family" },
      skipped: ["tool grok skipped: signed out"],
      changes: ["add seat beta (agy glm)", "add chain implementer", "add chain reviewer"],
    });
    expect(recommendationDiff({ seats: [SEAT_A, { ...SEAT_B, model: "glm-4" }], chains: catalogue.chains }, catalogue)).toEqual([
      "change seat beta",
    ]);
    expect(recommendationDiff({ seats: [SEAT_A, SEAT_B], chains: {} }, { ...catalogue, seats: [SEAT_A], chains: {} })).toEqual([
      "remove seat beta",
    ]);
    expect(applyRecommendation({ seats: candidate.seats, policy: { useFreeSeats: true } }, catalogue)).toEqual({
      seats: [SEAT_A, SEAT_B],
      chains: catalogue.chains,
      policy: { useFreeSeats: true },
    });
    expect(setUseFreeSeats({ policy: { useFreeSeats: true } }, false)).toEqual({ policy: { useFreeSeats: false } });
  });

  it("applying a recommendation keeps state, reason, until, agent and unknown keys of a seat with the same id", () => {
    const existing = {
      ...SEAT_A,
      model: "old-model",
      state: "inactive",
      reason: "paused by operator",
      until: "2026-12-31T00:00:00.000Z",
      agent: "manual",
      extraNote: "operator note",
    };
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [{ ...SEAT_A, tool: "agy", model: "glm", variant: "4.6", costClass: "paid" }],
      chains: {},
    };
    const applied = applyRecommendation({ seats: [existing], policy: { useFreeSeats: false } }, recommended);
    expect(applied.seats).toStrictEqual([
      {
        id: "alpha",
        tool: "agy",
        model: "glm",
        variant: "4.6",
        roles: ["implementer"],
        costClass: "paid",
        state: "inactive",
        reason: "paused by operator",
        until: "2026-12-31T00:00:00.000Z",
        agent: "manual",
        extraNote: "operator note",
      },
    ]);
    expect(applied.policy).toEqual({ useFreeSeats: false });
    const added = applyRecommendation({ seats: [existing] }, catalogue);
    expect(added.seats).toHaveLength(2);
    expect(seatsIn(added)[1]).toStrictEqual(SEAT_B);
    const noVariant: SetupSeat = {
      id: "beta",
      tool: "agy",
      model: "glm",
      roles: ["reviewer", "high-risk-reviewer"],
      costClass: "paid",
    };
    const removedVariant = applyRecommendation(
      { seats: [{ ...SEAT_B, state: "inactive", custom: 1 }] },
      { ...catalogue, seats: [noVariant], chains: {} },
    );
    expect(Object.hasOwn(seatsIn(removedVariant)[0] as object, "variant")).toBe(false);
    expect(seatsIn(removedVariant)[0]).toStrictEqual({ ...noVariant, state: "inactive", custom: 1 });
  });

  it("applying a recommendation never activates an inactive seat", () => {
    const inactive = { ...SEAT_A, state: "inactive", reason: "paused", until: "later" };
    const active = { ...SEAT_B, state: "active" };
    const applied = applyRecommendation(
      { seats: [inactive, active] },
      { ...catalogue, seats: [{ ...SEAT_A, model: "new-a" }, { ...SEAT_B, model: "new-b" }], chains: {} },
    );
    expect(seatsIn(applied)[0]).toStrictEqual({ ...SEAT_A, model: "new-a", state: "inactive", reason: "paused", until: "later" });
    expect(seatsIn(applied)[1]).toStrictEqual({ ...SEAT_B, model: "new-b", state: "active" });
    const noState = applyRecommendation({ seats: [SEAT_A] }, catalogue);
    expect(Object.hasOwn(seatsIn(noState)[0] as object, "state")).toBe(false);
  });

  it("applying a recommendation keeps the state of a chain step with the same seat id", () => {
    const existingStep = {
      seatId: "alpha",
      state: "inactive",
      reason: "paused",
      until: "later",
      priority: 2,
      weight: 3,
      triggers: ["on-failure"],
      custom: "keep",
    };
    const candidate = {
      seats: [SEAT_A],
      chains: {
        implementer: [existingStep, { seatId: "obsolete" }, "not-a-record"],
      },
    };
    const applied = applyRecommendation(candidate, {
      ...catalogue,
      chains: { implementer: [{ seatId: "beta" }, { seatId: "alpha" }] },
    });
    expect(applied.chains).toStrictEqual({
      implementer: [{ seatId: "beta" }, existingStep],
    });
  });

  it("a role the recommendation does not name keeps its chain", () => {
    const fixChain = [{ seatId: "alpha", state: "trial", priority: 1 }];
    const candidate = {
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha" }], fix: fixChain, extra: 7 },
    };
    const applied = applyRecommendation(candidate, {
      ...catalogue,
      chains: { implementer: [{ seatId: "beta" }] },
    });
    expect((applied.chains as Record<string, unknown>).fix).toBe(fixChain);
    expect(applied.chains).toStrictEqual({
      implementer: [{ seatId: "beta" }],
      fix: fixChain,
      extra: 7,
    });
  });

  it("the difference lists a kept non-active seat and chain step", () => {
    const candidate = {
      seats: [
        { ...SEAT_A, state: "inactive", reason: "paused" },
        { ...SEAT_B, state: "active" },
      ],
      chains: {
        implementer: [
          { seatId: "alpha", state: "inactive", reason: "paused" },
          { seatId: "beta", state: "active" },
        ],
      },
    };
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "alpha" }, { seatId: "beta" }] },
    };
    expect(recommendationDiff(candidate, recommended)).toEqual([
      "keep seat alpha as inactive",
      "keep chain step alpha as inactive",
    ]);
  });

  it("the difference lists a chain that differs only in order", () => {
    const candidate = {
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "alpha" }, { seatId: "beta" }] },
    };
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "beta" }, { seatId: "alpha" }] },
    };
    expect(recommendationDiff(candidate, recommended)).toEqual([
      "change chain implementer: alpha, beta -> beta, alpha",
    ]);
  });

  it("the difference names the priority of a kept chain step", () => {
    const candidate = {
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "alpha", priority: 1 }, { seatId: "beta", priority: 0 }] },
    };
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "alpha" }, { seatId: "beta" }] },
    };
    expect(recommendationDiff(candidate, recommended)).toEqual([
      "keep chain step alpha with priority 1",
      "keep chain step beta with priority 0",
    ]);
  });

  it("the difference shows a priority that is not a number by its content", () => {
    const withPriority = (priority: unknown) => ({
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha", priority }] },
    });
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha" }] },
    };
    const cases: readonly (readonly [unknown, string])[] = [
      [{ b: 2, a: 1, B: 3 }, '{"B":3,"a":1,"b":2}'],
      [[1, 2], "[1,2]"],
      ["high", "high"],
      [null, "null"],
      [true, "true"],
    ];
    for (const [priority, shown] of cases) {
      expect(recommendationDiff(withPriority(priority), recommended)).toEqual([
        `keep chain step alpha with priority ${shown}`,
      ]);
    }
  });

  it("the difference does not depend on key order", () => {
    const reordered = {
      costClass: "plan-quota",
      state: "inactive",
      roles: ["implementer"],
      model: "claude-sonnet",
      tool: "opencode",
      id: "alpha",
    };
    const candidate = {
      seats: [reordered],
      chains: { implementer: [{ priority: 2, seatId: "alpha", state: "inactive" }] },
    };
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha" }] },
    };
    expect(recommendationDiff(candidate, recommended)).toEqual([
      "keep seat alpha as inactive",
      "keep chain step alpha as inactive",
      "keep chain step alpha with priority 2",
    ]);
  });

  it("a duplicate seat id is reported and hides no change", () => {
    const candidate = {
      seats: [
        { ...SEAT_A, model: "older" },
        { ...SEAT_A, model: "older-still" },
      ],
      chains: {},
    };
    const recommended: SetupRecommendation = { ...catalogue, seats: [SEAT_A, SEAT_B], chains: {} };
    const lines = recommendationDiff(candidate, recommended);
    expect(lines).toContain("duplicate seat id alpha");
    expect(lines).toContain("change seat alpha");
    expect(lines).toContain("add seat beta (agy glm)");
    const duplicatedRecommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A, { ...SEAT_B, model: "new-model" }, { ...SEAT_B, model: "another" }],
      chains: {},
    };
    const dupLines = recommendationDiff({ seats: [SEAT_A, SEAT_B], chains: {} }, duplicatedRecommended);
    expect(dupLines).toContain("duplicate seat id beta");
    expect(dupLines).toContain("change seat beta");
  });

  it("a no-catalogue answer leaves the candidate unchanged", () => {
    const candidate = { seats: [SEAT_A], policy: { useFreeSeats: false } };
    const noCatalogue: SetupRecommendation = {
      ...catalogue,
      outcome: "no-valid-catalogue",
      reasons: ["none"],
      skipped: [],
    };
    expect(applyRecommendation(candidate, noCatalogue)).toBe(candidate);
    const changed = applyRecommendation(candidate, catalogue);
    expect(changed).not.toBe(candidate);
    expect(changed.seats).toEqual([SEAT_A, SEAT_B]);
    expect(changed.chains).toEqual(catalogue.chains);
  });

  it("edit-only changes nothing when the host is missing or the runner is not agy", () => {
    const missing = { hosts: { other: AGY_HOST } };
    expect(setAgyRunnerMode(missing, "box", "edit-only", "", ISO)).toBe(missing);
    const noRunner = { hosts: { box: { transport: "local" } } };
    expect(setAgyRunnerMode(noRunner, "box", "edit-only", "", ISO)).toBe(noRunner);
    const nonAgy = { hosts: { box: { ...AGY_HOST, runner: { kind: "opencode", agyMode: "full" } } } };
    expect(setAgyRunnerMode(nonAgy, "box", "edit-only", "", ISO)).toBe(nonAgy);
    const agy = {
      hosts: {
        box: {
          ...AGY_HOST,
          runner: {
            ...AGY_HOST.runner,
            agyMode: "full",
            agyAcknowledgement: { textVersion: AGY_SECURITY_TEXT_VERSION, acceptedAt: ISO },
          },
        },
      },
    };
    const edited = setAgyRunnerMode(agy, "box", "edit-only", "", ISO);
    expect(runnerOf(edited, "box")).toStrictEqual({ ...AGY_HOST.runner, agyMode: "edit-only" });
  });

  it("a patch value of undefined removes the key from the seat", () => {
    const candidate = {
      seats: [{ ...SEAT_B, state: "inactive", custom: "keep" }],
      policy: { useFreeSeats: false },
    };
    const edited = updateSeat(candidate, 0, { variant: undefined, model: "glm-4.6" });
    expect(Object.hasOwn(seatsIn(edited)[0] as object, "variant")).toBe(false);
    expect(seatsIn(edited)[0]).toStrictEqual({
      id: "beta",
      tool: "agy",
      model: "glm-4.6",
      roles: ["reviewer", "high-risk-reviewer"],
      costClass: "paid",
      state: "inactive",
      custom: "keep",
    });
    expect(edited.policy).toEqual({ useFreeSeats: false });
  });

  it("a chain that cannot be read is not overwritten and is named as malformed", () => {
    const arrayLike = { 0: { seatId: "alpha" }, length: 1 };
    const candidate = { seats: [SEAT_A], chains: { implementer: arrayLike } };
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "beta" }] },
    };
    const applied = applyRecommendation(candidate, recommended);
    expect((applied.chains as Record<string, unknown>).implementer).toBe(arrayLike);
    expect(applied.seats).toStrictEqual([SEAT_A]);
    expect(recommendationDiff(candidate, recommended)).toEqual(["malformed chain implementer"]);
  });

  it("a candidate whose chains container cannot be read holds no steps to keep", () => {
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha" }] },
    };
    const applied = applyRecommendation({ seats: [SEAT_A], chains: null }, recommended);
    expect(applied.chains).toStrictEqual({ implementer: [{ seatId: "alpha" }] });
    expect(applied.seats).toStrictEqual([SEAT_A]);
    expect(recommendationDiff({ seats: [SEAT_A], chains: null }, recommended)).toEqual(["add chain implementer"]);
  });

  it("the merge never copies reserved keys from an existing seat or chain step", () => {
    const seat = JSON.parse(
      '{"id":"alpha","tool":"opencode","model":"claude-sonnet","roles":["implementer"],"costClass":"plan-quota","state":"inactive","__proto__":1,"constructor":2,"prototype":3}',
    );
    const step = JSON.parse('{"seatId":"alpha","state":"inactive","__proto__":1,"constructor":2,"prototype":3}');
    const recommended: SetupRecommendation = {
      ...catalogue,
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha" }] },
    };
    const applied = applyRecommendation({ seats: [seat], chains: { implementer: [step] } }, recommended);
    const appliedSeat = seatsIn(applied)[0] as Record<string, unknown>;
    expect(appliedSeat.state).toBe("inactive");
    expect(Object.keys(appliedSeat)).not.toContain("__proto__");
    expect(Object.keys(appliedSeat)).not.toContain("constructor");
    expect(Object.keys(appliedSeat)).not.toContain("prototype");
    const appliedStep = (applied.chains as Record<string, unknown>).implementer as Record<string, unknown>[];
    expect(appliedStep).toStrictEqual([{ seatId: "alpha", state: "inactive" }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("step components", () => {
  const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

  const stepCatalogue: SetupRecommendation = {
    version: "1",
    outcome: "catalogue",
    seats: [SEAT_A, SEAT_B],
    chains: { implementer: [{ seatId: "alpha" }], reviewer: [{ seatId: "beta" }] },
    reasons: { alpha: "free plan seat", beta: "different family" },
    skipped: ["tool grok skipped: signed out"],
  };

  const dangerTitle = (node: ReactNode) =>
    find(node, Banner)
      .filter((banner) => banner.props.tone === "danger")
      .map((banner) => banner.props.title);

  const alertText = (node: ReactNode) =>
    find(node, "p")
      .map((p) => String(p.props.children))
      .join(" ");

  function agyStep(candidate: Record<string, unknown>) {
    const onChange = vi.fn();
    const slots: unknown[] = [];
    const draft = draftOf(candidate);
    const tree = () => render(StepAgySecurity, { draft, onChange }, slots);
    const card = () => {
      const section = tree() as ReactElement<Props>;
      const children = (section.props.children as ReactNode[]).flat();
      const element = children.find((node): node is ReactElement<Props> =>
        typeof node === "object" && node !== null && "props" in node && (node as ReactElement<Props>).props.hostName !== undefined,
      );
      const component = element?.type as (props: Props) => ReactNode;
      return render(component, element?.props as Props, slots);
    };
    return { draft, onChange, tree, card };
  }

  function seatsStep(
    overrides: Partial<StepSeatsProps> & {
      readonly currentSeats?: readonly SetupSeat[];
      readonly candidate?: Record<string, unknown>;
    } = {},
  ) {
    const { currentSeats = [SEAT_A, SEAT_B], candidate, ...stepOverrides } = overrides;
    const onChange = vi.fn();
    const onRecommend = vi.fn();
    const slots: unknown[] = [];
    const props: StepSeatsProps = {
      draft: draftOf(candidate ?? { seats: currentSeats }),
      onChange,
      recommendation: null,
      recommendError: null,
      onRecommend,
      recommending: false,
      violations: [],
      ...stepOverrides,
    };
    const tree = () => render(StepSeats, props, slots);
    const panel = () => {
      const section = tree() as ReactElement<Props>;
      const children = (section.props.children as ReactNode[]).flat();
      const element = children.find((node): node is ReactElement<Props> =>
        typeof node === "object" && node !== null && "props" in node && (node as ReactElement<Props>).props.view !== undefined,
      );
      const component = element?.type as (props: Props) => ReactNode;
      return render(component, element?.props as Props, slots);
    };
    const seatCard = (at: number) => {
      const section = tree() as ReactElement<Props>;
      const children = (section.props.children as ReactNode[]).flat();
      const cards = children.filter((node): node is ReactElement<Props> =>
        typeof node === "object" && node !== null && "props" in node && (node as ReactElement<Props>).props.index !== undefined,
      );
      const component = cards[at]?.type as (props: Props) => ReactNode;
      return render(component, cards[at]?.props as Props, slots);
    };
    const press = (label: string, node: ReactNode) =>
      call(find(node, Button).find((button) => button.props.children === label), "onClick");
    return { props, onChange, onRecommend, tree, panel, seatCard, press };
  }

  it("shows the agy step only for an agy runner and shows the shipped security text", () => {
    expect(agyStep({ hosts: { box: { ...AGY_HOST, runner: { kind: "opencode", port: 46000 } } } }).tree()).toBeNull();
    expect(agyStep({}).tree()).toBeNull();
    const step = agyStep({ hosts: { box: AGY_HOST } });
    expect(find(step.tree(), "pre")[0]?.props.children).toBe(AGY_SECURITY_TEXT);
  });

  it("never offers a checkbox for full mode and confirms the typed word before writing", () => {
    const step = agyStep({ hosts: { box: AGY_HOST } });
    expect(find(step.card(), Switch)).toHaveLength(0);
    expect(source("./step-agy-security.tsx")).not.toMatch(/\bSwitch\b/);
    const select = find(step.card(), Select)[0];
    const fullOption = find(step.card(), "option").find((option) => option.props.value === "full");
    expect(fullOption?.props.disabled).toBe(false);
    call(select, "onChange", { target: { value: "full" } });
    expect(find(step.card(), TextInput)[0]?.props.label).toBe("Type full to confirm");
    call(find(step.card(), TextInput)[0], "onChange", { target: { value: "FULL" } });
    expect(find(step.card(), Button)[0]?.props.disabled).toBe(true);
    const press = (label: string) => call(find(step.card(), Button).find((b) => b.props.children === label), "onClick");
    press("Enable full mode");
    expect(step.onChange).not.toHaveBeenCalled();
    expect(find(step.card(), AlertBox)[0]?.props.open).toBe(true);
    call(find(step.card(), AlertBox)[0], "onCancel");
    expect(step.onChange).not.toHaveBeenCalled();
    call(find(step.card(), TextInput)[0], "onChange", { target: { value: "full" } });
    press("Enable full mode");
    const dialog = find(step.card(), AlertBox)[0];
    const body = find(dialog?.props.children, "p").map((p) => String(p.props.children)).join(" ");
    expect(body).toContain("writes no installation file");
    expect(body).toContain("No live route runs from this control");
    call(dialog, "onConfirm");
    expect(step.onChange).toHaveBeenCalledTimes(1);
    expect(step.onChange.mock.lastCall?.[0].candidate.hosts.box.runner).toMatchObject({
      agyMode: "full",
      agyAcknowledgement: { textVersion: AGY_SECURITY_TEXT_VERSION, acceptedAt: expect.any(String) },
    });
  });

  it("disables full mode when the isolation floor is not declared", () => {
    const step = agyStep({
      hosts: { box: { ...AGY_HOST, runner: { ...AGY_HOST.runner, capabilities: { ...FLOOR, networkEgressRestricted: false } } } },
    });
    expect(find(step.card(), "option").find((option) => option.props.value === "full")?.props.disabled).toBe(true);
    call(find(step.card(), Select)[0], "onChange", { target: { value: "full" } });
    expect(find(step.card(), TextInput)).toHaveLength(0);
    expect(find(step.card(), Button)[0]?.props.disabled).toBe(true);
    expect(step.onChange).not.toHaveBeenCalled();
  });

  it("attaches violations to the seat named by index and keeps unknown-seat violations", () => {
    const step = seatsStep({
      violations: ["seats[1].model: unknown model", "seats[2]: no such seat", "forge.mode: required"],
    });
    const card0 = step.seatCard(0);
    const card1 = step.seatCard(1);
    expect([find(card0, Card)[0]?.props.title, find(card1, Card)[0]?.props.title]).toEqual([
      "Seat 0: alpha",
      "Seat 1: beta",
    ]);
    expect(find(card1, "p").some((p) => p.props.children === "seats[1].model: unknown model")).toBe(true);
    expect(find(card0, "p").some((p) => p.props.children === "seats[1].model: unknown model")).toBe(false);
    const alerts = [card0, card1, step.tree()]
      .flatMap((node) => find(node, "p"))
      .filter((p) => p.props.role === "alert")
      .map((p) => p.props.children);
    expect(alerts).toEqual(["seats[1].model: unknown model", "seats[2]: no such seat", "forge.mode: required"]);
  });

  it("shows the recommendation diff and applies it only after confirmation", () => {
    const recommendation: SetupRecommendation = {
      version: "1",
      outcome: "catalogue",
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "alpha" }] },
      reasons: { alpha: "free plan seat", beta: "different family" },
      skipped: [],
    };
    const step = seatsStep({ recommendation, currentSeats: [SEAT_A] });
    expect(find(step.panel(), "li").map((li) => li.props.children)).toEqual([
      "add seat beta (agy glm)",
      "add chain implementer",
    ]);
    expect(find(step.panel(), "p").some((p) => p.props.children === "beta (agy glm): different family")).toBe(true);
    expect(find(step.seatCard(0), "p").some((p) => p.props.children === "Recommendation: free plan seat")).toBe(true);
    step.press("Apply recommendation", step.panel());
    expect(step.onChange).not.toHaveBeenCalled();
    const dialog = find(step.panel(), AlertBox)[0];
    const body = find(dialog?.props.children, "p").map((p) => String(p.props.children)).join(" ");
    expect(body).toContain("No live route runs from this control");
    call(dialog, "onConfirm");
    expect(step.onChange.mock.lastCall?.[0].candidate.seats).toEqual([SEAT_A, SEAT_B]);
    expect(step.onChange.mock.lastCall?.[0].candidate.chains).toEqual(recommendation.chains);
  });

  it("refuses a draft whose chain cannot be read and offers no recommendation to apply", () => {
    const recommendation: SetupRecommendation = {
      version: "1",
      outcome: "catalogue",
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "alpha" }] },
      reasons: { alpha: "free plan seat" },
      skipped: [],
    };
    const step = seatsStep({
      recommendation,
      candidate: { seats: [SEAT_A], chains: { implementer: { 0: { seatId: "alpha" }, length: 1 } } },
    });
    const banners = find(step.tree(), Banner);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.props.tone).toBe("danger");
    expect(find(step.tree(), "li")).toHaveLength(0);
    expect(find(step.tree(), Button).some((button) => button.props.children === "Apply recommendation")).toBe(false);
    expect(step.onChange).not.toHaveBeenCalled();
  });

  it("confirms a recommend-again request before calling the parent", () => {
    const step = seatsStep({ recommending: false });
    step.press("Recommend again", step.panel());
    expect(step.onRecommend).not.toHaveBeenCalled();
    const dialog = find(step.panel(), AlertBox)[0];
    const body = find(dialog?.props.children, "p").map((p) => String(p.props.children)).join(" ");
    expect(body).toContain("A live setup API route serves the recommendation");
    call(dialog, "onConfirm");
    expect(step.onRecommend).toHaveBeenCalledTimes(1);
  });

  it("edits a seat inline and toggles the free-seat switch", () => {
    const step = seatsStep();
    const freeSwitch = find(step.tree(), Switch)[0];
    expect(freeSwitch?.props.checked).toBe(true);
    call(freeSwitch, "onChange", false);
    expect(step.onChange.mock.lastCall?.[0].candidate.policy).toEqual({ useFreeSeats: false });
    const model = find(step.seatCard(0), TextInput).find((input) => input.props.label === "Model");
    call(model, "onChange", { target: { value: "glm-4.6" } });
    expect(step.onChange.mock.lastCall?.[0].candidate.seats[0].model).toBe("glm-4.6");
  });

  it("shows no banner before a recommendation is requested", () => {
    const step = seatsStep();
    expect(recommendationView(null, null, { seats: [SEAT_A] })).toEqual({ kind: "none" });
    expect(find(step.panel(), Banner)).toHaveLength(0);
    expect(find(step.panel(), "li")).toHaveLength(0);
    expect(find(step.panel(), Button).some((button) => button.props.children === "Recommend again")).toBe(true);
    expect(find(step.panel(), Button).some((button) => button.props.children === "Apply recommendation")).toBe(false);
    step.press("Recommend again", step.panel());
    expect(step.onRecommend).not.toHaveBeenCalled();
    call(find(step.panel(), AlertBox)[0], "onConfirm");
    expect(step.onRecommend).toHaveBeenCalledTimes(1);
    expect(recommendationView(stepCatalogue, null, { seats: [SEAT_A] })).toMatchObject({ kind: "catalogue" });
  });

  it("shows no banner while a recommendation is requested", () => {
    const stale = seatsStep({ recommendation: stepCatalogue, recommendError: "stale error", recommending: true });
    const panel = stale.panel();
    expect(find(panel, Banner)).toHaveLength(0);
    expect(find(panel, "li")).toHaveLength(0);
    expect(find(panel, "p").some((p) => p.props.children === "Requesting a recommendation…")).toBe(true);
    expect(alertText(panel)).not.toContain("stale error");
    expect(alertText(panel)).not.toContain("free plan seat");
    expect(find(panel, Button).find((button) => button.props.children === "Recommend again")?.props.disabled).toBe(true);
    expect(find(panel, Button).some((button) => button.props.children === "Apply recommendation")).toBe(false);
    const errorOnly = seatsStep({ recommendError: "stale error", recommending: true });
    expect(find(errorOnly.panel(), Banner)).toHaveLength(0);
    const finished = seatsStep({ recommendError: "stale error", recommending: false });
    expect(find(finished.panel(), Banner)[0]?.props.children).toBe("stale error");
  });

  it("shows the banner when the recommendation could not be read", () => {
    const step = seatsStep({ recommendError: "malformed" });
    const banners = find(step.panel(), Banner);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.props.tone).toBe("danger");
    expect(banners[0]?.props.title).toBe("The recommendation could not be read");
    expect(banners[0]?.props.children).toBe("malformed");
    expect(find(step.panel(), "li")).toHaveLength(0);
    expect(recommendationView(null, "malformed", { seats: [SEAT_A] })).toEqual({
      kind: "unavailable",
      reason: "malformed",
    });
    expect(recommendationView(stepCatalogue, "malformed", { seats: [SEAT_A] })).toEqual({
      kind: "unavailable",
      reason: "malformed",
    });
  });

  it("a draft without seats still offers the recommendation", () => {
    const step = seatsStep({ candidate: { policy: { useFreeSeats: true } } });
    expect(find(step.tree(), Banner)).toHaveLength(0);
    expect(find(step.tree(), TextInput)).toHaveLength(0);
    expect(find(step.panel(), Button).some((button) => button.props.children === "Recommend again")).toBe(true);
    expect(find(step.panel(), Button).some((button) => button.props.children === "Apply recommendation")).toBe(false);
    step.press("Recommend again", step.panel());
    expect(step.onRecommend).not.toHaveBeenCalled();
    call(find(step.panel(), AlertBox)[0], "onConfirm");
    expect(step.onRecommend).toHaveBeenCalledTimes(1);
  });

  it("a malformed seats value shows the notice", () => {
    for (const seats of [null, "alpha", 7, { 0: SEAT_A, length: 1 }, [SEAT_A, null]]) {
      const step = seatsStep({ candidate: { seats } });
      expect(dangerTitle(step.tree()), JSON.stringify(seats)).toEqual(["This step cannot show the seats of the draft."]);
      expect(find(step.tree(), Button)).toHaveLength(0);
      expect(step.onChange).not.toHaveBeenCalled();
    }
    expect(dangerTitle(seatsStep({ candidate: { seats: [SEAT_A] } }).tree())).toEqual([]);
  });

  it("a reason is shown only for an own key of the reasons", () => {
    const inheritedIds = ["__proto__", "constructor", "prototype", "toString"];
    const seats = [...inheritedIds.map((id) => ({ ...SEAT_A, id })), SEAT_A];
    const recommendation: SetupRecommendation = {
      ...stepCatalogue,
      seats,
      reasons: { alpha: "free plan seat" },
      chains: {},
    };
    const step = seatsStep({ recommendation, candidate: { seats } });
    const lines = find(step.panel(), "p").map((p) => String(p.props.children));
    for (const id of inheritedIds) {
      expect(lines, id).toContain(`${id} (opencode claude-sonnet): `);
    }
    expect(lines).toContain("alpha (opencode claude-sonnet): free plan seat");
    for (const at of [0, 1, 2, 3]) {
      expect(
        find(step.seatCard(at), "p").some(
          (p) => typeof p.props.children === "string" && p.props.children.startsWith("Recommendation:"),
        ),
        inheritedIds[at],
      ).toBe(false);
    }
    expect(find(step.seatCard(4), "p").some((p) => p.props.children === "Recommendation: free plan seat")).toBe(true);
  });

  it("the apply confirmation says that unnamed seats are removed and kept settings stay", () => {
    const recommendation: SetupRecommendation = {
      ...stepCatalogue,
      seats: [SEAT_A],
      chains: { implementer: [{ seatId: "alpha" }] },
      reasons: { alpha: "free plan seat" },
    };
    const step = seatsStep({ recommendation, currentSeats: [SEAT_A, SEAT_B] });
    step.press("Apply recommendation", step.panel());
    const dialog = find(step.panel(), AlertBox)[0];
    const body = alertText(dialog?.props.children);
    expect(body).toContain("seats of the unsaved draft");
    expect(body).toContain("A seat the recommendation does not name is removed from the draft");
    expect(body).toContain("chains the recommendation names take its order");
    expect(body).toContain("Settings the draft already holds on seats and chain steps that stay");
    expect(body).toContain("such as a pause");
    expect(body).toContain("writes no installation file");
    expect(body).toContain("creates no credential");
    expect(body).toContain("starts no lane");
    expect(body).toContain("No live route runs from this control");
    expect(step.onChange).not.toHaveBeenCalled();
    call(dialog, "onConfirm");
    expect(step.onChange.mock.lastCall?.[0].candidate.seats).toEqual([SEAT_A]);
  });

  it("a malformed hosts value shows the notice and an absent one shows nothing", () => {
    expect(agyStep({}).tree()).toBeNull();
    expect(find(agyStep({ hosts: { box: AGY_HOST } }).tree(), Banner)).toHaveLength(0);
    expect(
      find(agyStep({ hosts: { box: { ...AGY_HOST, runner: { kind: "opencode", port: 46000 } } } }).tree(), Banner),
    ).toHaveLength(0);
    for (const hosts of [null, undefined, [], "box", 7, { box: null }, { box: { ...AGY_HOST, runner: null } }]) {
      const step = agyStep({ hosts });
      expect(dangerTitle(step.tree()), JSON.stringify(hosts)).toEqual([
        "This step cannot show the agy runners of the draft.",
      ]);
      expect(step.onChange).not.toHaveBeenCalled();
    }
  });

  it("the mode held in the draft is shown, not the pending choice", () => {
    const line = (node: ReactNode) =>
      find(node, "p")
        .map((p) => String(p.props.children))
        .find((text) => text.startsWith("Mode in the draft:"));
    const step = agyStep({ hosts: { box: AGY_HOST } });
    expect(line(step.card())).toBe("Mode in the draft: edit-only");
    call(find(step.card(), Select)[0], "onChange", { target: { value: "full" } });
    expect(find(step.card(), Select)[0]?.props.value).toBe("full");
    expect(line(step.card())).toBe("Mode in the draft: edit-only");
    call(find(step.card(), TextInput)[0], "onChange", { target: { value: "full" } });
    call(find(step.card(), Button).find((b) => b.props.children === "Enable full mode"), "onClick");
    expect(line(step.card())).toBe("Mode in the draft: edit-only");
    call(find(step.card(), AlertBox)[0], "onConfirm");
    expect(step.onChange).toHaveBeenCalledTimes(1);
    expect(line(agyStep(step.onChange.mock.lastCall?.[0].candidate).card())).toBe("Mode in the draft: full");
    const full = agyStep({ hosts: { box: { ...AGY_HOST, runner: { ...AGY_HOST.runner, agyMode: "full" } } } });
    expect(line(full.card())).toBe("Mode in the draft: full");
    call(find(full.card(), Select)[0], "onChange", { target: { value: "edit-only" } });
    expect(find(full.card(), Select)[0]?.props.value).toBe("edit-only");
    expect(line(full.card())).toBe("Mode in the draft: full");
  });

  it("a missing agy mode reads as not set", () => {
    const noMode = agyStep({ hosts: { box: { ...AGY_HOST, runner: { kind: "agy", port: 46000, capabilities: FLOOR } } } });
    const otherMode = agyStep({
      hosts: { box: { ...AGY_HOST, runner: { ...AGY_HOST.runner, agyMode: "other" } } },
    });
    const editOnly = agyStep({ hosts: { box: AGY_HOST } });
    const lines = (node: ReactNode) => find(node, "p").map((p) => String(p.props.children));
    expect(lines(noMode.card())).toContain("Mode in the draft: not set");
    expect(lines(otherMode.card())).toContain("Mode in the draft: not set");
    expect(lines(editOnly.card())).toContain("Mode in the draft: edit-only");
  });

  it("the typed word is cleared after the confirmation and when the choice returns to edit-only", () => {
    const step = agyStep({ hosts: { box: AGY_HOST } });
    const choose = (value: string) => call(find(step.card(), Select)[0], "onChange", { target: { value } });
    const typed = () => find(step.card(), TextInput)[0]?.props.value;
    const button = (label: string) => find(step.card(), Button).find((b) => b.props.children === label);
    choose("full");
    call(find(step.card(), TextInput)[0], "onChange", { target: { value: "full" } });
    expect(typed()).toBe("full");
    expect(button("Enable full mode")?.props.disabled).toBe(false);
    call(button("Enable full mode"), "onClick");
    call(find(step.card(), AlertBox)[0], "onConfirm");
    expect(step.onChange).toHaveBeenCalledTimes(1);
    expect(typed()).toBe("");
    expect(button("Enable full mode")?.props.disabled).toBe(true);
    call(find(step.card(), TextInput)[0], "onChange", { target: { value: "full" } });
    expect(button("Enable full mode")?.props.disabled).toBe(false);
    choose("edit-only");
    expect(find(step.card(), TextInput)).toHaveLength(0);
    choose("full");
    expect(typed()).toBe("");
    expect(button("Enable full mode")?.props.disabled).toBe(true);
  });

  it("refuses hostile draft text with a typed result or a danger notice, and keeps unknown keys", () => {
    const base = JSON.stringify({ seats: [SEAT_A], hosts: { box: AGY_HOST }, extra: 7 });
    const atLimit = base + " ".repeat(MAX_SETUP_TEXT_BYTES - base.length);
    expect(readSeats(atLimit).ok).toBe(true);
    expect(readSeats(`${atLimit} `)).toEqual(MALFORMED);
    const huge = JSON.stringify({ seats: [SEAT_A], hosts: { box: AGY_HOST }, extra: "x".repeat(MAX_SETUP_TEXT_BYTES) });
    expect(new TextEncoder().encode(huge).byteLength).toBeGreaterThan(MAX_SETUP_TEXT_BYTES);
    expect(readSeats(huge)).toEqual(MALFORMED);
    expect(readHostEntries(huge)).toEqual(MALFORMED);
    expect(dangerTitle(seatsStep({ candidate: JSON.parse(huge) }).tree())).toEqual([
      "This step cannot show the seats of the draft.",
    ]);
    expect(dangerTitle(agyStep(JSON.parse(huge)).tree())).toEqual([
      "This step cannot show the agy runners of the draft.",
    ]);
    for (const text of ["{", "null", "[]", candidateText(null), candidateText([SEAT_A, null]), candidateText({ 0: SEAT_A, length: 1 })]) {
      expect(readSeats(text), text).toEqual(MALFORMED);
    }
    expect(dangerTitle(seatsStep({ candidate: { seats: { 0: SEAT_A, length: 1 } } }).tree())).toEqual([
      "This step cannot show the seats of the draft.",
    ]);
    expect(dangerTitle(agyStep({ hosts: { 0: AGY_HOST, length: 1 } }).tree())).toEqual([
      "This step cannot show the agy runners of the draft.",
    ]);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(parseJson(`{"reasons":{"${key}":"bad"}}`), key).toBeNull();
      expect(readSeats(`{"seats":[${JSON.stringify(SEAT_A)}],"${key}":1}`), key).toEqual(MALFORMED);
      expect(readHostEntries(`{"hosts":{"${key}":${JSON.stringify(AGY_HOST)}}}`), key).toEqual(MALFORMED);
      expect(dangerTitle(seatsStep({ candidate: JSON.parse(`{"seats":[],"${key}":1}`) }).tree()), key).toEqual([
        "This step cannot show the seats of the draft.",
      ]);
      expect(dangerTitle(agyStep(JSON.parse(`{"hosts":{"${key}":${JSON.stringify(AGY_HOST)}}}`)).tree()), key).toEqual([
        "This step cannot show the agy runners of the draft.",
      ]);
    }
    const candidate = {
      schemaVersion: 2,
      seats: [{ ...SEAT_A, reviewApiModel: "wire" }],
      hosts: { box: { ...AGY_HOST, note: "keep" } },
    };
    expect(readSeats(JSON.stringify(candidate))).toEqual({ ok: true, candidate, seats: [SEAT_A] });
    expect(readHostEntries(JSON.stringify(candidate))?.ok).toBe(true);
  });
});
