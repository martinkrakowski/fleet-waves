import { createApp, defineEventHandler, toWebHandler, type H3Event } from "h3";
import { describe, expect, it } from "vitest";

import type { RunnerIdentity } from "./runner-credentials";
import { answerRunner, refusal, runnerRoute } from "./runner-route-context";

type RouteContext =
  | { readonly kind: "pull"; readonly identity: RunnerIdentity }
  | { readonly kind: "job" };

type ObservedResponse = {
  readonly status: number;
  readonly body: string;
  readonly contentType: string | null;
  readonly cacheControl: string | null;
};

const IDENTITY: RunnerIdentity = { runnerId: "runner-1", hostScope: "host-1" };

const REFUSALS = [
  { status: 400, error: "Bad Request" },
  { status: 401, error: "Unauthorized" },
  { status: 409, error: "Conflict" },
  { status: 413, error: "Payload Too Large" },
] as const;

async function observe(
  action: (event: H3Event) => unknown,
  route: RouteContext | undefined = undefined,
): Promise<ObservedResponse> {
  const app = createApp();
  app.use(
    defineEventHandler((event) => {
      if (route !== undefined) {
        event.context.runnerRoute = route;
      }
      return action(event);
    }),
  );
  const response = await toWebHandler(app)(new Request("http://localhost/runner"));
  return {
    status: response.status,
    body: await response.text(),
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
  };
}

describe("runner route context", () => {
  it("answerRunner answers 204 with no body and no-store", async () => {
    const response = await observe((event) => answerRunner(event, { status: 204 }));

    expect(response.status).toBe(204);
    expect(response.body).toBe("");
    expect(response.contentType).toBeNull();
    expect(response.cacheControl).toBe("no-store");
  });

  it("answerRunner answers 200 with the answer content type and body", async () => {
    const body = '{"type":"log.chunk"}\n';
    const response = await observe((event) =>
      answerRunner(event, { status: 200, contentType: "application/x-ndjson", body }),
    );

    expect(response.status).toBe(200);
    expect(response.body).toBe(body);
    expect(response.contentType).toBe("application/x-ndjson");
    expect(response.cacheControl).toBe("no-store");
  });

  it("refusal answers every runner status with its fixed JSON body and no-store", async () => {
    for (const expected of REFUSALS) {
      const response = await observe((event) => refusal(event, expected.status));

      expect(response.status, String(expected.status)).toBe(expected.status);
      expect(response.body, String(expected.status)).toBe(JSON.stringify({ error: expected.error }));
      expect(response.contentType, String(expected.status)).toBe("application/json");
      expect(response.cacheControl, String(expected.status)).toBe("no-store");
    }
  });

  it("runnerRoute returns the guard context only for its own kind", async () => {
    const pull = { kind: "pull", identity: IDENTITY } as const;
    const pullResponse = await observe(
      (event) => ({
        matching: runnerRoute(event, "pull"),
        mismatched: runnerRoute(event, "job"),
      }),
      pull,
    );

    expect(JSON.parse(pullResponse.body)).toEqual({ matching: pull, mismatched: null });

    const job = { kind: "job" } as const;
    const jobResponse = await observe(
      (event) => ({
        matching: runnerRoute(event, "job"),
        mismatched: runnerRoute(event, "pull"),
      }),
      job,
    );

    expect(JSON.parse(jobResponse.body)).toEqual({ matching: job, mismatched: null });

    const absentResponse = await observe((event) => ({
      pull: runnerRoute(event, "pull"),
      job: runnerRoute(event, "job"),
    }));

    expect(JSON.parse(absentResponse.body)).toEqual({ pull: null, job: null });
  });
});
