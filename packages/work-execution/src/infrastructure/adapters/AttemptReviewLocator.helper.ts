// Lane RW2: the attempt review locator. It locates where an attempt under
// review lives — the attempt's recorded worktree path, the base commit, and
// which opencode server can see it — and exposes read-only git reads through
// the attempt's recorded host.
/**
 * The recorded host is the truth (H9b2 rule): a v2 attempt's route comes only
 * from the host it was recorded on, confirmed against the current
 * installation. A changed or removed recorded host refuses; there is never a
 * fallback to another host. An agy host that names a `worktreeHost` routes
 * through the named host, which holds the worktree. Legacy attempts (no recorded host name) keep the
 * root-resolved legacy route.
 *
 * The reads are read-only git commands with no external diff or textconv
 * programs, run through the executor the recorded host resolved to. This
 * locator reads no environment variable.
 */

import type { AttemptRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import { ReviewTransportError } from '@fleet/evidence-and-acceptance';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { ExecutorForHost } from './ExecutorForHost.helper.js';
import { RECORDED_OBJECTS_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import { createBaseTestReader, type BaseTestRunAnswer } from './BaseTestRun.helper.js';
import {
  confirmRecordedHost,
  hasRecordedHostName,
  resolveWorktreeHost,
  type RunnerForAttemptHostSpec,
} from './ConfirmRecordedHost.js';

/**
 * The worktree (and a full clone's .git/config) is lane-writable, so every git call disables the
 * lane's fsmonitor and hooks, as C1's artifact adapter does: `status` refreshes the index and would
 * otherwise run a planted `core.fsmonitor` command on the recorded host (Fable, RW2 review).
 */
export const REVIEW_GIT_HARDENING: readonly string[] = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

export type AttemptReviewRoute =
  | { readonly kind: 'installation'; readonly remotePort: number; readonly remoteHost: string; readonly authFile?: string }
  | { readonly kind: 'legacy'; readonly remotePort?: number; readonly remoteHost?: string }
  | { readonly kind: 'none'; readonly reason: string; readonly code: RouteNoneCode };

/** The fixed code of each `none` review route refusal (KF-14a). */
export type RouteNoneCode = 'route-host-changed' | 'route-not-opencode' | 'route-no-port' | 'route-no-auth-file';

export interface AttemptReviewLocation {
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly route: AttemptReviewRoute;
  readHead(): Promise<string | null>;
  readStatus(): Promise<string | null>;
  readDiff(fromSha: string, toSha: string): Promise<string | null>;
  /**
   * CRI C6: true only when `baseCommit` is an ancestor of `headSha` and no merge commit lies between
   * them, so a head rebased or merged onto newer main never passes; null when it cannot be read.
   */
  verifyBase(baseCommit: string, headSha: string): Promise<boolean | null>;
  /** CRI C6: a fresh read of the run's recorded base sha; never derives or adopts another base. Null when unreadable. */
  reprepare(): Promise<string | null>;
  /**
   * Optional proof of which changed tests pass on the base product files. Present
   * only when the locator was built with `baseTests` and the host that holds the
   * worktree declares a gate slot. Never throws.
   */
  readonly testsPassingOnBase?: (headSha: string) => Promise<BaseTestRunAnswer>;
}

export interface AttemptReviewLocatorOptions {
  readonly findAttempt: (attemptId: string) => Promise<AttemptRecord | null>;
  readonly executorForHost: ExecutorForHost;
  /** The current installation's hosts (v2); absent for v1 and no installation. */
  readonly hosts?: Readonly<Record<string, RunnerForAttemptHostSpec>>;
  /** Legacy routing (v1 or no installation), already resolved by the root. */
  readonly legacyRoute?: { readonly remotePort?: number; readonly remoteHost?: string };
  readonly gitTimeoutMs?: number; // default 30_000
  /** Opt in to the background base-code test run; the CLI sets this when FLEET_TEST_PROOF is 1. */
  readonly baseTests?: boolean;
}

const GIT_TIMEOUT_MS_DEFAULT = 30_000;
const DIFF_SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export class AttemptReviewLocator {
  constructor(private readonly options: AttemptReviewLocatorOptions) {}

  async locate(attemptId: string): Promise<AttemptReviewLocation> {
    const attempt = await this.options.findAttempt(attemptId);
    if (attempt === null) {
      throw new Error(`No attempt is recorded for ${attemptId}`);
    }
    if (!attempt.worktreePath.startsWith('/')) {
      throw new Error(`Attempt ${attemptId} records no absolute worktree path`);
    }
    const resolved = this.options.executorForHost.executorForRecordedHost(attempt.runner ?? null);
    if (!resolved.ok) {
      // A recorded host that changed or was removed never falls back (H9b);
      // the refusal travels as the typed route code so the journal names it.
      throw new ReviewTransportError(resolved.reason, 'route-host-changed');
    }
    const executor = resolved.executor;
    const worktreePath = attempt.worktreePath;
    const timeoutMs = this.options.gitTimeoutMs ?? GIT_TIMEOUT_MS_DEFAULT;
    const baseCommit = attempt.baseCommit;
    return {
      worktreePath,
      baseCommit,
      route: this.routeFor(attempt.runner ?? null),
      readHead: () => this.readHead(executor, worktreePath, timeoutMs),
      readStatus: () => this.readStatus(executor, worktreePath, timeoutMs),
      readDiff: (fromSha: string, toSha: string) =>
        this.readDiff(executor, worktreePath, timeoutMs, fromSha, toSha),
      verifyBase: (baseCommit: string, headSha: string) =>
        this.verifyBase(executor, worktreePath, timeoutMs, baseCommit, headSha),
      reprepare: () => this.reprepare(attemptId),
      ...(this.options.baseTests === true && resolved.hostSpec?.runner?.gateSlot !== undefined
        ? {
            testsPassingOnBase: createBaseTestReader({
              executor,
              worktreePath,
              baseCommit,
              gitHardening: REVIEW_GIT_HARDENING,
              gateSlot: resolved.hostSpec.runner.gateSlot,
            }),
          }
        : {}),
    };
  }

  /** The ocm-run route for a recorded runner: a review and the usage read (KF-15b) dial the same one. */
  routeFor(runner: AttemptRunnerRecord | null | undefined): AttemptReviewRoute {
    if (runner !== null && runner !== undefined && hasRecordedHostName(runner)) {
      const recordedOn = confirmRecordedHost(runner, this.options.hosts);
      const confirmed = recordedOn.ok
        ? (resolveWorktreeHost(recordedOn.spec, this.options.hosts) ?? recordedOn)
        : recordedOn;
      if (!confirmed.ok) {
        return { kind: 'none', reason: confirmed.reason, code: 'route-host-changed' };
      }
      if ((confirmed.spec.runner?.kind ?? 'opencode') !== 'opencode') {
        return {
          kind: 'none',
          reason: `Attempt ran on host ${confirmed.name}, whose runner is not opencode; an opencode reviewer cannot see its worktree`,
          code: 'route-not-opencode',
        };
      }
      const port = confirmed.spec.runner?.port;
      if (typeof port !== 'number') {
        return { kind: 'none', reason: `Host ${confirmed.name} declares no runner port`, code: 'route-no-port' };
      }
      let remoteHost = '';
      if (confirmed.transport === 'ssh') {
        remoteHost = confirmed.spec.sshAlias?.trim() ?? '';
      }
      const authFile = confirmed.spec.runner?.authFile?.trim();
      if (confirmed.transport === 'ssh' && (authFile === undefined || authFile === '')) {
        // A remote route needs the host's own authFile; ocm-run would otherwise fall back to the operator's $HOME credentials.
        return {
          kind: 'none',
          reason: 'Host ' + confirmed.name + ' declares no runner authFile for a remote review route',
          code: 'route-no-auth-file',
        };
      }
      let route: AttemptReviewRoute = { kind: 'installation', remotePort: port, remoteHost };
      if (authFile !== undefined && authFile !== '') {
        route = { ...route, authFile };
      }
      return route;
    }
    let route: AttemptReviewRoute = { kind: 'legacy' };
    const remotePort =
      typeof runner?.remotePort === 'number'
        ? runner.remotePort
        : this.options.legacyRoute?.remotePort;
    if (remotePort !== undefined) {
      route = { ...route, remotePort };
    }
    const recordedHost = runner?.host?.trim() ?? '';
    const remoteHost = recordedHost !== '' ? recordedHost : this.options.legacyRoute?.remoteHost;
    if (remoteHost !== undefined) {
      route = { ...route, remoteHost };
    }
    return route;
  }

  private async runGit(
    executor: CommandExecutorPort,
    worktreePath: string,
    timeoutMs: number,
    args: readonly string[],
  ): Promise<string | null> {
    try {
      const result = await executor.run(['env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', worktreePath, ...REVIEW_GIT_HARDENING, ...args], {
        timeoutMs,
        maxBufferBytes: MAX_BUFFER_BYTES,
      });
      if (result.exitCode === 0 && result.error === undefined) {
        return result.stdout;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async readHead(
    executor: CommandExecutorPort,
    worktreePath: string,
    timeoutMs: number,
  ): Promise<string | null> {
    const stdout = await this.runGit(executor, worktreePath, timeoutMs, ['rev-parse', 'HEAD']);
    if (stdout === null) {
      return null;
    }
    const trimmed = stdout.trim();
    return trimmed === '' ? null : trimmed;
  }

  private async readStatus(
    executor: CommandExecutorPort,
    worktreePath: string,
    timeoutMs: number,
  ): Promise<string | null> {
    return this.runGit(executor, worktreePath, timeoutMs, ['status', '--porcelain=v1']);
  }

  /**
   * Exit 0 of `merge-base --is-ancestor` is a workspace built on the recorded base, exit 1 a stale or
   * foreign base. A merge commit between base and head means newer main was merged in: not the lane's
   * own change, so it reads as a mismatch too.
   */
  private async verifyBase(
    executor: CommandExecutorPort,
    worktreePath: string,
    timeoutMs: number,
    baseCommit: string,
    headSha: string,
  ): Promise<boolean | null> {
    if (!DIFF_SHA_PATTERN.test(baseCommit) || !DIFF_SHA_PATTERN.test(headSha)) {
      return false;
    }
    try {
      const ancestor = await executor.run(
        ['env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', worktreePath, ...REVIEW_GIT_HARDENING, 'merge-base', '--is-ancestor', baseCommit, headSha],
        { timeoutMs, maxBufferBytes: MAX_BUFFER_BYTES },
      );
      if (ancestor.error !== undefined) {
        return null;
      }
      if (ancestor.exitCode !== 0) {
        return ancestor.exitCode === 1 ? false : null;
      }
      const merges = await this.runGit(executor, worktreePath, timeoutMs, [
        'rev-list', '--merges', '--count', `${baseCommit}..${headSha}`,
      ]);
      if (merges === null) {
        return null;
      }
      return merges.trim() === '0';
    } catch {
      return null;
    }
  }

  /**
   * A fresh read of the run's recorded base each call, never a cached value. It re-prepares the
   * workspace to the RECORDED base only and never derives or adopts another one: a head that is not a
   * clean descendant of the recorded base stays a `review-base-mismatch`.
   */
  private async reprepare(attemptId: string): Promise<string | null> {
    try {
      const fresh = await this.options.findAttempt(attemptId);
      return fresh === null ? null : fresh.baseCommit;
    } catch {
      return null;
    }
  }

  private async readDiff(
    executor: CommandExecutorPort,
    worktreePath: string,
    timeoutMs: number,
    fromSha: string,
    toSha: string,
  ): Promise<string | null> {
    if (!DIFF_SHA_PATTERN.test(fromSha) || !DIFF_SHA_PATTERN.test(toSha)) {
      return null;
    }
    return this.runGit(executor, worktreePath, timeoutMs, [
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      `${fromSha}...${toSha}`,
      '--',
    ]);
  }
}
