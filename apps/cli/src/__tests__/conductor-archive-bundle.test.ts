// The nightly gate and driver wiring for the archive bundle: one run a UTC day
// after the run hour, detached, one in flight, retried after an hour on
// failure; a dry-run driver or an installation with no destination starts nothing.
import { describe, expect, it, vi } from 'vitest';

import type { ResolvedConductorReaperPolicy } from '@fleet/installation';

import type { FleetCliRuntime } from '../composition.js';
import { maybeBundleArchive } from '../conductor.js';
import { ArchiveBundleGate, archiveBundleNeedsRetry, archiveBundleProjects, runArchiveBundle } from '../conductor-archive-bundle.js';

const DAY = Date.parse('2026-12-10T08:00:00.000Z');
const io = { stdout: () => undefined, stderr: vi.fn() };
const done = { outcome: 'completed', projects: [{ projectId: 'p', status: 'written', bundle: 'b', pruned: 0, pruneFailed: 0 }] } as const;
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

function runtimeWith(bundle: ReturnType<typeof vi.fn>): FleetCliRuntime {
  return {
    conductor: { bundleArchiveRefs: { bundleArchiveRefs: bundle } },
    coordination: {
      listProjectProfiles: {
        listProjectProfiles: async () => ({
          outcome: 'listed',
          profiles: [
            { projectId: 'p1', clones: { solstice: { path: '/srv/p1', worktreeRoot: '/w' }, alpha: { path: '/srv/p1-alpha', worktreeRoot: '/w' } } },
            { projectId: 'nohost', clones: {} },
          ],
        }),
      },
    },
  } as unknown as FleetCliRuntime;
}

const REAPER = (destination: string | null) =>
  ({ archive: { destination, retentionDays: 30, excludeProjects: [] } }) as unknown as ResolvedConductorReaperPolicy;

describe('ArchiveBundleGate', () => {
  it('runs once a UTC day, only after the run hour, and not again the same day', async () => {
    const gate = new ArchiveBundleGate();
    expect(gate.due(Date.parse('2026-12-10T03:00:00.000Z'))).toBe(false);
    expect(gate.due(DAY)).toBe(true);
    gate.start(DAY, async () => done, () => undefined);
    expect(gate.due(DAY)).toBe(false); // in flight
    await flush();
    expect(gate.due(DAY + 3_600_000)).toBe(false); // done today
    expect(gate.due(Date.parse('2026-12-11T07:00:00.000Z'))).toBe(true);
  });

  it('a failed run retries after an hour, not at once', async () => {
    const gate = new ArchiveBundleGate();
    gate.start(DAY, async () => ({ outcome: 'completed', projects: [{ projectId: 'p', status: 'failed', step: 'verify' }] }), () => undefined);
    await flush();
    expect(gate.due(DAY + 59 * 60_000)).toBe(false);
    expect(gate.due(DAY + 60 * 60_000)).toBe(true);
  });

  it('a throwing run frees the gate and retries later; the caller never sees a throw', async () => {
    const gate = new ArchiveBundleGate();
    const onDone = vi.fn();
    gate.start(DAY, () => { throw new Error('sync'); }, onDone);
    await flush();
    expect(onDone).toHaveBeenCalledWith(null);
    expect(gate.due(DAY + 60 * 60_000)).toBe(true);
  });

  it('needs a retry on failure, a skipped project or a prune failure, not on success or off', () => {
    expect(archiveBundleNeedsRetry(done)).toBe(false);
    expect(archiveBundleNeedsRetry({ outcome: 'off', reason: 'no-destination' })).toBe(false);
    expect(archiveBundleNeedsRetry({ outcome: 'completed', projects: [{ projectId: 'p', status: 'skipped', reason: 'deadline' }] })).toBe(true);
    expect(archiveBundleNeedsRetry({ outcome: 'completed', projects: [{ projectId: 'p', status: 'written', bundle: 'b', pruned: 0, pruneFailed: 1 }] })).toBe(true);
    expect(archiveBundleNeedsRetry({ outcome: 'unknown' })).toBe(true);
  });
});

describe('archive bundle wiring', () => {
  it('covers EVERY clone of an active project, named by host when there are several, and skips a project with no clone', async () => {
    const projects = await archiveBundleProjects(runtimeWith(vi.fn()));
    expect(projects).toEqual([
      expect.objectContaining({ projectId: 'p1-alpha', repositoryRoot: '/srv/p1-alpha', recordedHost: expect.objectContaining({ hostName: 'alpha' }) }),
      expect.objectContaining({ projectId: 'p1-solstice', repositoryRoot: '/srv/p1', recordedHost: expect.objectContaining({ hostName: 'solstice' }) }),
    ]);
  });

  it('fills the clone host block from the installation so an ssh host confirms (alias and runner port)', async () => {
    const runtime = runtimeWith(vi.fn());
    (runtime as unknown as { installation: unknown }).installation = {
      schemaVersion: 2,
      hosts: {
        solstice: { transport: 'ssh', sshAlias: 'sol', runner: { kind: 'opencode', port: 4166 } },
        alpha: { transport: 'local' },
      },
    };
    const projects = await archiveBundleProjects(runtime);
    expect(projects).toEqual([
      expect.objectContaining({ recordedHost: expect.objectContaining({ hostName: 'alpha', host: null, kind: 'opencode', remotePort: null }) }),
      expect.objectContaining({ recordedHost: expect.objectContaining({ hostName: 'solstice', host: 'sol', kind: 'opencode', remotePort: 4166 }) }),
    ]);
  });

  it('an unreadable profile list is an unknown run that retries, never an empty success', async () => {
    const runtime = runtimeWith(vi.fn());
    (runtime.coordination as unknown as { listProjectProfiles: unknown }).listProjectProfiles = {
      listProjectProfiles: async () => ({ outcome: 'rejected', reason: 'x' }),
    };
    const bundle = vi.fn();
    (runtime.conductor as unknown as { bundleArchiveRefs: unknown }).bundleArchiveRefs = { bundleArchiveRefs: bundle };
    const result = await runArchiveBundle({ runtime, archive: { destination: '/d', retentionDays: 30, excludeProjects: [] }, nowIso: '2026-12-10T08:00:00.000Z' });
    expect(result).toEqual({ outcome: 'unknown' });
    expect(bundle).not.toHaveBeenCalled();
    expect(archiveBundleNeedsRetry(result)).toBe(true);
  });

  it('hands the policy destination and retention to the use case', async () => {
    const bundle = vi.fn(async () => done);
    await runArchiveBundle({ runtime: runtimeWith(bundle), archive: { destination: '/d/<project>', retentionDays: 30, excludeProjects: [] }, nowIso: '2026-12-10T08:00:00.000Z' });
    expect(bundle).toHaveBeenCalledWith(expect.objectContaining({ destination: '/d/<project>', retentionDays: 30, excludeProjects: [] }));
  });

  it('a live driver with a destination starts the run detached; a dry-run driver or no destination starts nothing', async () => {
    const options = { now: () => '2026-12-10T08:00:00.000Z' } as never;
    const bundle = vi.fn(async () => done);
    maybeBundleArchive('dry-run', io, runtimeWith(bundle), options, REAPER('/d/<project>'), new ArchiveBundleGate());
    maybeBundleArchive('live', io, runtimeWith(bundle), options, REAPER(null), new ArchiveBundleGate());
    await flush();
    expect(bundle).not.toHaveBeenCalled();
    maybeBundleArchive('live', io, runtimeWith(bundle), options, REAPER('/d/<project>'), new ArchiveBundleGate());
    await flush();
    expect(bundle).toHaveBeenCalledTimes(1);
  });
});
