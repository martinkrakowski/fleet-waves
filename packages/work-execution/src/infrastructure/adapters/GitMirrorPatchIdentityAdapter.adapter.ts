// @generated adapter scaffold — refined for lane DT7.
/**
 * GitMirrorPatchIdentityAdapter implements PatchIdentityPort against a bare
 * mirror of the repository at `<stateDir>/mirrors/<repoDigest>.git`. It tells
 * the merge pass whether a `premerge` receipt may be carried from the old head
 * to the new head after a forge branch update: the three-dot patch-id of the
 * lane diff must be unchanged, and the update must touch no file of the lane's
 * diff (§3.3.1). Both facts are computed with allow-listed read-only git argv
 * through CommandExecutorPort with `cwd` set to the mirror; the live checkout
 * is never resolved or touched. Every call names the mirror as its git folder,
 * carries the shared settings and reads each commit as it was recorded.
 */

import { promises as fs } from 'node:fs';
import { join, sep } from 'node:path';

import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  PatchIdentityPort,
  PatchIdentityRequest,
  PatchIdentityResult,
} from '../../application/ports/out/PatchIdentityPort.out-port.js';
import { pinnedGitFolderArgv } from './GitClonePinning.helper.js';
import { LocalExecutor } from './LocalExecutor.adapter.js';

/** The mirror digest matches `MergeQueueEntryRecord.repoDigest` (12 lowercase hex). */
const DIGEST_PATTERN = /^[0-9a-f]{12}$/;
/** Every SHA argument is validated before it can touch argv. */
const SHA40_PATTERN = /^[0-9a-f]{40}$/;
/** Wall-clock milliseconds before deadline under which a git command is not started. */
const MIN_TIMEOUT_MS = 2000;

export interface GitMirrorPatchIdentityAdapterOptions {
  readonly stateDir: string;
  /** Defaults to a local executor; tests inject a scripted one. */
  readonly executor?: CommandExecutorPort;
  /** Tests only: substitute the digest-derived mirror path. */
  readonly mirrorDirOverride?: string;
}

/** Pure decision helpers, exported so tests may call them directly. */
export function isValidRepositoryDigest(value: string): boolean {
  return DIGEST_PATTERN.test(value);
}

export function isValidSha40(value: string): boolean {
  return SHA40_PATTERN.test(value);
}

/**
 * Positive wall-clock milliseconds remaining until `deadlineIso`, or null when
 * it is unparsable or already past. Null means no command may be issued.
 */
export function deadlineTimeoutMs(deadlineIso: string): number | null {
  const parsed = Date.parse(deadlineIso);
  if (Number.isNaN(parsed)) {
    return null;
  }
  const remaining = parsed - Date.now();
  return remaining > 0 ? remaining : null;
}

/**
 * Positive wall-clock milliseconds remaining until `deadlineIso` when at least
 * 2 seconds remain, or null when invalid, expired or under 2000 ms.
 */
export function commandRemainingTimeoutMs(deadlineIso: string): number | null {
  const remaining = deadlineTimeoutMs(deadlineIso);
  if (remaining === null || remaining < MIN_TIMEOUT_MS) {
    return null;
  }
  return remaining;
}

/** A clean `git patch-id --stable` run: extracts the first field, else null. */
export function parsePatchId(outcome: CommandRunResult): string | null {
  if (outcome.exitCode !== 0 || outcome.signal !== null || outcome.error !== undefined) {
    return null;
  }
  const trimmed = outcome.stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const [first] = trimmed.split(/\s+/);
  return first !== undefined && isValidSha40(first) ? first : null;
}

/** A clean NUL-split `git diff --name-only -z` run, or null on failure. */
export function parseChangedFilesNul(outcome: CommandRunResult): readonly string[] | null {
  if (outcome.exitCode !== 0 || outcome.signal !== null || outcome.error !== undefined) {
    return null;
  }
  if (outcome.stdout.length > 0 && !outcome.stdout.endsWith('\0')) {
    return null;
  }
  return outcome.stdout.split('\0').filter((entry) => entry.length > 0);
}

/** Paths present in both lists, in first-list order, each once. */
export function intersectPaths(first: readonly string[], second: readonly string[]): readonly string[] {
  const secondSet = new Set(second);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of first) {
    if (secondSet.has(entry) && !seen.has(entry)) {
      seen.add(entry);
      result.push(entry);
    }
  }
  return result;
}

export interface PatchIdentityFacts {
  readonly oldPatchId: string;
  readonly newPatchId: string;
  readonly overlapWithLaneDiff: readonly string[];
}

/**
 * The carry verdict for computed facts. Carry needs both the three-dot
 * patch-id guard (unchanged) and the §3.3.1 file rule (no lane file touched by
 * the update). The reason stays patch-id-centered: an unchanged patch id with a
 * non-empty overlap reports `patch-id-unchanged` with `carry: false`.
 */
export function carryVerdict(facts: PatchIdentityFacts): {
  carry: boolean;
  reason: 'patch-id-unchanged' | 'patch-id-changed';
} {
  if (facts.oldPatchId !== facts.newPatchId) {
    return { carry: false, reason: 'patch-id-changed' };
  }
  if (facts.overlapWithLaneDiff.length > 0) {
    return { carry: false, reason: 'patch-id-unchanged' };
  }
  return { carry: true, reason: 'patch-id-unchanged' };
}

function unknownResult(
  oldPatchId: string | null,
  newPatchId: string | null,
  filesChangedByUpdate: readonly string[] = [],
): {
  ok: true;
  carry: false;
  reason: 'unknown';
  oldPatchId: string | null;
  newPatchId: string | null;
  filesChangedByUpdate: readonly string[];
  overlapWithLaneDiff: readonly string[];
} {
  return {
    ok: true,
    carry: false,
    reason: 'unknown',
    oldPatchId,
    newPatchId,
    filesChangedByUpdate,
    overlapWithLaneDiff: [],
  };
}

export class GitMirrorPatchIdentityAdapter implements PatchIdentityPort {
  private readonly executor: CommandExecutorPort;
  private readonly stateDir: string;
  private readonly mirrorDirOverride: string | undefined;

  constructor(options: GitMirrorPatchIdentityAdapterOptions) {
    this.stateDir = options.stateDir;
    this.executor = options.executor ?? new LocalExecutor();
    this.mirrorDirOverride = options.mirrorDirOverride;
  }

  async lanePatchIdentity(request: PatchIdentityRequest): Promise<PatchIdentityResult> {
    if (!isValidRepositoryDigest(request.repositoryDigest)) {
      return { ok: false, reason: 'refused', code: 'bad-digest' };
    }
    if (
      !isValidSha40(request.baseSha) ||
      !isValidSha40(request.oldHeadSha) ||
      !isValidSha40(request.newHeadSha)
    ) {
      return { ok: false, reason: 'refused', code: 'bad-sha' };
    }
    if (commandRemainingTimeoutMs(request.deadlineIso) === null) {
      return unknownResult(null, null);
    }
    const mirror = await this.resolveMirror(request.repositoryDigest);
    if (mirror === null) {
      return { ok: false, reason: 'refused', code: 'no-mirror' };
    }
    const bareStatus = await this.isBareMirror(mirror, request.deadlineIso);
    if (bareStatus === 'unknown') {
      return unknownResult(null, null);
    }
    if (bareStatus === 'not-bare') {
      return { ok: false, reason: 'refused', code: 'no-mirror' };
    }
    const oldPatchId = await this.patchId(
      request.baseSha,
      request.oldHeadSha,
      mirror,
      request.deadlineIso,
    );
    if (oldPatchId === null) {
      return unknownResult(null, null);
    }
    const secondParentSha = await this.resolveUpdateMergeParent(
      request.oldHeadSha,
      request.newHeadSha,
      mirror,
      request.deadlineIso,
    );
    if (secondParentSha === null) {
      return unknownResult(oldPatchId, null);
    }
    const newPatchId = await this.patchId(
      secondParentSha,
      request.newHeadSha,
      mirror,
      request.deadlineIso,
    );
    if (newPatchId === null) {
      return unknownResult(oldPatchId, null);
    }
    const filesChangedByUpdate = await this.changedFiles(
      [
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        request.oldHeadSha,
        request.newHeadSha,
        '--',
      ],
      mirror,
      request.deadlineIso,
    );
    if (filesChangedByUpdate === null) {
      return unknownResult(oldPatchId, newPatchId);
    }
    const laneDiffFiles = await this.changedFiles(
      [
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        `${request.baseSha}...${request.oldHeadSha}`,
        '--',
      ],
      mirror,
      request.deadlineIso,
    );
    if (laneDiffFiles === null) {
      return unknownResult(oldPatchId, newPatchId, filesChangedByUpdate);
    }
    const overlapWithLaneDiff = intersectPaths(laneDiffFiles, filesChangedByUpdate);
    const verdict = carryVerdict({ oldPatchId, newPatchId, overlapWithLaneDiff });
    return {
      ok: true,
      carry: verdict.carry,
      reason: verdict.reason,
      oldPatchId,
      newPatchId,
      filesChangedByUpdate,
      overlapWithLaneDiff,
    };
  }

  private async resolveMirror(digest: string): Promise<string | null> {
    const mirrorsRoot = join(this.stateDir, 'mirrors');
    const expected = join(mirrorsRoot, `${digest}.git`);
    const candidate = this.mirrorDirOverride ?? expected;
    let rootReal: string;
    let mirrorReal: string;
    let expectedReal: string;
    try {
      rootReal = await fs.realpath(mirrorsRoot);
      mirrorReal = await fs.realpath(candidate);
      expectedReal = await fs.realpath(expected);
    } catch {
      return null;
    }
    if (mirrorReal === rootReal || !mirrorReal.startsWith(rootReal + sep)) {
      return null;
    }
    if (mirrorReal !== expectedReal) {
      return null;
    }
    return mirrorReal;
  }

  private async isBareMirror(
    mirror: string,
    deadlineIso: string,
  ): Promise<'bare' | 'not-bare' | 'unknown'> {
    const outcome = await this.runGit(
      ['rev-parse', '--is-bare-repository'],
      mirror,
      deadlineIso,
    );
    if (
      outcome === null ||
      outcome.signal !== null ||
      outcome.error !== undefined ||
      outcome.exitCode !== 0
    ) {
      return 'unknown';
    }
    const answer = outcome.stdout.trim();
    if (answer === 'true') {
      return 'bare';
    }
    return answer === 'false' ? 'not-bare' : 'unknown';
  }

  /**
   * The main tip a forge branch update merged in: `newHead` must be a merge
   * whose first parent is `oldHead`, so the new patch is the lane's diff
   * against what was merged. Anything else has no comparable patch: null.
   */
  private async resolveUpdateMergeParent(
    oldHeadSha: string,
    newHeadSha: string,
    mirror: string,
    deadlineIso: string,
  ): Promise<string | null> {
    const outcome = await this.runGit(
      ['rev-parse', `${newHeadSha}^1`, `${newHeadSha}^2`],
      mirror,
      deadlineIso,
    );
    if (
      outcome === null ||
      outcome.exitCode !== 0 ||
      outcome.signal !== null ||
      outcome.error !== undefined
    ) {
      return null;
    }
    const [firstParent, secondParent, extra] = outcome.stdout.trim().split('\n');
    if (firstParent !== oldHeadSha || secondParent === undefined || extra !== undefined) {
      return null;
    }
    return isValidSha40(secondParent) ? secondParent : null;
  }

  private async patchId(
    base: string,
    head: string,
    mirror: string,
    deadlineIso: string,
  ): Promise<string | null> {
    const diffOutcome = await this.runGit(
      ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', `${base}...${head}`, '--'],
      mirror,
      deadlineIso,
    );
    if (
      diffOutcome === null ||
      diffOutcome.exitCode !== 0 ||
      diffOutcome.signal !== null ||
      diffOutcome.error !== undefined ||
      diffOutcome.stdout.trim() === ''
    ) {
      return null;
    }
    const patchIdOutcome = await this.runGit(
      ['patch-id', '--stable'],
      mirror,
      deadlineIso,
      { input: diffOutcome.stdout },
    );
    if (patchIdOutcome === null) {
      return null;
    }
    return parsePatchId(patchIdOutcome);
  }

  private async changedFiles(
    gitArgs: readonly string[],
    mirror: string,
    deadlineIso: string,
  ): Promise<readonly string[] | null> {
    const outcome = await this.runGit(gitArgs, mirror, deadlineIso);
    if (outcome === null) {
      return null;
    }
    return parseChangedFilesNul(outcome);
  }

  private async runGit(
    gitArgs: readonly string[],
    mirror: string,
    deadlineIso: string,
    options?: { readonly input?: string },
  ): Promise<CommandRunResult | null> {
    const timeoutMs = commandRemainingTimeoutMs(deadlineIso);
    if (timeoutMs === null) {
      return null;
    }
    return this.executor.run(pinnedGitFolderArgv(mirror, gitArgs), {
      cwd: mirror,
      timeoutMs,
      ...(options?.input !== undefined ? { input: options.input } : {}),
    });
  }
}
