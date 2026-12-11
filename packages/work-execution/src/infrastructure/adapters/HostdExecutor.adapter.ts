// @generated adapter scaffold — implemented as the host agent executor.
/**
 * HostdExecutor runs argv through the wrapped batch-mode ssh executor, and
 * carries typed verbs over one lazily started `HostdSession` that later verbs
 * reuse. A transport failure discards the session. A read verb is then retried
 * once on a new session, unless this call had already replaced an ended one.
 * Typed refusals are returned as they are.
 */

import { lookupVerb } from '@fleet/hostd-protocol';
import type { JsonObject, VerbName } from '@fleet/hostd-protocol';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { HostdSession, type HostdSessionOptions } from './HostdSession.helper.js';
import type { HostVerbResult, HostVerbs, HostdVerbMode } from './HostVerbs.helper.js';
import { noteVerbCall } from './PassPhaseRecorder.adapter.js';
import { SshExecutor } from './SshExecutor.adapter.js';
import { isSafeSshHost } from './WorkspaceAdapter.adapter.js';

export interface HostdExecutorOptions extends HostdSessionOptions {
  /**
   * Ssh destination used only by the host agent session; `run()` keeps using
   * `host`. Absent means the session uses `host` too.
   */
  readonly sessionHost?: string;
  /** The host agent setting; absent is `shadow`, so an unproven path never answers by default. */
  readonly mode?: HostdVerbMode;
}

export class HostdExecutor implements CommandExecutorPort, HostVerbs {
  private readonly ssh: SshExecutor;
  private session: HostdSession | undefined;
  /** Advanced by `close()`, so a verb it interrupted is not retried. */
  private closeCount = 0;

  constructor(private readonly options: HostdExecutorOptions) {
    this.ssh = new SshExecutor({ host: options.host });
  }

  get mode(): HostdVerbMode {
    return this.options.mode ?? 'shadow';
  }

  /** The ssh destination `run()` reaches, as `SshExecutor.sshHost` reports it. */
  get sshHost(): string {
    return this.ssh.sshHost;
  }

  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    return this.ssh.run(argv, options);
  }

  async verb(name: VerbName, args: JsonObject): Promise<HostVerbResult> {
    const host = this.options.sessionHost ?? this.options.host;
    if (!isSafeSshHost(host)) {
      return { ok: false, kind: 'transport', reason: `Refusing to execute on unsafe SSH host: ${host}` };
    }
    // A session that ended while idle is replaced here, and that is the one new session.
    const replacing = this.session?.closed === true;
    if (replacing) this.session = undefined;
    const closeCount = this.closeCount;
    const first = await this.attempt(name, args);
    if (first.result.ok || first.result.kind === 'refusal') return first.result;
    // A request that only failed to encode leaves its session open and is not retried.
    if (!first.discarded) return first.result;
    if (replacing || closeCount !== this.closeCount || lookupVerb(name)?.verbClass !== 'read') return first.result;
    return (await this.attempt(name, args)).result;
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    const session = this.session;
    this.session = undefined;
    await session?.close();
  }

  private async attempt(
    name: VerbName,
    args: JsonObject,
  ): Promise<{ readonly result: HostVerbResult; readonly discarded: boolean }> {
    const { sessionHost, ...sessionOptions } = this.options;
    const session = (this.session ??= new HostdSession({
      ...sessionOptions,
      host: sessionHost ?? this.options.host,
    }));
    noteVerbCall();
    const result = await session.verb(name, args);
    let discarded = false;
    if (!result.ok && result.kind === 'transport' && session.closed) {
      // Another verb may already have started a newer session; leave that one.
      if (this.session === session) this.session = undefined;
      await session.close();
      discarded = true;
    }
    return { result, discarded };
  }
}

/**
 * The ssh destination an executor reaches, or `undefined` for one that is not
 * remote. A `HostdExecutor` wraps an `SshExecutor`, so it counts as remote too.
 */
export function sshHostOf(executor: unknown): string | undefined {
  try {
    if (executor instanceof SshExecutor || executor instanceof HostdExecutor) return executor.sshHost;
  } catch {
    // A hostile prototype chain is never remote.
  }
  return undefined;
}
