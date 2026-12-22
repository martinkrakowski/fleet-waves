import { describe, expect, it } from 'vitest';

import { conductorRevision } from '../conductor-revision.js';
import { parseInstallation } from '../parse.js';
import { resolveConductorPolicy } from '../policy.js';
import { writeInstallationV2 } from '../write.js';

const ROOT = '/srv/lane-archive';
const policyOf = (archive: unknown, worktrees: unknown = {}) => ({ conductor: { enabled: true, reaper: { enabled: true, archive, worktrees } } });
const resolveWith = (archive: unknown) => resolveConductorPolicy(policyOf(archive) as never).reaper.archive;
const host = { transport: 'local', worktreeRoot: '/srv/pool/worktrees', roles: ['orchestrator'] };
const problemsOf = (archive: unknown, worktrees?: unknown) =>
  JSON.stringify(parseInstallation({ schemaVersion: 2, hosts: { one: host }, tools: [], seats: [], policy: policyOf(archive, worktrees) }));

describe('policy.conductor.reaper.archive.lanes', () => {
  it('is off by default, and then nothing about the archive block changes', () => {
    expect(resolveConductorPolicy(undefined).reaper.archive).toEqual({ destination: null, retentionDays: 30, excludeProjects: [] });
    expect(resolveWith({ destination: '/x' })).not.toHaveProperty('lanes');
  });

  it('waits two hours unless the policy says otherwise, and is not part of the conductor revision', () => {
    expect(resolveWith({ lanes: ROOT }).lanes).toEqual({ root: ROOT, parkedMinutes: 120 });
    expect(resolveWith({ lanes: ROOT, laneParkedMinutes: 45 }).lanes).toEqual({ root: ROOT, parkedMinutes: 45 });
    expect(conductorRevision(resolveConductorPolicy(policyOf({ lanes: ROOT }) as never))).toBe(conductorRevision(resolveConductorPolicy(policyOf({}) as never)));
  });

  it.each([
    ['the filesystem root', { lanes: '/' }, 'archive.lanes'],
    ['a trailing slash', { lanes: `${ROOT}/` }, 'archive.lanes'],
    ['an empty segment', { lanes: '//' }, 'archive.lanes'],
    ['a relative folder', { lanes: 'archive' }, 'archive.lanes'],
    ['a parent segment', { lanes: '/srv/../x' }, 'archive.lanes'],
    ['a wait of zero', { lanes: ROOT, laneParkedMinutes: 0 }, 'laneParkedMinutes'],
    ['a wait over seven days', { lanes: ROOT, laneParkedMinutes: 10_081 }, 'laneParkedMinutes'],
    ['a wait without a folder', { laneParkedMinutes: 60 }, 'laneParkedMinutes: needs lanes'],
  ])('refuses %s, and an unparsed file falls back to off', (_name, archive, message) => {
    expect(problemsOf(archive)).toContain(message);
    expect(resolveWith(archive)).toEqual(resolveConductorPolicy(undefined).reaper.archive);
  });

  it('refuses a folder that is, lies inside or contains a worktree root, an extra root or its clone', () => {
    const extra = { extraRoots: [{ path: '/home/op/trees', repository: '/home/op/app' }] };
    const message = 'must not be, lie inside or contain';
    for (const lanes of ['/srv/pool/worktrees', '/srv/pool/worktrees/a', '/srv/pool', '/home/op/trees/x', '/home/op/app/x', '/home']) {
      expect(problemsOf({ lanes }, extra), lanes).toContain(message);
    }
    for (const lanes of [ROOT, '/srv/pool/worktrees-archive', '/home/op/archive']) {
      expect(problemsOf({ lanes }, extra), lanes).not.toContain(message);
    }
  });

  it('survives a write', () => {
    const written = writeInstallationV2({ schemaVersion: 2, hosts: {}, tools: [], seats: [], policy: policyOf({ lanes: ROOT, laneParkedMinutes: 60 }) } as never);
    expect(JSON.parse(written).policy.conductor.reaper.archive).toEqual({ lanes: ROOT, laneParkedMinutes: 60 });
  });
});
