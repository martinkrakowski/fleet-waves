import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createRouter,
  eventHandler,
  toNodeListener,
  type EventHandler,
} from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  KillallHaltMarkerAdapter,
  KillallTrainPauseAdapter,
  type KillallStopAgentPort,
  type KillallStopAgentResult,
} from "@fleet/work-execution";
import securityMiddleware from "../server/middleware/security.js";
import { MAX_JSON_BODY_BYTES } from "../server/wiring/http-input.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { configurePresentedTokenResolver } from "../server/wiring/presented-token.js";
import { setActiveApiToken } from "../server/wiring/token.js";
import {
  KILLALL_REPORT_MAX_LANES,
  KILLALL_REPORT_MAX_SESSION_RESULTS,
  configureWorkComposition,
  workComposition,
} from "../server/wiring/work/composition.js";

const VALID_TOKEN = "a".repeat(32);

interface KillallResponseResult {
  readonly marker: string;
  readonly train: Record<string, unknown>;
  readonly report: Record<string, unknown> | null;
  readonly confirmed: boolean;
  readonly unconfirmedReason: string | null;
  readonly auditGap?: boolean;
}

interface ApiEnvelope {
  readonly operationId: string;
  readonly code: string;
  readonly result: KillallResponseResult | Record<string, unknown> | null;
}

interface RecordingAgent {
  readonly port: KillallStopAgentPort;
  readonly calls: string[];
}

function recordingAgent(
  stop: (request: { readonly haltedAtIso: string }) => Promise<KillallStopAgentResult>,
): RecordingAgent {
  const calls: string[] = [];
  return {
    calls,
    port: {
      stop: async (request) => {
        calls.push(request.haltedAtIso);
        return stop(request);
      },
    },
  };
}

function validReport(haltedAtIso: string): Record<string, unknown> {
  return {
    version: 1,
    haltedAtIso,
    marker: "halted",
    cleanSweeps: 2,
    lanes: [],
    train: { paused: true, acknowledged: true, unconfirmedReason: null },
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: release };
}

describe("POST /v1/killall", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let killallPostHandler: EventHandler;

  beforeAll(async () => {
    killallPostHandler = (await import("../server/routes/v1/killall.post.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-killall-test-"));
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureWorkComposition(null);
    delete process.env.FLEET_STATE_DIR;

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.post("/v1/killall", eventHandler((event) => killallPostHandler(event)));
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    configureFleetApiRuntime({ stateDir: tempDir });
    setActiveApiToken(VALID_TOKEN);
    configurePresentedTokenResolver(() => ({
      tokenId: "killall-test",
      scopes: ["halt"],
    }));
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureWorkComposition(null);
  });

  function configureAgent(agent: KillallStopAgentPort): void {
    configureWorkComposition({ stateDir: tempDir, killallStopAgent: agent });
  }

  async function postJson(body: unknown): Promise<Response> {
    return fetch(`${baseUrl}/v1/killall`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${VALID_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  async function postRaw(body: string): Promise<Response> {
    return fetch(`${baseUrl}/v1/killall`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${VALID_TOKEN}`,
        "content-type": "application/json",
      },
      body,
    });
  }

  async function postWithoutBody(): Promise<Response> {
    return fetch(`${baseUrl}/v1/killall`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${VALID_TOKEN}`,
        "content-type": "application/json",
      },
    });
  }

  async function envelopeOf(response: Response): Promise<ApiEnvelope> {
    return response.json() as Promise<ApiEnvelope>;
  }

  function resultOf(envelope: ApiEnvelope): KillallResponseResult {
    if (envelope.result === null) {
      throw new Error("expected a killall result");
    }
    return envelope.result as KillallResponseResult;
  }

  it("never reports an unconfirmed stop as confirmed", async () => {
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    const response = await postJson({});
    expect(response.status).toBe(200);
    const envelope = await envelopeOf(response);
    expect(envelope.code).toBe("OK");
    expect(resultOf(envelope)).toEqual({
      marker: "halted",
      train: { version: 1, paused: true, requestedAtIso: expect.any(String) },
      report: {
        version: 1,
        haltedAtIso: agent.calls[0],
        marker: "halted",
        cleanSweeps: 0,
        lanes: [],
        train: { paused: true, acknowledged: false, unconfirmedReason: "sweep-unreachable" },
      },
      confirmed: false,
      unconfirmedReason: "unavailable",
    });
    expect(existsSync(join(tempDir, "killall-halt.json"))).toBe(true);
    expect(existsSync(join(tempDir, "killall-train-pause.json"))).toBe(true);
  });

  it("stops when the marker cannot be written", async () => {
    mkdirSync(join(tempDir, "killall-halt.json"));
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    const response = await postJson({});
    expect(response.status).toBe(503);
    expect(await envelopeOf(response)).toMatchObject({
      code: "STORE_UNAVAILABLE",
      result: { outcome: "unknown", reason: "killall-marker-unavailable" },
    });
    expect(agent.calls).toEqual([]);
    expect(existsSync(join(tempDir, "killall-train-pause.json"))).toBe(false);
    expect(existsSync(join(tempDir, "authority-events.jsonl"))).toBe(false);
  });

  it("keeps the marker when the train pause cannot be written", async () => {
    mkdirSync(join(tempDir, "killall-train-pause.json"));
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    const response = await postJson({});
    expect(response.status).toBe(503);
    expect(await envelopeOf(response)).toMatchObject({
      code: "STORE_UNAVAILABLE",
      result: { outcome: "unknown", reason: "killall-pause-unavailable" },
    });
    const marker = JSON.parse(
      readFileSync(join(tempDir, "killall-halt.json"), "utf8"),
    ) as readonly { halted: boolean }[];
    expect(marker).toHaveLength(1);
    expect(marker[0].halted).toBe(true);
    expect(agent.calls).toEqual([]);
    const audit = readFileSync(join(tempDir, "authority-events.jsonl"), "utf8");
    expect(audit).toContain('"eventId":"stop-killall/');
  });

  it("halts and reports the gap when the audit write fails", async () => {
    mkdirSync(join(tempDir, "authority-events.jsonl"));
    const agent = recordingAgent(async (request) => ({
      ok: true,
      payload: validReport(request.haltedAtIso),
    }));
    configureAgent(agent.port);

    const response = await postJson({});
    expect(response.status).toBe(200);
    const envelope = await envelopeOf(response);
    expect(resultOf(envelope)).toMatchObject({
      marker: "halted",
      confirmed: true,
      unconfirmedReason: null,
      auditGap: true,
    });
    expect(existsSync(join(tempDir, "killall-halt.json"))).toBe(true);
    expect(existsSync(join(tempDir, "killall-train-pause.json"))).toBe(true);
  });

  it("keeps the first halt time and one audit event on a repeat", async () => {
    const agent = recordingAgent(async (request) => ({
      ok: true,
      payload: validReport(request.haltedAtIso),
    }));
    configureAgent(agent.port);

    const first = await envelopeOf(await postJson({}));
    const second = await envelopeOf(await postJson({}));
    const firstResult = resultOf(first);
    const secondResult = resultOf(second);
    expect(firstResult.confirmed).toBe(true);
    expect(secondResult.confirmed).toBe(true);
    expect(secondResult.report?.haltedAtIso).toBe(firstResult.report?.haltedAtIso);
    expect(secondResult.train).toEqual(firstResult.train);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1]).toBe(agent.calls[0]);

    const lines = readFileSync(join(tempDir, "authority-events.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      eventId: `stop-killall/${firstResult.report?.haltedAtIso as string}`,
      kind: "stop",
      actor: "web-api",
      atIso: firstResult.report?.haltedAtIso,
    });
  });

  it("halts while the run control slots are full", async () => {
    const composition = workComposition();
    const release = deferred();
    const occupied = Array.from({ length: 4 }, (_, index) =>
      composition.runControlLimiter.run(`occupied-${index}`, async () => {
        await release.promise;
        return index;
      }),
    );

    const response = await postJson({});
    expect(response.status).toBe(200);
    expect(resultOf(await envelopeOf(response)).confirmed).toBe(false);
    release.resolve();
    expect((await Promise.all(occupied)).every((result) => result.ok)).toBe(true);
  });

  it("answers a store failure without its message", async () => {
    mkdirSync(join(tempDir, "killall-halt.json"));
    const response = await postJson({});
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(text).not.toContain(tempDir);
    expect(text).not.toContain("killall-halt.json");
    expect(text).not.toContain("EISDIR");
    expect(JSON.parse(text) as Record<string, unknown>).toMatchObject({
      code: "STORE_UNAVAILABLE",
      result: { reason: "killall-marker-unavailable" },
    });
  });

  it("writes no halt in memory", async () => {
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureWorkComposition({ killallStopAgent: agent.port });

    const response = await postJson({});
    expect(response.status).toBe(501);
    expect(await envelopeOf(response)).toMatchObject({
      code: "NOT_IMPLEMENTED",
      result: null,
    });
    expect(agent.calls).toEqual([]);
    expect(existsSync(join(tempDir, "killall-halt.json"))).toBe(false);
  });

  it("refuses extra keys and a token without the halt scope", async () => {
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    const extra = await postJson({ operationId: "op-extra", extra: true });
    expect(extra.status).toBe(400);
    expect(await envelopeOf(extra)).toMatchObject({
      operationId: "op-extra",
      code: "INVALID_REQUEST",
      result: { reason: "invalid-request" },
    });

    configurePresentedTokenResolver(() => ({
      tokenId: "killall-test",
      scopes: ["operate"],
    }));
    const forbidden = await postJson({});
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "Forbidden: scope required" });
    expect(agent.calls).toEqual([]);
  });

  it("refuses malformed, non-object and oversized request bodies before a halt", async () => {
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    const malformed = await postRaw("{");
    expect(malformed.status).toBe(400);
    const array = await postJson(["halt"]);
    expect(array.status).toBe(400);
    const oversized = await postRaw(
      JSON.stringify({ operationId: "x", padding: "x".repeat(MAX_JSON_BODY_BYTES) }),
    );
    expect(oversized.status).toBe(413);
    expect(agent.calls).toEqual([]);
  });

  it("treats an absent or null body as the empty request", async () => {
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    const absent = await postWithoutBody();
    expect(absent.status).toBe(200);
    const nullBody = await postJson(null);
    expect(nullBody.status).toBe(200);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1]).toBe(agent.calls[0]);
  });

  it("refuses a non-string operationId and unknown request keys", async () => {
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    const bodies: unknown[] = [
      { operationId: 7 },
      { nowIso: "2026-12-31T00:00:00.000Z" },
      { extra: true },
    ];
    for (const body of bodies) {
      const response = await postJson(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await envelopeOf(response)).toMatchObject({
        code: "INVALID_REQUEST",
        result: { reason: "invalid-request" },
      });
    }
    expect(agent.calls).toEqual([]);
  });

  it("refuses prototype and constructor request keys", async () => {
    const agent = recordingAgent(async () => ({ ok: false, reason: "unavailable" }));
    configureAgent(agent.port);

    for (const body of [{ prototype: {} }, { constructor: {} }]) {
      const response = await postJson(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(agent.calls).toEqual([]);
  });

  it("refuses malformed and hostile stop reports as unconfirmed and unreadable", async () => {
    let payload: unknown = null;
    const agent = recordingAgent(async () => ({ ok: true, payload }));
    configureAgent(agent.port);
    const haltedAtIso = "2026-12-31T00:00:00.000Z";
    const withProto = validReport(haltedAtIso);
    Object.defineProperty(withProto, "__proto__", {
      value: { supplied: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const lane = {
      projectId: "fleet-v2",
      laneId: "lane-1",
      confirmed: true,
      unconfirmedReason: null,
      cleanSweeps: 2,
      confirmedAtIso: haltedAtIso,
      sessionResults: [],
    };
    const payloads: unknown[] = [
      null,
      {},
      { version: 1 },
      { ...validReport(haltedAtIso), version: "1" },
      { ...validReport(haltedAtIso), extra: true },
      { ...validReport(haltedAtIso), lanes: { 0: "lane", length: 1 } },
      withProto,
      { ...validReport(haltedAtIso), constructor: {} },
      { ...validReport(haltedAtIso), prototype: {} },
      { ...validReport(haltedAtIso), lanes: [{ ...lane, projectId: "/home/maker/lane" }] },
      { ...validReport(haltedAtIso), lanes: [{ ...lane, laneId: "C:\\lanes\\one" }] },
    ];
    for (const candidate of payloads) {
      payload = candidate;
      const response = await postJson({});
      expect(response.status, JSON.stringify(candidate)).toBe(200);
      expect(resultOf(await envelopeOf(response))).toMatchObject({
        confirmed: false,
        report: null,
        unconfirmedReason: "report-unreadable",
      });
    }
  });

  it("refuses oversized lane and session result collections as unreadable", async () => {
    let payload: unknown = null;
    const agent = recordingAgent(async () => ({ ok: true, payload }));
    configureAgent(agent.port);
    const haltedAtIso = "2026-12-31T00:00:00.000Z";
    const confirmedLane = {
      projectId: "fleet-v2",
      laneId: "lane-1",
      confirmed: true,
      unconfirmedReason: null,
      cleanSweeps: 2,
      confirmedAtIso: haltedAtIso,
      sessionResults: [],
    };
    const manyLanes = Array.from({ length: KILLALL_REPORT_MAX_LANES + 1 }, () => confirmedLane);
    const manySessionResults = Array.from(
      { length: KILLALL_REPORT_MAX_SESSION_RESULTS + 1 },
      () => ({ sessionRef: "sess-1", stopped: true }),
    );
    const payloads: unknown[] = [
      { ...validReport(haltedAtIso), lanes: manyLanes },
      {
        ...validReport(haltedAtIso),
        lanes: [{ ...confirmedLane, sessionResults: manySessionResults }],
      },
    ];
    for (const candidate of payloads) {
      payload = candidate;
      const response = await postJson({});
      expect(response.status).toBe(200);
      expect(resultOf(await envelopeOf(response))).toMatchObject({
        confirmed: false,
        report: null,
        unconfirmedReason: "report-unreadable",
      });
    }
  });

  it("names timeout and transport failures without claiming confirmation", async () => {
    let call = 0;
    const agent = recordingAgent(async () => {
      call += 1;
      if (call === 1) {
        return { ok: false, reason: "timeout" };
      }
      if (call === 2) {
        return { ok: false, reason: "transport-error" };
      }
      throw new Error("agent transport failed");
    });
    configureAgent(agent.port);

    const timeout = resultOf(await envelopeOf(await postJson({})));
    const transport = resultOf(await envelopeOf(await postJson({})));
    const thrown = resultOf(await envelopeOf(await postJson({})));
    expect(timeout.unconfirmedReason).toBe("timeout");
    expect(transport.unconfirmedReason).toBe("transport-error");
    expect(thrown.unconfirmedReason).toBe("transport-error");
    expect(timeout.confirmed).toBe(false);
    expect(transport.confirmed).toBe(false);
    expect(thrown.confirmed).toBe(false);
    expect(timeout.report?.marker).toBe("halted");
    expect(transport.report?.marker).toBe("halted");
    expect(thrown.report?.marker).toBe("halted");
  });

  it("keeps a valid but unconfirmed report and names the halt-time mismatch", async () => {
    let mismatch = false;
    const agent = recordingAgent(async (request) => ({
      ok: true,
      payload: validReport(
        mismatch ? "2026-12-31T00:00:01.000Z" : request.haltedAtIso,
      ),
    }));
    configureAgent(agent.port);

    const notConfirmedAgent = recordingAgent(async (request) => ({
      ok: true,
      payload: { ...validReport(request.haltedAtIso), cleanSweeps: 1 },
    }));
    configureAgent(notConfirmedAgent.port);
    const notConfirmed = resultOf(await envelopeOf(await postJson({})));
    expect(notConfirmed.confirmed).toBe(false);
    expect(notConfirmed.unconfirmedReason).toBe("not-confirmed");
    expect(notConfirmed.report?.cleanSweeps).toBe(1);

    configureAgent(agent.port);
    mismatch = true;
    const mismatched = resultOf(await envelopeOf(await postJson({})));
    expect(mismatched.confirmed).toBe(false);
    expect(mismatched.unconfirmedReason).toBe("halted-at-mismatch");
    expect(mismatched.report?.haltedAtIso).toBe("2026-12-31T00:00:01.000Z");
  });

  it("does not confirm after the halt marker is lifted while the stop agent runs", async () => {
    const started = deferred();
    const release = deferred();
    const agent = recordingAgent(async (request) => {
      started.resolve();
      await release.promise;
      return { ok: true, payload: validReport(request.haltedAtIso) };
    });
    configureAgent(agent.port);

    const responsePromise = postJson({});
    await started.promise;

    const marker = new KillallHaltMarkerAdapter({ stateDir: tempDir });
    const lift = await marker.set({
      halted: false,
      nowIso: "2026-12-31T00:00:01.000Z",
    });
    expect(lift.outcome).toBe("changed");

    release.resolve();
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(resultOf(await envelopeOf(response))).toMatchObject({
      confirmed: false,
      unconfirmedReason: "not-confirmed",
    });
    expect((await marker.read()).state).toBe("clear");
  });

  /** Runs one halt and performs `during` while its stop agent call is pending. */
  async function haltWhile(
    during: (haltedAtIso: string) => Promise<void>,
  ): Promise<KillallResponseResult> {
    configureAgent(
      recordingAgent(async (request) => {
        await during(request.haltedAtIso);
        return { ok: true, payload: validReport(request.haltedAtIso) };
      }).port,
    );
    const response = await postJson({});
    expect(response.status).toBe(200);
    return resultOf(await envelopeOf(response));
  }

  async function liftAndHaltAgain(haltedAgainAtIso: string): Promise<void> {
    const marker = new KillallHaltMarkerAdapter({ stateDir: tempDir });
    const lifted = await marker.set({ halted: false, nowIso: haltedAgainAtIso });
    const halted = await marker.set({ halted: true, nowIso: haltedAgainAtIso });
    expect([lifted.outcome, halted.outcome]).toEqual(["changed", "changed"]);
  }

  it("does not confirm a later halt set while the stop agent runs", async () => {
    const result = await haltWhile(() => liftAndHaltAgain("2099-01-01T00:00:00.000Z"));
    expect(result).toMatchObject({ confirmed: false, unconfirmedReason: "not-confirmed" });
  });

  it("does not confirm a later halt that carries the same time", async () => {
    const markerPath = join(tempDir, "killall-halt.json");
    const result = await haltWhile(async (haltedAtIso) => {
      const before = readFileSync(markerPath, "utf8");
      await liftAndHaltAgain(haltedAtIso);
      // Nothing in the stored record tells the two halts apart.
      expect(readFileSync(markerPath, "utf8")).toBe(before);
    });
    expect(result).toMatchObject({ confirmed: false, unconfirmedReason: "not-confirmed" });
  });

  it("does not confirm when the marker is unreadable or gone after the call", async () => {
    const markerPath = join(tempDir, "killall-halt.json");
    const changes: readonly (() => void)[] = [
      () => writeFileSync(markerPath, "not a record"),
      () => rmSync(markerPath),
      () => {
        rmSync(markerPath);
        mkdirSync(markerPath);
      },
    ];
    for (const change of changes) {
      const result = await haltWhile(async () => change());
      expect(result).toMatchObject({ confirmed: false, unconfirmedReason: "not-confirmed" });
      rmSync(markerPath, { recursive: true, force: true });
    }
  });

  it("does not confirm when the train pause is lifted or set again during the call", async () => {
    const pause = new KillallTrainPauseAdapter({ stateDir: tempDir });
    const lifted = await haltWhile(async () => {
      await pause.set({ paused: false, nowIso: "2099-01-01T00:00:00.000Z" });
    });
    expect(lifted).toMatchObject({ confirmed: false, unconfirmedReason: "not-confirmed" });

    const setAgain = await haltWhile(async () => {
      const nowIso = "2099-01-01T00:00:01.000Z";
      await pause.set({ paused: false, nowIso });
      await pause.set({ paused: true, nowIso });
    });
    expect(setAgain).toMatchObject({ confirmed: false, unconfirmedReason: "not-confirmed" });
  });

  it("confirms only the newer halt when a second request meets a replaced one", async () => {
    const started = deferred();
    const release = deferred();
    const agent = recordingAgent(async (request) => {
      if (agent.calls.length === 1) {
        started.resolve();
        await release.promise;
      }
      return { ok: true, payload: validReport(request.haltedAtIso) };
    });
    configureAgent(agent.port);

    const first = postJson({});
    await started.promise;
    await liftAndHaltAgain(agent.calls[0]);
    const during = await postJson({});
    expect(during.status).toBe(409);
    release.resolve();
    expect(resultOf(await envelopeOf(await first)).confirmed).toBe(false);

    const after = resultOf(await envelopeOf(await postJson({})));
    expect(after).toMatchObject({ confirmed: true, unconfirmedReason: null });
    expect(agent.calls).toHaveLength(2);
  });

  it("confirms a halt that a concurrent repeat left unchanged", async () => {
    const result = await haltWhile(async () => {
      const repeat = await new KillallHaltMarkerAdapter({ stateDir: tempDir }).set({
        halted: true,
        nowIso: "2099-01-01T00:00:00.000Z",
      });
      expect(repeat.outcome).toBe("unchanged");
    });
    expect(result).toMatchObject({ confirmed: true, unconfirmedReason: null });
  });

  it("answers a second concurrent killall as busy while the first runs", async () => {
    const started = deferred();
    const release = deferred();
    const agent = recordingAgent(async (request) => {
      started.resolve();
      await release.promise;
      return { ok: true, payload: validReport(request.haltedAtIso) };
    });
    configureAgent(agent.port);

    const first = postJson({});
    await started.promise;
    const second = await postJson({});
    expect(second.status).toBe(409);
    expect(await envelopeOf(second)).toMatchObject({
      code: "BUSY",
      result: { reason: "busy-project" },
    });

    release.resolve();
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(resultOf(await envelopeOf(firstResponse)).confirmed).toBe(true);
  });
});
