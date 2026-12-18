/**
 * AgyBranchHandoffAdapter implements AgyBranchHandoffPort over three injected
 * CommandExecutorPort instances: the source host (seed bundle), the agy host
 * (container clone) and the relay host (bare relay repository). Bytes move as
 * a git bundle, base64-encoded, so only text crosses the port. Every git argv
 * is `hardenedGitArgv`; every other command is a fixed argv with no shell.
 * The adapter is not called by any use case.
 */

import { randomBytes } from "node:crypto";
import type {
  AgyBranchHandoffPort,
  AgyBranchHandoffRequest,
  AgyFetchCommitResult,
  AgyFetchRefusal,
  AgyHandoffUnknown,
  AgySeedCloneResult,
  AgySeedRefusal,
} from "../../application/ports/out/AgyBranchHandoffPort.out-port.js";
import type {
  CommandExecutorPort,
  CommandRunResult,
} from "../../application/ports/out/CommandExecutorPort.out-port.js";
import { hardenedGitArgv } from "./LaneDiffCheckAdapter.adapter.js";

/** Default cap of the seed bundle; a full-history seed of fleet-v2 is about 38 MiB. */
export const DEFAULT_SEED_MAX_BUNDLE_BYTES = 40 * 1024 * 1024;
/** Cap of the fetch-back bundle (`<parent>..<ref>`). */
export const MAX_FETCH_BUNDLE_BYTES = 4 * 1024 * 1024;
/** Capture limit of the one `base64` call; above the base64 text of the largest allowed seed. */
export const BASE64_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
export const SMALL_MAX_BUFFER_BYTES = 64 * 1024;
export const HANDOFF_TIMEOUT_MS = 120_000;
/** The base64 text is written in chunks of this many characters (a multiple of 4). */
export const BASE64_CHUNK_CHARS = 1024 * 1024;
/** Most commits one fetch-back may carry. */
export const MAX_FETCH_COMMITS = 50;

const LIST_MAX_BUFFER_BYTES = 1024 * 1024;
const MAX_OWNED_PATHS = 256;
const MAX_PATH_LENGTH = 512;

/** The largest bundle whose base64 text (plus its newline) fits the capture limit. */
const SEED_BUNDLE_BYTES_LIMIT = Math.floor((BASE64_MAX_BUFFER_BYTES - 1) / 4) * 3;

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const TEMP_ID_PATTERN = /^[0-9a-f]{32}$/;
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const DECIMAL_PATTERN = /^[0-9]+$/;
const RAW_ENTRY_PATTERN = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40,64} [0-9a-f]{40,64} [A-Z]$/;
const BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;

/**
 * Every file the handoff writes is opened by these constant scripts, never by `dd` or a path-based
 * call. Each walks the path one component at a time with `O_NOFOLLOW` (directories) and opens the
 * last component with `O_NOFOLLOW`, so a symlink put in place after the earlier path check cannot
 * redirect the open: there is no gap between resolving and using. Paths reach them as argv.
 */
const PYTHON_NOFOLLOW_PRELUDE = [
  "import os, sys",
  "def opn(path, flags):",
  "    parts = [s for s in path.split('/') if s]",
  "    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)",
  "    try:",
  "        for s in parts[:-1]:",
  "            nxt = os.open(s, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)",
  "            os.close(fd)",
  "            fd = nxt",
  "        return os.open(parts[-1], flags | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=fd)",
  "    finally:",
  "        os.close(fd)",
].join("\n");

/** The decoder reads and writes through descriptors opened without following links. */
export const PYTHON_DECODE_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "import base64",
  "with os.fdopen(opn(sys.argv[1], os.O_RDONLY), 'rb') as src: raw = src.read()",
  "with os.fdopen(opn(sys.argv[2], os.O_WRONLY | os.O_TRUNC), 'wb') as dst: dst.write(base64.b64decode(raw, validate=True))",
].join("\n");

/** Creates the file only when it does not exist (`O_EXCL`), without following links. */
export const PYTHON_CREATE_EXCLUSIVE_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "os.close(opn(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL))",
].join("\n");

/**
 * Makes a directory without following links: every existing component is opened with
 * `O_NOFOLLOW`; `parents` creates missing components, `exclusive` creates only the last one and
 * fails when it exists; the made directory must be ours (`private` also forces mode 0700).
 */
export const PYTHON_MKDIR_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "import stat",
  "parts = [s for s in sys.argv[1].split('/') if s]",
  "mode = 0o700 if sys.argv[2] == 'private' else 0o777",
  "pfd = None",
  "fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)",
  "for i, s in enumerate(parts):",
  "    last = i == len(parts) - 1",
  "    if last and sys.argv[3] == 'exclusive':",
  "        os.mkdir(s, mode, dir_fd=fd)",
  "    else:",
  "        try:",
  "            os.mkdir(s, mode, dir_fd=fd)",
  "        except FileExistsError:",
  "            pass",
  "    nxt = os.open(s, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)",
  "    if pfd is not None:",
  "        os.close(pfd)",
  "    pfd = fd",
  "    fd = nxt",
  "st = os.fstat(fd)",
  "if not stat.S_ISDIR(st.st_mode) or (sys.argv[2] == 'private' and (st.st_uid != os.geteuid() or st.st_mode & 0o077)):",
  "    if sys.argv[3] == 'exclusive' and pfd is not None:",
  "        try:",
  "            os.rmdir(parts[-1], dir_fd=pfd)",
  "        except OSError:",
  "            pass",
  "    sys.exit(3)",
  "os.close(fd)",
].join("\n");

/**
 * Renames `argv[1]` to `argv[2]` through directory descriptors opened without following links.
 * The destination must already be an empty directory this call's caller created: a rename onto
 * anything else (a file, a non-empty directory) fails.
 */
export const PYTHON_RENAME_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "def parent(path):",
  "    parts = [s for s in path.split('/') if s]",
  "    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)",
  "    for s in parts[:-1]:",
  "        nxt = os.open(s, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)",
  "        os.close(fd)",
  "        fd = nxt",
  "    return fd, parts[-1]",
  "sfd, sname = parent(sys.argv[1])",
  "dfd, dname = parent(sys.argv[2])",
  "os.rename(sname, dname, src_dir_fd=sfd, dst_dir_fd=dfd)",
].join("\n");

/** Removes a tree without following links (a link at the end is unlinked, never entered); a missing path is fine. */
export const PYTHON_RMTREE_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "import shutil, stat",
  "parts = [s for s in sys.argv[1].split('/') if s]",
  "fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)",
  "try:",
  "    for s in parts[:-1]:",
  "        nxt = os.open(s, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)",
  "        os.close(fd)",
  "        fd = nxt",
  "    name = parts[-1]",
  "    try:",
  "        st = os.lstat(name, dir_fd=fd)",
  "    except FileNotFoundError:",
  "        sys.exit(0)",
  "    if stat.S_ISDIR(st.st_mode):",
  "        shutil.rmtree(name, dir_fd=fd)",
  "    else:",
  "        os.unlink(name, dir_fd=fd)",
  "finally:",
  "    os.close(fd)",
].join("\n");

/** Prints the size of a regular file opened without following links. */
export const PYTHON_STAT_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "fd = opn(sys.argv[1], os.O_RDONLY)",
  "print(os.fstat(fd).st_size)",
].join("\n");

/** Prints the file's base64 text on one line, reading a descriptor opened without following links. */
export const PYTHON_BASE64_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "import base64",
  "with os.fdopen(opn(sys.argv[1], os.O_RDONLY), 'rb') as src: print(base64.b64encode(src.read()).decode('ascii'))",
].join("\n");

/** Writes stdin to an existing file: `first` truncates, `append` appends; synced before it exits. */
export const PYTHON_WRITE_CHUNK_SCRIPT = [
  PYTHON_NOFOLLOW_PRELUDE,
  "fd = opn(sys.argv[1], os.O_WRONLY | (os.O_APPEND if sys.argv[2] == 'append' else os.O_TRUNC))",
  "view = memoryview(sys.stdin.buffer.read())",
  "while view:",
  "    view = view[os.write(fd, view):]",
  "os.fsync(fd)",
  "os.close(fd)",
].join("\n");

const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
const ABSENT_MODE = "000000";
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set([".git", ".githooks", ".husky", ".lane"]);
const FORBIDDEN_FILE_NAMES: ReadonlySet<string> = new Set([".gitattributes", ".gitmodules"]);

export interface AgyBranchHandoffAdapterDeps {
  /** Runs commands on the host holding the seed source repository. */
  readonly source: CommandExecutorPort;
  /** Runs commands on the agy host that holds the container clone. */
  readonly agy: CommandExecutorPort;
  /** Runs commands on the host holding the bare relay repository. */
  readonly relay: CommandExecutorPort;
  /** Absolute path the adapter never lets an agy path equal or sit under; the guard owns it. */
  readonly guardRoot: string;
  /** Cap of the seed bundle in bytes; defaults to `DEFAULT_SEED_MAX_BUNDLE_BYTES`. */
  readonly seedMaxBundleBytes?: number;
  /** Source of the 32-hex temp file id; defaults to 16 random bytes as hex. */
  readonly tempId?: () => string;
}

type Refusal = AgySeedRefusal | AgyFetchRefusal;
type UnknownOutcome = { readonly status: "unknown"; readonly reason: AgyHandoffUnknown };
type RefusedOutcome = { readonly status: "refused"; readonly reason: Refusal };

/** Control flow of one call: stops it with the result it must return. */
class HandoffStop extends Error {
  constructor(readonly outcome: UnknownOutcome | RefusedOutcome) {
    super("agy branch handoff stopped");
  }
}

function refuse(reason: Refusal): never {
  throw new HandoffStop({ status: "refused", reason });
}

function unknown(reason: AgyHandoffUnknown): never {
  throw new HandoffStop({ status: "unknown", reason });
}

/** The branch predicate of `ProjectProfile`, copied, plus the exact name `HEAD`. */
function isValidBranchName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "HEAD" &&
    BRANCH_NAME_PATTERN.test(value) &&
    !value.startsWith("-") &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.endsWith(".lock") &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

function isSafeAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 2 || value.length > MAX_PATH_LENGTH) return false;
  if (!value.startsWith("/") || value.endsWith("/")) return false;
  return value
    .slice(1)
    .split("/")
    .every((segment) => segment !== "." && segment !== ".." && PATH_SEGMENT_PATTERN.test(segment));
}

function parentOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** A repository-relative owned entry: a file or directory, no `.`/`..`/empty segment. */
function normalizeOwnedEntry(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH) return undefined;
  if (hasControlCharacter(value) || value.startsWith("/")) return undefined;
  const entry = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = entry.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return entry;
}

function decodeOwnedPaths(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OWNED_PATHS) return undefined;
  const entries: string[] = [];
  for (const raw of value as readonly unknown[]) {
    const entry = normalizeOwnedEntry(raw);
    if (entry === undefined) return undefined;
    entries.push(entry);
  }
  return entries;
}

function isForbiddenPath(path: string): boolean {
  const segments = path.toLowerCase().split("/");
  const last = segments[segments.length - 1] ?? "";
  return segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment)) || FORBIDDEN_FILE_NAMES.has(last);
}

function isOwned(path: string, ownedPaths: readonly string[]): boolean {
  // A diff path with `.`/`..`/empty segments can traverse out of an owned
  // prefix (`docs/foo/../../outside.txt` starts with `docs/`), so it is never
  // owned.
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return ownedPaths.some((entry) => path === entry || path.startsWith(`${entry}/`));
}

function defaultTempId(): string {
  return randomBytes(16).toString("hex");
}

function stripOneNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** Whether a cleanup command ran and exited 0. */
function ranClean(result: CommandRunResult): boolean {
  return result.errorCode === undefined && result.signal === null && result.exitCode === 0;
}

/** What one call created and must remove, in creation order. */
class CallState {
  readonly temps: Array<{ readonly host: CommandExecutorPort; readonly path: string }> = [];
  cloneInitPath: string | undefined;
  /** Private directories already made, keyed by host index and path, so each is made once. */
  readonly privateDirs = new Set<string>();

  track(host: CommandExecutorPort, path: string): void {
    this.temps.push({ host, path });
  }
}

export class AgyBranchHandoffAdapter implements AgyBranchHandoffPort {
  private readonly source: CommandExecutorPort;
  private readonly agy: CommandExecutorPort;
  private readonly relay: CommandExecutorPort;
  private readonly guardRoot: string;
  private readonly seedMaxBundleBytes: number;
  private readonly tempId: () => string;

  constructor(deps: AgyBranchHandoffAdapterDeps) {
    if (!isSafeAbsolutePath(deps.guardRoot)) {
      throw new RangeError("AgyBranchHandoffAdapter: guardRoot must be a safe absolute path");
    }
    const seedMax = deps.seedMaxBundleBytes ?? DEFAULT_SEED_MAX_BUNDLE_BYTES;
    if (!Number.isInteger(seedMax) || seedMax < 1 || seedMax > SEED_BUNDLE_BYTES_LIMIT) {
      throw new RangeError("AgyBranchHandoffAdapter: seedMaxBundleBytes is outside the supported range");
    }
    this.source = deps.source;
    this.agy = deps.agy;
    this.relay = deps.relay;
    this.guardRoot = deps.guardRoot;
    this.seedMaxBundleBytes = seedMax;
    this.tempId = deps.tempId ?? defaultTempId;
  }

  async seedContainerClone(request: AgyBranchHandoffRequest): Promise<AgySeedCloneResult> {
    const state = new CallState();
    let outcome: AgySeedCloneResult;
    try {
      outcome = await this.seed(request, state);
    } catch (error) {
      outcome = this.outcomeOf(error) as AgySeedCloneResult;
    }
    return this.settle(outcome, state, outcome.status === "seeded", outcome.status !== "seeded");
  }

  async fetchCommitBack(request: AgyBranchHandoffRequest): Promise<AgyFetchCommitResult> {
    const state = new CallState();
    let outcome: AgyFetchCommitResult;
    try {
      outcome = await this.fetch(request, state);
    } catch (error) {
      outcome = this.outcomeOf(error) as AgyFetchCommitResult;
    }
    return this.settle(outcome, state, outcome.status === "fetched", false);
  }

  private outcomeOf(error: unknown): UnknownOutcome | RefusedOutcome {
    if (error instanceof HandoffStop) return error.outcome;
    return { status: "unknown", reason: "transport" };
  }

  /**
   * Removes everything this call created. A temp file that cannot be removed
   * turns a success into `unknown`/`transport`, because bundle bytes remain on
   * a host; a failed or abandoned result already reports a problem. A clone
   * this call initialised and did not complete is removed, and a failed
   * removal is `unknown`/`transport` whatever the result was.
   */
  private async settle<T extends { readonly status: string }>(
    outcome: T,
    state: CallState,
    isSuccess: boolean,
    removeClone: boolean,
  ): Promise<T | UnknownOutcome> {
    let tempRemoved = true;
    for (const temp of [...state.temps].reverse()) {
      if (!(await this.remove(temp.host, ["python3", "-c", PYTHON_RMTREE_SCRIPT, temp.path]))) tempRemoved = false;
    }
    if (removeClone && state.cloneInitPath !== undefined) {
      if (!(await this.remove(this.agy, ["python3", "-c", PYTHON_RMTREE_SCRIPT, state.cloneInitPath]))) {
        return { status: "unknown", reason: "transport" };
      }
    }
    if (isSuccess && !tempRemoved) return { status: "unknown", reason: "transport" };
    return outcome;
  }

  private async remove(host: CommandExecutorPort, argv: readonly string[]): Promise<boolean> {
    try {
      return ranClean(
        await host.run(argv, { timeoutMs: HANDOFF_TIMEOUT_MS, maxBufferBytes: SMALL_MAX_BUFFER_BYTES }),
      );
    } catch {
      return false;
    }
  }

  /** Runs one command; any run that did not report its own exit code stops the call as unknown. */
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
      return unknown("transport");
    }
    if (result.errorCode !== undefined) return unknown(result.errorCode);
    if (result.exitCode === null || result.signal !== null || typeof result.stdout !== "string") {
      return unknown("transport");
    }
    return result;
  }

  private newTempId(): string {
    let id: unknown;
    try {
      id = this.tempId();
    } catch {
      return unknown("transport");
    }
    if (typeof id !== "string" || !TEMP_ID_PATTERN.test(id)) return unknown("transport");
    return id;
  }

  private async seed(request: AgyBranchHandoffRequest, state: CallState): Promise<AgySeedCloneResult> {
    const { sourceRepoPath, sourceTempDir, agyClonePath, agyTempDir, branchName, expectedParentHead } = request;
    if (!isValidBranchName(branchName)) return refuse("invalid-branch");
    if (typeof expectedParentHead !== "string" || !SHA_PATTERN.test(expectedParentHead)) {
      return refuse("invalid-parent");
    }
    if (
      !isSafeAbsolutePath(sourceRepoPath) ||
      !isSafeAbsolutePath(sourceTempDir) ||
      sourceRepoPath === sourceTempDir ||
      !this.isSafeAgyPaths(agyClonePath, agyTempDir)
    ) {
      return refuse("invalid-path");
    }
    const id = this.newTempId();
    await this.requireUnlinkedAgyPaths(agyClonePath, agyTempDir);
    const ref = `refs/heads/${branchName}`;

    const sourceHead = await this.exec(
      this.source,
      hardenedGitArgv(sourceRepoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]),
    );
    if (sourceHead.exitCode === 1) return refuse("branch-not-at-parent");
    if (sourceHead.exitCode !== 0) return unknown("transport");
    if (sourceHead.stdout.trim() !== expectedParentHead) return refuse("branch-not-at-parent");

    const known = await this.checkExistingClone(agyClonePath, ref, expectedParentHead);
    if (known !== undefined) return known;

    return this.installClone(request, id, ref, state);
  }

  /** Returns a result when the clone path already exists, or undefined when it is absent. */
  private async checkExistingClone(
    agyClonePath: string,
    ref: string,
    expectedParentHead: string,
  ): Promise<AgySeedCloneResult | undefined> {
    const present = await this.exec(this.agy, ["test", "-e", agyClonePath]);
    if (present.exitCode !== 0 && present.exitCode !== 1) return unknown("transport");
    if (present.exitCode !== 0) return undefined;
    const existing = await this.exec(
      this.agy,
      hardenedGitArgv(agyClonePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]),
    );
    if (existing.exitCode === 0 && existing.stdout.trim() === expectedParentHead) {
      return { status: "already-seeded", head: expectedParentHead };
    }
    if (existing.exitCode === 0 || existing.exitCode === 1) return refuse("destination-differs");
    return unknown("transport");
  }

  private async installClone(
    request: AgyBranchHandoffRequest,
    id: string,
    ref: string,
    state: CallState,
  ): Promise<AgySeedCloneResult> {
    const { sourceRepoPath, sourceTempDir, agyClonePath, agyTempDir, branchName, expectedParentHead } = request;
    const sourceBundlePath = `${await this.privateDir(this.source, sourceTempDir, id, state)}/handoff.bundle`;
    const base64 = await this.bundleToBase64(
      this.source,
      sourceRepoPath,
      sourceBundlePath,
      ref,
      ref,
      expectedParentHead,
      this.seedMaxBundleBytes,
      state,
    );
    const agyDir = await this.privateDir(this.agy, agyTempDir, id, state);
    const agyBundlePath = `${agyDir}/handoff.bundle`;
    await this.materialize(this.agy, `${agyDir}/handoff.b64`, agyBundlePath, base64, state);

    // Claim the clone path only when this call creates it: `mkdir` fails on an existing path, so a
    // directory another process made after the absence check is never removed by this call.
    const parentMade = await this.exec(this.agy, [
      "python3", "-c", PYTHON_MKDIR_SCRIPT, parentOf(agyClonePath), "public", "parents",
    ]);
    if (parentMade.exitCode !== 0) return unknown("transport");
    const claimed = await this.exec(this.agy, [
      "python3", "-c", PYTHON_MKDIR_SCRIPT, agyClonePath, "public", "exclusive",
    ]);
    if (claimed.exitCode !== 0) return refuse("destination-differs");
    state.cloneInitPath = agyClonePath;
    // The clone is built inside this call's private directory (owner-only, verified when made), so
    // no other user can swap a component of the path git works on; it is moved into the claimed
    // destination, an empty directory this call created, only after its head is verified.
    const workClone = `${agyDir}/clone`;
    const workMade = await this.exec(this.agy, ["python3", "-c", PYTHON_MKDIR_SCRIPT, workClone, "public", "exclusive"]);
    if (workMade.exitCode !== 0) return unknown("transport");
    const init = await this.exec(this.agy, hardenedGitArgv(agyDir, ["init", "--quiet", workClone]));
    if (init.exitCode !== 0) return unknown("transport");
    const fetched = await this.exec(
      this.agy,
      hardenedGitArgv(workClone, ["fetch", "--quiet", agyBundlePath, `${ref}:${ref}`]),
    );
    if (fetched.exitCode !== 0) return refuse("bundle-rejected");
    const checkout = await this.exec(
      this.agy,
      hardenedGitArgv(workClone, ["checkout", "--quiet", branchName]),
    );
    if (checkout.exitCode !== 0) return unknown("transport");
    const finalHead = await this.exec(
      this.agy,
      hardenedGitArgv(workClone, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]),
    );
    if (finalHead.exitCode !== 0) return unknown("transport");
    if (finalHead.stdout.trim() !== expectedParentHead) return refuse("bundle-rejected");
    const moved = await this.exec(this.agy, ["python3", "-c", PYTHON_RENAME_SCRIPT, workClone, agyClonePath]);
    if (moved.exitCode !== 0) return refuse("destination-differs");
    return { status: "seeded", head: expectedParentHead };
  
  }

  private async fetch(request: AgyBranchHandoffRequest, state: CallState): Promise<AgyFetchCommitResult> {
    const { relayBarePath, relayTempDir, agyClonePath, agyTempDir, branchName, expectedParentHead } = request;
    if (!isValidBranchName(branchName)) return refuse("invalid-branch");
    if (typeof expectedParentHead !== "string" || !SHA_PATTERN.test(expectedParentHead)) {
      return refuse("invalid-parent");
    }
    const ownedPaths = decodeOwnedPaths(request.ownedPaths);
    if (
      !isSafeAbsolutePath(relayBarePath) ||
      !isSafeAbsolutePath(relayTempDir) ||
      relayBarePath === relayTempDir ||
      !this.isSafeAgyPaths(agyClonePath, agyTempDir) ||
      ownedPaths === undefined
    ) {
      return refuse("invalid-path");
    }
    const id = this.newTempId();
    await this.requireUnlinkedAgyPaths(agyClonePath, agyTempDir);
    const ref = `refs/heads/${branchName}`;
    const parent = expectedParentHead;

    const agyHead = await this.exec(
      this.agy,
      hardenedGitArgv(agyClonePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]),
    );
    if (agyHead.exitCode === 1) return refuse("missing-branch");
    if (agyHead.exitCode !== 0) return unknown("transport");
    const agyHeadSha = agyHead.stdout.trim();
    if (agyHeadSha === parent) return { status: "nothing-to-fetch" };
    if (!SHA_PATTERN.test(agyHeadSha)) return refuse("bundle-rejected");
    const newHead = agyHeadSha;

    const ancestor = await this.exec(
      this.agy,
      hardenedGitArgv(agyClonePath, ["merge-base", "--is-ancestor", parent, newHead]),
    );
    if (ancestor.exitCode === 1) return refuse("not-descendant");
    if (ancestor.exitCode !== 0) return unknown("transport");

    await this.requireRelayAt(relayBarePath, ref, parent);

    const agyBundlePath = `${await this.privateDir(this.agy, agyTempDir, id, state)}/handoff.bundle`;
    const base64 = await this.bundleToBase64(
      this.agy,
      agyClonePath,
      agyBundlePath,
      `${parent}..${ref}`,
      ref,
      newHead,
      MAX_FETCH_BUNDLE_BYTES,
      state,
    );
    const relayDir = await this.privateDir(this.relay, relayTempDir, id, state);
    const relayBundlePath = `${relayDir}/handoff.bundle`;
    await this.materialize(this.relay, `${relayDir}/handoff.b64`, relayBundlePath, base64, state);

    const unbundle = await this.exec(this.relay, hardenedGitArgv(relayBarePath, ["bundle", "unbundle", relayBundlePath]));
    if (unbundle.exitCode !== 0) return refuse("bundle-rejected");

    await this.validateRelayCommits(relayBarePath, parent, newHead, ownedPaths);
    await this.requireRelayAt(relayBarePath, ref, parent);

    const update = await this.exec(
      this.relay,
      hardenedGitArgv(relayBarePath, ["update-ref", "--no-deref", ref, newHead, parent]),
    );
    if (update.exitCode === 1) return refuse("update-rejected");
    if (update.exitCode !== 0) return unknown("transport");
    return { status: "fetched", newHead };
  }

  /**
   * The lexical guard check does not see symlinks. Resolve the guard root, the clone path and the
   * temp directory on the agy host; a path that does not resolve to itself, or that resolves
   * into the guard root, is refused before anything is written.
   */
  private async requireUnlinkedAgyPaths(agyClonePath: string, agyTempDir: string): Promise<void> {
    const resolve = async (path: string): Promise<string> => {
      const result = await this.exec(this.agy, ["realpath", "-m", "--", path]);
      if (result.exitCode !== 0) return unknown("transport");
      return stripOneNewline(result.stdout);
    };
    const guard = await resolve(this.guardRoot);
    const clone = await resolve(agyClonePath);
    const temp = await resolve(agyTempDir);
    if (clone !== agyClonePath || temp !== agyTempDir) return refuse("invalid-path");
    if (isWithin(clone, guard) || isWithin(temp, guard)) return refuse("invalid-path");
  }

  private isSafeAgyPaths(agyClonePath: unknown, agyTempDir: unknown): boolean {
    return (
      isSafeAbsolutePath(agyClonePath) &&
      isSafeAbsolutePath(agyTempDir) &&
      agyClonePath !== agyTempDir &&
      !isWithin(agyTempDir, agyClonePath) &&
      !isWithin(agyClonePath, this.guardRoot) &&
      !isWithin(agyTempDir, this.guardRoot)
    );
  }

  private async requireRelayAt(relayBarePath: string, ref: string, parent: string): Promise<void> {
    const head = await this.exec(
      this.relay,
      hardenedGitArgv(relayBarePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]),
    );
    if (head.exitCode === 1) return refuse("branch-moved");
    if (head.exitCode !== 0) return unknown("transport");
    if (head.stdout.trim() !== parent) return refuse("branch-moved");
  }

  /**
   * Creates `path` exclusively and only then records it for cleanup, so a file that already
   * existed is never overwritten or removed by this call.
   */
  private async createExclusive(host: CommandExecutorPort, path: string, _state: CallState): Promise<void> {
    const created = await this.exec(host, ["python3", "-c", PYTHON_CREATE_EXCLUSIVE_SCRIPT, path]);
    if (created.exitCode !== 0) return refuse("bundle-rejected");
  }

  /**
   * Makes (once per host and temp directory) a fresh private directory, owner-only, named by the
   * call's id, without following links. Every bundle and base64 file of the call lives inside it,
   * and it is removed as one tree, so no later step opens a path anyone else can write to.
   */
  private async privateDir(host: CommandExecutorPort, tempDir: string, id: string, state: CallState): Promise<string> {
    const dir = `${tempDir}/fleet-agy-handoff-${id}.d`;
    const key = `${host === this.source ? "source" : host === this.agy ? "agy" : "relay"}:${dir}`;
    if (state.privateDirs.has(key)) return dir;
    // Tracked only once the exclusive mkdir succeeded, so only a directory this call created is ever
    // removed; the script itself removes a directory it made but could not verify as owner-only.
    const made = await this.exec(host, ["python3", "-c", PYTHON_MKDIR_SCRIPT, dir, "private", "exclusive"]);
    if (made.exitCode !== 0) return refuse("bundle-rejected");
    state.track(host, dir);
    state.privateDirs.add(key);
    return dir;
  }

  /** Cuts one bundle on `host`, checks its size and heads, and returns its base64 text. */
  private async bundleToBase64(
    host: CommandExecutorPort,
    repoPath: string,
    bundlePath: string,
    revision: string,
    ref: string,
    expectedSha: string,
    maxBundleBytes: number,
    state: CallState,
  ): Promise<string> {
    await this.createExclusive(host, bundlePath, state);
    const create = await this.exec(host, hardenedGitArgv(repoPath, ["bundle", "create", bundlePath, revision]));
    if (create.exitCode !== 0) return refuse("bundle-rejected");

    const stat = await this.exec(host, ["python3", "-c", PYTHON_STAT_SCRIPT, bundlePath]);
    const sizeText = stripOneNewline(stat.stdout);
    if (stat.exitCode !== 0 || !DECIMAL_PATTERN.test(sizeText)) return unknown("transport");
    const size = Number(sizeText);
    if (size === 0) return refuse("bundle-empty");
    if (size > maxBundleBytes) return refuse("bundle-too-large");

    const heads = await this.exec(host, hardenedGitArgv(repoPath, ["bundle", "list-heads", bundlePath, ref]));
    if (heads.exitCode !== 0 || heads.stdout.trim() !== `${expectedSha} ${ref}`) return refuse("bundle-rejected");

    const encoded = await this.exec(host, ["python3", "-c", PYTHON_BASE64_SCRIPT, bundlePath], BASE64_MAX_BUFFER_BYTES);
    if (encoded.exitCode !== 0) return unknown("transport");
    const text = stripOneNewline(encoded.stdout);
    if (!BASE64_PATTERN.test(text) || text.length % 4 !== 0) return unknown("transport");
    const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
    const decodedBytes = (text.length / 4) * 3 - padding;
    if (decodedBytes > maxBundleBytes) return refuse("bundle-too-large");
    if (decodedBytes !== size) return unknown("transport");
    return text;
  }

  /** Writes the base64 text in chunks on `host` and decodes it to `bundlePath`. */
  private async materialize(
    host: CommandExecutorPort,
    b64Path: string,
    bundlePath: string,
    base64: string,
    state: CallState,
  ): Promise<void> {
    await this.createExclusive(host, b64Path, state);
    await this.createExclusive(host, bundlePath, state);
    for (let offset = 0; offset < base64.length; offset += BASE64_CHUNK_CHARS) {
      const argv = ["python3", "-c", PYTHON_WRITE_CHUNK_SCRIPT, b64Path, offset === 0 ? "first" : "append"];
      const written = await this.exec(host, argv, SMALL_MAX_BUFFER_BYTES, base64.slice(offset, offset + BASE64_CHUNK_CHARS));
      if (written.exitCode !== 0) return unknown("transport");
    }
    const decoded = await this.exec(host, ["python3", "-c", PYTHON_DECODE_SCRIPT, b64Path, bundlePath]);
    if (decoded.exitCode !== 0) return unknown("transport");
  }

  /** Checks the fetched-back commits inside the relay; refuses before the ref moves. */
  private async validateRelayCommits(
    relayBarePath: string,
    parent: string,
    newHead: string,
    ownedPaths: readonly string[],
  ): Promise<void> {
    const range = `${parent}..${newHead}`;
    const ancestor = await this.exec(
      this.relay,
      hardenedGitArgv(relayBarePath, ["merge-base", "--is-ancestor", parent, newHead]),
    );
    if (ancestor.exitCode === 1) return refuse("not-descendant");
    if (ancestor.exitCode !== 0) return unknown("transport");

    const counted = await this.exec(this.relay, hardenedGitArgv(relayBarePath, ["rev-list", "--count", range]));
    const countText = stripOneNewline(counted.stdout);
    if (counted.exitCode !== 0) return refuse("bundle-rejected");
    if (!DECIMAL_PATTERN.test(countText)) return unknown("transport");
    const count = Number(countText);
    if (count === 0) return refuse("bundle-rejected");
    if (count > MAX_FETCH_COMMITS) return refuse("too-many-commits");

    const merges = await this.exec(
      this.relay,
      hardenedGitArgv(relayBarePath, ["rev-list", "--min-parents=2", range]),
      LIST_MAX_BUFFER_BYTES,
    );
    if (merges.exitCode !== 0) return refuse("bundle-rejected");
    if (merges.stdout.trim() !== "") return refuse("merge-commit");

    const listed = await this.exec(
      this.relay,
      hardenedGitArgv(relayBarePath, ["rev-list", "--reverse", range]),
      LIST_MAX_BUFFER_BYTES,
    );
    if (listed.exitCode !== 0) return refuse("bundle-rejected");
    const commits = listed.stdout.split("\n").filter((line) => line !== "");
    if (commits.length !== count || !commits.every((commit) => SHA_PATTERN.test(commit))) {
      return unknown("transport");
    }

    for (const commit of commits) {
      const diff = await this.exec(
        this.relay,
        hardenedGitArgv(relayBarePath, ["diff-tree", "-r", "--raw", "--no-renames", "-z", "--no-commit-id", commit]),
        LIST_MAX_BUFFER_BYTES,
      );
      if (diff.exitCode !== 0) return refuse("bundle-rejected");
      this.checkRawDiff(diff.stdout, ownedPaths);
    }
  }

  /** Walks `diff-tree --raw -z` output: one `:mode mode sha sha status` token, then one path token. */
  private checkRawDiff(raw: string, ownedPaths: readonly string[]): void {
    const tokens = raw.split("\0");
    if (tokens[tokens.length - 1] === "") tokens.pop();
    if (tokens.length % 2 !== 0) return unknown("transport");
    for (let index = 0; index < tokens.length; index += 2) {
      const entry = RAW_ENTRY_PATTERN.exec(tokens[index] ?? "");
      const path = tokens[index + 1];
      if (entry === null || path === undefined || path === "") return unknown("transport");
      if (isForbiddenPath(path)) return refuse("forbidden-path");
      for (const mode of [entry[1], entry[2]]) {
        if (mode !== undefined && mode !== ABSENT_MODE && !REGULAR_FILE_MODES.has(mode)) {
          return refuse("forbidden-mode");
        }
      }
      if (!isOwned(path, ownedPaths)) return refuse("outside-owned");
    }
  }
}
