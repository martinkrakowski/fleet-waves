/**
 * AgyGuardAdapter implements AgyGuardPort by running the configured guard
 * command on the agy lane host over batch-mode ssh, through the injected
 * CommandExecutorPort. The executor must be a LOCAL one: the argv below is
 * itself the ssh invocation, so it is never wrapped in a second ssh to the
 * lane host. The argv is fixed — `ssh -o BatchMode=yes <alias> <command>` —
 * with no shell, no interpolation, no `env`, no `cwd` and no `input`, under a
 * fixed time limit; a check that reaches it has no exit status.
 *
 * Exit 0 is clean, 75 busy, 255 (ssh's own failure) or no exit status
 * unavailable, and any other exit changed: the guard did not pass, and the
 * evidence names the checks that failed. The reason is one fixed word per
 * outcome and the evidence holds numbers and closed codes only: guard output,
 * the alias, the command and a thrown message never reach the result.
 */

import type {
  AgyGuardCheckResult,
  AgyGuardPort,
} from '../../application/ports/out/AgyGuardPort.out-port.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  AGY_GUARD_DURATION_MS_MAX,
  agyGuardFailedChecks,
  type AgyGuardCheckCode,
} from '../../domain/agy-guard-check.js';

/** The installation parser's alias rule, duplicated on purpose. */
const GUARD_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The installation parser's command rule, duplicated on purpose. */
const GUARD_COMMAND = /^[A-Za-z0-9_./-]+ --check-hashes$/;
const GUARD_COMMAND_MAX = 512;

/**
 * The time limit of one check: far past a normal one (seconds), and well inside the conductor's
 * five-minute lease even with the 60 s of re-checks before a run.
 */
export const AGY_GUARD_TIMEOUT_MS = 120_000;

const EXIT_BUSY = 75;
const EXIT_SSH_FAILURE = 255;

export interface AgyGuardAdapterOptions {
  /** A local executor: the argv it receives is the ssh invocation itself. */
  readonly executor: CommandExecutorPort;
  readonly sshAlias: string;
  readonly command: string;
  /** Clock in epoch milliseconds, for the evidence only; default the system's. */
  readonly now?: () => number;
}

export class AgyGuardAdapter implements AgyGuardPort {
  constructor(private readonly options: AgyGuardAdapterOptions) {}

  async check(): Promise<AgyGuardCheckResult> {
    const { executor, sshAlias, command } = this.options;
    const now = this.options.now ?? Date.now;
    const startedAt = now();
    const answer = (
      outcome: AgyGuardCheckResult['outcome'],
      exitCode: number | null,
      checks: readonly AgyGuardCheckCode[],
    ): AgyGuardCheckResult => {
      const evidence = {
        checkedAtIso: new Date(startedAt).toISOString(),
        durationMs: Math.min(AGY_GUARD_DURATION_MS_MAX, Math.max(0, Math.round(now() - startedAt))),
        exitCode,
        checks,
      };
      return outcome === 'clean' ? { outcome, evidence } : { outcome, reason: outcome, evidence };
    };
    if (
      typeof sshAlias !== 'string' ||
      typeof command !== 'string' ||
      !GUARD_ALIAS.test(sshAlias) ||
      command.length > GUARD_COMMAND_MAX ||
      !GUARD_COMMAND.test(command)
    ) {
      return answer('unavailable', null, ['not-run']);
    }
    try {
      const result = await executor.run(['ssh', '-o', 'BatchMode=yes', sshAlias, command], {
        timeoutMs: AGY_GUARD_TIMEOUT_MS,
      });
      const code = result.exitCode;
      if (code === 0) return answer('clean', code, []);
      if (code === null || code === undefined) return answer('unavailable', null, ['no-exit-status']);
      if (code === EXIT_SSH_FAILURE) return answer('unavailable', code, ['ssh-failed']);
      if (code === EXIT_BUSY) return answer('busy', code, []);
      return answer('changed', code, agyGuardFailedChecks(result.stderr));
    } catch {
      return answer('unavailable', null, ['not-run']);
    }
  }
}
