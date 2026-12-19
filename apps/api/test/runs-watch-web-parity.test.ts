import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createApp,
  createRouter,
  eventHandler,
  toNodeListener,
  type EventHandler,
} from "h3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { WatchLaneRunResult } from "@fleet/work-execution";
import { setActiveApiToken } from "../server/wiring/token.js";
import { configurePresentedTokenResolver } from "../server/wiring/presented-token.js";
import {
  configureWorkComposition,
  workComposition,
} from "../server/wiring/work/composition.js";

const VALID_TOKEN = "w".repeat(32);
const RUN_ID = "run-01JB0000000000000000000000";
const EXPECTED_ENVELOPE_KEYS = ["operationId", "code", "result"] as const;
const MAP_WATCH_PATH = new URL(
  "../../web/src/app/conductor/map-watch.ts",
  import.meta.url,
);
const API_WATCH_ROUTE_PATH = new URL(
  "../server/routes/v1/runs/[id]/watch.get.ts",
  import.meta.url,
);

interface OutcomeCase {
  readonly outcome: WatchLaneRunResult["outcome"];
  readonly status: number;
  readonly result: WatchLaneRunResult;
  readonly expectedResultKeys: readonly string[];
}

/** Read one fixed `as const` string array from the web mapper as plain text. */
function readConstArray(source: string, name: string): readonly string[] {
  const pattern = new RegExp(
    `export const ${name} = \\[([^\\]]*)\\] as const;`,
  );
  const match = pattern.exec(source);
  const body = match?.[1];
  if (body === undefined) {
    throw new Error(`map-watch.ts does not declare ${name} as a const array`);
  }
  const values: string[] = [];
  for (const item of body.matchAll(/"([^"]+)"/g)) {
    const value = item[1];
    if (value === undefined) {
      throw new Error(`map-watch.ts has an unreadable ${name} member`);
    }
    values.push(value);
  }
  return values;
}

/** Read the exact reason values accepted by the api route source. */
function readApiReasonValues(
  source: string,
  field: "reason" | "reasonCode",
): readonly string[] {
  const pattern =
    field === "reasonCode"
      ? /result\.reasonCode === "([^"]+)"/g
      : /result\.reason === "([^"]+)"/g;
  const values: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const value = match[1];
    if (value === undefined) {
      throw new Error(`the api watch route has an unreadable ${field} member`);
    }
    values.push(value);
  }
  return values;
}

describe("GET /v1/runs/:id/watch web parity", () => {
  let server: Server;
  let baseUrl: string;
  let watchGet: EventHandler;

  beforeAll(async () => {
    watchGet = (await import("../server/routes/v1/runs/[id]/watch.get.js"))
      .default;
    const app = createApp();
    const router = createRouter();
    router.get(
      "/v1/runs/:id/watch",
      eventHandler((event) => watchGet(event)),
    );
    app.use(router.handler);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  beforeEach(() => {
    setActiveApiToken(VALID_TOKEN);
    configurePresentedTokenResolver(() => ({
      tokenId: "watch-web-parity",
      scopes: ["read"],
    }));
    configureWorkComposition(null);
  });

  afterEach(() => {
    configureWorkComposition(null);
    setActiveApiToken(null);
  });

  it("keeps the envelope and reason key sets in step with the api watch route", async () => {
    const source = readFileSync(MAP_WATCH_PATH, "utf8");
    const envelopeKeys = readConstArray(source, "WATCH_ENVELOPE_KEYS");
    const resultKeys = readConstArray(source, "WATCH_LINE_BUFFER_KEYS");
    const reasonCodes = readConstArray(source, "WATCH_REASON_CODES");
    const reasons = readConstArray(source, "WATCH_REASONS");
    const apiSource = readFileSync(API_WATCH_ROUTE_PATH, "utf8");
    const apiReasonCodes = readApiReasonValues(apiSource, "reasonCode");
    const apiReasons = readApiReasonValues(apiSource, "reason");

    expect([...envelopeKeys].sort()).toEqual(["code", "operationId", "result"]);
    expect([...resultKeys].sort()).toEqual([
      "earliestCursor",
      "eof",
      "exitCode",
      "lines",
      "nextCursor",
      "outcome",
      "reason",
      "reasonCode",
      "redactedCount",
    ]);
    expect(apiReasonCodes.length).toBeGreaterThan(0);
    expect(apiReasons.length).toBeGreaterThan(0);
    expect([...reasonCodes].sort()).toEqual([...apiReasonCodes].sort());
    expect([...reasons].sort()).toEqual([...apiReasons].sort());

    const cases: readonly OutcomeCase[] = [
      {
        outcome: "ok",
        status: 200,
        result: {
          outcome: "ok",
          exitCode: 0,
          lines: ["line"],
          nextCursor: 1,
          eof: false,
          redactedCount: 0,
        },
        expectedResultKeys: [
          "outcome",
          "exitCode",
          "lines",
          "nextCursor",
          "eof",
          "redactedCount",
        ],
      },
      {
        outcome: "refused",
        status: 400,
        result: {
          outcome: "refused",
          exitCode: 1,
          reasonCode: "invalid-cursor",
        },
        expectedResultKeys: ["outcome", "exitCode", "reasonCode"],
      },
      {
        outcome: "not-found",
        status: 404,
        result: { outcome: "not-found", exitCode: 1 },
        expectedResultKeys: ["outcome", "exitCode"],
      },
      {
        outcome: "cursor-expired",
        status: 410,
        result: {
          outcome: "cursor-expired",
          exitCode: 1,
          earliestCursor: 0,
        },
        expectedResultKeys: ["outcome", "exitCode", "earliestCursor"],
      },
      {
        outcome: "unavailable",
        status: 503,
        result: {
          outcome: "unavailable",
          exitCode: 1,
          reason: "unreadable",
        },
        expectedResultKeys: ["outcome", "exitCode", "reason"],
      },
      {
        outcome: "budget-exhausted",
        status: 429,
        result: { outcome: "budget-exhausted", exitCode: 1 },
        expectedResultKeys: ["outcome", "exitCode"],
      },
    ];
    let calls = 0;

    for (const testCase of cases) {
      const composition = workComposition();
      composition.watchLaneRun = {
        watchLaneRun: async () => {
          calls += 1;
          return testCase.result;
        },
        execute: async () => {
          throw new Error("not used");
        },
      };
      configureWorkComposition(composition);

      const response = await fetch(`${baseUrl}/v1/runs/${RUN_ID}/watch`, {
        headers: { authorization: `Bearer ${VALID_TOKEN}` },
      });
      expect(response.status, testCase.outcome).toBe(testCase.status);
      const payload: unknown = await response.json();
      expect(typeof payload, testCase.outcome).toBe("object");
      expect(payload, testCase.outcome).not.toBeNull();
      const envelope = payload as Record<string, unknown>;
      expect(
        Object.keys(envelope).sort(),
        `${testCase.outcome} envelope keys`,
      ).toEqual([...EXPECTED_ENVELOPE_KEYS].sort());
      for (const key of EXPECTED_ENVELOPE_KEYS) {
        expect(
          Object.hasOwn(envelope, key),
          `${testCase.outcome} envelope key ${key}`,
        ).toBe(true);
      }
      for (const key of Object.keys(envelope)) {
        expect(envelopeKeys, `${testCase.outcome} envelope key ${key}`).toContain(key);
      }

      const result = envelope.result;
      expect(typeof result, testCase.outcome).toBe("object");
      expect(result, testCase.outcome).not.toBeNull();
      const resultRecord = result as Record<string, unknown>;
      expect(
        Object.keys(resultRecord).sort(),
        `${testCase.outcome} result keys`,
      ).toEqual([...testCase.expectedResultKeys].sort());
      for (const key of testCase.expectedResultKeys) {
        expect(
          Object.hasOwn(resultRecord, key),
          `${testCase.outcome} result key ${key}`,
        ).toBe(true);
      }
      for (const key of Object.keys(resultRecord)) {
        expect(resultKeys, `${testCase.outcome} result key ${key}`).toContain(key);
      }
      if (Object.hasOwn(resultRecord, "reason")) {
        expect(typeof resultRecord.reason).toBe("string");
        expect(reasons, `${testCase.outcome} reason`).toContain(resultRecord.reason);
      }
      if (Object.hasOwn(resultRecord, "reasonCode")) {
        expect(typeof resultRecord.reasonCode).toBe("string");
        expect(reasonCodes, `${testCase.outcome} reasonCode`).toContain(
          resultRecord.reasonCode,
        );
      }
    }

    expect(calls).toBe(cases.length);
  });
});
