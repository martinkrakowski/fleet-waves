/**
 * GCPARK1d: the git side of `ParkedWorktreeRemotePort`, run through the
 * recorded host's executor (local execFile or batch-mode ssh).
 *
 * Every command is an argv array; no path or branch is interpolated into a
 * script. The only remote writes are one `git push origin <sha>:refs/heads/<b>`
 * (no force, no `+`, fixed receive-pack, no hooks, no submodule recursion), run
 * only after the clone's configuration passed the trust check including the
 * push-target keys, and never for a protected branch, a release branch or the
 * project's default branch. The repository root must be the run's own recorded
 * clone for the recorded host (read from the project profile), never another clone,
 * and that clone's `origin` must name the profile's own repository, for the push
 * and for the read. A profile that names no repository binds no clone.
 */

import type { ProjectProfileReadPort } from '../../application/ports/out/ProjectProfileReadPort.out-port.js';
import type { ParkedWorktreeRemotePort } from '../../application/ports/out/ParkedWorktreeRemotePort.out-port.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { isProtectedParkBranchName, isSafeParkBranchName } from '../../domain/park-release.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import {
  CLONE_UNTRUSTED_PUSH_CONFIG_KEY_PATTERNS,
  checkCloneConfigTrusted,
  pinnedRemoteGitArgv,
} from './GitClonePinning.helper.js';

const CONFIG_TIMEOUT_MS = 60_000;
const PUSH_TIMEOUT_MS = 120_000;
const LS_REMOTE_TIMEOUT_MS = 60_000;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_PATH_LENGTH = 4096;

export interface ParkedWorktreeRemoteAdapterOptions {
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
  /** Where the project's recorded clone and repository are read: the only ones a push or a read may address. */
  readonly profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
}

function isCleanAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length <= 1 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return value
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

type ProfileBinding =
  | { readonly bound: true; readonly defaultBranch: string | null; readonly repository: string }
  | { readonly bound: false };

export class ParkedWorktreeRemoteAdapter implements ParkedWorktreeRemotePort {
  constructor(private readonly options: ParkedWorktreeRemoteAdapterOptions) {}

  private executorFor(recordedHost: AttemptRunnerRecord) {
    try {
      const resolved = this.options.executorForRecordedHost(recordedHost);
      return resolved.ok ? resolved.executor : null;
    } catch {
      return null;
    }
  }

  /**
   * The project's recorded clone path for the recorded host is `repositoryRoot`, read together with the profile's
   * own default branch and repository (never taken from the caller). `null` when the profile could not be read;
   * `bound: false` for any other clone, a missing project or host, a default branch that is present but not a
   * string, or a repository that is not a non-blank string.
   */
  private async readBinding(
    projectId: unknown,
    repositoryRoot: string,
    recordedHost: AttemptRunnerRecord,
  ): Promise<ProfileBinding | null> {
    const hostName = (recordedHost as { readonly hostName?: unknown }).hostName;
    if (typeof projectId !== 'string' || projectId === '' || typeof hostName !== 'string' || hostName === '') {
      return { bound: false };
    }
    try {
      const profile: unknown = await this.options.profileRead.readProjectProfile(projectId);
      const fields = profile as {
        readonly clones?: unknown;
        readonly defaultBranch?: unknown;
        readonly repository?: unknown;
      } | null;
      const declared = fields?.defaultBranch;
      if (declared !== undefined && declared !== null && typeof declared !== 'string') {
        return { bound: false };
      }
      const repository = fields?.repository;
      if (typeof repository !== 'string' || repository.trim() === '') {
        return { bound: false };
      }
      const clones = fields?.clones;
      if (typeof clones !== 'object' || clones === null || !Object.hasOwn(clones, hostName)) {
        return { bound: false };
      }
      const clone = (clones as Record<string, unknown>)[hostName];
      const path = typeof clone === 'object' && clone !== null ? (clone as { readonly path?: unknown }).path : undefined;
      if (typeof path !== 'string' || path !== repositoryRoot) {
        return { bound: false };
      }
      return { bound: true, defaultBranch: typeof declared === 'string' ? declared : null, repository };
    } catch {
      return null;
    }
  }

  async pushBranch(request: {
    readonly repositoryRoot: string;
    readonly worktreePath: string;
    readonly headSha: string;
    readonly branchName: string;
    readonly defaultBranch?: string | null;
    readonly projectId: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<
    | { readonly outcome: 'pushed' }
    | { readonly outcome: 'refused'; readonly reason: string }
    | { readonly outcome: 'unknown'; readonly reason: string }
  > {
    try {
      const { repositoryRoot, headSha, branchName } = request;
      if (!isCleanAbsolutePath(repositoryRoot) || !COMMIT_SHA.test(headSha) || !isSafeParkBranchName(branchName)) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      if (isProtectedParkBranchName(branchName, request.defaultBranch)) {
        return { outcome: 'refused', reason: 'protected-branch' };
      }
      const binding = await this.readBinding(request.projectId, repositoryRoot, request.recordedHost);
      if (binding === null) {
        return { outcome: 'unknown', reason: 'profile-unreadable' };
      }
      if (!binding.bound) {
        return { outcome: 'refused', reason: 'not-the-recorded-clone' };
      }
      // The profile's own default branch is read here, so a caller that omits or misstates it cannot widen the push.
      if (isProtectedParkBranchName(branchName, binding.defaultBranch)) {
        return { outcome: 'refused', reason: 'protected-branch' };
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return { outcome: 'unknown', reason: 'host-unresolved' };
      }
      const config = await checkCloneConfigTrusted(
        executor,
        repositoryRoot,
        CONFIG_TIMEOUT_MS,
        binding.repository,
        CLONE_UNTRUSTED_PUSH_CONFIG_KEY_PATTERNS,
      );
      if (config.outcome === 'refused') {
        return { outcome: 'refused', reason: 'clone-config-untrusted' };
      }
      if (config.outcome !== 'trusted') {
        return { outcome: 'unknown', reason: 'clone-config-unread' };
      }
      const run = await executor.run(
        pinnedRemoteGitArgv(repositoryRoot, 'push', ['origin', headSha + ':refs/heads/' + branchName]),
        { timeoutMs: PUSH_TIMEOUT_MS },
      );
      if (run.exitCode === null || run.error !== undefined) {
        return { outcome: 'unknown', reason: 'push-unanswered' };
      }
      // A fixed code: git's own output never reaches the reason.
      return run.exitCode === 0 ? { outcome: 'pushed' } : { outcome: 'refused', reason: 'push-rejected' };
    } catch {
      return { outcome: 'unknown', reason: 'push-failed' };
    }
  }

  async readRemoteBranchHead(request: {
    readonly repositoryRoot: string;
    readonly branchName: string;
    readonly projectId: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'read'; readonly headSha: string | null } | { readonly outcome: 'unknown'; readonly reason: string }> {
    try {
      const { repositoryRoot, branchName } = request;
      if (!isCleanAbsolutePath(repositoryRoot) || !isSafeParkBranchName(branchName)) {
        return { outcome: 'unknown', reason: 'invalid-request' };
      }
      const binding = await this.readBinding(request.projectId, repositoryRoot, request.recordedHost);
      if (binding === null || !binding.bound) {
        return { outcome: 'unknown', reason: binding === null ? 'profile-unreadable' : 'not-the-recorded-clone' };
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return { outcome: 'unknown', reason: 'host-unresolved' };
      }
      const config = await checkCloneConfigTrusted(executor, repositoryRoot, CONFIG_TIMEOUT_MS, binding.repository);
      if (config.outcome !== 'trusted') {
        return { outcome: 'unknown', reason: 'clone-config-not-trusted' };
      }
      const ref = 'refs/heads/' + branchName;
      const run = await executor.run(pinnedRemoteGitArgv(repositoryRoot, 'ls-remote', ['--exit-code', 'origin', ref]), {
        timeoutMs: LS_REMOTE_TIMEOUT_MS,
      });
      if (run.exitCode === null || run.error !== undefined) {
        return { outcome: 'unknown', reason: 'ls-remote-unanswered' };
      }
      if (run.exitCode === 2) {
        return { outcome: 'read', headSha: null };
      }
      if (run.exitCode !== 0) {
        return { outcome: 'unknown', reason: 'ls-remote-failed' };
      }
      // Exactly one line, for exactly this ref, with a full-length sha.
      const lines = run.stdout.split('\n').filter((line) => line !== '');
      const fields = lines.length === 1 ? (lines[0] as string).split('\t') : [];
      if (fields.length !== 2 || fields[1] !== ref || !COMMIT_SHA.test(fields[0] as string)) {
        return { outcome: 'unknown', reason: 'ls-remote-malformed' };
      }
      return { outcome: 'read', headSha: fields[0] as string };
    } catch {
      return { outcome: 'unknown', reason: 'ls-remote-failed' };
    }
  }
}
