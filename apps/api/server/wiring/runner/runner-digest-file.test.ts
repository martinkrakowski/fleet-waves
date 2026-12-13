import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDigestFileCredentialPort, readRunnerDigestFile } from "./runner-digest-file.js";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-digest-"));
  file = join(dir, "digests");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const newToken = (): string => randomBytes(32).toString("base64url");
const digestOf = (token: string): string => createHash("sha256").update(token).digest("hex");
const line = (runner: string, scope: string, token: string): string =>
  `${runner} ${scope} ${digestOf(token)}`;
const put = (content: string | Buffer, mode = 0o600): void => {
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
};

describe("readRunnerDigestFile", () => {
  it("refuses a non-string or empty digest file path as unavailable", () => {
    for (const bad of [undefined, null, 42, "", ["x"], { toString: () => file }]) {
      expect(readRunnerDigestFile(bad)).toEqual({ ok: false, reason: "unavailable" });
    }
    put(line("r1", "h1", newToken()));
    expect(readRunnerDigestFile(file).ok).toBe(true);
  });

  it("refuses a missing file and a directory as unavailable", () => {
    expect(readRunnerDigestFile(join(dir, "missing"))).toEqual({ ok: false, reason: "unavailable" });
    const sub = join(dir, "sub");
    mkdirSync(sub, { mode: 0o700 });
    expect(readRunnerDigestFile(sub)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses a symlinked digest file", () => {
    put(line("r1", "h1", newToken()));
    const link = join(dir, "link");
    symlinkSync(file, link);
    expect(readRunnerDigestFile(link)).toEqual({ ok: false, reason: "unavailable" });
    expect(readRunnerDigestFile(file).ok).toBe(true);
  });

  it("refuses a digest file readable by group or other", () => {
    put(line("r1", "h1", newToken()), 0o640);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "unavailable" });
    put(line("r1", "h1", newToken()), 0o604);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "unavailable" });
    put(line("r1", "h1", newToken()), 0o700);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "unavailable" });
    put(line("r1", "h1", newToken()), 0o400);
    expect(readRunnerDigestFile(file).ok).toBe(true);
  });

  it("refuses an oversized digest file", () => {
    const ok = Array.from({ length: 256 }, () => `# ${"x".repeat(10)}`).join("\n");
    put(ok);
    expect(readRunnerDigestFile(file).ok).toBe(true);
    put(`${ok}\n# one more`);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
    put(`# ${"x".repeat(65540)}`);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses a digest file with invalid bytes", () => {
    const good = line("r1", "h1", newToken());
    for (const bad of [
      Buffer.concat([Buffer.from(good), Buffer.from([0xff, 0xfe])]),
      Buffer.from(`${good}\u0000`),
      Buffer.from(`${good}\u0007`),
      Buffer.from(`${String.fromCharCode(0xfeff)}${good}`),
      Buffer.from(`${good}\rx`),
    ]) {
      put(bad);
      expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
    }
    put(`${good}\n# note ${String.fromCharCode(0x85)}\n`);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
    put(`${good}\n# note ${String.fromCharCode(0x9f)}\n`);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
    put(`${good}\r\n# note\r\n\r\n`);
    expect(readRunnerDigestFile(file).ok).toBe(true);
  });

  it("refuses the whole file when one record is malformed", () => {
    const good = line("r1", "h1", newToken());
    const digest = digestOf(newToken());
    for (const bad of [
      "r2 h2",
      `r2 h2 ${digest} extra`,
      `r2 h2 ${digest.toUpperCase()}`,
      `r2 h2 ${digest.slice(1)}`,
      `r2 h2  ${digest}`,
      `r2\th2\t${digest}`,
      `-r2 h2 ${digest}`,
      `r2 h/2 ${digest}`,
    ]) {
      put(`${good}\n${bad}\n`);
      expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
    }
    put(`${good}\n`);
    expect(readRunnerDigestFile(file).ok).toBe(true);
  });

  it("refuses a third digest for one runner", () => {
    const a = line("r1", "h1", newToken());
    const b = line("r1", "h1", newToken());
    put(`${a}\n${b}\n`);
    expect(readRunnerDigestFile(file).ok).toBe(true);
    put(`${a}\n${b}\n${line("r1", "h1", newToken())}\n`);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses one digest under two runner ids", () => {
    const token = newToken();
    put(`${line("r1", "h1", token)}\n${line("r2", "h2", token)}\n`);
    expect(readRunnerDigestFile(file)).toEqual({ ok: false, reason: "malformed" });
  });

  it("keeps prototype-named runner ids as plain records", () => {
    const token = newToken();
    put(`${line("constructor", "prototype", token)}\n`);
    const result = readRunnerDigestFile(file);
    expect(result.ok && result.records.length).toBe(1);
    expect(createDigestFileCredentialPort(file).authenticate(token)).toEqual({
      ok: true,
      identity: { runnerId: "constructor", hostScope: "prototype" },
    });
  });

  it("never returns the path, a token, a digest or a line", () => {
    const token = newToken();
    put(`${line("r1", "h1", token)}\nbroken line\n`);
    const text = JSON.stringify(readRunnerDigestFile(file));
    expect(text).not.toContain(file);
    expect(text).not.toContain(digestOf(token));
    expect(text).not.toContain("broken");
  });
});

describe("createDigestFileCredentialPort", () => {
  it("authenticates a token to its own runner and host scope only", () => {
    const t1 = newToken();
    const t2 = newToken();
    const t2b = newToken();
    put(`${line("runner-a", "host-a", t1)}\n${line("runner-b", "host-b", t2)}\n${line("runner-b", "host-b", t2b)}\n`);
    const port = createDigestFileCredentialPort(file);
    expect(port.authenticate(t1)).toEqual({ ok: true, identity: { runnerId: "runner-a", hostScope: "host-a" } });
    expect(port.authenticate(t2)).toEqual({ ok: true, identity: { runnerId: "runner-b", hostScope: "host-b" } });
    expect(port.authenticate(t2b)).toEqual({ ok: true, identity: { runnerId: "runner-b", hostScope: "host-b" } });
    expect(port.authenticate(newToken())).toEqual({ ok: false, reason: "unknown" });
  });

  it("an empty digest file authenticates nobody", () => {
    const port = createDigestFileCredentialPort(file);
    put("");
    expect(port.authenticate(newToken())).toEqual({ ok: false, reason: "unknown" });
    put("# only a comment\n\n");
    expect(port.authenticate(newToken())).toEqual({ ok: false, reason: "unknown" });
  });

  it("refuses a malformed token without reading the file", () => {
    const token = newToken();
    // The file does not exist: a read would answer "unavailable", not "malformed".
    const port = createDigestFileCredentialPort(join(dir, "never-created"));
    const bad: unknown[] = [undefined, null, 7, "", "short", "a".repeat(257), `${"a".repeat(40)} b`, `${"a".repeat(40)}\n`, [token]];
    for (const value of bad) {
      expect(port.authenticate(value as string)).toEqual({ ok: false, reason: "malformed" });
    }
    expect(port.authenticate(token)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses a token after its digest is removed without recreating the port", () => {
    const keep = newToken();
    const drop = newToken();
    put(`${line("r1", "h1", keep)}\n${line("r1", "h1", drop)}\n`);
    const port = createDigestFileCredentialPort(file);
    expect(port.authenticate(drop).ok).toBe(true);
    put(`${line("r1", "h1", keep)}\n`);
    expect(port.authenticate(drop)).toEqual({ ok: false, reason: "unknown" });
    expect(port.authenticate(keep).ok).toBe(true);
  });

  it("refuses every token when the file becomes invalid or unreadable", () => {
    const token = newToken();
    put(`${line("r1", "h1", token)}\n`);
    const port = createDigestFileCredentialPort(file);
    expect(port.authenticate(token).ok).toBe(true);
    chmodSync(file, 0o640);
    expect(port.authenticate(token)).toEqual({ ok: false, reason: "unavailable" });
    put(`${line("r1", "h1", token)}\nnot a record\n`);
    expect(port.authenticate(token)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("returns no path, token or digest in a refusal", () => {
    const token = newToken();
    put(`${line("r1", "h1", newToken())}\n`);
    const text = JSON.stringify(createDigestFileCredentialPort(file).authenticate(token));
    expect(text).not.toContain(token);
    expect(text).not.toContain(digestOf(token));
    expect(text).not.toContain(file);
  });

  it("does not throw for a non-string path", () => {
    const port = createDigestFileCredentialPort(undefined as unknown as string);
    expect(port.authenticate(newToken())).toEqual({ ok: false, reason: "unavailable" });
  });
});
