/**
 * AgyGuardAdapter implements AgyGuardPort by running the configured guard
 * command on the agy lane host over batch-mode ssh, through the injected
 * CommandExecutorPort. The executor must be a LOCAL one: the argv below is
 * itself the ssh invocation, so it is never wrapped in a second ssh to the
 * lane host. The argv is fixed — `ssh -o BatchMode=yes <alias> <command>` —
 * with no shell, no interpolation, no `env`, no `cwd` and no `input`.
 *
 * Exit 0 is clean, 75 busy, 255 (ssh's own failure) or no exit status
 * unavailable, and any other exit changed. The reason is one fixed word per
 * outcome: guard output, the alias, the command and a thrown message never
 * reach the result.
 */

import type {
  AgyGuardCheckResult,
  AgyGuardPort,
} from '../../application/ports/out/AgyGuardPort.out-port.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';

/** The installation parser's alias rule, duplicated on purpose. */
const GUARD_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The installation parser's command rule, duplicated on purpose. */
const GUARD_COMMAND = /^[A-Za-z0-9_./-]+ --check-hashes$/;
const GUARD_COMMAND_MAX = 512;

const EXIT_BUSY = 75;
const EXIT_SSH_FAILURE = 255;

const UNAVAILABLE: AgyGuardCheckResult = { outcome: 'unavailable', reason: 'unavailable' };

export interface AgyGuardAdapterOptions {
  /** A local executor: the argv it receives is the ssh invocation itself. */
  readonly executor: CommandExecutorPort;
  readonly sshAlias: string;
  readonly command: string;
}

export class AgyGuardAdapter implements AgyGuardPort {
  constructor(private readonly options: AgyGuardAdapterOptions) {}

  async check(): Promise<AgyGuardCheckResult> {
    const { executor, sshAlias, command } = this.options;
    if (
      typeof sshAlias !== 'string' ||
      typeof command !== 'string' ||
      !GUARD_ALIAS.test(sshAlias) ||
      command.length > GUARD_COMMAND_MAX ||
      !GUARD_COMMAND.test(command)
    ) {
      return UNAVAILABLE;
    }
    try {
      const result = await executor.run(['ssh', '-o', 'BatchMode=yes', sshAlias, command]);
      const code = result.exitCode;
      if (code === 0) return { outcome: 'clean' };
      if (code === null || code === undefined || code === EXIT_SSH_FAILURE) return UNAVAILABLE;
      if (code === EXIT_BUSY) return { outcome: 'busy', reason: 'busy' };
      return { outcome: 'changed', reason: 'changed' };
    } catch {
      return UNAVAILABLE;
    }
  }
}
