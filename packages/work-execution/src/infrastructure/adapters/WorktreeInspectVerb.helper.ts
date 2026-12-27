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

/** Strip porcelain v1 quoting around paths with special characters. */
export function unquotePorcelainPath(porcelainPath: string): string {
  if (porcelainPath.startsWith('"') && porcelainPath.endsWith('"')) {
    return porcelainPath.slice(1, -1);
  }
  return porcelainPath;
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
