/**
 * The batched remote form of the per-worktree receipt-input and manifest probes (PF1).
 *
 * The per-call form issues one command (one `ssh` over the ssh executor) per
 * probe: the toolchain versions, `turbo.json`, one `printenv` per declared
 * name, the candidate tree hash, and the artifact manifest checks. The batched
 * form runs the same reads inside ONE fixed `sh -c` script per worktree and
 * ONE per host, and returns every raw result as a line-oriented record stream;
 * all decisions stay in the adapters (see `LaneDiffCheckBatch.helper.ts`, whose
 * record codec this reuses).
 *
 * The scripts are fixed text. Every caller-controlled value (worktree path,
 * revision, cache keys, manifest paths, variable names) travels as a
 * positional argument, never inside the script text. Output is untrusted: it
 * is parsed strictly and anything malformed is a failed round (fail closed).
 * Content is carried base64-encoded with a remotely measured byte count, so
 * no byte can forge a record and a damaged payload never matches its count.
 *
 * Caching is in memory only, bounded, and never stores a failure.
 */

import { MAX_ARTIFACT_MANIFEST_CHARS } from '../../domain/artifact-manifest.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { RECORDED_OBJECTS_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import { parseBatchOutput, type BatchRecord } from './LaneDiffCheckBatch.helper.js';

/** Largest `turbo.json` read; a bigger file is unreadable, as in the per-call path. */
export const TURBO_JSON_MAX_BYTES = 65_536;
/** Largest `yarn.lock` or `package.json` read for the lock digest; a bigger file leaves no digest. */
export const LOCK_INPUT_MAX_BYTES = 16 * 1024 * 1024;
/** Largest version-probe output; a bigger one is unreadable. */
export const VERSION_PROBE_MAX_BYTES = 4096;
/** Largest declared environment value (its raw `printenv` output, newline included). */
export const DECLARED_VALUE_MAX_BYTES = 8192;
/** A manifest larger than any valid one is refused at read time. */
export const MANIFEST_READ_MAX_BYTES = MAX_ARTIFACT_MANIFEST_CHARS * 4 + 1024;

/** Host cache lifetime: printenv values and `node --version` are never served past it. */
export const HOST_CACHE_TTL_MS = 300_000;
/** Bound of every cache map; the oldest entry goes first. */
export const PROBE_CACHE_MAX_ENTRIES = 256;

export const WORKTREE_ROUND_TIMEOUT_MS = 60_000;
export const HOST_ROUND_TIMEOUT_MS = 30_000;
export const PROBE_ROUND_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const PREAMBLE = String.raw`T=$(mktemp -d) || exit 3
trap 'rm -rf "$T"' EXIT
emit() { sz=$(wc -c < "$3") || exit 4; sz=$((sz + 0)); base64 < "$3" > "$T/e1" || exit 4; tr -d '\n' < "$T/e1" > "$T/e2" || exit 4; printf '%s %s %s ' "$1" "$2" "$sz" || exit 4; cat "$T/e2" || exit 4; printf '\n' || exit 4; }
none() { : > "$T/n" || exit 4; emit "$1" "$2" "$T/n"; }
dg() { sha256sum < "$1" > "$T/s1" 2>/dev/null || return 1; cut -d' ' -f1 < "$T/s1" > "$T/s2" || return 1; tr -d '\n' < "$T/s2" > "$2"; }
# Bounded copy: "bc limit source copy". 0 copied; 1 unreadable, no regular file or a link; 2 over the limit. The copy is empty unless 0.
bc() {
  : > "$3" || exit 4
  [ -f "$2" ] && [ ! -L "$2" ] || return 1
  head -c "$(($1 + 1))" -- "$2" > "$3" 2>/dev/null || { : > "$3"; return 1; }
  bn=$(wc -c < "$3") || exit 4
  [ "$((bn + 0))" -le "$1" ] || { : > "$3"; return 2; }
}
`;

/**
 * The worktree round. `$1` worktree, `$2` parts (`t`: receipt inputs, `m`:
 * manifest), `$3` the cached lock digest or `-`, `$4` the cached turbo key
 * (`<HEAD>:<turbo.json digest>`) or `-`, `$5` the manifest's directory, `$6`
 * the manifest path (both absolute, or `-`), `$7` the candidate revision or `-`.
 *
 * Every record is `TAG <rc> <bytes> <b64>`:
 * `TR` candidate tree, `HD` HEAD, `LK` digest of yarn.lock+package.json,
 * `TH` toolchain served from the cache or `YV`/`HV`/`TV` the yarn, hexagen and
 * turbo `--version`, `TD` digest of turbo.json, `TX` turbo.json served from the
 * cache or `TJ` its content, `ML`/`ME`/`MS`/`MF` the `test -L dir`, `-e`, `-L`,
 * `-f` answers, `MC` the manifest text, `RP` the canonical worktree path;
 * then `END`.
 */
export const WORKTREE_ROUND_SCRIPT: string =
  PREAMBLE +
  String.raw`W=$1; FL=$2; XL=$3; XT=$4; LD=$5; TG=$6; CR=$7
case $FL in *t*)
  g() { env ${RECORDED_OBJECTS_GIT_ENV_VARS.join(' ')} git -C "$W" -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@" </dev/null; }
  if [ "$CR" != - ]; then g rev-parse --verify --quiet "$CR^{tree}" > "$T/tr" 2>/dev/null; rc=$?; else : > "$T/tr"; rc=1; fi
  emit TR "$rc" "$T/tr"
  g rev-parse --verify --quiet HEAD > "$T/hd" 2>/dev/null; hrc=$?
  emit HD "$hrc" "$T/hd"
  bc ${LOCK_INPUT_MAX_BYTES} "$W/yarn.lock" "$T/yl" && bc ${LOCK_INPUT_MAX_BYTES} "$W/package.json" "$T/pj" && cat "$T/yl" "$T/pj" > "$T/lk0"; lrc=$?
  : > "$T/lk1"
  if [ "$lrc" -eq 0 ]; then dg "$T/lk0" "$T/lk1"; lrc=$?; fi
  emit LK "$lrc" "$T/lk1"
  if [ "$lrc" -eq 0 ] && [ "$(cat "$T/lk1")" = "$XL" ] && [ -x "$W/node_modules/.bin/hexagen" ] && [ -x "$W/node_modules/.bin/turbo" ]; then
    none TH 0
  else
    ver() { tg=$1; shift; ( cd "$W" && "$@" ) > "$T/v0" 2>/dev/null </dev/null; vrc=$?; head -c 4097 "$T/v0" > "$T/v1" || exit 4; emit "$tg" "$vrc" "$T/v1"; }
    ver YV yarn --version
    ver HV "$W/node_modules/.bin/hexagen" --version
    ver TV "$W/node_modules/.bin/turbo" --version
  fi
  bc ${TURBO_JSON_MAX_BYTES} "$W/turbo.json" "$T/tj0"; trc=$?
  : > "$T/td"
  if [ "$trc" -eq 0 ]; then
    dg "$T/tj0" "$T/td"; drc=$?
  else
    drc=1
  fi
  emit TD "$drc" "$T/td"
  if [ "$trc" -eq 0 ] && [ "$drc" -eq 0 ] && [ "$hrc" -eq 0 ] && [ "$(tr -d '\n' < "$T/hd"):$(cat "$T/td")" = "$XT" ]; then
    none TX 0
  else
    emit TJ "$trc" "$T/tj0"
  fi
  ;;
esac
case $FL in *m*)
  test -L "$LD"; none ML "$?"
  test -e "$TG"; ee=$?; none ME "$ee"
  test -L "$TG"; ss=$?; none MS "$ss"
  test -f "$TG"; ff=$?; none MF "$ff"
  realpath -- "$W" > "$T/rp" 2>/dev/null; rc=$?
  [ "$rc" -eq 0 ] || : > "$T/rp"
  emit RP "$rc" "$T/rp"
  if [ "$ee" -eq 0 ] && [ "$ss" -eq 1 ] && [ "$ff" -eq 0 ]; then
    bc ${MANIFEST_READ_MAX_BYTES} "$TG" "$T/mc"; crc=$?
    emit MC "$crc" "$T/mc"
  fi
  ;;
esac
printf 'END\n'
exit 0
`;

/**
 * The host round: `$@` are the declared variable names (validated by the
 * caller). `NV` is `node --version`, `EV` one record per name, in order, each
 * the raw `printenv` result (a value past the cap arrives one byte over it).
 * `$1` is `node` or `-`: whether to read the node version at all. `$2` is the worktree the version is read in
 * (a shim may resolve the version from the directory it runs in), or `-` for none; a worktree that cannot be
 * entered is an unreadable version, never a version read elsewhere.
 */
export const HOST_ROUND_SCRIPT: string =
  PREAMBLE +
  String.raw`WANT=$1; WT=$2; shift 2
if [ "$WANT" = node ]; then
  if [ "$WT" = - ]; then node --version > "$T/v0" 2>/dev/null </dev/null; vrc=$?
  else ( cd "$WT" && node --version ) > "$T/v0" 2>/dev/null </dev/null; vrc=$?; fi
  head -c 4097 "$T/v0" > "$T/v1" || exit 4
  emit NV "$vrc" "$T/v1"
fi
for n in "$@"; do
  printenv "$n" > "$T/v0" 2>/dev/null </dev/null; vrc=$?
  head -c ${DECLARED_VALUE_MAX_BYTES + 1} "$T/v0" > "$T/v1" || exit 4
  emit EV "$vrc" "$T/v1"
done
printf 'END\n'
exit 0
`;

/**
 * The existence round (PF2). `$@` are absolute worktree paths (validated by the
 * caller); one `WX` record per path, in order: rc 0 the path holds a git
 * worktree (`.git` exists), rc 1 the path is definitely missing under a
 * readable parent directory, rc 2 anything else (an unreadable parent, a
 * dangling link, a directory without `.git`): unknown, never absent.
 */
export const EXISTENCE_ROUND_SCRIPT: string =
  PREAMBLE +
  String.raw`for p in "$@"; do
  par=$(dirname -- "$p") || par=
  if [ -e "$p/.git" ]; then
    none WX 0
  elif [ -n "$par" ] && [ -d "$par" ] && [ -r "$par" ] && [ -x "$par" ] && [ ! -e "$p" ] && [ ! -L "$p" ]; then
    none WX 1
  else
    none WX 2
  fi
done
printf 'END\n'
exit 0
`;

export const EXISTENCE_ROUND_TAGS: ReadonlySet<string> = new Set(['WX']);
/** Most paths one existence round carries. */
export const EXISTENCE_ROUND_MAX_PATHS = 64;
export const EXISTENCE_ROUND_TIMEOUT_MS = 30_000;
const EXISTENCE_PATH = /^\/[A-Za-z0-9_@%+=:,./-]{0,1022}$/;

/** A recorded worktree path the existence round will accept: absolute, plain characters, no `..` segment. */
export function isProbeablePath(path: unknown): path is string {
  return typeof path === 'string' && EXISTENCE_PATH.test(path) && !path.split('/').includes('..');
}

/** The argv of one existence round, or null when a path is not probeable or there are too many. */
export function existenceRoundArgv(paths: readonly string[]): string[] | null {
  if (paths.length === 0 || paths.length > EXISTENCE_ROUND_MAX_PATHS) return null;
  if (!paths.every((path) => isProbeablePath(path))) return null;
  return ['sh', '-c', EXISTENCE_ROUND_SCRIPT, 'sh', ...paths];
}

export const WORKTREE_ROUND_TAGS: ReadonlySet<string> = new Set([
  'TR', 'HD', 'LK', 'TH', 'YV', 'HV', 'TV', 'TD', 'TX', 'TJ', 'ML', 'ME', 'MS', 'MF', 'MC', 'RP',
]);
export const HOST_ROUND_TAGS: ReadonlySet<string> = new Set(['NV', 'EV']);
const FIELD_COUNTS: Readonly<Record<string, number>> = {
  WX: 2, TR: 2, HD: 2, LK: 2, TH: 2, YV: 2, HV: 2, TV: 2, TD: 2, TX: 2, TJ: 2, ML: 2, ME: 2, MS: 2, MF: 2, MC: 2, RP: 2, NV: 2, EV: 2,
};

/** A declared name is passed to `printenv` as an argument, so it can never look like an option or a pattern. */
export const DECLARED_ENVIRONMENT_NAME = /^[A-Za-z_]\w{0,127}$/;
export const MAX_DECLARED_ENVIRONMENT_NAMES = 16;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const REVISION_PATTERN = /^[0-9a-fA-F]{4,64}$/;

/** One decoded record of a round: its exit code, and its payload text. */
export interface ProbeRecord {
  readonly rc: number;
  readonly bytes: number;
  readonly text: string;
}

/** The records of a round by tag, in order; null when the stream is malformed. */
export type ProbeRecords = ReadonlyMap<string, readonly ProbeRecord[]>;

/** Parses one round's stdout into records by tag. Null on anything malformed (fail closed). */
export function parseProbeRound(stdout: string, tags: ReadonlySet<string>): ProbeRecords | null {
  const parsed: BatchRecord[] | null = parseBatchOutput(stdout, tags, FIELD_COUNTS);
  if (parsed === null) return null;
  const byTag = new Map<string, ProbeRecord[]>();
  for (const record of parsed) {
    const rc = Number(record.fields[0]);
    if (!Number.isSafeInteger(rc)) return null;
    const list = byTag.get(record.tag) ?? [];
    list.push({ rc, bytes: record.payload.length, text: record.payload.toString('utf8') });
    byTag.set(record.tag, list);
  }
  return byTag;
}

/** The single record of a tag, or undefined when it is absent or repeated. */
export function singleRecord(records: ProbeRecords, tag: string): ProbeRecord | undefined {
  const list = records.get(tag);
  return list !== undefined && list.length === 1 ? list[0] : undefined;
}

/** A digest record's value: rc 0 and 64 lowercase hex characters, else undefined. */
export function digestOf(record: ProbeRecord | undefined): string | undefined {
  return record !== undefined && record.rc === 0 && DIGEST_PATTERN.test(record.text) ? record.text : undefined;
}

/** The argv of the worktree round. Every value is a positional argument. */
export function worktreeRoundArgv(request: {
  readonly worktreePath: string;
  readonly receipt?: { readonly candidateRevision: string; readonly lockDigest: string; readonly turboKey: string };
  readonly manifest?: { readonly directory: string; readonly target: string };
}): string[] {
  const receipt = request.receipt;
  const manifest = request.manifest;
  const parts = (receipt === undefined ? '' : 't') + (manifest === undefined ? '' : 'm');
  return [
    'sh',
    '-c',
    WORKTREE_ROUND_SCRIPT,
    'sh',
    request.worktreePath,
    parts,
    receipt?.lockDigest ?? '-',
    receipt?.turboKey ?? '-',
    manifest?.directory ?? '-',
    manifest?.target ?? '-',
    receipt !== undefined && REVISION_PATTERN.test(receipt.candidateRevision) ? receipt.candidateRevision : '-',
  ];
}

/** The argv of the host round, or null when a name is not a plain variable name or there are too many. */
export function hostRoundArgv(wantNode: boolean, names: readonly string[], worktreePath?: string): string[] | null {
  if (names.length > MAX_DECLARED_ENVIRONMENT_NAMES) return null;
  if (!names.every((name) => DECLARED_ENVIRONMENT_NAME.test(name))) return null;
  return ['sh', '-c', HOST_ROUND_SCRIPT, 'sh', wantNode ? 'node' : '-', worktreePath !== undefined && worktreePath.startsWith('/') ? worktreePath : '-', ...names];
}

/**
 * Runs one round and returns its parsed records, or null on a failed
 * command (non-zero exit, no exit, an error, a throw, a malformed result)
 * or a malformed stream. Never throws.
 */
export async function runProbeRound(
  executor: CommandExecutorPort,
  argv: readonly string[],
  tags: ReadonlySet<string>,
  timeoutMs: number,
  cwd?: string,
): Promise<ProbeRecords | null> {
  try {
    const run = await executor.run(argv, {
      ...(cwd === undefined ? {} : { cwd }),
      timeoutMs,
      maxBufferBytes: PROBE_ROUND_MAX_BUFFER_BYTES,
    });
    if (run === null || typeof run !== 'object') return null;
    if (run.error !== undefined || run.exitCode !== 0 || typeof run.stdout !== 'string') return null;
    return parseProbeRound(run.stdout, tags);
  } catch {
    return null;
  }
}

interface Timed<T> {
  readonly value: T;
  readonly atMs: number;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > PROBE_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
}

/**
 * The in-memory caches of the batched probes (never on disk, bounded, failures
 * never stored). Host values expire after `HOST_CACHE_TTL_MS`; worktree values
 * are valid only while the key read in the same round matches.
 */
export class WorktreeProbeCache {
  private readonly hostValues = new Map<string, Map<string, Timed<string>>>();
  private readonly toolchains = new Map<string, { readonly lockDigest: string; readonly atMs: number; readonly versions: Readonly<Record<'yarn' | 'hexagen' | 'turbo', string>> }>();
  private readonly turbos = new Map<string, { readonly key: string; readonly names: readonly string[] }>();
  private readonly inFlight = new Map<string, Promise<ProbeRecords | null>>();

  /** A live host value (`node` or `env:NAME`), else undefined. */
  hostValue(hostKey: string, item: string, nowMs: number): string | undefined {
    const entry = this.hostValues.get(hostKey)?.get(item);
    if (entry === undefined) return undefined;
    const age = nowMs - entry.atMs;
    if (!(age >= 0 && age < HOST_CACHE_TTL_MS)) {
      this.hostValues.get(hostKey)?.delete(item);
      return undefined;
    }
    return entry.value;
  }

  setHostValue(hostKey: string, item: string, value: string, nowMs: number): void {
    let items = this.hostValues.get(hostKey);
    if (items === undefined) {
      items = new Map();
      remember(this.hostValues, hostKey, items);
    }
    remember(items, item, { value, atMs: nowMs });
  }

  /**
   * One round per key at a time: a second caller that arrives while the first is still running waits for
   * the same answer instead of starting its own round. The entry is gone once the round settles, so a
   * failure is never replayed to a later caller.
   */
  coalesce(key: string, run: () => Promise<ProbeRecords | null>): Promise<ProbeRecords | null> {
    const running = this.inFlight.get(key);
    if (running !== undefined) return running;
    const started = run().finally(() => {
      if (this.inFlight.get(key) === started) this.inFlight.delete(key);
    });
    this.inFlight.set(key, started);
    return started;
  }

  /** The cached lock digest of a worktree on a host while it is live, or `-` (the script's "nothing cached"). */
  expectedLockDigest(worktreePath: string, hostKey = '', nowMs: number = Date.now()): string {
    const entry = this.toolchains.get(cacheKey(hostKey, worktreePath));
    return entry !== undefined && fresh(entry.atMs, nowMs) ? entry.lockDigest : '-';
  }

  expectedTurboKey(worktreePath: string, hostKey = ''): string {
    return this.turbos.get(cacheKey(hostKey, worktreePath))?.key ?? '-';
  }

  toolchain(worktreePath: string, lockDigest: string, hostKey = '', nowMs: number = Date.now()): Readonly<Record<'yarn' | 'hexagen' | 'turbo', string>> | undefined {
    const entry = this.toolchains.get(cacheKey(hostKey, worktreePath));
    return entry !== undefined && entry.lockDigest === lockDigest && fresh(entry.atMs, nowMs) ? entry.versions : undefined;
  }

  setToolchain(worktreePath: string, lockDigest: string, versions: Readonly<Record<'yarn' | 'hexagen' | 'turbo', string>>, hostKey = '', nowMs: number = Date.now()): void {
    remember(this.toolchains, cacheKey(hostKey, worktreePath), { lockDigest, atMs: nowMs, versions });
  }

  turboNames(worktreePath: string, key: string, hostKey = ''): readonly string[] | undefined {
    const entry = this.turbos.get(cacheKey(hostKey, worktreePath));
    return entry !== undefined && entry.key === key ? entry.names : undefined;
  }

  setTurboNames(worktreePath: string, key: string, names: readonly string[], hostKey = ''): void {
    remember(this.turbos, cacheKey(hostKey, worktreePath), { key, names });
  }
}

/** A worktree entry belongs to one host: the same path on another host is a different worktree. */
function cacheKey(hostKey: string, worktreePath: string): string {
  return hostKey + '\u0000' + worktreePath;
}

function fresh(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= 0 && age < HOST_CACHE_TTL_MS;
}
