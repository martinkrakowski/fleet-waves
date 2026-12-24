import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { evaluateSetupStartup, readSetupToken } from "./startup";
import type { SetupFileAccess } from "./startup";

/** A fresh generated value per run; never a real credential. */
const GENERATED_TOKEN = randomBytes(32).toString("base64url");
const MAX_BYTES = 4096;

function safeEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    FLEET_SETUP_MODE: "1",
    PORT: "4173",
    __NEXT_PRIVATE_ORIGIN: "http://127.0.0.1:4173",
    FLEET_SETUP_API_SOCKET: "/tmp/setup-fixture/api.sock",
    FLEET_SETUP_TOKEN_FILE: "/tmp/setup-fixture/token",
    ...overrides,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key];
    }
  }
  return env;
}

describe("evaluateSetupStartup", () => {
  it("accepts a safe setup environment and reports what start-up needs", () => {
    expect(evaluateSetupStartup(safeEnv())).toEqual({
      mode: "setup",
      port: 4173,
      socketPath: "/tmp/setup-fixture/api.sock",
      tokenFile: "/tmp/setup-fixture/token",
      portFd: null,
    });
    expect(evaluateSetupStartup(safeEnv({ FLEET_SETUP_PORT_FD: "3" }))).toMatchObject({ mode: "setup", portFd: 3 });
    expect(evaluateSetupStartup(safeEnv({ FLEET_SETUP_PORT_FD: "17" }))).toMatchObject({ mode: "setup", portFd: 17 });
  });

  it("stays in normal mode unless the switch is exactly 1", () => {
    const unsafe = { FLEET_DEPLOYMENT: "staging", FLEET_API_TOKEN_FILE: "/tmp/x", PORT: "nope" };
    for (const value of [undefined, "0", "", " 0 ", "true", "01", "11", "1 1"]) {
      expect(evaluateSetupStartup(safeEnv({ ...unsafe, FLEET_SETUP_MODE: value }))).toEqual({ mode: "normal" });
    }
  });

  it("refuses a switch that is 1 only after trimming", () => {
    for (const value of [" 1", "1 ", "\t1\n", `1${" ".repeat(MAX_BYTES)}`]) {
      expect(evaluateSetupStartup(safeEnv({ FLEET_SETUP_MODE: value }))).toEqual({
        mode: "refused",
        variable: "FLEET_SETUP_MODE",
      });
    }
  });

  it("goes on when the api service token file variable is blank", () => {
    expect(evaluateSetupStartup(safeEnv({ FLEET_API_SERVICE_TOKEN_FILE: "  " }))).toMatchObject({ mode: "setup" });
  });

  it("ignores an oversize value of a variable when the mode is normal", () => {
    expect(evaluateSetupStartup({ FLEET_DEPLOYMENT: "x".repeat(MAX_BYTES + 1) })).toEqual({ mode: "normal" });
  });

  const REFUSALS: ReadonlyArray<readonly [string, Record<string, string | undefined>, string]> = [
    ["a deployment name", { FLEET_DEPLOYMENT: "staging" }, "FLEET_DEPLOYMENT"],
    ["an api token file", { FLEET_API_TOKEN_FILE: "/tmp/api-token" }, "FLEET_API_TOKEN_FILE"],
    ["an api service token file", { FLEET_API_SERVICE_TOKEN_FILE: "/tmp/service-token" }, "FLEET_API_SERVICE_TOKEN_FILE"],
    [
      "an oversize api service token file path",
      { FLEET_API_SERVICE_TOKEN_FILE: "s".repeat(MAX_BYTES + 1) },
      "FLEET_API_SERVICE_TOKEN_FILE",
    ],
    ["no origin", { __NEXT_PRIVATE_ORIGIN: undefined }, "__NEXT_PRIVATE_ORIGIN"],
    ["a localhost origin", { __NEXT_PRIVATE_ORIGIN: "http://localhost:4173" }, "__NEXT_PRIVATE_ORIGIN"],
    ["a wildcard origin", { __NEXT_PRIVATE_ORIGIN: "http://0.0.0.0:4173" }, "__NEXT_PRIVATE_ORIGIN"],
    ["an origin of another port", { __NEXT_PRIVATE_ORIGIN: "http://127.0.0.1:4174" }, "__NEXT_PRIVATE_ORIGIN"],
    ["a tls origin", { __NEXT_PRIVATE_ORIGIN: "https://127.0.0.1:4173" }, "__NEXT_PRIVATE_ORIGIN"],
    ["an origin with a path", { __NEXT_PRIVATE_ORIGIN: "http://127.0.0.1:4173/" }, "__NEXT_PRIVATE_ORIGIN"],
    ["no port", { PORT: undefined }, "PORT"],
    ["port zero", { PORT: "0" }, "PORT"],
    ["a port above the range", { PORT: "65536" }, "PORT"],
    ["a port that is not a number", { PORT: "http" }, "PORT"],
    ["a port with a leading zero", { PORT: "04173" }, "PORT"],
    ["no api socket", { FLEET_SETUP_API_SOCKET: undefined }, "FLEET_SETUP_API_SOCKET"],
    ["a blank api socket", { FLEET_SETUP_API_SOCKET: "  " }, "FLEET_SETUP_API_SOCKET"],
    ["no token file", { FLEET_SETUP_TOKEN_FILE: undefined }, "FLEET_SETUP_TOKEN_FILE"],
    ["a descriptor below 3", { FLEET_SETUP_PORT_FD: "2" }, "FLEET_SETUP_PORT_FD"],
    ["a descriptor that is not an integer", { FLEET_SETUP_PORT_FD: "3.5" }, "FLEET_SETUP_PORT_FD"],
    ["a negative descriptor", { FLEET_SETUP_PORT_FD: "-4" }, "FLEET_SETUP_PORT_FD"],
    ["a descriptor of letters", { FLEET_SETUP_PORT_FD: "abc" }, "FLEET_SETUP_PORT_FD"],
    ["an oversize socket path", { FLEET_SETUP_API_SOCKET: "s".repeat(MAX_BYTES + 1) }, "FLEET_SETUP_API_SOCKET"],
    ["an oversize token file path", { FLEET_SETUP_TOKEN_FILE: "t".repeat(MAX_BYTES + 1) }, "FLEET_SETUP_TOKEN_FILE"],
  ];

  it.each(REFUSALS)("refuses each unsafe setup environment: %s", (_label, overrides, variable) => {
    const env = safeEnv(overrides);
    const verdict = evaluateSetupStartup(env);
    expect(verdict).toEqual({ mode: "refused", variable });
    const printed = JSON.stringify(verdict);
    for (const value of Object.values(overrides)) {
      if (value !== undefined && value.length > 3) {
        expect(printed).not.toContain(value);
      }
    }
  });

  it("accepts the largest allowed value and refuses one character more", () => {
    const longest = `/${"s".repeat(MAX_BYTES - 1)}`;
    expect(evaluateSetupStartup(safeEnv({ FLEET_SETUP_API_SOCKET: longest }))).toMatchObject({ mode: "setup" });
    expect(evaluateSetupStartup(safeEnv({ FLEET_SETUP_API_SOCKET: `${longest}s` }))).toEqual({
      mode: "refused",
      variable: "FLEET_SETUP_API_SOCKET",
    });
  });

  it("copies only the named own variables", () => {
    const hostile = JSON.parse(
      '{"__proto__":"x","constructor":"y","prototype":"z","FLEET_OTHER":"1"}',
    ) as Record<string, string>;
    const withReserved = Object.assign(hostile, safeEnv());
    expect(evaluateSetupStartup(withReserved)).toMatchObject({ mode: "setup", port: 4173 });
    const inherited = Object.create({ FLEET_DEPLOYMENT: "staging" }) as Record<string, string>;
    Object.assign(inherited, safeEnv());
    expect(evaluateSetupStartup(inherited)).toMatchObject({ mode: "setup" });
  });
});

describe("readSetupToken", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "setup-startup-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function tokenFile(name: string, text: string, mode = 0o600): string {
    const file = path.join(dir, name);
    writeFileSync(file, text, { mode });
    chmodSync(file, mode);
    return file;
  }

  it("returns the token text of a private regular file", () => {
    expect(readSetupToken(tokenFile("ok", GENERATED_TOKEN))).toBe(GENERATED_TOKEN);
    expect(readSetupToken(tokenFile("ok-nl", `${GENERATED_TOKEN}\n`))).toBe(GENERATED_TOKEN);
  });

  function countingFiles(overrides: Partial<SetupFileAccess> = {}): { files: SetupFileAccess; calls: string[] } {
    const calls: string[] = [];
    const inner: SetupFileAccess = {
      open: () => 9,
      fstat: () => ({ isFile: true, mode: 0o100600, size: GENERATED_TOKEN.length }),
      read: (_fd, buffer) => buffer.write(GENERATED_TOKEN),
      close: () => undefined,
      ...overrides,
    };
    const files: SetupFileAccess = {
      open: (file) => {
        calls.push(`open ${file}`);
        return inner.open(file);
      },
      fstat: (fd) => {
        calls.push(`fstat ${fd}`);
        return inner.fstat(fd);
      },
      read: (fd, buffer) => {
        calls.push(`read ${fd}`);
        return inner.read(fd, buffer);
      },
      close: (fd) => {
        calls.push(`close ${fd}`);
        inner.close(fd);
      },
    };
    return { files, calls };
  }

  it("opens, reads and closes the token file once", () => {
    const { files, calls } = countingFiles();
    expect(readSetupToken("/fixture", files)).toBe(GENERATED_TOKEN);
    expect(calls).toEqual(["open /fixture", "fstat 9", "read 9", "close 9"]);
  });

  it("closes the descriptor when the check or the read throws", () => {
    const fail = (): never => {
      throw new Error("fixture failure");
    };
    const check = countingFiles({ fstat: fail });
    expect(readSetupToken("/fixture", check.files)).toBeNull();
    expect(check.calls).toEqual(["open /fixture", "fstat 9", "close 9"]);
    const read = countingFiles({ read: fail });
    expect(readSetupToken("/fixture", read.files)).toBeNull();
    expect(read.calls).toEqual(["open /fixture", "fstat 9", "read 9", "close 9"]);
  });

  it("refuses a file that is absent, a link, a directory or a pipe", () => {
    const real = tokenFile("target", GENERATED_TOKEN);
    const link = path.join(dir, "link");
    symlinkSync(real, link);
    const pipe = path.join(dir, "pipe");
    execFileSync("mkfifo", [pipe]);
    for (const candidate of [path.join(dir, "absent"), link, dir, pipe]) {
      expect(readSetupToken(candidate)).toBeNull();
    }
  });

  it("refuses a file whose mode is not exactly 600", () => {
    for (const mode of [0o640, 0o644, 0o660, 0o400, 0o700]) {
      expect(readSetupToken(tokenFile(`mode-${mode.toString(8)}`, GENERATED_TOKEN, mode))).toBeNull();
    }
  });

  it("refuses text that does not match the token format", () => {
    const cases = ["", "short", `${GENERATED_TOKEN}!`, `${GENERATED_TOKEN} x`, `${GENERATED_TOKEN}\nmore`, `a\u00e9${GENERATED_TOKEN}`];
    cases.forEach((text, index) => {
      expect(readSetupToken(tokenFile(`bad-${index}`, text))).toBeNull();
    });
  });

  it("refuses a file over 4 KiB by its size", () => {
    expect(readSetupToken(tokenFile("big", "a".repeat(MAX_BYTES + 1)))).toBeNull();
    expect(readSetupToken(tokenFile("edge", "a".repeat(MAX_BYTES)))).toBe("a".repeat(MAX_BYTES));
  });

  it("refuses a file that reports a small size but yields more bytes", () => {
    const files: SetupFileAccess = {
      open: () => 7,
      fstat: () => ({ isFile: true, mode: 0o100600, size: 40 }),
      read: (_fd, buffer) => {
        buffer.fill(97);
        return buffer.length;
      },
      close: () => undefined,
    };
    expect(readSetupToken("/fixture", files)).toBeNull();
  });

  it("closes the descriptor it opened on every path", () => {
    const closed: number[] = [];
    const make = (stat: { isFile: boolean; mode: number; size: number }): SetupFileAccess => ({
      open: () => 9,
      fstat: () => stat,
      read: (_fd, buffer) => buffer.write(GENERATED_TOKEN),
      close: (fd) => {
        closed.push(fd);
      },
    });
    expect(readSetupToken("/fixture", make({ isFile: true, mode: 0o100600, size: 43 }))).toBe(GENERATED_TOKEN);
    expect(readSetupToken("/fixture", make({ isFile: false, mode: 0o100600, size: 43 }))).toBeNull();
    expect(closed).toEqual([9, 9]);
  });
});
