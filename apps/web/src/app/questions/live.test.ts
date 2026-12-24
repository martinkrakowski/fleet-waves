import { describe, expect, it } from "vitest";
import { loadQuestions } from "./live";
import type { LiveEndpointResult } from "../../lib/api-client";

const QUESTIONS_ENVELOPE = {
  operationId: "op-q1",
  code: "OK",
  result: {
    questions: [
      {
        questionId: "q_live_1",
        revision: 1,
        askedBy: "orchestrator-1",
        title: "Approve the merge",
        body: "Body",
        options: [{ id: "merge", label: "Merge", consequence: "Merges." }],
        recommendation: { optionId: "merge", because: "Checks pass." },
        doorKind: "two-way",
        linkedRequestId: null,
        blocks: [],
        state: "open",
        askedAt: "2026-10-27T10:00:00.000Z",
        expiresAt: null,
        answer: null,
        acknowledgement: null,
      },
    ],
  },
};

type Reply =
  | { source: "api"; data: unknown }
  | { source: "fixture-fallback"; fallbackReason: string | null };

type QuestionQuery = {
  readonly state?: "open" | "answered" | "rejected" | "expired" | "acknowledged";
  readonly limit?: number;
  readonly before?: string;
};

/** A function replies by query: the open read asks for a state, the page read does not. */
function fakeClient(reply: Reply | ((query: QuestionQuery) => Reply)) {
  const queries: QuestionQuery[] = [];
  const client = {
    queries,
    fetchQuestionList: async <T>(
      query: QuestionQuery,
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      queries.push(query);
      const answer = typeof reply === "function" ? reply(query) : reply;
      if (answer.source === "api") {
        return {
          source: "api",
          status: 200,
          data: answer.data as T,
          fallbackReason: null,
        };
      }
      return {
        source: "fixture-fallback",
        status: 501,
        data: fallback,
        fallbackReason: answer.fallbackReason,
      };
    },
  };
  return client;
}

const [BASE] = QUESTIONS_ENVELOPE.result.questions;

function record(questionId: string, revision = 1, state = "open") {
  return { ...BASE, questionId, revision, state };
}

function answer(result: Record<string, unknown>): Reply {
  return { source: "api", data: { operationId: "op", code: "OK", result } };
}

/** The open read gets `open`; the page read gets `paged`. */
function twoReads(open: Reply, paged: Reply) {
  return fakeClient((query) => (query.state === "open" ? open : paged));
}

function page(nextBefore: string | null) {
  return { outcome: "page", nextBefore };
}

describe("loadQuestions", () => {
  const now = () => new Date("2026-10-27T12:00:00Z");

  it("reads the open questions and one page of all states, and lists a question once", async () => {
    const client = fakeClient({ source: "api", data: QUESTIONS_ENVELOPE });
    const data = await loadQuestions(client, now);

    expect(client.queries).toEqual([{ state: "open" }, { limit: 100 }]);
    expect(data.view).toBe("listed");
    expect(data.source).toBe("api");
    expect(data.fallbackReason).toBeNull();
    expect(data.observedAtIso).toBe("2026-10-27T12:00:00.000Z");
    if (data.view === "listed") {
      expect(data.questions).toHaveLength(1);
      expect(data.questions[0].questionId).toBe("q_live_1");
    }
  });

  it("reports not-configured when the boundary is unconfigured", async () => {
    const client = fakeClient({
      source: "fixture-fallback",
      fallbackReason: "api boundary is not configured",
    });
    const data = await loadQuestions(client, now);

    expect(data.view).toBe("not-configured");
    expect(data.source).toBe("fixture-fallback");
    expect(data.fallbackReason).toBe("api boundary is not configured");
    expect(data.observedAtIso).toBe("2026-10-27T12:00:00.000Z");
  });

  it("keeps a 501 fallback reason verbatim", async () => {
    const client = fakeClient({
      source: "fixture-fallback",
      fallbackReason: "api boundary returned 501 NOT_IMPLEMENTED for /v1/questions",
    });
    const data = await loadQuestions(client, now);

    expect(data.view).toBe("error");
    expect(data.source).toBe("fixture-fallback");
    if (data.view === "error") {
      expect(data.reason).toBe(
        "api boundary returned 501 NOT_IMPLEMENTED for /v1/questions",
      );
    }
  });

  it("reports the envelope code when the payload has a non-OK string code", async () => {
    const client = fakeClient({ source: "api", data: { code: "REFUSED" } });
    const data = await loadQuestions(client, now);

    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe("api boundary answered REFUSED for /v1/questions");
    }
  });

  it("reports an unexpected questions shape", async () => {
    const client = fakeClient({
      source: "api",
      data: { code: "OK", result: { questions: "not-an-array" } },
    });
    const data = await loadQuestions(client, now);

    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe(
        "api boundary returned an unexpected questions shape for /v1/questions",
      );
    }
  });

  it("uses the injected clock for observedAtIso", async () => {
    const client = fakeClient({ source: "api", data: QUESTIONS_ENVELOPE });
    const data = await loadQuestions(
      client,
      () => new Date("2026-10-27T13:00:00Z"),
    );

    expect(data.observedAtIso).toBe("2026-10-27T13:00:00.000Z");
  });

  const listedIds = (data: Awaited<ReturnType<typeof loadQuestions>>) =>
    data.view === "listed" ? data.questions.map((q) => q.questionId).sort() : null;

  it("shows an open question that is older than the loaded page", async () => {
    const client = twoReads(
      answer({ questions: [record("q_old_open")] }),
      answer({ questions: [record("q_new_done", 2, "answered")], page: page("q_new_done") }),
    );
    const data = await loadQuestions(client, now);

    expect(listedIds(data)).toEqual(["q_new_done", "q_old_open"]);
    expect(data).toMatchObject({ allLoaded: false, nextBefore: "q_new_done", fromCursor: false });
  });

  it("asks for the page before the cursor of the address", async () => {
    const client = twoReads(
      answer({ questions: [] }),
      answer({ questions: [], page: page(null) }),
    );
    const data = await loadQuestions(client, now, "q_cursor");

    expect(client.queries).toEqual([{ state: "open" }, { limit: 100, before: "q_cursor" }]);
    expect(data).toMatchObject({ view: "listed", fromCursor: true, allLoaded: false, nextBefore: null });
  });

  it("keeps the newer revision when both reads hold a question", async () => {
    const client = twoReads(
      answer({ questions: [record("q_a", 1, "open"), record("q_b", 3, "open")] }),
      answer({
        questions: [record("q_a", 2, "answered"), record("q_b", 2, "expired")],
        page: page(null),
      }),
    );
    const data = await loadQuestions(client, now);

    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.questions.map((q) => [q.questionId, q.revision, q.state]).sort()).toEqual([
        ["q_a", 2, "answered"],
        ["q_b", 3, "open"],
      ]);
    }
  });

  it("keeps the record of the open read when both reads hold the same revision", async () => {
    const client = twoReads(
      answer({ questions: [{ ...record("q_a", 2), title: "from the open read" }] }),
      answer({
        questions: [{ ...record("q_a", 2), title: "from the page read" }],
        page: page(null),
      }),
    );
    const data = await loadQuestions(client, now);

    expect(data).toMatchObject({ questions: [{ title: "from the open read" }] });
  });

  it("sends the cursor as the address has it, without trimming", async () => {
    const client = fakeClient({ source: "api", data: QUESTIONS_ENVELOPE });
    await loadQuestions(client, now, " q_a ");

    expect(client.queries).toContainEqual({ limit: 100, before: " q_a " });
  });

  it("says that the cursor of the address cannot be a question id", async () => {
    const client = fakeClient({ source: "api", data: QUESTIONS_ENVELOPE });
    const data = await loadQuestions(client, now, "");

    expect(data).toMatchObject({
      view: "error",
      reason: "the before in the page address cannot be a question id",
    });
  });

  it("shows the reason when either read fails", async () => {
    const good = answer({ questions: [record("q_a")], page: page(null) });
    const failed: Reply = { source: "fixture-fallback", fallbackReason: "api boundary returned 500" };
    const unreadable = answer({ questions: { length: 0 } });
    const cases: ReadonlyArray<readonly [Reply, Reply, string]> = [
      [failed, good, "api boundary returned 500"],
      [good, failed, "api boundary returned 500"],
      [unreadable, good, "api boundary returned an unexpected questions shape for /v1/questions"],
      [good, unreadable, "api boundary returned an unexpected questions shape for /v1/questions"],
    ];
    for (const [open, paged, reason] of cases) {
      const data = await loadQuestions(twoReads(open, paged), now);
      expect(data).toMatchObject({ view: "error", reason });
      expect(data).not.toHaveProperty("questions");
    }
  });

  it("refuses an answer whose page has the wrong form", async () => {
    const wrong: unknown[] = [
      null,
      undefined,
      "page",
      7,
      [],
      {},
      { outcome: "refused", reason: "invalid-limit" },
      { outcome: "refused", nextBefore: null },
      { nextBefore: null },
      { outcome: "page" },
      { outcome: "page", nextBefore: 5 },
      { outcome: "page", nextBefore: ["q_a"] },
    ];
    for (const value of wrong) {
      const client = twoReads(
        answer({ questions: [] }),
        answer({ questions: [record("q_a")], page: value }),
      );
      const data = await loadQuestions(client, now);
      expect([value, data.view]).toEqual([value, "error"]);
      expect(data).not.toHaveProperty("questions");
    }
  });

  it("accepts a page that carries a key it does not know", async () => {
    const client = twoReads(
      answer({ questions: [], total: 9 }),
      answer({ questions: [record("q_a")], page: { ...page("q_a"), total: 9 }, total: 9 }),
    );
    const data = await loadQuestions(client, now);

    expect(data).toMatchObject({ view: "listed", nextBefore: "q_a" });
  });

  it("asks nothing for a cursor that cannot be a question id", async () => {
    for (const before of ["", "   ", ["q_a", "q_b"], ["q_a"], "q".repeat(257)]) {
      const client = fakeClient({ source: "api", data: QUESTIONS_ENVELOPE });
      const data = await loadQuestions(client, now, before);

      expect(client.queries).toEqual([]);
      expect(data).toMatchObject({ view: "error", fromCursor: true });
    }
  });

  it("sends a cursor of 256 characters", async () => {
    const client = fakeClient({ source: "api", data: QUESTIONS_ENVELOPE });
    await loadQuestions(client, now, "q".repeat(256));

    expect(client.queries).toHaveLength(2);
  });

  it("takes an answer without a page as the whole list", async () => {
    const client = fakeClient({ source: "api", data: QUESTIONS_ENVELOPE });
    for (const before of [undefined, "q_cursor"]) {
      const data = await loadQuestions(client, now, before);
      expect(data).toMatchObject({ view: "listed", allLoaded: true, nextBefore: null });
    }
  });

  it("takes a first page with nothing older as everything", async () => {
    const client = twoReads(
      answer({ questions: [] }),
      answer({ questions: [record("q_a")], page: page(null) }),
    );
    const data = await loadQuestions(client, now);

    expect(data).toMatchObject({ allLoaded: true, nextBefore: null, fromCursor: false });
  });
});
