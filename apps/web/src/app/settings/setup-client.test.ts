import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_SETUP_DOCTOR_LINE_BYTES, MAX_SETUP_DOCTOR_LINES,
  MAX_SETUP_TEXT_BYTES, SETUP_DRAFT_STORAGE_KEY,
  SETUP_SESSION_HEADER, SETUP_SESSION_STORAGE_KEY,
  callSetupOperation, loadSetupDraft,
  openSetupSession, saveSetupDraft,
  streamSetupDoctor,
} from "./setup-client";
import type { SetupStorage } from "./setup-client";
import type { SetupCallName, SetupDraft } from "./setup-types";

/** Obviously made-up values of the accepted form. */
const TOKEN = "t".repeat(32);
const SESSION = "s".repeat(36);
type Call = { readonly url: string; readonly init: RequestInit };
function memoryStorage(seed: Record<string, string> = {}) {
  const items = new Map(Object.entries(seed));
  const storage: SetupStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  };
  return { storage, items };
}

function signedIn() {
  return memoryStorage({ [SETUP_SESSION_STORAGE_KEY]: SESSION }).storage;
}

function signed(fetchImpl: typeof fetch, timeoutMs?: number) {
  return { storage: signedIn(), fetchImpl, timeoutMs };
}

function refuseAccess(): never {
  throw new Error("denied");
}

const DENIED: SetupStorage = { getItem: refuseAccess, setItem: refuseAccess };

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const asText = (body: string | object) => (typeof body === "string" ? body : JSON.stringify(body));

function answering(body: string | object, status = 200) {
  return fakeFetch(() => new Response(asText(body), { status }));
}

/** A body that hands out `chunks`, then ends, stays open or breaks; records a cancel. */
function chunkedBody(chunks: readonly (string | Uint8Array)[], after: "end" | "open" | "break" = "end") {
  const seen = { cancelled: false, pulled: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[seen.pulled];
        seen.pulled += 1;
        if (chunk !== undefined) {
          controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
        } else if (after === "end") {
          controller.close();
        } else if (after === "break") {
          controller.error(new Error("broken"));
        }
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, seen };
}

function fragment(hash: string) {
  const events: string[] = [];
  const location = { hash, pathname: "/settings", search: "?step=1" };
  const history = {
    replaceState: (_data: unknown, _unused: string, url?: string | null) => void events.push(`replace ${url}`),
  };
  return { location, history, events };
}

function call(operation: SetupCallName, body: string | object, status = 200) {
  return callSetupOperation(operation, {}, signed(answering(body, status).fetchImpl));
}

/** A response body handed to the client as it is. */
function serving(body: ReadableStream<Uint8Array> | string | null, status = 200) {
  return fakeFetch(() => new Response(body, { status })).fetchImpl;
}

function doctor(body: ReadableStream<Uint8Array> | string | null, status = 200) {
  return streamSetupDoctor({}, signed(serving(body, status)));
}

/** A request that only ends when its signal aborts. */
function hanging() {
  const seen: { signal?: AbortSignal | null } = {};
  const { fetchImpl } = fakeFetch(({ init }) => {
    seen.signal = init.signal;
    return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error())));
  });
  return { fetchImpl, seen };
}

const MALFORMED = { ok: false, reason: "malformed" };

const STATE = { exists: true, schemaVersion: 2, hash: "abc", profile: "single", valid: true };
const DETECTION = {
  platform: "Linux", cwd: "/work",
  platformTools: [{ name: "node", present: true, version: "v22" }, { name: "nc", present: false }],
  enabledTools: [
    { id: "grok", installed: true, detectOutput: "1", signIn: "signed-in", models: "unknown" },
    { id: "opencode", installed: true, detectOutput: "1", signIn: "unknown", models: [{ id: "m", variants: ["high"] }] },
    { id: "agy", installed: false, detectOutput: "", signIn: "signed-out", models: { source: "fallback", models: [{ id: "n" }] } },
  ],
};
const CATALOGUE = {
  version: "1", outcome: "catalogue",
  seats: [{ id: "a", tool: "grok", model: "m", roles: ["implementer"], costClass: "free" }],
  chains: { implementer: [{ seatId: "a" }], "high-risk-reviewer": [{ seatId: "a" }] },
  reasons: { a: "why" }, skipped: ["one"],
};
const NO_CATALOGUE = { version: "1", outcome: "no-valid-catalogue", reasons: ["none"], skipped: [] };
const VALIDATION = { ok: false, errors: ["bad"], diff: { removed: ["a"], added: ["b"] }, currentHash: "absent" };
const WRITTEN = { status: "written", file: "installation.json", hash: "abc" };
const LINE = { scope: "host", subject: "local", check: "reach", status: "FAIL", detail: "no" };
const NDJSON = `${JSON.stringify(LINE)}\n`;
const DRAFT: SetupDraft = { baseHash: "absent", candidate: { hosts: {} }, updatedAtIso: "2026-01-01T00:00:00.000Z" };

describe("opening the session", () => {
  it("removes the fragment before the exchange, sends the token once and keeps the session id", async () => {
    const { location, history, events } = fragment(`#token=${TOKEN}`);
    const { storage, items } = memoryStorage();
    const { fetchImpl, calls } = fakeFetch(() => {
      events.push("fetch");
      return new Response(JSON.stringify({ sessionId: SESSION }));
    });
    const result = await openSetupSession({ location, history, storage, fetchImpl });
    expect(result).toEqual({ ok: true, value: null });
    expect(events).toEqual(["replace /settings?step=1", "fetch"]);
    expect(items.get(SETUP_SESSION_STORAGE_KEY)).toBe(SESSION);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/settings/session");
    expect(calls[0].init.body).toBe(JSON.stringify({ token: TOKEN }));
    expect(calls[0].init.redirect).toBe("error");
  });

  it.each(["", "#", "#token=", "#token=short", `#code=${TOKEN}`, `#token=${TOKEN}&x=1`, `#token=${"t".repeat(513)}`])(
    "strips the fragment even when the token is unusable: %j",
    async (hash) => {
      const { location, history, events } = fragment(hash);
      const { fetchImpl, calls } = answering({ sessionId: SESSION });
      const result = await openSetupSession({ location, history, fetchImpl, storage: memoryStorage().storage });
      expect(result).toBeNull();
      expect(events).toEqual(["replace /settings?step=1"]);
      expect(calls).toHaveLength(0);
    },
  );

  it("still exchanges the token when the address bar refuses the replacement", async () => {
    const { location } = fragment(`#token=${TOKEN}`);
    const history = { replaceState: refuseAccess };
    const { fetchImpl, calls } = answering({ sessionId: SESSION });
    const result = await openSetupSession({ location, history, fetchImpl, storage: memoryStorage().storage });
    expect(result).toEqual({ ok: true, value: null });
    expect(calls).toHaveLength(1);
  });

  const exchange = async (fetchImpl: typeof fetch, extra: { timeoutMs?: number; storage?: SetupStorage } = {}) => {
    const { location, history } = fragment(`#token=${TOKEN}`);
    const { storage, items } = memoryStorage();
    const result = await openSetupSession({ location, history, storage, fetchImpl, ...extra });
    return { result, items };
  };

  const answered = (status: number) => () => answering({}, status).fetchImpl;

  it.each<[string, () => typeof fetch, string]>([
    ["status 400", answered(400), "refused"], ["status 401", answered(401), "unauthorized"],
    ["status 403", answered(403), "refused"], ["status 404", answered(404), "not-setup-mode"],
    ["status 409", answered(409), "already-open"], ["status 500", answered(500), "server-error"],
    ["status 502", answered(502), "unreachable"],
    ["a network error", () => fakeFetch(() => Promise.reject(new Error(TOKEN))).fetchImpl, "unreachable"],
    ["a passed time limit", () => hanging().fetchImpl, "unreachable"],
  ])("names each exchange failure: %s", async (_name, fetchImpl, reason) => {
    const { result, items } = await exchange(fetchImpl(), { timeoutMs: 5 });
    expect(result).toEqual({ ok: false, reason });
    expect(items.size).toBe(0);
  });

  it.each([
    "not json", "{}", "null", '{"sessionId":null}',
    '{"sessionId":7}', '{"sessionId":""}', '{"sessionId":"a b"}', `{"sessionId":"${"s".repeat(513)}"}`,
    `{"sessionId":"${SESSION}","__proto__":{}}`,
  ])("stores nothing from the exchange answer %j", async (body) => {
    const { result, items } = await exchange(answering(body).fetchImpl);
    expect(result).toEqual(MALFORMED);
    expect(items.size).toBe(0);
  });

  it("reports a storage that refuses the session id", async () => {
    const storage: SetupStorage = { getItem: () => null, setItem: refuseAccess };
    const { result } = await exchange(answering({ sessionId: SESSION }).fetchImpl, { storage });
    expect(result).toEqual({ ok: false, reason: "storage-unavailable" });
  });
});

describe("calling an operation", () => {
  it("sends nothing without a session", async () => {
    const { fetchImpl, calls } = answering(STATE);
    const stores = [memoryStorage().storage, memoryStorage({ [SETUP_SESSION_STORAGE_KEY]: "a\nb" }).storage, DENIED];
    for (const storage of stores) {
      const options = { storage, fetchImpl };
      expect(await callSetupOperation("state", {}, options)).toEqual({ ok: false, reason: "missing-session" });
      expect(await streamSetupDoctor({}, options)).toEqual({ ok: false, reason: "missing-session" });
    }
    expect(calls).toHaveLength(0);
  });

  it("reads the state by GET and posts every other body, with the session header only", async () => {
    const { fetchImpl, calls } = answering(STATE);
    const options = signed(fetchImpl);
    await callSetupOperation("state", {}, options);
    await callSetupOperation("write", { candidate: {}, expectedHash: "absent" }, options);
    expect(calls.map((entry) => [entry.url, entry.init.method, entry.init.body])).toEqual([
      ["/settings/proxy/state", "GET", undefined],
      ["/settings/proxy/write", "POST", '{"candidate":{},"expectedHash":"absent"}'],
    ]);
    for (const entry of calls) {
      expect(new Headers(entry.init.headers).get(SETUP_SESSION_HEADER)).toBe(SESSION);
    }
  });

  it("refuses an operation outside the five and a body that is not JSON, sending nothing", async () => {
    const { fetchImpl, calls } = answering(STATE);
    const options = signed(fetchImpl);
    const refused = { ok: false, reason: "refused" };
    expect(await callSetupOperation("../session" as SetupCallName, {}, options)).toEqual(refused);
    expect(await callSetupOperation("validate", { candidate: 1n }, options)).toEqual(refused);
    expect(calls).toHaveLength(0);
  });

  it.each([
    [201, "refused"], [400, "refused"], [401, "session-expired"], [403, "refused"], [404, "not-setup-mode"],
    [409, "conflict"], [413, "refused"], [422, "invalid"], [500, "server-error"], [502, "unreachable"],
  ])("never accepts a status %i answer, even with a good body", async (status, reason) => {
    expect(await call("state", STATE, status)).toEqual({ ok: false, reason });
  });

  it("cancels the body of a refused status", async () => {
    const { stream, seen } = chunkedBody(["x"], "open");
    await callSetupOperation("state", {}, signed(serving(stream, 401)));
    expect(seen.cancelled).toBe(true);
  });

  it.each([
    ["state", STATE], ["state", { exists: false, schemaVersion: null, hash: "absent", profile: null, valid: false }],
    ["state", { exists: true, schemaVersion: null, hash: "abc", profile: null, valid: false, errors: ["bad"] }],
    ["detect", DETECTION], ["recommend", CATALOGUE], ["recommend", NO_CATALOGUE], ["validate", VALIDATION],
    ["write", WRITTEN],
  ] as const)("decodes a %s answer as the route sends it", async (operation, answer) => {
    expect(await call(operation, answer)).toEqual({ ok: true, value: answer });
  });

  it("never copies an unknown key of an answer, at any level", async () => {
    const extra = <T extends object>(value: T) => ({ ...value, surplus: 1 });
    expect(await call("state", extra(STATE))).toEqual({ ok: true, value: STATE });
    const validation = extra({ ...VALIDATION, diff: extra(VALIDATION.diff) });
    expect(await call("validate", validation)).toEqual({ ok: true, value: VALIDATION });
    const catalogue = extra({
      ...CATALOGUE,
      seats: CATALOGUE.seats.map(extra),
      chains: extra({ ...CATALOGUE.chains, implementer: CATALOGUE.chains.implementer.map(extra) }),
    });
    expect(await call("recommend", catalogue)).toEqual({ ok: true, value: CATALOGUE });
    const { platformTools, enabledTools } = DETECTION;
    const detection = extra({ ...DETECTION, platformTools: platformTools.map(extra), enabledTools: enabledTools.map(extra) });
    expect(await call("detect", detection)).toEqual({ ok: true, value: DETECTION });
  });

  const tool = DETECTION.enabledTools[1];
  it.each<[string, SetupCallName, string | object]>([
    ["text that does not parse", "state", "{"], ["an empty body", "state", ""], ["a null answer", "state", "null"],
    ["an array answer", "state", "[]"], ["a missing field", "state", { ...STATE, hash: undefined }],
    ["a missing nullable field", "state", { ...STATE, profile: undefined }],
    ["a missing schema version", "state", { ...STATE, schemaVersion: undefined }],
    ["a null field", "state", { ...STATE, valid: null }], ["a wrong type", "state", { ...STATE, exists: "true" }],
    ["a profile outside the two", "state", { ...STATE, profile: "many" }],
    ["errors that are not an array", "state", { ...STATE, errors: { length: 0 } }],
    ["a null errors", "state", { ...STATE, errors: null }],
    ["a __proto__ key", "state", '{"__proto__":{},"exists":true,"schemaVersion":2,"hash":"a","profile":null,"valid":true}'],
    ["a nested constructor key", "validate", { ...VALIDATION, surplus: [{ constructor: 1 }] }],
    ["a prototype key", "write", { ...WRITTEN, prototype: 1 }],
    ["nesting too deep to read", "state", "[".repeat(100_000)],
    ["a missing diff", "validate", { ...VALIDATION, diff: undefined }],
    ["an array-like diff side", "validate", { ...VALIDATION, diff: { removed: { 0: "a", length: 1 }, added: [] } }],
    ["a diff line that is not text", "validate", { ...VALIDATION, diff: { removed: [], added: [1] } }],
    ["a refused write result", "write", { status: "refused", file: "f", hash: "a" }],
    ["array-like platform tools", "detect", { ...DETECTION, platformTools: { length: 0 } }],
    ["a tool without models", "detect", { ...DETECTION, enabledTools: [{ ...tool, models: undefined }] }],
    ["null models", "detect", { ...DETECTION, enabledTools: [{ ...tool, models: null }] }],
    ["array-like variants", "detect", { ...DETECTION, enabledTools: [{ ...tool, models: [{ id: "m", variants: {} }] }] }],
    ["a fallback list without its mark", "detect", { ...DETECTION, enabledTools: [{ ...tool, models: { models: [] } }] }],
    ["an unknown outcome", "recommend", { ...NO_CATALOGUE, outcome: "other" }],
    ["array-like seats", "recommend", { ...CATALOGUE, seats: { length: 0 } }],
    ["a chain that is not an array", "recommend", { ...CATALOGUE, chains: { fix: {} } }],
    ["a reason that is not text", "recommend", { ...CATALOGUE, reasons: { a: 1 } }],
    ["a reasons list on a catalogue", "recommend", { ...CATALOGUE, reasons: [] }],
  ])("refuses %s", async (_name, operation, body) => {
    expect(await call(operation, body)).toEqual(MALFORMED);
  });

  it("refuses bytes that are not UTF-8", async () => {
    // A good answer but for one stray byte inside its hash.
    const [before, after] = JSON.stringify(STATE).split("abc");
    const { stream } = chunkedBody([`${before}a`, new Uint8Array([0xff]), after]);
    expect(await callSetupOperation("state", {}, signed(serving(stream)))).toEqual(MALFORMED);
  });

  it("keeps more lines and longer lines than the codec ceilings, whole", async () => {
    const added = [...Array.from({ length: 3000 }, (_, index) => `line ${index}`), "x".repeat(40_000)];
    const answer = { ...VALIDATION, diff: { removed: [], added } };
    expect(await call("validate", answer)).toEqual({ ok: true, value: answer });
    const models = Array.from({ length: 1500 }, (_, index) => ({ id: `m${index}` }));
    const detection = { ...DETECTION, enabledTools: [{ ...tool, models }] };
    expect(await call("detect", detection)).toEqual({ ok: true, value: detection });
  });

  it.each([
    ["an answer", MAX_SETUP_TEXT_BYTES, STATE, (text: string) => call("state", text)],
    ["a doctor line", MAX_SETUP_DOCTOR_LINE_BYTES, LINE, (text: string) => doctor(`${text}\n`)],
  ])("takes %s of exactly the byte limit and refuses one byte more", async (_name, limit, value, read) => {
    const atLimit = JSON.stringify(value).padEnd(limit, " ");
    expect((await read(atLimit)).ok).toBe(true);
    expect(await read(`${atLimit} `)).toEqual(MALFORMED);
  });

  it.each([
    ["an answer", MAX_SETUP_TEXT_BYTES, (body: ReadableStream<Uint8Array>) => callSetupOperation("state", {}, signed(serving(body)))],
    ["an unfinished doctor line", MAX_SETUP_DOCTOR_LINE_BYTES, doctor],
  ])("counts the bytes of %s as they arrive and cancels past the limit", async (_name, limit, read) => {
    // Two bytes a character: under the limit in characters, over it in bytes.
    const piece = "é".repeat(limit / 4);
    const { stream, seen } = chunkedBody([piece, piece, "a", "never read"], "open");
    expect(await read(stream)).toEqual(MALFORMED);
    expect(seen).toEqual({ cancelled: true, pulled: 3 });
  });

  it.each([
    ["answer", JSON.stringify(STATE), (fetchImpl: typeof fetch) => callSetupOperation("state", {}, signed(fetchImpl, 5))],
    ["doctor report", NDJSON, (fetchImpl: typeof fetch) => streamSetupDoctor({}, signed(fetchImpl, 5))],
  ])("is unreachable, and cancels, when the %s stalls past the time limit", async (_name, chunk, read) => {
    const { stream, seen } = chunkedBody([chunk], "open");
    expect(await read(serving(stream))).toEqual({ ok: false, reason: "unreachable" });
    expect(seen.cancelled).toBe(true);
  });
});

describe("reading the doctor report", () => {
  it("returns every line, joined across chunks, without unknown keys", async () => {
    const second = { ...LINE, status: "PASS", detail: "é ok" };
    const bytes = new TextEncoder().encode(`${NDJSON}${JSON.stringify({ ...second, surplus: 1 })}\n`);
    const chunks = Array.from(bytes, (byte) => new Uint8Array([byte]));
    expect(await doctor(chunkedBody(chunks).stream)).toEqual({ ok: true, value: [LINE, second] });
  });

  it.each([
    ["a bad line after a good one", `${NDJSON}oops\n`], ["a blank line", `${NDJSON}\n`],
    ["a last line cut off", `${NDJSON}${JSON.stringify(LINE)}`], ["no line at all", ""], ["no body", null],
    ["a missing field", `${JSON.stringify({ ...LINE, detail: undefined })}\n`],
    ["a null field", `${JSON.stringify({ ...LINE, subject: null })}\n`],
    ["an unknown status", `${JSON.stringify({ ...LINE, status: "OK" })}\n`],
    ["a reserved key", `${JSON.stringify({ ...LINE, constructor: 1 })}\n`], ["an array line", "[]\n"],
  ])("refuses a broken doctor stream: %s", async (_name, body) => {
    expect(await doctor(body)).toEqual(MALFORMED);
  });

  it(`takes ${MAX_SETUP_DOCTOR_LINES} lines and refuses a broken doctor stream with one more`, async () => {
    const full = await doctor(NDJSON.repeat(MAX_SETUP_DOCTOR_LINES));
    expect(full.ok && full.value.length).toBe(MAX_SETUP_DOCTOR_LINES);
    const { stream, seen } = chunkedBody([NDJSON.repeat(MAX_SETUP_DOCTOR_LINES), NDJSON], "open");
    expect(await doctor(stream)).toEqual(MALFORMED);
    expect(seen.cancelled).toBe(true);
  });

  it.each([
    ["is unreachable when the stream breaks, whatever arrived", () => chunkedBody([NDJSON], "break").stream, 200, "unreachable"],
    ["names a refused doctor status", () => NDJSON, 422, "invalid"],
  ])("%s", async (_name, body, status, reason) => {
    expect(await doctor(body(), status)).toEqual({ ok: false, reason });
  });

});

describe("explaining a refused write", () => {
  const refusal = { status: "refused", file: "f", currentHash: "abc", reason: "invalid", errors: ["seats: bad"] };
  const detail = { reason: "invalid", currentHash: "abc", errors: ["seats: bad"] };

  it.each([
    [409, "changed", "conflict"], [409, "locked", "conflict"], [422, "invalid", "invalid"],
    [500, "unreadable", "server-error"], [500, "write-failed", "server-error"],
  ])("passes on a %i refusal for %s, without its other keys", async (status, why, reason) => {
    const result = await call("write", { ...refusal, reason: why, surplus: 1 }, status);
    expect(result).toEqual({ ok: false, reason, detail: { ...detail, reason: why } });
  });

  it.each<[string, string | object]>([
    ["text that does not parse", "{"], ["an empty body", ""], ["a null answer", "null"],
    ["a missing field", { ...refusal, currentHash: undefined }], ["a wrong type", { ...refusal, currentHash: 1 }],
    ["an unknown reason", { ...refusal, reason: "other" }],
    ["another status word", { ...refusal, status: "written" }],
    ["array-like errors", { ...refusal, errors: { length: 0 } }],
    ["a reserved key", { ...refusal, surplus: { constructor: 1 } }],
    ["too many bytes", JSON.stringify(refusal) + " ".repeat(MAX_SETUP_TEXT_BYTES)],
  ])("keeps the plain reason for %s", async (_name, body) => {
    expect(await call("write", body, 422)).toEqual({ ok: false, reason: "invalid" });
  });

  it.each([
    ["no body", () => null], ["a body that breaks", () => chunkedBody([], "break").stream],
    ["a body that stalls", () => chunkedBody([JSON.stringify(refusal)], "open").stream],
  ])("keeps the plain reason for %s", async (_name, body) => {
    const result = await callSetupOperation("write", {}, signed(serving(body(), 409), 5));
    expect(result).toEqual({ ok: false, reason: "conflict" });
  });

  it("adds no detail to another status or another operation", async () => {
    expect(await call("write", refusal, 401)).toEqual({ ok: false, reason: "session-expired" });
    expect(await call("write", refusal, 502)).toEqual({ ok: false, reason: "unreachable" });
    expect(await call("validate", refusal, 422)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("what a request carries and leaves behind", () => {
  afterEach(() => void vi.useRealTimers());

  const start = {
    exchange: (fetchImpl: typeof fetch) =>
      openSetupSession({ ...fragment(`#token=${TOKEN}`), storage: memoryStorage().storage, fetchImpl }),
    state: (fetchImpl: typeof fetch) => callSetupOperation("state", {}, signed(fetchImpl)),
    validate: (fetchImpl: typeof fetch) => callSetupOperation("validate", {}, signed(fetchImpl)),
    doctor: (fetchImpl: typeof fetch) => streamSetupDoctor({ probeSeats: true, probeServers: false }, signed(fetchImpl)),
  };

  it("posts the doctor flags with the session header", async () => {
    const { fetchImpl, calls } = answering(NDJSON);
    await start.doctor(fetchImpl);
    expect(calls.map((entry) => [entry.url, entry.init.method, entry.init.body])).toEqual([
      ["/settings/proxy/doctor", "POST", '{"probeSeats":true,"probeServers":false}'],
    ]);
    expect(new Headers(calls[0].init.headers).get(SETUP_SESSION_HEADER)).toBe(SESSION);
  });

  it.each([["exchange", "application/json"], ["state", null], ["validate", "application/json"], ["doctor", "application/json"]] as const)("asks for no cache and declares the body of the %s request", async (name, type) => {
    const { fetchImpl, calls } = answering({});
    await start[name](fetchImpl);
    expect(calls[0].init.cache).toBe("no-store");
    expect(new Headers(calls[0].init.headers).get("content-type")).toBe(type);
  });

  it.each([["exchange", 15_000], ["state", 15_000], ["validate", 15_000], ["doctor", 120_000]] as const)("gives the %s request %i ms when no limit is named", async (name, limit) => {
    vi.useFakeTimers();
    const { fetchImpl, seen } = hanging();
    const pending = start[name](fetchImpl);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(seen.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, reason: "unreachable" });
  });

  it.each([["state", STATE], ["doctor", NDJSON], ["state", "{"]] as const)("clears the timer and the listener after a %s answer: %j", async (name, body) => {
    vi.useFakeTimers();
    const listeners = new Set<unknown>();
    let added = 0;
    const { fetchImpl } = fakeFetch(({ init }) => {
      const signal = init.signal as AbortSignal;
      vi.spyOn(signal, "addEventListener").mockImplementation((_type, listener) => {
        added += 1;
        listeners.add(listener);
      });
      vi.spyOn(signal, "removeEventListener").mockImplementation((_type, listener) => void listeners.delete(listener));
      return new Response(asText(body));
    });
    await start[name](fetchImpl);
    expect([added, listeners.size, vi.getTimerCount()]).toEqual([1, 0, 0]);
  });
});

describe("keeping the draft", () => {
  const stored = (text: string) => loadSetupDraft(memoryStorage({ [SETUP_DRAFT_STORAGE_KEY]: text }).storage);

  it("restores what it saved", () => {
    const { storage } = memoryStorage();
    expect(saveSetupDraft(DRAFT, storage)).toBe(true);
    expect(loadSetupDraft(storage)).toEqual(DRAFT);
  });

  it.each([
    ["nothing", "null"], ["text that does not parse", "{"], ["an array", "[]"],
    ["a missing field", JSON.stringify({ ...DRAFT, updatedAtIso: undefined })],
    ["a null field", JSON.stringify({ ...DRAFT, baseHash: null })],
    ["a wrong type", JSON.stringify({ ...DRAFT, updatedAtIso: 1 })],
    ["an unknown key", JSON.stringify({ ...DRAFT, surplus: 1 })],
    ["an array candidate", JSON.stringify({ ...DRAFT, candidate: [] })],
    ["a null candidate", JSON.stringify({ ...DRAFT, candidate: null })],
    ["a missing candidate", JSON.stringify({ ...DRAFT, candidate: undefined })],
    ["a deep reserved key", JSON.stringify({ ...DRAFT, candidate: { hosts: [{ constructor: 1 }] } })],
    ["a __proto__ key", `{"__proto__":{},${JSON.stringify(DRAFT).slice(1)}`],
    ["a prototype key", JSON.stringify({ ...DRAFT, prototype: 1 })],
    ["too many bytes", JSON.stringify(DRAFT) + " ".repeat(MAX_SETUP_TEXT_BYTES)],
  ])("never restores an unreadable draft: %s", (_name, text) => {
    expect(stored(text)).toBeNull();
  });

  it("returns null when storage holds nothing or cannot be read", () => {
    expect(loadSetupDraft(memoryStorage().storage)).toBeNull();
    expect(loadSetupDraft(DENIED)).toBeNull();
    expect(saveSetupDraft(DRAFT, DENIED)).toBe(false);
  });

  it("refuses to save a draft past the byte limit or one it could not restore", () => {
    const { storage, items } = memoryStorage();
    const large = { ...DRAFT, candidate: { note: "é".repeat(MAX_SETUP_TEXT_BYTES / 2) } };
    expect(saveSetupDraft(large, storage)).toBe(false);
    expect(saveSetupDraft({ ...DRAFT, candidate: { constructor: 1 } }, storage)).toBe(false);
    expect(saveSetupDraft({ ...DRAFT, surplus: 1 } as SetupDraft, storage)).toBe(false);
    expect(items.size).toBe(0);
  });
});
