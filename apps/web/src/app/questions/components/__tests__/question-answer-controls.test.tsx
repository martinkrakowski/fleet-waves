/**
 * Contracts for the owner-question answer controls. There is no DOM testing
 * library in the web suite: every decision is tested on the pure flow with a
 * fake sender, the markup is rendered to static HTML with a mocked router,
 * and a held-hook renderer presses the real controls to check the React
 * wiring.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlertBox, Button, Select } from "@fleet/ui";
import {
  answerConfirmBody,
  type OwnerQuestionAnswerAction,
  type QuestionAnswerOutcome,
} from "../../../../lib/api/question-answers";
import type { QuestionView } from "../../map-question";
import { QuestionAnswerControls } from "../question-answer-controls";
import {
  QUESTION_CHANGED_MESSAGE,
  answerFlowFor,
  answerOutcomeText,
  clearKeptAnswerFlows,
  createAnswerFlow,
  type AnswerFlow,
  type AnswerFlowOptions,
  type AnswerFlowQuestion,
  type AnswerSender,
} from "../question-answer-flow";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const primed = vi.hoisted(() => ({ flow: null as AnswerFlow | null }));
vi.mock("../question-answer-flow", async (load) => {
  const actual = await load<typeof import("../question-answer-flow")>();
  return {
    ...actual,
    answerFlowFor: (
      question: Parameters<typeof actual.answerFlowFor>[0],
      options?: AnswerFlowOptions,
    ) => primed.flow ?? actual.answerFlowFor(question, options),
  };
});

const hooks = vi.hoisted(() => ({
  slots: [] as {
    kind?: "state" | "effect";
    value?: unknown;
    deps?: readonly unknown[];
    effect?: () => void | (() => void);
    cleanup?: () => void;
    pending?: boolean;
  }[],
  next: 0,
  dirty: false,
}));

function sameDeps(a?: readonly unknown[], b?: readonly unknown[]): boolean {
  if (a === undefined || b === undefined) return false;
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

vi.mock("react", async (load) => {
  const actual = await load<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const at = hooks.next++;
      const slot = hooks.slots[at] ?? (hooks.slots[at] = { kind: "state" as const });
      if (!("value" in slot)) {
        slot.value = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setValue = (next: T | ((previous: T) => T)): void => {
        slot.value =
          typeof next === "function"
            ? (next as (previous: T) => T)(slot.value as T)
            : next;
        hooks.dirty = true;
      };
      return [slot.value as T, setValue] as const;
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const at = hooks.next++;
      const slot = hooks.slots[at] ?? (hooks.slots[at] = { kind: "effect" as const });
      if (!sameDeps(slot.deps, deps)) {
        slot.cleanup?.();
        slot.cleanup = undefined;
        slot.deps = deps;
        slot.effect = effect;
        slot.pending = true;
      }
    },
  };
});

const COMPONENTS_DIR = join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(COMPONENTS_DIR, file), "utf8");
const controls = read("question-answer-controls.tsx");
const flowSource = read("question-answer-flow.ts");
const card = read("question-card.tsx");

const question: QuestionView = {
  questionId: "q-1",
  revision: 3,
  askedBy: "conductor",
  title: "Pick a lane",
  body: "Choose the next lane",
  options: [
    { id: "opt-1", label: "Ship", consequence: "publishes nothing" },
    { id: "opt-2", label: "Hold", consequence: "keeps the queue" },
  ],
  recommendation: { optionId: "opt-1", because: "smaller step" },
  doorKind: "two-way",
  linkedRequestId: null,
  blocks: [],
  state: "open",
  askedAt: "2026-12-31T10:00:00.000Z",
  expiresAt: null,
  answer: null,
  acknowledgement: null,
};

const snapshot: AnswerFlowQuestion = {
  questionId: question.questionId,
  revision: question.revision,
  title: question.title,
  doorKind: question.doorKind,
  state: question.state,
};

const accept: OwnerQuestionAnswerAction = { shape: "accept" };
const answered = (
  outcome: "answered" | "replayed" = "answered",
): QuestionAnswerOutcome => ({ ok: true, outcome, revision: 3 });
const failed = (
  code: Extract<QuestionAnswerOutcome, { ok: false }>["code"],
  reason: string,
  recorded: "no" | "unknown",
): QuestionAnswerOutcome => ({ ok: false, code, reason, recorded });

function deferred() {
  let resolve!: (value: QuestionAnswerOutcome) => void;
  const promise = new Promise<QuestionAnswerOutcome>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function primedFlow(
  action: OwnerQuestionAnswerAction,
  message: string | null = null,
): AnswerFlow {
  return {
    state: {
      open: true,
      busy: false,
      locked: false,
      question: snapshot,
      action,
      message,
      outcome: null,
    },
    open: () => true,
    cancel: () => {},
    sync: () => {},
    confirm: () => Promise.resolve(null),
    subscribe: () => () => {},
  };
}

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

function resetHooks(): void {
  for (const slot of hooks.slots) {
    slot.cleanup?.();
  }
  hooks.slots = [];
  hooks.next = 0;
  hooks.dirty = false;
}

function runEffects(): void {
  for (const slot of hooks.slots) {
    if (slot.kind === "effect" && slot.pending === true && slot.effect !== undefined) {
      slot.pending = false;
      const cleanup = slot.effect();
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    }
  }
}

function renderTree(input: QuestionView): Node[] {
  hooks.next = 0;
  hooks.dirty = false;
  return nodes(QuestionAnswerControls({ question: input }));
}

/** Rerenders like React does: only when a state setter was called. */
function settle(input: QuestionView, tree: Node[]): Node[] {
  if (!hooks.dirty) return tree;
  let current = renderTree(input);
  runEffects();
  if (hooks.dirty) current = renderTree(input);
  return current;
}

function act(
  input: QuestionView,
  tree: Node[],
  event: () => void,
): Node[] {
  hooks.dirty = false;
  event();
  return settle(input, tree);
}

function mountInteractive(input: QuestionView): Node[] {
  resetHooks();
  let tree = renderTree(input);
  runEffects();
  if (hooks.dirty) tree = renderTree(input);
  return tree;
}

function updateInteractive(input: QuestionView): Node[] {
  const next = renderTree(input);
  runEffects();
  return settle(input, next);
}

function staticMarkup(input: QuestionView): string {
  resetHooks();
  return renderToStaticMarkup(createElement(QuestionAnswerControls, { question: input }));
}

function findButton(tree: Node[], label: string): Node {
  const button = tree.find((node) => node.type === Button && text(node) === label);
  if (button === undefined) throw new Error(`missing button: ${label}`);
  return button;
}

function findDialog(tree: Node[]): Node | undefined {
  return tree.find((node) => node.type === AlertBox);
}

beforeEach(() => {
  router.refresh.mockClear();
  resetHooks();
});

afterEach(() => {
  primed.flow = null;
  clearKeptAnswerFlows();
  resetHooks();
});

describe("QuestionAnswerControls and its flow", () => {
  it("opening a dialog sends nothing until it is confirmed", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    primed.flow = flow;
    let tree = mountInteractive(question);
    tree = act(
      question,
      tree,
      findButton(tree, "Accept recommendation").props.onClick as () => void,
    );
    expect(findDialog(tree)?.props.open).toBe(true);
    expect(send).not.toHaveBeenCalled();

    expect(flow.open(question, accept)).toBe(true);
    expect(flow.state.open).toBe(true);
    expect(flow.state.question).toEqual(snapshot);
    expect(flow.state.action).toEqual(accept);
    expect(send).not.toHaveBeenCalled();

    expect(await flow.confirm(question)).toEqual(answered());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(snapshot, accept);
    for (const button of controls.match(/<Button[\s\S]*?<\/Button>/g) ?? []) {
      expect(button).not.toContain("flow.confirm");
      expect(button).not.toContain("answerQuestionViaProxy");
    }
  });

  it("cancel sends nothing", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    expect(flow.open(question, accept)).toBe(true);
    flow.cancel();
    expect(flow.state.open).toBe(false);
    expect(await flow.confirm(question)).toBeNull();
    expect(send).not.toHaveBeenCalled();

    const pending = deferred();
    const slow = createAnswerFlow({ send: () => pending.promise });
    expect(slow.open(question, accept)).toBe(true);
    const inFlight = slow.confirm(question);
    expect(slow.state.busy).toBe(true);
    slow.cancel();
    expect(slow.state.open).toBe(true);
    pending.resolve(answered());
    await inFlight;
    expect(slow.state.busy).toBe(false);
  });

  it("confirm sends the kept question and action exactly once", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    const action: OwnerQuestionAnswerAction = {
      shape: "answer",
      optionId: "opt-2",
      text: "hold this one",
    };
    expect(flow.open(question, action)).toBe(true);
    // Only the title changed: the four compared fields did not, so the kept
    // copy (and its original title) is what gets sent.
    const current = { ...question, title: "A different title" };
    expect(await flow.confirm(current)).toEqual(answered());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(snapshot, action);
    expect(await flow.confirm(current)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("open keeps a copy of the action, not the caller's object", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    const action: { shape: "answer"; optionId: string; text: string } = {
      shape: "answer",
      optionId: "opt-1",
      text: "ship it",
    };
    expect(flow.open(question, action)).toBe(true);
    expect(flow.state.action).not.toBe(action);

    action.optionId = "opt-2";
    action.text = "changed after opening";

    expect(flow.state.action).toEqual({
      shape: "answer",
      optionId: "opt-1",
      text: "ship it",
    });
    expect(await flow.confirm(question)).toEqual(answered());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(snapshot, {
      shape: "answer",
      optionId: "opt-1",
      text: "ship it",
    });
  });

  it("two confirms in the same tick send one answer", async () => {
    const pending = deferred();
    const send = vi.fn<AnswerSender>(() => pending.promise);
    const flow = createAnswerFlow({ send });
    expect(flow.open(question, accept)).toBe(true);
    const first = flow.confirm(question);
    expect(flow.state.busy).toBe(true);
    const second = flow.confirm(question);
    expect(send).toHaveBeenCalledTimes(1);
    pending.resolve(answered());
    expect(await first).toEqual(answered());
    expect(await second).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(flow.state.message).toBe("Answer recorded.");
  });

  it("a one-way or closed question cannot be opened or confirmed", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    for (const bad of [
      { ...question, doorKind: "one-way" as const },
      { ...question, state: "answered" as const },
      { ...question, state: "expired" as const },
      { ...question, questionId: "../escape" },
    ]) {
      expect(flow.open(bad, accept)).toBe(false);
      expect(await flow.confirm(bad)).toBeNull();
      expect(flow.state.open).toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
    expect(controls).toContain("if (!canAnswerQuestion(question)) {");
    expect(controls).toContain("return null;");
  });

  it("a question whose revision changed under the dialog sends nothing", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    const changed = { ...question, revision: 4 };
    expect(flow.open(question, accept)).toBe(true);
    expect(await flow.confirm(changed)).toBeNull();
    expect(flow.state.open).toBe(false);
    expect(flow.state.message).toBe(QUESTION_CHANGED_MESSAGE);
    expect(send).not.toHaveBeenCalled();

    expect(flow.open(question, accept)).toBe(true);
    flow.sync(changed);
    expect(flow.state.open).toBe(false);
    expect(flow.state.message).toBe(QUESTION_CHANGED_MESSAGE);
    expect(await flow.confirm(changed)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("a question that closed under the dialog sends nothing", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    const closed = { ...question, state: "answered" as const };
    expect(flow.open(question, accept)).toBe(true);
    expect(await flow.confirm(closed)).toBeNull();
    expect(flow.state.message).toBe(QUESTION_CHANGED_MESSAGE);
    expect(send).not.toHaveBeenCalled();

    expect(flow.open(question, accept)).toBe(true);
    flow.sync(closed);
    expect(flow.state.open).toBe(false);
    expect(flow.state.message).toBe(QUESTION_CHANGED_MESSAGE);
    expect(await flow.confirm(closed)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("a recorded answer locks the controls for that revision", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    expect(flow.open(question, accept)).toBe(true);
    expect(await flow.confirm(question)).toEqual(answered());
    expect(flow.state.message).toBe("Answer recorded.");
    expect(flow.state.locked).toBe(true);
    expect(flow.open(question, accept)).toBe(false);
    flow.sync(question);
    expect(flow.state.locked).toBe(true);

    expect(answerFlowFor({ ...question, questionId: "q-2" })).not.toBe(flow);
    flow.sync({ ...question, revision: 4 });
    expect(flow.state.locked).toBe(false);
    expect(answerFlowFor({ ...question, revision: 4 })).not.toBe(flow);
    expect(flow.open({ ...question, revision: 4 }, accept)).toBe(true);
    expect(await flow.confirm({ ...question, revision: 4 })).toEqual(answered());
    expect(send).toHaveBeenCalledTimes(2);

    expect(answerOutcomeText(answered("replayed"))).toBe(
      "This answer was already recorded; nothing was changed.",
    );
  });

  it("an unknown outcome locks the controls and never claims a result", async () => {
    const outcome = failed("timeout", "the request timed out", "unknown");
    const flow = createAnswerFlow({ send: () => Promise.resolve(outcome) });
    expect(flow.open(question, accept)).toBe(true);
    expect(await flow.confirm(question)).toEqual(outcome);
    expect(flow.state.message).toBe(
      "This may or may not have been recorded (timeout): the request timed out. Reload the page and check before you answer again.",
    );
    expect(flow.state.message).not.toContain("Answer recorded");
    expect(flow.state.locked).toBe(true);
    expect(flow.open(question, accept)).toBe(false);
    flow.sync({ ...question, state: "answered" });
    expect(flow.state.locked).toBe(true);
    flow.sync({ ...question, revision: 4 });
    expect(flow.state.locked).toBe(false);
  });

  it("a refused answer says not recorded and can be tried again", async () => {
    const refusal = failed("forbidden", "scope missing", "no");
    const send = vi
      .fn<AnswerSender>()
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(answered());
    const flow = createAnswerFlow({ send });
    expect(flow.open(question, accept)).toBe(true);
    expect(await flow.confirm(question)).toEqual(refusal);
    expect(flow.state.message).toBe("Not recorded (forbidden): scope missing");
    expect(flow.state.locked).toBe(false);
    expect(answerFlowFor(question)).not.toBe(flow);
    expect(await flow.confirm(question)).toBeNull();

    expect(flow.open(question, accept)).toBe(true);
    expect(await flow.confirm(question)).toEqual(answered());
    expect(send).toHaveBeenCalledTimes(2);
    expect(flow.state.message).toBe("Answer recorded.");
    expect(answerFlowFor(question)).toBe(flow);
  });

  it("renders controls for an open two-way question only", () => {
    const html = staticMarkup(question);
    expect(html).toContain("Accept recommendation");
    expect(html).toContain("Record answer");
    expect(html).toContain("Reject question");
    expect(html).toContain('maxLength="1365"');
    expect(html).toContain("Answer option");
    expect(html).toContain("Answer text");
    expect(html).toContain("Reject reason");

    for (const closed of [
      { ...question, doorKind: "one-way" as const },
      { ...question, state: "answered" as const },
      { ...question, questionId: "../escape" },
    ]) {
      expect(staticMarkup(closed)).toBe("");
    }

    expect(controls.startsWith('"use client"')).toBe(true);
    expect(controls).toContain("useState(() => answerFlowFor(question))");
    expect(controls).toContain("flow.sync(question)");
    expect(controls).toContain("[question.questionId, question.revision]");
    expect(controls).toContain("useRouter()");
    expect(controls).toContain("void router.refresh()");
    expect(card).toContain("<QuestionAnswerControls question={question} />");
    expect(card).toContain("Or answer with the CLI:");
  });

  it("the dialog names the action, its limits, the route and the revision", () => {
    const cases: readonly {
      action: OwnerQuestionAnswerAction;
      title: string;
      label: string;
      recorded: readonly string[];
    }[] = [
      {
        action: accept,
        title: "Accept the recommendation?",
        label: "Accept recommendation",
        recorded: ["Recommended option: opt-1 — Ship: publishes nothing"],
      },
      {
        action: { shape: "answer", optionId: "opt-2", text: "hold the queue" },
        title: "Record this answer?",
        label: "Record answer",
        recorded: ["Chosen option: opt-2 — Hold: keeps the queue", "Text: hold the queue"],
      },
      {
        action: { shape: "reject", reason: "already decided" },
        title: "Reject this question?",
        label: "Reject question",
        recorded: ["Reason: already decided"],
      },
    ];
    const body = answerConfirmBody(question, accept);
    for (const item of cases) {
      primed.flow = primedFlow(item.action, "Answer recorded.");
      const html = staticMarkup(question);
      const does = answerConfirmBody(question, item.action).does.replace(/"/g, "&quot;");
      expect(html).toContain(item.title);
      expect(html).toContain(item.label);
      expect(html).toContain(does);
      expect(html).toContain(body.doesNot);
      expect(html).toContain(body.route);
      expect(html).toContain("question q-1 · revision 3");
      for (const line of item.recorded) {
        expect(html).toContain(line);
      }
      expect(html).toContain('role="status"');
      expect(html).toContain("Answer recorded.");
    }
    expect(controls).toContain("busy={state.busy}");
    expect(controls).toContain("confirmDisabled={state.busy}");
    expect(flowSource).toContain("answerConfirmBody(question, action)");
  });

  it("a blank option id is not recorded with the answer", () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    primed.flow = flow;

    let tree = mountInteractive(question);
    const select = tree.find((node) => node.type === Select)!;
    tree = act(question, tree, () => {
      (select.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: "   " },
      });
    });
    const textInput = tree.find(
      (node) =>
        node.type === "input" &&
        node.props.id === `question-answer-text-${question.questionId}`,
    )!;
    tree = act(question, tree, () => {
      (textInput.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: "hold the queue" },
      });
    });
    tree = act(question, tree, findButton(tree, "Record answer").props.onClick as () => void);

    expect(flow.state.action).toEqual({ shape: "answer", text: "hold the queue" });
    expect(flow.state.open).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("a changed question closes the mounted dialog", () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
    primed.flow = flow;

    let tree = mountInteractive(question);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    expect(findDialog(tree)?.props.open).toBe(true);

    tree = updateInteractive({ ...question, revision: 4 });
    expect(findDialog(tree)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    const status = tree.find((node) => node.props.role === "status");
    expect(status).toBeDefined();
    expect(text(status!.props.children)).toContain(QUESTION_CHANGED_MESSAGE);
  });

  it("buttons only open the dialog and only the dialog confirms", async () => {
    const pending = deferred();
    const send = vi.fn<AnswerSender>(() => pending.promise);
    const flow = createAnswerFlow({ send });
    primed.flow = flow;

    let tree = mountInteractive(question);
    expect(findDialog(tree)).toBeUndefined();

    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    expect(send).not.toHaveBeenCalled();
    expect(findDialog(tree)?.props.open).toBe(true);
    tree = act(question, tree, findDialog(tree)!.props.onCancel as () => void);
    expect(findDialog(tree)).toBeUndefined();

    const textInput = tree.find(
      (node) =>
        node.type === "input" &&
        node.props.id === `question-answer-text-${question.questionId}`,
    )!;
    tree = act(question, tree, () => {
      (textInput.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: "hold the queue" },
      });
    });
    tree = act(question, tree, findButton(tree, "Record answer").props.onClick as () => void);
    expect(send).not.toHaveBeenCalled();
    expect(findDialog(tree)?.props.confirmLabel).toBe("Record answer");
    tree = act(question, tree, findDialog(tree)!.props.onCancel as () => void);

    const reasonInput = tree.find(
      (node) =>
        node.type === "input" &&
        node.props.id === `question-answer-reason-${question.questionId}`,
    )!;
    tree = act(question, tree, () => {
      (reasonInput.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: "already decided" },
      });
    });
    tree = act(question, tree, findButton(tree, "Reject question").props.onClick as () => void);
    expect(send).not.toHaveBeenCalled();
    expect(findDialog(tree)?.props.confirmLabel).toBe("Reject question");
    tree = act(question, tree, findDialog(tree)!.props.onCancel as () => void);

    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    const dialog = findDialog(tree)!;
    expect(dialog.props.open).toBe(true);
    expect(dialog.props).toMatchObject({ busy: false, confirmDisabled: false });
    expect(send).not.toHaveBeenCalled();

    tree = act(question, tree, dialog.props.onConfirm as () => void);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(snapshot, accept);
    expect(findDialog(tree)?.props).toMatchObject({
      open: true,
      busy: true,
      confirmDisabled: true,
    });

    pending.resolve(answered());
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    tree = settle(question, tree);
    expect(send).toHaveBeenCalledTimes(1);
    expect(findDialog(tree)).toBeUndefined();
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);
    expect(controls).toContain("onConfirm={() => void onConfirm()}");
    expect(controls).toContain("onCancel={() => cancelDialog()}");
    expect(flowSource).toContain("state.busy = true;");
    expect(flowSource.indexOf("state.busy = true;")).toBeLessThan(
      flowSource.indexOf("await send(copy, action);"),
    );
    expect(flowSource).toContain("if (current === null || changed(copy, current))");
    expect(card).not.toContain("AlertBox");
    expect(card).not.toContain("onConfirm");
  });

  it("the lock of an answered question survives a filter change and a remount", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    primed.flow = createAnswerFlow({ send });
    let tree = mountInteractive(question);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    tree = act(question, tree, findDialog(tree)!.props.onConfirm as () => void);
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    tree = settle(question, tree);
    expect(text(tree.find((node) => node.props.role === "status")!.props.children)).toBe(
      "Answer recorded.",
    );
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);

    // A filter change takes the card away; the next mount takes over the kept flow.
    primed.flow = null;
    tree = mountInteractive(question);
    expect(findDialog(tree)).toBeUndefined();
    expect(text(tree.find((node) => node.props.role === "status")!.props.children)).toBe(
      "Answer recorded.",
    );
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    expect(findDialog(tree)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);

    const unknown = failed("timeout", "the request timed out", "unknown");
    const other = { ...question, questionId: "q-2" };
    primed.flow = createAnswerFlow({ send: () => Promise.resolve(unknown) });
    let unknownTree = mountInteractive(other);
    unknownTree = act(other, unknownTree, findButton(unknownTree, "Accept recommendation").props.onClick as () => void);
    unknownTree = act(other, unknownTree, findDialog(unknownTree)!.props.onConfirm as () => void);
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(2));
    unknownTree = settle(other, unknownTree);
    const outcomeText = text(unknownTree.find((node) => node.props.role === "status")!.props.children);
    expect(outcomeText).toContain("This may or may not have been recorded");
    expect(findButton(unknownTree, "Accept recommendation").props.disabled).toBe(true);

    primed.flow = null;
    unknownTree = mountInteractive(other);
    expect(text(unknownTree.find((node) => node.props.role === "status")!.props.children)).toBe(
      outcomeText,
    );
    expect(findButton(unknownTree, "Accept recommendation").props.disabled).toBe(true);
    unknownTree = act(other, unknownTree, findButton(unknownTree, "Accept recommendation").props.onClick as () => void);
    expect(findDialog(unknownTree)).toBeUndefined();
  });

  it("a remount while an answer is being sent sends no second answer and shows the outcome", async () => {
    const pending = deferred();
    const send = vi.fn<AnswerSender>(() => pending.promise);
    primed.flow = createAnswerFlow({ send });
    let tree = mountInteractive(question);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    tree = act(question, tree, findDialog(tree)!.props.onConfirm as () => void);
    expect(send).toHaveBeenCalledTimes(1);
    expect(router.refresh).not.toHaveBeenCalled();

    // A new card mounts during the send and takes over the kept flow.
    primed.flow = null;
    tree = mountInteractive(question);
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);
    expect(findDialog(tree)?.props).toMatchObject({
      open: true,
      busy: true,
      confirmDisabled: true,
    });
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    expect(findDialog(tree)?.props.busy).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);

    // Another flow of the same question id cannot send while one is kept.
    const stale = createAnswerFlow({ send });
    expect(stale.open(question, accept)).toBe(true);
    expect(await stale.confirm(question)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);

    pending.resolve(answered());
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    tree = settle(question, tree);
    expect(text(tree.find((node) => node.props.role === "status")!.props.children)).toBe(
      "Answer recorded.",
    );
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a new revision releases the kept lock", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    primed.flow = createAnswerFlow({ send });
    let tree = mountInteractive(question);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    tree = act(question, tree, findDialog(tree)!.props.onConfirm as () => void);
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    tree = settle(question, tree);
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);

    const revised = { ...question, revision: 4 };
    tree = updateInteractive(revised);
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(false);
    expect(primed.flow!.state.locked).toBe(false);
    const lockedFlow = primed.flow;
    primed.flow = null;
    expect(answerFlowFor(revised)).not.toBe(lockedFlow);

    primed.flow = createAnswerFlow({ send });
    tree = mountInteractive(revised);
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(false);
    tree = act(revised, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    tree = act(revised, tree, findDialog(tree)!.props.onConfirm as () => void);
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a new revision that arrives during a send is not locked by the old send", async () => {
    const pending = deferred();
    const send = vi.fn<AnswerSender>(() => pending.promise);
    const flow = createAnswerFlow({ send });
    expect(flow.open(question, accept)).toBe(true);
    const inFlight = flow.confirm(question);
    expect(flow.state.busy).toBe(true);
    const revised = { ...question, revision: 4 };
    flow.sync(revised);
    pending.resolve(answered());
    expect(await inFlight).toEqual(answered());
    expect(flow.state.question?.revision).toBe(4);
    expect(flow.state.locked).toBe(false);
    expect(flow.state.message).toBe("Answer recorded.");
    expect(answerFlowFor(revised)).not.toBe(flow);
    expect(flow.open(revised, accept)).toBe(true);
  });

  it("a revision change during a send leaves the new revision usable", async () => {
    const pending = deferred();
    const send = vi.fn<AnswerSender>(() => pending.promise);
    primed.flow = createAnswerFlow({ send });
    let tree = mountInteractive(question);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    tree = act(question, tree, findDialog(tree)!.props.onConfirm as () => void);
    expect(send).toHaveBeenCalledTimes(1);

    const revised = { ...question, revision: 4 };
    tree = updateInteractive(revised);
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);
    pending.resolve(answered());
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    tree = settle(revised, tree);
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(false);
    expect(text(tree.find((node) => node.props.role === "status")!.props.children)).toBe(
      "Answer recorded.",
    );
  });

  it("a sender that throws leaves the question locked with an unknown outcome", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.reject(new Error("offline")));
    primed.flow = createAnswerFlow({ send });
    let tree = mountInteractive(question);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    tree = act(question, tree, findDialog(tree)!.props.onConfirm as () => void);
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    tree = settle(question, tree);
    const outcomeText = text(tree.find((node) => node.props.role === "status")!.props.children);
    expect(outcomeText).toContain("This may or may not have been recorded");
    expect(outcomeText).not.toContain("Answer recorded");
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);

    primed.flow = null;
    tree = mountInteractive(question);
    expect(text(tree.find((node) => node.props.role === "status")!.props.children)).toBe(
      outcomeText,
    );
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);
    tree = act(question, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    expect(findDialog(tree)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("the fields are cleared when the id or the revision changes", () => {
    const findInput = (current: Node[], id: string) =>
      current.find((node) => node.type === "input" && node.props.id === id)!;
    primed.flow = createAnswerFlow({ send: () => Promise.resolve(answered()) });
    let tree = mountInteractive(question);
    tree = act(question, tree, () => {
      (tree.find((node) => node.type === Select)!.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "opt-2" },
      });
    });
    tree = act(question, tree, () => {
      (findInput(tree, `question-answer-text-${question.questionId}`).props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "hold" },
      });
    });
    tree = act(question, tree, () => {
      (findInput(tree, `question-answer-reason-${question.questionId}`).props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "later" },
      });
    });
    expect(findInput(tree, `question-answer-text-${question.questionId}`).props.value).toBe("hold");

    tree = updateInteractive({ ...question, revision: 4 });
    expect(tree.find((node) => node.type === Select)!.props.value).toBe("");
    expect(findInput(tree, `question-answer-text-${question.questionId}`).props.value).toBe("");
    expect(findInput(tree, `question-answer-reason-${question.questionId}`).props.value).toBe("");

    const revised = { ...question, revision: 4 };
    tree = act(revised, tree, () => {
      (findInput(tree, `question-answer-text-${question.questionId}`).props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "again" },
      });
    });
    const next = { ...question, questionId: "q-2" };
    tree = updateInteractive(next);
    expect(tree.find((node) => node.type === Select)!.props.value).toBe("");
    expect(findInput(tree, "question-answer-text-q-2").props.value).toBe("");
    expect(findInput(tree, "question-answer-reason-q-2").props.value).toBe("");
  });

  it("accept is disabled when the recommended option is not in the list", () => {
    const broken = {
      ...question,
      recommendation: { optionId: "opt-missing", because: "smaller step" },
    };
    const html = staticMarkup(broken);
    expect(html).toContain("The recommended option is not in the list.");

    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    primed.flow = createAnswerFlow({ send });
    let tree = mountInteractive(broken);
    expect(findButton(tree, "Accept recommendation").props.disabled).toBe(true);
    tree = act(broken, tree, findButton(tree, "Accept recommendation").props.onClick as () => void);
    expect(findDialog(tree)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();

    const textInput = tree.find(
      (node) =>
        node.type === "input" &&
        node.props.id === `question-answer-text-${broken.questionId}`,
    )!;
    tree = act(broken, tree, () => {
      (textInput.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: "hold the queue" },
      });
    });
    expect(findButton(tree, "Record answer").props.disabled).toBe(false);
    expect(findButton(tree, "Reject question").props.disabled).toBe(false);
    tree = act(broken, tree, findButton(tree, "Reject question").props.onClick as () => void);
    expect(findDialog(tree)?.props.open).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});
