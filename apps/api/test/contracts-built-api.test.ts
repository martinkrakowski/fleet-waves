/**
 * The contract suite of `@fleet-waves/contracts` against the built API (apps/api/.output). Each scope
 * is a real token of the web login and the session exchange. A missing build fails here; it never skips.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeApiRoutesContract } from "@fleet-waves/contracts/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const API_ENTRY = fileURLToPath(new URL("../.output/server/index.mjs", import.meta.url));
const BEARER = "b".repeat(40);

let dir = "";
let base = "";
let child: ChildProcess | undefined;
const tokens = new Map<string, string>();

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function post(route: string, headers: Record<string, string>, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${route} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "contracts-built-api-"));
  const tokenFile = path.join(dir, "token");
  await writeFile(tokenFile, BEARER, { mode: 0o600 });
  const port = String(await freePort());
  base = `http://127.0.0.1:${port}`;
  const stateDir = path.join(dir, "state");
  child = spawn(process.execPath, [API_ENTRY], {
    stdio: "ignore",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      HOST: "127.0.0.1",
      NITRO_HOST: "127.0.0.1",
      PORT: port,
      NITRO_PORT: port,
      FLEET_STATE_DIR: stateDir,
      FLEET_API_TOKEN_FILE: tokenFile,
    },
  });
  for (let attempt = 0; ; attempt += 1) {
    if (child.exitCode !== null || attempt === 200) throw new Error("the API process did not answer /health");
    if ((await fetch(`${base}/health`).then((r) => r.status, () => 0)) === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const { code } = JSON.parse(await readFile(path.join(stateDir, "web-login-code.json"), "utf8")) as { code: string };
  const session = await post("/sessions/login", { "x-fleet-session-login": code }, {});
  for (const scope of ["read", "message"]) {
    const minted = await post(
      "/sessions/exchange",
      { "x-fleet-session-exchange": String(session["secret"]) },
      { scopes: [scope] },
    );
    tokens.set(scope, String(minted["token"]));
  }

  await post("/v1/questions", { authorization: `Bearer ${BEARER}` }, {
    questionId: "contract-question",
    askedBy: "agent:contract",
    title: "Go on?",
    body: "A question for the contract suite.",
    options: [
      { id: "yes", label: "Yes", consequence: "It goes on." },
      { id: "no", label: "No", consequence: "It stops." },
    ],
    recommendation: { optionId: "yes", because: "Nothing depends on it." },
    doorKind: "two-way",
  });
}, 60_000);

afterAll(async () => {
  child?.kill("SIGKILL");
  if (dir !== "") await rm(dir, { recursive: true, force: true });
});

describeApiRoutesContract(
  async ({ method, path: route, scope, body }) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens.get(scope) ?? ""}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  },
  { describe, it, expect },
);
