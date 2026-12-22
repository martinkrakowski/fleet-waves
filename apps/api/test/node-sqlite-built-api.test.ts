/**
 * The built API (apps/api/.output) and Node's SQLite module: the server does not load it at its
 * start, a later load can write and read a real file, and its experimental warning stays out of
 * stderr while another one is printed. A missing build fails here; it never skips.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const API_ENTRY = path.join(ROOT, "apps/api/.output/server/index.mjs");
const OTHER_WARNING = "Another feature is experimental";
const LIMIT_MS = 20_000;

// Answers one message with a file path: whether SQLite was loaded before, the row read back, and
// whether it is loaded after. Then it emits another experimental warning.
const PRELOAD = `
const named = () => process.moduleLoadList.some((entry) => /sqlite/i.test(entry));
process.on("message", (message) => {
  const before = named();
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(message.file);
  db.exec("CREATE TABLE entry (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  db.prepare("INSERT INTO entry (id, body) VALUES (?, ?)").run(1, "first");
  const row = { ...db.prepare("SELECT id, body FROM entry").get() };
  db.close();
  process.send({ before, row, after: named() });
  process.emitWarning("${OTHER_WARNING}", "ExperimentalWarning");
});
`;

interface Answer {
  readonly before: boolean;
  readonly row: unknown;
  readonly after: boolean;
}

interface Session {
  readonly answer: Answer;
  readonly stderr: string;
  readonly healthStatus: number;
}

let dir = "";
const children: ChildProcess[] = [];

beforeAll(() => {
  if (!existsSync(API_ENTRY)) throw new Error(`build output missing: ${API_ENTRY}`);
});

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function within<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${what} within ${LIMIT_MS} ms`)), LIMIT_MS);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function waitForHealth(child: ChildProcess, base: string): Promise<number> {
  for (let i = 0; i < LIMIT_MS / 100; i += 1) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("the API process exited before it answered");
    const status = await fetch(`${base}/health`).then((r) => r.status, () => 0);
    if (status !== 0) return status;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the API process did not answer /health");
}

async function runSession(): Promise<Session> {
  dir = await mkdtemp(path.join(tmpdir(), "node-sqlite-built-api-"));
  const preload = path.join(dir, "preload.mjs");
  await writeFile(preload, PRELOAD);
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, API_ENTRY], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { PATH: process.env["PATH"] ?? "", HOST: "127.0.0.1", NITRO_HOST: "127.0.0.1", PORT: String(port), NITRO_PORT: String(port) },
  });
  children.push(child);
  let stderr = "";
  const warned = new Promise<void>((resolve) => {
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.includes(OTHER_WARNING)) resolve();
    });
  });
  const exited = new Promise<never>((_, reject) => child.once("exit", () => reject(new Error("the API process exited"))));
  const healthStatus = await waitForHealth(child, `http://127.0.0.1:${port}`);
  const answered = new Promise<Answer>((resolve) => child.once("message", (m) => resolve(m as Answer)));
  child.send({ file: path.join(dir, "state.db") });
  const answer = await within(Promise.race([answered, exited]), "answer");
  await within(Promise.race([warned, exited]), "second warning");
  return { answer, stderr, healthStatus };
}

describe("the built API and the SQLite module", () => {
  it("the built API writes and reads a real SQLite file", async () => {
    const { answer, healthStatus } = await runSession();
    expect(healthStatus).toBe(200);
    expect(answer.row).toEqual({ id: 1, body: "first" });
  }, 60_000);

  it("the built API prints another experimental warning but not the one about SQLite", async () => {
    const { stderr } = await runSession();
    expect(stderr).toContain(`ExperimentalWarning: ${OTHER_WARNING}`);
    expect(stderr).not.toContain("SQLite");
  }, 60_000);

  it("the built API does not load SQLite at its start", async () => {
    const { answer } = await runSession();
    // `after` proves that the check sees a load at all.
    expect(answer).toMatchObject({ before: false, after: true });
  }, 60_000);
});
