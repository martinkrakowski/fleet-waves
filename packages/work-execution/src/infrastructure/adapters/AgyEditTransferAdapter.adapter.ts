/**
 * AgyEditTransferAdapter implements AgyEditTransferPort over two injected
 * CommandExecutorPort instances: the home host (the worktree) and the agy host
 * (the copy). Bytes move as base64 text. Every git argv is `hardenedGitArgv`;
 * every other command is a fixed argv with no shell. The copy's own `.git` is
 * never read: a collect builds the patch in a fresh git directory outside the
 * copy. A collect first moves the copy to a name of its own, and a discard moves
 * it away before removing it, so a copy being removed is never collected.
 */

import { randomBytes } from "node:crypto";
import type {
  AgyEditCollectRefusal,
  AgyEditCollectRequest,
  AgyEditCollectResult,
  AgyEditCopyRequest,
  AgyEditDiscardResult,
  AgyEditExistsResult,
  AgyEditSeedRefusal,
  AgyEditSeedResult,
  AgyEditTransferPort,
  AgyEditTransferRequest,
  AgyEditUnknown,
} from "../../application/ports/out/AgyEditTransferPort.out-port.js";
import type {
  CommandExecutorPort,
  CommandRunResult,
} from "../../application/ports/out/CommandExecutorPort.out-port.js";
import { containerPathMatches } from "../../domain/project-host-scope.js";
import {
  DEFAULT_SEED_MAX_BUNDLE_BYTES,
  HANDOFF_TIMEOUT_MS,
  isSafeAbsolutePath,
  parentOf,
} from "./AgyBranchHandoffAdapter.adapter.js";
import {
  BASE64_MAX_BUFFER_BYTES,
  PYTHON_CREATE_EXCLUSIVE_SCRIPT,
  PYTHON_DECODE_SCRIPT,
  PYTHON_MKDIR_SCRIPT,
  PYTHON_RMTREE_SCRIPT,
  SMALL_MAX_BUFFER_BYTES,
  bundleToBase64,
  entryRefusal,
  fileAsBase64,
  fileSize,
  parseRawDiff,
  stripOneNewline,
  writeDecodedFile,
  type TransferSteps,
} from "./AgyTransfer.helper.js";
import { filesAreReadable, hasOwnGitFolder } from "./GitClonePinning.helper.js";
import { fromLocalBundle, hardenedGitArgv } from "./LaneDiffCheckAdapter.adapter.js";

/** Cap of the patch brought back from the copy. */
export const MAX_EDIT_PATCH_BYTES = 4 * 1024 * 1024;
/** Cap of the lane brief. */
export const MAX_BRIEF_BYTES = 1024 * 1024;

const LIST_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const TEMP_ID_PATTERN = /^[0-9a-f]{32}$/;
/** Exit codes of a command that did not run as asked: not found, not runnable, ssh failure. */
const TRANSPORT_EXIT_CODES: ReadonlySet<number> = new Set([126, 127, 255]);
const SEED_BRANCH = "refs/heads/seed";
/** The largest file whose base64 text (plus its newline) fits the capture limit. */
const TRANSFER_BYTES_LIMIT = Math.floor((BASE64_MAX_BUFFER_BYTES - 1) / 4) * 3;

function isTransferCap(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= TRANSFER_BYTES_LIMIT;
}

export interface AgyEditTransferAdapterDeps {
  /** Runs commands on the host holding the worktree. */
  readonly home: CommandExecutorPort;
  /** Runs commands on the agy host that holds the copy. */
  readonly agy: CommandExecutorPort;
  /** Absolute directory on the home host for this adapter's temporary files. */
  readonly homeTempDir: string;
  /** Absolute directory on the agy host that holds the copies and the temporary files. */
  readonly agyRoot: string;
  /** Cap of the seed bundle in bytes. */
  readonly seedMaxBundleBytes?: number;
  /** Cap of the returned patch in bytes. */
  readonly maxPatchBytes?: number;
  /** Source of the 32-hex temporary id; defaults to 16 random bytes as hex. */
  readonly tempId?: () => string;
}

/** Renames one directory beside itself without following links: 3 nothing there, 4 the new name is taken. */
const PYTHON_MOVE_SCRIPT = [
  "import errno, os, sys",
  "parts = [s for s in sys.argv[1].split('/') if s]",
  "new = sys.argv[2].rsplit('/', 1)[1]",
  "fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)",
  "try:",
  "    for s in parts[:-1]:",
  "        fd = os.open(s, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)",
  "    os.lstat(parts[-1], dir_fd=fd)",
  "except FileNotFoundError:",
  "    sys.exit(3)",
  "try:",
  "    os.lstat(new, dir_fd=fd)",
  "    sys.exit(4)",
  "except FileNotFoundError:",
  "    pass",
  "try:",
  "    os.rename(parts[-1], new, src_dir_fd=fd, dst_dir_fd=fd)",
  "except FileNotFoundError:",
  "    sys.exit(3)",
  "except OSError as e:",
  "    if e.errno not in (errno.EEXIST, errno.ENOTEMPTY, errno.ENOTDIR):",
  "        raise",
  "    sys.exit(4)",
].join("\n");

type Refusal = AgyEditSeedRefusal | AgyEditCollectRefusal;
type Stopped = AgyEditUnknown | { readonly status: "refused"; readonly reason: Refusal };

/** Control flow of one call: stops it with the result it must return. */
class TransferStop extends Error {
  constructor(readonly outcome: Stopped) {
    super("agy edit transfer stopped");
  }
}

function refuse(reason: Refusal): never {
  throw new TransferStop({ status: "refused", reason });
}

function unknown(reason: AgyEditUnknown["reason"] = "transport"): never {
  throw new TransferStop({ status: "unknown", reason });
}

/** What one call created and must remove. */
class CallState {
  readonly temps: Array<{ readonly host: CommandExecutorPort; readonly path: string }> = [];
  tempRef: { readonly repo: string; readonly ref: string } | undefined;
  claimedCopy: string | undefined;
  /** A copy moved aside for a collect, to be moved back. */
  moved: { readonly from: string; readonly to: string } | undefined;
}

/** Adds variables to a `hardenedGitArgv` command, which starts with `env`. */
function withEnv(argv: readonly string[], ...variables: string[]): string[] {
  return ["env", ...variables, ...argv.slice(1)];
}

/** Git on the agy host: no user or system configuration, attributes or ignore file of that host. */
function agyGit(cwd: string, argv: readonly string[]): string[] {
  return withEnv(
    hardenedGitArgv(cwd, ["-c", "core.excludesFile=/dev/null", ...argv]),
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_ATTR_NOSYSTEM=1",
  );
}

export class AgyEditTransferAdapter implements AgyEditTransferPort {
  private readonly home: CommandExecutorPort;
  private readonly agy: CommandExecutorPort;
  private readonly homeTempDir: string;
  private readonly agyRoot: string;
  private readonly seedMaxBundleBytes: number;
  private readonly maxPatchBytes: number;
  private readonly tempId: () => string;

  constructor(deps: AgyEditTransferAdapterDeps) {
    if (!isSafeAbsolutePath(deps.homeTempDir) || !isSafeAbsolutePath(deps.agyRoot)) {
      throw new RangeError("AgyEditTransferAdapter: homeTempDir and agyRoot must be safe absolute paths");
    }
    this.home = deps.home;
    this.agy = deps.agy;
    this.homeTempDir = deps.homeTempDir;
    this.agyRoot = deps.agyRoot;
    this.seedMaxBundleBytes = deps.seedMaxBundleBytes ?? DEFAULT_SEED_MAX_BUNDLE_BYTES;
    this.maxPatchBytes = deps.maxPatchBytes ?? MAX_EDIT_PATCH_BYTES;
    if (!isTransferCap(this.seedMaxBundleBytes) || !isTransferCap(this.maxPatchBytes)) {
      throw new RangeError("AgyEditTransferAdapter: a byte cap is outside the supported range");
    }
    this.tempId = deps.tempId ?? (() => randomBytes(16).toString("hex"));
  }

  async seed(request: AgyEditTransferRequest): Promise<AgyEditSeedResult> {
    const state = new CallState();
    let outcome: AgyEditSeedResult;
    try {
      outcome = await this.runSeed(request, state);
    } catch (error) {
      outcome = this.outcomeOf(error) as AgyEditSeedResult;
    }
    const cleaned = await this.cleanUp(state);
    if (outcome.status === "seeded" && cleaned) return outcome;
    // A copy this call did not hand over is removed; a failed removal is reported as unknown.
    if (state.claimedCopy !== undefined && !(await this.removeTree(this.agy, state.claimedCopy))) {
      return { status: "unknown", reason: "transport" };
    }
    return outcome.status === "seeded" ? { status: "unknown", reason: "transport" } : outcome;
  }

  async collect(request: AgyEditCollectRequest): Promise<AgyEditCollectResult> {
    const state = new CallState();
    let outcome: AgyEditCollectResult;
    try {
      outcome = await this.runCollect(request, state);
    } catch (error) {
      outcome = this.outcomeOf(error) as AgyEditCollectResult;
    }
    const cleaned = await this.cleanUp(state);
    // `applied` stays: the worktree is written, and another result would say it is not.
    if (!cleaned && outcome.status === "no-edits") return { status: "unknown", reason: "transport" };
    return outcome;
  }

  async discard({ containerPath }: AgyEditCopyRequest): Promise<AgyEditDiscardResult> {
    if (!this.isCopyPath(containerPath)) return { status: "refused", reason: "invalid-path" };
    return (await this.discardCopy(containerPath))
      ? { status: "discarded" }
      : { status: "unknown", reason: "transport" };
  }

  async exists({ containerPath }: AgyEditCopyRequest): Promise<AgyEditExistsResult> {
    if (!this.isCopyPath(containerPath)) return { status: "refused", reason: "invalid-path" };
    try {
      return { status: (await this.isPresent(containerPath)) ? "present" : "absent" };
    } catch (error) {
      return this.outcomeOf(error) as AgyEditExistsResult;
    }
  }

  private outcomeOf(error: unknown): Stopped {
    if (error instanceof TransferStop) return error.outcome;
    return { status: "unknown", reason: "transport" };
  }

  private isCopyPath(containerPath: unknown): boolean {
    return typeof containerPath === "string" && containerPathMatches(this.agyRoot, containerPath);
  }

  /** Removes the temporary directories and the temporary ref; false when one of them remains. */
  private async cleanUp(state: CallState): Promise<boolean> {
    let cleaned = true;
    if (state.moved !== undefined && !(await this.moveBack(state.moved))) cleaned = false;
    for (const temp of [...state.temps].reverse()) {
      if (!(await this.removeTree(temp.host, temp.path))) cleaned = false;
    }
    if (state.tempRef !== undefined) {
      const { repo, ref } = state.tempRef;
      if (!(await this.ranClean(this.home, hardenedGitArgv(repo, ["update-ref", "-d", ref])))) cleaned = false;
    }
    return cleaned;
  }

  /** Moves the copy away and then removes it, so no other call sees it half removed. */
  private async discardCopy(containerPath: string): Promise<boolean> {
    const away = `${containerPath}.discard-${randomBytes(16).toString("hex")}`;
    try {
      const moved = await this.move(containerPath, away);
      if (moved.exitCode === 3) return true;
      if (moved.exitCode !== 0) return false;
    } catch {
      return false;
    }
    return this.removeTree(this.agy, away);
  }

  private move(from: string, to: string): Promise<CommandRunResult> {
    return this.exec(this.agy, ["python3", "-c", PYTHON_MOVE_SCRIPT, from, to]);
  }

  /** Gives a moved copy its own name again; one whose name was taken meanwhile is removed. */
  private async moveBack({ from, to }: { readonly from: string; readonly to: string }): Promise<boolean> {
    try {
      const { exitCode } = await this.move(to, from);
      if (exitCode === 4) return await this.removeTree(this.agy, to);
      return exitCode === 0 || exitCode === 3;
    } catch {
      return false;
    }
  }

  private removeTree(host: CommandExecutorPort, path: string): Promise<boolean> {
    return this.ranClean(host, ["python3", "-c", PYTHON_RMTREE_SCRIPT, path]);
  }

  private async ranClean(host: CommandExecutorPort, argv: readonly string[]): Promise<boolean> {
    try {
      return (await this.exec(host, argv)).exitCode === 0;
    } catch {
      return false;
    }
  }

  /** Runs one command; a run that did not report its own verdict stops the call as unknown. */
  private async exec(
    host: CommandExecutorPort,
    argv: readonly string[],
    maxBufferBytes: number = SMALL_MAX_BUFFER_BYTES,
    input?: string,
  ): Promise<CommandRunResult> {
    let result: CommandRunResult;
    try {
      result = await host.run(argv, {
        timeoutMs: HANDOFF_TIMEOUT_MS,
        maxBufferBytes,
        ...(input === undefined ? {} : { input }),
      });
    } catch {
      return unknown();
    }
    if (result.errorCode !== undefined) return unknown(result.errorCode);
    if (result.exitCode === null || result.signal !== null || TRANSPORT_EXIT_CODES.has(result.exitCode)) {
      return unknown();
    }
    return result;
  }

  /** Runs one command that has no refusal of its own. */
  private async must(
    host: CommandExecutorPort,
    argv: readonly string[],
    maxBufferBytes?: number,
  ): Promise<string> {
    const result = await this.exec(host, argv, maxBufferBytes);
    if (result.exitCode !== 0) return unknown();
    return result.stdout;
  }

  private get steps(): TransferSteps {
    return {
      exec: (host, argv, maxBufferBytes, input) => this.exec(host, argv, maxBufferBytes, input),
      refuse: (reason) => refuse(reason === "bundle-empty" ? "bundle-rejected" : reason),
      fail: () => unknown(),
    };
  }

  private newTempId(): string {
    const id = this.tempId();
    return TEMP_ID_PATTERN.test(id) ? id : unknown();
  }

  /** A fresh owner-only directory, tracked for removal once this call has made it. */
  private async privateDir(host: CommandExecutorPort, dir: string, state: CallState): Promise<string> {
    await this.must(host, ["python3", "-c", PYTHON_MKDIR_SCRIPT, dir, "private", "exclusive"]);
    state.temps.push({ host, path: dir });
    return dir;
  }

  /** The copy path must have the fixed shape and reach no other place through a link. */
  private async requireCopyPath(containerPath: string): Promise<void> {
    if (!this.isCopyPath(containerPath)) return refuse("invalid-path");
    const resolved = await this.must(this.agy, ["realpath", "-m", "--", containerPath]);
    if (stripOneNewline(resolved) !== containerPath) return refuse("invalid-path");
  }

  /** The home path must be the root of a worktree, so a patch path means the same path there. */
  private async requireHomeRoot({ homeWorktreePath, laneFolder }: AgyEditTransferRequest): Promise<void> {
    if (!isSafeAbsolutePath(homeWorktreePath)) return refuse("invalid-path");
    // A git directory also has an empty prefix, so the answer must say it is a work tree too.
    const answer = await this.exec(
      this.home,
      hardenedGitArgv(homeWorktreePath, ["rev-parse", "--is-inside-work-tree", "--show-prefix"]),
    );
    if (answer.exitCode !== 0 || answer.stdout.trim() !== "true") return refuse("invalid-path");
    // The record says whose settings git reads here. A worktree has those of its clone; any other folder is read
    // when its settings are trusted.
    if (laneFolder === "worktree") return;
    const readable =
      (laneFolder !== "own" || (await hasOwnGitFolder(this.home, homeWorktreePath, HANDOFF_TIMEOUT_MS))) &&
      (await filesAreReadable(this.home, homeWorktreePath, HANDOFF_TIMEOUT_MS));
    if (!readable) return refuse("home-unreadable");
  }

  private async headTree(homeWorktreePath: string): Promise<string> {
    const out = await this.must(
      this.home,
      hardenedGitArgv(homeWorktreePath, ["rev-parse", "--verify", "HEAD^{tree}"]),
    );
    const tree = out.trim();
    return SHA_PATTERN.test(tree) ? tree : unknown();
  }

  private async isPresent(path: string): Promise<boolean> {
    for (const flag of ["-e", "-L"]) {
      const result = await this.exec(this.agy, ["test", flag, path]);
      if (result.exitCode === 0) return true;
      if (result.exitCode !== 1) return unknown();
    }
    return false;
  }

  /**
   * Makes one parentless commit of `tree` under a temporary ref, sends its
   * bundle to `agyDir` and fetches it into the repository `intoRepo` there.
   */
  private async sendTree(
    homeWorktreePath: string,
    tree: string,
    id: string,
    agyDir: string,
    intoRepo: (fetch: readonly string[]) => readonly string[],
    state: CallState,
  ): Promise<void> {
    const homeDir = await this.privateDir(this.home, `${this.homeTempDir}/fleet-agy-transfer-${id}.d`, state);
    const git = (argv: readonly string[]): string[] => hardenedGitArgv(homeWorktreePath, argv);
    const committed = await this.must(
      this.home,
      git(["-c", "user.name=fleet", "-c", "user.email=fleet@localhost", "commit-tree", tree, "-m", "seed"]),
    );
    const commit = committed.trim();
    if (!SHA_PATTERN.test(commit)) return unknown();
    const ref = `refs/fleet-agy-transfer/${id}`;
    state.tempRef = { repo: homeWorktreePath, ref };
    await this.must(this.home, git(["update-ref", "--no-deref", ref, commit]));
    const base64 = await bundleToBase64(this.steps, this.home, {
      git,
      path: `${homeDir}/seed.bundle`,
      revision: ref,
      ref,
      expectedSha: commit,
      maxBytes: this.seedMaxBundleBytes,
    });
    const bundlePath = `${agyDir}/seed.bundle`;
    await writeDecodedFile(this.steps, this.agy, `${agyDir}/seed.b64`, bundlePath, base64);
    const fetched = await this.exec(this.agy, fromLocalBundle(intoRepo(["fetch", "--quiet", bundlePath, `${ref}:${SEED_BRANCH}`])));
    if (fetched.exitCode !== 0) return refuse("bundle-rejected");
  }

  private async readBrief(homeWorktreePath: string): Promise<string> {
    const path = `${homeWorktreePath}/.lane/brief.md`;
    const steps: TransferSteps = { ...this.steps, fail: () => refuse("brief-unreadable") };
    const size = await fileSize(steps, this.home, path);
    if (size === 0 || size > MAX_BRIEF_BYTES) return refuse("brief-unreadable");
    return fileAsBase64(steps, this.home, path, size, MAX_BRIEF_BYTES, () => refuse("brief-unreadable"));
  }

  private async runSeed(request: AgyEditTransferRequest, state: CallState): Promise<AgyEditSeedResult> {
    const { homeWorktreePath, containerPath } = request;
    await this.requireCopyPath(containerPath);
    await this.requireHomeRoot(request);
    const status = await this.must(
      this.home,
      hardenedGitArgv(homeWorktreePath, ["status", "--porcelain", "--untracked-files=normal"]),
      LIST_MAX_BUFFER_BYTES,
    );
    if (status !== "") return refuse("home-dirty");
    const brief = await this.readBrief(homeWorktreePath);
    if (await this.isPresent(containerPath)) return refuse("destination-exists");
    const id = this.newTempId();
    const seedTree = await this.headTree(homeWorktreePath);

    const root = parentOf(containerPath);
    await this.must(this.agy, ["python3", "-c", PYTHON_MKDIR_SCRIPT, root, "public", "parents"]);
    const agyDir = await this.privateDir(this.agy, `${root}/.fleet-transfer-${id}.d`, state);
    // `mkdir` fails on an existing path, so only a directory this call made is ever removed.
    const claimed = await this.exec(this.agy, ["python3", "-c", PYTHON_MKDIR_SCRIPT, containerPath, "public", "exclusive"]);
    if (claimed.exitCode !== 0) return refuse("destination-exists");
    state.claimedCopy = containerPath;
    await this.must(this.agy, agyGit(root, ["init", "--quiet", "--template=", containerPath]));
    await this.sendTree(homeWorktreePath, seedTree, id, agyDir, (fetch) => agyGit(containerPath, fetch), state);
    await this.must(this.agy, agyGit(containerPath, ["checkout", "--quiet", "seed"]));

    const briefDir = `${containerPath}/.lane`;
    await this.must(this.agy, ["python3", "-c", PYTHON_MKDIR_SCRIPT, briefDir, "public", "parents"]);
    const encodedPath = `${agyDir}/brief.b64`;
    await writeDecodedFile(this.steps, this.agy, encodedPath, `${agyDir}/brief.md`, brief);
    // The decoder writes only an existing file and follows no link; a tracked brief is overwritten.
    await this.exec(this.agy, ["python3", "-c", PYTHON_CREATE_EXCLUSIVE_SCRIPT, `${briefDir}/brief.md`]);
    await this.must(this.agy, ["python3", "-c", PYTHON_DECODE_SCRIPT, encodedPath, `${briefDir}/brief.md`]);
    return { status: "seeded", seedTree };
  }

  private async runCollect(request: AgyEditCollectRequest, state: CallState): Promise<AgyEditCollectResult> {
    const { homeWorktreePath, containerPath, seedTree } = request;
    await this.requireCopyPath(containerPath);
    await this.requireHomeRoot(request);
    const copy = await this.exec(this.agy, ["test", "-d", containerPath]);
    if (copy.exitCode === 1) return refuse("invalid-path");
    if (copy.exitCode !== 0) return unknown();
    if ((await this.headTree(homeWorktreePath)) !== seedTree) return refuse("home-moved");
    const id = this.newTempId();

    const root = parentOf(containerPath);
    const agyDir = await this.privateDir(this.agy, `${root}/.fleet-transfer-${id}.d`, state);
    const workTree = `${containerPath}.collect-${id}`;
    // Recorded first: a move whose answer is lost is still moved back.
    state.moved = { from: containerPath, to: workTree };
    const moved = await this.move(containerPath, workTree);
    // Only the script's own answers prove nothing moved; any other failure may follow the rename.
    if (moved.exitCode === 3 || moved.exitCode === 4) state.moved = undefined;
    if (moved.exitCode === 3) return refuse("invalid-path");
    if (moved.exitCode !== 0) return unknown();
    const gitDir = `${agyDir}/fresh.git`;
    await this.must(this.agy, agyGit(agyDir, ["init", "--quiet", "--bare", "--template=", gitDir]));
    const fresh = (argv: readonly string[]): string[] =>
      agyGit(agyDir, [`--git-dir=${gitDir}`, `--work-tree=${workTree}`, ...argv]);
    await this.sendTree(homeWorktreePath, seedTree, id, agyDir, fresh, state);
    await this.must(this.agy, fresh(["read-tree", seedTree]));
    await this.must(this.agy, fresh(["add", "-A"]));
    // The brief this adapter placed is not an edit, whether or not the tree ignores it.
    await this.must(this.agy, fresh(["reset", "--quiet", seedTree, "--", ".lane/brief.md"]));
    const patchPath = `${agyDir}/edits.patch`;
    await this.must(
      this.agy,
      fresh([
        "diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv",
        "--no-color", `--output=${patchPath}`, seedTree,
      ]),
    );

    const size = await fileSize(this.steps, this.agy, patchPath);
    if (size === 0) return { status: "no-edits" };
    if (size > this.maxPatchBytes) return refuse("patch-too-large");
    const base64 = await fileAsBase64(this.steps, this.agy, patchPath, size, this.maxPatchBytes, () =>
      refuse("patch-too-large"),
    );
    return this.applyPatch(homeWorktreePath, seedTree, base64, id);
  }

  /** Judges the patch that arrived, in a temporary index, and only then applies it to the worktree. */
  private async applyPatch(
    homeWorktreePath: string,
    seedTree: string,
    base64: string,
    id: string,
  ): Promise<AgyEditCollectResult> {
    // `sendTree` made this directory for the same id.
    const homeDir = `${this.homeTempDir}/fleet-agy-transfer-${id}.d`;
    const patchPath = `${homeDir}/edits.patch`;
    await writeDecodedFile(this.steps, this.home, `${homeDir}/edits.b64`, patchPath, base64);
    const git = (argv: readonly string[]): string[] => hardenedGitArgv(homeWorktreePath, argv);
    const indexed = (argv: readonly string[]): string[] => withEnv(git(argv), `GIT_INDEX_FILE=${homeDir}/index`);

    await this.must(this.home, indexed(["read-tree", "HEAD"]));
    const staged = await this.exec(this.home, indexed(["apply", "--cached", "--whitespace=nowarn", patchPath]));
    if (staged.exitCode !== 0) return refuse("apply-rejected");
    const raw = await this.must(
      this.home,
      indexed(["diff-index", "--cached", "--raw", "-z", "--no-renames", "HEAD"]),
      LIST_MAX_BUFFER_BYTES,
    );
    const entries = parseRawDiff(raw);
    if (entries === undefined) return unknown();
    for (const entry of entries) {
      const refusal = entryRefusal(entry);
      if (refusal !== undefined) return refuse(refusal);
    }

    if ((await this.headTree(homeWorktreePath)) !== seedTree) return refuse("home-moved");
    const applied = await this.exec(this.home, git(["apply", "--whitespace=nowarn", patchPath])).catch(
      (error: unknown) => {
        const outcome = this.outcomeOf(error);
        throw new TransferStop(
          outcome.status === "unknown" ? { ...outcome, homeMayBeWritten: true } : outcome,
        );
      },
    );
    if (applied.exitCode !== 0) return refuse("apply-rejected");
    return { status: "applied" };
  }
}
