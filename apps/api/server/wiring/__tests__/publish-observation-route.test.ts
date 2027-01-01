import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  configureOperatorComposition,
  createConfiguredOperatorComposition,
} from "../operator/composition.js";
import observationsIndexPost from "../../routes/v1/observations/index.post";

const createdDirs = new Set<string>();

async function makeTempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fleet-publish-observation-route-"));
  createdDirs.add(directory);
  return directory;
}

let apiBaseUrl = "";
let apiServer: Server;

beforeAll(async () => {
  const router = createRouter();
  router.add("/v1/observations", observationsIndexPost, "post");
  const app = createApp();
  app.use(router);
  apiServer = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => {
    apiServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = apiServer.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  apiBaseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  apiServer.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    apiServer.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  await Promise.all(
    [...createdDirs].map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

afterEach(() => {
  configureOperatorComposition(null);
});

async function postObservation(body: unknown): Promise<{ status: number; payload: unknown }> {
  const response = await fetch(`${apiBaseUrl}/v1/observations`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, payload: text.length > 0 ? JSON.parse(text) : null };
}

describe("POST /v1/observations", () => {
  it("an incomplete observation answers a delivery gap and not 501 on a configured runtime", async () => {
    const stateDir = await makeTempDir();
    configureOperatorComposition(createConfiguredOperatorComposition({ stateDir }));

    const response = await postObservation({ observationId: "observation-1" });
    expect(response.status).toBe(200);
    expect(response.payload).toMatchObject({
      code: "OK",
      result: {
        outcome: "delivery-gap",
        observationId: "",
        reason:
          "an observation requires observationId, projectId, eventKind and payloadSummary",
      },
    });
  });

  it("an unconfigured runtime still answers 501", async () => {
    configureOperatorComposition(null);

    const response = await postObservation({ observationId: "observation-1" });
    expect(response.status).toBe(501);
    expect(response.payload).toMatchObject({ code: "NOT_IMPLEMENTED", result: null });
  });
});
