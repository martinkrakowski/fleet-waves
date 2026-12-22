/**
 * Unit tests for the owner-question answer helper (QANSWER-1).
 *
 * A fake sender stands in for the write proxy: every test asserts the exact
 * payload each shape sends, that a local refusal sends nothing, and that an
 * uncertain result is reported as uncertain rather than as success or as a
 * clean refusal.
 */

import { describe, expect, it, vi } from "vitest";
import {
  answerConfirmBody,
  answerQuestionViaProxy,
  canAnswerQuestion,
  type AnswerableQuestion,
  type OwnerQuestionAnswerAction,
} from "./question-answers";
import type { ProxySender } from "./board-actions";

const ok = (body: unknown): ReturnType<ProxySender> =>
  Promise.resolve({ ok: true, status: 200, body });
const failed = (status: number | null, error: string, body?: unknown): ReturnType<ProxySender> =>
  Promise.resolve({ ok: false, status, error, body });
const envelope = (result: object | null, code = "OK") => ({ operationId: "op", code, result });

const question: AnswerableQuestion = {
  questionId: "question-1",
  revision: 3,
  title: "pick a lane",
  doorKind: "two-way",
  state: "open",
};

const answeredEnvelope = (revision: number, replayed = false) =>
  envelope({ outcome: "answered", replayed, question: { revision } });

describe("canAnswerQuestion", () => {
  it("allows an open two-way question with a safe id", () => {
    expect(canAnswerQuestion(question)).toBe(true);
  });

  it("refuses a closed, one-way, unsafe-id or malformed question", () => {
    expect(canAnswerQuestion({ ...question, state: "answered" })).toBe(false);
    expect(canAnswerQuestion({ ...question, doorKind: "one-way" })).toBe(false);
    expect(canAnswerQuestion({ ...question, questionId: "a/b" })).toBe(false);
    expect(canAnswerQuestion(null)).toBe(false);
    expect(canAnswerQuestion(undefined)).toBe(false);
    const hostile = {
      get state(): unknown {
        throw new Error("boom");
      },
      doorKind: "two-way",
    };
    expect(canAnswerQuestion(hostile)).toBe(false);
  });
});

describe("answerConfirmBody", () => {
  it("describes the accept, its limits and the live route", () => {
    expect(answerConfirmBody(question, { shape: "accept" })).toEqual({
      does: 'records that you accept "pick a lane" and take the recommended option',
      doesNot: "does not grant anything, merge anything or start anything",
      route: "live: POST /v1/questions/:id/answers (message scope, via web proxy)",
    });
    expect(answerConfirmBody(question, { shape: "reject" }).does).toBe(
      'records that you reject "pick a lane"',
    );
    expect(answerConfirmBody(null, undefined).does).toBe(
      'records an answer to "owner question"',
    );
  });
});

describe("answerQuestionViaProxy happy paths", () => {
  it("sends accept, reject and answer with exactly their own fields", async () => {
    const accept = vi.fn<ProxySender>(() => ok(answeredEnvelope(4)));
    expect(
      await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy: accept }),
    ).toEqual({ ok: true, outcome: "answered", revision: 4 });
    expect(accept.mock.calls[0]?.[0].payload).toEqual({ questionRevision: 3, shape: "accept" });
    expect(accept.mock.calls[0]?.[0]).toMatchObject({
      operationId: "answerOwnerQuestion",
      params: { id: "question-1" },
    });

    const reject = vi.fn<ProxySender>(() => ok(answeredEnvelope(4)));
    await answerQuestionViaProxy(
      question,
      { shape: "reject", reason: "already decided" },
      { sendProxy: reject },
    );
    expect(reject.mock.calls[0]?.[0].payload).toEqual({
      questionRevision: 3,
      shape: "reject",
      reason: "already decided",
    });

    const answer = vi.fn<ProxySender>(() => ok(answeredEnvelope(4)));
    await answerQuestionViaProxy(
      question,
      { shape: "answer", optionId: "opt-2", text: "see the plan" },
      { sendProxy: answer },
    );
    expect(answer.mock.calls[0]?.[0].payload).toEqual({
      questionRevision: 3,
      shape: "answer",
      optionId: "opt-2",
      text: "see the plan",
    });

    const optionOnly = vi.fn<ProxySender>(() => ok(answeredEnvelope(4)));
    await answerQuestionViaProxy(question, { shape: "answer", optionId: "opt-1" }, {
      sendProxy: optionOnly,
    });
    expect(optionOnly.mock.calls[0]?.[0].payload).toEqual({
      questionRevision: 3,
      shape: "answer",
      optionId: "opt-1",
    });
  });

  it("reports a replayed answer", async () => {
    const sendProxy: ProxySender = () => ok(answeredEnvelope(3, true));
    expect(await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy })).toEqual({
      ok: true,
      outcome: "replayed",
      revision: 3,
    });
  });
});

describe("answerQuestionViaProxy local refusals", () => {
  it("sends nothing for a one-way or a closed question", async () => {
    const sendProxy = vi.fn<ProxySender>();
    for (const bad of [
      { ...question, doorKind: "one-way" },
      { ...question, state: "answered" },
    ]) {
      expect(await answerQuestionViaProxy(bad, { shape: "accept" }, { sendProxy })).toMatchObject({
        ok: false,
        code: "refused",
      });
    }
    expect(sendProxy).not.toHaveBeenCalled();
  });

  it("refuses an unsafe id, a bad revision, an unknown shape and an empty answer", async () => {
    const sendProxy = vi.fn<ProxySender>();
    expect(
      await answerQuestionViaProxy(
        { ...question, questionId: "../escape" },
        { shape: "accept" },
        { sendProxy },
      ),
    ).toMatchObject({ ok: false, code: "refused" });
    expect(await answerQuestionViaProxy({ ...question, revision: 0 }, { shape: "accept" }, { sendProxy })).toMatchObject({
      ok: false,
      code: "refused",
    });
    expect(await answerQuestionViaProxy(question, { shape: "merge" }, { sendProxy })).toMatchObject({
      ok: false,
      code: "refused",
    });
    expect(await answerQuestionViaProxy(question, { shape: "answer" }, { sendProxy })).toMatchObject({
      ok: false,
      code: "refused",
    });
    expect(sendProxy).not.toHaveBeenCalled();
  });

  it("sends nothing for text over 4096 bytes", async () => {
    const sendProxy = vi.fn<ProxySender>();
    const long = "x".repeat(4097);
    expect(
      await answerQuestionViaProxy(question, { shape: "answer", text: long }, { sendProxy }),
    ).toMatchObject({ ok: false, code: "refused" });
    expect(
      await answerQuestionViaProxy(question, { shape: "reject", reason: long }, { sendProxy }),
    ).toMatchObject({ ok: false, code: "refused" });
    expect(sendProxy).not.toHaveBeenCalled();
  });
});

describe("answerQuestionViaProxy api refusals", () => {
  it("a stale revision is refused with the reason of the API", async () => {
    const sendProxy: ProxySender = () =>
      failed(422, "refused", envelope({ reason: "the answer names a stale revision; current revision is 4" }, "REFUSED"));
    expect(
      await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy }),
    ).toEqual({
      ok: false,
      code: "refused",
      reason: "the answer names a stale revision; current revision is 4",
      recorded: "no",
    });
  });

  it("maps 403 forbidden as a clean refusal", async () => {
    const sendProxy: ProxySender = () =>
      failed(403, "forbidden", envelope({ reason: "scope missing" }, "FORBIDDEN"));
    expect(await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy })).toEqual({
      ok: false,
      code: "forbidden",
      reason: "scope missing",
      recorded: "no",
    });
  });
});

describe("answerQuestionViaProxy uncertainty", () => {
  it("a timeout leaves the record unknown", async () => {
    const timeout: ProxySender = () => failed(null, "This operation was aborted");
    expect(await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy: timeout })).toEqual({
      ok: false,
      code: "timeout",
      reason: "This operation was aborted",
      recorded: "unknown",
    });
    const thrown: ProxySender = () =>
      Promise.reject(Object.assign(new Error("x"), { name: "AbortError" }));
    expect(await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy: thrown })).toEqual({
      ok: false,
      code: "timeout",
      reason: "the request timed out",
      recorded: "unknown",
    });
  });

  it("a network failure or an unavailable API leaves the record unknown", async () => {
    const network: ProxySender = () => failed(null, "fetch failed");
    expect(await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy: network })).toEqual({
      ok: false,
      code: "network",
      reason: "fetch failed",
      recorded: "unknown",
    });
    const down: ProxySender = () => failed(503, "unavailable");
    expect(await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy: down })).toEqual({
      ok: false,
      code: "unavailable",
      reason: "unavailable",
      recorded: "unknown",
    });
  });

  it("an unreadable answer leaves the record unknown", async () => {
    for (const body of [null, envelope({ outcome: "answered" }), envelope(null), "text"]) {
      const sendProxy: ProxySender = () => ok(body);
      expect(await answerQuestionViaProxy(question, { shape: "accept" }, { sendProxy })).toMatchObject({
        ok: false,
        code: "malformed",
        recorded: "unknown",
      });
    }
  });
});

describe("answerQuestionViaProxy never throws", () => {
  it("refuses hostile question and answer objects", async () => {
    const sendProxy = vi.fn<ProxySender>();
    const hostile = {
      get questionId(): unknown {
        throw new Error("boom");
      },
      revision: 1,
      state: "open",
      doorKind: "two-way",
    };
    expect(await answerQuestionViaProxy(hostile, { shape: "accept" }, { sendProxy })).toMatchObject({
      ok: false,
      code: "refused",
    });
    expect(sendProxy).not.toHaveBeenCalled();
  });
});
