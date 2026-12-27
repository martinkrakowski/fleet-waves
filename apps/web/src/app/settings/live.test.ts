import { describe, expect, it } from "vitest";
import { createFleetWebApiClient } from "../../lib/api-client";
import { loadSettings } from "./live";
import { MAX_SETTINGS_BYTES } from "./map-settings";

const NOW = () => new Date("2026-01-02T03:04:05.000Z");

const SUMMARY = {
  status: "absent",
  errors: [],
  warnings: [],
  hosts: [],
  seats: [],
  tools: [],
  telemetrySaltSet: false,
  security: { version: "1", text: "security text" },
};

const OK_BODY = JSON.stringify({ operationId: "op-1", code: "OK", result: SUMMARY });

function clientFor(
  answer: () => Promise<Response>,
  paths: string[] = [],
  baseUrl = "http://api.test",
) {
  return createFleetWebApiClient({
    baseUrl,
    tokenFile: "",
    fetchImpl: ((input: string) => {
      paths.push(new URL(input).pathname);
      return answer();
    }) as unknown as typeof fetch,
  });
}

const respond = (body: string, status = 200) => () =>
  Promise.resolve(new Response(body, { status }));

describe("loadSettings", () => {
  it("loads the summary from GET /v1/settings", async () => {
    const paths: string[] = [];
    const data = await loadSettings(clientFor(respond(OK_BODY), paths), NOW);
    expect(paths).toEqual(["/v1/settings"]);
    expect(data).toEqual({
      view: "loaded",
      summary: SUMMARY,
      observedAtIso: "2026-01-02T03:04:05.000Z",
    });
  });

  it("reports an unconfigured boundary", async () => {
    const paths: string[] = [];
    const blank = await loadSettings(clientFor(respond(OK_BODY), paths, ""), NOW);
    const notImplemented = await loadSettings(clientFor(respond("{}", 501)), NOW);
    const noReader = await loadSettings({}, NOW);
    expect([blank.view, notImplemented.view, noReader.view]).toEqual([
      "not-configured",
      "not-configured",
      "not-configured",
    ]);
    expect(paths).toEqual([]);
  });

  it.each([
    ["a 401 answer", respond("{}", 401), "returned 401"],
    ["a 500 answer", respond("{}", 500), "returned 500"],
    [
      "a timeout",
      () => Promise.reject(Object.assign(new Error("late"), { name: "TimeoutError" })),
      "timed out",
    ],
    ["a network error", () => Promise.reject(new Error("fetch failed")), "unreachable: fetch failed"],
  ])("reports a failed read as an error: %s", async (_name, answer, reason) => {
    const data = await loadSettings(clientFor(answer), NOW);
    expect(data).toMatchObject({ view: "error", reason: expect.stringContaining(reason) });
    expect(data).not.toHaveProperty("summary");
  });

  it.each([
    ["text that does not parse", "<html>"],
    ["an unexpected shape", JSON.stringify({ code: "OK", result: {} })],
    ["a code other than OK", JSON.stringify({ code: "REFUSED", result: SUMMARY })],
    ["an answer over the byte limit", OK_BODY + " ".repeat(MAX_SETTINGS_BYTES)],
  ])("never shows a malformed answer as empty settings: %s", async (_name, body) => {
    const data = await loadSettings(clientFor(respond(body)), NOW);
    expect(data).toMatchObject({
      view: "error",
      reason: "api boundary returned an unexpected settings answer for /v1/settings",
    });
    expect(data).not.toHaveProperty("summary");
  });

  it("stops reading a body once it is over the byte limit", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(32);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.length;
        if (pulled > 4 * MAX_SETTINGS_BYTES) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const data = await loadSettings(
      clientFor(() => Promise.resolve(new Response(body))),
      NOW,
    );
    expect(data.view).toBe("error");
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(2 * MAX_SETTINGS_BYTES);
  });
});
