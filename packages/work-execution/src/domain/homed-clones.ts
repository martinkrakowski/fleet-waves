/**
 * An agy host that names a `worktreeHost` keeps no worktrees of its own: a
 * project lists it with the same clone paths as the named host's entry, so the
 * host serves the project, and that clone is read once, on the named host.
 */

/** The parts of an installation host entry that say where its worktrees are. */
export interface HomedHostEntry {
  readonly runner?: { readonly kind?: string; readonly worktreeHost?: string };
}

/** The host holding `hostName`'s worktrees, or undefined when the host holds its own. */
export function worktreeHostNameOf(
  hosts: Readonly<Record<string, HomedHostEntry>> | undefined,
  hostName: string,
): string | undefined {
  const runner = hosts !== undefined && Object.hasOwn(hosts, hostName) ? hosts[hostName]?.runner : undefined;
  return runner?.kind === 'agy' ? runner.worktreeHost : undefined;
}

export interface CloneHostListing<T> {
  /** The entries to read, in the profile's order. */
  readonly listed: readonly (readonly [string, T])[];
  /** Homed hosts whose entry has no equal entry under the worktree host: not read, reported by the caller. */
  readonly unmatched: readonly string[];
}

/** One project's clone entries with every homed host's entry left out. */
export function listClonesOnce<T extends { readonly path: unknown; readonly worktreeRoot: unknown }>(
  clones: Readonly<Record<string, T>>,
  worktreeHostOf: (hostName: string) => string | undefined,
): CloneHostListing<T> {
  const listed: (readonly [string, T])[] = [];
  const unmatched: string[] = [];
  for (const [hostName, clone] of Object.entries(clones)) {
    const home = worktreeHostOf(hostName);
    if (home === undefined) {
      listed.push([hostName, clone]);
      continue;
    }
    // The named host must itself be listed here, or this entry would be read nowhere.
    const homeListed = home !== hostName && Object.hasOwn(clones, home) && worktreeHostOf(home) === undefined;
    const held = homeListed ? clones[home] : undefined;
    if (held === undefined || held.path !== clone.path || held.worktreeRoot !== clone.worktreeRoot) {
      unmatched.push(hostName);
    }
  }
  return { listed, unmatched };
}
