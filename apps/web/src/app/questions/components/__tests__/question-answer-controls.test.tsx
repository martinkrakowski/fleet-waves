/**
 * Contracts for the owner-question answer controls. There is no DOM testing
 * library in the web suite: every decision is tested on the pure flow with a
 * fake sender, the markup is rendered to static HTML with a mocked router,
 * and the wiring is pinned against component source.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answerConfirmBody,
  type OwnerQuestionAnswerAction,
  type QuestionAnswerOutcome,
} from "../../../../lib/api/question-answers";
import type { QuestionView } from "../../map-question";
import { QuestionAnswerControls } from "../question-answer-controls";
import {
  QUESTION_CHANGED_MESSAGE,
  answerOutcomeText,
  createAnswerFlow,
  type AnswerFlow,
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
    createAnswerFlow: (options?: { readonly send?: AnswerSender }) =>
      primed.flow ?? actual.createAnswerFlow(options),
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
  };
}

beforeEach(() => {
  router.refresh.mockClear();
});

afterEach(() => {
  primed.flow = null;
});

describe("QuestionAnswerControls and its flow", () => {
  it("opening a dialog sends nothing until it is confirmed", async () => {
    const send = vi.fn<AnswerSender>(() => Promise.resolve(answered()));
    const flow = createAnswerFlow({ send });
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

    flow.sync({ ...question, revision: 4 });
    expect(flow.state.locked).toBe(false);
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
    expect(await flow.confirm(question)).toBeNull();

    expect(flow.open(question, accept)).toBe(true);
    expect(await flow.confirm(question)).toEqual(answered());
    expect(send).toHaveBeenCalledTimes(2);
    expect(flow.state.message).toBe("Answer recorded.");
  });

  it("renders controls for an open two-way question only", () => {
    const html = renderToStaticMarkup(createElement(QuestionAnswerControls, { question }));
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
      expect(renderToStaticMarkup(createElement(QuestionAnswerControls, { question: closed }))).toBe("");
    }

    expect(controls.startsWith('"use client"')).toBe(true);
    expect(controls).toContain("useState(() => createAnswerFlow())");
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
      const html = renderToStaticMarkup(createElement(QuestionAnswerControls, { question }));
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

  it("buttons only open the dialog and only the dialog confirms", () => {
    const buttons = controls.match(/<Button[\s\S]*?<\/Button>/g) ?? [];
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button).toContain("flow.open(");
      expect(button).not.toContain("flow.confirm");
      expect(button).not.toContain("send(");
    }
    expect(controls).toContain("onConfirm={() => void onConfirm()}");
    expect(controls).toContain("onCancel={() => flow.cancel()}");
    expect(controls).toContain("await flow.confirm(question)");
    expect(controls).toContain("void router.refresh()");
    expect(controls).not.toMatch(/<Button[^>]*onClick=\{\(\) => void onConfirm/);
    expect(flowSource).toContain("state.busy = true;");
    expect(flowSource.indexOf("state.busy = true;")).toBeLessThan(
      flowSource.indexOf("await send(copy, action);"),
    );
    expect(flowSource).toContain("if (current === null || changed(copy, current))");
    expect(card).not.toContain("AlertBox");
    expect(card).not.toContain("onConfirm");
  });
});
