/**
 * CommandExecutorPort is the outbound contract for running one command as an
 * explicit argv array. Infrastructure chooses the transport: local
 * `execFile` (never a shell) or batch-mode ssh to a named host. No command
 * string is ever interpolated into a shell.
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
  /**
   * Whether a timeout or overrun may signal the child's whole process group
   * (default true). `false` signals only the direct child, never its process
   * group, so a detached grandchild survives the executor's timeout.
   */
  readonly killProcessTree?: boolean;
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
   * Typed classification of a run that never reported its own verdict
   * (`exitCode: null` with an executor error), set by the concrete executor
   * when it knows the reason. Optional: legacy or scripted executors may omit
   * it, and a typed classification is never guessed from `error` text.
   */
  readonly errorCode?: CommandRunErrorCode;
  /**
   * `true` only when a local executor ended a timed-out run, or one that
   * printed more than its limit, by signalling its
   * process group, the child had exited and its stdio had closed, and no member
   * of that group was left when the run settled. A descendant that started its own process group is
   * outside that check and may still be running. Unset in every other case,
   * including every remote run.
   */
  readonly commandEnded?: boolean;
}

/** Run one argv array and return its completed outcome, fail closed. */
export interface CommandExecutorPort {
  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult>;
}
