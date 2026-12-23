import { createApp, defineEventHandler, toWebHandler } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import securityMiddleware from "../server/middleware/security.js";
import { presentedToken } from "../server/wiring/presented-token.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { setServiceCredential } from "../server/wiring/service-caller.js";
import {
  configureSessionExchange,
  getInteractiveSession,
  mintSessionToken,
  registerInteractiveSession,
  SESSION_EXCHANGE_PATH,
} from "../server/wiring/session-exchange.js";
import { setActiveApiToken } from "../server/wiring/token.js";

const SHARED = "a".repeat(40);
const SERVICE = "s".repeat(40);
const REFUSED = { status: 401, body: { error: "Unauthorized: invalid service caller" } };
const CALLER = { "x-fleet-actor": "ada", "x-fleet-scopes": "read" };

type Headers = Readonly<Record<string, string>>;

const handle = (() => {
  const app = createApp();
  app.use(securityMiddleware);
  app.use(defineEventHandler((event) => ({ presented: presentedToken(event) })));
  return toWebHandler(app);
})();

function send(token: string | null, headers: Headers, path = "/v1/runs", method = "GET"): Promise<Response> {
  return handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
        ...headers,
      },
    }),
  );
}

/** Ask with `headers`; a request that passes answers with the caller that a route would see. */
async function ask(token: string | null, headers: Headers = {}, path = "/v1/runs", method = "GET") {
  const response = await send(token, headers, path, method);
  return { status: response.status, body: (await response.json()) as unknown };
}

function sessionToken(): string {
  const registered = registerInteractiveSession({ actor: "ada", scopes: ["read"] });
  const session = registered === null ? null : getInteractiveSession(registered.sessionId);
  const minted = session === null ? null : mintSessionToken(session, ["read"]);
  if (minted === null) {
    throw new Error("no session token");
  }
  return minted.token;
}

beforeEach(() => {
  configureFleetApiRuntime({});
  configureSessionExchange();
  setActiveApiToken(SHARED);
  setServiceCredential(SERVICE);
});

afterEach(() => {
  configureFleetApiRuntime(null);
  configureSessionExchange();
  setActiveApiToken(null);
  setServiceCredential(null);
});

describe("a caller named by a service", () => {
  it("is presented under its own id, without an actor or a session", async () => {
    expect(await ask(SERVICE, CALLER)).toEqual({
      status: 200,
      body: { presented: { tokenId: "service:ada", scopes: ["read"] } },
    });
  });

  it("finds its name in the answer, and nobody else does", async () => {
    const named = async (token: string, headers: Headers) =>
      (await send(token, headers)).headers.get("x-fleet-actor");
    expect(await named(SERVICE, CALLER)).toBe("ada");
    expect(await named(SERVICE, { ...CALLER, "x-fleet-scopes": "operate" })).toBeNull();
    expect(await named(SHARED, CALLER)).toBeNull();
    expect(await named(SHARED, {})).toBeNull();
  });

  it("can read and nothing else", async () => {
    const forbidden = { status: 403, body: { error: "Forbidden: scope required" } };
    for (const path of ["/v1/runs/halt", "/v1/questions/q/answers", "/v1/orchestrators"]) {
      expect(await ask(SERVICE, CALLER, path, "POST"), path).toEqual(forbidden);
    }
    expect(await ask(SERVICE, CALLER, "/v1/nothing")).toEqual({
      status: 403,
      body: { error: "Forbidden: unmapped route" },
    });
  });

  it.each<[string, Headers]>([
    ["no header", {}],
    ["no actor", { "x-fleet-scopes": "read" }],
    ["no scopes", { "x-fleet-actor": "ada" }],
    ["an empty actor", { ...CALLER, "x-fleet-actor": "" }],
    ["a repeated actor", { ...CALLER, "x-fleet-actor": "ada, bob" }],
    ["an actor with a colon", { ...CALLER, "x-fleet-actor": "service:ada" }],
    ["too long an actor", { ...CALLER, "x-fleet-actor": "a".repeat(129) }],
    ["empty scopes", { ...CALLER, "x-fleet-scopes": "" }],
    ["repeated scopes", { ...CALLER, "x-fleet-scopes": "read, read" }],
    ["a doubled scope", { ...CALLER, "x-fleet-scopes": "read,read" }],
    ["an open list", { ...CALLER, "x-fleet-scopes": "read," }],
    ["an unknown scope", { ...CALLER, "x-fleet-scopes": "admin" }],
    ...["message", "hook", "verdict", "operate", "orchestrate", "tail", "read,operate"].map(
      (scopes): [string, Headers] => [`the scope ${scopes}`, { ...CALLER, "x-fleet-scopes": scopes }],
    ),
  ])("is refused with %s", async (_name, headers) => {
    expect(await ask(SERVICE, headers)).toEqual(REFUSED);
  });

  it("is never taken for another credential, with and without a service", async () => {
    const session = sessionToken();
    for (const credential of [SERVICE, null]) {
      setServiceCredential(credential);
      for (const token of [SHARED, session]) {
        expect((await ask(token)).status).toBe(200);
        for (const [name, value] of Object.entries(CALLER)) {
          expect(await ask(token, { [name]: value }), name).toEqual(REFUSED);
        }
        for (const headers of [CALLER, { "x-fleet-actor": "" }]) {
          expect(await ask(token, headers)).toEqual(REFUSED);
        }
      }
      expect(await ask(null, CALLER)).toEqual(REFUSED);
      expect(await ask("x".repeat(40), CALLER)).toEqual(REFUSED);
    }
    expect((await ask(SERVICE, CALLER)).status).toBe(401);
  });

  it("never acts as the shared bearer, even when both have the same value", async () => {
    setActiveApiToken(SERVICE);
    expect(await ask(SERVICE)).toEqual(REFUSED);
    expect(await ask(SERVICE, {}, "/v1/runs/halt", "POST")).toEqual(REFUSED);
    expect((await ask(SERVICE, CALLER, "/v1/runs/halt", "POST")).status).toBe(403);
  });

  it("reaches nothing outside /v1", async () => {
    expect((await ask(SHARED, {}, "/other")).status).toBe(200);
    expect((await ask(SERVICE, CALLER, "/other")).status).toBe(401);
    expect((await ask(SERVICE, CALLER, SESSION_EXCHANGE_PATH, "POST")).status).toBe(403);
  });
});
