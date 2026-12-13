import { createHash, randomBytes } from "node:crypto";
import { readFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureJobTokenVerifierPort, getJobTokenVerifierPort, getRunnerCredentialPort, configureRunnerCredentialPort } from "./runner-credentials.js";
import { configureTrustedTlsProxies, getTrustedTlsProxies, isRunnerTransportAllowed } from "./runner-limits.js";
import {
  RUNNER_DIGEST_FILE_ENV,
  RUNNER_TRUSTED_PROXIES_ENV,
  configureRunnerFromEnv,
  parseTrustedTlsProxies,
} from "./runner-operator-config.js";

const PROXIES = RUNNER_TRUSTED_PROXIES_ENV;
const DIGEST = RUNNER_DIGEST_FILE_ENV;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-opcfg-"));
});
afterEach(() => {
  configureTrustedTlsProxies(null);
  configureRunnerCredentialPort(null);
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
