/**
 * Worktree inspection over the host agent's `worktree.inspect` verb: the pure
 * pieces shared with the ssh path (porcelain parsing, inspection assembly,
 * comparison) and the verb call itself, which never trusts an answer it
 * cannot fully check.
 */

import { INSPECTION_RULES_VERSION, decodeWorktreeInspectArgs } from '@fleet/hostd-protocol';
import type { JsonObject } from '@fleet/hostd-protocol';

import type { WorktreeInspection } from '../../application/ports/out/WorkspacePort.out-port.js';
import type { HostVerbs } from './HostVerbs.helper.js';

const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const SINGLE_ESCAPES = new Map<string, number>([
  ['a', 0x07],
  ['b', 0x08],
  ['f', 0x0c],
  ['n', 0x0a],
  ['r', 0x0d],
  ['t', 0x09],
  ['v', 0x0b],
  ['"', 0x22],
  ['\\', 0x5c],
]);

type PathSegment = string | number[];

function decodeSegments(segments: readonly PathSegment[]): string | null {
  let decoded = '';
  for (const segment of segments) {
    if (typeof segment === 'string') {
      decoded += segment;
      continue;
    }
    try {
      decoded += UTF8.decode(new Uint8Array(segment));
    } catch {
      return null;
    }
  }
  return decoded;
}

function pushByteRun(segments: PathSegment[], bytes: number[]): void {
  if (bytes.length > 0) segments.push(bytes);
}

function octalDigit(code: number): number | null {
  return code >= 0x30 && code <= 0x37 ? code - 0x30 : null;
}

function readOctalEscape(
  text: string,
  index: number,
): { readonly value: number; readonly next: number } | null {
  const d0 = octalDigit(text.charCodeAt(index));
  const d1 = octalDigit(text.charCodeAt(index + 1));
  const d2 = octalDigit(text.charCodeAt(index + 2));
  if (d0 === null || d1 === null || d2 === null) return null;
  const value = d0 * 64 + d1 * 8 + d2;
  return value > 0o377 ? null : { value, next: index + 3 };
}

/**
 * Strip porcelain v1 C-style quoting around paths with special characters,
 * decoding single-character and three-digit octal escapes as UTF-8 bytes.
 * Only one well-formed quoted string is decoded; anything else is unchanged.
 */
export function unquotePorcelainPath(porcelainPath: string): string {
  if (
    porcelainPath.length < 2 ||
    porcelainPath[0] !== '"' ||
    porcelainPath[porcelainPath.length - 1] !== '"'
  ) {
    return porcelainPath;
  }
  const segments: PathSegment[] = [];
  let bytes: number[] = [];
  const end = porcelainPath.length - 1;
  let closed = false;
  for (let i = 1; i <= end; ) {
    const ch = porcelainPath[i];
    if (ch === '"') {
      if (i !== end) return porcelainPath;
      closed = true;
      break;
    }
    if (ch !== '\\') {
      pushByteRun(segments, bytes);
      segments.push(ch);
      bytes = [];
      i += 1;
      continue;
    }
    const escaped = porcelainPath[i + 1];
    if (escaped === undefined) return porcelainPath;
    const single = SINGLE_ESCAPES.get(escaped);
    if (single !== undefined) {
      pushByteRun(segments, bytes);
      segments.push(String.fromCharCode(single));
      bytes = [];
      i += 2;
      continue;
    }
    const octal = readOctalEscape(porcelainPath, i + 1);
    if (octal === null) return porcelainPath;
    bytes.push(octal.value);
    i = octal.next;
  }
  if (!closed) return porcelainPath;
  pushByteRun(segments, bytes);
  const decoded = decodeSegments(segments);
  return decoded === null ? porcelainPath : decoded;
}

/** Split `git status --porcelain=v1` output into uncommitted and untracked paths. */
export function parsePorcelainStatus(statusOutput: string): {
  uncommittedPaths: string[];
  untrackedPaths: string[];
} {
  const uncommittedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  for (const line of statusOutput.split('\n')) {
    if (line === '') continue;
    // Porcelain v1: two status columns, one space, then the path.
    const entryPath = unquotePorcelainPath(line.slice(3));
    if (entryPath === '') continue;
    if (line.startsWith('?? ')) {
      untrackedPaths.push(entryPath);
    } else {
      uncommittedPaths.push(entryPath);
    }
  }
  return { uncommittedPaths, untrackedPaths };
}

export function buildWorktreeInspection(
  worktreePath: string,
  baseCommit: string,
  checkedOutCommit: string,
  statusOutput: string,
  residueFromEarlierAttempts: string[],
  missingExpectedArtifacts: string[],
): WorktreeInspection {
  const { uncommittedPaths, untrackedPaths } = parsePorcelainStatus(statusOutput);
  return {
    worktreePath,
    checkedOutCommit,
    matchesBaseCommit:
      checkedOutCommit === baseCommit ||
      checkedOutCommit.startsWith(baseCommit) ||
      baseCommit.startsWith(checkedOutCommit),
    uncommittedPaths,
    untrackedPaths,
    residueFromEarlierAttempts,
    missingExpectedArtifacts,
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function worktreeInspectionsEqual(a: WorktreeInspection, b: WorktreeInspection): boolean {
  return (
    a.worktreePath === b.worktreePath &&
    a.checkedOutCommit === b.checkedOutCommit &&
    a.matchesBaseCommit === b.matchesBaseCommit &&
    sameList(a.uncommittedPaths, b.uncommittedPaths) &&
    sameList(a.untrackedPaths, b.untrackedPaths) &&
    sameList(a.residueFromEarlierAttempts, b.residueFromEarlierAttempts) &&
    sameList(a.missingExpectedArtifacts, b.missingExpectedArtifacts)
  );
}

export interface InspectViaVerbRequest {
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly residueFiles: readonly string[];
  readonly expectedArtifactPaths: readonly string[];
  readonly expectedRelativePaths: readonly string[];
}

export type InspectViaVerbResult =
  | { readonly kind: 'ok'; readonly inspection: WorktreeInspection }
  | { readonly kind: 'fallback' };

/**
 * Ask the host agent. A typed refusal throws. A transport failure, a request
 * the verb contract cannot carry, an agent with other inspection rules, or an answer that fails the runtime
 * re-check is `fallback`: no verb answer is ever partly used.
 */
export async function inspectWorktreeViaVerb(
  verbs: HostVerbs,
  request: InspectViaVerbRequest,
): Promise<InspectViaVerbResult> {
  const existsPaths = [...request.residueFiles, ...request.expectedRelativePaths];
  const args = { worktree: request.worktreePath, existsPaths, rules: INSPECTION_RULES_VERSION };
  if (!decodeWorktreeInspectArgs(args).ok) return { kind: 'fallback' };
  const outcome = await verbs.verb('worktree.inspect', args as unknown as JsonObject);
  if (!outcome.ok) {
    // The arguments passed this side's own check, so the agent has other inspection rules.
    if (outcome.kind === 'refusal' && outcome.code === 'invalid-args') return { kind: 'fallback' };
    if (outcome.kind === 'refusal') {
      throw new Error(`worktree.inspect refused in ${request.worktreePath}: ${outcome.code}`);
    }
    return { kind: 'fallback' };
  }
  const answer = outcome.result as unknown as {
    head?: unknown;
    status?: unknown;
    exists?: unknown;
  };
  const { head, status, exists } = answer;
  if (
    typeof head !== 'string' ||
    !OBJECT_ID.test(head) ||
    !(status instanceof Uint8Array) ||
    !Array.isArray(exists) ||
    exists.length !== existsPaths.length ||
    !exists.every((flag) => typeof flag === 'boolean')
  ) {
    return { kind: 'fallback' };
  }
  const flags = exists as boolean[];
  const residueCount = request.residueFiles.length;
  const residue = request.residueFiles.filter((_, index) => flags[index] === true);
  const missing = request.expectedArtifactPaths.filter((_, index) => flags[residueCount + index] !== true);
  return {
    kind: 'ok',
    inspection: buildWorktreeInspection(
      request.worktreePath,
      request.baseCommit,
      head,
      new TextDecoder().decode(status),
      residue,
      missing,
    ),
  };
}
