import "../server/wiring/__tests__/nitro-globals.js";

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, createRouter, defineEventHandler, toNodeListener, toWebHandler } from "h3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import securityMiddleware from "../server/middleware/security.js";
import answersPostHandler from "../server/routes/v1/questions/[id]/answers.post.js";
import {
  configureOperatorComposition,
  getOperatorComposition,
} from "../server/wiring/operator/composition.js";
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

describe("a caller named by a service, with answers on", () => {
  const ACCOUNT = `acc_${"0123456789abcdef".repeat(2)}`;
  const ANSWERER = { "x-fleet-actor": ACCOUNT, "x-fleet-scopes": "message" };
  const ANSWERS = "/v1/questions/q/answers";
  const forbidden = { status: 403, body: { error: "Forbidden: scope required" } };

  beforeEach(() => {
    setServiceCredential(SERVICE, true);
  });

  it("presents answerActor for a message caller with an account id", async () => {
    expect(await ask(SERVICE, ANSWERER, ANSWERS, "POST")).toEqual({
      status: 200,
      body: {
        presented: { tokenId: `service:${ACCOUNT}`, scopes: ["message"], answerActor: ACCOUNT },
      },
    });
  });

  it("refuses message with a name that is not an account id", async () => {
    for (const name of ["ada", "ada@example.com", `user:${ACCOUNT}`, ACCOUNT.toUpperCase(), `acc_${"A".repeat(32)}`, `${ACCOUNT}0`, ACCOUNT.slice(0, -1)]) {
      const headers = { ...ANSWERER, "x-fleet-actor": name };
      const response = await send(SERVICE, headers, ANSWERS, "POST");
      expect({ status: response.status, body: await response.json() }, name).toEqual(REFUSED);
      expect(response.headers.get("x-fleet-actor"), name).toBeNull();
    }
  });

  it("lets a message caller reach the answers route only", async () => {
    expect((await ask(SERVICE, ANSWERER, ANSWERS, "POST")).status).toBe(200);
    for (const path of [
      "/v1/questions",
      "/v1/questions/q/acknowledgement",
      "/v1/questions/sync",
      "/v1/questions/expire",
      "/v1/relays",
      "/v1/relays/r/acknowledgement",
    ]) {
      expect(await ask(SERVICE, ANSWERER, path, "POST"), path).toEqual(forbidden);
    }
    expect(await ask(SERVICE, ANSWERER, "/v1/questions")).toEqual(forbidden);
  });

  it("gives a read caller with an account id no answerActor and no write", async () => {
    const reader = { ...ANSWERER, "x-fleet-scopes": "read" };
    expect(await ask(SERVICE, reader)).toEqual({
      status: 200,
      body: { presented: { tokenId: `service:${ACCOUNT}`, scopes: ["read"] } },
    });
    expect(await ask(SERVICE, reader, ANSWERS, "POST")).toEqual(forbidden);
  });

  it("refuses message while answers are off, even with an account id", async () => {
    setServiceCredential(SERVICE);
    expect(await ask(SERVICE, ANSWERER, ANSWERS, "POST")).toEqual(REFUSED);
  });

  it("hands the use case the account actor through the security middleware and the route", async () => {
    configureOperatorComposition(null);
    const execute = vi
      .spyOn(getOperatorComposition().answerOwnerQuestion, "execute")
      .mockResolvedValue({ outcome: "refused", reason: "stop here" });
    const app = createApp();
    app.use(securityMiddleware);
    app.use(createRouter().post("/v1/questions/:id/answers", answersPostHandler).handler);
    // A real listener: the route reads the body from the Node request.
    const server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}${ANSWERS}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE}`, "content-type": "application/json", ...ANSWERER },
        body: JSON.stringify({ questionRevision: 1, shape: "accept", actor: "owner" }),
      });
      expect(response.status).toBe(422);
      expect(execute.mock.calls).toEqual([
        [{ questionId: "q", questionRevision: 1, shape: "accept", answeredVia: "web", actor: `user:${ACCOUNT}` }],
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      execute.mockRestore();
      configureOperatorComposition(null);
    }
  });
});
