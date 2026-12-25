import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_SETUP_DOCTOR_LINE_BYTES, MAX_SETUP_DOCTOR_LINES,
  MAX_SETUP_TEXT_BYTES,
  SETUP_SESSION_HEADER, SETUP_SESSION_STORAGE_KEY,
  callSetupOperation,
  openSetupSession,
  readCurrentDraft,
  streamSetupDoctor,
} from "./setup-client";
import type { SetupStorage } from "./setup-client";
import type { SetupCallName } from "./setup-types";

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

function signed(fetchImpl: typeof fetch, timeoutMs?: number) {
  const { storage } = memoryStorage({ [SETUP_SESSION_STORAGE_KEY]: SESSION });
  return { storage, fetchImpl, timeoutMs };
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
    replaceState: (_data: unknown, _unused: string, url?: string | null) => {
      events.push(`replace ${url}`);
      location.hash = "";
    },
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
  seats: [{ id: "a", tool: "grok", model: "m", variant: "v", roles: ["implementer"], costClass: "free" }],
  chains: { implementer: [{ seatId: "a" }], "high-risk-reviewer": [{ seatId: "a" }] },
  reasons: { a: "why" }, skipped: ["one"],
};
const NO_CATALOGUE = { version: "1", outcome: "no-valid-catalogue", reasons: ["none"], skipped: [] };
const VALIDATION = { ok: false, errors: ["bad"], diff: { removed: ["a"], added: ["b"] }, currentHash: "absent" };
const WRITTEN = { status: "written", file: "installation.json", hash: "abc" };
const REFUSAL = { status: "refused", file: "f", currentHash: "abc", reason: "invalid", errors: ["seats: bad"] };
const LINE = { scope: "host", subject: "local", check: "reach", status: "FAIL", detail: "no" };
const NDJSON = `${JSON.stringify(LINE)}\n`;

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

  it.each<[string, () => void]>([["throws", refuseAccess], ["is ignored", () => undefined]])("makes no request when removing the fragment %s", async (_how, replaceState) => {
    const { location } = fragment(`#token=${TOKEN}`);
    const history = { replaceState };
    const { fetchImpl, calls } = answering({ sessionId: SESSION });
    const { storage, items } = memoryStorage();
    const result = await openSetupSession({ location, history, fetchImpl, storage });
    expect(result).toEqual({ ok: false, reason: "fragment-kept" });
    expect([calls.length, items.size]).toEqual([0, 0]);
    expect(await openSetupSession({ location: fragment("#x").location, history, fetchImpl, storage })).toBeNull();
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
    `{"sessionId":"${SESSION}","__proto__":{}}`, `{"sessionId":"${SESSION}","surplus":1}`,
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
  const CALLS = ["state", "detect", "recommend", "validate", "write"] as const;

  it("sends nothing without a session", async () => {
    const { fetchImpl, calls } = answering(STATE);
    const stores = [memoryStorage().storage, memoryStorage({ [SETUP_SESSION_STORAGE_KEY]: "a\nb" }).storage, DENIED];
    const missing = { ok: false, reason: "missing-session" };
    for (const storage of stores) {
      const options = { storage, fetchImpl };
      for (const operation of CALLS) {
        expect(await callSetupOperation(operation, {}, options)).toEqual(missing);
      }
      expect(await readCurrentDraft(options)).toEqual(missing);
      expect(await streamSetupDoctor({}, options)).toEqual(missing);
    }
    expect(calls).toHaveLength(0);
  });

  it("reads the state by GET and posts the other four bodies, with the session header", async () => {
    const { fetchImpl, calls } = answering(STATE);
    for (const operation of CALLS) {
      await callSetupOperation(operation, { from: operation }, signed(fetchImpl));
    }
    expect(calls.map((entry) => [entry.url, entry.init.method, entry.init.body])).toEqual(
      CALLS.map((name) =>
        name === "state"
          ? [`/settings/proxy/${name}`, "GET", undefined]
          : [`/settings/proxy/${name}`, "POST", `{"from":"${name}"}`],
      ),
    );
    for (const entry of calls) {
      expect(new Headers(entry.init.headers).get(SETUP_SESSION_HEADER)).toBe(SESSION);
    }
  });

  it("refuses an unknown operation and a body that is not JSON, sending nothing", async () => {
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
    ["a reason that is not text", "recommend", { ...CATALOGUE, reasons: { a: 1 } }], ["a reserved seat id in the reasons", "recommend", { ...CATALOGUE, reasons: { constructor: "why" } }],
    ["a reasons list on a catalogue", "recommend", { ...CATALOGUE, reasons: [] }],
  ])("refuses %s", async (_name, operation, body) => {
    expect(await call(operation, body)).toEqual(MALFORMED);
  });

  const extra = <T extends object>(value: T) => ({ ...value, surplus: 1 });
  const [first, listed, fallback] = DETECTION.enabledTools;
  const withTools = (...enabledTools: object[]) => ({ ...DETECTION, enabledTools });
  const seats = CATALOGUE.seats.map(extra);
  const steps = { implementer: CATALOGUE.chains.implementer.map(extra) };
  it.each<[string, SetupCallName, object]>([
    ["the state", "state", extra(STATE)], ["a validation", "validate", extra(VALIDATION)],
    ["a diff", "validate", { ...VALIDATION, diff: extra(VALIDATION.diff) }], ["a write", "write", extra(WRITTEN)],
    ["a detection", "detect", extra(DETECTION)],
    ["a platform tool", "detect", { ...DETECTION, platformTools: DETECTION.platformTools.map(extra) }],
    ["a tool", "detect", withTools(extra(first))],
    ["a model", "detect", withTools({ ...listed, models: [{ id: "m", surplus: 1 }] })],
    ["a fallback list", "detect", withTools({ ...fallback, models: extra({ source: "fallback", models: [] }) })],
    ["a fallback model", "detect", withTools({ ...fallback, models: { source: "fallback", models: [{ id: "n", x: 1 }] } })],
    ["a catalogue", "recommend", extra(CATALOGUE)], ["a seat", "recommend", { ...CATALOGUE, seats }],
    ["the chains", "recommend", { ...CATALOGUE, chains: extra(CATALOGUE.chains) }],
    ["a chain step", "recommend", { ...CATALOGUE, chains: steps }],
    ["a no-catalogue answer", "recommend", extra(NO_CATALOGUE)],
    ["a no-catalogue answer with seats", "recommend", { ...NO_CATALOGUE, seats: [] }],
  ])("refuses an unknown key in %s", async (_name, operation, body) => {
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
  it("returns every line, joined across chunks", async () => {
    const second = { ...LINE, status: "PASS", detail: "é ok" };
    const bytes = new TextEncoder().encode(`${NDJSON}${JSON.stringify(second)}\n`);
    const chunks = Array.from(bytes, (byte) => new Uint8Array([byte]));
    expect(await doctor(chunkedBody(chunks).stream)).toEqual({ ok: true, value: [LINE, second] });
  });

  it.each([
    ["a bad line after a good one", `${NDJSON}oops\n`], ["a blank line", `${NDJSON}\n`],
    ["a last line cut off", `${NDJSON}${JSON.stringify(LINE)}`], ["no line at all", ""], ["no body", null],
    ["a missing field", `${JSON.stringify({ ...LINE, detail: undefined })}\n`],
    ["a null field", `${JSON.stringify({ ...LINE, subject: null })}\n`],
    ["an unknown status", `${JSON.stringify({ ...LINE, status: "OK" })}\n`],
    ["a reserved key", `${JSON.stringify({ ...LINE, constructor: 1 })}\n`], ["an array line", "[]\n"], ["an unknown key", `${JSON.stringify({ ...LINE, surplus: 1 })}\n`],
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
  const refusal = REFUSAL;
  const detail = { reason: "invalid", currentHash: "abc", errors: ["seats: bad"] };

  it.each([
    [409, "changed", "conflict"], [409, "locked", "conflict"], [422, "invalid", "invalid"],
    [500, "unreadable", "server-error"], [500, "write-failed", "server-error"],
  ])("passes on a %i refusal for %s, without the file path", async (status, why, reason) => {
    const result = await call("write", { ...refusal, reason: why }, status);
    expect(result).toEqual({ ok: false, reason, detail: { ...detail, reason: why } });
  });

  it.each<[string, string | object]>([
    ["text that does not parse", "{"], ["an empty body", ""], ["a null answer", "null"],
    ["a missing field", { ...refusal, currentHash: undefined }], ["a wrong type", { ...refusal, currentHash: 1 }],
    ["an unknown reason", { ...refusal, reason: "other" }],
    ["another status word", { ...refusal, status: "written" }],
    ["array-like errors", { ...refusal, errors: { length: 0 } }],
    ["a reserved key", { ...refusal, surplus: { constructor: 1 } }], ["an unknown key", { ...refusal, surplus: 1 }],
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

  it("adds no detail to a 401, a 502 or a validate answer", async () => {
    expect(await call("write", refusal, 401)).toEqual({ ok: false, reason: "session-expired" });
    expect(await call("write", refusal, 502)).toEqual({ ok: false, reason: "unreachable" });
    expect(await call("validate", refusal, 422)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("what a request carries and leaves behind", () => {
  afterEach(() => void vi.useRealTimers());

  it("drops a chunk that arrives after the time limit", async () => {
    const bad = new TextEncoder().encode("oops\n");
    const served = (delayMs: number) =>
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(bad);
            vi.advanceTimersByTime(delayMs);
          },
        },
        { highWaterMark: 0 },
      );
    vi.useFakeTimers();
    expect(await streamSetupDoctor({}, signed(serving(served(0)), 5))).toEqual(MALFORMED);
    expect(await streamSetupDoctor({}, signed(serving(served(5)), 5))).toEqual({ ok: false, reason: "unreachable" });
  });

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

  it.each([["exchange", "application/json"], ["state", null], ["validate", "application/json"], ["doctor", "application/json"]] as const)("sets no-store and the content type of the %s request", async (name, type) => {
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

const CANDIDATE = { schemaVersion: 2, hosts: { local: { note: "candidate-value" } } };
const SALT_SETTING = "policy.telemetry.salt";
const CURRENT_DRAFT = { hash: "abc", kind: "current", candidate: CANDIDATE, withheld: [SALT_SETTING] };
const CONVERTED_DRAFT = {
  hash: "abc", kind: "converted", candidate: CANDIDATE, withheld: [],
  isolationRequired: true, notCarried: ["shelf"],
};
const NO_DRAFT = { error: "no installation file" };

function draft(body: string | object, status = 200) {
  return readCurrentDraft(signed(answering(body, status).fetchImpl));
}

describe("reading the current draft", () => {
  it("reads by GET with the session header and no body", async () => {
    const { fetchImpl, calls } = answering(CURRENT_DRAFT);
    await readCurrentDraft(signed(fetchImpl));
    expect(calls.map((entry) => [entry.url, entry.init.method, entry.init.body])).toEqual([
      ["/settings/proxy/draft", "GET", undefined],
    ]);
    expect(new Headers(calls[0].init.headers).get(SETUP_SESSION_HEADER)).toBe(SESSION);
  });

  it.each([CURRENT_DRAFT, CONVERTED_DRAFT])("decodes a $kind draft as the route sends it", async (answer) => {
    expect(await draft(answer)).toEqual({ ok: true, value: answer });
  });

  it.each<[string, string | object]>([
    ["text that does not parse", "{"], ["a null answer", "null"], ["an array answer", "[]"],
    ["a missing hash", { ...CURRENT_DRAFT, hash: undefined }],
    ["a null hash", { ...CURRENT_DRAFT, hash: null }],
    ["an unknown kind", { ...CURRENT_DRAFT, kind: "refused" }],
    ["a missing candidate", { ...CURRENT_DRAFT, candidate: undefined }],
    ["a candidate that is an array", { ...CURRENT_DRAFT, candidate: [] }],
    ["a null candidate", { ...CURRENT_DRAFT, candidate: null }],
    ["a missing withheld list", { ...CURRENT_DRAFT, withheld: undefined }],
    ["an array-like withheld list", { ...CURRENT_DRAFT, withheld: { 0: SALT_SETTING, length: 1 } }],
    ["an unknown withheld name", { ...CURRENT_DRAFT, withheld: ["policy.other"] }],
    ["a withheld name given twice", { ...CURRENT_DRAFT, withheld: [SALT_SETTING, SALT_SETTING] }],
    ["an unknown key", { ...CURRENT_DRAFT, surplus: 1 }],
    ["a conversion field on a current draft", { ...CURRENT_DRAFT, notCarried: [] }],
    ["a conversion without its isolation mark", { ...CONVERTED_DRAFT, isolationRequired: undefined }],
    ["an isolation mark that is false", { ...CONVERTED_DRAFT, isolationRequired: false }],
    ["a conversion without its list", { ...CONVERTED_DRAFT, notCarried: undefined }],
    ["a list entry that is not text", { ...CONVERTED_DRAFT, notCarried: [1] }],
    ["a reserved key in the candidate", '{"hash":"a","kind":"current","withheld":[],"candidate":{"__proto__":{}}}'],
    ["a nested constructor key", { ...CURRENT_DRAFT, candidate: { a: [{ constructor: 1 }] } }],
    ["a prototype key", { ...CURRENT_DRAFT, prototype: 1 }],
    ["a body over the byte limit", { ...CURRENT_DRAFT, hash: "a".repeat(MAX_SETUP_TEXT_BYTES) }],
  ])("rejects a malformed draft answer: %s", async (_name, body) => {
    expect(await draft(body)).toEqual(MALFORMED);
  });

  it.each([
    [401, "session-expired"], [403, "refused"], [409, "conflict"], [422, "invalid"],
    [500, "server-error"], [502, "unreachable"],
  ])("maps a status %i answer as the state read does", async (status, reason) => {
    expect(await draft(CURRENT_DRAFT, status)).toEqual({ ok: false, reason });
  });

  it("names a missing installation file apart from a page outside setup mode", async () => {
    expect(await draft(NO_DRAFT, 404)).toEqual({ ok: false, reason: "no-installation-file" });
    for (const body of [{ error: "not-found" }, { ...NO_DRAFT, surplus: 1 }, "{", "", CURRENT_DRAFT]) {
      expect(await draft(body, 404)).toEqual({ ok: false, reason: "not-setup-mode" });
    }
    expect(await readCurrentDraft(signed(serving(null, 404)))).toEqual({ ok: false, reason: "not-setup-mode" });
    expect(await call("state", NO_DRAFT, 404)).toEqual({ ok: false, reason: "not-setup-mode" });
  });

  it("sends no draft value in a request URL", async () => {
    const { fetchImpl, calls } = answering(CURRENT_DRAFT);
    const read = await readCurrentDraft(signed(fetchImpl));
    if (!read.ok) {
      throw new Error("the draft was not read");
    }
    const { candidate, hash, withheld } = read.value;
    await callSetupOperation("validate", { candidate, keep: withheld }, signed(fetchImpl));
    await callSetupOperation("write", { candidate, expectedHash: hash, keep: withheld }, signed(fetchImpl));
    expect(calls.map((entry) => entry.url)).toEqual([
      "/settings/proxy/draft", "/settings/proxy/validate", "/settings/proxy/write",
    ]);
  });

  it("sends keep in the validate and write bodies", async () => {
    const { fetchImpl, calls } = answering(VALIDATION);
    const body = { candidate: CANDIDATE, keep: [SALT_SETTING] };
    await callSetupOperation("validate", body, signed(fetchImpl));
    await callSetupOperation("write", { ...body, expectedHash: "abc" }, signed(fetchImpl));
    expect(calls.map((entry) => JSON.parse(String(entry.init.body)).keep)).toEqual([[SALT_SETTING], [SALT_SETTING]]);
  });
});

describe("the fields the API declares", () => {
  const parse = (file: string) => {
    const url = new URL(`../../../../../${file}`, import.meta.url);
    return ts.createSourceFile(file, readFileSync(url, "utf8"), ts.ScriptTarget.Latest, true);
  };
  const collect = <T>(node: ts.Node, pick: (node: ts.Node) => T[]): T[] => [
    ...pick(node),
    ...node.getChildren().flatMap((child) => collect(child, pick)),
  ];
  const names = (members: ts.NodeArray<ts.NamedDeclaration>) =>
    members.map((member) => member.name?.getText() ?? "...").sort();
  /** The members of one interface, or of each object type in one type alias. */
  const declared = (file: string, name: string) =>
    collect(parse(file), (node) => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === name) {
        return [names(node.members)];
      }
      return ts.isTypeAliasDeclaration(node) && node.name.text === name
        ? collect(node.type, (part) => (ts.isTypeLiteralNode(part) ? [names(part.members)] : []))
        : [];
    });
  const literals = (file: string, pick: (node: ts.Node) => ts.Expression | undefined) =>
    collect(parse(file), (node) => {
      const value = pick(node);
      return value && ts.isObjectLiteralExpression(value) ? [names(value.properties)] : [];
    });
  const returned = (route: string) =>
    literals(`apps/api/server/routes/setup/${route}`, (node) => (ts.isReturnStatement(node) ? node.expression : undefined));
  const pushed = (list: string) =>
    literals("packages/tooling/src/recommend.ts", (node) =>
      ts.isCallExpression(node) && node.expression.getText() === `${list}.push` ? node.arguments[0] : undefined,
    );
  const keys = (...values: object[]) => [...new Set(values.flatMap((value) => Object.keys(value)))].sort();
  const INIT = "packages/onboarding/src/init/detect.ts";
  const TOOLING = "packages/tooling/src";
  const [, listed, fallback] = DETECTION.enabledTools;

  it.each<[string, string, object[]]>([
    [INIT, "InitDetection", [DETECTION]], [INIT, "DetectedPlatformTool", DETECTION.platformTools],
    [`${TOOLING}/detect.ts`, "ToolDetection", DETECTION.enabledTools],
    [`${TOOLING}/types.ts`, "ToolModel", listed.models as object[]],
    [`${TOOLING}/types.ts`, "FallbackModelList", [fallback.models as object]],
    [`${TOOLING}/recommend.ts`, "SeatCatalogueResult", [CATALOGUE]],
    [`${TOOLING}/recommend.ts`, "NoValidCatalogueResult", [NO_CATALOGUE]],
    ["packages/onboarding/src/hosts/write.ts", "InstallationDiff", [VALIDATION.diff]],
    ["packages/onboarding/src/doctor/types.ts", "DoctorLine", [LINE]],
  ])("match the fixtures the client accepts: %s %s", (file, name, values) => {
    expect(declared(file, name)).toEqual([keys(...values)]);
  });

  it("match the fixtures for both draft kinds", () => {
    const results = declared("packages/onboarding/src/current-draft.ts", "CurrentDraftResult");
    const answered = ({ hash: _hash, withheld: _withheld, ...rest }: Record<string, unknown>) => keys(rest);
    expect(results.slice(0, 2)).toEqual([answered(CURRENT_DRAFT), answered(CONVERTED_DRAFT)]);
  });

  it("match the fixtures for both write results", () => {
    const results = declared("packages/onboarding/src/hosts/write-node.ts", "WriteInstallationResult");
    expect(results).toEqual([keys(WRITTEN), keys(REFUSAL)]);
  });

  it("match the seats and chain steps the recommender builds", () => {
    const seatKeys = keys(...CATALOGUE.seats);
    const built = pushed("seats").map((literal) => literal.map((key) => (key === "..." ? "variant" : key)).sort());
    expect(built).toEqual([seatKeys, seatKeys]);
    expect([...pushed("implementerSteps"), ...pushed("reviewerSteps")]).toEqual([["seatId"], ["seatId"]]);
  });

  it("match the state and validation the routes return", () => {
    const state = keys(STATE, { errors: [] }, { readable: false });
    expect([...new Set(returned("state.get.ts").flat())].sort()).toEqual(state);
    expect(returned("validate.post.ts").at(-1)).toEqual(keys(VALIDATION));
  });
});
