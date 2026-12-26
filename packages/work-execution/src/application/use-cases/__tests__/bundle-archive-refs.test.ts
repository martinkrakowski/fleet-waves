// BundleArchiveRefsUseCase over fakes: verify-before-publish, publish-before-
// prune, retention (this project only, by the date in the name), the failure
// path (journal + one attention item, never a throw) and the off/deadline cases.
import { describe, expect, it, vi } from 'vitest';

import type { ArchiveBundleJournalEntry } from '../../ports/out/ArchiveBundleJournalPort.out-port.js';
import type { ArchiveBundlePort } from '../../ports/out/ArchiveBundlePort.out-port.js';
import { BundleArchiveRefsUseCase } from '../BundleArchiveRefsUseCase.use-case.js';

const HOST = { kind: 'opencode' as const, remotePort: null, host: null, hostName: 'sol', agent: null, model: null, variant: null };
const NOW = '2026-12-10T08:00:00.000Z';
const DEST = '/mnt/tank/archive/git-archive/<project>';

function fake(overrides: Partial<ArchiveBundlePort> = {}, names: string[] = []) {
  const calls: string[] = [];
  const port: ArchiveBundlePort = {
    writePartial: vi.fn(async () => (calls.push('write'), { outcome: 'written' as const })),
    verifyPartial: vi.fn(async () => (calls.push('verify'), { outcome: 'verified' as const })),
    publish: vi.fn(async () => (calls.push('publish'), { outcome: 'done' as const })),
    discardPartial: vi.fn(async () => (calls.push('discard'), { outcome: 'done' as const })),
    listBundles: vi.fn(async () => (calls.push('list'), { outcome: 'listed' as const, names })),
    deleteBundle: vi.fn(async (r) => (calls.push(`delete:${r.name}`), { outcome: 'done' as const })),
    ...overrides,
  };
  return { port, calls };
}

let nonce = 1;
function setup(port: ArchiveBundlePort) {
  nonce = 1;
  const entries: ArchiveBundleJournalEntry[] = [];
  const attention = vi.fn(async () => ({ outcome: 'raised' }));
  const useCase = new BundleArchiveRefsUseCase({
    bundles: port,
    journal: { record: async (e) => (entries.push(e), { outcome: 'recorded' as const }), list: async () => entries },
    attention: { recordAttentionItem: attention },
    newNonce: () => `a${nonce++}`,
  });
  return { useCase, entries, attention };
}

const project = (projectId = 'fleet-v2') => ({ projectId, repositoryRoot: `/srv/${projectId}`, recordedHost: HOST });
const request = (extra: object = {}) => ({ projects: [project()], destination: DEST, retentionDays: 30, nowIso: NOW, ...extra });

describe('BundleArchiveRefsUseCase', () => {
  it('journals an unlisted clone as failed and raises one attention item, unless its project is excluded', async () => {
    const { port } = fake();
    const { useCase, entries, attention } = setup(port);
    const unlisted = [{ projectId: 'fleet-v2', hostName: 'agy', reason: 'homed-clone-mismatch' }];
    const result = await useCase.bundleArchiveRefs(request({ projects: [], unlisted }));
    expect(result).toEqual({
      outcome: 'completed',
      projects: [{ projectId: 'fleet-v2-agy', status: 'failed', step: 'clone-listing', reason: 'homed-clone-mismatch' }],
    });
    expect(entries).toMatchObject([{ projectId: 'fleet-v2-agy', status: 'failed', step: 'clone-listing' }]);
    expect(attention).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'fleet-v2', summary: expect.stringContaining('fleet-v2-agy') }),
      'archive-bundle',
    );
    expect(attention).toHaveBeenCalledTimes(1);
    const excluded = await useCase.bundleArchiveRefs(request({ projects: [], unlisted, excludeProjects: ['fleet-v2'] }));
    expect(excluded).toEqual({ outcome: 'completed', projects: [] });
  });

  it('writes, verifies, publishes under a dated name, then prunes, in that order', async () => {
    const { port, calls } = fake({}, ['fleet-v2-archive-2026-11-01.bundle']);
    const { useCase, entries } = setup(port);
    const result = await useCase.bundleArchiveRefs(request());
    expect(calls).toEqual(['write', 'verify', 'publish', 'list', 'delete:fleet-v2-archive-2026-11-01.bundle']);
    expect(result).toEqual({
      outcome: 'completed',
      projects: [{ projectId: 'fleet-v2', status: 'written', bundle: 'fleet-v2-archive-2026-12-10-a1.bundle', pruned: 1, pruneFailed: 0 }],
    });
    expect(entries).toEqual([
      { recordedAtIso: NOW, projectId: 'fleet-v2', status: 'written', bundle: 'fleet-v2-archive-2026-12-10-a1.bundle', pruned: 1, pruneFailed: 0 },
    ]);
    expect(vi.mocked(port.writePartial).mock.calls[0]![0]).toMatchObject({
      destinationDir: '/mnt/tank/archive/git-archive/fleet-v2',
      partialName: 'fleet-v2-archive-2026-12-10-a1.bundle.partial',
      defaultRef: 'refs/remotes/origin/main',
    });
  });

  it('a bundle that does not verify is discarded, never published, never counted, and prunes nothing', async () => {
    const { port, calls } = fake({ verifyPartial: vi.fn(async () => ({ outcome: 'invalid' as const })) }, ['fleet-v2-archive-2026-01-01.bundle']);
    const { useCase, entries, attention } = setup(port);
    const result = await useCase.bundleArchiveRefs(request());
    expect(calls).toEqual(['write', 'discard']);
    expect(result).toMatchObject({ projects: [{ status: 'failed', step: 'verify' }] });
    expect(entries[0]).toMatchObject({ status: 'failed', step: 'verify' });
    expect(attention).toHaveBeenCalledTimes(1);
  });

  it('keeps 30 days: deletes only older dated bundles of this project, never another project or the new bundle', async () => {
    const names = [
      'fleet-v2-archive-2026-11-09.bundle', // 31 days old: pruned
      'fleet-v2-archive-2026-11-10.bundle', // exactly 30 days: kept
      'fleet-v2-archive-2026-12-01.bundle',
      'campaign-foundry-archive-2026-01-01.bundle', // another project
      'fleet-v2-archive-2026-12-10-a1.bundle', // today's own
      'fleet-v2-archive-2026-11-02-ab12.bundle', // old, with a run nonce: pruned
      'fleet-v2-notes.txt',
      'fleet-v2-archive-2026-11-09.bundle.partial',
    ];
    const { port, calls } = fake({}, names);
    const { useCase } = setup(port);
    await useCase.bundleArchiveRefs(request());
    expect(calls.filter((c) => c.startsWith('delete:'))).toEqual(['delete:fleet-v2-archive-2026-11-09.bundle', 'delete:fleet-v2-archive-2026-11-02-ab12.bundle']);
  });

  it('a project with no unpublished archive refs writes nothing and journals nothing-to-bundle', async () => {
    const { port, calls } = fake({ writePartial: vi.fn(async () => ({ outcome: 'nothing-to-bundle' as const })) });
    const { useCase, entries, attention } = setup(port);
    const result = await useCase.bundleArchiveRefs(request());
    expect(calls).toEqual(['list']); // only the stale-partial sweep; nothing written or published
    expect(result).toMatchObject({ projects: [{ status: 'nothing-to-bundle' }] });
    expect(entries[0]).toMatchObject({ status: 'nothing-to-bundle' });
    expect(attention).not.toHaveBeenCalled();
  });

  it('an excluded project is skipped with reason excluded and no port call; the others still run', async () => {
    const { port, calls } = fake();
    const { useCase, entries } = setup(port);
    const result = await useCase.bundleArchiveRefs(
      request({ projects: [project('fleet-v2-midnight'), project('fleet-v2')], excludeProjects: ['fleet-v2-midnight'] }),
    );
    expect(result).toMatchObject({
      outcome: 'completed',
      projects: [{ projectId: 'fleet-v2-midnight', status: 'skipped', reason: 'excluded' }, { projectId: 'fleet-v2', status: 'written' }],
    });
    expect(calls).toEqual(['write', 'verify', 'publish', 'list']);
    expect(entries[0]).toMatchObject({ projectId: 'fleet-v2-midnight', status: 'skipped', reason: 'excluded' });
  });

  it('a write failure or a publish failure discards the partial, raises attention and does not throw', async () => {
    for (const [override, step] of [
      [{ writePartial: vi.fn(async () => ({ outcome: 'failed' as const, reason: 'no-executor' })) }, 'write'],
      [{ publish: vi.fn(async () => ({ outcome: 'failed' as const, reason: 'x' })) }, 'publish'],
    ] as const) {
      const { port } = fake(override);
      const { useCase, attention } = setup(port);
      const result = await useCase.bundleArchiveRefs(request());
      expect(result).toMatchObject({ projects: [{ status: 'failed', step, reason: step === 'write' ? 'no-executor' : 'x' }] });
      expect(port.discardPartial).toHaveBeenCalled();
      expect(attention).toHaveBeenCalledWith(expect.objectContaining({ kind: 'archive-bundle-failed', projectId: 'fleet-v2' }), 'archive-bundle');
    }
  });

  it('a throwing port, journal or attention store never throws out and one project failing does not stop the next', async () => {
    const { port } = fake({ writePartial: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ outcome: 'written' }) });
    const useCase = new BundleArchiveRefsUseCase({
      bundles: port,
      journal: { record: async () => { throw new Error('journal'); }, list: async () => [] },
      attention: { recordAttentionItem: async () => { throw new Error('attention'); } },
      newNonce: () => 'ab',
    });
    const result = await useCase.bundleArchiveRefs(request({ projects: [project('a'), project('b')] }));
    expect(result).toMatchObject({ outcome: 'completed', projects: [{ status: 'failed' }, { status: 'written' }] });
  });

  it('prune failures still count the bundle written, journal them and raise attention', async () => {
    const { port } = fake({ deleteBundle: vi.fn(async () => ({ outcome: 'failed' as const, reason: 'rm' })) }, ['fleet-v2-archive-2026-01-01.bundle']);
    const { useCase, entries, attention } = setup(port);
    const result = await useCase.bundleArchiveRefs(request());
    expect(result).toMatchObject({ projects: [{ status: 'written', pruned: 0, pruneFailed: 1 }] });
    expect(entries[0]).toMatchObject({ pruneFailed: 1 });
    expect(attention).toHaveBeenCalledTimes(1);
  });

  it('is off with no destination, refuses a bad request, and starts no project past the deadline', async () => {
    const { port } = fake();
    const { useCase, entries } = setup(port);
    expect(await useCase.bundleArchiveRefs(request({ destination: null }))).toEqual({ outcome: 'off', reason: 'no-destination' });
    expect(await useCase.bundleArchiveRefs(request({ nowIso: 'nope' }))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await useCase.bundleArchiveRefs(request({ destination: '/a/../b' }))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    const late = await useCase.bundleArchiveRefs(request({ deadlineAtMs: Date.now() - 1 }));
    expect(late).toEqual({ outcome: 'completed', projects: [{ projectId: 'fleet-v2', status: 'skipped', reason: 'deadline' }] });
    expect(entries).toEqual([expect.objectContaining({ projectId: 'fleet-v2', status: 'skipped', reason: 'deadline' })]);
    expect(port.writePartial).not.toHaveBeenCalled();
  });

  it('two runs the same day use different partial files', async () => {
    const { port } = fake();
    const { useCase } = setup(port);
    await useCase.bundleArchiveRefs(request());
    await useCase.bundleArchiveRefs(request());
    const names = vi.mocked(port.writePartial).mock.calls.map((c) => c[0].partialName);
    expect(new Set(names).size).toBe(2);
  });

  it('sweeps stale partial files (two UTC days back or more) of this project only, never today\'s or yesterday\'s', async () => {
    const names = [
      'fleet-v2-archive-2026-12-08-ab.bundle.partial', // two days back: swept
      'fleet-v2-archive-2026-12-09-ab.bundle.partial', // yesterday: might be under 24 h, kept
      'fleet-v2-archive-2026-12-10-zz.bundle.partial', // today: kept
      'other-archive-2026-01-01-ab.bundle.partial', // another project
    ];
    const { port, calls } = fake({}, names);
    const { useCase } = setup(port);
    const result = await useCase.bundleArchiveRefs(request());
    expect(calls.filter((c) => c === 'discard')).toHaveLength(1);
    expect(vi.mocked(port.discardPartial).mock.calls.map((c) => c[0].partialName)).toEqual(['fleet-v2-archive-2026-12-08-ab.bundle.partial']);
    expect(result).toMatchObject({ projects: [{ status: 'written', pruned: 1 }] });
  });

  it('with nothing to bundle, stale partials are still swept but old bundles are kept', async () => {
    const { port } = fake({ writePartial: vi.fn(async () => ({ outcome: 'nothing-to-bundle' as const })) }, [
      'fleet-v2-archive-2026-12-01-ab.bundle.partial',
      'fleet-v2-archive-2026-01-01.bundle',
    ]);
    const { useCase } = setup(port);
    await useCase.bundleArchiveRefs(request());
    expect(vi.mocked(port.discardPartial).mock.calls.map((c) => c[0].partialName)).toEqual(['fleet-v2-archive-2026-12-01-ab.bundle.partial']);
    expect(port.deleteBundle).not.toHaveBeenCalled();
  });

  it('refuses an unsafe project id without touching the host', async () => {
    const { port } = fake();
    const { useCase } = setup(port);
    const result = await useCase.bundleArchiveRefs(request({ projects: [project('../evil')] }));
    expect(result).toMatchObject({ projects: [{ status: 'failed', step: 'project-id' }] });
    expect(port.writePartial).not.toHaveBeenCalled();
  });
});
