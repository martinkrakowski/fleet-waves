/**
 * BundleArchiveRefsUseCase: the nightly off-disk copy of each project's
 * `refs/archive/*`. Per project, in order: write a `.partial` bundle holding
 * only the commits the default branch lacks, verify it, publish it under its
 * dated name, and only then prune that project's bundles older than the
 * retention. A bundle that does not verify is discarded and never counted
 * written, and nothing is pruned on a run whose new bundle did not verify.
 * Every run is journalled; a failure raises one attention item and never
 * throws.
 */

import type {
  BundleArchiveProject,
  BundleArchiveProjectOutcome,
  BundleArchiveRefsPort,
  BundleArchiveRefsRequest,
  BundleArchiveRefsResult,
} from '../ports/in/BundleArchiveRefsPort.in-port.js';
import type { ArchiveBundleJournalPort } from '../ports/out/ArchiveBundleJournalPort.out-port.js';
import type { ArchiveBundlePort } from '../ports/out/ArchiveBundlePort.out-port.js';

export interface ArchiveBundleAttentionPort {
  recordAttentionItem(body: unknown, actor: string): Promise<{ readonly outcome: string }>;
}

export interface BundleArchiveRefsDependencies {
  readonly bundles: ArchiveBundlePort;
  readonly journal: ArchiveBundleJournalPort;
  readonly attention?: ArchiveBundleAttentionPort;
  /** A short unique token (hex) per run, so two overlapping runs never share a partial file. */
  readonly newNonce: () => string;
}

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** An adapter reason is a short code; anything else is dropped so no path or output is journalled. */
function reasonCode(reason: string | undefined): string {
  return typeof reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(reason) ? reason : 'unspecified';
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The UTC calendar date of an ISO time, or null when it does not parse. */
function utcDate(iso: string): string | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

export class BundleArchiveRefsUseCase implements BundleArchiveRefsPort {
  constructor(private readonly deps: BundleArchiveRefsDependencies) {}

  async bundleArchiveRefs(request: BundleArchiveRefsRequest): Promise<BundleArchiveRefsResult> {
    const today = utcDate(request.nowIso);
    if (
      today === null ||
      !Array.isArray(request.projects) ||
      !Number.isInteger(request.retentionDays) ||
      request.retentionDays < 1
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (request.destination === null) {
      return { outcome: 'off', reason: 'no-destination' };
    }
    if (!request.destination.startsWith('/') || request.destination.split('/').includes('..')) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const projects: BundleArchiveProjectOutcome[] = [];
    for (const project of request.projects) {
      if (typeof project?.projectId === 'string' && request.excludeProjects?.includes(project.projectId) === true) {
        const excluded: BundleArchiveProjectOutcome = { projectId: project.projectId, status: 'skipped', reason: 'excluded' };
        projects.push(excluded);
        await this.record(excluded, request.nowIso);
        continue;
      }
      if (request.deadlineAtMs !== undefined && Date.now() >= request.deadlineAtMs) {
        const skipped: BundleArchiveProjectOutcome = { projectId: String(project?.projectId), status: 'skipped', reason: 'deadline' };
        projects.push(skipped);
        await this.record(skipped, request.nowIso);
        continue;
      }
      let outcome: BundleArchiveProjectOutcome;
      try {
        outcome = await this.bundleOne(project, request, today);
      } catch {
        outcome = { projectId: String(project?.projectId), status: 'failed', step: 'unexpected' };
      }
      projects.push(outcome);
      await this.record(outcome, request.nowIso);
    }
    for (const { projectId, hostName, reason } of request.unlisted ?? []) {
      if (request.excludeProjects?.includes(projectId) === true) {
        continue;
      }
      // Named by project and host, so it never reads as the listed clone's own outcome.
      const failed: BundleArchiveProjectOutcome = {
        projectId: `${projectId}-${hostName}`,
        status: 'failed',
        step: 'clone-listing',
        reason: reasonCode(reason),
      };
      projects.push(failed);
      await this.record(failed, request.nowIso, projectId);
    }
    return { outcome: 'completed', projects };
  }

  private async bundleOne(
    project: BundleArchiveProject,
    request: BundleArchiveRefsRequest,
    today: string,
  ): Promise<BundleArchiveProjectOutcome> {
    const { projectId } = project;
    if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) {
      return { projectId: String(projectId), status: 'failed', step: 'project-id' };
    }
    const destinationDir = request.destination!.replace('<project>', projectId).replace(/\/+$/, '') || '/';
    const nonce = this.deps.newNonce().replace(/[^0-9a-f]/g, '').slice(0, 16) || '0';
    // The nonce is in the final name too: two runs of one day never share a file, so none can replace another.
    const finalName = `${projectId}-archive-${today}-${nonce}.bundle`;
    const partialName = `${finalName}.partial`;
    const base = { recordedHost: project.recordedHost };
    const { bundles } = this.deps;

    const written = await bundles.writePartial({
      ...base,
      repositoryRoot: project.repositoryRoot,
      destinationDir,
      partialName,
      defaultRef: request.defaultRef ?? 'refs/remotes/origin/main',
    });
    if (written.outcome === 'nothing-to-bundle') {
      // Stale partials are swept even with nothing to bundle; bundle retention waits for a verified new bundle.
      await this.prune(project, destinationDir, finalName, request.retentionDays, today, false);
      return { projectId, status: 'nothing-to-bundle' };
    }
    if (written.outcome !== 'written') {
      await bundles.discardPartial({ ...base, destinationDir, partialName });
      return { projectId, status: 'failed', step: 'write', reason: reasonCode(written.reason) };
    }
    const verified = await bundles.verifyPartial({
      ...base,
      repositoryRoot: project.repositoryRoot,
      destinationDir,
      partialName,
    });
    if (verified.outcome !== 'verified') {
      await bundles.discardPartial({ ...base, destinationDir, partialName });
      return {
        projectId,
        status: 'failed',
        step: 'verify',
        reason: reasonCode(verified.outcome === 'unknown' ? verified.reason : verified.outcome),
      };
    }
    const published = await bundles.publish({ ...base, destinationDir, partialName, finalName });
    if (published.outcome !== 'done') {
      await bundles.discardPartial({ ...base, destinationDir, partialName });
      return { projectId, status: 'failed', step: 'publish', reason: reasonCode(published.reason) };
    }

    // Prune only now: the new bundle verified and is in place.
    const { pruned, pruneFailed } = await this.prune(project, destinationDir, finalName, request.retentionDays, today, true);
    return { projectId, status: 'written', bundle: finalName, pruned, pruneFailed };
  }

  /**
   * Delete this project's dated bundles older than the retention and its stale
   * `.partial` files (dated at least two UTC days back, so older than 24 h).
   * Counts what it deleted and what it could not.
   */
  private async prune(
    project: BundleArchiveProject,
    destinationDir: string,
    keepName: string,
    retentionDays: number,
    today: string,
    pruneBundles: boolean,
  ): Promise<{ readonly pruned: number; readonly pruneFailed: number }> {
    const { projectId } = project;
    const base = { recordedHost: project.recordedHost };
    const listed = await this.deps.bundles.listBundles({ ...base, destinationDir });
    if (listed.outcome !== 'listed') {
      return { pruned: 0, pruneFailed: 1 };
    }
    const stem = escapeRegex(projectId) + String.raw`-archive-(\d{4}-\d{2}-\d{2})(?:-[0-9a-f]+)?\.bundle`;
    const bundlePattern = new RegExp(`^${stem}$`);
    const partialPattern = new RegExp(`^${stem}\\.partial$`);
    const todayMs = Date.parse(`${today}T00:00:00.000Z`);
    let pruned = 0;
    let pruneFailed = 0;
    for (const name of listed.names) {
      if (name === keepName) {
        continue;
      }
      const bundle = pruneBundles ? bundlePattern.exec(name) : null;
      const partial = bundle === null ? partialPattern.exec(name) : null;
      const match = bundle ?? partial;
      if (match === null) {
        continue;
      }
      const datedMs = Date.parse(`${match[1]}T00:00:00.000Z`);
      const expired =
        bundle !== null ? datedMs < todayMs - retentionDays * DAY_MS : datedMs + 2 * DAY_MS <= todayMs;
      if (!Number.isFinite(datedMs) || !expired) {
        continue;
      }
      const removal =
        bundle !== null
          ? this.deps.bundles.deleteBundle({ ...base, destinationDir, name })
          : this.deps.bundles.discardPartial({ ...base, destinationDir, partialName: name });
      if ((await removal).outcome === 'done') {
        pruned += 1;
      } else {
        pruneFailed += 1;
      }
    }
    return { pruned, pruneFailed };
  }

  /** Journal the run and, on a failure, raise one attention item. Neither may throw. */
  private async record(
    outcome: BundleArchiveProjectOutcome,
    nowIso: string,
    // The project an attention item belongs to, when the outcome is named more narrowly.
    attentionProjectId: string = outcome.projectId,
  ): Promise<void> {
    try {
      await this.deps.journal.record({
        recordedAtIso: nowIso,
        projectId: outcome.projectId,
        status: outcome.status,
        ...(outcome.status === 'written'
          ? { bundle: outcome.bundle, pruned: outcome.pruned, pruneFailed: outcome.pruneFailed }
          : {}),
        ...(outcome.status === 'skipped' ? { reason: outcome.reason } : {}),
        ...(outcome.status === 'failed' ? { step: outcome.step, ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}) } : {}),
      });
    } catch {
      // a journal failure never changes the run
    }
    const failed = outcome.status === 'failed' || (outcome.status === 'written' && outcome.pruneFailed > 0);
    if (failed && this.deps.attention !== undefined && PROJECT_ID.test(attentionProjectId)) {
      try {
        await this.deps.attention.recordAttentionItem(
          {
            projectId: attentionProjectId,
            kind: 'archive-bundle-failed',
            subject: { kind: 'project', ref: attentionProjectId },
            workOrderId: null,
            summary:
              outcome.status === 'failed'
                ? `Nightly archive bundle${attentionProjectId === outcome.projectId ? '' : ` ${outcome.projectId}`} failed at step ${outcome.step}${outcome.reason !== undefined ? ` (${outcome.reason})` : ''}`
                : 'Nightly archive bundle written; some old bundles could not be pruned',
          },
          'archive-bundle',
        );
      } catch {
        // raising attention never changes the run
      }
    }
  }
}
