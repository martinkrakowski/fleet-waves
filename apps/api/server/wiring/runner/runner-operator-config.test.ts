import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, readdirSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureJobTokenVerifierPort, getJobTokenVerifierPort, getRunnerCredentialPort, configureRunnerCredentialPort } from "./runner-credentials.js";
import { getLeaseStore, resetLeaseStore, type LeaseSpec, type LeaseStore } from "./runner-leases.js";
import { configureTrustedTlsProxies, getTrustedTlsProxies, isRunnerTransportAllowed } from "./runner-limits.js";
import {
  RUNNER_CLIENT_DIGEST_FILE_ENV,
  RUNNER_DIGEST_FILE_ENV,
  RUNNER_DURABLE_OUTCOMES_ENV,
  RUNNER_OWNER_FILE_NAME,
  RUNNER_TRUSTED_PROXIES_ENV,
  configureRunnerFromEnv,
  parseTrustedTlsProxies,
  refuseListedApiToken,
  runnerMemoryNotice,
} from "./runner-operator-config.js";

const PROXIES = RUNNER_TRUSTED_PROXIES_ENV;
const DIGEST = RUNNER_DIGEST_FILE_ENV;
const CLIENTS = RUNNER_CLIENT_DIGEST_FILE_ENV;
const DURABLE = RUNNER_DURABLE_OUTCOMES_ENV;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-opcfg-"));
});
afterEach(async () => {
  for (const child of apis.splice(0)) await killApi(child);
  configureRunnerFromEnv({});
  configureTrustedTlsProxies(null);
  configureRunnerCredentialPort(null);
  resetLeaseStore();
  rmSync(dir, { recursive: true, force: true });
});

// The built API as a second real process. Its command line names the test's own directory, and it is only signalled
// through the handle of its own start, while it still runs under that name.
const API_ENTRY = fileURLToPath(new URL("../../../.output/server/index.mjs", import.meta.url));
const API_LIMIT_MS = 30_000;
const apis: ChildProcess[] = [];
interface Api {
  readonly child: ChildProcess;
  readonly port: number;
  /** Whether this very process reported that it listens on its port. */
  readonly listening: () => boolean;
  readonly stderr: () => string;
  readonly stderrDone: Promise<void>;
}
async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}
const API_BIND_ATTEMPTS = 5;
function spawnApiOnPort(env: Record<string, string>, port: number): Api {
  if (!existsSync(API_ENTRY)) throw new Error(`build output missing: ${API_ENTRY}`);
  const child = spawn(process.execPath, [API_ENTRY, dir], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", HOST: "127.0.0.1", NITRO_HOST: "127.0.0.1", PORT: String(port), NITRO_PORT: String(port), ...env },
  });
  apis.push(child);
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  let stderr = "";
  const stderrDone = new Promise<void>((resolve) => {
    if (!child.stderr) {
      resolve();
      return;
    }
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stderr.once("close", () => resolve());
  });
  const listening = (): boolean => stdout.includes(`Listening on http://127.0.0.1:${port}\n`);
  return { child, port, listening, stderr: () => stderr, stderrDone };
}
const ended = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;
type ServingOutcome = { readonly served: true; readonly api: Api } | { readonly served: false; readonly stderr: string };
// A health answer alone does not say who gave it: another server may have taken the port first. The API reports that it
// listens only after its startup configuration, so from then on it holds its state directory and its port.
async function waitUntilServed(api: Api): Promise<ServingOutcome> {
  const deadline = Date.now() + API_LIMIT_MS;
  while (Date.now() < deadline) {
    if (ended(api.child)) {
      await api.stderrDone;
      return { served: false, stderr: api.stderr() };
    }
    const status = api.listening() ? await fetch(`http://127.0.0.1:${api.port}/health`).then((answer) => answer.status, () => 0) : 0;
    if (status === 200) {
      return { served: true, api };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the API did not serve in time");
}
async function startServingApi(env: Record<string, string>, pickPort: () => Promise<number> = freePort): Promise<Api> {
  let lastStderr = "";
  for (let attempt = 0; attempt < API_BIND_ATTEMPTS; attempt += 1) {
    const api = spawnApiOnPort(env, await pickPort());
    const outcome = await waitUntilServed(api);
    if (outcome.served) {
      return outcome.api;
    }
    lastStderr = outcome.stderr;
    if (!outcome.stderr.includes("EADDRINUSE")) {
      throw new Error(`the API ended before it served: ${outcome.stderr}`);
    }
  }
  throw new Error(`the API could not bind a port after ${API_BIND_ATTEMPTS} attempts: ${lastStderr}`);
}
async function runApiUntilExit(
  env: Record<string, string>,
  pickPort: () => Promise<number> = freePort,
): Promise<{ readonly code: number | null; readonly stderr: string }> {
  let lastStderr = "";
  for (let attempt = 0; attempt < API_BIND_ATTEMPTS; attempt += 1) {
    const api = spawnApiOnPort(env, await pickPort());
    const code = await apiExit(api);
    const stderr = api.stderr();
    if (!stderr.includes("EADDRINUSE")) {
      return { code, stderr };
    }
    lastStderr = stderr;
  }
  throw new Error(`the API could not bind a port after ${API_BIND_ATTEMPTS} attempts: ${lastStderr}`);
}
async function apiExit(api: Api): Promise<number | null> {
  if (!ended(api.child)) await once(api.child, "close", { signal: AbortSignal.timeout(API_LIMIT_MS) });
  return api.child.exitCode;
}
async function killApi(child: ChildProcess): Promise<void> {
  if (ended(child)) return;
  if (!readFileSync(`/proc/${child.pid}/cmdline`, "utf8").includes(dir)) throw new Error("not the process of this test");
  const gone = once(child, "exit");
  child.kill("SIGKILL");
  await gone;
}
const token = (): string => randomBytes(32).toString("base64url");
const putDigest = (content: string, mode = 0o600): string => {
  const file = join(dir, "digests");
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  return file;
};

describe("parseTrustedTlsProxies", () => {
  it("treats absent, empty and whitespace-only as no proxies", () => {
    for (const raw of [undefined, "", "   ", "\t "]) {
      expect(parseTrustedTlsProxies(raw)).toEqual({ ok: true, addresses: null });
    }
  });
  it("accepts exact socket spellings", () => {
    const raw = "10.0.0.5,2001:db8::1,::1,::ffff:10.0.0.5,::2,2001:db8::1:2";
    expect(parseTrustedTlsProxies(raw)).toEqual({ ok: true, addresses: raw.split(",") });
  });
  it("refuses every other spelling or shape", () => {
    const bad = [
      "10.0.0.5,", ",10.0.0.5", "10.0.0.5,,10.0.0.6", " 10.0.0.5", "10.0.0.5 ,10.0.0.6", "10.0.0.5, 10.0.0.6",
      "proxy.example", "10.0.0.0/8", "0.0.0.0", "::", "0:0:0:0:0:0:0:0", "010.0.0.5", "10.0.0.5,10.0.0.5",
      "2001:DB8::1", "2001:0db8::1", "2001:db8:0:0:0:0:0:1", "::ffff:a00:5", "::FFFF:10.0.0.5", "fe80::1%eth0",
      "[::1]", "10.0.0.5:443", "1.2.3", "\"10.0.0.5\"", "10.0.0.5\n10.0.0.6", "0::1", "::0.0.0.2", "fe80::1", "fe80::1:2", "febf::1", "1:0:0:2:0:0:0:3",
      Array.from({ length: 33 }, (_, i) => `10.0.0.${i + 1}`).join(","),
      `${"1".repeat(2049)}`,
    ];
    for (const raw of bad) {
      expect(parseTrustedTlsProxies(raw), raw).toEqual({ ok: false });
    }
  });
  it("accepts exactly 32 entries", () => {
    const raw = Array.from({ length: 32 }, (_, i) => `10.0.0.${i + 1}`).join(",");
    expect(parseTrustedTlsProxies(raw).ok).toBe(true);
  });
  it("an accepted spelling equals a real loopback socket's remoteAddress", async () => {
    for (const [host, spelling] of [["127.0.0.1", "127.0.0.1"], ["::1", "::1"]] as const) {
      const seen = await new Promise<string | undefined>((resolve) => {
        const server = createServer((socket) => {
          resolve(socket.remoteAddress);
          socket.destroy();
          server.close();
        });
        server.on("error", () => resolve(undefined));
        server.listen(0, host, () => {
          const port = (server.address() as { port: number }).port;
          connect(port, host).on("error", () => undefined);
        });
      });
      if (host === "127.0.0.1") {
        expect(seen).toBeDefined();
      }
      if (seen === undefined) {
        continue; // host without an IPv6 loopback
      }
      expect(seen).toBe(spelling);
      expect(parseTrustedTlsProxies(seen)).toEqual({ ok: true, addresses: [spelling] });
    }
  });
});

describe("configureRunnerFromEnv", () => {
  it("clears all state when nothing is set", () => {
    configureTrustedTlsProxies(["10.0.0.9"]);
    expect(configureRunnerFromEnv({})).toEqual({ ok: true });
    expect(getTrustedTlsProxies()).toEqual([]);
    expect(getRunnerCredentialPort()).toBeNull();
    expect(getJobTokenVerifierPort()).toBeNull();
  });
  it("configures proxies; a v4 entry does not trust the mapped peer, and transport follows", () => {
    expect(configureRunnerFromEnv({ [PROXIES]: "10.0.0.5" })).toEqual({ ok: true });
    expect(getTrustedTlsProxies()).toEqual(["10.0.0.5"]);
    const ev = (peer: string) => ({
      node: { req: { socket: { remoteAddress: peer }, headers: { "x-forwarded-proto": "https" } } },
    });
    const remote = { FLEET_API_ALLOW_REMOTE: "1" };
    expect(isRunnerTransportAllowed(ev("10.0.0.5"), remote).ok).toBe(true);
    expect(isRunnerTransportAllowed(ev("::ffff:10.0.0.5"), remote).ok).toBe(false);
    configureRunnerFromEnv({});
    expect(isRunnerTransportAllowed(ev("10.0.0.5"), remote).ok).toBe(false);
  });
  it("a refusal resets earlier state and never echoes the value", () => {
    configureTrustedTlsProxies(["10.0.0.9"]);
    const result = configureRunnerFromEnv({ [PROXIES]: "10.0.0.5,not-an-address-SENTINEL" });
    expect(result).toEqual({ ok: false, reason: `invalid ${PROXIES}` });
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
    expect(getTrustedTlsProxies()).toEqual([]);
    expect(getRunnerCredentialPort()).toBeNull();
  });
  it("a refusal also clears a previously configured job-token verifier", () => {
    configureJobTokenVerifierPort({ verify: () => ({ ok: true }) });
    expect(configureRunnerFromEnv({ [PROXIES]: "bad" }).ok).toBe(false);
    expect(getJobTokenVerifierPort()).toBeNull();
  });
  it("wires the digest file port and the verifier: known token passes, unknown refused", () => {
    const known = token();
    const file = putDigest(`runner-1 host-1 ${createHash("sha256").update(known).digest("hex")}\n`);
    expect(configureRunnerFromEnv({ [DIGEST]: file })).toEqual({ ok: true });
    const port = getRunnerCredentialPort();
    expect(port?.authenticate(known)).toEqual({ ok: true, identity: { runnerId: "runner-1", hostScope: "host-1" } });
    expect(port?.authenticate(token())).toEqual({ ok: false, reason: "unknown" });
    expect(getJobTokenVerifierPort()).not.toBeNull();
  });
  it("empty digest setting means unconfigured", () => {
    expect(configureRunnerFromEnv({ [DIGEST]: "" })).toEqual({ ok: true });
    expect(getRunnerCredentialPort()).toBeNull();
  });
  it("refuses bad digest paths and files, with text that excludes the path", () => {
    const good = putDigest(`runner-1 host-1 ${"a".repeat(64)}\n`);
    const link = join(dir, "link");
    symlinkSync(good, link);
    const loose = join(dir, "loose");
    writeFileSync(loose, "", { mode: 0o644 });
    chmodSync(loose, 0o644);
    const malformed = join(dir, "malformed");
    writeFileSync(malformed, "not a record\n", { mode: 0o600 });
    chmodSync(malformed, 0o600);
    mkdirSync(join(dir, "sub"));
    const cases = [
      "   ", ` ${good}`, `${good} `, `${good}\n`, "relative/digests", join(dir, "missing"), link, loose, malformed,
      join(dir, "sub"), `/${"x".repeat(1100)}`, `${good}\u0000`,
    ];
    for (const path of cases) {
      const result = configureRunnerFromEnv({ [DIGEST]: path });
      expect(result, JSON.stringify(path)).toEqual({ ok: false, reason: `invalid ${DIGEST}` });
      expect(JSON.stringify(result)).not.toContain(dir);
      expect(getRunnerCredentialPort()).toBeNull();
    }
  });
  it("hands the identical path string to the adapter (no resolve or normalize)", () => {
    const known = token();
    const file = putDigest(`runner-1 host-1 ${createHash("sha256").update(known).digest("hex")}\n`);
    const dotted = `${dir}/./digests`;
    expect(configureRunnerFromEnv({ [DIGEST]: dotted })).toEqual({ ok: true });
    expect(getRunnerCredentialPort()?.authenticate(known).ok).toBe(true);
    rmSync(file);
    expect(getRunnerCredentialPort()?.authenticate(known)).toEqual({ ok: false, reason: "unavailable" });
  });

  const makeState = (): string => {
    const state = join(dir, "state");
    mkdirSync(state);
    chmodSync(state, 0o700);
    return state;
  };
  const digest = (): string => putDigest(`runner-1 host-1 ${"a".repeat(64)}\n`);

  // Hostile input at this boundary settles with a typed result, never a named error:
  // - Bounded bytes: the whole value is compared with "1"; any longer text is off (typed result).
  // - Schema validation: an absent variable is off; null, wrong types and text other than "1" are off (typed result).
  // - Exact keys: only the named variables are read (typed result).
  // - Reserved keys: __proto__, constructor and prototype are never used as keys (typed result).
  // - Array-like object where text or an array is declared: cannot come from the environment, off (typed result).
  it("refuses to start with the switch on and no absolute state directory", () => {
    const file = digest();
    for (const stateDir of [undefined, "", "   ", "relative", "state/relative"]) {
      const env: Record<string, string | undefined> = { [DIGEST]: file, [DURABLE]: "1" };
      if (stateDir !== undefined) {
        env.FLEET_STATE_DIR = stateDir;
      }
      expect(configureRunnerFromEnv(env), JSON.stringify(stateDir)).toEqual({ ok: false, reason: `invalid ${DURABLE}` });
      expect(getLeaseStore().durable).toBe(false);
      expect(getRunnerCredentialPort()).toBeNull();
    }
  });
  it("refuses to start with the switch on and no digest file", () => {
    const state = makeState();
    for (const digestFile of [undefined, ""]) {
      const env: Record<string, string | undefined> = { FLEET_STATE_DIR: state, [DURABLE]: "1" };
      if (digestFile !== undefined) {
        env[DIGEST] = digestFile;
      }
      expect(configureRunnerFromEnv(env), JSON.stringify(digestFile)).toEqual({ ok: false, reason: `invalid ${DURABLE}` });
      expect(getLeaseStore().durable).toBe(false);
      expect(getRunnerCredentialPort()).toBeNull();
    }
  });
  it("keeps the earlier refusals and their order when the switch is on", () => {
    const file = digest();
    expect(configureRunnerFromEnv({ [PROXIES]: "bad", [DIGEST]: file, [DURABLE]: "1" })).toEqual({ ok: false, reason: `invalid ${PROXIES}` });
    expect(configureRunnerFromEnv({ [DIGEST]: join(dir, "missing"), [DURABLE]: "1" })).toEqual({ ok: false, reason: `invalid ${DIGEST}` });
    expect(configureRunnerFromEnv({ [DIGEST]: file, [CLIENTS]: join(dir, "missing"), [DURABLE]: "1" })).toEqual({ ok: false, reason: `invalid ${CLIENTS}` });
  });
  it("refuses to start when others can use the runner-state folder", () => {
    const state = makeState();
    const memoryDir = join(state, "runner-state");
    mkdirSync(memoryDir, { mode: 0o777 });
    chmodSync(memoryDir, 0o777);
    expect(configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({
      ok: false,
      reason: `invalid ${DURABLE}`,
    });
    expect(getLeaseStore().durable).toBe(false);
    expect(getRunnerCredentialPort()).toBeNull();
  });
  it("refuses to start when the state directory is read-only and has no runner-state folder", () => {
    const state = makeState();
    const file = digest();
    chmodSync(state, 0o500);
    try {
      expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({
        ok: false,
        reason: `invalid ${DURABLE}`,
      });
      expect(getLeaseStore().durable).toBe(false);
      expect(getRunnerCredentialPort()).toBeNull();
      expect(existsSync(join(state, "runner-state"))).toBe(false);
    } finally {
      chmodSync(state, 0o700);
    }
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(getLeaseStore().durable).toBe(true);
  });
  it("names only the setting when the memory cannot be used", () => {
    const state = join(dir, "SENTINEL-state");
    mkdirSync(state);
    const memoryDir = join(state, "runner-state");
    mkdirSync(memoryDir, { mode: 0o777 });
    chmodSync(memoryDir, 0o777);
    const result = configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" });
    expect(result).toEqual({ ok: false, reason: `invalid ${DURABLE}` });
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
    expect(JSON.stringify(result)).not.toContain(dir);
  });
  it("reads and writes no file and keeps the store while the switch is off", () => {
    const state = makeState();
    const memoryDir = join(state, "runner-state");
    mkdirSync(memoryDir, { mode: 0o700 });
    chmodSync(memoryDir, 0o700);
    writeFileSync(join(memoryDir, "memory.json"), "not a memory\n", { mode: 0o600 });
    chmodSync(join(memoryDir, "memory.json"), 0o600);
    const env = { [PROXIES]: "10.0.0.5", [DIGEST]: digest(), FLEET_STATE_DIR: state };
    const looksOf = (path: string): unknown => {
      const { mode, mtimeMs, ctimeMs, ino } = statSync(path);
      return { mode, mtimeMs, ctimeMs, ino };
    };
    const tree = (): unknown => ({
      state: [looksOf(state), readdirSync(state)],
      folder: [looksOf(memoryDir), readdirSync(memoryDir)],
      memory: [looksOf(join(memoryDir, "memory.json")), readFileSync(join(memoryDir, "memory.json"), "utf8")],
    });
    const untouched = tree();
    const before = getLeaseStore();
    for (const off of [undefined, "", "0"]) {
      expect(configureRunnerFromEnv({ ...env, [DURABLE]: off })).toEqual({ ok: true });
      expect(getTrustedTlsProxies()).toEqual(["10.0.0.5"]);
      expect(getLeaseStore()).toBe(before);
      expect(getLeaseStore().durable).toBe(false);
      expect(tree()).toEqual(untouched);
    }
    // Loose rights are never even looked at while off.
    chmodSync(memoryDir, 0o777);
    chmodSync(state, 0o777);
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    chmodSync(memoryDir, 0o700);
    chmodSync(state, 0o700);
    // The same setting switched on does touch these files, so the comparison above can tell.
    expect(configureRunnerFromEnv({ ...env, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(getLeaseStore()).not.toBe(before);
    const names = readdirSync(memoryDir);
    expect(names).toContain(RUNNER_OWNER_FILE_NAME);
    expect(names).toContain("memory.json");
  });
  it("is on only for exactly 1", () => {
    const state = makeState();
    const file = digest();
    const off = getLeaseStore();
    for (const value of [undefined, "", "0", "true", "yes", " 1", "1 ", "01", "1\n", "11", "1".repeat(1024)]) {
      const env: Record<string, string | undefined> = { [DIGEST]: file, FLEET_STATE_DIR: state };
      if (value !== undefined) {
        env[DURABLE] = value;
      }
      expect(configureRunnerFromEnv(env), JSON.stringify(value)).toEqual({ ok: true });
      expect(getLeaseStore(), JSON.stringify(value)).toBe(off);
      expect(getLeaseStore().durable).toBe(false);
    }
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(getLeaseStore()).not.toBe(off);
    expect(getLeaseStore().durable).toBe(true);
    getLeaseStore().clear();
    expect(existsSync(join(state, "runner-state", "memory.json"))).toBe(true);
  });
  it("goes back to a store without a memory when the switch is off again", () => {
    const state = makeState();
    const known = token();
    const file = putDigest(`runner-1 host-1 ${createHash("sha256").update(known).digest("hex")}\n`);
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    const durable = getLeaseStore();
    expect(durable.durable).toBe(true);
    durable.clear();
    const memoryFile = join(state, "runner-state", "memory.json");
    expect(existsSync(memoryFile)).toBe(true);
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state })).toEqual({ ok: true });
    expect(getLeaseStore()).not.toBe(durable);
    expect(getLeaseStore().durable).toBe(false);
    const before = readFileSync(memoryFile, "utf8");
    getLeaseStore().clear();
    expect(readFileSync(memoryFile, "utf8")).toBe(before);
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(getLeaseStore().durable).toBe(true);
    expect(refuseListedApiToken({ [DIGEST]: file }, known)).toEqual({ ok: false, reason: `invalid ${DIGEST}` });
    expect(getLeaseStore().durable).toBe(false);
  });
  it("treats null, wrong types and array-like values as off with a typed result", () => {
    const state = makeState();
    const file = digest();
    const before = getLeaseStore();
    const hostile: unknown[] = [null, 1, {}, { length: 1, 0: "1" }, ["1"], { toString: () => "1" }];
    for (const value of hostile) {
      const env = { [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: value } as unknown as Record<string, string | undefined>;
      expect(configureRunnerFromEnv(env), JSON.stringify(value)).toEqual({ ok: true });
      expect(getLeaseStore(), JSON.stringify(value)).toBe(before);
    }
    for (const value of [null, 1, { length: 0 }, ["state"]]) {
      const env = { [DIGEST]: file, FLEET_STATE_DIR: value, [DURABLE]: "1" } as unknown as Record<string, string | undefined>;
      expect(configureRunnerFromEnv(env), JSON.stringify(value)).toEqual({ ok: false, reason: `invalid ${DURABLE}` });
      expect(getLeaseStore().durable).toBe(false);
    }
  });
  const RUNNER = { runnerId: "runner-1", hostScope: "host-1" };
  const REFUSED = { ok: false, reason: `invalid ${DURABLE}` };
  const STALE = { ok: false, reason: "stale-epoch" };
  const lease = (jobId: string): LeaseSpec => ({ jobId, leaseId: `lease-${jobId}`, epoch: 1, ttlMs: 60_000, trailing: [] });
  const grant = (store: LeaseStore, jobId: string): void => {
    expect(store.enqueue(RUNNER, lease(jobId))).toEqual({ ok: true });
    expect(store.take(RUNNER)?.map((frame) => frame.type)).toContain("lease.grant");
  };
  const memoryFile = (state: string): string => join(state, "runner-state", "memory.json");

  it("refuses a second process on the state directory and loses no grant of the first", async () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    grant(getLeaseStore(), "job-1");
    const saved = readFileSync(memoryFile(env.FLEET_STATE_DIR), "utf8");
    const second = await runApiUntilExit(env);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain(`refusing to start: invalid ${DURABLE}`);
    expect(readFileSync(memoryFile(env.FLEET_STATE_DIR), "utf8")).toBe(saved);
    grant(getLeaseStore(), "job-2");
    // After a restart neither job can be granted again.
    expect(configureRunnerFromEnv({})).toEqual({ ok: true });
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    expect(getLeaseStore().enqueue(RUNNER, lease("job-1"))).toEqual(STALE);
    expect(getLeaseStore().enqueue(RUNNER, lease("job-2"))).toEqual(STALE);
  }, 90_000);
  it("leaves the state directory to a living process and takes it at once after that process was killed", async () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    grant(getLeaseStore(), "job-1");
    expect(configureRunnerFromEnv({})).toEqual({ ok: true });
    const owner = await startServingApi(env);
    // A damaged file stays where it is while the other process lives.
    const saved = readFileSync(memoryFile(env.FLEET_STATE_DIR), "utf8");
    writeFileSync(memoryFile(env.FLEET_STATE_DIR), "damaged");
    expect(configureRunnerFromEnv(env)).toEqual(REFUSED);
    expect(getLeaseStore().durable).toBe(false);
    expect(readFileSync(memoryFile(env.FLEET_STATE_DIR), "utf8")).toBe("damaged");
    writeFileSync(memoryFile(env.FLEET_STATE_DIR), saved);
    await killApi(owner.child);
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    expect(getLeaseStore().enqueue(RUNNER, lease("job-1"))).toEqual(STALE);
  }, 90_000);
  it("retries starting the API on a fresh port when the chosen port is already in use and stops after the attempt cap", async () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    // A real TCP blocker on a port of its own: every incoming socket is closed at once, so /health never answers 200.
    const blocker = createServer((socket) => socket.destroy());
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const busyPort = (blocker.address() as AddressInfo).port;
    try {
      let usedBusy = false;
      const busyOnce = async (): Promise<number> => {
        if (!usedBusy) {
          usedBusy = true;
          return busyPort;
        }
        return freePort();
      };
      const api = await startServingApi(env, busyOnce);
      expect(api.port).not.toBe(busyPort);
      await killApi(api.child);

      let attempts = 0;
      const alwaysBusy = async (): Promise<number> => {
        attempts += 1;
        return busyPort;
      };
      await expect(startServingApi(env, alwaysBusy)).rejects.toThrow("EADDRINUSE");
      expect(attempts).toBe(API_BIND_ATTEMPTS);
      attempts = 0;
      await expect(runApiUntilExit(env, alwaysBusy)).rejects.toThrow("EADDRINUSE");
      expect(attempts).toBe(API_BIND_ATTEMPTS);
    } finally {
      blocker.close();
    }
  }, 120_000);
  it("does not take the health answer of another server on the chosen port for the started API", async () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    const other = createHttpServer((_request, response) => response.end("up"));
    other.listen(0, "127.0.0.1");
    await once(other, "listening");
    const otherPort = (other.address() as AddressInfo).port;
    try {
      const ports = [otherPort];
      const api = await startServingApi(env, async () => ports.shift() ?? freePort());
      expect(configureRunnerFromEnv(env)).toEqual(REFUSED);
      expect(api.port).not.toBe(otherPort);
      expect(ended(api.child)).toBe(false);
    } finally {
      other.closeAllConnections();
      other.close();
    }
  }, 90_000);
  it("starts with a damaged memory file, sets it aside and accepts no job for the time being", () => {
    const state = makeState();
    mkdirSync(join(state, "runner-state"), { mode: 0o700 });
    writeFileSync(memoryFile(state), "{not json", { mode: 0o600 });
    expect(configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(getLeaseStore().durable).toBe(true);
    expect(getLeaseStore().recovered).toBe(true);
    expect(getLeaseStore().enqueue(RUNNER, lease("job-1")).ok).toBe(false);
    const aside = readdirSync(join(state, "runner-state")).filter((name) => name.startsWith("memory.json.unreadable-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(state, "runner-state", aside[0]!), "utf8")).toBe("{not json");
  });
  it("refuses to start when the state directory does not exist and does not create it", () => {
    const missing = join(dir, "missing", "state");
    expect(configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: missing, [DURABLE]: "1" })).toEqual(REFUSED);
    expect(existsSync(join(dir, "missing"))).toBe(false);
  });
  it("does not take a deleted memory file for an empty one, also when no job was granted before", () => {
    for (const jobs of [["job-1"], []]) {
      const state = join(dir, `state-${jobs.length}`);
      mkdirSync(state, { mode: 0o700 });
      const env = { [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" };
      expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
      expect(getLeaseStore().recovered).toBe(false);
      expect(runnerMemoryNotice()).toBeNull();
      for (const job of jobs) grant(getLeaseStore(), job);
      // A restart with the file in place is no loss.
      expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
      expect(getLeaseStore().recovered).toBe(false);
      rmSync(memoryFile(state));
      expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
      expect(getLeaseStore().enqueue(RUNNER, lease("job-1"))).toEqual({ ok: false, reason: "recovering" });
      expect(runnerMemoryNotice()).toContain("unreadable or missing");
      expect(runnerMemoryNotice()).not.toContain(dir);
      // The next start finds the new file and does not count the loss again.
      const signs = (): string[] => readdirSync(join(state, "runner-state")).filter((name) => name.startsWith("memory.json.unreadable-"));
      expect(signs()).toHaveLength(1);
      expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
      expect(getLeaseStore().recovered).toBe(true);
      expect(signs()).toHaveLength(1);
    }
  });
  it("gives the state directory back when the memory file cannot be read", () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    grant(getLeaseStore(), "job-1");
    chmodSync(memoryFile(env.FLEET_STATE_DIR), 0o000);
    expect(configureRunnerFromEnv(env)).toEqual(REFUSED);
    chmodSync(memoryFile(env.FLEET_STATE_DIR), 0o600);
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    expect(getLeaseStore().enqueue(RUNNER, lease("job-1"))).toEqual(STALE);
  });
  it("lets a store save nothing more once its state directory was given back", () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    const old = getLeaseStore();
    grant(old, "job-1");
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    const saved = readFileSync(memoryFile(env.FLEET_STATE_DIR), "utf8");
    old.clear();
    expect(readFileSync(memoryFile(env.FLEET_STATE_DIR), "utf8")).toBe(saved);
  });
  it("refuses to start when the state directory is writable for group or others", () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    for (const mode of [0o770, 0o720, 0o702, 0o777, 0o1777]) {
      chmodSync(env.FLEET_STATE_DIR, mode);
      expect(configureRunnerFromEnv(env), mode.toString(8)).toEqual(REFUSED);
      expect(readdirSync(env.FLEET_STATE_DIR), mode.toString(8)).toEqual([]);
    }
    chmodSync(env.FLEET_STATE_DIR, 0o755);
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
  });
  it("refuses to start when the runner-state folder is read-only", () => {
    const env = { [DIGEST]: digest(), FLEET_STATE_DIR: makeState(), [DURABLE]: "1" };
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    const folder = join(env.FLEET_STATE_DIR, "runner-state");
    chmodSync(folder, 0o500);
    try {
      expect(configureRunnerFromEnv(env)).toEqual(REFUSED);
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
  });
  it("reads only the named variables and never uses reserved keys as settings", () => {
    const state = makeState();
    const file = digest();
    const polluted = JSON.parse(`{"__proto__":{"${DURABLE}":"1"},"constructor":{"${DURABLE}":"1"},"prototype":{"${DURABLE}":"1"}}`) as Record<string, unknown>;
    const env = {
      ...polluted,
      [DIGEST]: file,
      FLEET_STATE_DIR: state,
      FLEET_RUNNER_DURABLE_OUTCOMES_EXTRA: "1",
      FLEET_RUNNER_DURABLE_OUTCOMES_UNUSED: "SENTINEL",
    } as unknown as Record<string, string | undefined>;
    const before = getLeaseStore();
    expect(configureRunnerFromEnv(env)).toEqual({ ok: true });
    expect(getLeaseStore()).toBe(before);
    expect(({} as Record<string, unknown>)[DURABLE]).toBeUndefined();
  });
});

describe("runner settings stay out of every subprocess allow-list", () => {
  it("names neither setting in any allow-list source", () => {
    const root = fileURLToPath(new URL("../../../../../", import.meta.url));
    const sources = [
      "packages/work-execution/src/infrastructure/adapters/ExecutionRunnerAdapter.adapter.ts",
      "packages/work-execution/src/infrastructure/adapters/AgyRunnerAdapter.adapter.ts",
      "packages/evidence-and-acceptance/src/infrastructure/adapters/OcmReviewTransport.adapter.ts",
      "packages/evidence-and-acceptance/src/infrastructure/adapters/CliReviewTransport.adapter.ts",
    ];
    for (const rel of sources) {
      const text = readFileSync(join(root, rel), "utf8");
      expect(text, rel).not.toContain(PROXIES);
      expect(text, rel).not.toContain(DIGEST);
      expect(text, rel).toMatch(/ALLOWLIST/);
    }
  });
});
