// Operator configuration of the /runner path space, read once at API startup from the API process
// environment only. No setting is ever placed in a subprocess environment allow-list.
// Refusal reasons are fixed codes that name the setting, never its value.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";

import { configureRunnerClientFile, readRunnerClientFile } from "./runner-client-tokens.js";
import { createDigestFileCredentialPort, matchDigestRecord, readRunnerDigestFile } from "./runner-digest-file.js";
import { createJobTokenVerifier } from "./runner-job-verifier.js";
import { configureJobTokenVerifierPort, configureRunnerCredentialPort } from "./runner-credentials.js";
import { getLeaseStore, resetLeaseStore } from "./runner-leases.js";
import { RUNNER_MAX_TRUSTED_PROXIES, configureTrustedTlsProxies } from "./runner-limits.js";
import { createRunnerMemoryFile } from "./runner-memory-file.js";

export const RUNNER_TRUSTED_PROXIES_ENV = "FLEET_RUNNER_TRUSTED_PROXIES";
export const RUNNER_DIGEST_FILE_ENV = "FLEET_RUNNER_DIGEST_FILE";
export const RUNNER_CLIENT_DIGEST_FILE_ENV = "FLEET_RUNNER_CLIENT_DIGEST_FILE";
export const RUNNER_DURABLE_OUTCOMES_ENV = "FLEET_RUNNER_DURABLE_OUTCOMES";
/** The lock in the state directory that names the process that holds it. */
export const RUNNER_STATE_LOCK_NAME = "owner.lock";

const MAX_RAW_PROXIES_LENGTH = 2048;
const MAX_DIGEST_PATH_LENGTH = 1024;

export type RunnerConfigRefusal = `invalid ${typeof RUNNER_TRUSTED_PROXIES_ENV | typeof RUNNER_DIGEST_FILE_ENV | typeof RUNNER_CLIENT_DIGEST_FILE_ENV | typeof RUNNER_DURABLE_OUTCOMES_ENV}`;
export type RunnerConfigResult = { readonly ok: true } | { readonly ok: false; readonly reason: RunnerConfigRefusal };

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Eight 16-bit groups of a valid IPv6 literal without zone, or null. */
function ipv6Groups(text: string): number[] | null {
  let work = text;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(work);
  if (tail !== null) {
    const octets = tail[1]!.split(".").map(Number);
    work = `${work.slice(0, work.length - tail[1]!.length)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) {
    return null;
  }
  const parse = (part: string): number[] => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (halves.length === 1) {
    return head.length === 8 ? head : null;
  }
  const fill = 8 - head.length - rest.length;
  return fill < 1 ? null : [...head, ...new Array<number>(fill).fill(0), ...rest];
}

/** The text a socket reports for an IPv6 peer (inet_ntop form). */
function inetNtop6(groups: readonly number[]): string {
  const dotted = (hi: number, lo: number): string => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zeroHead = groups.slice(0, 5).every((g) => g === 0);
  if (zeroHead && groups[5] === 0xffff) {
    return `::ffff:${dotted(groups[6]!, groups[7]!)}`;
  }
  if (zeroHead && groups[5] === 0 && groups[6]! !== 0) {
    return `::${dotted(groups[6]!, groups[7]!)}`;
  }
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) {
      j++;
    }
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = (slice: readonly number[]): string => slice.map((g) => g.toString(16)).join(":");
  if (bestLen < 2) {
    return hex(groups);
  }
  return `${hex(groups.slice(0, bestStart))}::${hex(groups.slice(bestStart + bestLen))}`;
}

/** True only for the exact spelling Node reports as socket.remoteAddress for a non-wildcard address. */
function isCanonicalPeerAddress(text: string): boolean {
  const family = isIP(text);
  if (family === 4) {
    return text !== "0.0.0.0" && text.split(".").every((o) => String(Number(o)) === o);
  }
  if (family === 6) {
    const groups = ipv6Groups(text);
    // fe80::/10 peers carry a zone id in Node's report, so no canonical spelling exists: refused.
    return (
      groups !== null &&
      !groups.every((g) => g === 0) &&
      (groups[0]! & 0xffc0) !== 0xfe80 &&
      inetNtop6(groups) === text
    );
  }
  return false;
}

export type ParsedProxies =
  | { readonly ok: true; readonly addresses: readonly string[] | null }
  | { readonly ok: false };

/** Absent, empty or whitespace-only means no proxy is trusted. Any other malformed value is refused. */
export function parseTrustedTlsProxies(raw: string | undefined): ParsedProxies {
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, addresses: null };
  }
  if (raw.length > MAX_RAW_PROXIES_LENGTH || hasControlChar(raw)) {
    return { ok: false };
  }
  const items = raw.split(",");
  if (items.length > RUNNER_MAX_TRUSTED_PROXIES) {
    return { ok: false };
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (item !== item.trim() || !isCanonicalPeerAddress(item) || seen.has(item)) {
      return { ok: false };
    }
    seen.add(item);
  }
  return { ok: true, addresses: [...seen] };
}

// ---------------------------------------------------------------------------------------------
// The one API process that may use a state directory
//
// While the durable switch is on, the memory of the lease store lives in the state directory and
// is written whole. Two API processes that use the same state directory would overwrite each
// other's memory: after a restart a job that was granted could be granted again. The lock file
// names the process that holds the state directory. It is created only when there is none, a lock
// whose holder is gone is taken over, and a lock whose holder is alive is never taken over: the
// second process refuses to start.

/** A record is a pid and the start time of that process; the start time is "-" when it is unknown. */
const STATE_LOCK_RECORD = /^([1-9][0-9]{0,9}) ([0-9]{1,20}|-)\n$/;
/** A record is short; a longer file at that path is not a lock of ours. */
const STATE_LOCK_MAX_BYTES = 64;
/** Linux `pid_max` is at most 2^22; a larger pid cannot name a real process. */
const MAX_PLAUSIBLE_PID = 4_194_304;
/** How often a takeover looks for the guard of another one, and how long it waits between two looks. */
const STATE_LOCK_GUARD_ATTEMPTS = 20;
const STATE_LOCK_GUARD_WAIT_MS = 25;
/** How often the taking of a lock is tried again when its holder let it go in the meantime. */
const STATE_LOCK_ATTEMPTS = 3;

interface StateLock {
  readonly pid: number;
  readonly startedAt: string;
}

/** Close a descriptor without letting the close decide the result. */
function closeQuietly(fd: number | null): void {
  if (fd === null) {
    return;
  }
  try {
    closeSync(fd);
  } catch {
    // the result is already decided
  }
}

/** Remove a file without letting the removal decide the result. */
function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // a file that stays behind is never read again
  }
}

/** The start time of a process as `/proc` has it, or null when it cannot be read. */
function processStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
    return /^[0-9]{1,20}$/.test(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

/** The start time of this process, or "-" when it cannot be read. */
function ourStartTime(): string {
  return processStartTime(process.pid) ?? "-";
}

/** Whether a process with that pid exists: a permission error still means that it does. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as { code?: unknown } | null)?.code !== "ESRCH";
  }
}

/** The record of a lock file, or null when the text is not one. */
function parseStateLock(text: string): StateLock | null {
  const match = STATE_LOCK_RECORD.exec(text);
  if (match === null) {
    return null;
  }
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid > MAX_PLAUSIBLE_PID) {
    return null;
  }
  return { pid, startedAt: match[2]! };
}

/** The record in the lock file, read through one descriptor: a link is never followed. */
function readStateLock(path: string): StateLock | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > STATE_LOCK_MAX_BYTES) {
      return null;
    }
    const buffer = Buffer.alloc(STATE_LOCK_MAX_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, null);
    return parseStateLock(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, read)));
  } catch {
    return null;
  } finally {
    closeQuietly(fd);
  }
}

/**
 * Whether the holder of a lock is still running: its pid, and its start time when that is known.
 * A pid that was given to another process in the meantime is not the holder: the start time tells
 * the two apart.
 */
function holderIsAlive(lock: StateLock): boolean {
  if (!processExists(lock.pid)) {
    return false;
  }
  if (lock.startedAt === "-") {
    return true;
  }
  const startedAt = processStartTime(lock.pid);
  return startedAt === null || startedAt === lock.startedAt;
}

/** Whether a record names this process. */
function isOurLock(lock: StateLock): boolean {
  if (lock.pid !== process.pid) {
    return false;
  }
  return lock.startedAt === "-" || ourStartTime() === lock.startedAt;
}

/** The lock this process holds, or null. */
let heldStateLock: { readonly path: string; readonly lock: StateLock } | null = null;

/** Write the record to a private file and flush it, so that a lock appears with its content. */
function writeLockRecord(path: string, record: string): string | null {
  const temp = `${path}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeSync(fd, record);
    fsyncSync(fd);
    closeQuietly(fd);
    fd = null;
    return temp;
  } catch {
    closeQuietly(fd);
    removeQuietly(temp);
    return null;
  }
}

/** Put a prepared record in place, but only when there is no lock there: the link fails then. */
function linkLockRecord(temp: string, path: string): boolean {
  try {
    linkSync(temp, path);
    return true;
  } catch {
    return false;
  }
}

/** Remove the temporary files that a process which ended in the middle of taking a lock left behind. */
function removeLockLeftovers(stateDir: string): void {
  let names: string[];
  try {
    names = readdirSync(stateDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(`${RUNNER_STATE_LOCK_NAME}.`) && name.endsWith(".tmp")) {
      removeQuietly(join(stateDir, name));
    }
  }
}

/** Take the guard of a takeover, or answer that another process holds it. */
function takeGuard(guard: string, record: string): boolean {
  const temp = writeLockRecord(guard, record);
  if (temp === null) {
    return false;
  }
  try {
    return linkLockRecord(temp, guard);
  } finally {
    removeQuietly(temp);
  }
}

/** A short wait, so that a takeover can wait for the guard of another one. */
function waitForGuard(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STATE_LOCK_GUARD_WAIT_MS);
}

/** Remember the lock this process holds, and let the process give it back when it ends. */
function holdStateLock(path: string, lock: StateLock): void {
  heldStateLock = { path, lock };
  process.off("exit", releaseStateLock);
  process.on("exit", releaseStateLock);
}

/**
 * Take over a lock whose holder is gone. The guard lets one process at a time do this, so that
 * two processes cannot both take the same lock over; the lock is read again under the guard, and a
 * holder that is alive by then keeps it. A guard whose holder is gone is stale and is removed here,
 * so that a process that died in the middle of a takeover does not keep the directory.
 */
function takeOverStateLock(path: string, temp: string): boolean {
  const guard = `${path}.takeover`;
  const record = `${process.pid} ${ourStartTime()}\n`;
  for (let attempt = 0; attempt < STATE_LOCK_GUARD_ATTEMPTS; attempt += 1) {
    if (!takeGuard(guard, record)) {
      const holder = readStateLock(guard);
      if (holder !== null && !holderIsAlive(holder)) {
        removeQuietly(guard);
        continue;
      }
      waitForGuard();
      continue;
    }
    try {
      const existing = readStateLock(path);
      if (existing !== null && holderIsAlive(existing)) {
        return false;
      }
      removeQuietly(path);
      if (!linkLockRecord(temp, path)) {
        return false;
      }
      holdStateLock(path, { pid: process.pid, startedAt: ourStartTime() });
      return true;
    } finally {
      removeQuietly(guard);
    }
  }
  return false;
}

/** What one attempt at taking the lock answered. */
type LockAttempt = "taken" | "held" | "gone";

/**
 * Take the lock of a state directory for this process. The lock is created only when there is
 * none: a lock whose holder is alive is never taken over, and a file that is not a lock of ours is
 * never taken over at all.
 */
function tryStateLock(path: string, record: string): LockAttempt {
  const temp = writeLockRecord(path, record);
  if (temp === null) {
    return "held";
  }
  try {
    if (linkLockRecord(temp, path)) {
      holdStateLock(path, { pid: process.pid, startedAt: ourStartTime() });
      return "taken";
    }
    const existing = readStateLock(path);
    if (existing === null) {
      return existsSync(path) ? "held" : "gone";
    }
    if (isOurLock(existing)) {
      holdStateLock(path, existing);
      return "taken";
    }
    if (holderIsAlive(existing)) {
      return "held";
    }
    return takeOverStateLock(path, temp) ? "taken" : "held";
  } finally {
    removeQuietly(temp);
  }
}

/**
 * Take a state directory for this process. The answer is false when another process holds it: the
 * caller then refuses to start, because two API processes would overwrite each other's memory.
 */
function acquireStateLock(stateDir: string): boolean {
  const path = join(stateDir, RUNNER_STATE_LOCK_NAME);
  removeLockLeftovers(stateDir);
  const record = `${process.pid} ${ourStartTime()}\n`;
  for (let attempt = 0; attempt < STATE_LOCK_ATTEMPTS; attempt += 1) {
    const result = tryStateLock(path, record);
    if (result === "taken") {
      return true;
    }
    if (result === "held") {
      return false;
    }
  }
  return false;
}

/** Give the state directory back: the lock file is removed when it still names this process. */
function releaseStateLock(): void {
  const held = heldStateLock;
  if (held === null) {
    return;
  }
  heldStateLock = null;
  process.off("exit", releaseStateLock);
  const existing = readStateLock(held.path);
  if (existing !== null && existing.pid === held.lock.pid && existing.startedAt === held.lock.startedAt) {
    removeQuietly(held.path);
  }
}

function reset(): void {
  configureTrustedTlsProxies(null);
  configureRunnerCredentialPort(null);
  configureJobTokenVerifierPort(null);
  configureRunnerClientFile(null);
  if (getLeaseStore().durable) {
    resetLeaseStore();
  }
  releaseStateLock();
}

/** Null when the setting is absent or empty. The exact string is validated and used: no trim, resolve or normalize. */
function parseDigestPath(
  raw: string | undefined,
  isValidFile: (path: string) => boolean,
): { readonly ok: true; readonly path: string | null } | { readonly ok: false } {
  if (raw === undefined || raw === "") {
    return { ok: true, path: null };
  }
  const refused =
    raw !== raw.trim() || raw.length > MAX_DIGEST_PATH_LENGTH || hasControlChar(raw) || !raw.startsWith("/") || !isValidFile(raw);
  return refused ? { ok: false } : { ok: true, path: raw };
}

/** Whether the lease store took the memory file: a store that is not durable changes nothing. */
function configureDurableOutcomes(stateDir: string): boolean {
  try {
    // The memory load treats a missing runner-state folder as usable; make sure it can be created
    // before accepting a switch whose first save would otherwise fail.
    mkdirSync(join(stateDir, "runner-state"), { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  // One API process at a time may use a state directory: a second one would overwrite the memory
  // of the first, and a job that was granted could be granted again after a restart.
  if (!acquireStateLock(stateDir)) {
    return false;
  }
  const durable = resetLeaseStore({ memory: createRunnerMemoryFile({ stateDir }) }).durable;
  if (!durable) {
    releaseStateLock();
  }
  return durable;
}

/**
 * The one startup entry for runner operator configuration. Any refusal leaves proxies and the
 * credential port unset, and restores a store without a memory. The job-token verifier is configured
 * only together with the digest file port.
 */
export function configureRunnerFromEnv(env: Record<string, string | undefined>): RunnerConfigResult {
  reset();
  const proxies = parseTrustedTlsProxies(env.FLEET_RUNNER_TRUSTED_PROXIES);
  if (!proxies.ok) {
    return { ok: false, reason: `invalid ${RUNNER_TRUSTED_PROXIES_ENV}` };
  }
  const digests = parseDigestPath(env.FLEET_RUNNER_DIGEST_FILE, (path) => readRunnerDigestFile(path).ok);
  if (!digests.ok) {
    return { ok: false, reason: `invalid ${RUNNER_DIGEST_FILE_ENV}` };
  }
  const clients = parseDigestPath(env.FLEET_RUNNER_CLIENT_DIGEST_FILE, (path) => readRunnerClientFile(path) !== null);
  if (!clients.ok) {
    return { ok: false, reason: `invalid ${RUNNER_CLIENT_DIGEST_FILE_ENV}` };
  }
  // Decoded once at the boundary: only the exact text "1" is on; text, null, wrong types and
  // array-like values are all off as a typed result, never a thrown error.
  const durableOutcomes = env.FLEET_RUNNER_DURABLE_OUTCOMES === "1";
  const rawStateDir = env.FLEET_STATE_DIR;
  const stateDir = typeof rawStateDir === "string" ? rawStateDir.trim() : "";
  if (proxies.addresses !== null && !configureTrustedTlsProxies([...proxies.addresses]).ok) {
    reset();
    return { ok: false, reason: `invalid ${RUNNER_TRUSTED_PROXIES_ENV}` };
  }
  if (digests.path !== null) {
    configureRunnerCredentialPort(createDigestFileCredentialPort(digests.path));
    configureJobTokenVerifierPort(createJobTokenVerifier());
  }
  configureRunnerClientFile(clients.path);
  if (durableOutcomes) {
    if (digests.path === null || !isAbsolute(stateDir) || !configureDurableOutcomes(stateDir)) {
      reset();
      return { ok: false, reason: `invalid ${RUNNER_DURABLE_OUTCOMES_ENV}` };
    }
  }
  return { ok: true };
}

/**
 * The refusal when a configured digest file lists the API's own token, or null. Each file's records are compared
 * directly, so the answer for one file never depends on the other. A file that can no longer be read is refused too.
 */
export function refuseListedApiToken(env: Record<string, string | undefined>, apiToken: string): RunnerConfigResult {
  const runners = env.FLEET_RUNNER_DIGEST_FILE;
  const clients = env.FLEET_RUNNER_CLIENT_DIGEST_FILE;
  const runnerFile = runners === undefined || runners === "" ? null : readRunnerDigestFile(runners);
  const files = [
    { setting: RUNNER_DIGEST_FILE_ENV, records: runnerFile === null ? [] : runnerFile.ok ? runnerFile.records : null },
    { setting: RUNNER_CLIENT_DIGEST_FILE_ENV, records: clients === undefined || clients === "" ? [] : readRunnerClientFile(clients) },
  ] as const;
  for (const { setting, records } of files) {
    if (records === null || matchDigestRecord(records, apiToken) !== null) {
      reset();
      return { ok: false, reason: `invalid ${setting}` };
    }
  }
  return { ok: true };
}
