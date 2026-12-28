import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from "../../application/ports/out/CommandExecutorPort.out-port.js";
import { AgyEditTransferAdapter, type AgyEditTransferAdapterDeps } from "./AgyEditTransferAdapter.adapter.js";
import { LocalExecutor } from "./LocalExecutor.adapter.js";
import { memoryTmpdir } from "./__tests__/without-disk-flushes.js";

// Real git and Python: a seed or a collect starts about fifty programs, one after the other.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const COPY_NAME = "0123456789abcdef0123456789abcdef";
const BRIEF = "# Brief\nDo the work.\n";
/** Latin-1 text: not valid UTF-8, and no NUL byte, so git treats it as text. */
const LATIN1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
const LATIN1_EDITED = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0xfc, 0x0a]);

let base: string;
let home: string;
let homeTmp: string;
let agyRoot: string;
let copy: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
  });
}

/** One home worktree and one copy seeded from it: every test gets its own files of them. */
let template: string;
let templateSeedTree: string;

function placeIn(folder: string): void {
  base = folder;
  home = path.join(base, "home");
  homeTmp = path.join(base, "home-tmp");
  agyRoot = path.join(base, "agy-root");
  copy = path.join(agyRoot, COPY_NAME);
}

function newFolder(): string {
  return realpathSync(mkdtempSync(path.join(memoryTmpdir(), "agy-edit-")));
}

function takeFromTemplate(target: string): void {
  cpSync(path.join(template, path.basename(target)), target, { recursive: true, preserveTimestamps: true });
}

beforeAll(async () => {
  template = newFolder();
  placeIn(template);
  mkdirSync(home);
  git(home, "init", "--quiet");
  writeFileSync(path.join(home, ".gitignore"), ".lane/\n");
  writeFileSync(path.join(home, "edit.txt"), "one\n");
  writeFileSync(path.join(home, "delete.txt"), "gone\n");
  writeFileSync(path.join(home, "latin1.txt"), LATIN1);
  git(home, "add", "-A");
  git(home, "commit", "--quiet", "-m", "first");
  writeFileSync(path.join(home, "edit.txt"), "two\n");
  git(home, "commit", "--quiet", "-am", "second");
  mkdirSync(path.join(home, ".lane"));
  writeFileSync(path.join(home, ".lane", "brief.md"), BRIEF);
  templateSeedTree = await seeded(adapter());
});

afterAll(() => {
  rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  placeIn(newFolder());
  takeFromTemplate(home);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** A local executor whose chosen commands can be answered or altered. */
class Intercepting implements CommandExecutorPort {
  private readonly local = new LocalExecutor();

  constructor(
    private readonly before: (argv: readonly string[]) => Partial<CommandRunResult> | undefined = () => undefined,
    private readonly after: (argv: readonly string[]) => void = () => {},
  ) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const reply = this.before(argv);
    if (reply !== undefined) return { exitCode: 0, signal: null, stdout: "", stderr: "", ...reply };
    const result = await this.local.run(argv, options);
    this.after(argv);
    return result;
  }
}

function adapter(overrides: Partial<AgyEditTransferAdapterDeps> = {}): AgyEditTransferAdapter {
  return new AgyEditTransferAdapter({
    home: new LocalExecutor(),
    agy: new LocalExecutor(),
    homeTempDir: homeTmp,
    agyRoot,
    ...overrides,
  });
}

const request = () => ({ homeWorktreePath: home, containerPath: copy });

async function seeded(transfer: AgyEditTransferAdapter): Promise<string> {
  const result = await transfer.seed(request());
  if (result.status !== "seeded") throw new Error(`seed: ${JSON.stringify(result)}`);
  return result.seedTree;
}

/** What `seeded` leaves behind for the unchanged home worktree, without the fifty programs of a seed. */
function seededCopy(): string {
  takeFromTemplate(homeTmp);
  takeFromTemplate(agyRoot);
  return templateSeedTree;
}

/** An agy executor that replaces the produced patch with the given text. */
function patchReplacedBy(patch: string): Intercepting {
  return new Intercepting(undefined, (argv) => {
    const output = argv.find((arg) => arg.startsWith("--output="));
    if (output !== undefined) writeFileSync(output.slice("--output=".length), patch);
  });
}

function newFilePatch(file: string, mode: string, line: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    `new file mode ${mode}`,
    "--- /dev/null",
    `+++ b/${file}`,
    "@@ -0,0 +1 @@",
    `+${line}`,
    "\\ No newline at end of file",
    "",
  ].join("\n");
}

function homeState(): string {
  const index = readFileSync(path.join(home, ".git", "index")).toString("base64");
  return `${git(home, "--no-optional-locks", "status", "--porcelain", "--untracked-files=all")}|${index}`;
}

/** The refusal of a collect, with proof that the home worktree and index were not written. */
async function collectUnwritten(transfer: AgyEditTransferAdapter, seedTree: string) {
  const before = homeState();
  const result = await transfer.collect({ ...request(), seedTree });
  expect(homeState()).toBe(before);
  expect(readdirSync(homeTmp)).toEqual([]);
  return result;
}

const refused = (reason: string) => ({ status: "refused", reason });
const refs = () => git(home, "for-each-ref", "--format=%(refname)");

describe("seed", () => {
  test("copies the HEAD tree without history, with the brief, and leaves no temporary ref", async () => {
    const before = refs();
    const seedTree = await seeded(adapter());

    expect(seedTree).toBe(git(home, "rev-parse", "HEAD^{tree}").trim());
    expect(git(copy, "rev-list", "--count", "--all").trim()).toBe("1");
    expect(git(copy, "rev-parse", "HEAD^{tree}").trim()).toBe(seedTree);
    expect(readFileSync(path.join(copy, ".lane", "brief.md"), "utf8")).toBe(BRIEF);
    expect(refs()).toBe(before);
    expect(readdirSync(homeTmp)).toEqual([]);
    expect(readdirSync(agyRoot)).toEqual([COPY_NAME]);
  });

  test("refuses a path that is relative, dotted, or not a copy directly under the agy root", async () => {
    for (const bad of [
      { homeWorktreePath: "home", containerPath: copy },
      { homeWorktreePath: `${home}/../home`, containerPath: copy },
      { homeWorktreePath: path.join(home, ".lane"), containerPath: copy },
      { homeWorktreePath: path.join(home, ".git"), containerPath: copy },
      { homeWorktreePath: path.join(base, "nowhere"), containerPath: copy },
      { homeWorktreePath: home, containerPath: path.join(agyRoot, "name") },
      { homeWorktreePath: home, containerPath: path.join(agyRoot, "sub", COPY_NAME) },
      { homeWorktreePath: home, containerPath: path.join(base, COPY_NAME) },
    ]) {
      expect(await adapter().seed(bad)).toEqual(refused("invalid-path"));
    }
    expect(existsSync(copy)).toBe(false);
  });

  test("refuses a dirty home worktree", async () => {
    writeFileSync(path.join(home, "stray.txt"), "x\n");
    expect(await adapter().seed(request())).toEqual(refused("home-dirty"));
    expect(existsSync(copy)).toBe(false);
  });

  test("refuses an existing destination and leaves it alone", async () => {
    mkdirSync(copy, { recursive: true });
    writeFileSync(path.join(copy, "kept"), "x");
    expect(await adapter().seed(request())).toEqual(refused("destination-exists"));
    expect(readdirSync(copy)).toEqual(["kept"]);
  });

  test("refuses when the brief is missing or is a link, and reads no other file for it", async () => {
    const brief = path.join(home, ".lane", "brief.md");
    rmSync(brief);
    writeFileSync(path.join(home, ".lane", "other.md"), BRIEF);
    expect(await adapter().seed(request())).toEqual(refused("brief-unreadable"));
    symlinkSync(path.join(home, ".lane", "other.md"), brief);
    expect(await adapter().seed(request())).toEqual(refused("brief-unreadable"));
    expect(existsSync(copy)).toBe(false);
  });

  test("leaves out other .lane files and ignored files", async () => {
    writeFileSync(path.join(home, ".git", "info", "exclude"), "local.env\n");
    writeFileSync(path.join(home, "local.env"), "x\n");
    writeFileSync(path.join(home, ".lane", "other.md"), "x\n");
    await seeded(adapter());

    expect(readdirSync(path.join(copy, ".lane"))).toEqual(["brief.md"]);
    expect(existsSync(path.join(copy, "local.env"))).toBe(false);
  });

  test("refuses a bundle over the cap and removes the copy and the temporary ref", async () => {
    const before = refs();
    expect(await adapter({ seedMaxBundleBytes: 16 }).seed(request())).toEqual(refused("bundle-too-large"));
    expect(existsSync(copy)).toBe(false);
    expect(refs()).toBe(before);
    expect(readdirSync(homeTmp)).toEqual([]);
  });

  test("refuses a bundle the agy host cannot fetch", async () => {
    const agy = new Intercepting((argv) => (argv.includes("fetch") ? { exitCode: 1 } : undefined));
    expect(await adapter({ agy }).seed(request())).toEqual(refused("bundle-rejected"));
    expect(existsSync(copy)).toBe(false);
  });

  test("reports a timeout or a transport failure as unknown, never as refused", async () => {
    const timeout = new Intercepting((argv) =>
      argv.includes("fetch") ? { exitCode: null, errorCode: "timeout" } : undefined,
    );
    expect(await adapter({ agy: timeout }).seed(request())).toEqual({ status: "unknown", reason: "timeout" });
    // Exit 255 at a step whose ordinary failure is a refusal: the connection failed, not the step.
    const dropped = new Intercepting((argv) => (argv.includes("fetch") ? { exitCode: 255 } : undefined));
    expect(await adapter({ agy: dropped }).seed(request())).toEqual({ status: "unknown", reason: "transport" });
    expect(existsSync(copy)).toBe(false);
  });
});

describe("collect", () => {
  test("brings back added, edited, deleted, binary and non-UTF-8 files without committing", async () => {
    const transfer = adapter();
    const seedTree = seededCopy();
    const binary = Buffer.from([0, 1, 2, 255, 0, 128]);
    mkdirSync(path.join(copy, "new"));
    writeFileSync(path.join(copy, "new", "added.sh"), "echo hi\n");
    chmodSync(path.join(copy, "new", "added.sh"), 0o755);
    writeFileSync(path.join(copy, "edit.txt"), "three\n");
    rmSync(path.join(copy, "delete.txt"));
    writeFileSync(path.join(copy, "blob.bin"), binary);
    writeFileSync(path.join(copy, "latin1.txt"), LATIN1_EDITED);
    const head = git(home, "rev-parse", "HEAD");
    const before = refs();

    expect(await transfer.collect({ ...request(), seedTree })).toEqual({ status: "applied" });

    expect(readFileSync(path.join(home, "new", "added.sh"), "utf8")).toBe("echo hi\n");
    expect(readFileSync(path.join(home, "edit.txt"), "utf8")).toBe("three\n");
    expect(existsSync(path.join(home, "delete.txt"))).toBe(false);
    expect(readFileSync(path.join(home, "blob.bin")).equals(binary)).toBe(true);
    expect(readFileSync(path.join(home, "latin1.txt")).equals(LATIN1_EDITED)).toBe(true);
    expect(git(home, "rev-parse", "HEAD")).toBe(head);
    expect(git(home, "diff", "--cached", "--name-only")).toBe("");
    expect(refs()).toBe(before);
    expect(readdirSync(homeTmp)).toEqual([]);
    expect(readdirSync(agyRoot)).toEqual([COPY_NAME]);
  });

  test("answers no-edits for an untouched copy", async () => {
    const transfer = adapter();
    const seedTree = seededCopy();
    expect(await collectUnwritten(transfer, seedTree)).toEqual({ status: "no-edits" });
  });

  test("never reads the copy's own git directory", async () => {
    const transfer = adapter();
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, ".git", "config"), "not a config [");
    writeFileSync(path.join(copy, ".git", "index"), "not an index");
    writeFileSync(path.join(copy, "edit.txt"), "three\n");

    expect(await transfer.collect({ ...request(), seedTree })).toEqual({ status: "applied" });
    expect(git(home, "status", "--porcelain")).toBe(" M edit.txt\n");
  });

  test("refuses a copy path that is a link to somewhere else", async () => {
    const transfer = adapter();
    const seedTree = seededCopy();
    const elsewhere = path.join(base, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, "other.txt"), "x\n");
    rmSync(copy, { recursive: true });
    symlinkSync(elsewhere, copy);
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("invalid-path"));
  });

  test("leaves its own brief out when only a local rule ignores .lane", async () => {
    git(home, "rm", "--quiet", ".gitignore");
    git(home, "commit", "--quiet", "-m", "no committed rule");
    writeFileSync(path.join(home, ".git", "info", "exclude"), ".lane/\n");
    const transfer = adapter();
    const seedTree = await seeded(transfer);
    expect(await collectUnwritten(transfer, seedTree)).toEqual({ status: "no-edits" });
  });

  test("refuses a missing or non-directory copy before anything is made", async () => {
    const seedTree = git(home, "rev-parse", "HEAD^{tree}").trim();
    mkdirSync(homeTmp);
    expect(await collectUnwritten(adapter(), seedTree)).toEqual(refused("invalid-path"));
    expect(existsSync(agyRoot)).toBe(false);
    mkdirSync(agyRoot);
    writeFileSync(copy, "a file\n");
    expect(await collectUnwritten(adapter(), seedTree)).toEqual(refused("invalid-path"));
    expect(readdirSync(agyRoot)).toEqual([COPY_NAME]);
  });

  test("refuses when the home tree moves while the patch is on its way", async () => {
    let moved = false;
    const agy = new Intercepting(undefined, (argv) => {
      if (moved || !argv.some((arg) => arg.startsWith("--output="))) return;
      moved = true;
      writeFileSync(path.join(home, "moved.txt"), "x\n");
      git(home, "add", "moved.txt");
      git(home, "commit", "--quiet", "-m", "moved");
    });
    const transfer = adapter({ agy });
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, "edit.txt"), "three\n");

    expect(await transfer.collect({ ...request(), seedTree })).toEqual(refused("home-moved"));
    expect(git(home, "status", "--porcelain")).toBe("");
  });

  test("refuses when the home tree is no longer the seeded one", async () => {
    const transfer = adapter();
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, "edit.txt"), "three\n");
    writeFileSync(path.join(home, "moved.txt"), "x\n");
    git(home, "add", "moved.txt");
    git(home, "commit", "--quiet", "-m", "moved");
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("home-moved"));
  });

  test.each([".githooks/pre-commit", ".husky/pre-commit", "sub/.gitattributes", ".gitmodules"])(
    "refuses a patch touching %s",
    async (file) => {
      const transfer = adapter();
      const seedTree = seededCopy();
      mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      writeFileSync(path.join(copy, file), "\n");
      expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("forbidden-path"));
    },
  );

  test("refuses a patch touching a path under .lane", async () => {
    const transfer = adapter({ agy: patchReplacedBy(newFilePatch(".lane/other.md", "100644", "x")) });
    const seedTree = seededCopy();
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("forbidden-path"));
    expect(existsSync(path.join(home, ".lane", "other.md"))).toBe(false);
  });

  test("refuses a patch path that climbs out of the worktree", async () => {
    const transfer = adapter({ agy: patchReplacedBy(newFilePatch("../outside.txt", "100644", "x")) });
    const seedTree = seededCopy();
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("apply-rejected"));
    expect(existsSync(path.join(base, "outside.txt"))).toBe(false);
  });

  test("refuses a patch path under an untracked link in the home worktree", async () => {
    const transfer = adapter({ agy: patchReplacedBy(newFilePatch("linked/added.txt", "100644", "x")) });
    const seedTree = seededCopy();
    const outside = path.join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(home, "linked"));
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("apply-rejected"));
    expect(readdirSync(outside)).toEqual([]);
  });

  test("refuses a symlink made in the copy", async () => {
    const transfer = adapter();
    const seedTree = seededCopy();
    symlinkSync("/etc/hostname", path.join(copy, "link"));
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("forbidden-mode"));
  });

  test("judges the patch that arrived, whatever the copy holds", async () => {
    const transfer = adapter({ agy: patchReplacedBy(newFilePatch("link", "120000", "/etc/hostname")) });
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, "regular.txt"), "regular\n");
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("forbidden-mode"));
  });

  test("refuses a patch naming a path inside .git", async () => {
    const transfer = adapter({ agy: patchReplacedBy(newFilePatch(".git/hooks/pre-commit", "100755", "exit 0")) });
    const seedTree = seededCopy();
    const result = await collectUnwritten(transfer, seedTree);
    expect(result.status).toBe("refused");
    expect(["forbidden-path", "apply-rejected"]).toContain((result as { reason: string }).reason);
    expect(existsSync(path.join(home, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  test("refuses a patch that does not apply", async () => {
    const transfer = adapter({ agy: patchReplacedBy("not a patch\n") });
    const seedTree = seededCopy();
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("apply-rejected"));
  });

  test("refuses a patch over the cap", async () => {
    const transfer = adapter({ maxPatchBytes: 64 });
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, "edit.txt"), `${"x".repeat(200)}\n`);
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("patch-too-large"));
  });

  test("reports a failed transfer as unknown, never as refused", async () => {
    // Exit 255 at a step whose ordinary failure is a refusal: the connection failed, not the step.
    const dropped = new Intercepting((argv) => (argv.includes("apply") ? { exitCode: 255 } : undefined));
    const transfer = adapter({ home: dropped });
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, "edit.txt"), "three\n");
    expect(await collectUnwritten(transfer, seedTree)).toEqual({ status: "unknown", reason: "transport" });
  });
});

test("refuses a byte cap the transfer cannot carry", () => {
  for (const bad of [0, Number.NaN, 64 * 1024 * 1024]) {
    expect(() => adapter({ maxPatchBytes: bad })).toThrow(RangeError);
    expect(() => adapter({ seedMaxBundleBytes: bad })).toThrow(RangeError);
  }
});

describe("discard and exists", () => {
  test("report and remove the copy, and accept a missing one", async () => {
    const transfer = adapter();
    expect(await transfer.exists({ containerPath: copy })).toEqual({ status: "absent" });
    seededCopy();
    expect(await transfer.exists({ containerPath: copy })).toEqual({ status: "present" });
    expect(await transfer.discard({ containerPath: copy })).toEqual({ status: "discarded" });
    expect(existsSync(copy)).toBe(false);
    expect(await transfer.discard({ containerPath: copy })).toEqual({ status: "discarded" });
  });

  test("accepts a discard before the agy root exists", async () => {
    expect(await adapter().discard({ containerPath: copy })).toEqual({ status: "discarded" });
    expect(existsSync(agyRoot)).toBe(false);
  });

  test("removes a link at the copy path without entering it", async () => {
    mkdirSync(agyRoot);
    symlinkSync(home, copy);
    expect(await adapter().discard({ containerPath: copy })).toEqual({ status: "discarded" });
    expect(readdirSync(agyRoot)).toEqual([]);
    expect(existsSync(path.join(home, "edit.txt"))).toBe(true);
  });

  test("refuse a path that is not a copy path", async () => {
    expect(await adapter().discard({ containerPath: home })).toEqual(refused("invalid-path"));
    expect(await adapter().exists({ containerPath: agyRoot })).toEqual(refused("invalid-path"));
    expect(existsSync(home)).toBe(true);
  });
});

describe("a discard and a collect of one copy", () => {
  /** Runs a discard just as the collect is about to read the copy's files. */
  function discardingDuringAdd(): { readonly agy: Intercepting; readonly done: () => Promise<unknown> } {
    let pending: Promise<unknown> = Promise.resolve();
    const local = new Intercepting();
    const agy = new (class extends Intercepting {
      override async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
        if (argv.includes("add") && argv.includes("-A")) {
          pending = adapter({ agy: local }).discard({ containerPath: copy });
          await pending;
        }
        return super.run(argv, options);
      }
    })();
    return { agy, done: () => pending };
  }

  test("a discard during a collect leaves the collected copy whole", async () => {
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, "edit.txt"), "three\n");
    const { agy, done } = discardingDuringAdd();

    expect(await adapter({ agy }).collect({ ...request(), seedTree })).toEqual({ status: "applied" });

    expect(await done()).toEqual({ status: "discarded" });
    expect(readFileSync(path.join(home, "edit.txt"), "utf8")).toBe("three\n");
    expect(existsSync(path.join(home, "delete.txt"))).toBe(true);
  });

  test("a discard cut off while removing leaves nothing to collect", async () => {
    const transfer = adapter();
    const seedTree = seededCopy();
    const cutOff = new Intercepting((argv) =>
      argv.at(-1)?.includes(".discard-") === true && argv.length === 4 ? { exitCode: 1 } : undefined,
    );

    expect(await adapter({ agy: cutOff }).discard({ containerPath: copy })).toMatchObject({ status: "unknown" });

    expect(existsSync(copy)).toBe(false);
    expect(await collectUnwritten(transfer, seedTree)).toEqual(refused("invalid-path"));
  });

  test("a collect moves the copy aside and gives it its name again", async () => {
    const seedTree = seededCopy();
    let heldItsName: boolean | undefined;
    const agy = new Intercepting(undefined, (argv) => {
      if (argv.includes("add")) heldItsName = existsSync(copy);
    });

    expect(await adapter({ agy }).collect({ ...request(), seedTree })).toEqual({ status: "no-edits" });

    expect(heldItsName).toBe(false);
    expect(readdirSync(agyRoot)).toEqual([COPY_NAME]);
  });

  /** Makes something at the copy's own name while the copy is moved aside. */
  test.each([
    ["before", false],
    ["after", true],
  ])("a name taken %s the move back looks for it keeps what took it", async (_when, unseen) => {
    const seedTree = seededCopy();
    const taking = new Intercepting(undefined, (argv) => {
      if (!argv.includes("add")) return;
      mkdirSync(copy);
      writeFileSync(path.join(copy, "other.txt"), "other\n");
    });
    // Unseen: the move's own look for the name is answered as if it were still free.
    let replaced = 0;
    const agy: CommandExecutorPort = {
      run: (argv, options) => {
        if (!unseen) return taking.run(argv, options);
        const altered = argv.map((arg) => arg.replace("os.lstat(new, dir_fd=fd)", "raise FileNotFoundError"));
        if (altered.some((arg, index) => arg !== argv[index])) replaced += 1;
        return taking.run(altered, options);
      },
    };

    expect(await adapter({ agy }).collect({ ...request(), seedTree })).toEqual({ status: "no-edits" });

    expect(readdirSync(agyRoot)).toEqual([COPY_NAME]);
    expect(readdirSync(copy)).toEqual(["other.txt"]);
    // The claim and the move back both ran the altered script.
    expect(replaced).toBe(unseen ? 2 : 0);
  });

  test("a move that fails after renaming is moved back", async () => {
    const seedTree = seededCopy();
    const local = new LocalExecutor();
    const agy: CommandExecutorPort = {
      run: async (argv, options) => {
        const result = await local.run(argv, options);
        const claim = argv.length === 5 && argv[4]!.includes(".collect-");
        return claim ? { ...result, exitCode: 1 } : result;
      },
    };

    expect(await adapter({ agy }).collect({ ...request(), seedTree })).toMatchObject({ status: "unknown" });

    expect(readdirSync(agyRoot)).toEqual([COPY_NAME]);
  });

  test("a move that answers a failure is not moved back", async () => {
    const seedTree = seededCopy();
    let moves = 0;
    const agy = new Intercepting((argv) => {
      if (argv.length !== 5 || !argv.some((arg) => arg.includes(".collect-"))) return undefined;
      moves += 1;
      return { exitCode: 4 };
    });

    expect(await adapter({ agy }).collect({ ...request(), seedTree })).toMatchObject({ status: "unknown" });

    expect(moves).toBe(1);
  });

  test("an apply without an answer says the worktree may hold the edits", async () => {
    const seedTree = seededCopy();
    writeFileSync(path.join(copy, "edit.txt"), "three\n");
    const silent = new Intercepting((argv) =>
      argv.includes("apply") && !argv.includes("--cached") ? { exitCode: null, errorCode: "timeout" } : undefined,
    );

    expect(await adapter({ home: silent }).collect({ ...request(), seedTree })).toEqual({
      status: "unknown",
      reason: "timeout",
      homeMayBeWritten: true,
    });
  });
});
