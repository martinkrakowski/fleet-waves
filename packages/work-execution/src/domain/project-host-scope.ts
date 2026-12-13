/**
 * Which lane-runner hosts may run a project's lanes (CB2b). A conducted run
 * must run on an opencode server that can see its project's clone, so the
 * choice of host is a function of the project, never only of capacity.
 *
 * - A host that declares `runner.projects` serves exactly the ids it names,
 *   and only when the project profile also has a clone entry for that host.
 * - A host that declares none serves only the platform project, which is how
 *   every installation behaved before the field existed, except that an
 *   installation with exactly one opencode lane-runner host serves every
 *   project on it (there is no other server to choose, so a single-host
 *   installation such as `init`'s own output keeps working).
 * - An unreadable project (no scope) is served by no host: fail closed.
 */

/** What the start or the admission knows about the run's project. */
export interface ProjectHostScope {
  readonly projectId: string;
  /** Whether the project's repository is the platform's own. */
  readonly platform: boolean;
  /** The host names that have a clone entry in the project profile. */
  readonly cloneHosts: readonly string[];
}

/**
 * Whether the installation has exactly one opencode lane-runner host. The
 * count is taken from the whole candidate list, never from a filtered one.
 */
export function isSoleOpencodeHost(candidates: readonly { readonly kind: string }[]): boolean {
  return candidates.filter((candidate) => candidate.kind === 'opencode').length === 1;
}

export function hostServesProject(
  host: { readonly name: string; readonly kind: string; readonly projects?: readonly string[] },
  scope: ProjectHostScope | null | undefined,
  soleOpencodeHost = false,
): boolean {
  if (scope === null || scope === undefined) {
    return false;
  }
  if (host.projects === undefined) {
    // The single-host exception is for the one opencode host only; an agy host never gets it.
    return scope.platform || (soleOpencodeHost && host.kind === 'opencode');
  }
  return host.projects.includes(scope.projectId) && scope.cloneHosts.includes(host.name);
}

/** The refusal text for a project no host serves; names the project and the field to declare. */
export function noProjectHostDetail(projectId: string): string {
  return (
    `no lane-runner host serves project '${projectId}'; declare it in hosts.<name>.runner.projects ` +
    `of the host whose opencode server can see its clone, and add that host to the project profile's clones`
  );
}
