// Q5-1: the answer route derives `answeredVia` and `sessionId` exclusively
// from `presentedToken(event)`: body-supplied values are stripped, a session
// token with a non-empty sessionId answers via the web session, and the shared
// bearer (or a blank sessionId) answers via the CLI.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AnswerOwnerQuestionResult } from "@fleet/operator-coordination";

import { configurePresentedTokenResolver } from "../presented-token.js";
import { getOperatorComposition } from "../operator/composition.js";

const VALID_TOKEN = "a".repeat(32);

interface EnvelopeResponse {
  operationId: string;
  code: string;
  result: { outcome?: string; reason?: string } | null;
}

function answeredResult(): AnswerOwnerQuestionResult {
  return {
    outcome: "answered",
    replayed: false,
    question: { questionId: "q-1" },
  } as unknown as AnswerOwnerQuestionResult;
}

describe("POST /v1/questions/:id/answers attribution", () => {
  let server: Server;
  let baseUrl: string;
  let answersPostHandler: EventHandler;
  let execute: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    answersPostHandler = (
      await import("../../routes/v1/questions/[id]/answers.post.js")
    ).default;
  });

  beforeEach(async () => {
    execute = vi
      .spyOn(getOperatorComposition().answerOwnerQuestion, "execute")
      .mockResolvedValue(answeredResult());

    const app = createApp();
    const router = createRouter();
    router.post("/v1/questions/:id/answers", answersPostHandler);
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    configurePresentedTokenResolver(null);
    vi.restoreAllMocks();
  });

  function authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${VALID_TOKEN}`, "content-type": "application/json" };
  }

  function answerBody(): Record<string, unknown> {
    return {
      questionRevision: 1,
      shape: "accept",
      answeredVia: "web",
      sessionId: "spoofed-session",
    };
  }

  async function postAnswer(): Promise<{ status: number; body: EnvelopeResponse }> {
    const res = await fetch(`${baseUrl}/v1/questions/q-1/answers`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(answerBody()),
    });
    return { status: res.status, body: (await res.json()) as EnvelopeResponse };
  }

  it("ignores body answeredVia and sessionId when authenticated with shared bearer and records answeredVia cli", async () => {
    const { status, body } = await postAnswer();
    expect(status).toBe(200);
    expect(body.code).toBe("OK");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({
      questionRevision: 1,
      shape: "accept",
      questionId: "q-1",
      answeredVia: "cli",
    });
  });

  it("derives answeredVia web and sessionId from presentedToken when authenticated with a session token", async () => {
    configurePresentedTokenResolver(() => ({
      tokenId: "session-token",
      scopes: ["message"],
      actor: "owner",
      sessionId: "web-session-7",
    }));

    const { status, body } = await postAnswer();
    expect(status).toBe(200);
    expect(body.code).toBe("OK");
    expect(execute).toHaveBeenCalledWith({
      questionRevision: 1,
      shape: "accept",
      questionId: "q-1",
      answeredVia: "web",
      sessionId: "web-session-7",
    });
  });

  it("falls back to answeredVia cli without sessionId when token sessionId is blank", async () => {
    configurePresentedTokenResolver(() => ({
      tokenId: "session-token",
      scopes: ["message"],
      sessionId: "   ",
    }));

    const { status, body } = await postAnswer();
    expect(status).toBe(200);
    expect(body.code).toBe("OK");
    expect(execute).toHaveBeenCalledWith({
      questionRevision: 1,
      shape: "accept",
      questionId: "q-1",
      answeredVia: "cli",
    });
  });

  it("returns 400 BAD_REQUEST when the request body is not a JSON object", async () => {
    const res = await fetch(`${baseUrl}/v1/questions/q-1/answers`, {
      method: "POST",
      headers: authHeaders(),
      body: "[1,2,3]",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as EnvelopeResponse;
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it("returns 422 REFUSED with the use case reason when answerOwnerQuestion refuses", async () => {
    execute.mockResolvedValue({
      outcome: "refused",
      reason: "one-way questions are answered only by a signed owner decision",
    });

    const { status, body } = await postAnswer();
    expect(status).toBe(422);
    expect(body.code).toBe("REFUSED");
    expect(body.result?.reason).toContain("one-way");
  });

  it("returns 501 NOT_IMPLEMENTED when answerOwnerQuestion throws Not implemented", async () => {
    execute.mockRejectedValue(new Error("Not implemented: AnswerOwnerQuestionUseCase"));

    const { status, body } = await postAnswer();
    expect(status).toBe(501);
    expect(body.code).toBe("NOT_IMPLEMENTED");
    expect(body.result).toBeNull();
  });
});
