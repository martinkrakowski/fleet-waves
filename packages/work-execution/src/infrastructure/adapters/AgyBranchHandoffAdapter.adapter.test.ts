import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import type { AgyBranchHandoffRequest } from "../../application/ports/out/AgyBranchHandoffPort.out-port.js";
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from "../../application/ports/out/CommandExecutorPort.out-port.js";
import {
  AgyBranchHandoffAdapter,
  BASE64_CHUNK_CHARS,
  BASE64_MAX_BUFFER_BYTES,
  HANDOFF_TIMEOUT_MS,
  MAX_FETCH_BUNDLE_BYTES,
  MAX_FETCH_COMMITS,
  PYTHON_CREATE_EXCLUSIVE_SCRIPT,
  PYTHON_BASE64_SCRIPT,
  PYTHON_DECODE_SCRIPT,
  PYTHON_MKDIR_SCRIPT,
  PYTHON_RENAME_SCRIPT,
  PYTHON_RMTREE_SCRIPT,
  PYTHON_STAT_SCRIPT,
  PYTHON_WRITE_CHUNK_SCRIPT,
  SMALL_MAX_BUFFER_BYTES,
} from "./AgyBranchHandoffAdapter.adapter.js";
import { fromLocalBundle, hardenedGitArgv } from "./LaneDiffCheckAdapter.adapter.js";

const PARENT = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const COMMIT = "c".repeat(40);
const BRANCH = "fleet/run-01TEST";
const REF = `refs/heads/${BRANCH}`;
const ID = "0123456789abcdef0123456789abcdef";
const GUARD = "/guard";
const SOURCE_REPO = "/srv/relay/proj.git";
const SOURCE_TMP = "/var/tmp/source";
const RELAY = "/srv/relay/proj.git";
const RELAY_TMP = "/var/tmp/relay";
const CLONE = "/work/agy/clone-1";
const AGY_TMP = "/work/agy-tmp";

const ALL_SCRIPTS = [
  PYTHON_BASE64_SCRIPT,
  PYTHON_CREATE_EXCLUSIVE_SCRIPT,
  PYTHON_DECODE_SCRIPT,
  PYTHON_MKDIR_SCRIPT,
  PYTHON_RENAME_SCRIPT,
  PYTHON_RMTREE_SCRIPT,
  PYTHON_STAT_SCRIPT,
  PYTHON_WRITE_CHUNK_SCRIPT,
];
const SRC_DIR = `${SOURCE_TMP}/fleet-agy-handoff-${ID}.d`;
const AGY_DIR = `${AGY_TMP}/fleet-agy-handoff-${ID}.d`;
const RELAY_DIR = `${RELAY_TMP}/fleet-agy-handoff-${ID}.d`;
const tree = (dir: string): string[] => ["python3", "-c", PYTHON_RMTREE_SCRIPT, dir];
const privateMkdir = (dir: string): string[] => ["python3", "-c", PYTHON_MKDIR_SCRIPT, dir, "private", "exclusive"];

const request: AgyBranchHandoffRequest = {
  sourceRepoPath: SOURCE_REPO,
  sourceTempDir: SOURCE_TMP,
  relayBarePath: RELAY,
  relayTempDir: RELAY_TMP,
  agyClonePath: CLONE,
  agyTempDir: AGY_TMP,
  branchName: BRANCH,
  expectedParentHead: PARENT,
  ownedPaths: ["packages/work-execution/src/owned.ts", "docs/"],
};

const HARDENED_PREFIX_LENGTH = hardenedGitArgv("/p", []).length;

/** `rev-parse`, `bundle create`, `stat`, ...: the command's name without its request data. */
function commandKey(argv: readonly string[]): string {
  if (argv[0] === "python3" && argv[2] === PYTHON_CREATE_EXCLUSIVE_SCRIPT) return "create-exclusive";
  if (argv[0] === "python3" && argv[2] === PYTHON_WRITE_CHUNK_SCRIPT) return "write-chunk";
  if (argv[0] === "python3" && argv[2] === PYTHON_MKDIR_SCRIPT) return "mkdir";
  if (argv[0] === "python3" && argv[2] === PYTHON_RMTREE_SCRIPT) return "rm";
  if (argv[0] === "python3" && argv[2] === PYTHON_RENAME_SCRIPT) return "rename";
  if (argv[0] === "python3" && argv[2] === PYTHON_STAT_SCRIPT) return "stat";
  if (argv[0] === "python3" && argv[2] === PYTHON_BASE64_SCRIPT) return "base64";
  if (argv[0] !== "env") return argv[0] ?? "";
  const gitArgs = argv.slice(HARDENED_PREFIX_LENGTH);
  return gitArgs[0] === "bundle" ? `bundle ${gitArgs[1]}` : (gitArgs[0] ?? "");
}

type Reply = Partial<CommandRunResult> | ((argv: readonly string[], count: number) => Partial<CommandRunResult>);

class FakeHost implements CommandExecutorPort {
  /** `realpath` resolutions are kept apart so ordered-call assertions stay about the handoff itself. */
  readonly exclusiveCalls: Array<readonly string[]> = [];
  readonly realpathCalls: Array<readonly string[]> = [];
  readonly calls: Array<{ argv: readonly string[]; options: CommandRunOptions | undefined }> = [];

  constructor(private readonly replies: Record<string, Reply> = {}) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const key = commandKey(argv);
    if (key === "realpath") this.realpathCalls.push([...argv]);
    else if (key === "create-exclusive") this.exclusiveCalls.push([...argv]);
    else this.calls.push({ argv: [...argv], options });
    const count = this.calls.filter((call) => commandKey(call.argv) === key).length;
    const reply = this.replies[key] ?? (key === "realpath" ? { stdout: `${argv[argv.length - 1]}\n` } : undefined);
    const partial = typeof reply === "function" ? reply(argv, count) : (reply ?? {});
    return { exitCode: 0, signal: null, stdout: "", stderr: "", ...partial };
  }

  keys(): string[] {
    return this.calls.map((call) => commandKey(call.argv));
  }

  argvOf(key: string): Array<readonly string[]> {
    return this.calls.filter((call) => commandKey(call.argv) === key).map((call) => call.argv);
  }
}

function base64Of(bytes: number): string {
  return `${Buffer.alloc(bytes, 7).toString("base64")}\n`;
}

function makeAdapter(
  hosts: { source?: FakeHost; agy?: FakeHost; relay?: FakeHost },
  options: { seedMaxBundleBytes?: number; tempId?: () => string } = {},
): AgyBranchHandoffAdapter {
  return new AgyBranchHandoffAdapter({
    source: hosts.source ?? new FakeHost(),
    agy: hosts.agy ?? new FakeHost(),
    relay: hosts.relay ?? new FakeHost(),
    guardRoot: GUARD,
    tempId: options.tempId ?? (() => ID),
    ...(options.seedMaxBundleBytes === undefined ? {} : { seedMaxBundleBytes: options.seedMaxBundleBytes }),
  });
}

function seedHosts(
  overrides: { source?: Record<string, Reply>; agy?: Record<string, Reply>; bundleBytes?: number } = {},
): { source: FakeHost; agy: FakeHost } {
  const bytes = overrides.bundleBytes ?? 1234;
  return {
    source: new FakeHost({
      "rev-parse": { stdout: `${PARENT}\n` },
      stat: { stdout: `${bytes}\n` },
      "bundle list-heads": { stdout: `${PARENT} ${REF}\n` },
      base64: { stdout: base64Of(bytes) },
      ...overrides.source,
    }),
    agy: new FakeHost({
      test: { exitCode: 1 },
      "rev-parse": { stdout: `${PARENT}\n` },
      ...overrides.agy,
    }),
  };
}

function diffEntry(path: string, mode = "100644"): string {
  return `:${mode} ${mode} ${"1".repeat(40)} ${"2".repeat(40)} M\0${path}\0`;
}

function fetchHosts(
  overrides: { agy?: Record<string, Reply>; relay?: Record<string, Reply>; bundleBytes?: number } = {},
): { agy: FakeHost; relay: FakeHost } {
  const bytes = overrides.bundleBytes ?? 321;
  return {
    agy: new FakeHost({
      "rev-parse": { stdout: `${NEW_HEAD}\n` },
      stat: { stdout: `${bytes}\n` },
      "bundle list-heads": { stdout: `${NEW_HEAD} ${REF}\n` },
      base64: { stdout: base64Of(bytes) },
      ...overrides.agy,
    }),
    relay: new FakeHost({
      "rev-parse": { stdout: `${PARENT}\n` },
      "rev-list": (argv) => {
        if (argv.includes("--count")) return { stdout: "1\n" };
        if (argv.includes("--reverse")) return { stdout: `${COMMIT}\n` };
        return { stdout: "" };
      },
      "diff-tree": { stdout: diffEntry("packages/work-execution/src/owned.ts") },
      ...overrides.relay,
    }),
  };
}

const failing: Array<[string, Partial<CommandRunResult>, string]> = [
  ["timeout", { exitCode: null, errorCode: "timeout", error: "refused: timed out" }, "timeout"],
  ["max-buffer", { exitCode: null, errorCode: "max-buffer", error: "refused: too much" }, "max-buffer"],
  ["spawn-error", { exitCode: null, errorCode: "spawn-error", error: "refused: no such file" }, "spawn-error"],
];

describe("AgyBranchHandoffAdapter", () => {
  test("seed sends a base64 bundle only after the source branch resolves to the expected parent", async () => {
    const { source, agy } = seedHosts();
    const result = await makeAdapter({ source, agy }).seedContainerClone(request);

    expect(result).toEqual({ status: "seeded", head: PARENT });
    expect(source.keys()).toEqual(["rev-parse", "mkdir", "bundle create", "stat", "bundle list-heads", "base64", "rm"]);
    expect(agy.keys()).toEqual(["test", "mkdir", "write-chunk", "python3", "mkdir", "mkdir", "mkdir", "init", "fetch", "checkout", "rev-parse", "rename", "rm"]);

    const srcBundle = `${SRC_DIR}/handoff.bundle`;
    const agyBundle = `${AGY_DIR}/handoff.bundle`;
    const agyB64 = `${AGY_DIR}/handoff.b64`;
    expect(source.calls[0]?.argv).toEqual(
      hardenedGitArgv(SOURCE_REPO, ["rev-parse", "--verify", "--quiet", `${REF}^{commit}`]),
    );
    expect(source.calls[1]?.argv).toEqual(privateMkdir(SRC_DIR));
    expect(source.calls[2]?.argv).toEqual(hardenedGitArgv(SOURCE_REPO, ["bundle", "create", srcBundle, REF]));
    expect(source.calls[3]?.argv).toEqual(["python3", "-c", PYTHON_STAT_SCRIPT, srcBundle]);
    expect(source.calls[4]?.argv).toEqual(hardenedGitArgv(SOURCE_REPO, ["bundle", "list-heads", srcBundle, REF]));
    expect(source.calls[5]?.argv).toEqual(["python3", "-c", PYTHON_BASE64_SCRIPT, srcBundle]);
    expect(source.calls[5]?.options?.maxBufferBytes).toBe(BASE64_MAX_BUFFER_BYTES);
    expect(source.calls[6]?.argv).toEqual(tree(SRC_DIR));

    expect(agy.calls[0]?.argv).toEqual(["test", "-e", CLONE]);
    expect(agy.calls[1]?.argv).toEqual(privateMkdir(AGY_DIR));
    expect(agy.calls[2]?.argv).toEqual(["python3", "-c", PYTHON_WRITE_CHUNK_SCRIPT, agyB64, "first"]);
    expect(agy.calls[2]?.options?.input).toBe(base64Of(1234).slice(0, -1));
    expect(agy.calls[3]?.argv).toEqual(["python3", "-c", PYTHON_DECODE_SCRIPT, agyB64, agyBundle]);
    expect(agy.calls[4]?.argv).toEqual(["python3", "-c", PYTHON_MKDIR_SCRIPT, "/work/agy", "public", "parents"]);
    expect(agy.calls[5]?.argv).toEqual(["python3", "-c", PYTHON_MKDIR_SCRIPT, CLONE, "public", "exclusive"]);
    expect(agy.calls[6]?.argv).toEqual(["python3", "-c", PYTHON_MKDIR_SCRIPT, `${AGY_DIR}/clone`, "public", "exclusive"]);
    expect(agy.calls[7]?.argv).toEqual(hardenedGitArgv(AGY_DIR, ["init", "--quiet", `${AGY_DIR}/clone`]));
    expect(agy.calls[8]?.argv).toEqual(fromLocalBundle(hardenedGitArgv(`${AGY_DIR}/clone`, ["fetch", "--quiet", agyBundle, `${REF}:${REF}`])));
    expect(agy.calls[9]?.argv).toEqual(hardenedGitArgv(`${AGY_DIR}/clone`, ["checkout", "--quiet", BRANCH]));
    expect(agy.calls[10]?.argv).toEqual(
      hardenedGitArgv(`${AGY_DIR}/clone`, ["rev-parse", "--verify", "--quiet", `${REF}^{commit}`]),
    );
    expect(agy.calls[11]?.argv).toEqual(["python3", "-c", PYTHON_RENAME_SCRIPT, `${AGY_DIR}/clone`, CLONE]);
    expect(agy.argvOf("rm")).toEqual([tree(AGY_DIR)]);
    for (const call of [...source.calls, ...agy.calls]) {
      expect(call.options?.timeoutMs).toBe(HANDOFF_TIMEOUT_MS);
      expect(call.options).not.toHaveProperty("env");
      expect(call.options).not.toHaveProperty("cwd");
    }
    expect(BASE64_MAX_BUFFER_BYTES).toBeGreaterThan(50.7 * 1024 * 1024);
    expect(source.calls[3]?.options?.maxBufferBytes).toBe(SMALL_MAX_BUFFER_BYTES);
  });

  test("seed writes a large base64 text in fixed chunks", async () => {
    const bytes = 2_000_000;
    const { source, agy } = seedHosts({ bundleBytes: bytes });
    const result = await makeAdapter({ source, agy }).seedContainerClone(request);

    expect(result.status).toBe("seeded");
    const writes = agy.calls.filter((call) => commandKey(call.argv) === "write-chunk");
    const text = base64Of(bytes).slice(0, -1);
    expect(writes.length).toBe(Math.ceil(text.length / BASE64_CHUNK_CHARS));
    expect(writes.length).toBeGreaterThan(1);
    expect(writes.map((call) => call.options?.input).join("")).toBe(text);
    expect(writes[0]?.argv.slice(3)).toEqual([`${AGY_DIR}/handoff.b64`, "first"]);
    for (const call of writes.slice(1)) expect(call.argv[4]).toBe("append");
    for (const call of writes) expect(call.options?.input?.length).toBeLessThanOrEqual(BASE64_CHUNK_CHARS);
  });

  test("seed refuses when the source branch is not at the expected parent", async () => {
    for (const reply of [{ exitCode: 1 }, { stdout: `${NEW_HEAD}\n` }]) {
      const { source, agy } = seedHosts({ source: { "rev-parse": reply } });
      const result = await makeAdapter({ source, agy }).seedContainerClone(request);
      expect(result).toEqual({ status: "refused", reason: "branch-not-at-parent" });
      expect(source.keys()).toEqual(["rev-parse"]);
      expect(agy.calls).toEqual([]);
    }
  });

  test("seed returns already-seeded and does not bundle when the container clone is already at the parent", async () => {
    const { source, agy } = seedHosts({ agy: { test: { exitCode: 0 } } });
    const result = await makeAdapter({ source, agy }).seedContainerClone(request);

    expect(result).toEqual({ status: "already-seeded", head: PARENT });
    expect(source.keys()).toEqual(["rev-parse"]);
    expect(agy.keys()).toEqual(["test", "rev-parse"]);
    expect(agy.calls[1]?.argv).toEqual(
      hardenedGitArgv(CLONE, ["rev-parse", "--verify", "--quiet", `${REF}^{commit}`]),
    );
  });

  test("seed refuses HEAD, an unsafe branch, a non-40-hex parent, and an unsafe path before any command", async () => {
    const cases: Array<[Partial<AgyBranchHandoffRequest>, string]> = [
      ...["HEAD", "foo;rm", "foo bar", "-rf", "a".repeat(201), "a..b", "a//b", "x.lock", "/abs", "tail/"].map(
        (branchName): [Partial<AgyBranchHandoffRequest>, string] => [{ branchName }, "invalid-branch"],
      ),
      ...["HEAD", "A".repeat(40), "a".repeat(39), "a".repeat(41), "a".repeat(64), "", `${"a".repeat(40)}\n`].map(
        (expectedParentHead): [Partial<AgyBranchHandoffRequest>, string] => [{ expectedParentHead }, "invalid-parent"],
      ),
      ...["", "relative/path", "/", "/trailing/", "/a/../b", "/a/./b", "/has space", "/new\nline", "/a//b"].flatMap(
        (path): Array<[Partial<AgyBranchHandoffRequest>, string]> => [
          [{ agyClonePath: path }, "invalid-path"],
          [{ agyTempDir: path }, "invalid-path"],
          [{ sourceRepoPath: path }, "invalid-path"],
          [{ sourceTempDir: path }, "invalid-path"],
        ],
      ),
      [{ agyClonePath: AGY_TMP }, "invalid-path"],
      [{ sourceTempDir: SOURCE_REPO }, "invalid-path"],
      [{ agyClonePath: GUARD }, "invalid-path"],
      [{ agyClonePath: `${GUARD}/clone` }, "invalid-path"],
      [{ agyTempDir: `${GUARD}/tmp` }, "invalid-path"],
      [{ agyTempDir: `${CLONE}/tmp` }, "invalid-path"],
    ];
    for (const [patch, reason] of cases) {
      const { source, agy } = seedHosts();
      const relay = new FakeHost();
      const adapter = makeAdapter({ source, agy, relay });
      const result = await adapter.seedContainerClone({ ...request, ...patch });
      expect(result, JSON.stringify(patch)).toEqual({ status: "refused", reason });
      expect(source.calls).toEqual([]);
      expect(agy.calls).toEqual([]);
      expect(relay.calls).toEqual([]);
    }
  });

  test("seed does not share a guard-root prefix with a sibling path", async () => {
    const { source, agy } = seedHosts();
    const result = await makeAdapter({ source, agy }).seedContainerClone({ ...request, agyClonePath: "/guardian/clone" });
    expect(result.status).toBe("seeded");
  });

  test("seed refuses an oversized or empty bundle and a container clone at a different commit", async () => {
    for (const [bytes, reason] of [
      [0, "bundle-empty"],
      [1001, "bundle-too-large"],
    ] as const) {
      const { source, agy } = seedHosts({ bundleBytes: bytes });
      const result = await makeAdapter({ source, agy }, { seedMaxBundleBytes: 1000 }).seedContainerClone(request);
      expect(result).toEqual({ status: "refused", reason });
      expect(source.keys()).not.toContain("base64");
      expect(agy.keys()).toEqual(["test"]);
      expect(source.argvOf("rm")).toEqual([tree(SRC_DIR)]);
    }

    const atLimit = seedHosts({ bundleBytes: 1000 });
    const atLimitResult = await makeAdapter(atLimit, { seedMaxBundleBytes: 1000 }).seedContainerClone(request);
    expect(atLimitResult.status).toBe("seeded");
    expect(atLimit.source.keys()).toContain("base64");

    const oversizedText = seedHosts({ bundleBytes: 1000, source: { base64: { stdout: base64Of(1001) } } });
    expect(await makeAdapter(oversizedText, { seedMaxBundleBytes: 1000 }).seedContainerClone(request)).toEqual({
      status: "refused",
      reason: "bundle-too-large",
    });
    expect(oversizedText.agy.keys()).toEqual(["test"]);

    for (const reply of [{ exitCode: 1 }, { stdout: `${NEW_HEAD}\n` }]) {
      const { source, agy } = seedHosts({ agy: { test: { exitCode: 0 }, "rev-parse": reply } });
      const result = await makeAdapter({ source, agy }).seedContainerClone(request);
      expect(result).toEqual({ status: "refused", reason: "destination-differs" });
      expect(source.keys()).toEqual(["rev-parse"]);
      expect(agy.keys()).toEqual(["test", "rev-parse"]);
    }

    const rejected = seedHosts({ source: { "bundle list-heads": { stdout: `${NEW_HEAD} ${REF}\n` } } });
    expect(await makeAdapter(rejected).seedContainerClone(request)).toEqual({
      status: "refused",
      reason: "bundle-rejected",
    });
    expect(rejected.agy.keys()).toEqual(["test"]);

    const malformed = seedHosts({ source: { base64: { stdout: "not base64!\n" } } });
    expect(await makeAdapter(malformed).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });
    const unpadded = seedHosts({ source: { base64: { stdout: "QUJD\nQUJD\n" } } });
    expect(await makeAdapter(unpadded).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });
  });

  test("seed returns unknown on timeout, max-buffer, and spawn-error and still removes temp files", async () => {
    for (const [, failure, reason] of failing) {
      const first = seedHosts({ source: { "rev-parse": failure } });
      expect(await makeAdapter(first).seedContainerClone(request)).toEqual({ status: "unknown", reason });
      expect(first.source.keys()).toEqual(["rev-parse"]);
      expect(first.agy.calls).toEqual([]);

      const afterBundle = seedHosts({ source: { stat: failure } });
      expect(await makeAdapter(afterBundle).seedContainerClone(request)).toEqual({ status: "unknown", reason });
      expect(afterBundle.source.keys()).toEqual(["rev-parse", "mkdir", "bundle create", "stat", "rm"]);
      expect(afterBundle.source.argvOf("rm")).toEqual([tree(SRC_DIR)]);

      const initFails = seedHosts({ agy: { init: failure } });
      expect(await makeAdapter(initFails).seedContainerClone(request)).toEqual({ status: "unknown", reason });
      expect(initFails.agy.keys()).toEqual(["test", "mkdir", "write-chunk", "python3", "mkdir", "mkdir", "mkdir", "init", "rm", "rm"]);
      expect(initFails.agy.argvOf("rm")).toContainEqual(tree(CLONE));
      expect(initFails.agy.keys()).not.toContain("fetch");
    }

    const transports: Array<Partial<CommandRunResult>> = [{ exitCode: null }, { signal: "SIGKILL", exitCode: 0 }];
    for (const failure of transports) {
      const hosts = seedHosts({ source: { "rev-parse": failure } });
      expect(await makeAdapter(hosts).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });
    }
    const throwing = seedHosts({
      source: {
        "rev-parse": () => {
          throw new Error("boom");
        },
      },
    });
    expect(await makeAdapter(throwing).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });
    for (const exitCode of [2, 128]) {
      const odd = seedHosts({ agy: { test: { exitCode } } });
      expect(await makeAdapter(odd).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });
    }
  });

  test("seed refuses a symlinked clone or temp path and a path that resolves into the guard root", async () => {
    const cases: Array<Record<string, Reply>> = [
      { realpath: (argv) => ({ stdout: `${argv[argv.length - 1] === CLONE ? `${GUARD}/inner` : argv[argv.length - 1]}\n` }) },
      { realpath: (argv) => ({ stdout: `${argv[argv.length - 1] === AGY_TMP ? "/elsewhere" : argv[argv.length - 1]}\n` }) },
      { realpath: (argv) => ({ stdout: `${argv[argv.length - 1] === GUARD ? "/work" : argv[argv.length - 1]}\n` }) },
    ];
    for (const agyReplies of cases) {
      const { source, agy } = seedHosts({ agy: agyReplies });
      expect(await makeAdapter({ source, agy }).seedContainerClone(request)).toEqual({
        status: "refused",
        reason: "invalid-path",
      });
      expect(source.calls).toEqual([]);
      expect(agy.calls).toEqual([]);
      expect(agy.realpathCalls).toHaveLength(3);
    }
    const hosts = fetchHosts({ agy: { realpath: (argv) => ({ stdout: argv[argv.length - 1] === CLONE ? "/x\n" : `${argv[argv.length - 1]}\n` }) } });
    expect(await makeAdapter(hosts).fetchCommitBack(request)).toEqual({ status: "refused", reason: "invalid-path" });
    expect(hosts.relay.calls).toEqual([]);
  });

  test("seed never removes a clone path that another process created after the absence check", async () => {
    const { source, agy } = seedHosts({
      agy: { mkdir: (argv) => (argv[3] === CLONE ? { exitCode: 1 } : {}) },
    });
    expect(await makeAdapter({ source, agy }).seedContainerClone(request)).toEqual({
      status: "refused",
      reason: "destination-differs",
    });
    expect(agy.keys()).not.toContain("init");
    expect(agy.argvOf("rm")).not.toContainEqual(tree(CLONE));
    expect(agy.argvOf("rm").some((argv) => argv[4] === CLONE)).toBe(false);
  });

  test("a private directory that already exists is refused and never removed", async () => {
    const { source, agy } = seedHosts({
      agy: { mkdir: (argv) => (argv[4] === "private" ? { exitCode: 1 } : {}) },
    });
    expect(await makeAdapter({ source, agy }).seedContainerClone(request)).toEqual({
      status: "refused",
      reason: "bundle-rejected",
    });
    expect(agy.argvOf("rm")).toEqual([]);
    expect(agy.keys()).not.toContain("init");

    const root = mkdtempSync(path.join(tmpdir(), "agy-private-"));
    try {
      const planted = path.join(root, "planted.d");
      mkdirSync(planted);
      writeFileSync(path.join(planted, "keep.txt"), "k");
      const code = await new Promise<number>((resolve) => {
        const child = spawn("python3", ["-c", PYTHON_MKDIR_SCRIPT, planted, "private", "exclusive"]);
        child.on("close", (status) => resolve(status ?? -1));
      });
      expect(code).not.toBe(0);
      expect(readdirSync(planted)).toEqual(["keep.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("the clone is built inside the private directory and a swapped parent is refused by the rename", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agy-rename-"));
    try {
      const run = (...args: string[]) =>
        new Promise<number>((resolve) => {
          const child = spawn("python3", ["-c", PYTHON_RENAME_SCRIPT, ...args]);
          child.on("close", (status) => resolve(status ?? -1));
        });
      const work = path.join(root, "work");
      mkdirSync(work);
      mkdirSync(path.join(work, "clone"));
      writeFileSync(path.join(work, "clone", "f"), "x");
      const dest = path.join(root, "dest");
      mkdirSync(dest);
      // A link as the destination's parent, or as the source's parent, is never followed.
      const other = path.join(root, "other");
      mkdirSync(other);
      mkdirSync(path.join(other, "dest"));
      const linked = path.join(root, "linked");
      symlinkSync(other, linked);
      expect(await run(path.join(work, "clone"), path.join(linked, "dest"))).not.toBe(0);
      expect(await run(path.join(linked, "clone"), dest)).not.toBe(0);
      expect(readdirSync(path.join(other, "dest"))).toEqual([]);
      // A non-empty destination is refused; an empty one the caller created takes the clone.
      writeFileSync(path.join(dest, "squatter"), "s");
      expect(await run(path.join(work, "clone"), dest)).not.toBe(0);
      rmSync(path.join(dest, "squatter"));
      expect(await run(path.join(work, "clone"), dest)).toBe(0);
      expect(readFileSync(path.join(dest, "f"), "utf8")).toBe("x");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("an invalid temp id is refused before any realpath command", async () => {
    const seed = seedHosts();
    await expect(makeAdapter(seed, { tempId: () => "bad" }).seedContainerClone(request)).resolves.toEqual({
      status: "unknown",
      reason: "transport",
    });
    expect(seed.agy.realpathCalls).toEqual([]);
    const fetched = fetchHosts();
    await makeAdapter(fetched, { tempId: () => "bad" }).fetchCommitBack(request);
    expect(fetched.agy.realpathCalls).toEqual([]);
  });

  test("seed and fetch create every bundle path exclusively and never remove one that already exists", async () => {
    const srcBundle = `${SRC_DIR}/handoff.bundle`;
    const agyB64 = `${AGY_DIR}/handoff.b64`;
    const agyBundle = `${AGY_DIR}/handoff.bundle`;
    const ok = seedHosts();
    expect((await makeAdapter(ok).seedContainerClone(request)).status).toBe("seeded");
    expect(ok.source.exclusiveCalls).toEqual([["python3", "-c", PYTHON_CREATE_EXCLUSIVE_SCRIPT, srcBundle]]);
    expect(ok.agy.exclusiveCalls).toEqual([
      ["python3", "-c", PYTHON_CREATE_EXCLUSIVE_SCRIPT, agyB64],
      ["python3", "-c", PYTHON_CREATE_EXCLUSIVE_SCRIPT, agyBundle],
    ]);

    const existsOnSource = seedHosts({ source: { "create-exclusive": { exitCode: 1 } } });
    expect(await makeAdapter(existsOnSource).seedContainerClone(request)).toEqual({
      status: "refused",
      reason: "bundle-rejected",
    });
    expect(existsOnSource.source.keys()).toEqual(["rev-parse", "mkdir", "rm"]);
    expect(existsOnSource.source.argvOf("rm")).toEqual([tree(SRC_DIR)]);

    const existsOnAgy = seedHosts({
      agy: { "create-exclusive": (argv) => (argv[3] === agyBundle ? { exitCode: 1 } : {}) },
    });
    expect((await makeAdapter(existsOnAgy).seedContainerClone(request)).status).toBe("refused");
    expect(existsOnAgy.agy.argvOf("rm")).toEqual([tree(AGY_DIR)]);
    expect(existsOnAgy.agy.keys()).not.toContain("write-chunk");
  });

  test("seed removes the clone it initialised when fetch, checkout or the final head fails", async () => {
    const cases: Array<[Record<string, Reply>, string]> = [
      [{ fetch: { exitCode: 128 } }, "refused"],
      [{ checkout: { exitCode: 1 } }, "unknown"],
      [{ "rev-parse": { stdout: `${NEW_HEAD}\n` } }, "refused"],
    ];
    for (const [agyReplies, status] of cases) {
      const { source, agy } = seedHosts({ agy: agyReplies });
      const result = await makeAdapter({ source, agy }).seedContainerClone(request);
      expect(result.status).toBe(status);
      expect(agy.argvOf("rm")).toContainEqual(tree(CLONE));
    }

    const stuck = seedHosts({
      agy: { fetch: { exitCode: 128 }, rm: (argv) => (argv[3] === CLONE ? { exitCode: 1 } : {}) },
    });
    expect(await makeAdapter(stuck).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });
  });

  test("a temp file that cannot be removed does not leave a success", async () => {
    const removalFailures: Array<Partial<CommandRunResult>> = [
      { exitCode: 1 },
      { exitCode: null, errorCode: "timeout" },
      { exitCode: 0, signal: "SIGTERM" },
    ];
    for (const failure of removalFailures) {
      const seeded = seedHosts({ agy: { rm: failure } });
      expect(await makeAdapter(seeded).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });
      expect(seeded.agy.argvOf("rm")).toHaveLength(1);

      const sourceSide = seedHosts({ source: { rm: failure } });
      expect(await makeAdapter(sourceSide).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });

      const fetched = fetchHosts({ agy: { rm: failure } });
      expect(await makeAdapter(fetched).fetchCommitBack(request)).toEqual({ status: "unknown", reason: "transport" });

      const relaySide = fetchHosts({ relay: { rm: failure } });
      expect(await makeAdapter(relaySide).fetchCommitBack(request)).toEqual({ status: "unknown", reason: "transport" });
      expect(relaySide.relay.argvOf("rm")).toHaveLength(1);
    }
    const throwingRm = seedHosts({
      source: {
        rm: () => {
          throw new Error("boom");
        },
      },
    });
    expect(await makeAdapter(throwingRm).seedContainerClone(request)).toEqual({ status: "unknown", reason: "transport" });

    const refused = seedHosts({
      source: { "bundle list-heads": { stdout: `${NEW_HEAD} ${REF}\n` }, rm: { exitCode: 1 } },
    });
    expect(await makeAdapter(refused).seedContainerClone(request)).toEqual({ status: "refused", reason: "bundle-rejected" });
  });

  test("an invalid temp id is unknown and runs nothing", async () => {
    for (const tempId of ["short", "G".repeat(32), "0".repeat(33)]) {
      const { source, agy } = seedHosts();
      expect(await makeAdapter({ source, agy }, { tempId: () => tempId }).seedContainerClone(request)).toEqual({
        status: "unknown",
        reason: "transport",
      });
      expect(source.calls).toEqual([]);
      expect(agy.calls).toEqual([]);
    }
    const throwing = makeAdapter({}, {
      tempId: () => {
        throw new Error("no entropy");
      },
    });
    expect(await throwing.fetchCommitBack(request)).toEqual({ status: "unknown", reason: "transport" });
  });

  test("fetch returns nothing-to-fetch when the container head is still the expected parent", async () => {
    const { agy, relay } = fetchHosts({ agy: { "rev-parse": { stdout: `${PARENT}\n` } } });
    const result = await makeAdapter({ agy, relay }).fetchCommitBack(request);

    expect(result).toEqual({ status: "nothing-to-fetch" });
    expect(agy.keys()).toEqual(["rev-parse"]);
    expect(relay.calls).toEqual([]);
  });

  test("fetch refuses a non-descendant and a moved source branch", async () => {
    const missing = fetchHosts({ agy: { "rev-parse": { exitCode: 1 } } });
    expect(await makeAdapter(missing).fetchCommitBack(request)).toEqual({ status: "refused", reason: "missing-branch" });

    const garbage = fetchHosts({ agy: { "rev-parse": { stdout: "not-a-sha\n" } } });
    expect(await makeAdapter(garbage).fetchCommitBack(request)).toEqual({ status: "refused", reason: "bundle-rejected" });

    const diverged = fetchHosts({ agy: { "merge-base": { exitCode: 1 } } });
    expect(await makeAdapter(diverged).fetchCommitBack(request)).toEqual({ status: "refused", reason: "not-descendant" });
    expect(diverged.relay.calls).toEqual([]);

    const brokenAncestry = fetchHosts({ agy: { "merge-base": { exitCode: 128 } } });
    expect(await makeAdapter(brokenAncestry).fetchCommitBack(request)).toEqual({ status: "unknown", reason: "transport" });

    const relayDiverged = fetchHosts({ relay: { "merge-base": { exitCode: 1 } } });
    expect(await makeAdapter(relayDiverged).fetchCommitBack(request)).toEqual({ status: "refused", reason: "not-descendant" });
    expect(relayDiverged.relay.keys()).not.toContain("update-ref");

    for (const reply of [{ stdout: `${NEW_HEAD}\n` }, { exitCode: 1 }]) {
      const before = fetchHosts({ relay: { "rev-parse": reply } });
      expect(await makeAdapter(before).fetchCommitBack(request)).toEqual({ status: "refused", reason: "branch-moved" });
      expect(before.agy.keys()).toEqual(["rev-parse", "merge-base"]);
      expect(before.relay.keys()).toEqual(["rev-parse"]);
    }

    const after = fetchHosts({
      relay: { "rev-parse": (_argv, count) => ({ stdout: count === 1 ? `${PARENT}\n` : `${NEW_HEAD}\n` }) },
    });
    expect(await makeAdapter(after).fetchCommitBack(request)).toEqual({ status: "refused", reason: "branch-moved" });
    expect(after.relay.keys()).not.toContain("update-ref");

    const rejected = fetchHosts({ relay: { "bundle unbundle": { exitCode: 1 } } });
    expect(await makeAdapter(rejected).fetchCommitBack(request)).toEqual({ status: "refused", reason: "bundle-rejected" });
    expect(rejected.relay.keys()).not.toContain("update-ref");
  });

  test("fetch refuses a bundle that is empty, too large or names the wrong head", async () => {
    const empty = fetchHosts({ bundleBytes: 0 });
    expect(await makeAdapter(empty).fetchCommitBack(request)).toEqual({ status: "refused", reason: "bundle-empty" });

    const big = fetchHosts({ bundleBytes: MAX_FETCH_BUNDLE_BYTES + 1 });
    expect(await makeAdapter(big).fetchCommitBack(request)).toEqual({ status: "refused", reason: "bundle-too-large" });
    expect(big.agy.keys()).not.toContain("base64");

    const edge = fetchHosts({ bundleBytes: MAX_FETCH_BUNDLE_BYTES });
    expect((await makeAdapter(edge).fetchCommitBack(request)).status).toBe("fetched");

    const wrongHead = fetchHosts({ agy: { "bundle list-heads": { stdout: `${PARENT} ${REF}\n` } } });
    expect(await makeAdapter(wrongHead).fetchCommitBack(request)).toEqual({ status: "refused", reason: "bundle-rejected" });
    expect(wrongHead.relay.keys()).toEqual(["rev-parse"]);
  });

  test("fetch validates the fetched commits inside the relay before moving the ref", async () => {
    const cases: Array<[string, Record<string, Reply>, string]> = [
      [
        "too many commits",
        { "rev-list": (argv) => (argv.includes("--count") ? { stdout: `${MAX_FETCH_COMMITS + 1}\n` } : {}) },
        "too-many-commits",
      ],
      [
        "merge commit",
        {
          "rev-list": (argv) => {
            if (argv.includes("--count")) return { stdout: "2\n" };
            if (argv.includes("--min-parents=2")) return { stdout: `${COMMIT}\n` };
            return { stdout: `${COMMIT}\n${COMMIT}\n` };
          },
        },
        "merge-commit",
      ],
      ["outside owned", { "diff-tree": { stdout: diffEntry("apps/cli/src/other.ts") } }, "outside-owned"],
      ["sibling of an owned directory", { "diff-tree": { stdout: diffEntry("docs-extra/x.md") } }, "outside-owned"],
      [
        "dot-dot traversal out of an owned prefix",
        { "diff-tree": { stdout: diffEntry("docs/foo/../../outside.txt") } },
        "outside-owned",
      ],
      ["dot segment in a diff path", { "diff-tree": { stdout: diffEntry("docs/./outside.txt") } }, "outside-owned"],
      ["symlink", { "diff-tree": { stdout: diffEntry("docs/link", "120000") } }, "forbidden-mode"],
      ["gitlink", { "diff-tree": { stdout: diffEntry("docs/sub", "160000") } }, "forbidden-mode"],
      ["gitattributes", { "diff-tree": { stdout: diffEntry("docs/.gitattributes") } }, "forbidden-path"],
      ["gitmodules", { "diff-tree": { stdout: diffEntry(".gitmodules") } }, "forbidden-path"],
      ["githooks", { "diff-tree": { stdout: diffEntry("docs/.githooks/pre-commit") } }, "forbidden-path"],
      ["husky", { "diff-tree": { stdout: diffEntry("docs/.husky/pre-commit") } }, "forbidden-path"],
      ["lane plumbing", { "diff-tree": { stdout: diffEntry("docs/.LANE/brief.md") } }, "forbidden-path"],
      [
        "second entry outside",
        {
          "diff-tree": {
            stdout: diffEntry("docs/a.md") + diffEntry("packages/work-execution/src/owned.ts") + diffEntry("x/y.ts"),
          },
        },
        "outside-owned",
      ],
    ];
    for (const [name, relayReplies, reason] of cases) {
      const { agy, relay } = fetchHosts({ relay: relayReplies });
      const result = await makeAdapter({ agy, relay }).fetchCommitBack(request);
      expect(result, name).toEqual({ status: "refused", reason });
      expect(relay.keys(), name).not.toContain("update-ref");
    }

    const ok = fetchHosts({
      relay: {
        "diff-tree": {
          stdout:
            diffEntry("docs/guide/a.md") +
            diffEntry("packages/work-execution/src/owned.ts", "100755") +
            `:100644 000000 ${"1".repeat(40)} ${"0".repeat(40)} D\0docs/old.md\0`,
        },
      },
    });
    expect((await makeAdapter(ok).fetchCommitBack(request)).status).toBe("fetched");

    const malformed = fetchHosts({ relay: { "diff-tree": { stdout: ":100644 garbage\0docs/a.md\0" } } });
    expect(await makeAdapter(malformed).fetchCommitBack(request)).toEqual({ status: "unknown", reason: "transport" });
  });

  test("fetch refuses unsafe request values before any command", async () => {
    const cases: Array<Partial<AgyBranchHandoffRequest>> = [
      { branchName: "HEAD" },
      { expectedParentHead: "A".repeat(40) },
      { relayBarePath: "relay.git" },
      { relayTempDir: "/a/../b" },
      { relayTempDir: RELAY },
      { agyClonePath: `${GUARD}/clone` },
      { ownedPaths: [] },
      { ownedPaths: ["/abs"] },
      { ownedPaths: ["a/../b"] },
      { ownedPaths: [""] },
      { ownedPaths: ["a\nb"] },
      { ownedPaths: [42 as unknown as string] },
      { ownedPaths: "docs/" as unknown as readonly string[] },
    ];
    for (const patch of cases) {
      const { agy, relay } = fetchHosts();
      const result = await makeAdapter({ agy, relay }).fetchCommitBack({ ...request, ...patch });
      expect(result.status, JSON.stringify(patch)).toBe("refused");
      expect(agy.calls).toEqual([]);
      expect(relay.calls).toEqual([]);
    }
  });

  test("fetch compare-and-swaps the source ref only for a strict descendant and never force-updates", async () => {
    const { agy, relay } = fetchHosts();
    const result = await makeAdapter({ agy, relay }).fetchCommitBack(request);

    expect(result).toEqual({ status: "fetched", newHead: NEW_HEAD });
    const updates = relay.argvOf("update-ref");
    expect(updates).toEqual([hardenedGitArgv(RELAY, ["update-ref", "--no-deref", REF, NEW_HEAD, PARENT])]);
    expect(relay.keys().indexOf("update-ref")).toBeGreaterThan(relay.keys().indexOf("diff-tree"));
    expect(relay.keys().indexOf("update-ref")).toBeGreaterThan(relay.keys().indexOf("bundle unbundle"));
    expect(relay.keys()).not.toContain("symbolic-ref");
    expect(relay.keys()).not.toContain("restore");

    const agyBundle = `${AGY_DIR}/handoff.bundle`;
    const relayBundle = `${RELAY_DIR}/handoff.bundle`;
    const relayB64 = `${RELAY_DIR}/handoff.b64`;
    expect(agy.argvOf("bundle create")).toEqual([
      hardenedGitArgv(CLONE, ["bundle", "create", agyBundle, `${PARENT}..${REF}`]),
    ]);
    expect(agy.argvOf("bundle list-heads")).toEqual([hardenedGitArgv(CLONE, ["bundle", "list-heads", agyBundle, REF])]);
    expect(relay.argvOf("bundle unbundle")).toEqual([hardenedGitArgv(RELAY, ["bundle", "unbundle", relayBundle])]);
    expect(relay.argvOf("write-chunk")).toEqual([["python3", "-c", PYTHON_WRITE_CHUNK_SCRIPT, relayB64, "first"]]);
    expect(relay.argvOf("python3")).toEqual([["python3", "-c", PYTHON_DECODE_SCRIPT, relayB64, relayBundle]]);
    expect(agy.argvOf("rm")).toEqual([tree(AGY_DIR)]);
    expect(relay.argvOf("rm")).toEqual([tree(RELAY_DIR)]);
    for (const call of [...agy.calls, ...relay.calls]) {
      expect(call.argv).not.toContain("--force");
      expect(call.argv.some((element) => element.startsWith("+"))).toBe(false);
    }

    const rejected = fetchHosts({ relay: { "update-ref": { exitCode: 1 } } });
    expect(await makeAdapter(rejected).fetchCommitBack(request)).toEqual({ status: "refused", reason: "update-rejected" });

    const failedUpdate = fetchHosts({ relay: { "update-ref": { exitCode: 128 } } });
    expect(await makeAdapter(failedUpdate).fetchCommitBack(request)).toEqual({ status: "unknown", reason: "transport" });

    const unknownUpdate = fetchHosts({ relay: { "update-ref": { exitCode: null, errorCode: "timeout" } } });
    expect(await makeAdapter(unknownUpdate).fetchCommitBack(request)).toEqual({ status: "unknown", reason: "timeout" });
  });

  test("fetch returns unknown on timeout, max-buffer, and spawn-error and still removes temp files", async () => {
    for (const [, failure, reason] of failing) {
      const first = fetchHosts({ agy: { "rev-parse": failure } });
      expect(await makeAdapter(first).fetchCommitBack(request)).toEqual({ status: "unknown", reason });
      expect(first.relay.calls).toEqual([]);

      const afterBundle = fetchHosts({ agy: { stat: failure } });
      expect(await makeAdapter(afterBundle).fetchCommitBack(request)).toEqual({ status: "unknown", reason });
      expect(afterBundle.agy.argvOf("rm")).toEqual([tree(AGY_DIR)]);

      const unbundle = fetchHosts({ relay: { "bundle unbundle": failure } });
      expect(await makeAdapter(unbundle).fetchCommitBack(request)).toEqual({ status: "unknown", reason });
      expect(unbundle.relay.argvOf("rm")).toHaveLength(1);
      expect(unbundle.relay.keys()).not.toContain("update-ref");
    }
  });

  test("git argv is hardened and no shell pipeline is built from the request", async () => {
    const seed = seedHosts();
    await makeAdapter(seed).seedContainerClone(request);
    const already = seedHosts({ agy: { test: { exitCode: 0 } } });
    await makeAdapter(already).seedContainerClone(request);
    const fetched = fetchHosts();
    await makeAdapter(fetched).fetchCommitBack(request);

    const calls = [...seed.source.calls, ...seed.agy.calls, ...already.agy.calls, ...fetched.agy.calls, ...fetched.relay.calls];
    expect(calls.length).toBeGreaterThan(30);
    for (const argv of [...seed.agy.realpathCalls, ...fetched.agy.realpathCalls]) {
      expect(argv.slice(0, 3)).toEqual(["realpath", "-m", "--"]);
      expect(argv).toHaveLength(4);
    }
    for (const { argv, options } of calls) {
      expect(["sh", "bash", "zsh"]).not.toContain(argv[0]);
      expect(options?.timeoutMs).toBe(HANDOFF_TIMEOUT_MS);
      expect(options).not.toHaveProperty("env");
      expect(options).not.toHaveProperty("cwd");
      if (argv[0] === "env") {
        const repo = argv[argv.indexOf("-C") + 1] ?? "";
        const git = hardenedGitArgv(repo, argv.slice(HARDENED_PREFIX_LENGTH));
        expect(argv).toEqual(argv.includes("fetch") ? fromLocalBundle(git) : git);
        expect(argv.slice(HARDENED_PREFIX_LENGTH)).not.toContain("-c");
        continue;
      }
      expect(["test", "write-chunk", "python3", "stat", "base64", "rm", "mkdir"]).toContain(argv[0]);
      for (const element of argv) {
        if (argv[0] === "python3" && element === argv[2]) {
          expect(ALL_SCRIPTS).toContain(element);
          continue;
        }
        expect(element).not.toMatch(/[|;`$><]/);
      }
    }
  });

  test("the constructor rejects a guard root or seed cap it cannot honour", () => {
    const deps = { source: new FakeHost(), agy: new FakeHost(), relay: new FakeHost(), guardRoot: GUARD };
    expect(() => new AgyBranchHandoffAdapter({ ...deps, guardRoot: "guard" })).toThrow(RangeError);
    expect(() => new AgyBranchHandoffAdapter({ ...deps, guardRoot: "/a/../b" })).toThrow(RangeError);
    for (const seedMaxBundleBytes of [0, -1, 1.5, Number.NaN, 64 * 1024 * 1024]) {
      expect(() => new AgyBranchHandoffAdapter({ ...deps, seedMaxBundleBytes })).toThrow(RangeError);
    }
    expect(() => new AgyBranchHandoffAdapter({ ...deps, seedMaxBundleBytes: 40 * 1024 * 1024 })).not.toThrow();
  });

  test("the write scripts never follow a link swapped in after the path was checked", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agy-nofollow-"));
    try {
      const real = path.join(root, "real");
      const victim = path.join(root, "victim.txt");
      mkdirSync(real);
      writeFileSync(victim, "keep\n");
      const target = path.join(real, "out.b64");
      const run = async (script: string, ...args: string[]) => {
        try {
          await promisify(execFile)("python3", ["-c", script, ...args], { encoding: "utf8" });
          return 0;
        } catch (error) {
          return (error as { code?: number }).code ?? 1;
        }
      };
      // A link as the last component: neither create, write nor decode may follow it.
      symlinkSync(victim, target);
      expect(await run(PYTHON_CREATE_EXCLUSIVE_SCRIPT, target)).not.toBe(0);
      expect(await run(PYTHON_WRITE_CHUNK_SCRIPT, target, "first")).not.toBe(0);
      expect(await run(PYTHON_DECODE_SCRIPT, target, path.join(real, "bundle"))).not.toBe(0);
      expect(readFileSync(victim, "utf8")).toBe("keep\n");
      // A link as a parent directory: the walk refuses it as well.
      const linked = path.join(root, "linked");
      symlinkSync(real, linked);
      expect(await run(PYTHON_CREATE_EXCLUSIVE_SCRIPT, path.join(linked, "new.b64"))).not.toBe(0);
      expect(readdirSync(real)).toEqual(["out.b64"]);
      const linkedBefore = readdirSync(real).length;
      expect(linkedBefore).toBe(1);
      // A link at decode's destination, and parent-directory links for write and decode.
      const src = path.join(real, "src.b64");
      writeFileSync(src, Buffer.from("hi").toString("base64"));
      const dest = path.join(real, "dest.bundle");
      symlinkSync(victim, dest);
      expect(await run(PYTHON_DECODE_SCRIPT, src, dest)).not.toBe(0);
      expect(readFileSync(victim, "utf8")).toBe("keep\n");
      expect(await run(PYTHON_WRITE_CHUNK_SCRIPT, path.join(linked, "src.b64"), "first")).not.toBe(0);
      expect(await run(PYTHON_DECODE_SCRIPT, path.join(linked, "src.b64"), path.join(real, "x.bundle"))).not.toBe(0);
      expect(await run(PYTHON_DECODE_SCRIPT, src, path.join(linked, "x.bundle"))).not.toBe(0);
      expect(await run(PYTHON_STAT_SCRIPT, target)).not.toBe(0);
      expect(await run(PYTHON_BASE64_SCRIPT, path.join(linked, "src.b64"))).not.toBe(0);
      // The bundle-path swap: a private directory replaced by a link is never entered, made over or removed through.
      const privateDirectory = path.join(real, "priv.d");
      expect(await run(PYTHON_MKDIR_SCRIPT, privateDirectory, "private", "exclusive")).toBe(0);
      expect(await run(PYTHON_MKDIR_SCRIPT, privateDirectory, "private", "exclusive")).not.toBe(0);
      rmSync(privateDirectory, { recursive: true });
      const elsewhere = path.join(root, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(path.join(elsewhere, "keep.txt"), "k");
      symlinkSync(elsewhere, privateDirectory);
      expect(await run(PYTHON_MKDIR_SCRIPT, privateDirectory, "private", "exclusive")).not.toBe(0);
      expect(await run(PYTHON_CREATE_EXCLUSIVE_SCRIPT, path.join(privateDirectory, "handoff.bundle"))).not.toBe(0);
      expect(await run(PYTHON_MKDIR_SCRIPT, path.join(linked, "sub"), "public", "exclusive")).not.toBe(0);
      expect(await run(PYTHON_RMTREE_SCRIPT, path.join(linked, "priv.d"))).not.toBe(0);
      expect(await run(PYTHON_RMTREE_SCRIPT, privateDirectory)).toBe(0);
      expect(readdirSync(elsewhere)).toEqual(["keep.txt"]);
      rmSync(privateDirectory, { force: true });
      rmSync(dest);
      rmSync(src);
      // The same scripts work on a plain path.
      const plain = path.join(real, "plain.b64");
      expect(await run(PYTHON_CREATE_EXCLUSIVE_SCRIPT, plain)).toBe(0);
      expect(readFileSync(plain, "utf8")).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("a real git round trip seeds a clone and moves the relay ref only for owned commits", async () => {
    const execFileAsync = (file: string, args: readonly string[]) =>
      promisify(execFile)(file, args, { encoding: "utf8" });
    const localExecutor: CommandExecutorPort = {
      run: (argv, options) =>
        new Promise((resolve) => {
          const child = spawn(argv[0] ?? "", argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
          const out: Buffer[] = [];
          const err: Buffer[] = [];
          child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
          child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
          child.on("error", () =>
            resolve({ exitCode: null, signal: null, stdout: "", stderr: "", errorCode: "spawn-error" }),
          );
          child.on("close", (code, signal) =>
            resolve({
              exitCode: code,
              signal,
              stdout: Buffer.concat(out).toString("utf8"),
              stderr: Buffer.concat(err).toString("utf8"),
            }),
          );
          child.stdin.on("error", () => undefined);
          child.stdin.end(options?.input ?? "");
        }),
    };
    const git = async (cwd: string, ...args: string[]): Promise<string> => {
      const { stdout } = await execFileAsync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
      return stdout.trim();
    };
    const root = mkdtempSync(path.join(tmpdir(), "agy-handoff-"));
    try {
      const relay = path.join(root, "relay.git");
      const work = path.join(root, "work");
      const [srcTmp, relayTmp, agyTmp, agyRoot] = ["srctmp", "relaytmp", "agytmp", "agy"].map((name) =>
        path.join(root, name),
      ) as [string, string, string, string];
      for (const dir of [srcTmp, relayTmp, agyTmp, agyRoot]) mkdirSync(dir);
      await execFileAsync("git", ["init", "-q", "--bare", relay]);
      await execFileAsync("git", ["init", "-q", "-b", "main", work]);
      writeFileSync(path.join(work, "a.txt"), "one\n");
      await git(work, "add", "a.txt");
      await git(work, "commit", "-qm", "one");
      await git(work, "checkout", "-q", "-b", BRANCH);
      const parent = await git(work, "rev-parse", "HEAD");
      await git(work, "push", "-q", relay, `${parent}:${REF}`);

      const adapter = new AgyBranchHandoffAdapter({
        source: localExecutor,
        agy: localExecutor,
        relay: localExecutor,
        guardRoot: GUARD,
      });
      const real: AgyBranchHandoffRequest = {
        sourceRepoPath: relay,
        sourceTempDir: srcTmp,
        relayBarePath: relay,
        relayTempDir: relayTmp,
        agyClonePath: path.join(agyRoot, "clone"),
        agyTempDir: agyTmp,
        branchName: BRANCH,
        expectedParentHead: parent,
        ownedPaths: ["docs/"],
      };
      expect(await adapter.seedContainerClone(real)).toEqual({ status: "seeded", head: parent });
      expect(await adapter.seedContainerClone(real)).toEqual({ status: "already-seeded", head: parent });
      expect(await adapter.fetchCommitBack(real)).toEqual({ status: "nothing-to-fetch" });
      expect(readdirSync(srcTmp)).toEqual([]);
      expect(readdirSync(agyTmp)).toEqual([]);

      // A dirty checked-out worktree: uncommitted edits and untracked files are not part of the
      // branch, so fetch sees nothing to move and the relay ref stays put.
      const clone = real.agyClonePath;
      writeFileSync(path.join(clone, "a.txt"), "dirty\n");
      writeFileSync(path.join(clone, "untracked.txt"), "u\n");
      expect(await adapter.fetchCommitBack(real)).toEqual({ status: "nothing-to-fetch" });
      expect(await git(relay, "rev-parse", REF)).toBe(parent);
      await git(clone, "checkout", "-q", "--", "a.txt");
      rmSync(path.join(clone, "untracked.txt"));

      mkdirSync(path.join(clone, "docs"));
      writeFileSync(path.join(clone, "docs", "x.md"), "x\n");
      await git(clone, "add", "docs/x.md");
      await git(clone, "commit", "-qm", "owned");
      const owned = await git(clone, "rev-parse", "HEAD");
      expect(await adapter.fetchCommitBack(real)).toEqual({ status: "fetched", newHead: owned });
      expect(await git(relay, "rev-parse", REF)).toBe(owned);
      expect(readdirSync(relayTmp)).toEqual([]);
      expect(readdirSync(agyTmp)).toEqual([]);

      writeFileSync(path.join(clone, "outside.txt"), "y\n");
      await git(clone, "add", "outside.txt");
      await git(clone, "commit", "-qm", "outside");
      const next = { ...real, expectedParentHead: owned };
      expect(await adapter.fetchCommitBack(next)).toEqual({ status: "refused", reason: "outside-owned" });
      expect(await git(relay, "rev-parse", REF)).toBe(owned);
      expect(await adapter.fetchCommitBack({ ...next, ownedPaths: ["outside.txt"] })).toEqual({
        status: "fetched",
        newHead: await git(clone, "rev-parse", "HEAD"),
      });
      expect(readdirSync(relayTmp)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
