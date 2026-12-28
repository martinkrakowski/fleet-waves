// Operator configuration of the /runner path space, read once at API startup from the API process
// environment only. No setting is ever placed in a subprocess environment allow-list.
// Refusal reasons are fixed codes that name the setting, never its value.
import { accessSync, constants, lstatSync, mkdirSync, statSync, type Stats } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { installSqliteWarningFilter, loadNodeSqlite } from "@fleet/work-execution";

import { configureRunnerClientFile, readRunnerClientFile } from "./runner-client-tokens.js";
import { createDigestFileCredentialPort, matchDigestRecord, readRunnerDigestFile } from "./runner-digest-file.js";
import { createJobTokenVerifier } from "./runner-job-verifier.js";
import { configureJobTokenVerifierPort, configureRunnerCredentialPort } from "./runner-credentials.js";
import { getLeaseStore, resetLeaseStore, type LeaseMemory } from "./runner-leases.js";
import { RUNNER_MAX_TRUSTED_PROXIES, configureTrustedTlsProxies } from "./runner-limits.js";
import { createRunnerMemoryFile } from "./runner-memory-file.js";

export const RUNNER_TRUSTED_PROXIES_ENV = "FLEET_RUNNER_TRUSTED_PROXIES";
export const RUNNER_DIGEST_FILE_ENV = "FLEET_RUNNER_DIGEST_FILE";
export const RUNNER_CLIENT_DIGEST_FILE_ENV = "FLEET_RUNNER_CLIENT_DIGEST_FILE";
export const RUNNER_DURABLE_OUTCOMES_ENV = "FLEET_RUNNER_DURABLE_OUTCOMES";
/** The folder of the kept memory, and the file in it that the one process using it keeps locked. */
const MEMORY_FOLDER = "runner-state";
export const RUNNER_OWNER_FILE_NAME = "owner.db";
/** How long a start waits for a process that is just ending. */
const OWNER_WAIT_MS = 1_000;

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

/**
 * The lock on the kept memory, held for as long as this process uses it. Two processes on one memory would
 * overwrite each other's whole-file saves, and a granted job could be granted again after a restart.
 *
 * It is SQLite's own exclusive lock on an empty database: an open transaction that never writes. The operating
 * system holds it for the process, so it ends with the process, however that ends, and nobody else can take it
 * before. No record of a holder is kept that could be stale. While it is held, nothing in this process may open
 * and close the file by other means: that would drop the lock.
 */
let memoryOwner: DatabaseSync | null = null;

function closeOwner(owner: DatabaseSync | null): void {
  try {
    owner?.close();
  } catch {
    // the lock ends with the process at the latest
  }
}

function releaseMemory(): void {
  const owner = memoryOwner;
  memoryOwner = null;
  closeOwner(owner);
}

/** Take the lock, or answer null: another process has it, or the file cannot be used. */
function takeMemory(folder: string): DatabaseSync | null {
  installSqliteWarningFilter();
  const sqlite = loadNodeSqlite();
  if (sqlite === null) {
    return null;
  }
  let owner: DatabaseSync | null = null;
  try {
    owner = new sqlite.DatabaseSync(join(folder, RUNNER_OWNER_FILE_NAME), { timeout: OWNER_WAIT_MS });
    owner.exec("BEGIN EXCLUSIVE");
    return owner;
  } catch {
    closeOwner(owner);
    return null;
  }
}

/** Whether it is a directory of the own user without any of the `forbidden` rights. */
function isOwnDirectory(stats: Stats, forbidden: number): boolean {
  const own = typeof process.getuid !== "function" || stats.uid === process.getuid();
  return own && stats.isDirectory() && (stats.mode & forbidden) === 0;
}

function reset(): void {
  configureTrustedTlsProxies(null);
  configureRunnerCredentialPort(null);
  configureJobTokenVerifierPort(null);
  configureRunnerClientFile(null);
  if (getLeaseStore().durable) {
    resetLeaseStore();
  }
  releaseMemory();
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

/**
 * The private folder of the memory, created when it is missing, or null when it cannot be used: the state directory
 * must be there, because a new one in its place would hide the memory of the right one. It must not be writable for
 * others, who could replace the folder, and the folder itself must be private and writable.
 */
function prepareMemoryFolder(stateDir: string): string | null {
  const folder = join(stateDir, MEMORY_FOLDER);
  try {
    if (!isOwnDirectory(statSync(stateDir), 0o022)) {
      return null;
    }
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!isOwnDirectory(lstatSync(folder), 0o077)) {
      return null;
    }
    accessSync(folder, constants.W_OK | constants.X_OK);
    return folder;
  } catch {
    return null;
  }
}

/** Whether an earlier process used the folder: it left its lock file. Anything but a clear "not there" counts as used. */
function wasUsedBefore(folder: string): boolean {
  try {
    lstatSync(join(folder, RUNNER_OWNER_FILE_NAME));
    return true;
  } catch (error: unknown) {
    return (error as { code?: unknown } | null)?.code !== "ENOENT";
  }
}

/**
 * Whether the lease store took the memory file. The lock comes before the load, because a load may already move a
 * damaged file aside. The memory is saved at once, also an empty one, so that a file that is missing at a later start
 * was lost and not just never written. A store whose lock was given back saves nothing more. The caller resets after `false`.
 */
function configureDurableOutcomes(stateDir: string): boolean {
  const folder = prepareMemoryFolder(stateDir);
  const usedBefore = folder !== null && wasUsedBefore(folder);
  const owner = folder === null ? null : takeMemory(folder);
  if (owner === null) {
    return false;
  }
  memoryOwner = owner;
  const file = createRunnerMemoryFile({ stateDir, usedBefore });
  const memory: LeaseMemory = {
    load: () => file.load(),
    save: (value) => memoryOwner === owner && file.save(value),
  };
  const store = resetLeaseStore({ memory });
  // A save that fails here is no reason to refuse: the store tries again before every grant.
  store.saveNow();
  return store.durable;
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
  if (durableOutcomes && (digests.path === null || !isAbsolute(stateDir) || !configureDurableOutcomes(stateDir))) {
    reset();
    return { ok: false, reason: `invalid ${RUNNER_DURABLE_OUTCOMES_ENV}` };
  }
  return { ok: true };
}

/** What an operator should know about the kept memory at startup, or null. Fixed text, no path. */
export function runnerMemoryNotice(): string | null {
  return getLeaseStore().recovered
    ? `the kept runner memory was unreadable or missing; for up to 24 hours, starts of attempts older than that are refused (${RUNNER_DURABLE_OUTCOMES_ENV})`
    : null;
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
