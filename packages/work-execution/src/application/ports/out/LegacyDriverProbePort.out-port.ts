/**
 * LegacyDriverProbePort is the outbound contract of the read-only legacy
 * driver probe. It answers two questions about a legacy conductor driver on a
 * host: is a process of that driver still running, and is its lock file still
 * held.
 *
 * The answer is a closed union: either a definite count and flag, or a closed
 * reason for an answer that could not be established. A caller must read
 * `unknown` as "not proven clear" and never as "clear".
 *
 * It answers for the place the probe runs in (host, PID namespace, user), not
 * for other hosts or containers.
 *
 * Nothing but the count and the flag crosses the port: no process command
 * line, no PID, no path and no stderr text.
 */
export type LegacyDriverProbeResult =
  | { readonly outcome: 'ok'; readonly liveProcessCount: number; readonly lockHeld: boolean }
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface LegacyDriverProbePort {
  /**
   * Probe the legacy driver once. Read-only: the probe never writes, never
   * creates a file, never takes the lock it reports on, and never echoes what
   * it read.
   */
  probe(): Promise<LegacyDriverProbeResult>;
}
