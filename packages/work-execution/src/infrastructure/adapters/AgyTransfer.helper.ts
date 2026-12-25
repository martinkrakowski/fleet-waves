/**
 * Steps shared by the two adapters that move data between hosts through
 * `CommandExecutorPort`: only base64 text crosses the port, every file is
 * opened by a constant script without following links, and each caller keeps
 * its own refusal and failure vocabulary.
 */

import type {
  CommandExecutorPort,
  CommandRunResult,
} from "../../application/ports/out/CommandExecutorPort.out-port.js";

/** Capture limit of the one `base64` call; above the base64 text of the largest allowed bundle. */
export const BASE64_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
export const SMALL_MAX_BUFFER_BYTES = 64 * 1024;
/** The base64 text is written in chunks of this many characters (a multiple of 4). */
export const BASE64_CHUNK_CHARS = 1024 * 1024;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const DECIMAL_PATTERN = /^[0-9]+$/;
const RAW_ENTRY_PATTERN = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40,64} [0-9a-f]{40,64} [A-Z]$/;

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
  "        try:",
  "            nxt = os.open(s, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)",
  "        except FileNotFoundError:",
  "            sys.exit(0)",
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

export function stripOneNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function isForbiddenPath(path: string): boolean {
  const segments = path.toLowerCase().split("/");
  const last = segments[segments.length - 1] ?? "";
  return segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment)) || FORBIDDEN_FILE_NAMES.has(last);
}

/** One changed path of `--raw -z` output, with both of its modes. */
export interface RawDiffEntry {
  readonly path: string;
  readonly modes: readonly string[];
}

/** Reads `--raw -z --no-renames` output: one `:mode mode sha sha status` token, then one path token. */
export function parseRawDiff(raw: string): readonly RawDiffEntry[] | undefined {
  const tokens = raw.split("\0");
  if (tokens[tokens.length - 1] === "") tokens.pop();
  if (tokens.length % 2 !== 0) return undefined;
  const entries: RawDiffEntry[] = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const entry = RAW_ENTRY_PATTERN.exec(tokens[index] ?? "");
    const path = tokens[index + 1];
    if (entry === null || path === undefined || path === "") return undefined;
    entries.push({ path, modes: [entry[1] as string, entry[2] as string] });
  }
  return entries;
}

/** The path and mode rules of one changed entry: regular files only, outside the reserved names. */
export function entryRefusal(entry: RawDiffEntry): "forbidden-path" | "forbidden-mode" | undefined {
  if (isForbiddenPath(entry.path)) return "forbidden-path";
  const bad = entry.modes.some((mode) => mode !== ABSENT_MODE && !REGULAR_FILE_MODES.has(mode));
  return bad ? "forbidden-mode" : undefined;
}

/** How one adapter runs a command and stops a call. */
export interface TransferSteps {
  /** Runs one command; stops the call when the run did not report its own exit code. */
  exec(
    host: CommandExecutorPort,
    argv: readonly string[],
    maxBufferBytes?: number,
    input?: string,
  ): Promise<CommandRunResult>;
  refuse(reason: "bundle-rejected" | "bundle-empty" | "bundle-too-large"): never;
  /** Stops the call because a step that should not fail did. */
  fail(): never;
}

/**
 * Creates `path` exclusively, so a file that already existed is never
 * overwritten by this call.
 */
async function createExclusive(steps: TransferSteps, host: CommandExecutorPort, path: string): Promise<void> {
  const created = await steps.exec(host, ["python3", "-c", PYTHON_CREATE_EXCLUSIVE_SCRIPT, path]);
  if (created.exitCode !== 0) return steps.refuse("bundle-rejected");
}

/** The size of a regular file on `host`. */
export async function fileSize(steps: TransferSteps, host: CommandExecutorPort, path: string): Promise<number> {
  const stat = await steps.exec(host, ["python3", "-c", PYTHON_STAT_SCRIPT, path]);
  const sizeText = stripOneNewline(stat.stdout);
  if (stat.exitCode !== 0 || !DECIMAL_PATTERN.test(sizeText)) return steps.fail();
  return Number(sizeText);
}

/** The base64 text of a non-empty file of `size` bytes, checked against that size and the cap. */
export async function fileAsBase64(
  steps: TransferSteps,
  host: CommandExecutorPort,
  path: string,
  size: number,
  maxBytes: number,
  tooLarge: () => never,
): Promise<string> {
  const encoded = await steps.exec(host, ["python3", "-c", PYTHON_BASE64_SCRIPT, path], BASE64_MAX_BUFFER_BYTES);
  if (encoded.exitCode !== 0) return steps.fail();
  const text = stripOneNewline(encoded.stdout);
  if (!BASE64_PATTERN.test(text) || text.length % 4 !== 0) return steps.fail();
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const decodedBytes = (text.length / 4) * 3 - padding;
  if (decodedBytes > maxBytes) return tooLarge();
  if (decodedBytes !== size) return steps.fail();
  return text;
}

/** Cuts one bundle on `host`, checks its size and heads, and returns its base64 text. */
export async function bundleToBase64(
  steps: TransferSteps,
  host: CommandExecutorPort,
  bundle: {
    readonly git: (argv: readonly string[]) => readonly string[];
    readonly path: string;
    readonly revision: string;
    readonly ref: string;
    readonly expectedSha: string;
    readonly maxBytes: number;
  },
): Promise<string> {
  const { git, path, revision, ref, expectedSha, maxBytes } = bundle;
  await createExclusive(steps, host, path);
  const create = await steps.exec(host, git(["bundle", "create", path, revision]));
  if (create.exitCode !== 0) return steps.refuse("bundle-rejected");

  const size = await fileSize(steps, host, path);
  if (size === 0) return steps.refuse("bundle-empty");
  if (size > maxBytes) return steps.refuse("bundle-too-large");

  const heads = await steps.exec(host, git(["bundle", "list-heads", path, ref]));
  if (heads.exitCode !== 0 || heads.stdout.trim() !== `${expectedSha} ${ref}`) {
    return steps.refuse("bundle-rejected");
  }
  return fileAsBase64(steps, host, path, size, maxBytes, () => steps.refuse("bundle-too-large"));
}

/** Writes the base64 text in chunks on `host` and decodes it to `outPath`. */
export async function writeDecodedFile(
  steps: TransferSteps,
  host: CommandExecutorPort,
  b64Path: string,
  outPath: string,
  base64: string,
): Promise<void> {
  await createExclusive(steps, host, b64Path);
  await createExclusive(steps, host, outPath);
  for (let offset = 0; offset < base64.length; offset += BASE64_CHUNK_CHARS) {
    const argv = ["python3", "-c", PYTHON_WRITE_CHUNK_SCRIPT, b64Path, offset === 0 ? "first" : "append"];
    const written = await steps.exec(host, argv, SMALL_MAX_BUFFER_BYTES, base64.slice(offset, offset + BASE64_CHUNK_CHARS));
    if (written.exitCode !== 0) return steps.fail();
  }
  const decoded = await steps.exec(host, ["python3", "-c", PYTHON_DECODE_SCRIPT, b64Path, outPath]);
  if (decoded.exitCode !== 0) return steps.fail();
}
