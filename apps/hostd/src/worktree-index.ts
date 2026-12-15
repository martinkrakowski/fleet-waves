import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// GAR1: a per-worktree index of gate jobs, `<stateRoot>/worktree-jobs/<sha256(worktree)>/<jobRef>`
// (an empty marker file), so a supersede lookup reads only one small directory and never
// scans the whole jobs root.

const INDEX_DIR = 'worktree-jobs';

export function worktreeIndexDir(stateRoot: string, worktree: string): string {
  return path.join(stateRoot, INDEX_DIR, createHash('sha256').update(worktree).digest('hex'));
}

export function registerWorktreeJob(stateRoot: string, worktree: string, jobRef: string): boolean {
  const dir = worktreeIndexDir(stateRoot, worktree);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, jobRef), '', { flag: 'a', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function unregisterWorktreeJob(stateRoot: string, worktree: string, jobRef: string): void {
  try {
    rmSync(path.join(worktreeIndexDir(stateRoot, worktree), jobRef), { force: true });
  } catch {
    // Best effort: a leftover entry is cleaned by the next start for the worktree.
  }
}

export function listWorktreeJobs(stateRoot: string, worktree: string): string[] {
  try {
    return readdirSync(worktreeIndexDir(stateRoot, worktree));
  } catch {
    return [];
  }
}
