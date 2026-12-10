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
import type { HostVerbResult, HostVerbs } from './HostVerbs.helper.js';
import { noteRemoteCall } from './PassPhaseRecorder.adapter.js';
import { SshExecutor } from './SshExecutor.adapter.js';
import { isSafeSshHost } from './WorkspaceAdapter.adapter.js';

export type HostdExecutorOptions = HostdSessionOptions;

export class HostdExecutor implements CommandExecutorPort, HostVerbs {
  private readonly ssh: SshExecutor;
  private session: HostdSession | undefined;
  /** Advanced by `close()`, so a verb it interrupted is not retried. */
  private closeCount = 0;

  constructor(private readonly options: HostdExecutorOptions) {
    this.ssh = new SshExecutor({ host: options.host });
  }

  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    return this.ssh.run(argv, options);
  }

  async verb(name: VerbName, args: JsonObject): Promise<HostVerbResult> {
    const { host } = this.options;
    if (!isSafeSshHost(host)) {
      return { ok: false, kind: 'transport', reason: `Refusing to execute on unsafe SSH host: ${host}` };
    }
    // A session that ended while idle is replaced here, and that is the one new session.
    const replacing = this.session?.closed === true;
    if (replacing) this.session = undefined;
    const closeCount = this.closeCount;
    const first = await this.attempt(name, args);
    if (first.ok || first.kind === 'refusal') return first;
    if (replacing || closeCount !== this.closeCount || lookupVerb(name)?.verbClass !== 'read') return first;
    return this.attempt(name, args);
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    const session = this.session;
    this.session = undefined;
    await session?.close();
  }

  private async attempt(name: VerbName, args: JsonObject): Promise<HostVerbResult> {
    const session = (this.session ??= new HostdSession(this.options));
    const finishRemoteCall = noteRemoteCall();
    try {
      const result = await session.verb(name, args);
      if (!result.ok && result.kind === 'transport') {
        // Another verb may already have started a newer session; leave that one.
        if (this.session === session) this.session = undefined;
        await session.close();
      }
      return result;
    } finally {
      finishRemoteCall();
    }
  }
}
