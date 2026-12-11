import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

export type PathRefusalCode = 'invalid-args' | 'path-refused' | 'internal';

export type ConfinedWorktree =
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly code: 'path-refused' };

export type PathProbe = { readonly ok: true; readonly exists: boolean } | { readonly ok: false; readonly code: PathRefusalCode };

export type ConfinedGateJobDir =
  | { readonly ok: true; readonly jobDir: string | null }
  | { readonly ok: false; readonly code: PathRefusalCode };

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const MAX_SYMLINK_HOPS = 40;
const MAX_WALK_STEPS = 4096;

function isInside(parent: string, child: string): boolean {
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child === parent || child.startsWith(prefix);
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

/**
 * Normalise one candidate worktree-relative path the way the work-execution
 * domain validator does on the `..` verdict: `.` and empty segments collapse,
 * and a remaining `..` segment means the candidate escapes the root. Returns
 * the cleaned segment list, or null when the candidate escapes.
 */
function relativeSegments(candidate: string): readonly string[] | null {
  const segments = candidate.split('/');
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length > 0) {
        out.pop();
      } else {
        return null;
      }
    } else {
      out.push(segment);
    }
  }
  return out;
}

/**
 * Confine a client-supplied worktree path to the configured worktree roots.
 * The path must be an absolute non-root path without NUL bytes; it is accepted
 * only when its real path is equal to or inside at least one configured root's
 * real path, so a symlinked worktree component cannot escape.
 */
export function resolveConfinedWorktree(worktree: unknown, configuredRoots: readonly string[]): ConfinedWorktree {
  if (typeof worktree !== 'string' || worktree.length === 0 || worktree.includes('\0')) {
    return { ok: false, code: 'path-refused' };
  }
  if (!worktree.startsWith('/') || WINDOWS_DRIVE_PREFIX.test(worktree)) {
    return { ok: false, code: 'path-refused' };
  }
  const lexical = path.resolve(worktree);
  if (lexical === path.parse(lexical).root) return { ok: false, code: 'path-refused' };
  let realPath: string;
  try {
    realPath = realpathSync(worktree);
  } catch {
    return { ok: false, code: 'path-refused' };
  }
  if (realPath === path.parse(realPath).root) return { ok: false, code: 'path-refused' };
  for (const root of configuredRoots) {
    if (typeof root !== 'string' || root.length === 0 || root.includes('\0') || !root.startsWith('/')) continue;
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (isInside(realRoot, realPath)) return { ok: true, realPath };
  }
  return { ok: false, code: 'path-refused' };
}

function validateProbeCandidate(realWorktreeRoot: string, candidate: unknown): { ok: true; segments: readonly string[] } | { ok: false; code: PathRefusalCode } {
  if (typeof candidate !== 'string' || candidate.length === 0) return { ok: false, code: 'invalid-args' };
  if (candidate.includes('\0')) return { ok: false, code: 'invalid-args' };
  if (candidate.includes('\\') || WINDOWS_DRIVE_PREFIX.test(candidate)) return { ok: false, code: 'path-refused' };
  let relative = candidate;
  if (candidate.startsWith('/')) {
    if (!isInside(realWorktreeRoot, path.resolve(candidate))) return { ok: false, code: 'path-refused' };
    relative = path.relative(realWorktreeRoot, path.resolve(candidate));
  }
  const segments = relativeSegments(relative);
  if (segments === null) return { ok: false, code: 'path-refused' };
  if (segments.length === 0) return { ok: false, code: 'path-refused' };
  return { ok: true, segments };
}

const ABSENT: PathProbe = { ok: true, exists: false };

/**
 * Walk the candidate under the real worktree root one segment at a time. Each
 * segment is inspected with `lstat`; a symlink is never handed to `realpath`.
 * Its target is read with `readlink` and walked from the link's own directory,
 * so every hop is re-checked against the root. A hop that leaves the root, a
 * missing or dangling entry, or a symlink loop reads `exists: false`.
 */
function walkInsideRoot(root: string, segments: readonly string[]): PathProbe {
  const pending = [...segments];
  let current = root;
  let hops = 0;
  for (let steps = 0; pending.length > 0; steps += 1) {
    if (steps >= MAX_WALK_STEPS) return ABSENT;
    const segment = pending.shift() ?? '';
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (current === root) return ABSENT;
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    let isLink: boolean;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch {
      return ABSENT;
    }
    if (!isLink) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) return ABSENT;
    let target: string;
    try {
      target = readlinkSync(next);
    } catch {
      return ABSENT;
    }
    if (path.isAbsolute(target)) {
      if (!isInside(root, path.resolve(target))) return ABSENT;
      current = root;
      pending.unshift(...path.relative(root, path.resolve(target)).split(path.sep));
    } else {
      pending.unshift(...target.split('/'));
    }
  }
  return { ok: true, exists: true };
}

/**
 * Probe one client-supplied path under an already-confined worktree root.
 * The candidate follows the same relative-path rule as the work-execution
 * `resolveWorktreeTarget` (non-empty, no NUL, no backslash, no `..` escape;
 * an absolute candidate must lie under the worktree root). A symlink that
 * resolves outside the root, or a missing or dangling target, reads
 * `exists: false` and is never followed outside.
 */
export function probeWorktreePath(realWorktreeRoot: string, candidate: unknown): PathProbe {
  const validated = validateProbeCandidate(realWorktreeRoot, candidate);
  if (!validated.ok) return validated;
  return walkInsideRoot(realWorktreeRoot, validated.segments);
}

/**
 * Resolve one client-supplied gate job reference under the gate state root.
 * The reference must be a single path segment; the joined directory is refused
 * when it is a symlink, reported as absent (null) when it does not exist, and
 * reported as internal when the entry cannot be inspected for another reason.
 */
export function resolveConfinedGateJobDir(stateRoot: string, jobRef: unknown): ConfinedGateJobDir {
  if (typeof jobRef !== 'string' || jobRef.length === 0) return { ok: false, code: 'invalid-args' };
  if (jobRef.includes('/') || jobRef.includes('\\') || jobRef.includes('\0')) {
    return { ok: false, code: 'invalid-args' };
  }
  if (jobRef === '.' || jobRef === '..') return { ok: false, code: 'invalid-args' };
  const jobDir = path.join(stateRoot, jobRef);
  try {
    if (lstatSync(jobDir).isSymbolicLink()) return { ok: false, code: 'path-refused' };
  } catch (error) {
    if (isEnoent(error)) return { ok: true, jobDir: null };
    return { ok: false, code: 'internal' };
  }
  return { ok: true, jobDir };
}
