/**
 * CommandExecutorPort is the evidence context's own outbound contract for
 * running one command as an explicit argv array (no cross-context import).
 * Infrastructure chooses the transport: local `execFile` (never a shell) or
 * batch-mode ssh to a named host.
 */

/** Options of one command run. `env` is the complete environment when given. */
export interface CommandRunOptions {
  /** Working directory for a local run; ignored by remote transports. */
  readonly cwd?: string;
  /** Data written to the command's standard input. */
  readonly input?: string;
  /** Complete subprocess environment when given; inherit otherwise. */
  readonly env?: Readonly<Record<string, string>>;
  /** Wall-clock budget; an exceeded run is terminated (with its process tree) and reported. */
  readonly timeoutMs?: number;
  /**
   * Cap on captured stdout+stderr in bytes. When the child exceeds it, the
   * process tree is killed and the run is reported as an error, never
   * truncated silently.
   */
  readonly maxBufferBytes?: number;
}

/**
 * Typed reason a command run never reported its own exit code: a wall-clock
 * timeout, a captured-output overrun, or a spawn failure. Free-text `error`
 * descriptions are never classified; only this code is machine-readable.
 */
export type CommandRunErrorCode = 'timeout' | 'max-buffer' | 'spawn-error';

/** Completed outcome of one command run, as far as this port needs it. */
export interface CommandRunResult {
  /** Exit code, or null when the command never reported one. */
  readonly exitCode: number | null;
  /** Terminating signal, or null when the command ended without one. */
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Spawn failure description; absent for a command that ran. */
  readonly error?: string;
  /**
   * Set by an executor that knows why the run never reported its own verdict.
   * Optional: an executor may omit it, and it is never guessed from `error`.
   */
  readonly errorCode?: CommandRunErrorCode;
  /**
   * `true` only when the executor knows the command is no longer running
   * anywhere. A remote executor that only ended its local client, or one
   * whose child had not exited, leaves it unset.
   */
  readonly commandEnded?: boolean;
}

/** Run one argv array and return its completed outcome, fail closed. */
export interface CommandExecutorPort {
  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult>;
}
