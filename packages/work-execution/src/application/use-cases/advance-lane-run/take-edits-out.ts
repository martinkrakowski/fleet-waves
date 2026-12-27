/**
 * Take a worktree's uncommitted edits out: save them as a patch outside the
 * worktree, check that the patch is exactly what the worktree holds, then
 * apply it in reverse. Nothing is reset or cleaned.
 */
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';

/** The two steps on a saved patch that are not part of the workspace port. */
export interface SavedEditsSteps {
  readStagedDifference?(request: {
    readonly worktreePath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'none' | 'present' } | { readonly outcome: 'unknown'; readonly reason: string }>;
  revertSavedPatch?(request: {
    readonly worktreePath: string;
    readonly patchPath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'applied' } | { readonly outcome: 'refused' | 'unknown'; readonly reason: string }>;
}

export interface TakeEditsOutDependencies {
  readonly worktreeRecovery?: Pick<WorkspacePort, 'preserveWorktreeEdits' | 'verifySavedPatchExact'>;
  readonly savedEdits?: SavedEditsSteps;
}

export interface TakeEditsOutRequest {
  readonly worktreePath: string;
  readonly patchPath: string;
  readonly recordedHost: AttemptRunnerRecord;
  /** The patch was just saved by the caller: it is not saved again. */
  readonly alreadyPreserved?: boolean;
}

/**
 * `out`: the patch's edits left the worktree. `nothing`: there was nothing to
 * save. `other-patch`: a patch already at the path does not equal the
 * worktree. `kept`: the edits stay.
 */
export interface TakeEditsOutResult {
  readonly kind: 'out' | 'nothing' | 'other-patch' | 'kept';
}

type Saved = 'written' | 'existing' | 'nothing' | 'failed';

async function savePatch(
  recovery: TakeEditsOutDependencies['worktreeRecovery'],
  request: TakeEditsOutRequest,
): Promise<Saved> {
  if (request.alreadyPreserved === true) {
    return 'written';
  }
  const { worktreePath, patchPath, recordedHost } = request;
  const answer = await recovery?.preserveWorktreeEdits?.({ worktreePath, patchPath, recordedHost });
  if (answer?.outcome === 'preserved') {
    return 'written';
  }
  if (answer?.outcome !== 'refused') {
    return 'failed';
  }
  if (answer.reason === 'nothing-to-preserve') {
    return 'nothing';
  }
  return answer.reason === 'destination-exists' ? 'existing' : 'failed';
}

function hasEveryStep(deps: TakeEditsOutDependencies, request: TakeEditsOutRequest): boolean {
  const { worktreeRecovery, savedEdits } = deps;
  return (
    savedEdits?.readStagedDifference !== undefined &&
    savedEdits.revertSavedPatch !== undefined &&
    worktreeRecovery?.verifySavedPatchExact !== undefined &&
    (request.alreadyPreserved === true || worktreeRecovery.preserveWorktreeEdits !== undefined)
  );
}

async function runSteps(deps: TakeEditsOutDependencies, request: TakeEditsOutRequest): Promise<TakeEditsOutResult> {
  const { worktreePath, patchPath, recordedHost } = request;
  const difference = await deps.savedEdits?.readStagedDifference?.({ worktreePath, recordedHost });
  if (difference?.outcome !== 'none') {
    return { kind: 'kept' };
  }
  const saved = await savePatch(deps.worktreeRecovery, request);
  if (saved === 'nothing' || saved === 'failed') {
    return { kind: saved === 'nothing' ? 'nothing' : 'kept' };
  }
  const exact = await deps.worktreeRecovery?.verifySavedPatchExact?.({ worktreePath, patchPath, recordedHost });
  if (exact !== true) {
    return { kind: saved === 'existing' ? 'other-patch' : 'kept' };
  }
  const reverted = await deps.savedEdits?.revertSavedPatch?.({ worktreePath, patchPath, recordedHost });
  return { kind: reverted?.outcome === 'applied' ? 'out' : 'kept' };
}

/** Never throws; any missing step or failed call leaves the worktree as it is. */
export async function takeEditsOut(
  deps: TakeEditsOutDependencies,
  request: TakeEditsOutRequest,
): Promise<TakeEditsOutResult> {
  if (!hasEveryStep(deps, request)) {
    return { kind: 'kept' };
  }
  try {
    return await runSteps(deps, request);
  } catch {
    return { kind: 'kept' };
  }
}
