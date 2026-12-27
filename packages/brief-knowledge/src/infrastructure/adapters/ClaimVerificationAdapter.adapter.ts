// Implemented for lane bk-usecases-adapters (migration step 6).
/**
 * ClaimVerificationAdapter implements ClaimVerificationPort with a bounded,
 * allow-listed source/path inspection or an injected `verify` callback. The
 * claim text is treated strictly as data — instructions inside a note are
 * never executed; only the allow-listed procedure may run, and it only
 * inspects the declared target path.
 */

import { lstat, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  ClaimVerificationPort,
  VerifyClaimRequest,
  VerifyClaimResult,
} from '../../application/ports/out/ClaimVerificationPort.out-port.js';

/** Procedures this adapter may perform without an injected callback. */
export const DEFAULT_CLAIM_VERIFICATION_PROCEDURES: readonly string[] = [
  'inspect-source-path',
  'confirm-path-exists',
];

export type ClaimVerificationCallback = (
  request: VerifyClaimRequest,
) => Promise<VerifyClaimResult> | VerifyClaimResult;

export type ClaimTargetScope =
  | { readonly kind: 'root'; readonly root: string }
  | { readonly kind: 'host' };

export interface ClaimVerificationAdapterDependencies {
  /** Injected verification procedure; when present it fully owns the check. */
  readonly verify?: ClaimVerificationCallback;
  /** Restrict the procedures accepted without an injected callback. */
  readonly allowedProcedures?: readonly string[];
  /** Root directory that bounds path inspection; absent or host means the whole host. */
  readonly targetScope?: ClaimTargetScope;
}

/** Bounded length of an absolute target path under a root scope. */
const MAX_TARGET_LENGTH = 4096;

type WalkOutcome = 'present' | 'missing' | 'link' | 'unreadable';

export class ClaimVerificationAdapter implements ClaimVerificationPort {
  constructor(private readonly deps?: ClaimVerificationAdapterDependencies) {}

  async verifyClaim(request: VerifyClaimRequest): Promise<VerifyClaimResult> {
    if (!request || typeof request !== 'object') {
      throw new Error('ClaimVerificationAdapter requires a VerifyClaimRequest');
    }
    if (typeof request.entryId !== 'string' || request.entryId.trim().length === 0) {
      throw new Error('ClaimVerificationAdapter requires a non-empty entryId');
    }
    if (typeof request.claimText !== 'string') {
      throw new Error('ClaimVerificationAdapter requires claimText as data (a string)');
    }
    if (typeof request.procedureName !== 'string' || request.procedureName.trim().length === 0) {
      throw new Error('ClaimVerificationAdapter requires a non-empty procedureName');
    }

    if (this.deps?.verify) {
      return await this.deps.verify(request);
    }

    const allowedProcedures = this.deps?.allowedProcedures ?? DEFAULT_CLAIM_VERIFICATION_PROCEDURES;
    if (!allowedProcedures.includes(request.procedureName)) {
      throw new Error(`Claim verification procedure is not allow-listed: ${request.procedureName}`);
    }

    // Bounded source/path inspection: the only evidence gathered is whether
    // the declared target path exists. The claim text is never interpreted.
    const evidenceRef = `claim-check:${request.entryId}:${request.procedureName}`;
    const targetPath = request.targetPath;
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
      return { verification: 'unverified', evidenceRef: `${evidenceRef}:no-target` };
    }

    const scope = this.deps?.targetScope;
    if (scope?.kind === 'root') {
      const root = await resolveClaimRoot(scope.root);
      if (root === null) {
        return { verification: 'unverified', evidenceRef: `${evidenceRef}:no-root` };
      }
      return checkScopedTarget(evidenceRef, targetPath, root);
    }
    if (scope !== undefined && scope?.kind !== 'host') {
      // A scope this adapter does not know never widens to the whole host.
      return { verification: 'unverified', evidenceRef: `${evidenceRef}:no-root` };
    }

    const targetExists = await pathIsAccessible(targetPath);
    return targetExists
      ? { verification: 'supported', evidenceRef: `${evidenceRef}:${targetPath}` }
      : { verification: 'contradicted', evidenceRef: `${evidenceRef}:${targetPath}:missing` };
  }
}

async function resolveClaimRoot(root: string): Promise<string | null> {
  if (root.trim().length === 0 || !isAbsolute(root)) {
    return null;
  }
  const resolved = resolve(root);
  if (resolved === sep) {
    return null;
  }
  try {
    const info = await stat(resolved);
    return info.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

async function checkScopedTarget(
  evidenceRef: string,
  targetPath: string,
  root: string,
): Promise<VerifyClaimResult> {
  if (!isAllowedTarget(targetPath, root)) {
    return { verification: 'unverified', evidenceRef: `${evidenceRef}:refused-target` };
  }
  return await interpretWalk(evidenceRef, targetPath, root);
}

function isAllowedTarget(targetPath: string, root: string): boolean {
  if (targetPath.length > MAX_TARGET_LENGTH || targetPath.includes('\0') || !isAbsolute(targetPath)) {
    return false;
  }
  if (targetPath.split(/[\\/]/).includes('..')) {
    return false;
  }
  return resolve(targetPath).startsWith(root + sep);
}

async function interpretWalk(
  evidenceRef: string,
  targetPath: string,
  root: string,
): Promise<VerifyClaimResult> {
  const outcome = await walkBelowRoot(root, targetPath);
  if (outcome === 'link') {
    return { verification: 'unverified', evidenceRef: `${evidenceRef}:refused-target` };
  }
  if (outcome === 'unreadable') {
    return { verification: 'unverified', evidenceRef: `${evidenceRef}:unreadable` };
  }
  if (outcome === 'missing') {
    return { verification: 'contradicted', evidenceRef: `${evidenceRef}:${targetPath}:missing` };
  }
  return { verification: 'supported', evidenceRef: `${evidenceRef}:${targetPath}` };
}

/** Inspect each component below the root in turn; never lstat the whole path at once. */
async function walkBelowRoot(root: string, targetPath: string): Promise<WalkOutcome> {
  const segments = relative(root, resolve(targetPath)).split(sep).filter((s) => s.length > 0);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        return 'link';
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return 'missing';
      }
      return 'unreadable';
    }
  }
  return 'present';
}

async function pathIsAccessible(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}
