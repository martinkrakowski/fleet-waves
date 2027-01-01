// Adapter tests for LaneDiffCheckAdapter over a real throwaway git
// repository, through the local command executor. The same scenarios as
// tests/lane-diff-check.test.sh must reach the same verdicts. The fake
// credential is assembled at run time from harmless parts.

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vitest";

import { LaneDiffCheckAdapter } from "../LaneDiffCheckAdapter.adapter.js";
import { LocalExecutor } from "../LocalExecutor.adapter.js";

const tok = `ghp_${"abcdefghij"}${"0123456789"}`;
const PREFIXES = ["packages/x"];

const dirs: string[] = [];

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "lane-diff-check-adapter-"));
  dirs.push(repo);
  const run = (args: string[], cwd = repo) =>
    execFileSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
  run(["git", "init", "-q", "."]);
  run(["git", "config", "user.email", "t@example.invalid"]);
  run(["git", "config", "user.name", "t"]);
  writeFileSync(join(repo, ".gitignore"), "/.lane/\n");
  execFileSync("mkdir", [
    "-p",
    join(repo, "packages/x/src"),
    join(repo, ".github/workflows"),
  ]);
  writeFileSync(join(repo, "packages/x/src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, ".github/workflows/gate.yml"), "name: gate\n");
  run(["git", "add", "."]);
  run(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
  run(["git", "tag", "base"]);
  return repo;
}

// The scripted-executor tests below pin the per-call argv shape, so they run the reference strategy.
const PER_CALL = { strategy: "per-call" } as const;

const adapter = new LaneDiffCheckAdapter(new LocalExecutor());

function git(repo: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: repo });
}

/** The base tag's full commit sha: the only shape the adapter accepts. */
function base(repo: string): string {
  return execFileSync("git", ["rev-parse", "base"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
}

afterAll(() => {
  for (const repo of dirs) rmSync(repo, { recursive: true, force: true });
});

describe("LaneDiffCheckAdapter", () => {
  it("an untouched worktree is clean", async () => {
    const repo = makeRepo();
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(result).toEqual({ outcome: "clean" });
  });

  it("an ordinary source change is clean", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/a.ts"), "export const a = 2;\n");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(result).toEqual({ outcome: "clean" });
  });

  it("an untracked file with a token-shaped string is a finding without the value", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/b.ts"), `const t = "${tok}";\n`);
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/b.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a changed workflow is a protected-path finding", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".github/workflows/gate.yml"), "name: gate2\n");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      { path: ".github/workflows/gate.yml", rule: "outside-allowed-paths" },
      { path: ".github/workflows/gate.yml", rule: "protected-path" },
    ]);
  });

  it("a protected lockfile under an allowed prefix is refused", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/yarn.lock"), "# lockfile\n");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      { path: "packages/x/yarn.lock", rule: "protected-path" },
    ]);
  });

  it("a deleted file under an allowed prefix passes", async () => {
    const repo = makeRepo();
    rmSync(join(repo, "packages/x/src/a.ts"));
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(result).toEqual({ outcome: "clean" });
  });

  it("a path outside every prefix is refused as outside-allowed-paths", async () => {
    const repo = makeRepo();
    execFileSync("mkdir", ["-p", join(repo, "docs")]);
    writeFileSync(join(repo, "docs/notes.md"), "n\n");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      { path: "docs/notes.md", rule: "outside-allowed-paths" },
    ]);
  });

  it("a staged rename away from a protected path is still a protected-path finding", async () => {
    const repo = makeRepo();
    git(repo, "mv", ".github/workflows/gate.yml", "packages/x/gate.yml");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      { path: ".github/workflows/gate.yml", rule: "outside-allowed-paths" },
      { path: ".github/workflows/gate.yml", rule: "protected-path" },
    ]);
  });

  it("a failed git collection fails closed as an error", async () => {
    const repo = makeRepo();
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      // A well-formed commit sha that does not exist: git itself fails.
      baseCommit: "a".repeat(40),
      allowedPathPrefixes: PREFIXES,
    });
    expect(result.outcome).toBe("error");
  });

  it("a baseCommit that is not a commit object name is refused before any git call", async () => {
    const repo = makeRepo();
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: "--output=/tmp/x",
      allowedPathPrefixes: PREFIXES,
    });
    expect(result).toEqual({
      outcome: "error",
      reason: "invalid-base-commit",
    });
  });

  it("an explicitly allowed .github prefix lifts the protection", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".github/workflows/gate.yml"), "name: gate2\n");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: [".github"],
    });
    expect(result).toEqual({ outcome: "clean" });
  });

  it("findings never carry file content", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/b.ts"), `const t = "${tok}";\n`);
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(JSON.stringify(result)).not.toContain("abcdefghij");
  });

  it("a committed .github change and a committed secret are both findings (O14d1 B1)", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".github/x.yml"), "name: x\n");
    writeFileSync(join(repo, "packages/x/src/s.ts"), `const t = "${tok}";\n`);
    git(repo, "add", "-A");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "wip");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        { path: ".github/x.yml", rule: "outside-allowed-paths" },
        { path: ".github/x.yml", rule: "protected-path" },
        {
          path: "packages/x/src/s.ts",
          line: 1,
          rule: "secret-pattern:github-token",
        },
      ]),
    );
  });

  it("a secret staged and then reverted in the worktree is still a finding (O14d1 S1b)", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/a.ts"), `const t = "${tok}";\n`);
    git(repo, "add", "packages/x/src/a.ts");
    execFileSync(
      "git",
      ["restore", "--worktree", "--source=HEAD", "packages/x/src/a.ts"],
      { cwd: repo },
    );
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("an added line starting with '++ ' is content, never a file header (O14d1 B2)", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, "packages/x/src/a.ts"),
      `export const a = 2;\n++ x\nconst t = "${tok}";\n`,
    );
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 3,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a tab in a changed file name fails closed without echoing the path (O14d1 B3)", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, `packages/x/src/with${"\t"}tab.ts`), "x\n");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(result).toEqual({
      outcome: "error",
      reason: "unsupported-path-characters",
    });
    expect(JSON.stringify(result)).not.toContain("tab");
  });

  it("a hostile local git config cannot change the parser input (O14d1 S1)", async () => {
    const repo = makeRepo();
    git(repo, "config", "color.ui", "always");
    git(repo, "config", "diff.noprefix", "true");
    git(repo, "config", "diff.mnemonicPrefix", "true");
    writeFileSync(join(repo, "packages/x/src/b.ts"), `const t = "${tok}";\n`);
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/b.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a tracked file named with a space is scanned despite the diff header TAB (O14d1 R3)", async () => {
    const repo = makeRepo();
    // Tracked and clean in the index; the secret exists in the worktree
    // only, so the worktree content scan is what catches it.
    const spaced = "packages/x/a b.ts";
    writeFileSync(join(repo, spaced), "export const a = 1;\n");
    git(repo, "add", "--", spaced);
    git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "spaced");
    writeFileSync(join(repo, spaced), `const t = "${tok}";\n`);
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/a b.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a `* -diff` .gitattributes cannot hide a secret, and .gitattributes itself is protected (O14d1 R3)", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/.gitattributes"), "* -diff\n");
    git(repo, "add", "packages/x/.gitattributes");
    writeFileSync(join(repo, "packages/x/src/a.ts"), `const t = "${tok}";\n`);
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        {
          path: "packages/x/src/a.ts",
          line: 1,
          rule: "secret-pattern:github-token",
        },
        { path: "packages/x/.gitattributes", rule: "protected-path" },
      ]),
    );
  });

  it("a NUL byte cannot make a tracked file's secret invisible (O14d1 R3)", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, "packages/x/src/a.ts"),
      `before${"\0"}after\nconst t = "${tok}";\n`,
    );
    git(repo, "add", "packages/x/src/a.ts");
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 2,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a secret staged then deleted from the worktree (MD) is scanned from the index blob", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/a.ts"), `const t = "${tok}";\n`);
    git(repo, "add", "packages/x/src/a.ts");
    rmSync(join(repo, "packages/x/src/a.ts"));
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a staged add then worktree deletion (AD) is scanned from the index blob", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/n.ts"), `const t = "${tok}";\n`);
    git(repo, "add", "packages/x/src/n.ts");
    rmSync(join(repo, "packages/x/src/n.ts"));
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/n.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("an executor that ignores cwd still yields the right findings, with -C and an absolute cat path", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/b.ts"), `const t = "${tok}";\n`);
    const gitArgvs: string[][] = [];
    const catArgvs: string[][] = [];
    // The fake ignores `cwd` completely and always spawns in an unrelated
    // directory, like a batch-mode ssh transport would.
    const oblivious = {
      async run(argv: readonly string[], options?: { cwd?: string; input?: string }) {
        if (argv[0] === "env") gitArgvs.push([...argv]);
        if (argv[0] === "cat") catArgvs.push([...argv]);
        try {
          const out = execFileSync(argv[0], argv.slice(1), {
            cwd: tmpdir(),
            encoding: "utf8",
            ...(options?.input !== undefined ? { input: options.input } : {}),
          });
          return { exitCode: 0, signal: null, stdout: out, stderr: "" };
        } catch (error) {
          // A non-zero exit is an answer (`test -L` on a regular file), not
          // a transport error, exactly as the real executors report it.
          const status = (error as { status?: number }).status ?? 1;
          return { exitCode: status, signal: null, stdout: "", stderr: "" };
        }
      },
    };
    const obliviousAdapter = new LaneDiffCheckAdapter(oblivious, PER_CALL);
    const result = await obliviousAdapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/b.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
    expect(gitArgvs.length).toBeGreaterThan(0);
    for (const argv of gitArgvs) {
      // The hardened overrides travel inside the argv, so they reach a
      // remote git that never sees the executor's environment.
      expect(argv.slice(0, 6)).toEqual([
        "env",
        "GIT_NO_REPLACE_OBJECTS=1",
        expect.stringMatching(/^GIT_GRAFT_FILE=\/nonexistent\//),
        "GIT_NO_LAZY_FETCH=1",
        "GIT_ALLOW_PROTOCOL=none",
        "git",
      ]);
      expect(argv.slice(6, 9)).toEqual(["--no-replace-objects", "-C", repo]);
    }
    for (const argv of catArgvs) {
      expect(argv[0]).toBe("cat");
      expect(argv[1]).toBe("--");
      expect(argv[2]).toBe(join(repo, "packages/x/src/b.ts"));
      expect(argv[2]).toMatch(/^\//);
    }
  });

  it("an untracked symbolic link is a symlink finding even when its target stays reachable (KF-27; review of #129)", async () => {
    const repo = makeRepo();
    const outside = mkdtempSync(join(tmpdir(), "lane-diff-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), `const t = "${tok}";\n`);
      symlinkSync(
        join(outside, "secret.txt"),
        join(repo, "packages/x/src/link.ts"),
      );
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      // The link's target TEXT (the path string) is scanned, never the
      // target's contents, and the link itself is a finding.
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        { path: "packages/x/src/link.ts", rule: "symlink" },
      ]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a link whose target text is secret-shaped is still found, alongside the symlink finding (review of #129)", async () => {
    const repo = makeRepo();
    symlinkSync(`/tmp/${tok}`, join(repo, "packages/x/src/link.ts"));
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual([
      {
        path: "packages/x/src/link.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
      { path: "packages/x/src/link.ts", rule: "symlink" },
    ]);
  });

  it("a `test -L` that gives no answer (ssh exit 255) fails closed (re-check of #129)", async () => {
    const repo = makeRepo();
    // The link text is secret-shaped and its target is a harmless file, so
    // following the link would scan the target and come back clean.
    const outside = mkdtempSync(join(tmpdir(), "lane-diff-outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, tok), "harmless\n");
    symlinkSync(join(outside, tok), join(repo, "packages/x/src/link.ts"));
    const flaky = {
      async run(argv: readonly string[], options?: { cwd?: string }) {
        if (argv[0] === "test" && argv[1] === "-L")
          return { exitCode: 255, signal: null, stdout: "", stderr: "" };
        return new LocalExecutor().run(argv, options);
      },
    };
    const result = await new LaneDiffCheckAdapter(flaky, PER_CALL).checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(result.outcome).toBe("error");
  });

  it("a link to a FIFO is read as link text and never blocks on the pipe (review of #129)", async () => {
    // git lists no bare FIFO as a change, but it does list a link to one;
    // `cat` would wait on the pipe until the executor's timeout.
    const repo = makeRepo();
    const fifo = join(repo, "pipe");
    execFileSync("mkfifo", [fifo]);
    writeFileSync(join(repo, ".git/info/exclude"), "pipe\n");
    symlinkSync(fifo, join(repo, "packages/x/src/pipe.ts"));
    const result = await adapter.checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: PREFIXES,
    });
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    // The link is read as link text (no pipe stall) and is itself a
    // symlink finding.
    expect(result.findings).toEqual([
      { path: "packages/x/src/pipe.ts", rule: "symlink" },
    ]);
  }, 10_000);

  it("a repository-local clean filter cannot hide a staged secret (O14d1 R3)", async () => {
    const repo = makeRepo();
    git(repo, "config", "filter.x.clean", "cat /dev/null");
    writeFileSync(join(repo, "packages/x/.gitattributes"), "*.ts filter=x\n");
    git(repo, "add", "packages/x/.gitattributes");
    writeFileSync(join(repo, "packages/x/src/a.ts"), `const t = "${tok}";\n`);
    git(repo, "add", "packages/x/src/a.ts");
    const result = await adapter.checkLaneDiff(
      {
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      },
    );
    if (result.outcome !== "findings")
      throw new Error(`expected findings, got ${result.outcome}`);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        {
          path: "packages/x/src/a.ts",
          line: 1,
          rule: "secret-pattern:github-token",
        },
      ]),
    );
  });

  /** An executor that records every argv and otherwise behaves locally. */
  function recordingAdapter() {
    const argvs: string[][] = [];
    const local = new LocalExecutor();
    const executor = {
      async run(argv: readonly string[], options?: { cwd?: string }) {
        argvs.push([...argv]);
        return local.run(argv, options as never);
      },
    };
    return { argvs, adapter: new LaneDiffCheckAdapter(executor, PER_CALL) };
  }

  /** A repo whose base already holds a fixture line in packages/x/src/a.ts. */
  function makeFixtureRepo(): string {
    const repo = mkdtempSync(join(tmpdir(), "lane-diff-check-adapter-"));
    dirs.push(repo);
    const run = (args: string[], cwd = repo) =>
      execFileSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
    run(["git", "init", "-q", "."]);
    run(["git", "config", "user.email", "t@example.invalid"]);
    run(["git", "config", "user.name", "t"]);
    execFileSync("mkdir", ["-p", join(repo, "packages/x/src")]);
    writeFileSync(
      join(repo, "packages/x/src/a.ts"),
      `export const a = 1;\n${`const fixture = "${tok}";`}\n`,
    );
    run(["git", "add", "."]);
    run(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    run(["git", "tag", "base"]);
    return repo;
  }

  describe("KF-27: base-line allowance, symlinks, helper config keys", () => {
    it("the base blob is probed and read through a verified object walk", async () => {
      const repo = makeFixtureRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nexport const a = 2;\n`,
      );
      const sha = base(repo);
      const { argvs, adapter: recording } = recordingAdapter();
      const result = await recording.checkLaneDiff({
        worktreePath: repo,
        baseCommit: sha,
        allowedPathPrefixes: PREFIXES,
      });
      expect(result).toEqual({ outcome: "clean" });
      const catFileArgvs = argvs.filter((argv) => argv.includes("cat-file"));
      expect(
        catFileArgvs.some(
          (argv) =>
            argv.includes("-e") &&
            argv.includes(`${sha}:packages/x/src/a.ts`),
        ),
      ).toBe(true);
      // The walk verifies every object: the commit and the blob re-hashed,
      // the trees listed and round-tripped through mktree.
      expect(argvs.some((argv) => argv.includes("ls-tree"))).toBe(true);
      expect(argvs.some((argv) => argv.includes("mktree"))).toBe(true);
      expect(
        argvs.some(
          (argv) =>
            argv.includes("hash-object") && argv.includes("--stdin"),
        ),
      ).toBe(true);
      expect(
        catFileArgvs.some(
          (argv) => argv.includes("blob") && !argv.includes("-e"),
        ),
      ).toBe(true);
    });

    it("a file the base never had gets no excuse, even though it is committed", async () => {
      const repo = makeRepo();
      writeFileSync(join(repo, "packages/x/src/n.ts"), `const t = "${tok}";\n`);
      git(repo, "add", "-A");
      git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "new");
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/n.ts",
          line: 1,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("a base blob read that fails after a successful probe excuses nothing", async () => {
      const repo = makeFixtureRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nexport const a = 2;\n`,
      );
      const sha = base(repo);
      const local = new LocalExecutor();
      const brokenRead = {
        async run(argv: readonly string[], options?: { cwd?: string }) {
          const outcome = await local.run(argv, options as never);
          // Any base blob read through the verified walk fails: the fixture
          // line is then NOT excused (baseLines null), never an error. Only
          // the bare-id blob read breaks — the index blob read (`:<path>`)
          // must keep working.
          if (
            argv.includes("cat-file") &&
            argv.includes("blob") &&
            argv.some((arg) => /^[0-9a-f]{40,64}$/.test(arg))
          ) {
            return { ...outcome, exitCode: 1, stdout: "", stderr: "" };
          }
          return outcome;
        },
      };
      const result = await new LaneDiffCheckAdapter(brokenRead, PER_CALL).checkLaneDiff({
        worktreePath: repo,
        baseCommit: sha,
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/a.ts",
          line: 2,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("a base-line fixture the base already had passes; a second copy beyond the base count fails", async () => {
      // CL-2 shape: a touched file whose base already has fixture lines.
      const repo = makeFixtureRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nexport const a = 2;\n`,
      );
      const clean = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      expect(clean).toEqual({ outcome: "clean" });
      // One more copy of the same line than the base holds: the copy fails.
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nconst fixture = "${tok}";\n`,
      );
      const copied = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      if (copied.outcome !== "findings")
        throw new Error(`expected findings, got ${copied.outcome}`);
      expect(copied.findings).toEqual([
        {
          path: "packages/x/src/a.ts",
          line: 3,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("a replace ref forging the base blob excuses nothing", async () => {
      const repo = makeRepo();
      // The real base blob is clean; the lane adds a fixture line and plants
      // a replace ref whose tree already contains that line, hoping the
      // check reads the forged base blob and excuses it.
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst t = "${tok}";\n`,
      );
      git(repo, "add", "packages/x/src/a.ts");
      const forgedTree = execFileSync(
        "git",
        ["write-tree"],
        { cwd: repo, encoding: "utf8" },
      ).trim();
      const forged = execFileSync(
        "git",
        ["-c", "commit.gpgsign=false", "commit-tree", forgedTree, "-m", "forged"],
        { cwd: repo, encoding: "utf8" },
      ).trim();
      const sha = base(repo);
      git(repo, "update-ref", `refs/replace/${sha}`, forged);
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: sha,
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/a.ts",
          line: 2,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("helper-shaped config key names are read once, by name only, and reported masked", async () => {
      const repo = makeRepo();
      git(repo, "config", "core.editor", "editor-program");
      git(repo, "config", "credential.gh.helper", "helper-program");
      git(repo, "config", "diff.external", "external-program");
      const { argvs, adapter: recording } = recordingAdapter();
      const result = await recording.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      expect(
        argvs.some(
          (argv) =>
            argv.includes("config") &&
            argv.includes("-z") &&
            argv.includes("--local") &&
            argv.includes("--includes") &&
            argv.includes("--name-only") &&
            argv.includes("--list"),
        ),
      ).toBe(true);
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        { path: ".git/config", rule: "git-config-helper:core.editor" },
        {
          path: ".git/config",
          rule: "git-config-helper:credential.<sub>.helper",
        },
        { path: ".git/config", rule: "git-config-helper:diff.external" },
      ]);
      // Names only: no config value is ever part of a finding.
      expect(JSON.stringify(result)).not.toContain("helper-program");
      expect(JSON.stringify(result)).not.toContain("editor-program");
      expect(JSON.stringify(result)).not.toContain("external-program");
    });

    it("a failed config key read is an error, never a silent pass", async () => {
      const repo = makeRepo();
      const local = new LocalExecutor();
      const brokenKeys = {
        async run(argv: readonly string[], options?: { cwd?: string }) {
          const outcome = await local.run(argv, options as never);
          if (argv.includes("config") && argv.includes("--name-only")) {
            return { ...outcome, exitCode: 1, stdout: "", stderr: "" };
          }
          return outcome;
        },
      };
      const result = await new LaneDiffCheckAdapter(brokenKeys, PER_CALL).checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      expect(result.outcome).toBe("error");
    });

    it("a forged loose base blob object in the store excuses nothing (KF-27b)", async () => {
      // Fresh, never-packed repo: the base blob is a loose object file. A
      // lane with write access to the shared object store overwrites it
      // with a valid zlib stream of OTHER content that contains the new
      // line — git does not check hashes on read, so only a re-hash catch.
      const repo = makeFixtureRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nexport const a = 2;\n`,
      );
      // Stage the change: the index blob then differs from the base blob,
      // so the forged object is served only for the base read.
      git(repo, "add", "packages/x/src/a.ts");
      const sha = base(repo);
      const blobSha = execFileSync(
        "git",
        ["rev-parse", `${sha}:packages/x/src/a.ts`],
        { cwd: repo, encoding: "utf8" },
      ).trim();
      const forged = `const fixture = "${tok}";\nconst fixture = "${tok}";\n`;
      const object = Buffer.concat([
        Buffer.from(`blob ${Buffer.byteLength(forged)}\0`),
        Buffer.from(forged),
      ]);
      const objectPath = join(
        repo,
        ".git",
        "objects",
        blobSha.slice(0, 2),
        blobSha.slice(2),
      );
      // Loose object files are read-only; replace the file outright.
      rmSync(objectPath, { force: true });
      writeFileSync(objectPath, deflateSync(object), { mode: 0o444 });
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: sha,
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/a.ts",
          line: 2,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("a forged base blob served with exit 0 is caught by the re-hash, not git's own checks", async () => {
      // KF-27b overwrites the loose base blob file; git itself could reject
      // the tampered object on read, so that test would pass even without
      // the re-hash. Here the forged bytes are served by the executor with
      // exit 0 for exactly the base blob's 40-hex id, so git never sees the
      // tampered object: only readVerifiedObject's re-hash can catch it.
      const repo = makeFixtureRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nexport const a = 2;\n`,
      );
      // Stage the change: the index blob then differs from the base blob,
      // so the forged object is served only for the base read.
      git(repo, "add", "packages/x/src/a.ts");
      const sha = base(repo);
      const blobSha = execFileSync(
        "git",
        ["rev-parse", `${sha}:packages/x/src/a.ts`],
        { cwd: repo, encoding: "utf8" },
      ).trim();
      const forged = `const fixture = "${tok}";\nconst fixture = "${tok}";\n`;
      const local = new LocalExecutor();
      const forgedBase = {
        async run(argv: readonly string[], options?: { cwd?: string; input?: string }) {
          if (
            argv.includes("cat-file") &&
            argv.includes("blob") &&
            argv.includes(blobSha)
          ) {
            return { exitCode: 0, signal: null, stdout: forged, stderr: "" };
          }
          return local.run(argv, options as never);
        },
      };
      const result = await new LaneDiffCheckAdapter(forgedBase, PER_CALL).checkLaneDiff({
        worktreePath: repo,
        baseCommit: sha,
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/a.ts",
          line: 2,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("a base that is not an ancestor of HEAD excuses nothing (KF-27b)", async () => {
      // An orphan commit holds the same fixture line in the same path, but
      // it sits on an unrelated root: merge-base --is-ancestor fails, and
      // nothing is excused even though the base blob read would succeed.
      const repo = makeRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\n`,
      );
      git(repo, "add", "packages/x/src/a.ts");
      const orphanTree = execFileSync("git", ["write-tree"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      const orphan = execFileSync(
        "git",
        ["-c", "commit.gpgsign=false", "commit-tree", orphanTree, "-m", "o"],
        { cwd: repo, encoding: "utf8" },
      ).trim();
      git(repo, "reset", "-q", "--hard");
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\n`,
      );
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: orphan,
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/a.ts",
          line: 2,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("a base symlink at the path excuses nothing (KF-27b)", async () => {
      // The BASE commit itself has link.ts as a symbolic link whose target
      // text equals the new line; the worktree replaces it with a regular
      // file holding that line. Only a regular-file base entry
      // (100644/100755) excuses: a symlink, submodule or tree at the path
      // is unknown and excuses nothing.
      const repo = mkdtempSync(join(tmpdir(), "lane-diff-check-adapter-"));
      dirs.push(repo);
      const run = (args: string[], cwd = repo) =>
        execFileSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
      run(["git", "init", "-q", "."]);
      run(["git", "config", "user.email", "t@example.invalid"]);
      run(["git", "config", "user.name", "t"]);
      mkdirSync(join(repo, "packages/x/src"), { recursive: true });
      symlinkSync(`const fixture = "${tok}";`, join(repo, "packages/x/src/link.ts"));
      run(["git", "add", "packages/x/src/link.ts"]);
      run(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "link"]);
      run(["git", "tag", "base"]);
      rmSync(join(repo, "packages/x/src/link.ts"));
      writeFileSync(join(repo, "packages/x/src/link.ts"), `const fixture = "${tok}";\n`);
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/link.ts",
          line: 1,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("helper keys set only in the worktree config are caught too (KF-27b)", async () => {
      const repo = makeRepo();
      git(repo, "config", "extensions.worktreeConfig", "true");
      git(repo, "config", "--worktree", "core.editor", "worktree-editor");
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        { path: ".git/config", rule: "git-config-helper:core.editor" },
      ]);
      expect(JSON.stringify(result)).not.toContain("worktree-editor");
    });

    it("a two-part pager key's lane-chosen command name is masked (KF-27b)", async () => {
      const repo = makeRepo();
      git(repo, "config", "pager.less", "pager-program");
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        { path: ".git/config", rule: "git-config-helper:pager.<sub>" },
      ]);
      // Neither the value nor the lane-chosen command name appears.
      expect(JSON.stringify(result)).not.toContain("pager-program");
      expect(JSON.stringify(result)).not.toContain("pager.less");
    });

    it("the grafts override travels inside the argv and no child env is passed, so the executor builds its own at spawn time (KF-27b)", async () => {
      const repo = makeRepo();
      const argvs: string[][] = [];
      const envs: (Readonly<Record<string, string>> | undefined)[] = [];
      const local = new LocalExecutor();
      const recording = {
        async run(argv: readonly string[], options?: { cwd?: string; env?: Record<string, string> }) {
          argvs.push([...argv]);
          envs.push(options?.env);
          return local.run(argv, options as never);
        },
      };
      const previousAgent = process.env.SSH_AUTH_SOCK;
      process.env.SSH_AUTH_SOCK = join(tmpdir(), "kf-27b-agent.sock");
      try {
        const result = await new LaneDiffCheckAdapter(recording, PER_CALL).checkLaneDiff({
          worktreePath: repo,
          baseCommit: base(repo),
          allowedPathPrefixes: PREFIXES,
        });
        expect(result).toEqual({ outcome: "clean" });
      } finally {
        if (previousAgent === undefined) delete process.env.SSH_AUTH_SOCK;
        else process.env.SSH_AUTH_SOCK = previousAgent;
      }
      const gitArgvs = argvs.filter((argv) => argv[0] === "env");
      expect(gitArgvs.length).toBeGreaterThan(0);
      for (const argv of gitArgvs) {
        expect(argv.slice(0, 6)).toEqual([
          "env",
          "GIT_NO_REPLACE_OBJECTS=1",
          expect.stringMatching(/^GIT_GRAFT_FILE=\/nonexistent\//),
          "GIT_NO_LAZY_FETCH=1",
          "GIT_ALLOW_PROTOCOL=none",
          "git",
        ]);
      }
      // No environment is handed to the executor: an ssh executor's client
      // keeps its agent socket, and PATH is read at spawn time.
      for (let index = 0; index < argvs.length; index += 1) {
        if (argvs[index][0] !== "env") continue;
        expect(envs[index]).toBeUndefined();
      }
    });

    it("a PATH change made after the module loads reaches every git call (the e2e fixture's wrapper)", async () => {
      const repo = makeRepo();
      const bin = mkdtempSync(join(tmpdir(), "lane-diff-path-"));
      const marker = join(bin, "used");
      const realEnv = execFileSync("sh", ["-c", "command -v env"], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, "env"), `#!/bin/sh\necho x >> '${marker}'\nexec '${realEnv}' "$@"\n`, { mode: 0o755 });
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}:${previousPath ?? ""}`;
      try {
        const result = await new LaneDiffCheckAdapter(new LocalExecutor()).checkLaneDiff({
          worktreePath: repo,
          baseCommit: base(repo),
          allowedPathPrefixes: PREFIXES,
        });
        expect(result).toEqual({ outcome: "clean" });
      } finally {
        process.env.PATH = previousPath;
      }
      let used = "";
      try {
        used = execFileSync("cat", [marker], { encoding: "utf8" });
      } catch {
        used = "";
      }
      expect(used.length).toBeGreaterThan(0);
      rmSync(bin, { recursive: true, force: true });
    });

    it("baseline off still reports a line the base file already had", async () => {
      // The worktree changes the touched file but keeps the fixture line
      // exactly as the base commit had it. With no trusted base sha the
      // allowance is off: baseLines stay null and the line is still
      // reported.
      const repo = makeFixtureRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nexport const a = 2;\n`,
      );
      const result = await adapter.checkLaneDiffBaselineOff({
        worktreePath: repo,
        allowedPathPrefixes: PREFIXES,
      });
      if (result.outcome !== "findings")
        throw new Error(`expected findings, got ${result.outcome}`);
      expect(result.findings).toEqual([
        {
          path: "packages/x/src/a.ts",
          line: 2,
          rule: "secret-pattern:github-token",
        },
      ]);
    });

    it("a trusted base sha still excuses a line the base file already had", async () => {
      const repo = makeFixtureRepo();
      writeFileSync(
        join(repo, "packages/x/src/a.ts"),
        `export const a = 1;\nconst fixture = "${tok}";\nexport const a = 2;\n`,
      );
      const result = await adapter.checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      expect(result).toEqual({ outcome: "clean" });
    });
  });
});

// Each case runs many git processes, so its limit leaves room for a busy host.
describe("LaneDiffCheckAdapter change lists", { timeout: 60_000 }, () => {
  type StrategyOptions = ConstructorParameters<typeof LaneDiffCheckAdapter>[1];
  type Stream = "status" | "name-status" | "cached-name-status";
  const strategies: readonly { strategy: string; options: StrategyOptions }[] = [
    { strategy: "batched", options: undefined },
    { strategy: "per-call", options: PER_CALL },
  ];
  const batchTags: Readonly<Record<Stream, string>> = {
    status: "ST",
    "name-status": "NS",
    "cached-name-status": "CN",
  };
  const TRUNCATED_STATUS = { outcome: "error", reason: "truncated-status" };
  const TRUNCATED_NAMES = { outcome: "error", reason: "truncated-name-status" };

  function streamOf(argv: readonly string[]): Stream | null {
    if (argv.includes("--porcelain=v1")) return "status";
    if (!argv.includes("--name-status")) return null;
    return argv.includes("--cached") ? "cached-name-status" : "name-status";
  }

  /** Replace one record's payload in the batched answer and keep its byte count right. */
  function replaceBatchRecord(stdout: string, tag: string, list: string): string {
    const payload = Buffer.from(list, "utf8");
    const lines = stdout.split("\n");
    const at = lines.findIndex((line) => line.startsWith(`${tag} `));
    if (at < 0) return stdout;
    const parts = lines[at].split(" ");
    lines[at] = [...parts.slice(0, 3), payload.length, payload.toString("base64")].join(" ");
    return lines.join("\n");
  }

  /** The verdict of a check in which git's answer for one list is `list`. */
  async function checkWithList(repo: string, options: StrategyOptions, stream: Stream, list: string, prefixes = PREFIXES) {
    const local = new LocalExecutor();
    let replaced = 0;
    const executor = {
      async run(argv: readonly string[], runOptions?: Parameters<LocalExecutor["run"]>[1]) {
        const answer = await local.run(argv, runOptions);
        if (options === undefined) {
          const stdout = replaceBatchRecord(answer.stdout, batchTags[stream], list);
          if (stdout !== answer.stdout) replaced += 1;
          return { ...answer, stdout };
        }
        if (streamOf(argv) !== stream) return answer;
        replaced += 1;
        return { ...answer, stdout: list };
      },
    };
    const result = await new LaneDiffCheckAdapter(executor, options).checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: prefixes,
    });
    expect(replaced).toBe(1);
    return result;
  }

  function newDirtyRepo(): string {
    const repo = makeRepo();
    writeFileSync(join(repo, "packages/x/src/a.ts"), "export const a = 2;\n");
    return repo;
  }

  let sharedRepo: string | undefined;
  /** One changed repository for every case that only reads it. */
  const dirtyRepo = (): string => (sharedRepo ??= newDirtyRepo());

  function gitList(repo: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  }

  const statusList = (repo: string): string =>
    gitList(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all");

  const A = "packages/x/src/a.ts";
  const B = "packages/x/src/b.ts";

  const malformedStatusLists: readonly [string, string][] = [
    ["a list without its final NUL", ` M ${A}`],
    ["a second entry without its final NUL", ` M ${A}\0?? ${B}`],
    ["a lone NUL", "\0"],
    ["an empty entry after a valid one", ` M ${A}\0\0`],
    ["a pair without a path", " M \0"],
    ["a pair alone", " M\0"],
    ["a path glued to the pair", ` M${A}\0`],
    ["a tab as the separator", ` M\t${A}\0`],
    ["a single status letter", `M ${A}\0`],
    ["an unchanged pair", `   ${A}\0`],
    ["an unknown letter in X", `ZM ${A}\0`],
    ["an unknown letter in Y", `MZ ${A}\0`],
    ["a lower-case letter", ` m ${A}\0`],
    ["a question mark in X only", `?M ${A}\0`],
    ["a question mark in Y only", ` ? ${A}\0`],
    ["an unmerged letter beside an unmodified one", `U  ${A}\0`],
    ["an unmerged letter beside a modified one", `MU ${A}\0`],
    ["an added letter beside a modified one", `MA ${A}\0`],
    ["an ignored entry", `!! ${A}\0`],
    ["a branch header", "## main\0"],
    ["a rename without its original path", `R  ${A}\0`],
    ["a copy without its original path", `C  ${A}\0`],
    ["a worktree rename without its original path", ` R ${A}\0`],
    ["a rename with an empty original path", `R  ${A}\0\0`],
    ["a malformed entry after a valid one", ` M ${A}\0?M ${B}\0`],
  ];

  const malformedNameLists: readonly [string, string][] = [
    ["a list without its final NUL", `M\0${A}`],
    ["a lone NUL", "\0"],
    ["a status without a path", "M\0"],
    ["a status with an empty path", "M\0\0"],
    ["an empty status", `\0${A}\0`],
    ["a second status without a path", `M\0${A}\0D\0`],
    ["an unknown letter", `Z\0${A}\0`],
    ["a pairing filter letter", `B\0${A}\0`],
    ["a lower-case letter", `m\0${A}\0`],
    ["two letters", `MM\0${A}\0`],
    ["a letter with a trailing space", `A \0${A}\0`],
    ["a letter with a trailing newline", `M\n\0${A}\0`],
    ["a score on an added path", `A100\0${A}\0`],
    ["a score on a deleted path", `D100\0${A}\0`],
    ["a modified score above 100", `M101\0${A}\0`],
    ["a rename without a score", `R\0${A}\0${B}\0`],
    ["a copy without a score", `C\0${A}\0${B}\0`],
    ["a rename score above 100", `R101\0${A}\0${B}\0`],
    ["a copy score above 100", `C999\0${A}\0${B}\0`],
    ["a score of two digits", `R99\0${A}\0${B}\0`],
    ["a score of four digits", `R0100\0${A}\0${B}\0`],
    ["a score that is not a number", `R1x0\0${A}\0${B}\0`],
    ["a rename without its destination", `R100\0${A}\0`],
    ["a copy without its destination", `C100\0${A}\0`],
    ["a copy with an empty destination", `C100\0${A}\0\0`],
    ["a path where a status belongs", `M\0${A}\0${B}\0`],
  ];

  describe.each(strategies)("$strategy", ({ options }) => {
    it("finds the change set of the refusal tables clean when no list is replaced", async () => {
      const repo = dirtyRepo();
      const result = await new LaneDiffCheckAdapter(new LocalExecutor(), options).checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      expect(result).toEqual({ outcome: "clean" });
    });

    it.each(malformedStatusLists)("returns truncated-status for %s", async (_form, list) => {
      expect(await checkWithList(dirtyRepo(), options, "status", list)).toEqual(TRUNCATED_STATUS);
    });

    it.each(malformedNameLists)("returns truncated-name-status for %s", async (_form, list) => {
      const repo = dirtyRepo();
      for (const stream of ["name-status", "cached-name-status"] as const) {
        expect(await checkWithList(repo, options, stream, list)).toEqual(TRUNCATED_NAMES);
      }
    });

    it.each([
      ["null", null],
      ["undefined", undefined],
      ["a number", 7],
      ["a buffer", Buffer.from(` M ${A}\0`)],
      ["an array", [` M ${A}\0`]],
    ])("returns truncated-status when every answer from the status list on is %s", async (_kind, value) => {
      const repo = dirtyRepo();
      const local = new LocalExecutor();
      let broken = false;
      const executor = {
        async run(argv: readonly string[], runOptions?: Parameters<LocalExecutor["run"]>[1]) {
          const answer = await local.run(argv, runOptions);
          broken ||= argv[0] === "sh" || streamOf(argv) === "status";
          return broken ? ({ ...answer, stdout: value } as unknown as typeof answer) : answer;
        },
      };
      const result = await new LaneDiffCheckAdapter(executor, options).checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      expect(broken).toBe(true);
      expect(result).toEqual(TRUNCATED_STATUS);
    });
  });

  it.each([null, undefined, 7])("returns truncated-name-status when only a name list is %s", async (value) => {
    // Only the per-call scan reads the name lists as answers of their own.
    const repo = dirtyRepo();
    const local = new LocalExecutor();
    for (const stream of ["name-status", "cached-name-status"] as const) {
      const executor = {
        async run(argv: readonly string[], runOptions?: Parameters<LocalExecutor["run"]>[1]) {
          const answer = await local.run(argv, runOptions);
          return streamOf(argv) === stream ? ({ ...answer, stdout: value } as unknown as typeof answer) : answer;
        },
      };
      const result = await new LaneDiffCheckAdapter(executor, PER_CALL).checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
      expect(result).toEqual(TRUNCATED_NAMES);
    }
  });

  it("returns truncated-name-status when the name list of a commit in the range is cut off or not text", async () => {
    const repo = newDirtyRepo();
    git(repo, "-c", "commit.gpgsign=false", "commit", "-qam", "change");
    const headCommit = gitList(repo, "rev-parse", "HEAD").trim();
    const local = new LocalExecutor();
    const check = (rewrite: (list: string) => unknown) =>
      new LaneDiffCheckAdapter({
        async run(argv: readonly string[], runOptions?: Parameters<LocalExecutor["run"]>[1]) {
          const answer = await local.run(argv, runOptions);
          return streamOf(argv) === null
            ? answer
            : ({ ...answer, stdout: rewrite(answer.stdout) } as unknown as typeof answer);
        },
      }).checkLaneDiffCommitRange({
        worktreePath: repo,
        baseCommit: base(repo),
        headCommit,
        allowedPathPrefixes: PREFIXES,
      });
    expect(await check((list) => list)).toEqual({ outcome: "clean" });
    expect(await check((list) => list.slice(0, -1))).toEqual(TRUNCATED_NAMES);
    expect(await check(() => null)).toEqual(TRUNCATED_NAMES);
  });

  /*
   * Real git output. Every path is outside the allowed prefixes, so a check
   * that read the lists right names exactly the changed paths.
   */
  const write = (repo: string, path: string, text: string): void => writeFileSync(join(repo, path), text);

  /** A repository with the committed files one, two and three. */
  function plainRepo(): string {
    const repo = makeRepo();
    for (const name of ["one", "two", "three"]) write(repo, name, `${name} text\n`.repeat(80));
    git(repo, "add", ".");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "files");
    git(repo, "tag", "-f", "base");
    return repo;
  }

  async function changedPaths(repo: string, options: StrategyOptions): Promise<string[]> {
    const result = await new LaneDiffCheckAdapter(new LocalExecutor(), options).checkLaneDiff({
      worktreePath: repo,
      baseCommit: base(repo),
      allowedPathPrefixes: ["nowhere"],
    });
    return pathsOf(result);
  }

  function pathsOf(result: Awaited<ReturnType<LaneDiffCheckAdapter["checkLaneDiff"]>>): string[] {
    if (result.outcome !== "findings") throw new Error(JSON.stringify(result));
    return result.findings
      .filter((finding) => finding.rule === "outside-allowed-paths")
      .map((finding) => finding.path)
      .sort();
  }

  const link = (repo: string): void => {
    rmSync(join(repo, "one"));
    symlinkSync("two", join(repo, "one"));
  };
  const move = (repo: string): void => renameSync(join(repo, "one"), join(repo, "new"));

  const realChanges: readonly [string, string, string[], (repo: string) => void][] = [
    ["a modified file", " M one\0", ["one"], (r) => write(r, "one", "x\n")],
    ["a staged modification", "M  one\0", ["one"], (r) => { write(r, "one", "x\n"); git(r, "add", "."); }],
    ["a staged and again modified file", "MM one\0", ["one"], (r) => { write(r, "one", "x\n"); git(r, "add", "."); write(r, "one", "y\n"); }],
    ["a staged then removed modification", "MD one\0", ["one"], (r) => { write(r, "one", "x\n"); git(r, "add", "."); rmSync(join(r, "one")); }],
    ["an added file", "A  new\0", ["new"], (r) => { write(r, "new", "x\n"); git(r, "add", "."); }],
    ["an added then removed file", "AD new\0", ["new"], (r) => { write(r, "new", "x\n"); git(r, "add", "."); rmSync(join(r, "new")); }],
    ["an intent-to-add file", " A new\0", ["new"], (r) => { write(r, "new", "x\n"); git(r, "add", "-N", "new"); }],
    ["a removed file", " D one\0", ["one"], (r) => rmSync(join(r, "one"))],
    ["a staged removal", "D  one\0", ["one"], (r) => git(r, "rm", "-q", "one")],
    ["a removed path added again with intent-to-add", "DA one\0", ["one"], (r) => { git(r, "rm", "-q", "--cached", "one"); write(r, "one", "x\n"); git(r, "add", "-N", "one"); }],
    ["a type change", " T one\0", ["one"], link],
    ["a staged type change", "T  one\0", ["one"], (r) => { link(r); git(r, "add", "."); }],
    ["a staged rename", "R  new\0one\0", ["new", "one"], (r) => git(r, "mv", "one", "new")],
    ["a staged rename then modified", "RM new\0one\0", ["new", "one"], (r) => { git(r, "mv", "one", "new"); write(r, "new", "x\n"); }],
    ["a worktree rename", " R new\0one\0", ["new", "one"], (r) => { move(r); git(r, "add", "-N", "new"); }],
    ["a worktree rename onto a path removed from the index", "DR two\0one\0", ["one", "two"], (r) => { git(r, "rm", "-q", "two"); renameSync(join(r, "one"), join(r, "two")); git(r, "add", "-N", "two"); }],
    ["a staged copy", "C  new\0one\0", ["new", "one"], (r) => { git(r, "config", "status.renames", "copies"); cpSync(join(r, "one"), join(r, "new")); write(r, "one", "x\n"); git(r, "add", "."); }],
    ["an untracked file", "?? new\0", ["new"], (r) => write(r, "new", "x\n")],
    ["a path with spaces", "?? a  b \0", ["a  b "], (r) => write(r, "a  b ", "x\n")],
    ["a path that looks like a record", "?? M  one\0", ["M  one"], (r) => write(r, "M  one", "x\n")],
    ["paths named like object members", "?? __proto__\0?? constructor\0?? prototype\0", ["__proto__", "constructor", "prototype"], (r) => { for (const n of ["__proto__", "constructor", "prototype"]) write(r, n, "x\n"); }],
  ];

  it.each(realChanges)("names every changed path in both strategies for %s as git prints it", async (_form, record, paths, change) => {
    const repo = plainRepo();
    change(repo);
    expect(statusList(repo)).toContain(record);
    for (const { options } of strategies) expect(await changedPaths(repo, options)).toEqual(paths);
  });

  it("refuses a real path with a newline for its characters and not for the form of the list", async () => {
    const repo = plainRepo();
    write(repo, "new\nline", "x\n");
    expect(statusList(repo)).toBe("?? new\nline\0");
    for (const { options } of strategies) {
      await expect(changedPaths(repo, options)).rejects.toThrow("unsupported-path-characters");
    }
  });

  it("does not answer a truncated list in either strategy for any unmerged pair git prints", async () => {
    const repo = plainRepo();
    const blob = (text: string): string =>
      execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: text, encoding: "utf8" }).trim();
    const stages: Readonly<Record<string, readonly number[]>> = {
      DD: [1], AU: [2], UA: [3], UD: [1, 2], DU: [1, 3], AA: [2, 3], UU: [1, 2, 3],
    };
    const seen: string[] = [];
    for (const [pair, numbers] of Object.entries(stages)) {
      git(repo, "reset", "-q", "--hard");
      const entries = numbers.map((stage) => `100644 ${blob(`${stage}\n`)} ${stage}\tone\n`).join("");
      execFileSync("git", ["update-index", "--index-info"], {
        cwd: repo,
        input: `0 ${"0".repeat(40)}\tone\n${entries}`,
      });
      expect(statusList(repo)).toContain(`${pair} one\0`);
      expect(gitList(repo, "diff", "--cached", "--name-status", "-z")).toContain("U\0one\0");
      const answers = [];
      for (const { options } of strategies) {
        const result = await new LaneDiffCheckAdapter(new LocalExecutor(), options).checkLaneDiff({
          worktreePath: repo,
          baseCommit: base(repo),
          allowedPathPrefixes: ["nowhere"],
        });
        expect(JSON.stringify(result)).not.toContain("truncated");
        answers.push(result);
      }
      expect(answers[0]).toEqual(answers[1]);
      seen.push(pair);
    }
    expect(seen).toHaveLength(7);
  });

  it("reads the scored records git prints when it detects renames, copies and rewrites", async () => {
    const repo = plainRepo();
    git(repo, "mv", "one", "new");
    cpSync(join(repo, "two"), join(repo, "copy"));
    write(repo, "two", "other words\n".repeat(80));
    rmSync(join(repo, "three"));
    symlinkSync("two", join(repo, "three"));
    git(repo, "add", ".");
    const list = gitList(repo, "diff", "--name-status", "-z", "-B", "-M", "-C", "base");
    expect(list.split("\0").filter((field) => /^[A-Z][0-9]+$/.test(field)).sort()).toEqual(["C100", "M100", "R100", "T100"]);
    for (const { options } of strategies) {
      const result = await checkWithList(repo, options, "name-status", list, ["nowhere"]);
      expect(pathsOf(result)).toEqual(["copy", "new", "one", "three", "two"]);
    }
  });

  it("reads a rename record as a removed source and a scanned destination", async () => {
    const repo = makeRepo();
    for (const { options } of strategies) {
      write(repo, B, `const t = "${tok}";\n`);
      git(repo, "add", B);
      // The source does not exist: reading it would make the answer an error.
      const result = await checkWithList(repo, options, "name-status", `R100\0packages/x/src/gone.ts\0${B}\0`);
      expect(result).toEqual({
        outcome: "findings",
        findings: [{ path: B, line: 1, rule: "secret-pattern:github-token" }],
      });
    }
  });

  /*
   * The versions a path still has: a path that left the index and was added
   * again, the source of a rename or a copy, and the unmerged pair one side
   * removed and the other changed.
   */
  describe("the versions a path still has", () => {
    const SOURCE = "packages/x/src/a.ts";
    const MOVED = "packages/x/src/moved.ts";
    const COPY = "packages/x/src/copy.ts";

    /** The check of one repository in one strategy. */
    async function checkRepo(repo: string, options: StrategyOptions) {
      return new LaneDiffCheckAdapter(new LocalExecutor(), options).checkLaneDiff({
        worktreePath: repo,
        baseCommit: base(repo),
        allowedPathPrefixes: PREFIXES,
      });
    }

    it("reads a removed path that was added again with intent-to-add", async () => {
      const repo = makeRepo();
      write(repo, SOURCE, `const t = "${tok}";\n`);
      git(repo, "rm", "-q", "--cached", SOURCE);
      git(repo, "add", "-N", SOURCE);
      expect(statusList(repo)).toContain(`DA ${SOURCE}\0`);
      for (const { options } of strategies) {
        expect(await checkRepo(repo, options)).toEqual({
          outcome: "findings",
          findings: [
            { path: SOURCE, line: 1, rule: "secret-pattern:github-token" },
          ],
        });
      }
    });

    it("reads the staged version of a file that was renamed in the worktree", async () => {
      const repo = makeRepo();
      const body = "export const a = 1;\n".repeat(20);
      write(repo, SOURCE, `${body}const t = "${tok}";\n`);
      git(repo, "add", SOURCE);
      renameSync(join(repo, SOURCE), join(repo, MOVED));
      // The worktree copy under the new name carries no token, so the only
      // finding is the staged version of the old name.
      write(repo, MOVED, body);
      git(repo, "add", "-N", MOVED);
      expect(statusList(repo)).toContain(` R ${MOVED}\0${SOURCE}\0`);
      expect(statusList(repo)).toContain(`M  ${SOURCE}\0`);
      for (const { options } of strategies) {
        expect(await checkRepo(repo, options)).toEqual({
          outcome: "findings",
          findings: [
            { path: SOURCE, line: 21, rule: "secret-pattern:github-token" },
          ],
        });
      }
    });

    it("keeps the changes of a file that is the source of a copy", async () => {
      const repo = makeRepo();
      git(repo, "config", "status.renames", "copies");
      cpSync(join(repo, SOURCE), join(repo, COPY));
      write(repo, SOURCE, `const t = "${tok}";\n`);
      git(repo, "add", ".");
      expect(statusList(repo)).toContain(`C  ${COPY}\0${SOURCE}\0`);
      for (const { options } of strategies) {
        expect(await checkRepo(repo, options)).toEqual({
          outcome: "findings",
          findings: [
            { path: SOURCE, line: 1, rule: "secret-pattern:github-token" },
          ],
        });
      }
    });

    it("reads a file written again at the path of a staged rename", async () => {
      const repo = makeRepo();
      git(repo, "mv", SOURCE, MOVED);
      write(repo, SOURCE, `const t = "${tok}";\n`);
      expect(statusList(repo)).toBe(`R  ${MOVED}\0${SOURCE}\0?? ${SOURCE}\0`);
      for (const { options } of strategies) {
        expect(await checkRepo(repo, options)).toEqual({
          outcome: "findings",
          findings: [
            { path: SOURCE, line: 1, rule: "secret-pattern:github-token" },
          ],
        });
      }
    });

    it("does not answer clean for a path that one side removed and the other changed", async () => {
      const repo = makeRepo();
      const blob = (text: string): string =>
        execFileSync("git", ["hash-object", "-w", "--stdin"], {
          cwd: repo,
          input: text,
          encoding: "utf8",
        }).trim();
      // One side removed the path and the other changed it: the index has no
      // entry to read, only the two stages of the conflict.
      execFileSync("git", ["update-index", "--index-info"], {
        cwd: repo,
        input:
          `0 ${"0".repeat(40)}\t${SOURCE}\n` +
          `100644 ${blob("1\n")} 1\t${SOURCE}\n` +
          `100644 ${blob("3\n")} 3\t${SOURCE}\n`,
      });
      expect(statusList(repo)).toContain(`DU ${SOURCE}\0`);
      for (const { options } of strategies) {
        expect(await checkRepo(repo, options)).toEqual({
          outcome: "error",
          reason:
            "lane diff check: could not probe a changed file's index blob",
        });
      }
    });

    it("gives no finding for the same forms without a token", async () => {
      const forms: readonly [
        string,
        (repo: string) => void,
        readonly string[],
      ][] = [
        [
          "a removed path added again with intent-to-add",
          (repo) => {
            git(repo, "rm", "-q", "--cached", SOURCE);
            git(repo, "add", "-N", SOURCE);
          },
          [`DA ${SOURCE}\0`],
        ],
        [
          "a file renamed in the worktree",
          (repo) => {
            renameSync(join(repo, SOURCE), join(repo, MOVED));
            git(repo, "add", "-N", MOVED);
          },
          [` R ${MOVED}\0${SOURCE}\0`],
        ],
        [
          "the source of a copy",
          (repo) => {
            git(repo, "config", "status.renames", "copies");
            cpSync(join(repo, SOURCE), join(repo, COPY));
            // The source changed too, so git names the copy as a copy.
            write(repo, SOURCE, "export const a = 2;\n");
            git(repo, "add", ".");
          },
          [`C  ${COPY}\0${SOURCE}\0`],
        ],
        [
          "a file that was copied and then moved",
          (repo) => {
            git(repo, "config", "status.renames", "copies");
            cpSync(join(repo, SOURCE), join(repo, COPY));
            git(repo, "add", COPY);
            git(repo, "mv", SOURCE, MOVED);
          },
          [`C  ${COPY}\0${SOURCE}\0`, `R  ${MOVED}\0${SOURCE}\0`],
        ],
        [
          "a file written again at the path of a staged rename",
          (repo) => {
            git(repo, "mv", SOURCE, MOVED);
            write(repo, SOURCE, "export const a = 2;\n");
          },
          [`R  ${MOVED}\0${SOURCE}\0`, `?? ${SOURCE}\0`],
        ],
      ];
      for (const [form, change, records] of forms) {
        const repo = makeRepo();
        change(repo);
        for (const record of records) expect(statusList(repo)).toContain(record);
        for (const { options } of strategies) {
          expect(await checkRepo(repo, options), form).toEqual({
            outcome: "clean",
          });
        }
      }
    });
  });
});
