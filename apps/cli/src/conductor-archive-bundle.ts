/**
 * The nightly off-disk copy of every project's `refs/archive/*` (the archive
 * refs the worktree reap writes before it removes unpublished work).
 *
 * The git and file steps live in `BundleArchiveRefsUseCase`; this module only
 * decides WHEN it runs and WHICH clones it covers: once per UTC day after the
 * run hour, detached from the driver pass, one in flight, bounded by a
 * deadline, retried after an hour when it failed. The destination comes from
 * the installation (`policy.conductor.reaper.archive.destination`); with none
 * configured nothing runs.
 */

import type { ResolvedConductorReaperArchivePolicy } from '@fleet/installation';
import type { BundleArchiveProject, BundleArchiveRefsResult } from '@fleet/work-execution';
import type { AttemptRunnerRecord } from '@fleet/work-execution';
import { listClonesOnce, worktreeHostNameOf } from '@fleet/work-execution';
import type { FleetCliRuntime } from './composition.js';

/** UTC hour after which a day's bundle may run (about 01:00 US Eastern). */
export const ARCHIVE_BUNDLE_RUN_HOUR_UTC = 6;
/** The longest one nightly run may take before no further project starts. */
export const ARCHIVE_BUNDLE_DEADLINE_MS = 30 * 60 * 1000;
/** A failed run is retried after this long. */
export const ARCHIVE_BUNDLE_RETRY_MS = 60 * 60 * 1000;

/**
 * The routing block for a clone's host. The executor resolver confirms a
 * recorded host against the installation (kind, ssh alias, runner port), and a
 * block that names only the host name fails that confirmation for every ssh
 * host (every project then failed at "write" with no executor). So the block
 * is filled from the installation's own host entry; a host the installation
 * does not know keeps the bare block and is refused by the resolver, by name.
 */
export function cloneHostBlock(runtime: FleetCliRuntime, hostName: string): AttemptRunnerRecord {
  const installation = runtime.installation;
  const spec = installation !== undefined && installation.schemaVersion === 2 ? installation.hosts?.[hostName] : undefined;
  const alias = spec?.transport === 'ssh' ? (spec.sshAlias?.trim() ?? '') : '';
  const kind = spec?.runner?.kind ?? 'opencode';
  const port = kind === 'agy' ? null : (spec?.runner?.port ?? null);
  return { kind, remotePort: port, host: alias === '' ? null : alias, hostName, agent: null, model: null, variant: null };
}

/**
 * One entry per registered clone of every active project, so no clone's
 * archive refs go uncopied. A project with one clone is named by its id; a
 * project with several names each entry `<project>-<host>`. A homed host's
 * entry is not a clone of its own: it is left out, and listed in `unmatched`
 * when the host holding its worktrees has no equal entry. Null when the
 * profile list could not be read (the run is unknown, never an empty success).
 */
async function archiveBundleListing(
  runtime: FleetCliRuntime,
): Promise<{ readonly projects: readonly BundleArchiveProject[]; readonly unmatched: readonly { readonly projectId: string; readonly hostName: string }[] } | null> {
  const listed = await runtime.coordination.listProjectProfiles.listProjectProfiles({ status: 'active' });
  if (listed.outcome !== 'listed') {
    return null;
  }
  const installation = runtime.installation;
  const installed = installation?.schemaVersion === 2 ? installation.hosts : undefined;
  const projects: BundleArchiveProject[] = [];
  const unmatched: { projectId: string; hostName: string }[] = [];
  for (const profile of listed.profiles) {
    const listing = listClonesOnce(profile.clones, (name) => worktreeHostNameOf(installed, name));
    unmatched.push(...listing.unmatched.map((hostName) => ({ projectId: profile.projectId, hostName })));
    const hosts = [...listing.listed].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [hostName, clone] of hosts) {
      if (typeof clone.path !== 'string' || clone.path === '') {
        continue;
      }
      projects.push({
        projectId: hosts.length === 1 ? profile.projectId : `${profile.projectId}-${hostName}`,
        repositoryRoot: clone.path,
        recordedHost: cloneHostBlock(runtime, hostName),
      });
    }
  }
  return { projects, unmatched };
}

/** The clones a run covers; null when the profile list could not be read. */
export async function archiveBundleProjects(
  runtime: FleetCliRuntime,
): Promise<readonly BundleArchiveProject[] | null> {
  return (await archiveBundleListing(runtime))?.projects ?? null;
}

export interface ArchiveBundleRunInput {
  readonly runtime: FleetCliRuntime;
  readonly archive: ResolvedConductorReaperArchivePolicy;
  readonly nowIso: string;
  readonly deadlineAtMs?: number;
}

/** One run over every active project. Never throws; a failure is a result value. */
export async function runArchiveBundle(input: ArchiveBundleRunInput): Promise<BundleArchiveRefsResult | { readonly outcome: 'unknown' }> {
  try {
    const listing = await archiveBundleListing(input.runtime);
    if (listing === null) {
      return { outcome: 'unknown' };
    }
    const result = await input.runtime.conductor.bundleArchiveRefs.bundleArchiveRefs({
      projects: listing.projects,
      destination: input.archive.destination,
      retentionDays: input.archive.retentionDays,
      excludeProjects: input.archive.excludeProjects,
      nowIso: input.nowIso,
      ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
    });
    if (result.outcome !== 'completed') {
      return result;
    }
    const failed = listing.unmatched
      .filter(({ projectId }) => !input.archive.excludeProjects.includes(projectId))
      .map(({ projectId, hostName }) => ({
        projectId: `${projectId}-${hostName}`,
        status: 'failed' as const,
        step: 'clone-listing',
        reason: 'homed-clone-mismatch',
      }));
    return { outcome: 'completed', projects: [...result.projects, ...failed] };
  } catch {
    return { outcome: 'unknown' };
  }
}

/** True when a run result needs an early retry (something failed or the run was cut short). */
export function archiveBundleNeedsRetry(result: Awaited<ReturnType<typeof runArchiveBundle>>): boolean {
  if (result.outcome === 'unknown' || result.outcome === 'refused') {
    return true;
  }
  if (result.outcome === 'off') {
    return false;
  }
  return result.projects.some((p) => p.status === 'failed' || (p.status === 'skipped' && p.reason !== 'excluded') || (p.status === 'written' && p.pruneFailed > 0));
}

/** The UTC day gate: one run a day after the run hour, one in flight, retry after an hour on failure. */
export class ArchiveBundleGate {
  private lastDoneDay: string | null = null;
  private retryAtMs = 0;
  private inFlight = false;

  due(nowMs: number): boolean {
    if (this.inFlight || nowMs < this.retryAtMs) {
      return false;
    }
    const now = new Date(nowMs);
    return now.getUTCHours() >= ARCHIVE_BUNDLE_RUN_HOUR_UTC && now.toISOString().slice(0, 10) !== this.lastDoneDay;
  }

  /** Start `run` without waiting for it; `onDone` gets the outcome and never throws into the caller. */
  start(
    nowMs: number,
    run: (deadlineAtMs: number) => Promise<Awaited<ReturnType<typeof runArchiveBundle>>>,
    onDone: (result: Awaited<ReturnType<typeof runArchiveBundle>> | null) => void,
  ): void {
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    void Promise.resolve()
      .then(() => run(nowMs + ARCHIVE_BUNDLE_DEADLINE_MS))
      .then(
        (result) => {
          if (archiveBundleNeedsRetry(result)) {
            this.retryAtMs = nowMs + ARCHIVE_BUNDLE_RETRY_MS;
          } else {
            this.lastDoneDay = new Date(nowMs).toISOString().slice(0, 10);
          }
          return result;
        },
        () => {
          this.retryAtMs = nowMs + ARCHIVE_BUNDLE_RETRY_MS;
          return null;
        },
      )
      .then((result) => {
        this.inFlight = false;
        try {
          onDone(result);
        } catch {
          // a reporting failure never reaches the driver
        }
      });
  }
}
