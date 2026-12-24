import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { register } from "./instrumentation";
import type { RegisterDeps } from "./instrumentation";
import { getSetupRuntime, resetSetupRuntime } from "./lib/setup/runtime";

const GENERATED_TOKEN = randomBytes(32).toString("base64url");

type Env = Record<string, string | undefined>;

let dir = "";
let tokenPath = "";

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "setup-register-"));
  tokenPath = path.join(dir, "token");
  writeFileSync(tokenPath, `${GENERATED_TOKEN}\n`, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  resetSetupRuntime();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
});
afterEach(() => {
  resetSetupRuntime();
  vi.unstubAllEnvs();
});

function setupEnv(overrides: Env = {}): Env {
  const env: Env = {
    FLEET_SETUP_MODE: "1",
    PORT: "4173",
    __NEXT_PRIVATE_ORIGIN: "http://127.0.0.1:4173",
    FLEET_SETUP_API_SOCKET: "/tmp/setup-fixture/api.sock",
    FLEET_SETUP_TOKEN_FILE: tokenPath,
    ...overrides,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key];
    }
  }
  return env;
}

type Harness = { deps: RegisterDeps; exits: number[]; lines: string[]; fdWrites: Array<[number, string]>; opens: string[] };

function harness(env: Env, failFdWritesFrom = Number.POSITIVE_INFINITY): Harness {
  const exits: number[] = [];
  const lines: string[] = [];
  const fdWrites: Array<[number, string]> = [];
  const opens: string[] = [];
  let fdCalls = 0;
  const deps: RegisterDeps = {
    env,
    exit: (code) => {
      exits.push(code);
    },
    writeLine: (line) => {
      lines.push(line);
    },
    writeFd: (fd, text) => {
      fdCalls += 1;
      if (fdCalls >= failFdWritesFrom) {
        throw new Error("closed");
      }
      fdWrites.push([fd, text]);
    },
    files: {
      open: (file) => {
        opens.push(file);
        return realFiles().open(file);
      },
      fstat: (fd) => realFiles().fstat(fd),
      read: (fd, buffer) => realFiles().read(fd, buffer),
      close: (fd) => realFiles().close(fd),
    },
  };
  return { deps, exits, lines, fdWrites, opens };
}

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
function realFiles() {
  return {
    open: (file: string) => openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
    fstat: (fd: number) => {
      const stats = fstatSync(fd);
      return { isFile: stats.isFile(), mode: stats.mode, size: stats.size };
    },
    read: (fd: number, buffer: Buffer) => readSync(fd, buffer, 0, buffer.length, 0),
    close: (fd: number) => closeSync(fd),
  };
}

describe("register", () => {
  it("configures the runtime from the token file and scrubs the file variable", async () => {
    const env = setupEnv();
    const h = harness(env);
    await register(h.deps);
    const runtime = getSetupRuntime();
    expect(h.exits).toEqual([]);
    expect(runtime).not.toBeNull();
    expect(runtime?.token).toBe(GENERATED_TOKEN);
    expect(runtime?.socketPath).toBe("/tmp/setup-fixture/api.sock");
    expect(runtime?.webPort).toBe(4173);
    expect(h.opens).toEqual([tokenPath]);
    expect("FLEET_SETUP_TOKEN_FILE" in env).toBe(false);
    expect(env.PORT).toBe("4173");
  });

  it("does nothing outside setup mode", async () => {
    const env = setupEnv({ FLEET_SETUP_MODE: undefined, FLEET_DEPLOYMENT: "staging", FLEET_SETUP_PORT_FD: "5" });
    const before = { ...env };
    const h = harness(env);
    await register(h.deps);
    expect(h.opens).toEqual([]);
    expect(h.fdWrites).toEqual([]);
    expect(h.exits).toEqual([]);
    expect(h.lines).toEqual([]);
    expect(getSetupRuntime()).toBeNull();
    expect(env).toEqual(before);
  });

  it("acts only in the node runtime", async () => {
    for (const runtime of ["edge", ""]) {
      vi.stubEnv("NEXT_RUNTIME", runtime);
      const env = setupEnv({ FLEET_DEPLOYMENT: "staging" });
      const before = { ...env };
      const h = harness(env);
      await register(h.deps);
      expect(h.exits).toEqual([]);
      expect(h.opens).toEqual([]);
      expect(getSetupRuntime()).toBeNull();
      expect(env).toEqual(before);
    }
  });

  const UNSAFE: ReadonlyArray<readonly [Env, string]> = [
    [{ FLEET_DEPLOYMENT: "staging" }, "FLEET_DEPLOYMENT"],
    [{ FLEET_API_TOKEN_FILE: "/tmp/api-token" }, "FLEET_API_TOKEN_FILE"],
    [{ FLEET_API_SERVICE_TOKEN_FILE: "/tmp/service-token" }, "FLEET_API_SERVICE_TOKEN_FILE"],
    [{ __NEXT_PRIVATE_ORIGIN: "http://localhost:4173" }, "__NEXT_PRIVATE_ORIGIN"],
    [{ PORT: "70000" }, "PORT"],
    [{ FLEET_SETUP_API_SOCKET: undefined }, "FLEET_SETUP_API_SOCKET"],
    [{ FLEET_SETUP_TOKEN_FILE: undefined }, "FLEET_SETUP_TOKEN_FILE"],
    [{ FLEET_SETUP_PORT_FD: "1" }, "FLEET_SETUP_PORT_FD"],
  ];

  it.each(UNSAFE)("refuses each unsafe setup environment: %j", async (overrides, variable) => {
    const h = harness(setupEnv(overrides));
    await register(h.deps);
    expect(h.exits).toEqual([1]);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain(variable);
    expect(h.opens).toEqual([]);
    expect(h.fdWrites).toEqual([]);
    expect(getSetupRuntime()).toBeNull();
    for (const value of Object.values(overrides)) {
      if (value !== undefined && value.length > 3) {
        expect(h.lines[0]).not.toContain(value);
      }
    }
  });

  it("exits when the switch carries white space", async () => {
    const env = setupEnv({ FLEET_SETUP_MODE: " 1" });
    const h = harness(env);
    await register(h.deps);
    expect(h.exits).toEqual([1]);
    expect(h.lines).toEqual(["setup mode refused to start: check FLEET_SETUP_MODE"]);
    expect(h.opens).toEqual([]);
    expect(getSetupRuntime()).toBeNull();
  });

  it("refuses an unreadable or weak token file", async () => {
    const weak = path.join(dir, "weak");
    writeFileSync(weak, "short", { mode: 0o600 });
    const open = path.join(dir, "open-mode");
    writeFileSync(open, GENERATED_TOKEN, { mode: 0o644 });
    chmodSync(open, 0o644);
    for (const file of [path.join(dir, "absent"), weak, open, dir]) {
      const h = harness(setupEnv({ FLEET_SETUP_TOKEN_FILE: file, FLEET_SETUP_PORT_FD: "6" }));
      await register(h.deps);
      expect(h.exits, file).toEqual([1]);
      expect(h.lines).toHaveLength(1);
      expect(h.lines[0]).toContain("FLEET_SETUP_TOKEN_FILE");
      expect(h.lines[0]).not.toContain(file);
      expect(h.lines[0]).not.toContain(GENERATED_TOKEN);
      expect(h.fdWrites).toEqual([]);
      expect(getSetupRuntime()).toBeNull();
    }
  });

  it("scrubs the token file variable even when the file is refused", async () => {
    const env = setupEnv({ FLEET_SETUP_TOKEN_FILE: path.join(dir, "absent") });
    await register(harness(env).deps);
    expect("FLEET_SETUP_TOKEN_FILE" in env).toBe(false);
  });

  it("reports the port on the descriptor and forwards activity", async () => {
    const env = setupEnv({ FLEET_SETUP_PORT_FD: "5" });
    const h = harness(env);
    await register(h.deps);
    expect(h.exits).toEqual([]);
    expect(h.fdWrites).toEqual([[5, "4173\n"]]);
    expect("FLEET_SETUP_PORT_FD" in env).toBe(false);
    getSetupRuntime()?.onActivity?.();
    expect(h.fdWrites).toEqual([
      [5, "4173\n"],
      [5, "activity\n"],
    ]);
  });

  it("offers no activity hook when no descriptor was given", async () => {
    await register(harness(setupEnv()).deps);
    expect(getSetupRuntime()?.onActivity).toBeUndefined();
  });

  it("refuses to start when the port line cannot be written", async () => {
    const h = harness(setupEnv({ FLEET_SETUP_PORT_FD: "5" }), 1);
    await register(h.deps);
    expect(h.exits).toEqual([1]);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain("FLEET_SETUP_PORT_FD");
  });

  it("drops a closed activity pipe without failing a request", async () => {
    const h = harness(setupEnv({ FLEET_SETUP_PORT_FD: "5" }), 2);
    await register(h.deps);
    const runtime = getSetupRuntime();
    expect(() => runtime?.onActivity?.()).not.toThrow();
    expect(() => runtime?.onActivity?.()).not.toThrow();
    expect(h.fdWrites).toEqual([[5, "4173\n"]]);
    expect(h.exits).toEqual([]);
    expect(h.lines).toEqual([]);
  });
});
