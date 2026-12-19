/**
 * The hosts command's one output wrapper (HN1b): `screenedHostsIo` is the only
 * place raw stdout/stderr is written, and no hosts subcommand echoes a
 * token-shaped argument or host key, in any argument or file position.
 *
 * The architecture test reads `hosts.ts` as text. The leak test drives the
 * real CLI entry (`runCli`) with a 36-character alphanumeric token in each
 * position and checks every 20-character window of that token against stdout
 * and stderr.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DoctorCommandRunResult,
  HostProbeExecutor,
} from "@fleet/onboarding";

import { runCli, type CliIo } from "../index.js";
import {
  confirmAndWrite,
  installationKeys,
  isWriteDigest,
  screenedHostsIo,
  type WriteDigest,
} from "../hosts.js";

const HOSTS_SOURCE = readFileSync(
  path.join(import.meta.dirname, "..", "hosts.ts"),
  "utf8",
);

// ---------------------------------------------------------------------------
// Architecture: raw io is written only inside screenedHostsIo
// ---------------------------------------------------------------------------

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
}

/** The text of one top-level function: from its signature to its closing `}`. */
function functionText(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `${signature} is in hosts.ts`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + 3);
}

describe("hosts.ts output architecture", () => {
  const code = withoutComments(HOSTS_SOURCE);
  const wrapper = functionText(code, "export function screenedHostsIo(");
  const rest = code.replace(wrapper, "");

  it("writes the raw streams only inside screenedHostsIo", () => {
    expect(wrapper).toMatch(/\bio\.stdout\(/);
    expect(wrapper).toMatch(/\bio\.stderr\(/);
    expect(rest).not.toMatch(/\bio\.(?:stdout|stderr)\b/);
    expect(rest).not.toMatch(/\bprocess\.(?:stdout|stderr)\b/);
    expect(rest).not.toMatch(/\bconsole\./);
    expect(wrapper).not.toMatch(/\bprocess\.(?:stdout|stderr)\b|\bconsole\./);
  });

  it("holds the raw io only in hostsCommand and the wrapper", () => {
    const entry = functionText(code, "export async function hostsCommand(");
    expect(rest.match(/\brawIo\b/g)?.length).toBe(
      (entry.match(/\brawIo\b/g) ?? []).length,
    );
    expect(entry.match(/\brawIo\b/g)).toHaveLength(2);
    expect(entry).toContain("screenedHostsIo(rawIo,");
    const wrapAt = entry.indexOf("screenedHostsIo(rawIo,");
    for (const handler of [
      "daemonCommand(",
      "parseHostsArgs(",
      "listHosts(",
      "removeHost(",
      "renameHost(",
      "writeHost(",
    ]) {
      const at = entry.indexOf(handler);
      expect(at, `${handler} is called from hostsCommand`).toBeGreaterThan(wrapAt);
    }
    expect(entry).not.toMatch(/\b(?:daemonCommand|listHosts|removeHost|renameHost|writeHost)\([^)]*rawIo/);
  });

  it("forbids WriteDigest type assertions and checks WriteDigest at runtime in stdoutDigest", () => {
    expect(code).not.toMatch(
      /\bas\s+(?:unknown\s+as\s+)?WriteDigest\b|<\s*WriteDigest\s*>/,
    );
    expect(code).toContain("export function isWriteDigest(");
    expect(wrapper).toContain("isWriteDigest(digest)");
    expect(rest.match(/\.stdoutDigest\(/g)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Runtime write-digest validation (HN1c-b)
// ---------------------------------------------------------------------------

describe("hosts: WriteDigest runtime guard (HN1c-b)", () => {
  const fakeSecret = `ghp_${"a".repeat(24)}`;
  const credPath = ["", "home", "alice", ".ssh"].join("/");

  it("isWriteDigest accepts only 64-character lowercase hex strings", () => {
    expect(isWriteDigest("0123456789abcdef".repeat(4))).toBe(true);
    for (const invalid of [
      "",
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      "g".repeat(64),
      "a".repeat(64) + "\n",
      null,
      undefined,
      42,
      {},
      {
        toString(): string {
          throw new Error("boom");
        },
      },
    ]) {
      expect(isWriteDigest(invalid)).toBe(false);
    }
  });

  it("stdoutDigest refuses non-64-hex, uppercase, wrong-typed and throwing values without writing to stdout (F96-1, F96-5, F96-8)", () => {
    const validDigest = "0123456789abcdef".repeat(4);
    if (!isWriteDigest(validDigest)) {
      throw new Error("the test digest is invalid");
    }
    const invalidDigests: readonly unknown[] = [
      "",
      "A".repeat(64),
      "z".repeat(64),
      fakeSecret,
      credPath,
      null,
      {
        toString(): string {
          throw new Error("boom");
        },
      },
    ];
    for (const invalid of invalidDigests) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const out = screenedHostsIo(
        {
          stdout: (text) => stdout.push(text),
          stderr: (text) => stderr.push(text),
        },
        [],
      );
      const result = out.stdoutDigest(
        "before ",
        invalid as unknown as WriteDigest,
        " after",
      );
      expect(result).toBe(false);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toBe("hosts: invalid write digest\n");
      expect(`${stdout.join("")}${stderr.join("")}`).not.toContain(fakeSecret);
      expect(`${stdout.join("")}${stderr.join("")}`).not.toContain(credPath);
    }

    for (const boundary of [
      { before: null, after: " after" },
      { before: "before ", after: 42 },
    ]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const out = screenedHostsIo(
        {
          stdout: (text) => stdout.push(text),
          stderr: (text) => stderr.push(text),
        },
        [],
      );
      const result = out.stdoutDigest(
        boundary.before as unknown as string,
        validDigest,
        boundary.after as unknown as string,
      );
      expect(result).toBe(false);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toBe("hosts: invalid write digest\n");
    }

    const stdout: string[] = [];
    const stderr: string[] = [];
    const out = screenedHostsIo(
      {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      },
      [fakeSecret],
    );
    expect(
      out.stdoutDigest(`before ${fakeSecret} `, validDigest, "after"),
    ).toBe(true);
    expect(stdout.join("")).toContain("<host key withheld>");
    expect(stdout.join("")).toContain(validDigest);
    expect(stdout.join("")).not.toContain(fakeSecret);
    expect(stderr.join("")).toBe("");
  });

  it("confirmAndWrite refuses an invalid write receipt hash without echoing it or writing stdout receipt (F96-3, F96-4, F96-5, F96-8)", async () => {
    for (const wrapped of [true, false]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const rawIo: CliIo = {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      };
      const out: CliIo = wrapped ? screenedHostsIo(rawIo, []) : rawIo;
      const directory = makeTempDir();
      const file = path.join(directory, "fleet.json");
      const value = { schemaVersion: 2, hosts: {} };
      let writes = 0;
      const code = await confirmAndWrite(
        file,
        {
          status: "read",
          hash: "a".repeat(64),
          text: `${JSON.stringify(value)}\n`,
          value,
        },
        { schemaVersion: 2, hosts: {} },
        { yes: true },
        out,
        {
          write: async () => {
            writes += 1;
            return { status: "written", file, hash: fakeSecret };
          },
        },
      );
      expect(writes).toBe(1);
      expect(code).toBe(1);
      expect(stdout.join("")).not.toContain("written ");
      expect(stdout.join("")).not.toContain(fakeSecret);
      expect(stderr.join("").endsWith("hosts: invalid write digest\n")).toBe(
        true,
      );
      expect(stderr.join("")).not.toContain(fakeSecret);
      expect(stderr.join("")).not.toContain(file);
    }
  });

  it("screenedHostsIo tolerates non-string text, sparse key arrays and getter elements without throwing (F96-1)", () => {
    let getterCalls = 0;
    const keys: unknown[] = [];
    keys.length = 2;
    Object.defineProperty(keys, 1, {
      enumerable: true,
      get(): never {
        getterCalls += 1;
        throw new Error("boom");
      },
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const out = screenedHostsIo(
      {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      },
      keys as unknown as string[],
    );
    expect(() => {
      out.addKeys(keys as unknown as string[]);
      expect(out.screen(null as unknown as string)).toBe("");
      out.stdout(null as unknown as string);
      out.stderr(null as unknown as string);
    }).not.toThrow();
    expect(getterCalls).toBe(0);
    expect(stdout.join("")).toBe("");
    expect(stderr.join("")).toBe("");
    out.stdout("visible\n");
    out.stderr("warning\n");
    expect(stdout.join("")).toBe("visible\n");
    expect(stderr.join("")).toBe("warning\n");
  });
});

// ---------------------------------------------------------------------------
// Installation object keys and string leaves (HN1c-c)
// ---------------------------------------------------------------------------

describe("hosts: installationKeys object keys and string leaves (HN1c-c)", () => {
  it("collects both own object keys and string leaves while skipping array index keys", () => {
    const keys = installationKeys({
      hosts: { alphaHost: { sshAlias: "box.lan", roles: ["runner"] } },
    });
    expect(keys).toEqual(
      expect.arrayContaining([
        "hosts",
        "alphaHost",
        "sshAlias",
        "box.lan",
        "roles",
        "runner",
      ]),
    );
    expect(keys).not.toContain("0");
  });

  it("screens a prefixed token-shaped object key with a boolean leaf in fleet.json and --from-descriptor (F96-5)", async () => {
    const prefixedKey = `ops-label.${"k".repeat(24)}`;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const rawIo: CliIo = {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    };
    const keys = installationKeys({ hosts: { [prefixedKey]: true } });
    expect(keys).toContain(prefixedKey);
    const out = screenedHostsIo(rawIo, keys);
    out.stdout(`seen ${prefixedKey}\n`);
    expect(stdout.join("")).toContain("<host key withheld>");
    expect(stdout.join("")).not.toContain(prefixedKey);
    expect(stdout.join("")).not.toContain("ops-label.");

    const fleetDirectory = makeTempDir();
    const fleetFile = path.join(fleetDirectory, "fleet.json");
    writeFileSync(
      fleetFile,
      `${JSON.stringify(
        {
          schemaVersion: 2,
          forge: { mode: "none" },
          hosts: { [prefixedKey]: true },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const fleetRun = await run(["list"], fleetFile, "prompt-y");
    expect(fleetRun.code).toBe(1);
    expect(fleetRun.stdout).not.toContain(prefixedKey);
    expect(fleetRun.stdout).not.toContain("ops-label.");
    expect(fleetRun.stderr).not.toContain(prefixedKey);
    expect(fleetRun.stderr).not.toContain("ops-label.");

    const { file, dir } = fixture("plain");
    const descriptorPath = path.join(dir, "descriptor.json");
    writeFileSync(
      descriptorPath,
      `${JSON.stringify(
        {
          port: 4170,
          worktreeRoot: path.join(dir, "descriptor-worktrees"),
          tools: [{ name: "opencode", version: "1.0.0" }],
          [prefixedKey]: true,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const descriptorRun = await run(
      ["add", "newhost", "--from-descriptor", descriptorPath, ...VERIFIER],
      file,
      "yes-flag",
    );
    expect([0, 1, 2]).toContain(descriptorRun.code);
    expect(descriptorRun.stdout).not.toContain(prefixedKey);
    expect(descriptorRun.stdout).not.toContain("ops-label.");
    expect(descriptorRun.stderr).not.toContain(prefixedKey);
    expect(descriptorRun.stderr).not.toContain("ops-label.");
  });

  it("never throws on null, primitives, sparse arrays, throwing getters, cyclic objects or throwing proxies (F96-1, F96-4)", () => {
    let getterCalls = 0;
    const sparse: string[] = [];
    sparse[50] = "leaf-val";
    const hostile: Record<string, unknown> = { okKey: "okLeaf" };
    Object.defineProperty(hostile, "badGetter", {
      enumerable: true,
      get(): never {
        getterCalls += 1;
        throw new Error("boom");
      },
    });
    const cyclic: Record<string, unknown> = { okKey: "cycle-leaf" };
    cyclic.self = cyclic;
    const throwingProxy = new Proxy(
      {},
      {
        ownKeys(): never {
          throw new Error("boom");
        },
      },
    );

    for (const value of [
      null,
      undefined,
      42,
      sparse,
      hostile,
      cyclic,
      throwingProxy,
    ]) {
      expect(() => installationKeys(value)).not.toThrow();
    }
    expect(installationKeys(null)).toEqual([]);
    expect(installationKeys(undefined)).toEqual([]);
    expect(installationKeys(42)).toEqual([]);
    expect(installationKeys(sparse)).toContain("leaf-val");
    expect(installationKeys(sparse)).not.toContain("50");
    expect(installationKeys(hostile)).toContain("badGetter");
    expect(installationKeys(hostile)).toContain("okKey");
    expect(installationKeys(hostile)).toContain("okLeaf");
    expect(getterCalls).toBe(0);
    expect(installationKeys(throwingProxy)).toEqual([]);
  });

  it("bounds depth at 8 and node/key budget at 2000 (F96-7)", () => {
    let nested: Record<string, unknown> = { leaf: "deep-leaf" };
    for (let level = 14; level >= 0; level -= 1) {
      nested = { [`level${level}`]: nested };
    }
    const keys = installationKeys(nested);
    expect(keys).toContain("level0");
    expect(keys).toContain("level8");
    expect(keys).not.toContain("level9");
    expect(keys).not.toContain("leaf");
    expect(keys).not.toContain("deep-leaf");

    const wide: Record<string, unknown> = {};
    for (let index = 0; index < 5000; index += 1) {
      wide[`key${index}`] = true;
    }
    expect(installationKeys(wide).length).toBeLessThanOrEqual(2000);
  });
});

// ---------------------------------------------------------------------------
// Exhaustive leak test through the real CLI entry
// ---------------------------------------------------------------------------

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "fleet-hosts-io-"));
  createdDirs.push(directory);
  return directory;
}

/** A deterministic 36-character alphanumeric token, distinct per seed. */
function token(seed: string): string {
  const text = createHash("sha256")
    .update(seed)
    .digest("base64")
    .replace(/[^A-Za-z0-9]/g, "");
  expect(text.length).toBeGreaterThanOrEqual(36);
  return text.slice(0, 36);
}

function windows(value: string): string[] {
  const found: string[] = [];
  for (let index = 0; index + 20 <= value.length; index += 1) {
    found.push(value.slice(index, index + 20));
  }
  return found;
}

function leakedWindows(output: string, tokens: readonly string[]): string[] {
  return tokens.flatMap((value) =>
    windows(value).filter((window) => output.includes(window)),
  );
}

const T = token("primary");
const T2 = token("secondary");
const T3 = token("tertiary");

interface Fixture {
  readonly dir: string;
  readonly file: string;
  readonly root: string;
}

function baseHosts(root: string): Record<string, unknown> {
  return {
    mac: {
      transport: "local",
      worktreeRoot: root,
      roles: ["orchestrator", "verifier"],
    },
    lanehost: {
      transport: "ssh",
      sshAlias: "m",
      worktreeRoot: `${root}/lanehost`,
      roles: ["lane-runner"],
      runner: { kind: "opencode", port: 4166 },
    },
  };
}

type FileKind = "plain" | "token-key" | "malformed";

function fixture(kind: FileKind): Fixture {
  const dir = makeTempDir();
  const file = path.join(dir, "fleet.json");
  const root = path.join(dir, "worktrees");
  const hosts = baseHosts(root);
  if (kind === "token-key") {
    hosts[T] = {
      transport: "local",
      worktreeRoot: `${root}/${"k"}`,
      roles: ["verifier"],
    };
  }
  if (kind === "malformed") {
    hosts[T] = { transport: "carrier-pigeon", worktreeRoot: 5, [T2]: true };
  }
  writeFileSync(
    file,
    `${JSON.stringify({ schemaVersion: 2, forge: { mode: "none" }, hosts }, null, 2)}\n`,
    "utf8",
  );
  return { dir, file, root };
}

const probeExecutor: HostProbeExecutor = {
  async run(argv): Promise<DoctorCommandRunResult> {
    const template = argv
      .join(" ")
      .match(/[^\s']*\.fleet-probe\.XXXXXX/)?.[0];
    return {
      exitCode: 0,
      signal: null,
      stdout:
        template !== undefined
          ? template.replace("XXXXXX", "probe1")
          : "tool 1.0.0",
      stderr: "",
    };
  },
};

type Answer = "yes-flag" | "prompt-y" | "prompt-n";

let stdinAnswer = "y\n";

beforeEach(() => {
  vi.spyOn(process, "stdin", "get").mockImplementation(() => {
    const stream = new PassThrough();
    stream.write(stdinAnswer);
    return stream as unknown as typeof process.stdin;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function run(
  argv: readonly string[],
  file: string,
  answer: Answer,
  confirm?: (question: string) => Promise<boolean>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  stdinAnswer = answer === "prompt-n" ? "n\n" : "y\n";
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  };
  const code = await runCli(
    ["hosts", ...argv, ...(answer === "yes-flag" ? ["--yes"] : [])],
    io,
    undefined,
    undefined,
    {
      installationFile: file,
      probeExecutor,
      ...(confirm !== undefined ? { confirm } : {}),
    },
  );
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

interface LeakCase {
  readonly name: string;
  readonly file: FileKind;
  /** Builds argv from the fixture; the tokens appear in argv and/or the file. */
  readonly argv: (fixture: Fixture) => readonly string[];
  readonly tokens: readonly string[];
  /** Subcommands whose flags refuse `--yes` run once, without the answer modes. */
  readonly writes: boolean;
}

function writeCase(
  name: string,
  file: FileKind,
  argv: (fixture: Fixture) => readonly string[],
  tokens: readonly string[] = [T],
): LeakCase {
  return { name, file, argv, tokens, writes: true };
}

function readCase(
  name: string,
  file: FileKind,
  argv: (fixture: Fixture) => readonly string[],
  tokens: readonly string[] = [T],
): LeakCase {
  return { name, file, argv, tokens, writes: false };
}

const VERIFIER = ["--role", "verifier"] as const;

const CASES: readonly LeakCase[] = [
  // list
  readCase("list: token host key in the file", "token-key", () => ["list"]),
  readCase("list: malformed entry under a token key", "malformed", () => ["list"], [T, T2]),
  readCase("list: extra positional argument", "plain", () => ["list", T]),
  readCase("list: unknown flag named by a token", "plain", () => ["list", `--${T}`]),
  readCase("list: token flag value", "plain", () => ["list", `--${T}=${T2}`], [T, T2]),
  readCase("unknown subcommand", "plain", () => [T]),
  readCase("no subcommand with a token host key", "token-key", () => []),
  readCase("help with a token host key", "token-key", () => ["--help"]),

  // show
  readCase("show: token host key in the file", "token-key", () => ["show"]),
  readCase("show: malformed entry under a token key", "malformed", () => ["show"], [T, T2]),
  readCase("show: token host name that is a file key", "token-key", () => ["show", T]),
  readCase("show: token host name that is absent", "plain", () => ["show", T]),
  readCase("show: extra positional argument", "plain", () => ["show", "lanehost", T]),
  readCase("show: token --role value", "plain", () => ["show", "--role", T]),
  readCase("show: unknown flag named by a token", "plain", () => ["show", `--${T}`]),
  readCase("show: token flag value", "plain", () => ["show", `--${T}=${T2}`], [T, T2]),
  readCase("show: role lookup with a token host key in the file", "token-key", () => ["show", "--role", "lane-runner"]),

  // add
  writeCase("add: token host name", "plain", ({ root }) => ["add", T, "--worktree-root", root, ...VERIFIER]),
  writeCase("add: token host name that exists", "token-key", ({ root }) => ["add", T, "--worktree-root", root, ...VERIFIER]),
  writeCase("add: token --ssh value", "plain", ({ root }) => ["add", "newhost", "--ssh", T, "--worktree-root", root, ...VERIFIER]),
  writeCase("add: token --ssh=value", "plain", ({ root }) => ["add", "newhost", `--ssh=${T}`, "--worktree-root", root, ...VERIFIER]),
  writeCase("add: refused --ssh value", "plain", ({ root }) => ["add", "newhost", "--ssh", `-${T}`, "--worktree-root", root, ...VERIFIER]),
  writeCase("add: token --worktree-root value", "plain", ({ root }) => ["add", "newhost", "--worktree-root", `${root}/${T}`, ...VERIFIER]),
  writeCase("add: token relative --worktree-root", "plain", () => ["add", "newhost", "--worktree-root", T, ...VERIFIER]),
  writeCase("add: token --worktree-root=value", "plain", ({ root }) => ["add", "newhost", `--worktree-root=${root}/${T}`, ...VERIFIER]),
  writeCase("add: extra positional argument", "plain", ({ root }) => ["add", "newhost", T, "--worktree-root", root, ...VERIFIER]),
  writeCase("add: token --from-descriptor path", "plain", () => ["add", "newhost", "--from-descriptor", `/nowhere/${T}.json`, ...VERIFIER]),
  writeCase("add: token --role value", "plain", ({ root }) => ["add", "newhost", "--role", T, "--worktree-root", root]),
  writeCase("add: token --port value", "plain", ({ root }) => ["add", "newhost", "--port", T, "--worktree-root", root, ...VERIFIER]),
  writeCase("add: token host key in the file", "token-key", ({ root }) => ["add", "newhost", "--worktree-root", root, ...VERIFIER]),
  writeCase("add: malformed entry under a token key", "malformed", ({ root }) => ["add", "newhost", "--worktree-root", root, ...VERIFIER], [T, T2]),
  writeCase("add: token name and token ssh and token root", "plain", ({ root }) => ["add", T, "--ssh", T2, "--worktree-root", `${root}/${T3}`, ...VERIFIER], [T, T2, T3]),

  // edit
  writeCase("edit: token host name that is a file key", "token-key", () => ["edit", T, "--port", "4170"]),
  writeCase("edit: token host name that is absent", "plain", () => ["edit", T, "--port", "4170"]),
  writeCase("edit: token --ssh value", "plain", () => ["edit", "lanehost", "--ssh", T]),
  writeCase("edit: token --ssh value on a local host", "plain", () => ["edit", "mac", "--ssh", T]),
  writeCase("edit: token --worktree-root value", "plain", ({ root }) => ["edit", "lanehost", "--worktree-root", `${root}/${T}`]),
  writeCase("edit: extra positional argument", "plain", () => ["edit", "lanehost", T, "--port", "4170"]),
  writeCase("edit: token --role value", "plain", () => ["edit", "lanehost", "--role", T]),
  writeCase("edit: token --port value", "plain", () => ["edit", "lanehost", "--port", T]),
  writeCase("edit: token host key in the file", "token-key", () => ["edit", "lanehost", "--port", "4170"]),
  writeCase("edit: malformed entry under a token key", "malformed", () => ["edit", "lanehost", "--port", "4170"], [T, T2]),

  // remove
  writeCase("remove: token host name that is a file key", "token-key", () => ["remove", T]),
  writeCase("remove: token host name that is absent", "plain", () => ["remove", T]),
  writeCase("remove: extra positional argument", "plain", () => ["remove", "lanehost", T]),
  writeCase("remove: token host key in the file", "token-key", () => ["remove", "lanehost"]),
  writeCase("remove: malformed entry under a token key", "malformed", () => ["remove", "lanehost"], [T, T2]),
  writeCase("remove: malformed token key by name", "malformed", () => ["remove", T], [T, T2]),

  // rename
  writeCase("rename: token current name that is a file key", "token-key", () => ["rename", T, "renamed"]),
  writeCase("rename: token current name that is absent", "plain", () => ["rename", T, "renamed"]),
  writeCase("rename: token new name", "plain", () => ["rename", "lanehost", T]),
  writeCase("rename: token current and new name", "token-key", () => ["rename", T, T2], [T, T2]),
  writeCase("rename: extra positional argument", "plain", () => ["rename", "lanehost", "renamed", T]),
  writeCase("rename: token host key in the file", "token-key", () => ["rename", "lanehost", "renamed"]),
  writeCase("rename: token key in the file, new name token", "token-key", () => ["rename", "lanehost", T2], [T, T2]),
  writeCase("rename: malformed entry under a token key", "malformed", () => ["rename", T, "renamed"], [T, T2]),
  writeCase("rename: malformed file, other host", "malformed", () => ["rename", "lanehost", "renamed"], [T, T2]),

  // daemon
  readCase("daemon: token action", "plain", () => ["daemon", T]),
  readCase("daemon: token scheduler", "plain", () => ["daemon", "show", "--scheduler", T]),
  readCase("daemon: token flag", "plain", () => ["daemon", "show", `--${T}`]),
  readCase("daemon: token key in a valid file", "token-key", () => ["daemon", "show", "--scheduler", "systemd"]),
  readCase("daemon: malformed entry under a token key", "malformed", () => ["daemon", "show", "--scheduler", "systemd"], [T, T2]),
];

const ANSWERS: readonly Answer[] = ["yes-flag", "prompt-y", "prompt-n"];

describe("hosts: no subcommand echoes a token in any position", () => {
  it("covers every subcommand the help lists", async () => {
    const { stdout } = await run(["--help"], fixture("plain").file, "prompt-n");
    const listed = [...stdout.matchAll(/^ {2}([a-z]+)(?: |$)/gm)].map(
      (match) => match[1],
    );
    expect(listed.sort()).toEqual(
      ["add", "daemon", "edit", "list", "remove", "rename", "show"].sort(),
    );
    const covered = new Set(
      CASES.map((entry) => entry.name.split(":")[0].split(" ")[0]),
    );
    for (const subcommand of listed) {
      expect(covered.has(subcommand), `${subcommand} has leak cases`).toBe(true);
    }
  });

  it("reaches the command with the token (control: the file holds it)", async () => {
    const { file, root } = fixture("plain");
    const { code, stdout, stderr } = await run(
      ["add", T, "--worktree-root", root, ...VERIFIER],
      file,
      "yes-flag",
    );
    expect(code).toBe(0);
    expect(readFileSync(file, "utf8")).toContain(T);
    expect(leakedWindows(`${stdout}\n${stderr}`, [T])).toEqual([]);
  });

  for (const entry of CASES) {
    const modes: readonly Answer[] = entry.writes ? ANSWERS : ["prompt-y"];
    for (const answer of modes) {
      it(`${entry.name} [${answer}]`, async () => {
        const state = fixture(entry.file);
        const { code, stdout, stderr } = await run(
          entry.argv(state),
          state.file,
          answer,
        );
        expect([0, 1, 2]).toContain(code);
        expect(
          leakedWindows(stdout, entry.tokens),
          `stdout of exit ${code}`,
        ).toEqual([]);
        expect(
          leakedWindows(stderr, entry.tokens),
          `stderr of exit ${code}`,
        ).toEqual([]);
      });
    }
  }
});

describe("hosts: the confirmation prompt never carries a token", () => {
  it("the default stdin prompt of rename screens the new name", async () => {
    const { file } = fixture("plain");
    const { code, stdout, stderr } = await run(
      ["rename", "lanehost", T],
      file,
      "prompt-y",
    );
    expect(code).toBe(0);
    expect(stdout).toMatch(/rename host host:[0-9a-f]{12} to /);
    expect(leakedWindows(`${stdout}${stderr}`, [T])).toEqual([]);
    expect(readFileSync(file, "utf8")).toContain(T);
  });

  it("the default stdin prompt of rename, declined, screens the new name", async () => {
    const { file } = fixture("plain");
    const { code, stdout, stderr } = await run(
      ["rename", "lanehost", T],
      file,
      "prompt-n",
    );
    expect(code).toBe(1);
    expect(stdout).toContain("rename host ");
    expect(stderr).toContain("not confirmed; nothing was written");
    expect(leakedWindows(`${stdout}${stderr}`, [T])).toEqual([]);
    expect(readFileSync(file, "utf8")).not.toContain(T);
  });

  it("an injected gate receives a screened question", async () => {
    const { file, root } = fixture("token-key");
    const questions: string[] = [];
    const renamed = await run(
      ["rename", T, T2],
      file,
      "prompt-y",
      async (question) => {
        questions.push(question);
        return false;
      },
    );
    const added = await run(
      ["add", T3, "--worktree-root", `${root}/${T3}`, ...VERIFIER],
      file,
      "prompt-y",
      async (question) => {
        questions.push(question);
        return false;
      },
    );
    expect(questions.length).toBe(2);
    expect(renamed.code).toBe(1);
    expect(added.code).toBe(1);
    expect(leakedWindows(questions.join("\n"), [T, T2, T3])).toEqual([]);
    expect(
      leakedWindows(
        `${renamed.stdout}${renamed.stderr}${added.stdout}${added.stderr}`,
        [T, T2, T3],
      ),
    ).toEqual([]);
  });

  it("a successful run with --yes prints no prompt and no token", async () => {
    const { file } = fixture("token-key");
    const { code, stdout, stderr } = await run(
      ["rename", T, T2],
      file,
      "yes-flag",
    );
    expect(code).toBe(0);
    expect(stdout).not.toContain("[y/N]");
    expect(leakedWindows(`${stdout}${stderr}`, [T, T2])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// String values read from the files are screened too (HN1b fix round 1)
// ---------------------------------------------------------------------------

describe("hosts: string values read from the files are screened", () => {
  it("list screens a 36-character token in sshAlias", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const hosts = baseHosts(path.join(dir, "worktrees"));
    (hosts.lanehost as Record<string, unknown>).sshAlias = T;
    writeFileSync(
      file,
      `${JSON.stringify({ schemaVersion: 2, forge: { mode: "none" }, hosts }, null, 2)}\n`,
      "utf8",
    );
    const { code, stdout, stderr } = await run(["list"], file, "prompt-y");
    expect(code).toBe(0);
    expect(leakedWindows(`${stdout}\n${stderr}`, [T])).toEqual([]);
  });

  it("list screens a 36-character token in worktreeRoot", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const hosts = baseHosts(path.join(dir, "worktrees"));
    (hosts.lanehost as Record<string, unknown>).worktreeRoot = `${path.join(dir, "worktrees")}/${T}`;
    writeFileSync(
      file,
      `${JSON.stringify({ schemaVersion: 2, forge: { mode: "none" }, hosts }, null, 2)}\n`,
      "utf8",
    );
    const { code, stdout, stderr } = await run(["list"], file, "prompt-y");
    expect(code).toBe(0);
    expect(leakedWindows(`${stdout}\n${stderr}`, [T])).toEqual([]);
  });

  it("add --from-descriptor screens a 36-character token in a descriptor field", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const root = path.join(dir, "worktrees");
    writeFileSync(
      file,
      `${JSON.stringify(
        { schemaVersion: 2, forge: { mode: "none" }, hosts: baseHosts(root) },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const descriptor = path.join(dir, "descriptor.json");
    writeFileSync(
      descriptor,
      `${JSON.stringify(
        {
          port: 4170,
          worktreeRoot: `${root}/${T}`,
          tools: [{ name: "opencode", version: "1.0.0" }],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const { code, stdout, stderr } = await run(
      ["add", "newhost", "--from-descriptor", descriptor, ...VERIFIER],
      file,
      "yes-flag",
    );
    expect([0, 1, 2]).toContain(code);
    expect(leakedWindows(`${stdout}\n${stderr}`, [T])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The line-level token-shape screen and the write receipt (HN1b fix round 2)
// ---------------------------------------------------------------------------

describe("hosts: the line-level token-shape screen and the write receipt", () => {
  it("hosts list prints ordinary values in full", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const hosts = baseHosts(path.join(dir, "worktrees"));
    (hosts.lanehost as Record<string, unknown>).sshAlias = "solstice.lan";
    (hosts.lanehost as Record<string, unknown>).worktreeRoot =
      "/mnt/pool/cloud-services/projects/.worktrees/fleet-v2";
    writeFileSync(
      file,
      `${JSON.stringify({ schemaVersion: 2, forge: { mode: "none" }, hosts }, null, 2)}\n`,
      "utf8",
    );
    const { code, stdout, stderr } = await run(["list"], file, "prompt-y");
    expect(code).toBe(0);
    expect(stdout).toContain("alias solstice.lan");
    expect(stdout).toContain(
      "worktree-root: /mnt/pool/cloud-services/projects/.worktrees/fleet-v2",
    );
    expect(stderr).toBe("");
  });

  it("an add that writes prints the receipt with the digest intact", async () => {
    const { file, root } = fixture("plain");
    const { code, stdout } = await run(
      ["add", "newhost", "--worktree-root", root, ...VERIFIER],
      file,
      "yes-flag",
    );
    expect(code).toBe(0);
    const digest = createHash("sha256")
      .update(readFileSync(file, "utf8"))
      .digest("hex");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(stdout).toContain(`written ${file} (sha256 ${digest})`);
  });

  it("a 64-lowercase-hex sshAlias is withheld by hosts list", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "fleet.json");
    const hosts = baseHosts(path.join(dir, "worktrees"));
    const hexAlias = "a".repeat(64);
    (hosts.lanehost as Record<string, unknown>).sshAlias = hexAlias;
    writeFileSync(
      file,
      `${JSON.stringify({ schemaVersion: 2, forge: { mode: "none" }, hosts }, null, 2)}\n`,
      "utf8",
    );
    const { code, stdout, stderr } = await run(["list"], file, "prompt-y");
    expect(code).toBe(0);
    expect(leakedWindows(`${stdout}\n${stderr}`, [hexAlias])).toEqual([]);
    expect(stdout).toContain("alias <host key withheld>");
  });

  /**
   * Why a withheld computed-output case cannot be produced: the ONLY
   * token-like string the hosts command computes and prints without taking
   * it from argv or the file is our own digest — the rename request's —
   * which the frozen hosts-command contract (F96-8) requires in full and
   * which the wrapper writes through the same branded path as the write
   * receipt. It is our own digest of our own request, never operator input
   * or file content, so the token-shape screen does not apply to it; every
   * other printed token-like run is screened.
   */
  it("the computed request digest is our own and prints in full", async () => {
    const { file } = fixture("plain");
    const { code, stdout, stderr } = await run(
      ["rename", "lanehost", "renamed"],
      file,
      "yes-flag",
    );
    expect(code).toBe(0);
    expect(stdout).toMatch(/request:[0-9a-f]{64}/);
    expect(leakedWindows(`${stdout}${stderr}`, [T])).toEqual([]);
  });
});
