import { readFileSync } from "node:fs";

import { AlertBox, Banner, Button, Card, Select, Switch, TextInput } from "@fleet/ui";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  MAX_SETUP_TEXT_BYTES,
  SETUP_SESSION_STORAGE_KEY,
  callSetupOperation,
  isRecord,
} from "../setup-client";
import type { SetupRecommendation, SetupSeat } from "../setup-types";
import {
  AGY_SECURITY_TEXT,
  AGY_SECURITY_TEXT_VERSION,
  allowsFullMode,
  applyRecommendation,
  buildAcknowledgement,
  matchSeatViolations,
  readSeats,
  recommendationDiff,
  recommendationView,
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

  it("refuses unparseable text, a missing field, a null and a wrong type", () => {
    const texts = [
      "{",
      "null",
      "[]",
      "{}",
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
    }
  });

  it("refuses an array-like object where an array is declared", () => {
    expect(readSeats(JSON.stringify({ seats: { 0: SEAT_A, length: 1 } }))).toEqual(MALFORMED);
    expect(readSeats(JSON.stringify({ seats: [{ ...SEAT_A, roles: { 0: "implementer", length: 1 } }] }))).toEqual(
      MALFORMED,
    );
  });

  it("refuses unknown keys in a recommend answer at the setup-client boundary", async () => {
    const storage = {
      getItem: (key: string) => (key === SETUP_SESSION_STORAGE_KEY ? "session-id" : null),
      setItem: () => {},
    };
    const catalogue: SetupRecommendation = {
      version: "1",
      outcome: "catalogue",
      seats: [SEAT_A, SEAT_B],
      chains: { implementer: [{ seatId: "alpha" }] },
      reasons: { alpha: "chosen", beta: "reviewer" },
      skipped: [],
    };
    const fetchAnswer = (value: unknown) =>
      (async () => new Response(JSON.stringify(value), { status: 200 })) as typeof fetch;
    expect(
      await callSetupOperation("recommend", {}, { storage, fetchImpl: fetchAnswer(catalogue) }),
    ).toEqual({ ok: true, value: catalogue });
    expect(
      await callSetupOperation("recommend", {}, { storage, fetchImpl: fetchAnswer({ ...catalogue, extra: 1 }) }),
    ).toEqual(MALFORMED);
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
    expect(recommendationView(null, "malformed", [SEAT_A])).toEqual({
      kind: "unavailable",
      reason: "malformed",
    });
    expect(recommendationView(null, null, [SEAT_A])).toMatchObject({ kind: "unavailable" });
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
    const current = [SEAT_A];
    const view = recommendationView(catalogue, null, current);
    expect(view).toMatchObject({
      kind: "catalogue",
      reasons: { alpha: "free plan seat", beta: "different model family" },
      skipped: ["tool grok skipped: signed out"],
      changes: ["add seat beta (agy glm)"],
    });
    expect(recommendationDiff([SEAT_A, { ...SEAT_B, model: "glm-4" }], catalogue.seats)).toContain("change seat beta");
    expect(recommendationDiff([SEAT_A, SEAT_B], [SEAT_A])).toEqual(["remove seat beta"]);
    expect(applyRecommendation({ seats: current, policy: { useFreeSeats: true } }, catalogue)).toEqual({
      seats: [SEAT_A, SEAT_B],
      chains: catalogue.chains,
      policy: { useFreeSeats: true },
    });
    expect(setUseFreeSeats({ policy: { useFreeSeats: true } }, false)).toEqual({ policy: { useFreeSeats: false } });
  });
});

describe("step components", () => {
  const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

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

  function seatsStep(overrides: Partial<StepSeatsProps> & { readonly currentSeats?: readonly SetupSeat[] } = {}) {
    const { currentSeats = [SEAT_A, SEAT_B], ...stepOverrides } = overrides;
    const onChange = vi.fn();
    const onRecommend = vi.fn();
    const slots: unknown[] = [];
    const props: StepSeatsProps = {
      draft: draftOf({ seats: currentSeats }),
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
    expect(find(step.panel(), "li").map((li) => li.props.children)).toEqual(["add seat beta (agy glm)"]);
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
});
