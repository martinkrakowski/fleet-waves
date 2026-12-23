import { describe, expect, it } from "vitest";

import { guardSetupRequest, readSetupBody, setupErrorResponse } from "./route-request";

const WEB_PORT = 4173;

type BodyHarness = { readonly request: Request; readonly cancelled: () => boolean };

function bodyHarness(chunks: readonly Uint8Array[], options: { readonly failRead?: boolean; readonly failCancel?: boolean } = {}): BodyHarness {
  let wasCancelled = false;
  let delivered = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.failRead === true) throw new Error("stream failure");
      if (delivered < chunks.length) {
        controller.enqueue(chunks[delivered]);
        delivered += 1;
        return;
      }
      controller.close();
    },
    cancel() {
      wasCancelled = true;
      if (options.failCancel === true) return Promise.reject(new Error("cancel failure"));
      return undefined;
    },
  });
  return { request: { body: stream } as unknown as Request, cancelled: () => wasCancelled };
}

function request(path: string, options: { readonly method?: string; readonly headers?: Record<string, string> } = {}): Request {
  return new Request(`http://127.0.0.1:${WEB_PORT}${path}`, {
    method: options.method ?? "GET",
    headers: { host: `127.0.0.1:${WEB_PORT}`, origin: `http://127.0.0.1:${WEB_PORT}`, "sec-fetch-site": "same-origin", ...options.headers },
  });
}

describe("setupErrorResponse", () => {
  it("answers fixed JSON errors with no-store", async () => {
    const missing = setupErrorResponse(404, "not-found");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not-found" });
    expect(missing.headers.get("content-type")).toBe("application/json");
    expect(missing.headers.get("cache-control")).toBe("no-store");
    const denied = setupErrorResponse(403, "cross-site");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "cross-site" });
    expect(denied.headers.get("cache-control")).toBe("no-store");
  });
});

describe("guardSetupRequest", () => {
  it("treats an absent header as omitted", () => {
    const noOrigin = request("/settings/session", { method: "POST" });
    noOrigin.headers.delete("origin");
    expect(guardSetupRequest(noOrigin, WEB_PORT)).toEqual({ ok: false, reason: "missing-origin" });
    const noSite = request("/settings/session", { method: "POST" });
    noSite.headers.delete("sec-fetch-site");
    expect(guardSetupRequest(noSite, WEB_PORT)).toEqual({ ok: false, reason: "cross-site" });
    const documentGet = request("/settings", { headers: { "sec-fetch-site": "none" } });
    documentGet.headers.delete("origin");
    expect(guardSetupRequest(documentGet, WEB_PORT)).toEqual({ ok: true });
  });

  it("uses the URL pathname and webPort for the guard", () => {
    const topLevel = request("/settings", { headers: { "sec-fetch-site": "none" } });
    expect(guardSetupRequest(topLevel, WEB_PORT)).toEqual({ ok: true });
    expect(guardSetupRequest(request("/settings/session", { headers: { "sec-fetch-site": "none" } }), WEB_PORT)).toEqual({ ok: false, reason: "cross-site" });
    expect(guardSetupRequest(topLevel, WEB_PORT + 1)).toEqual({ ok: false, reason: "bad-host" });
  });

  it("answers invalid-input on an unparsable request URL", () => {
    const broken = {
      method: "GET",
      url: "not a url",
      headers: new Headers({ host: `127.0.0.1:${WEB_PORT}`, "sec-fetch-site": "same-origin" }),
    } as unknown as Request;
    expect(guardSetupRequest(broken, WEB_PORT)).toEqual({ ok: false, reason: "invalid-input" });
  });
});

describe("readSetupBody", () => {
  it("reads a body up to the limit and cancels a longer one", async () => {
    const chunks = [Uint8Array.from([0x00, 0xff, 0x61]), Uint8Array.from([0x7b, 0x0a, 0x80])];
    const exact = bodyHarness(chunks);
    const exactResult = await readSetupBody(exact.request, 6);
    expect(exactResult).toEqual({ ok: true, body: Buffer.from([0x00, 0xff, 0x61, 0x7b, 0x0a, 0x80]) });
    if (exactResult.ok) expect(Buffer.isBuffer(exactResult.body)).toBe(true);
    expect(exact.cancelled()).toBe(false);
    const over = bodyHarness(chunks);
    expect(await readSetupBody(over.request, 5)).toEqual({ ok: false, status: 413, error: "payload-too-large" });
    expect(over.cancelled()).toBe(true);
  });

  it("keeps the 413 answer when cancelling the reader fails", async () => {
    const harness = bodyHarness([Uint8Array.from([0x61, 0x62, 0x63])], { failCancel: true });
    expect(await readSetupBody(harness.request, 2)).toEqual({ ok: false, status: 413, error: "payload-too-large" });
    expect(harness.cancelled()).toBe(true);
  });

  it("reports a body stream that fails", async () => {
    const harness = bodyHarness([], { failRead: true });
    expect(await readSetupBody(harness.request, 16)).toEqual({ ok: false, status: 400, error: "invalid-input" });
    expect(harness.cancelled()).toBe(false);
  });

  it("returns an empty Buffer when the request has no body", async () => {
    const result = await readSetupBody(request("/settings"), 16);
    expect(result).toEqual({ ok: true, body: Buffer.alloc(0) });
    if (result.ok) expect(Buffer.isBuffer(result.body)).toBe(true);
  });
});
