// H53: the batched lane diff check must return the same verdict as the per-call reference
// across the diff-check fixtures, and must cost two executor calls (two ssh round trips)
// per evaluation, never one per git call. Real throwaway repositories, real git.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from "../../../application/ports/out/CommandExecutorPort.out-port.js";
import type { LaneDiffCheckResult } from "../../../application/ports/out/LaneDiffCheckPort.out-port.js";
import { LaneDiffCheckAdapter } from "../LaneDiffCheckAdapter.adapter.js";
import { parseBatchOutput } from "../LaneDiffCheckBatch.helper.js";
import { LocalExecutor } from "../LocalExecutor.adapter.js";

const tok = `ghp_${"abcdefghij"}${"0123456789"}`;
const PREFIXES = ["packages/x"];
const dirs: string[] = [];

function sh(repo: string, ...args: string[]): string {
  return execFileSync(args[0], args.slice(1), { cwd: repo, encoding: "utf8" });
}

function put(repo: string, rel: string, content: string | Buffer): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "lane-diff-batched-"));
  dirs.push(repo);
  sh(repo, "git", "init", "-q", ".");
  sh(repo, "git", "config", "user.email", "t@example.invalid");
  sh(repo, "git", "config", "user.name", "t");
  put(repo, ".gitignore", "/.lane/\n");
  put(repo, "packages/x/src/a.ts", "export const a = 1;\n");
  put(repo, "packages/x/src/deep/er/b.ts", `export const fixture = "${tok}";\nexport const b = 1;\n`);
  put(repo, "packages/x/src/with space.ts", "export const s = 1;\n");
  put(repo, "packages/x/src/latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  put(repo, "packages/x/src/run.sh", "#!/bin/sh\n");
  put(repo, ".github/workflows/gate.yml", "name: gate\n");
  for (let i = 0; i < 40; i += 1) put(repo, `packages/x/src/many/d${i % 5}/f${i}.ts`, `export const v${i} = ${i};\n`);
  sh(repo, "git", "add", ".");
  sh(repo, "git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  sh(repo, "git", "tag", "base");
  return repo;
}

const baseOf = (repo: string): string => sh(repo, "git", "rev-parse", "base").trim();

class CountingExecutor implements CommandExecutorPort {
  readonly calls: { argv: readonly string[]; options?: CommandRunOptions }[] = [];
  constructor(private readonly inner: CommandExecutorPort = new LocalExecutor()) {}
  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv, ...(options !== undefined ? { options } : {}) });
    return this.inner.run(argv, options);
  }
}

async function both(
  repo: string,
  trusted = true,
  allowedPathPrefixes: readonly string[] = PREFIXES,
): Promise<{ batched: LaneDiffCheckResult; perCall: LaneDiffCheckResult }> {
  const batched = new LaneDiffCheckAdapter(new LocalExecutor(), { strategy: "batched" });
  const perCall = new LaneDiffCheckAdapter(new LocalExecutor(), { strategy: "per-call" });
  const run = (adapter: LaneDiffCheckAdapter): Promise<LaneDiffCheckResult> =>
    trusted
      ? adapter.checkLaneDiff({ worktreePath: repo, baseCommit: baseOf(repo), allowedPathPrefixes })
      : adapter.checkLaneDiffBaselineOff({ worktreePath: repo, allowedPathPrefixes });
  return { batched: await run(batched), perCall: await run(perCall) };
}

afterAll(() => {
  for (const repo of dirs) rmSync(repo, { recursive: true, force: true });
}, 60_000);

type Mutation = (repo: string) => void;

const SCENARIOS: readonly [string, Mutation][] = [
  ["untouched", () => undefined],
  ["ordinary change", (r) => put(r, "packages/x/src/a.ts", "export const a = 2;\n")],
  ["scope breach", (r) => put(r, "outside/other.ts", "x\n")],
  ["protected path", (r) => put(r, ".github/workflows/gate.yml", "name: gate2\n")],
  ["protected lockfile", (r) => put(r, "packages/x/yarn.lock", "# l\n")],
  ["untracked secret", (r) => put(r, "packages/x/src/s.ts", `const t = "${tok}";\n`)],
  ["untracked symlink", (r) => symlinkSync("a.ts", join(r, "packages/x/src/link.ts"))],
  ["tracked file replaced by symlink", (r) => {
    rmSync(join(r, "packages/x/src/a.ts"));
    symlinkSync("../../../README", join(r, "packages/x/src/a.ts"));
  }],
  ["dangling symlink with secret-shaped text", (r) => symlinkSync(tok, join(r, "packages/x/src/dangling"))],
  ["mode change", (r) => chmodSync(join(r, "packages/x/src/run.sh"), 0o755)],
  ["mode change committed", (r) => {
    chmodSync(join(r, "packages/x/src/run.sh"), 0o755);
    sh(r, "git", "add", ".");
    sh(r, "git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "mode");
  }],
  ["deleted file", (r) => rmSync(join(r, "packages/x/src/a.ts"))],
  ["staged deletion", (r) => sh(r, "git", "rm", "-q", "packages/x/src/a.ts")],
  ["renamed file", (r) => {
    sh(r, "git", "mv", "packages/x/src/a.ts", "packages/x/src/renamed.ts");
  }],
  ["renamed away from a protected path", (r) => {
    sh(r, "git", "mv", ".github/workflows/gate.yml", "packages/x/src/gate.yml");
  }],
  ["rename in the worktree only", (r) => renameSync(join(r, "packages/x/src/a.ts"), join(r, "packages/x/src/moved.ts"))],
  ["staged secret reverted in the worktree", (r) => {
    put(r, "packages/x/src/a.ts", `const t = "${tok}";\n`);
    sh(r, "git", "add", "packages/x/src/a.ts");
    put(r, "packages/x/src/a.ts", "export const a = 1;\n");
  }],
  ["staged add then worktree delete (AD)", (r) => {
    put(r, "packages/x/src/n.ts", `const t = "${tok}";\n`);
    sh(r, "git", "add", "packages/x/src/n.ts");
    rmSync(join(r, "packages/x/src/n.ts"));
  }],
  ["base fixture line shifted by an edit above it", (r) =>
    put(r, "packages/x/src/deep/er/b.ts", `// new\nexport const fixture = "${tok}";\nexport const b = 1;\n`)],
  ["base fixture line copied a second time", (r) =>
    put(r, "packages/x/src/deep/er/b.ts", `export const fixture = "${tok}";\nexport const f2 = "${tok}";\nexport const b = 1;\n`)],
  ["untracked secret file whose name ends in a space, with a clean sibling", (r) => {
    put(r, "packages/x/src/sib.ts", "export const s = 1;\n");
    put(r, "packages/x/src/sib.ts ", `const t = "${tok}";\n`);
  }],
  ["untracked secret file whose name starts with a space", (r) => {
    put(r, "packages/x/src/b1.ts", "export const s = 1;\n");
    put(r, "packages/x/src/ b1.ts", `const t = "${tok}";\n`);
  }],
  ["file with a space in its name", (r) => put(r, "packages/x/src/with space.ts", `const t = "${tok}";\n`)],
  ["non-utf8 base file edited", (r) => put(r, "packages/x/src/latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x0a]))],
  ["NUL byte in a changed file", (r) => put(r, "packages/x/src/nul.bin", Buffer.from(`a\u0000${tok}\n`))],
  ["tab in a file name", (r) => put(r, "packages/x/src/ta\tb.ts", "x\n")],
  ["a directory in place of a file path (embedded repo)", (r) => {
    mkdirSync(join(r, "packages/x/src/embedded"), { recursive: true });
    sh(join(r, "packages/x/src/embedded"), "git", "init", "-q", ".");
    put(r, "packages/x/src/embedded/f.txt", "x\n");
  }],
  ["large tree: every file touched", (r) => {
    for (let i = 0; i < 40; i += 1) put(r, `packages/x/src/many/d${i % 5}/f${i}.ts`, `export const v${i} = ${i + 1};\n`);
    put(r, "packages/x/src/many/d3/f33.ts", `const t = "${tok}";\n`);
  }],
  ["large tree: new nested directories", (r) => {
    for (let i = 0; i < 30; i += 1) put(r, `packages/x/new/a${i}/b/c/f.ts`, `export const n = ${i};\n`);
  }],
  ["helper-shaped config key", (r) => sh(r, "git", "config", "core.pager", "less")],
  ["helper-shaped worktree config key", (r) => {
    sh(r, "git", "config", "extensions.worktreeConfig", "true");
    sh(r, "git", "config", "--worktree", "core.editor", "vi");
  }],
  ["committed secret then removed in the worktree", (r) => {
    put(r, "packages/x/src/c.ts", `const t = "${tok}";\n`);
    sh(r, "git", "add", ".");
    sh(r, "git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "c");
    rmSync(join(r, "packages/x/src/c.ts"));
  }],
];

describe("batched lane diff check equals the per-call reference (H53)", { timeout: 120_000 }, () => {
  for (const trusted of [true, false]) {
    for (const [name, mutate] of SCENARIOS) {
      it(`${trusted ? "trusted" : "baseline off"}: ${name}`, async () => {
        const repo = makeRepo();
        mutate(repo);
        const { batched, perCall } = await both(repo, trusted);
        expect(batched).toEqual(perCall);
      });
    }
  }

  it("the fixtures exercise clean, findings and error verdicts", async () => {
    const outcomes = new Set<string>();
    for (const [, mutate] of SCENARIOS) {
      const repo = makeRepo();
      mutate(repo);
      outcomes.add((await both(repo)).perCall.outcome);
    }
    expect([...outcomes].sort()).toEqual(["clean", "error", "findings"]);
  }, 120_000);

  it("a secret in a file named with a trailing space is found, not read as its clean sibling", async () => {
    const repo = makeRepo();
    put(repo, "packages/x/src/sib.ts", "export const s = 1;\n");
    put(repo, "packages/x/src/sib.ts ", `const t = "${tok}";\n`);
    const { batched } = await both(repo);
    expect(batched.outcome).toBe("findings");
  });

  const stageNamed = ["0:a.ts", "1:-dash a.ts", "2:a spaced.ts", "3:-a.ts"];
  const stagedThenCleaned = (repo: string, name: string): void => {
    put(repo, name, `const t = "${tok}";\n`);
    sh(repo, "git", "add", "--", `./${name}`);
    put(repo, name, "export const clean = 1;\n");
  };

  it("a staged line in a file named with a leading stage number is found, not read as its sibling", async () => {
    for (const name of stageNamed) {
      const sibling = name.slice(2);
      const repo = makeRepo();
      put(repo, sibling, "export const clean = 1;\n");
      sh(repo, "git", "add", "--", `./${sibling}`);
      stagedThenCleaned(repo, name);
      for (const trusted of [true, false]) {
        const { batched, perCall } = await both(repo, trusted, [name, sibling]);
        expect(batched).toEqual(perCall);
        expect(perCall).toMatchObject({ outcome: "findings" });
        expect(perCall.outcome === "findings" && perCall.findings.map((f) => f.path)).toEqual([name]);
      }
    }
  });

  it("a file named with a leading stage number and no sibling is checked, not an error", async () => {
    for (const name of stageNamed) {
      const repo = makeRepo();
      put(repo, name, "export const clean = 1;\n");
      sh(repo, "git", "add", "--", `./${name}`);
      const untouched = await both(repo, true, [name]);
      expect(untouched.batched).toEqual(untouched.perCall);
      expect(untouched.perCall).toMatchObject({ outcome: "clean" });
      stagedThenCleaned(repo, name);
      const { batched, perCall } = await both(repo, true, [name]);
      expect(batched).toEqual(perCall);
      expect(perCall.outcome === "findings" && perCall.findings.map((f) => f.path)).toEqual([name]);
    }
  });

  it("a stage-numbered name containing a newline is refused as an unsupported path", async () => {
    const repo = makeRepo();
    stagedThenCleaned(repo, "0:a\nb.ts");
    const { batched, perCall } = await both(repo, true, ["0:a\nb.ts"]);
    expect(batched).toEqual(perCall);
    expect(perCall).toEqual({ outcome: "error", reason: "unsupported-path-characters" });
  });

  it("an unmerged path is an error in both forms", async () => {
    const repo = makeRepo();
    const commit = (content: string): void => {
      put(repo, "packages/x/src/a.ts", content);
      sh(repo, "git", "-c", "commit.gpgsign=false", "commit", "-q", "-a", "-m", "c");
    };
    sh(repo, "git", "checkout", "-q", "-b", "ours");
    commit("export const a = 2;\n");
    sh(repo, "git", "checkout", "-q", "-b", "theirs", "base");
    commit("export const a = 3;\n");
    expect(() => sh(repo, "git", "merge", "-q", "ours")).toThrow();
    expect(sh(repo, "git", "status", "--porcelain")).toBe("UU packages/x/src/a.ts\n");
    const { batched, perCall } = await both(repo);
    expect(batched).toEqual(perCall);
    expect(perCall).toMatchObject({ outcome: "error" });
    put(repo, "packages/x/src/a.ts", "export const a = 4;\n");
    sh(repo, "git", "add", "packages/x/src/a.ts");
    const resolved = await both(repo);
    expect(resolved.batched).toEqual(resolved.perCall);
    expect(resolved.perCall).toMatchObject({ outcome: "clean" });
  });

  it("a base that is not a commit or not an ancestor excuses nothing, as per-call", async () => {
    const repo = makeRepo();
    put(repo, "packages/x/src/deep/er/b.ts", `// n\nexport const fixture = "${tok}";\n`);
    sh(repo, "git", "checkout", "-q", "--orphan", "other");
    sh(repo, "git", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "o");
    const request = { worktreePath: repo, baseCommit: baseOf(repo), allowedPathPrefixes: PREFIXES };
    const a = await new LaneDiffCheckAdapter(new LocalExecutor(), { strategy: "batched" }).checkLaneDiff(request);
    const b = await new LaneDiffCheckAdapter(new LocalExecutor(), { strategy: "per-call" }).checkLaneDiff(request);
    expect(a).toEqual(b);
  });

  it("an invalid base commit is refused before any executor call", async () => {
    const executor = new CountingExecutor();
    const result = await new LaneDiffCheckAdapter(executor).checkLaneDiff({
      worktreePath: "/nonexistent",
      baseCommit: "--output=/tmp/x",
      allowedPathPrefixes: PREFIXES,
    });
    expect(result).toEqual({ outcome: "error", reason: "invalid-base-commit" });
    expect(executor.calls).toHaveLength(0);
  });
});

describe("executor calls per evaluation (H53)", { timeout: 120_000 }, () => {
  it("a 40-file change costs at most two executor calls batched, and many more per call", async () => {
    const repo = makeRepo();
    for (let i = 0; i < 40; i += 1) put(repo, `packages/x/src/many/d${i % 5}/f${i}.ts`, `export const v${i} = ${i + 1};\n`);
    const batched = new CountingExecutor();
    const perCall = new CountingExecutor();
    const request = { worktreePath: repo, baseCommit: baseOf(repo), allowedPathPrefixes: PREFIXES };
    const a = await new LaneDiffCheckAdapter(batched, { strategy: "batched" }).checkLaneDiff(request);
    const b = await new LaneDiffCheckAdapter(perCall, { strategy: "per-call" }).checkLaneDiff(request);
    expect(a).toEqual(b);
    expect(batched.calls.length).toBeGreaterThanOrEqual(1);
    expect(batched.calls.length).toBeLessThanOrEqual(2);
    expect(perCall.calls.length).toBeGreaterThan(300);
  });

  it("an unchanged worktree costs one call", async () => {
    const repo = makeRepo();
    const executor = new CountingExecutor();
    const result = await new LaneDiffCheckAdapter(executor).checkLaneDiff({
      worktreePath: repo,
      baseCommit: baseOf(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(result).toEqual({ outcome: "clean" });
    expect(executor.calls).toHaveLength(1);
  });

  it("every call is a fixed script with a hard timeout, and no caller value is in the script text", async () => {
    const one = makeRepo();
    const two = makeRepo();
    put(one, "packages/x/src/we'ird $(x).ts", "x\n");
    put(two, "packages/x/src/a.ts", "export const a = 2;\n");
    const scripts: string[][] = [];
    for (const repo of [one, two]) {
      const executor = new CountingExecutor();
      await new LaneDiffCheckAdapter(executor).checkLaneDiff({
        worktreePath: repo,
        baseCommit: baseOf(repo),
        allowedPathPrefixes: PREFIXES,
      });
      scripts.push(executor.calls.map((call) => call.argv[2]));
      for (const call of executor.calls) {
        expect(call.argv.slice(0, 2)).toEqual(["sh", "-c"]);
        expect(call.options?.timeoutMs).toBeGreaterThan(0);
        expect(call.argv[2]).not.toContain(repo);
        expect(call.argv[2]).not.toContain(baseOf(repo));
        expect(call.argv[2]).not.toContain("ird");
        expect(call.argv[2]).toContain("GIT_NO_REPLACE_OBJECTS=1");
        expect(call.argv[2]).toContain("--no-replace-objects");
        expect(call.argv[2]).toContain("GIT_GRAFT_FILE='/nonexistent/");
      }
    }
    expect(scripts[0].length).toBe(2);
    expect(scripts[1].length).toBe(2);
    expect(scripts[0][0]).toBe(scripts[1][0]);
    expect(scripts[0][1]).toBe(scripts[1][1]);
  });

  it("the changed paths travel on stdin, never in argv", async () => {
    const repo = makeRepo();
    put(repo, "packages/x/src/marker-name.ts", "x\n");
    const executor = new CountingExecutor();
    await new LaneDiffCheckAdapter(executor).checkLaneDiff({
      worktreePath: repo,
      baseCommit: baseOf(repo),
      allowedPathPrefixes: PREFIXES,
    });
    expect(executor.calls[1].options?.input).toContain("marker-name.ts");
    expect(executor.calls.flatMap((call) => [...call.argv]).join("\n")).not.toContain("marker-name.ts");
  });
});

describe("a broken remote encoder never yields clean (H53)", () => {
  const shadowDirs: string[] = [];
  function withEncoder(body: string | null): CommandExecutorPort {
    const dir = mkdtempSync(join(tmpdir(), "lane-diff-encoder-"));
    shadowDirs.push(dir);
    if (body !== null) {
      writeFileSync(join(dir, "base64"), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, "base64"), 0o755);
    }
    const real = new LocalExecutor();
    const path = body === null ? "/usr/bin:/bin" : `${dir}:/usr/bin:/bin`;
    return {
      run: (argv, options) => real.run(argv, { ...options, env: { PATH: path, HOME: tmpdir() } }),
    };
  }
  afterAll(() => {
    for (const dir of shadowDirs) rmSync(dir, { recursive: true, force: true });
  }, 60_000);
  const encoders: [string, string | null][] = [
    ["an encoder that fails at once", "exit 1"],
    ["an encoder that dies with no output", "cat >/dev/null; exit 141"],
    ["an encoder that truncates its payload but exits 0", "head -c 2"],
    ["an encoder that prints garbage but exits 0", "cat >/dev/null; echo AAAA"],
  ];
  for (const [name, body] of encoders) {
    it(`${name}: round 1 is an error, never clean`, async () => {
      const repo = makeRepo();
      put(repo, "packages/x/src/s.ts", `const t = "${tok}";\n`);
      const result = await new LaneDiffCheckAdapter(withEncoder(body)).checkLaneDiff({
        worktreePath: repo, baseCommit: baseOf(repo), allowedPathPrefixes: PREFIXES,
      });
      expect(result.outcome).toBe("error");
    });
    it(`${name}: round 2 is an error, never clean`, async () => {
      const repo = makeRepo();
      put(repo, "packages/x/src/s.ts", `const t = "${tok}";\n`);
      const real = new LocalExecutor();
      const broken = withEncoder(body);
      let calls = 0;
      const executor: CommandExecutorPort = {
        run: (argv, options) => (++calls === 1 ? real.run(argv, options) : broken.run(argv, options)),
      };
      const result = await new LaneDiffCheckAdapter(executor).checkLaneDiff({
        worktreePath: repo, baseCommit: baseOf(repo), allowedPathPrefixes: PREFIXES,
      });
      expect(result.outcome).toBe("error");
    });
  }

  it("with the working encoder in the same minimal PATH the verdict is findings", async () => {
    const repo = makeRepo();
    put(repo, "packages/x/src/s.ts", `const t = "${tok}";\n`);
    const result = await new LaneDiffCheckAdapter(withEncoder("exec /usr/bin/base64 \"$@\"")).checkLaneDiff({
      worktreePath: repo, baseCommit: baseOf(repo), allowedPathPrefixes: PREFIXES,
    });
    expect(result.outcome).toBe("findings");
  });

  it("a missing encoder is an error, never clean", async () => {
    const repo = makeRepo();
    put(repo, "packages/x/src/s.ts", `const t = "${tok}";\n`);
    const real = new LocalExecutor();
    const noBase64: CommandExecutorPort = {
      // a PATH holding only symlinks to the other tools the script needs
      run: (argv, options) => {
        const dir = mkdtempSync(join(tmpdir(), "lane-diff-nob64-"));
        shadowDirs.push(dir);
        for (const tool of ["git", "env", "sh", "awk", "iconv", "mktemp", "cut", "sed", "head", "tr", "wc", "cat", "rm", "readlink", "uname", "dirname"]) {
          for (const base of ["/usr/bin", "/bin"]) {
            try { symlinkSync(join(base, tool), join(dir, tool)); break; } catch { /* next */ }
          }
        }
        return real.run(argv, { ...options, env: { PATH: dir, HOME: tmpdir() } });
      },
    };
    const result = await new LaneDiffCheckAdapter(noBase64).checkLaneDiff({
      worktreePath: repo, baseCommit: baseOf(repo), allowedPathPrefixes: PREFIXES,
    });
    expect(result.outcome).toBe("error");
  });
});

describe("a failing or hostile batched round fails closed (H53)", () => {
  const request = (repo: string) => ({
    worktreePath: repo,
    baseCommit: baseOf(repo),
    allowedPathPrefixes: PREFIXES,
  });
  const fixed = (stdout: string, exitCode: number | null = 0, error?: string): CommandExecutorPort => ({
    run: async () => ({ exitCode, signal: null, stdout, stderr: "", ...(error !== undefined ? { error } : {}) }),
  });

  it.each([
    ["a transport failure", fixed("", 255)],
    ["a timeout", fixed("", null, "timed out")],
    ["empty output", fixed("")],
    ["truncated output without END", fixed("BT -\nST 0 - \n")],
    ["an unknown record", fixed("BT -\nXX 0 - \nEND\n")],
    ["a non-base64 payload", fixed("BT -\nST 0 - !!!!\nEND\n")],
    ["a record after END", fixed("END\nBT -\n")],
  ])("%s is an error, never clean", async (_name, executor) => {
    const repo = makeRepo();
    const result = await new LaneDiffCheckAdapter(executor).checkLaneDiff(request(repo));
    expect(result.outcome).toBe("error");
  });

  it("a second round that fails or lies is an error, never clean", async () => {
    const repo = makeRepo();
    put(repo, "packages/x/src/a.ts", `const t = "${tok}";\n`);
    const real = new LocalExecutor();
    let calls = 0;
    const failSecond: CommandExecutorPort = {
      run: async (argv, options) => {
        calls += 1;
        if (calls === 1) return real.run(argv, options);
        return { exitCode: 255, signal: null, stdout: "", stderr: "" };
      },
    };
    expect((await new LaneDiffCheckAdapter(failSecond).checkLaneDiff(request(repo))).outcome).toBe("error");
    calls = 0;
    const emptySecond: CommandExecutorPort = {
      run: async (argv, options) => {
        calls += 1;
        if (calls === 1) return real.run(argv, options);
        return { exitCode: 0, signal: null, stdout: "END\n", stderr: "" };
      },
    };
    expect((await new LaneDiffCheckAdapter(emptySecond).checkLaneDiff(request(repo))).outcome).toBe("error");
  });

  it("a second round with an extra well-formed record is an error", async () => {
    const repo = makeRepo();
    put(repo, "packages/x/src/a.ts", "export const a = 2;\n");
    const real = new LocalExecutor();
    let calls = 0;
    const extra: CommandExecutorPort = {
      run: async (argv, options) => {
        calls += 1;
        const out = await real.run(argv, options);
        if (calls === 1) return out;
        return { ...out, stdout: out.stdout.replace(/END\n$/, "W 9 0 0 \nEND\n") };
      },
    };
    expect((await new LaneDiffCheckAdapter(extra).checkLaneDiff(request(repo))).outcome).toBe("error");
  });

  it("the codec rejects malformed lines and accepts a well-formed stream", () => {
    const tags = new Set(["ST"]);
    const counts = { ST: 3 };
    expect(parseBatchOutput("ST 0 - 2 aGk=\nEND\n", tags, counts)?.[0].payload.toString()).toBe("hi");
    expect(parseBatchOutput("ST 0 - 2 aGk\nEND\n", tags, counts)).toBeNull();
    expect(parseBatchOutput("ST 0 - aGk=\nEND\n", tags, counts)).toBeNull();
    expect(parseBatchOutput("ST x - 2 aGk=\nEND\n", tags, counts)).toBeNull();
    expect(parseBatchOutput("ST 0 - 2 aGk=\nEND", tags, counts)).toBeNull();
    // length mismatch: a payload shorter or longer than the remotely measured byte count
    expect(parseBatchOutput("ST 0 - 5 aGk=\nEND\n", tags, counts)).toBeNull();
    expect(parseBatchOutput("ST 0 - 0 aGk=\nEND\n", tags, counts)).toBeNull();
    expect(parseBatchOutput("ST 0 - 2 \nEND\n", tags, counts)).toBeNull();
  });
});
