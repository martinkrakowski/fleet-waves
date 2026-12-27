/**
 * What the four buttons of the operations card do while writes of the attempt
 * wait: the card is called as a function with held React state, its buttons and
 * confirmations are pressed, and the answers are given by the test.
 */
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlertBox, Button } from "@fleet/ui";

import type { AttemptPageData } from "../live";
import type { AttemptDetail } from "../map-inspect";
import { timeLimitReason } from "../attempt-actions";
import { attemptWrites } from "../attempt-write-state";
import { LiveOperationsCard, type AttemptWriteExecutor } from "./live-operations-card";

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], next: 0 }));

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useId: () => "reason",
  useEffect: () => {},
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useState: (initial: unknown) => {
    const at = hooks.next++;
    if (at >= hooks.slots.length) hooks.slots[at] = initial;
    return [hooks.slots[at], (value: unknown) => (hooks.slots[at] = value)];
  },
}));

type Props = Record<string, unknown> & { children?: ReactNode };
type Node = ReactElement<Props>;

function nodes(tree: ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (typeof tree !== "object" || tree === null || !("props" in tree)) return [];
  const node = tree as Node;
  return [node, ...nodes(node.props.children)];
}

function text(tree: ReactNode): string {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (typeof tree !== "object" || tree === null || !("props" in tree)) return "";
  return text((tree as Node).props.children);
}

const LABELS = {
  reconcile: "Reconcile",
  stop: "Stop",
  collect: "Collect artifacts",
  acceptance: "Request acceptance",
} as const;
type Write = keyof typeof LABELS;
const OTHERS = ["reconcile", "collect", "acceptance"] as const;

let attemptId = "";
let count = 0;
let answers: Map<string, (status: number, body: unknown) => void>;
let sent: string[];

/** Holds every write until the test answers it. */
function hold(operationId: string) {
  sent.push(operationId);
  return new Promise<{ ok: false; status: number; error: string; body: unknown }>((resolve) =>
    answers.set(operationId, (status, body) => resolve({ ok: false, status, error: "answered", body })),
  );
}

function card(executeWrite?: AttemptWriteExecutor): Node[] {
  hooks.next = 0;
  const attempt = {
    id: attemptId,
    workOrderId: "w1",
    sessionId: "s1",
    state: "ended",
    reviewerSeat: null,
    artifacts: { headCommit: "a".repeat(40) },
    completion: { endedAtIso: "2026-01-01T00:00:00Z", exitStatus: "completed", authoritative: false, stoppedByRequest: false },
  } as unknown as AttemptDetail;
  const data = { view: "found", attempt, attemptId, source: "api", fallbackReason: null } as unknown as AttemptPageData;
  return nodes(
    LiveOperationsCard({ data, attempt, hints: [], isOffline: false, onCopied: () => {}, executeWrite }),
  );
}

const held: AttemptWriteExecutor = ({ operationId }) => hold(operationId) as ReturnType<AttemptWriteExecutor>;

const button = (write: Write, tree = card(held)) =>
  tree.find((node) => node.type === Button && text(node) === LABELS[write])!;
const dialog = (write: Write, tree = card(held)) =>
  tree.find((node) => node.type === AlertBox && node.props.confirmLabel === LABELS[write])!;

/** Presses the button and, when its dialog opened, the confirm. */
function press(write: Write): boolean {
  (button(write).props.onClick as () => void)();
  const box = dialog(write);
  if (box.props.open !== true || box.props.confirmDisabled === true) return false;
  (box.props.onConfirm as () => void)();
  return true;
}

/** The titles of the result banners, each with its first line. */
const results = () =>
  card(held)
    .filter((node) => "banner" in node.props)
    .map((node) => node.props.banner as { title: string; detail: string });

async function answer(write: Write, status: number, body: unknown) {
  answers.get(write)!(status, body);
  const slot = write === "stop" ? "stop" : "action";
  await vi.waitFor(() => expect(attemptWrites.get(attemptId)[slot].running).toBeNull());
}

beforeEach(() => {
  attemptId = `attempt-${(count += 1)}`;
  // Pending dialog, acceptance dialog, reviewer model.
  hooks.slots = [null, false, "reviewer"];
  answers = new Map();
  sent = [];
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("sessionStorage", { getItem: () => "web-session", removeItem: () => {} });
  vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
    const { operationId } = JSON.parse(String(init.body)) as { operationId: string };
    const given = await hold(operationId);
    return new Response(JSON.stringify(given.body), { status: given.status });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the buttons while a write waits", () => {
  it.each(OTHERS)("offers Stop, and only Stop, while %s waits", async (write) => {
    expect(press(write)).toBe(true);
    await vi.waitFor(() => expect(sent).toEqual([write]));
    expect(button("stop").props["aria-disabled"]).toBeUndefined();
    expect(button("stop").props["aria-describedby"]).toBeUndefined();
    for (const other of OTHERS) {
      expect(button(other).props).toMatchObject({ "aria-disabled": "true", "aria-describedby": "reason" });
      expect(press(other)).toBe(false);
    }
    expect(press("stop")).toBe(true);
    expect(sent).toEqual([write, "stop"]);
  });

  it("offers nothing while a stop waits, a second stop included", () => {
    expect(press("stop")).toBe(true);
    for (const write of ["stop", ...OTHERS] as const) {
      expect(button(write).props).toMatchObject({ "aria-disabled": "true", "aria-describedby": "reason" });
      expect(press(write)).toBe(false);
    }
    expect(sent).toEqual(["stop"]);
  });

  it("sends no stop before the confirm, which names the waiting action only while it waits", async () => {
    (button("stop").props.onClick as () => void)();
    expect(text(dialog("stop"))).not.toContain("still waiting");
    (dialog("stop").props.onCancel as () => void)();
    press("collect");
    (button("stop").props.onClick as () => void)();
    expect(sent).toEqual(["collect"]);
    expect(text(dialog("stop"))).toContain("Collect artifacts is still waiting for its answer:");
    expect(text(dialog("reconcile"))).not.toContain("still waiting");
    await answer("collect", 200, { code: "OK", result: { outcome: "collected" } });
    expect(dialog("stop").props).toMatchObject({ open: true, confirmDisabled: false });
    expect(text(dialog("stop"))).not.toContain("still waiting");
  });

  it("gives the reason of the dimmed buttons once, on the line of the stop when both wait", () => {
    press("reconcile");
    press("stop");
    const lines = card(held).filter((node) => "startedAtMs" in node.props);
    expect(lines.map((node) => [node.props.write, node.props.reasonId])).toEqual([
      ["reconcile", undefined],
      ["stop", "reason"],
    ]);
  });
});

describe("two answers", () => {
  const BUSY = { code: "BUSY", result: { reason: "another action on it is already running" } };
  const refused = { title: "Stop refused", detail: "Busy: another action on it is already running" };
  const done = [
    ["reconcile", { outcome: "ended" }, "Reconcile: the API answered 'ended'"],
    ["collect", { outcome: "collected" }, "Collect artifacts: the API answered 'collected'"],
    [
      "acceptance",
      { outcome: "accepted", candidateHeadSha: "a".repeat(40), receiptId: "r1" },
      "Request acceptance: the API answered 'accepted'",
    ],
  ] as const;

  it("shows a collect that the server refused as busy as refused", async () => {
    press("collect");
    await answer("collect", 409, BUSY);
    expect(results()).toMatchObject([{ ...refused, title: "Collect artifacts refused" }]);
  });

  it.each(done)("shows a refused stop beside the later answer of %s", async (write, result, title) => {
    press(write);
    press("stop");
    await answer("stop", 409, BUSY);
    expect(results()).toMatchObject([refused]);
    expect(button(write).props["aria-disabled"]).toBe("true");
    await answer(write, 200, { code: "OK", result });
    expect(results()).toMatchObject([{ title: expect.stringContaining(title) }, refused]);
    expect(button(write).props["aria-disabled"]).toBeUndefined();
  });

  it.each(done)("keeps the stop waiting when %s is answered first", async (write, result, title) => {
    press(write);
    press("stop");
    await vi.waitFor(() => expect(answers.has(write)).toBe(true));
    await answer(write, 200, { code: "OK", result });
    expect(results()).toHaveLength(1);
    for (const next of ["stop", ...OTHERS] as const) expect(button(next).props["aria-disabled"]).toBe("true");
    await answer("stop", 200, { code: "OK", result: { outcome: "terminated" } });
    expect(results()).toMatchObject([
      { title: expect.stringContaining(title) },
      { title: expect.stringContaining("Stop: the API answered 'terminated'") },
    ]);
  });
});

describe("the limit of an action", () => {
  it.each(["reconcile", "stop", "collect"] as const)("ends %s after 150 seconds without an answer, not before", async (write) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_input: unknown, init: RequestInit) =>
      new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
    (button(write, card()).props.onClick as () => void)();
    (dialog(write, card()).props.onConfirm as () => void)();
    const slot = () => attemptWrites.get(attemptId)[write === "stop" ? "stop" : "action"];
    await vi.advanceTimersByTimeAsync(149_999);
    expect(slot()).toMatchObject({ running: write, banner: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(slot()).toMatchObject({
      running: null,
      banner: { title: `${LABELS[write]}: no answer`, detail: timeLimitReason(150_000) },
    });
  });
});
