import { afterEach, describe, expect, it, vi } from "vitest";

import {
  REQUEST_KINDS,
  REQUEST_STATES,
  RequestBuildError,
  buildDispatchRequestPayload,
  filterOpenRequests,
  filterRequestsForAttempt,
  generateRequestUlid,
  isCancellableRequestState,
  parseOrchestratorSessionsEnvelope,
  parseRequestEnvelope,
  parseRequestListEnvelope,
  type OrchestratorRequestState,
} from "./map-request";

const REQUEST_ID = "01J0000000000000000000000A";
const BEFORE = "2026-12-31T09:59:59.999Z";
const AT = "2026-12-31T10:00:00.000Z";
const LATER = "2026-12-31T10:05:00.000Z";
const EXPIRES = "2026-12-31T10:30:00.000Z";
const AFTER_EXPIRY = "2026-12-31T10:30:00.001Z";

type Fields = Record<string, unknown>;

/** Token-shaped text, put together here so that no file holds one. */
const TOKEN_SHAPED = ["gh", "p_", "A".repeat(30)].join("");

const reason = { reasonKind: "capacity" };
const linked = { attemptId: "attempt-two" };
const deferred = { state: "deferred", reason, deferredUntilIso: LATER };

/** What each state carries besides its name. */
const STATE_FIELDS: Readonly<Record<OrchestratorRequestState, Fields>> = {
  queued: {},
  claimed: {},
  "cancel-requested": {},
  deferred: { reason, deferredUntilIso: LATER },
  dispatched: { linked },
  refused: { reason },
  expired: {},
  cancelled: {},
  stalled: { claimCount: 2 },
};

function request(overrides: Fields = {}): Fields {
  return {
    requestId: REQUEST_ID,
    revision: 1,
    kind: "dispatch-attempt",
    projectId: "project-one",
    target: { attemptId: "attempt-one" },
    requestedBy: { via: "web" },
    createdAtIso: AT,
    expiresAtIso: EXPIRES,
    updatedAtIso: AT,
    state: "queued",
    claimCount: 0,
    deferredUntilIso: null,
    reason: null,
    linked: null,
    ...overrides,
  };
}

function envelope(result: unknown): string {
  return JSON.stringify({ operationId: "operation-one", code: "OK", result });
}

const listEnvelope = (requests: unknown): string =>
  envelope({ outcome: "ok", requests, truncated: false });
const viewEnvelope = (value: unknown): string =>
  envelope({ outcome: "found", request: value });

function entry(session: Fields = {}, overrides: Fields = {}): Fields {
  return {
    session: {
      orchestratorId: "orchestrator-one",
      cliKind: "opencode",
      model: "provider/model",
      host: "host-one",
      projects: ["project-one"],
      claims: ["dispatch-attempt"],
      scopes: ["orchestrate"],
      role: "primary",
      topics: ["run-parked"],
      registeredByTokenId: "token-one",
      startedAtIso: AT,
      lastHeartbeatIso: AT,
      leaseUntilIso: LATER,
      lastPolledRequestsAtIso: null,
      status: "active",
      ...session,
    },
    revision: 1,
    attached: true,
    attentive: false,
    ...overrides,
  };
}

const sessionsEnvelope = (sessions: unknown): string => envelope({ sessions });

/** The body with one more key at its root. JSON text keeps `__proto__` a plain key. */
const withRootKey = (body: string, key: string): string =>
  `${body.slice(0, -1)},"${key}":true}`;

describe("parseRequestListEnvelope", () => {
  it("parses the request list and its truncation flag", () => {
    const parsed = parseRequestListEnvelope(
      envelope({ outcome: "ok", requests: [request()], truncated: true }),
    );

    expect(parsed).toEqual({ requests: [request()], truncated: true });
    expect(Object.getPrototypeOf(parsed?.requests[0])).toBe(Object.prototype);
  });

  it("refuses the whole list for one bad item", () => {
    expect(parseRequestListEnvelope(listEnvelope([request(), request()]))?.requests).toHaveLength(2);
    for (const fields of [{ revision: 0 }, { expiresAtIso: AT }]) {
      expect(parseRequestListEnvelope(listEnvelope([request(), request(fields)]))).toBeNull();
    }
  });

  it("accepts a list of exactly 200 items and refuses one of 201", () => {
    const requests = Array.from({ length: 201 }, () => request());

    expect(parseRequestListEnvelope(listEnvelope(requests.slice(1)))?.requests).toHaveLength(200);
    expect(parseRequestListEnvelope(listEnvelope(requests))).toBeNull();
  });

  it("refuses an array-like object in place of the list", () => {
    expect(parseRequestListEnvelope(listEnvelope({ 0: request(), length: 1 }))).toBeNull();
  });

  it("refuses an unknown state", () => {
    expect(parseRequestListEnvelope(listEnvelope([request({ state: "elsewhere" })]))).toBeNull();
  });

  it("refuses an unknown kind", () => {
    expect(parseRequestListEnvelope(listEnvelope([request({ kind: "elsewhere" })]))).toBeNull();
  });
});

describe("parseRequestEnvelope", () => {
  it("parses one request without private stored fields", () => {
    expect(parseRequestEnvelope(viewEnvelope(request()))).toEqual(request());
    for (const extra of [{ fence: 1 }, { claim: null }, { requestedBy: { via: "web", sessionId: "session-one" } }]) {
      expect(parseRequestEnvelope(viewEnvelope(request(extra))), Object.keys(extra)[0]).toBeNull();
    }
  });

  it("refuses one request with a detail beside the reason kind", () => {
    const refused = { state: "refused", reason };

    expect(parseRequestEnvelope(viewEnvelope(request(refused)))).not.toBeNull();
    expect(
      parseRequestEnvelope(viewEnvelope(request({ ...refused, reason: { ...reason, detail: "text" } }))),
    ).toBeNull();
  });

  it("accepts each state with the fields it carries and refuses it without them", () => {
    for (const state of REQUEST_STATES) {
      const fields = STATE_FIELDS[state];
      expect(parseRequestEnvelope(viewEnvelope(request({ state, ...fields })))?.state).toBe(state);
      for (const name of Object.keys(fields)) {
        expect(
          parseRequestEnvelope(viewEnvelope(request({ state, ...fields, [name]: request()[name] }))),
          `${state} without ${name}`,
        ).toBeNull();
      }
    }
  });

  it("refuses a state that carries a field of another state", () => {
    for (const fields of [{ reason }, { linked }, { deferredUntilIso: LATER }, { claimCount: 2 }]) {
      for (const state of ["queued", "claimed", "cancel-requested", "expired", "cancelled"]) {
        expect(
          parseRequestEnvelope(viewEnvelope(request({ state, ...fields }))),
          `${state} with ${Object.keys(fields)[0]}`,
        ).toBeNull();
      }
    }
  });

  it("accepts a finished request whose claims were lost before", () => {
    for (const fields of [{ state: "dispatched", linked }, { state: "refused", reason }]) {
      expect(parseRequestEnvelope(viewEnvelope(request({ ...fields, claimCount: 2 })))).not.toBeNull();
    }
  });

  it("takes only the target id and the link id of the request kind", () => {
    const targets: Readonly<Record<string, string>> = {
      "start-lane-run": "workOrderId",
      "resume-run": "runId",
    };
    for (const kind of REQUEST_KINDS) {
      const own = targets[kind] ?? "attemptId";
      const ownLink = own === "attemptId" ? "attemptId" : "runId";
      const parse = (targetKey: string, linkKey: string): unknown =>
        parseRequestEnvelope(
          viewEnvelope(
            request({
              kind,
              target: { [targetKey]: "id-one" },
              state: "dispatched",
              linked: { [linkKey]: "id-two" },
            }),
          ),
        );
      expect(parse(own, ownLink), kind).not.toBeNull();
      expect(parse(own === "runId" ? "attemptId" : "runId", ownLink), kind).toBeNull();
      expect(parse(own, ownLink === "runId" ? "attemptId" : "runId"), kind).toBeNull();
    }
    expect(
      parseRequestEnvelope(viewEnvelope(request({ target: { attemptId: "id-one", runId: "id-two" } }))),
    ).toBeNull();
  });

  it.each<[string, Fields]>([
    ["created after the last update", { updatedAtIso: BEFORE }],
    ["expiry at creation", { expiresAtIso: AT }],
    ["expiry more than 30 minutes after creation", { expiresAtIso: AFTER_EXPIRY }],
    ["deferred past expiry", { ...deferred, deferredUntilIso: AFTER_EXPIRY }],
    ["a deferral that is no time", { ...deferred, deferredUntilIso: "soon" }],
    ["a creation that is no time", { createdAtIso: "soon" }],
    ["an update that is no time", { updatedAtIso: "soon" }],
    ["an expiry that is no time", { expiresAtIso: "soon" }],
  ])("refuses an impossible time: %s", (_name, fields) => {
    expect(parseRequestEnvelope(viewEnvelope(request(fields)))).toBeNull();
  });

  it.each<[string, Fields]>([
    ["an update after expiry", { state: "expired", updatedAtIso: AFTER_EXPIRY }],
    ["a deferral that ends at expiry", { ...deferred, deferredUntilIso: EXPIRES }],
    ["a deferral that ended before the last update", { ...deferred, updatedAtIso: EXPIRES }],
  ])("accepts a time order the API can store: %s", (_name, fields) => {
    expect(parseRequestEnvelope(viewEnvelope(request(fields)))).not.toBeNull();
  });

  it("refuses an empty, over-long or token-shaped id", () => {
    for (const bad of ["", " ", "é".repeat(129), TOKEN_SHAPED, `id-${TOKEN_SHAPED}`]) {
      for (const fields of [
        { projectId: bad },
        { target: { attemptId: bad } },
        { state: "dispatched", linked: { attemptId: bad } },
      ]) {
        expect(
          parseRequestEnvelope(viewEnvelope(request(fields))),
          `${Object.keys(fields).at(-1)}: ${bad.length}`,
        ).toBeNull();
      }
    }
    expect(parseRequestEnvelope(viewEnvelope(request({ projectId: "é".repeat(128) })))).not.toBeNull();
  });

  it("accepts a stored id with a control character, which the API still returns", () => {
    const fields = { state: "dispatched", linked: { attemptId: "attempt\ntwo" } };

    expect(parseRequestEnvelope(viewEnvelope(request(fields)))?.linked).toEqual(fields.linked);
  });
});

describe.each([
  ["parseRequestListEnvelope", parseRequestListEnvelope, (value: unknown) => listEnvelope([value])],
  ["parseRequestEnvelope", parseRequestEnvelope, viewEnvelope],
] as const)("%s at its boundary", (_parser, parse, wrap) => {
  it.each([
    ["text that does not parse", "{not-json"],
    ["a null root", "null"],
    ["a missing result", JSON.stringify({ operationId: "operation-one", code: "OK" })],
    ["a wrong result type", envelope([])],
    ["a code other than OK", wrap(request()).replace('"OK"', '"REFUSED"')],
    ["a request that is null", wrap(null)],
    ["a request that is an array", wrap([])],
    ["a missing request field", wrap(request({ state: undefined }))],
    ["a null request field", wrap(request({ state: null }))],
    ["a wrong request field type", wrap(request({ revision: "one" }))],
    ["an unknown request key", wrap(request({ extra: true }))],
    ["an unknown envelope key", withRootKey(wrap(request()), "extra")],
    ["the reserved key __proto__", withRootKey(wrap(request()), "__proto__")],
    ["the reserved key constructor", withRootKey(wrap(request()), "constructor")],
    ["the reserved key prototype", withRootKey(wrap(request()), "prototype")],
  ])("refuses %s", (_name, body) => {
    expect(parse(wrap(request()))).not.toBeNull();
    expect(parse(body)).toBeNull();
  });

  it("accepts a body of exactly one MiB and refuses one byte more", () => {
    const body = wrap(request());
    const full = body + " ".repeat(1024 * 1024 - body.length);

    expect(parse(full)).not.toBeNull();
    expect(parse(`${full} `)).toBeNull();
  });
});

describe("request filters", () => {
  const parsed = (...values: readonly Fields[]) => {
    const list = parseRequestListEnvelope(listEnvelope(values));
    if (list === null) throw new Error("the fixture list was refused");
    return list.requests;
  };

  it("keeps only requests targeted at the named attempt", () => {
    const requests = parsed(
      request(),
      request({ target: { attemptId: "attempt-two" } }),
      request({ kind: "start-lane-run", target: { workOrderId: "attempt-one" } }),
    );

    expect(filterRequestsForAttempt(requests, "attempt-one")).toEqual([requests[0]]);
    expect(filterRequestsForAttempt(requests, "")).toEqual([]);
  });

  it("keeps every non-terminal request", () => {
    const requests = parsed(
      ...REQUEST_STATES.map((state) => request({ state, ...STATE_FIELDS[state] })),
    );

    expect(filterOpenRequests(requests).map((entry) => entry.state)).toEqual([
      "queued",
      "claimed",
      "cancel-requested",
      "deferred",
    ]);
  });

  it("recognizes only queued, deferred and claimed requests as cancellable", () => {
    expect(REQUEST_STATES.filter(isCancellableRequestState)).toEqual(["queued", "claimed", "deferred"]);
  });
});

describe("parseOrchestratorSessionsEnvelope", () => {
  const parse = (session: Fields, overrides?: Fields) =>
    parseOrchestratorSessionsEnvelope(sessionsEnvelope([entry(), entry(session, overrides)]));

  it("parses the session entries and their derived flags", () => {
    const entries = [entry(), entry({ model: null, role: undefined, topics: undefined, status: "retired" }, { attached: false, attentive: true })];
    const parsed = parseOrchestratorSessionsEnvelope(sessionsEnvelope(entries));

    expect(parsed).toEqual({ sessions: entries });
    expect(Object.getPrototypeOf(parsed?.sessions[0]?.session)).toBe(Object.prototype);
  });

  it("accepts exactly 64 sessions and refuses 65", () => {
    const entries = Array.from({ length: 65 }, () => entry());

    expect(parseOrchestratorSessionsEnvelope(sessionsEnvelope(entries.slice(1)))?.sessions).toHaveLength(64);
    expect(parseOrchestratorSessionsEnvelope(sessionsEnvelope(entries))).toBeNull();
  });

  it.each<[string, Fields]>([
    ["an unknown status", { status: "elsewhere" }],
    ["an unknown request kind", { claims: ["elsewhere"] }],
    ["an unknown role", { role: "elsewhere" }],
    ["a project named twice", { projects: ["project-one", "project-one"] }],
    ["a claim named twice", { claims: ["resume-run", "resume-run"] }],
    ["a scope named twice", { scopes: ["read", "read"] }],
    ["a topic named twice", { topics: ["run-parked", "run-parked"] }],
    ["more than 64 projects", { projects: Array.from({ length: 65 }, (_, index) => `project-${index}`) }],
    ["a token id with a space", { registeredByTokenId: "token one" }],
    ["a null host", { host: null }],
    ["a missing host", { host: undefined }],
    ["an unknown session key", { extra: true }],
    ["an array-like project list", { projects: { 0: "project-one", length: 1 } }],
  ])("refuses the whole list for one session with %s", (_name, fields) => {
    expect(parse(fields)).toBeNull();
  });

  it("refuses an empty, over-long or token-shaped session id, model or host", () => {
    for (const bad of ["", " ", "a".repeat(257), TOKEN_SHAPED]) {
      for (const fields of [
        { orchestratorId: bad },
        { model: bad },
        { host: bad },
        { registeredByTokenId: bad },
        { projects: [bad] },
      ]) {
        expect(parse(fields), `${Object.keys(fields)[0]}: ${bad.length}`).toBeNull();
      }
    }
  });

  it.each<[string, Fields]>([
    ["a heartbeat before the start", { lastHeartbeatIso: BEFORE, leaseUntilIso: AT }],
    ["a lease that ends at the heartbeat", { leaseUntilIso: AT }],
    ["a lease over 300 seconds", { leaseUntilIso: "2026-12-31T10:05:00.001Z" }],
    ["a poll before the start", { lastPolledRequestsAtIso: BEFORE }],
    ["a start that is no time", { startedAtIso: "soon" }],
    ["a heartbeat that is no time", { lastHeartbeatIso: "soon" }],
    ["a lease that is no time", { leaseUntilIso: "soon" }],
    ["a poll that is no time", { lastPolledRequestsAtIso: "soon" }],
  ])("refuses an impossible time: %s", (_name, fields) => {
    expect(parse(fields)).toBeNull();
  });

  it.each<[string, Fields]>([
    ["a poll at the start", { lastPolledRequestsAtIso: AT }],
    ["a poll after the lease", { lastPolledRequestsAtIso: EXPIRES }],
    ["a lease one millisecond past the heartbeat", { leaseUntilIso: "2026-12-31T10:00:00.001Z" }],
  ])("accepts a time order the API can store: %s", (_name, fields) => {
    expect(parse(fields)).not.toBeNull();
  });

  it.each([
    ["text that does not parse", "{not-json"],
    ["a null root", "null"],
    ["a missing sessions field", envelope({})],
    ["a wrong sessions type", sessionsEnvelope("none")],
    ["an array-like sessions list", sessionsEnvelope({ 0: entry(), length: 1 })],
    ["a wrong session type", sessionsEnvelope([{ ...entry(), session: [] }])],
    ["a revision below one", sessionsEnvelope([entry({}, { revision: 0 })])],
    ["an unknown entry key", sessionsEnvelope([entry({}, { extra: true })])],
    ["the reserved key __proto__", withRootKey(sessionsEnvelope([entry()]), "__proto__")],
    ["the reserved key constructor", withRootKey(sessionsEnvelope([entry()]), "constructor")],
    ["the reserved key prototype", withRootKey(sessionsEnvelope([entry()]), "prototype")],
  ])("refuses %s", (_name, body) => {
    expect(parseOrchestratorSessionsEnvelope(body)).toBeNull();
  });

  it("accepts a body of exactly one MiB and refuses one byte more", () => {
    const body = sessionsEnvelope([entry()]);
    const full = body + " ".repeat(1024 * 1024 - body.length);

    expect(parseOrchestratorSessionsEnvelope(full)).not.toBeNull();
    expect(parseOrchestratorSessionsEnvelope(`${full} `)).toBeNull();
  });
});

describe("request builders", () => {
  const input = { requestId: REQUEST_ID, projectId: "project-one", attemptId: "attempt-one" };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function buildErrorCode(build: () => unknown): unknown {
    try {
      build();
    } catch (error) {
      return error instanceof RequestBuildError ? error.code : error;
    }
    return "built";
  }

  it("builds a dispatch payload from ids only", () => {
    expect(buildDispatchRequestPayload(input)).toStrictEqual({
      requestId: REQUEST_ID,
      kind: "dispatch-attempt",
      projectId: "project-one",
      target: { attemptId: "attempt-one" },
    });
  });

  it.each<[string, Fields, string]>([
    ["an invalid request id", { requestId: "not-a-ulid" }, "invalid-request-id"],
    ["an empty attempt id", { attemptId: "" }, "invalid-id"],
    ["an over-long project id", { projectId: "é".repeat(129) }, "invalid-id"],
    ["a token-shaped project id", { projectId: TOKEN_SHAPED }, "invalid-id"],
    ["a control character", { attemptId: "attempt\none" }, "invalid-id"],
    ["a text-direction character", { attemptId: "attempt\u202eone" }, "invalid-id"],
    ["a project id that is no text", { projectId: 1 }, "invalid-id"],
    ["a field beside the three ids", { reason: "not an id" }, "invalid-input"],
  ])("refuses %s with a named error", (_name, fields, code) => {
    expect(buildErrorCode(() => buildDispatchRequestPayload({ ...input, ...fields }))).toBe(code);
  });

  it("refuses a missing id with a named error", () => {
    const incomplete = { requestId: REQUEST_ID, attemptId: "attempt-one" } as never;

    expect(buildErrorCode(() => buildDispatchRequestPayload(incomplete))).toBe("invalid-input");
  });

  it("encodes the time and the random bytes of a request id", () => {
    vi.spyOn(Date, "now").mockReturnValue(0xffff_ffff_ffff);
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(1) });

    // Ten bytes of value 1 are the bits 00000001 repeated, read five at a time.
    expect(generateRequestUlid()).toBe("7ZZZZZZZZZ040G2081040G2081");
  });

  it("mints distinct request ULIDs in the Crockford alphabet", () => {
    const minted = Array.from({ length: 50 }, generateRequestUlid);

    expect(new Set(minted).size).toBe(50);
    expect(minted.every((value) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value))).toBe(true);
  });

  it("refuses an invalid clock with a named error", () => {
    for (const now of [-1, Number.NaN, 2 ** 48]) {
      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(buildErrorCode(generateRequestUlid), String(now)).toBe("invalid-time");
    }
  });

  it("refuses an unavailable random source with a named error", () => {
    vi.stubGlobal("crypto", undefined);

    expect(buildErrorCode(generateRequestUlid)).toBe("random-unavailable");
  });
});
