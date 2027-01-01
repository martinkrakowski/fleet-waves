// The optional task cache of one gate evaluation.
/**
 * Every worktree of a clone shares one turbo cache, so a gate command may
 * take a result another worktree produced. When the host's settings name a
 * `gateSlot.cacheRoot`, the turbo commands of that gate run in the worktree
 * take their results from `<cacheRoot>/<folder name of the worktree>` instead.
 *
 * A root that cannot be used is refused with one fixed code, and a refused
 * root means no cache at all for the turbo commands of that evaluation: the
 * command runs with `TURBO_CACHE=local:,remote:` and never falls back to the
 * shared cache. A refusal alone never changes a verdict. Nothing is written
 * below the cache root here and nothing is removed below it. The names of the
 * folders only keep the runs of two worktrees apart.
 */

import { dirname } from 'node:path';

import type { GatePredicateResult } from '../../application/ports/out/GatePredicatePort.out-port.js';
import { invokesPackageScript } from '../../domain/ci-gate-parity.js';

/** The fixed codes of a refused cache root. */
export type CacheRootRefusalCode =
  | 'not-clean'
  | 'folders-unknown'
  | 'not-a-plain-folder'
  | 'overlap'
  | 'folder-name';

/**
 * One folder the cache root may not be, inside it or around it. `written` is
 * the folder as the caller named it and is null for a folder only the host
 * names; `resolved` is the folder as the host resolved it and is null when
 * the host could not read it.
 */
export interface CacheRootFolderFact {
  readonly written: string | null;
  readonly resolved: string | null;
}

/** What the host answered about the cache root and the folders around it. */
export interface CacheRootFacts {
  /** The root as the host resolved it; null when the host could not resolve it. */
  readonly root: string | null;
  /** Every folder the root may not be, inside it or around it. */
  readonly folders: readonly CacheRootFolderFact[];
}

/** The decision of one evaluation about the task cache of its turbo commands. */
export type GateTaskCacheDecision =
  | { readonly kind: 'off' }
  | { readonly kind: 'accepted'; readonly cacheDir: string }
  | { readonly kind: 'refused'; readonly code: CacheRootRefusalCode };

/** The longest cache root the platform accepts. */
const MAX_CACHE_ROOT_LENGTH = 4096;

/** The folder name of a worktree that may be used as a cache folder. */
const CACHE_FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Whether a path carries a C0, DEL or C1 control character. */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Whether the written cache root is a plain absolute folder path: not `/`,
 * with no empty, `.` or `..` segment, no trailing slash, no control character
 * and not longer than 4096 characters.
 */
export function isCleanCacheRoot(value: string): boolean {
  if (value.length === 0 || value.length > MAX_CACHE_ROOT_LENGTH) return false;
  if (!value.startsWith('/') || value.endsWith('/')) return false;
  if (hasControlCharacter(value)) return false;
  return value
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Whether one path is the other, inside it or around it, by whole segments. */
function overlapsBySegments(left: string, right: string): boolean {
  const leftSegments = left.split('/').filter((segment) => segment !== '' && segment !== '.');
  const rightSegments = right.split('/').filter((segment) => segment !== '' && segment !== '.');
  const shared = Math.min(leftSegments.length, rightSegments.length);
  for (let index = 0; index < shared; index += 1) {
    if (leftSegments[index] !== rightSegments[index]) return false;
  }
  return true;
}

/**
 * The reason the cache root cannot be used, or null when it can. The codes are
 * decided in this order: a root that is not clean is refused before anything
 * is read, a folder list that could not be read is refused before the root is
 * judged, and a root that is not a plain folder is refused before the overlap
 * is judged. Nothing here throws: every odd shape of the facts is an answer.
 */
export function cacheRootRefusal(
  cacheRoot: string,
  facts: CacheRootFacts | null,
): CacheRootRefusalCode | null {
  if (!isCleanCacheRoot(cacheRoot)) return 'not-clean';
  if (facts === null || !Array.isArray(facts.folders)) return 'folders-unknown';
  const usable: { readonly written: string | null; readonly resolved: string }[] = [];
  for (const folder of facts.folders) {
    const resolved = folder.resolved;
    if (resolved === null) return 'folders-unknown';
    usable.push({ written: folder.written, resolved });
  }
  const root = facts.root;
  if (root === null || root !== cacheRoot) return 'not-a-plain-folder';
  for (const folder of usable) {
    if (overlapsBySegments(root, folder.resolved)) return 'overlap';
    if (folder.written !== null && overlapsBySegments(root, folder.written)) return 'overlap';
  }
  return null;
}

/** The folder name a worktree's cache folder carries, or null when it is outside the pattern. */
export function cacheFolderName(worktreePath: string): string | null {
  const segments = worktreePath.split('/').filter((segment) => segment !== '');
  const name = segments[segments.length - 1];
  if (name === undefined || !CACHE_FOLDER_NAME.test(name)) return null;
  return name;
}

/** The package scripts whose turbo run takes its results from the cache. */
const TURBO_CACHE_SCRIPTS: readonly string[] = ['build', 'lint', 'typecheck', 'test'];

/**
 * Whether one gate command runs turbo over a package script whose result the
 * cache holds. `yarn install`, `lint:arch`, `sync:check`, `test:bin` and
 * `test:e2e` are no such script, and `test:bin` is never taken for `test`.
 */
export function isTurboCacheCommand(commandArgv: readonly string[]): boolean {
  return TURBO_CACHE_SCRIPTS.some((script) => invokesPackageScript(commandArgv, script));
}

/**
 * Shell functions both scripts share. `own` is true for a folder that belongs
 * to the caller, is writable and that no other user may write to; `plain` adds
 * that no link is on the way to it.
 */
const FOLDER_CHECKS: readonly string[] = [
  'own() { [ -d "$1" ] && [ -w "$1" ] && m=$(stat -c "%u %a" -- "$1" 2>/dev/null) && [ "${m% *}" = "$(id -u)" ] && [ $((0${m#* } & 022)) -eq 0 ]; }',
  'plain() { p=$(realpath -e -- "$1" 2>/dev/null) && [ "$p" = "$1" ] && own "$1"; }',
];

/**
 * The fixed script a turbo command runs under: it makes the one folder of this
 * worktree when it is absent and points turbo at it, or turns the cache off
 * when that folder cannot be used. The root and the folder are checked again
 * right before use, so a link that replaces one of them after the probe means
 * no cache. Only the local cache is named, so no remote one is read either.
 * The exit code is the one of the command.
 */
export const GATE_TASK_CACHE_SCRIPT = [
  'd="$1"; shift',
  ...FOLDER_CHECKS,
  'export TURBO_CACHE=local:,remote:',
  'if plain "${d%/*}"; then',
  '  [ -e "$d" ] || [ -L "$d" ] || mkdir -m 700 -- "$d" 2>/dev/null || :',
  '  if plain "$d"; then export TURBO_CACHE=local:rw,remote: TURBO_CACHE_DIR="$d"; fi',
  'fi',
  'exec "$@"',
].join('\n');

/** The words that turn the cache off for one command. */
const NO_CACHE_PREFIX: readonly string[] = ['/usr/bin/env', 'TURBO_CACHE=local:,remote:'];

/**
 * The words the gate puts directly after the gate slot program and before
 * CI's environment: the script that points turbo at the folder of this
 * worktree, or the words that turn the cache off. Nothing for a command
 * without turbo, and nothing when the host declares no cache root.
 */
export function gateTaskCachePrefix(
  commandArgv: readonly string[],
  worktreePath: string,
  decision: GateTaskCacheDecision,
): readonly string[] {
  if (decision.kind === 'off') return [];
  if (!isTurboCacheCommand(commandArgv)) return [];
  if (decision.kind === 'refused') return NO_CACHE_PREFIX;
  if (cacheFolderName(worktreePath) === null) return NO_CACHE_PREFIX;
  return ['sh', '-c', GATE_TASK_CACHE_SCRIPT, 'fleet-gate-cache', decision.cacheDir];
}

/** The result of a command, its detail naming the code when it ran without a cache. */
export function withTaskCacheDetail(
  result: GatePredicateResult,
  commandArgv: readonly string[],
  decision: GateTaskCacheDecision,
): GatePredicateResult {
  if (decision.kind !== 'refused' || !isTurboCacheCommand(commandArgv)) return result;
  // A job that still runs has no result yet, and a wait for a gate slot never started the command.
  if (result.detail === 'gate job still running' || result.cause === 'gate-slot-wait-limit') return result;
  return { ...result, detail: result.detail + ', no task cache: ' + decision.code };
}

/** The most probe output the platform reads; a bigger one is refused whole. */
export const CACHE_PROBE_MAX_BYTES = 64 * 1024;

/** The wall-clock budget of the probe. */
export const CACHE_PROBE_TIMEOUT_MS = 30_000;

/**
 * The fixed script that reads the cache root and the folders around it on the
 * gate host. It changes nothing: it only resolves the paths it was given and
 * prints one line for each of them. The root is resolved with `realpath -e`
 * and is printed only when it is a writable folder of the caller that no other
 * user may write to; every other path is resolved with `realpath -m`, and a path that cannot be read is printed as
 * `-`.
 */
export const GATE_TASK_CACHE_PROBE_SCRIPT = [
  ...FOLDER_CHECKS,
  'root=$1; shift',
  'r=$(realpath -e -- "$root" 2>/dev/null) || r=',
  'if [ -n "$r" ] && own "$r"; then printf "%s\\n" "$r"; else printf "%s\\n" "-"; fi',
  'p() { v=$(realpath -m -- "$1" 2>/dev/null) || v=; [ -n "$v" ] || v=-; printf "%s\\n" "$v"; }',
  'p "${HOME:-}"',
  's=${XDG_STATE_HOME:-}',
  'if [ -z "$s" ] && [ -n "${HOME:-}" ]; then s="$HOME/.local/state"; fi',
  'if [ -z "${HOME:-}" ]; then s=; fi',
  'p "$s"',
  'for f in "$@"; do p "$f"; done',
].join('\n');

/** Whether one probe line is an absolute path without a control character. */
function isPlainProbePath(value: string): boolean {
  return value.startsWith('/') && !hasControlCharacter(value);
}

/**
 * The answer of the probe in the text the host printed, or null when the text
 * cannot be used. The text is parsed, never interpreted: more than 64 KiB of
 * it is refused before it is split, a count of lines other than the one the
 * probe prints is refused, and a line that is neither `-` nor an absolute path
 * without a control character is refused, as is a written folder of that kind.
 * A `-` is read for the root (a root
 * that is not a plain folder) but never for a folder. Nothing here throws.
 * `written` names the folders the probe was given, in the order they follow
 * the home and state folders.
 */
export function parseCacheProbeFacts(
  stdout: string,
  written: readonly (string | null)[],
): CacheRootFacts | null {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > CACHE_PROBE_MAX_BYTES) return null;
  if (!written.every((folder) => folder !== null && isPlainProbePath(folder))) return null;
  const lines = stdout.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length !== written.length + 3) return null;
  const first = lines[0] ?? '';
  if (first !== '-' && !isPlainProbePath(first)) return null;
  const folders: CacheRootFolderFact[] = [];
  for (const [index, line] of lines.slice(1).entries()) {
    if (!isPlainProbePath(line)) return null;
    folders.push({ written: index < 2 ? null : written[index - 2] ?? null, resolved: line });
  }
  return { root: first === '-' ? null : first, folders };
}

/** One host of an installation, as the keep-out list reads it. */
export interface TaskCacheKeepOutHost {
  /** The folder holding the worktrees of the host; absent for a host that has none. */
  readonly worktreeRoot?: string | undefined;
}

/** One clone of a project, as the keep-out list reads it. */
export interface TaskCacheKeepOutClone {
  /** The clone folder itself. */
  readonly path: string;
  /** The folder holding the worktrees of the clone. */
  readonly worktreeRoot?: string | undefined;
  /** The bare relay repository of the clone, when it declares one. */
  readonly barePath?: string | undefined;
}

/** One project profile, as the keep-out list reads it. */
export interface TaskCacheKeepOutProfile {
  /** The clones of the profile, by name. */
  readonly clones: Readonly<Record<string, TaskCacheKeepOutClone>>;
}

/**
 * The installation the keep-out list is read from: the folders a cache root
 * may not be, inside it or around it. The state folder and the hosts are
 * named even when the installation has none, so a caller cannot leave one of
 * them out by accident.
 */
export interface TaskCacheKeepOutInput {
  /** The state folder of the installation; undefined when it has none. */
  readonly stateDir: string | undefined;
  /** The hosts of the installation, by name. */
  readonly hosts: Readonly<Record<string, TaskCacheKeepOutHost>>;
  /** The project profiles of the installation. */
  readonly profiles: readonly TaskCacheKeepOutProfile[];
}

/** What the project profiles of an installation answer. */
export type TaskCacheProfileListing =
  | { readonly outcome: 'listed'; readonly profiles: readonly TaskCacheKeepOutProfile[] }
  | { readonly outcome: 'refused' };

/** The installation the keep-out list is read from, with the profiles still to be listed. */
export interface TaskCacheKeepOutSources extends Omit<TaskCacheKeepOutInput, 'profiles'> {
  /** The project profiles of the installation; a listing that fails answers `refused`. */
  readonly listProfiles: () => Promise<TaskCacheProfileListing>;
}

/**
 * The folders a gate's task cache root may not be, inside it or around it:
 * the state folder of the installation, the worktree root of every host and,
 * for every clone of every project profile, the clone folder, the folder that
 * holds it, its worktree root and its bare path. A host or a clone that
 * declares no such path names none of them, and a blank state folder names
 * none either.
 */
export function taskCacheKeepOutFolders(input: TaskCacheKeepOutInput): readonly string[] {
  const folders: string[] = [];
  const stateDir = input.stateDir;
  if (stateDir !== undefined && stateDir.trim() !== '') folders.push(stateDir);
  for (const host of Object.values(input.hosts)) {
    if (host.worktreeRoot !== undefined) folders.push(host.worktreeRoot);
  }
  for (const profile of input.profiles) {
    for (const clone of Object.values(profile.clones)) {
      folders.push(clone.path, dirname(clone.path));
      if (clone.worktreeRoot !== undefined) folders.push(clone.worktreeRoot);
      if (clone.barePath !== undefined) folders.push(clone.barePath);
    }
  }
  return folders;
}

/**
 * The keep-out list of the installation, or null when it cannot be read: a
 * profile listing that is refused or that throws leaves the folders unknown,
 * and the gate then runs its turbo commands without any cache.
 */
export async function readTaskCacheKeepOut(
  sources: TaskCacheKeepOutSources,
): Promise<readonly string[] | null> {
  let listed: TaskCacheProfileListing;
  try {
    listed = await sources.listProfiles();
  } catch {
    return null;
  }
  if (listed.outcome !== 'listed') return null;
  return taskCacheKeepOutFolders({
    stateDir: sources.stateDir,
    hosts: sources.hosts,
    profiles: listed.profiles,
  });
}
