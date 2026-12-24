/**
 * The files of one agy run, read on the lane host by one fixed Python script
 * (`python3 -I -c <script> <worktree> <state home or empty>`, Python 3.4 or
 * later), and the decoder of the one JSON object it prints. The script opens
 * each directory relative to the one before and each file relative to the run
 * directory, follows no link there, never waits on a pipe and caps each read.
 */

import type { AgyRunEventFiles } from './AgyRunEventMapper.helper.js';

/** The mapper's own byte limits; a longer text is refused by the mapper. */
const FILE_LIMITS = Object.freeze({ lock: 64 * 1024, out: 256 * 1024, last: 64 * 1024 });
/** `err` is read as its tail, long enough for the mapper to report the dropped head. */
export const ERR_TAIL_BYTES = 256 * 1024;

/** The most bytes the script reads of each file; one past a limit shows a longer file. */
const READ_BYTES = Object.freeze({
  lock: FILE_LIMITS.lock + 1,
  last: FILE_LIMITS.last + 1,
  out: FILE_LIMITS.out + 1,
  err: ERR_TAIL_BYTES,
});

type FileName = keyof typeof READ_BYTES;
const FILE_NAMES: readonly FileName[] = ['lock', 'last', 'out', 'err'];

const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;
const FRAME_BYTES = 4096;

/** The output limit of the command: the largest answer the script can give. */
export const AGY_RUN_FILES_OUTPUT_BYTES = FILE_NAMES.reduce(
  (sum, name) => sum + base64Length(READ_BYTES[name]),
  FRAME_BYTES,
);

export const AGY_RUN_FILES_SCRIPT = `
import base64, errno, hashlib, json, os, stat, sys

class Refused(Exception):
    pass

def usable(path):
    return path.startswith('/') and len(path) <= 4096 and not any(ord(c) < 32 or ord(c) == 127 for c in path)

def checked(path):
    if not usable(path):
        raise Refused('error')
    if '//' in path or any(part in ('.', '..') for part in path.split('/')):
        raise Refused('not-normalised')
    return path

def state_home(given):
    if given:
        return checked(given)
    configured = os.environ.get('XDG_STATE_HOME', '')
    if configured:
        return checked(configured)
    return checked(os.environ.get('HOME', '')).rstrip('/') + '/.local/state'

def entry(name, parent):
    try:
        return os.stat(name, dir_fd=parent, follow_symlinks=False)
    except OSError as failure:
        if failure.errno in (errno.ENOENT, errno.ENOTDIR):
            return None
        raise

def open_directory(name, parent):
    try:
        return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    except OSError:
        found = entry(name, parent)
        if found is not None and stat.S_ISLNK(found.st_mode):
            raise Refused('link-directory')
        if found is None or not stat.S_ISDIR(found.st_mode):
            raise Refused('missing-directory')
        raise

def read_file(name, directory, limit, from_end):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except OSError:
        found = entry(name, directory)
        if found is None:
            return None
        if stat.S_ISLNK(found.st_mode):
            raise Refused('link-file')
        if not stat.S_ISREG(found.st_mode):
            raise Refused('irregular-file')
        raise
    try:
        found = os.fstat(fd)
        if not stat.S_ISREG(found.st_mode):
            raise Refused('irregular-file')
        if from_end and found.st_size > limit:
            os.lseek(fd, found.st_size - limit, os.SEEK_SET)
        data = b''
        while len(data) < limit:
            chunk = os.read(fd, limit - len(data))
            if not chunk:
                break
            data += chunk
        return data
    finally:
        os.close(fd)

def read_run(directory):
    files = {'lock': read_file('lock', directory, ${READ_BYTES.lock}, False), 'last': None, 'out': None, 'err': None}
    if files['lock'] is not None:
        return files
    files['last'] = read_file('last', directory, ${READ_BYTES.last}, True)
    files['out'] = read_file('out', directory, ${READ_BYTES.out}, False)
    files['err'] = read_file('err', directory, ${READ_BYTES.err}, True)
    restarted = entry('lock', directory) is not None
    if restarted or read_file('last', directory, ${READ_BYTES.last}, True) != files['last']:
        raise Refused('changed')
    return files

def main():
    worktree = os.path.realpath(sys.argv[1])
    if not usable(worktree) or not os.path.isdir(os.path.dirname(worktree)):
        raise Refused('error')
    home = state_home(sys.argv[2]).rstrip('/') or '/'
    directory = open_directory(home, None)
    for part in ('agy-run', 'runs', hashlib.sha256(os.fsencode(worktree)).hexdigest()):
        directory = open_directory(part, directory)
    files = read_run(directory)
    return dict((name, None if data is None else base64.b64encode(data).decode('ascii')) for name, data in files.items())

try:
    answer = main()
except Refused as refusal:
    answer = {'reason': refusal.args[0]}
print(json.dumps(answer))
`;

/** The reason of each code the script gives; any other code is an executor error. */
const REASONS: ReadonlyMap<unknown, string> = new Map([
  ['link-directory', 'symlinked run directory'],
  ['missing-directory', 'missing run directory'],
  ['link-file', 'symlinked run file'],
  ['irregular-file', 'irregular run file'],
  ['changed', 'run changed during read'],
  ['not-normalised', 'malformed'],
]);

const UNREADABLE = 'executor error';

export type DecodedAgyRunFiles =
  | { readonly ok: true; readonly files: AgyRunEventFiles }
  | { readonly ok: false; readonly reason: string };

type RawFiles = Record<FileName, Buffer | null>;

const refused = (reason: string): DecodedAgyRunFiles => ({ ok: false, reason });

function parsedObject(stdout: string): Record<string, unknown> | null {
  if (Buffer.byteLength(stdout, 'utf8') > AGY_RUN_FILES_OUTPUT_BYTES) return null;
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** The bytes of one field: null for no file, undefined for what is not canonical base64 within the limit. */
function bytesOf(value: unknown, limit: number): Buffer | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const bytes = Buffer.from(value, 'base64');
  return bytes.toString('base64') === value && bytes.length <= limit ? bytes : undefined;
}

function rawFilesOf(answer: Record<string, unknown>): RawFiles | null {
  if (!hasExactKeys(answer, FILE_NAMES)) return null;
  const files: RawFiles = { lock: null, last: null, out: null, err: null };
  for (const name of FILE_NAMES) {
    const bytes = bytesOf(answer[name], READ_BYTES[name]);
    if (bytes === undefined) return null;
    files[name] = bytes;
  }
  return files;
}

const textOf = (bytes: Buffer | null): string | null => bytes?.toString('utf8') ?? null;

/**
 * The end of `last`, which gains one line for each ended run and of which only
 * the newest line is used. A text longer than the bound loses its first line,
 * which may be cut; an empty result means that no whole line is left.
 */
function lastWithin(bytes: Buffer | null, bound: number): string | null {
  if (bytes === null || bytes.length <= bound) return textOf(bytes);
  const tail = bytes.subarray(bytes.length - bound - 1);
  const lineBreak = tail.indexOf('\n');
  return lineBreak < 0 ? '' : tail.subarray(lineBreak + 1).toString('utf8');
}

/**
 * The texts of one run within the read bounds. `lock` exists only while a lane
 * runs, and then nothing else is used. `out` and `err` are created at dispatch,
 * so their absence refuses.
 */
function boundedFiles(raw: RawFiles, maxReadBytes: number): DecodedAgyRunFiles {
  const bound = (name: keyof typeof FILE_LIMITS): number => Math.min(FILE_LIMITS[name], maxReadBytes);
  if (raw.lock !== null) {
    if (raw.lock.length > bound('lock')) return refused('oversized-lock');
    return { ok: true, files: { lock: textOf(raw.lock), out: null, err: null, last: null } };
  }
  const last = lastWithin(raw.last, bound('last'));
  if (raw.last !== null && raw.last.length > bound('last') && last === '') return refused('oversized-last');
  if (raw.out !== null && raw.out.length > bound('out')) return refused('oversized-out');
  const out = textOf(raw.out);
  const err = textOf(raw.err);
  if (out === null || err === null) return refused('missing run file');
  return { ok: true, files: { lock: null, out, err, last } };
}

/** Decodes the script's output once; what is not exactly its answer is refused. */
export function decodeAgyRunFiles(stdout: string, maxReadBytes: number): DecodedAgyRunFiles {
  const answer = parsedObject(stdout);
  if (answer === null) return refused(UNREADABLE);
  if (hasExactKeys(answer, ['reason'])) return refused(REASONS.get(answer.reason) ?? UNREADABLE);
  const raw = rawFilesOf(answer);
  return raw === null ? refused(UNREADABLE) : boundedFiles(raw, maxReadBytes);
}
