import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureJobTokenVerifierPort, getJobTokenVerifierPort, getRunnerCredentialPort, configureRunnerCredentialPort } from "./runner-credentials.js";
import { getLeaseStore, resetLeaseStore } from "./runner-leases.js";
import { configureTrustedTlsProxies, getTrustedTlsProxies, isRunnerTransportAllowed } from "./runner-limits.js";
import {
  RUNNER_CLIENT_DIGEST_FILE_ENV,
  RUNNER_DIGEST_FILE_ENV,
  RUNNER_DURABLE_OUTCOMES_ENV,
  RUNNER_STATE_LOCK_NAME,
  RUNNER_TRUSTED_PROXIES_ENV,
  configureRunnerFromEnv,
  parseTrustedTlsProxies,
  refuseListedApiToken,
} from "./runner-operator-config.js";

const PROXIES = RUNNER_TRUSTED_PROXIES_ENV;
const DIGEST = RUNNER_DIGEST_FILE_ENV;
const CLIENTS = RUNNER_CLIENT_DIGEST_FILE_ENV;
const DURABLE = RUNNER_DURABLE_OUTCOMES_ENV;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-opcfg-"));
});
afterEach(() => {
  configureTrustedTlsProxies(null);
  configureRunnerCredentialPort(null);
  resetLeaseStore();
  rmSync(dir, { recursive: true, force: true });
});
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
    return state;
  };
  const digest = (): string => putDigest(`runner-1 host-1 ${"a".repeat(64)}\n`);
  const lockPath = (state: string): string => join(state, RUNNER_STATE_LOCK_NAME);
  const writeLock = (state: string, text: string): void => {
    writeFileSync(lockPath(state), text, { mode: 0o600 });
    chmodSync(lockPath(state), 0o600);
  };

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
  it("refuses to start when the memory cannot be loaded", () => {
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
    const file = digest();
    const before = getLeaseStore();
    configureTrustedTlsProxies(["10.0.0.9"]);
    expect(configureRunnerFromEnv({ [PROXIES]: "10.0.0.5", [DIGEST]: file, FLEET_STATE_DIR: state })).toEqual({ ok: true });
    expect(getTrustedTlsProxies()).toEqual(["10.0.0.5"]);
    expect(getLeaseStore()).toBe(before);
    expect(getLeaseStore().durable).toBe(false);
    expect(readdirSync(memoryDir)).toEqual(["memory.json"]);
    // Loose rights on an existing runner-state folder are never even looked at while off.
    chmodSync(memoryDir, 0o777);
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: "" })).toEqual({ ok: true });
    expect(getLeaseStore()).toBe(before);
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
  it("takes no lock while the switch is off", () => {
    const state = makeState();
    expect(configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state })).toEqual({ ok: true });
    expect(existsSync(lockPath(state))).toBe(false);
  });
  it("refuses to start while another process holds the state directory", async () => {
    const state = makeState();
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
    await once(other, "spawn");
    try {
      writeLock(state, `${other.pid} -\n`);
      const result = configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" });
      expect(result).toEqual({ ok: false, reason: `invalid ${DURABLE}` });
      expect(JSON.stringify(result)).not.toContain(String(other.pid));
      expect(getLeaseStore().durable).toBe(false);
      expect(getRunnerCredentialPort()).toBeNull();
      // The lock of the other process is left as it is.
      expect(readFileSync(lockPath(state), "utf8")).toBe(`${other.pid} -\n`);
    } finally {
      other.kill("SIGKILL");
    }
  });
  it("takes the state directory over when the process that held it is gone", async () => {
    const state = makeState();
    const gone = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await once(gone, "exit");
    writeLock(state, `${gone.pid} -\n`);
    expect(configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(getLeaseStore().durable).toBe(true);
    expect(readFileSync(lockPath(state), "utf8")).toMatch(new RegExp(`^${process.pid} `));
  });
  it("takes the state directory over when the guard of an ended takeover is left behind", async () => {
    const state = makeState();
    const gone = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await once(gone, "exit");
    writeLock(state, `${gone.pid} -\n`);
    writeFileSync(join(state, `${RUNNER_STATE_LOCK_NAME}.takeover`), `${gone.pid} -\n`, { mode: 0o600 });
    expect(configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(getLeaseStore().durable).toBe(true);
    expect(readFileSync(lockPath(state), "utf8")).toMatch(new RegExp(`^${process.pid} `));
  });
  it("gives the state directory back when the switch is off again", () => {
    const state = makeState();
    const file = digest();
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(existsSync(lockPath(state))).toBe(true);
    expect(configureRunnerFromEnv({ [DIGEST]: file, FLEET_STATE_DIR: state })).toEqual({ ok: true });
    expect(existsSync(lockPath(state))).toBe(false);
    expect(getLeaseStore().durable).toBe(false);
  });
  it("removes the temporary file a process that ended in the middle of taking a lock left behind", () => {
    const state = makeState();
    const leftover = join(state, `${RUNNER_STATE_LOCK_NAME}.12345-${"a".repeat(16)}.tmp`);
    writeFileSync(leftover, "12345 -\n", { mode: 0o600 });
    expect(configureRunnerFromEnv({ [DIGEST]: digest(), FLEET_STATE_DIR: state, [DURABLE]: "1" })).toEqual({ ok: true });
    expect(existsSync(leftover)).toBe(false);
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
