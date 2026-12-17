import { describe, expect, it } from 'vitest';

import { ProjectProfileReadAdapter } from './ProjectProfileReadAdapter.adapter.js';

/** A found answer wrapping one profile; tests override the clone map. */
function foundAnswer(clones: unknown, overrides: Record<string, unknown> = {}): unknown {
  return {
    outcome: 'found',
    profile: {
      projectId: 'project-atlas',
      status: 'active',
      repository: 'atlas/repo',
      gateProcedures: [],
      revision: 2,
      clones,
      ...overrides,
    },
  };
}

const validClones = {
  host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: '/srv/relay.git' },
  host2: { path: '/srv/clone-2', worktreeRoot: '/srv/wt-2' },
};

/** A full coordination profile record for the list delegate, carrying `clones`. */
function listProfile(clones: unknown): Record<string, unknown> {
  return {
    projectId: 'project-atlas',
    displayName: 'Atlas',
    repository: 'atlas/repo',
    designatedDispatcherHost: 'dispatcher-01',
    policyRevision: 'policy-7',
    maxConcurrentLanes: 3,
    runnerCapabilities: {},
    revision: 2,
    updatedAtIso: '2026-10-15T09:00:00.000Z',
    status: 'active',
    defaultBranch: null,
    clones,
    gateProcedures: [],
    defaultAllowedPathPrefixes: [],
    lastProbe: null,
  };
}

async function readWith(answer: unknown): Promise<unknown> {
  const adapter = new ProjectProfileReadAdapter({
    inspect: async () => answer,
  });
  return adapter.readProjectProfile('project-atlas');
}

describe('ProjectProfileReadAdapter clone barePath', () => {
  it('readProjectProfile and listActiveProfiles copy a valid barePath and refuse a malformed one', async () => {
    // A valid barePath is copied; a clone without the key omits it.
    const read = (await readWith(foundAnswer(validClones))) as {
      clones: Record<string, Record<string, unknown>>;
    };
    expect(read.clones.host1).toEqual({
      path: '/srv/clone',
      worktreeRoot: '/srv/wt',
      barePath: '/srv/relay.git',
    });
    expect(Object.hasOwn(read.clones.host2, 'barePath')).toBe(false);
    // A clone nested under its worktreeRoot is allowed, as in the domain.
    const nested = (await readWith(
      foundAnswer({ host1: { path: '/srv/clone/sub', worktreeRoot: '/srv' } }),
    )) as { clones: Record<string, Record<string, unknown>> };
    expect(nested.clones.host1).toEqual({ path: '/srv/clone/sub', worktreeRoot: '/srv' });
    // listActiveProfiles maps through the same implementation.
    const adapter = new ProjectProfileReadAdapter({
      list: async () => ({
        outcome: 'listed',
        profiles: [listProfile(validClones) as never],
      }),
    });
    const listed = await adapter.listActiveProfiles!();
    expect(listed).toHaveLength(1);
    expect((listed[0].clones as Record<string, Record<string, unknown>>).host1).toEqual({
      path: '/srv/clone',
      worktreeRoot: '/srv/wt',
      barePath: '/srv/relay.git',
    });

    // A malformed barePath throws the malformed-profile error from both the
    // single read and the list; no clone that dropped barePath is returned.
    const malformedClones = [
      { host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: null } },
      { host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: 1 } },
      { host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: '/srv/../relay' } },
      { host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: '/' + 'a'.repeat(512) } },
      { host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: '/srv/clone/relay.git' } },
      // A barePath that is a prefix of `path`.
      { host1: { path: '/srv/clone/inner', worktreeRoot: '/srv/wt', barePath: '/srv/clone' } },
      // A worktreeRoot equal to, or nested under, the clone path: the domain
      // rule, enforced here too.
      { host1: { path: '/srv/clone', worktreeRoot: '/srv/clone' } },
      { host1: { path: '/srv/clone', worktreeRoot: '/srv/clone/wt' } },
      // An accessor on barePath: the getter is never run.
      (() => {
        const holder: Record<string, unknown> = { path: '/srv/clone', worktreeRoot: '/srv/wt' };
        Object.defineProperty(holder, 'barePath', {
          enumerable: true,
          get(): never {
            throw new Error('hostile getter');
          },
        });
        return { host1: holder };
      })(),
      // Nine own keys on one clone.
      {
        host1: Object.fromEntries([
          ['path', '/srv/clone'],
          ['worktreeRoot', '/srv/wt'],
          ['barePath', '/srv/relay.git'],
          ...Array.from({ length: 6 }, (_, index) => [`extra-${index}`, 'x' as unknown]),
        ]),
      },
    ];
    for (const clones of malformedClones) {
      await expect(readWith(foundAnswer(clones))).rejects.toThrow(
        'ProjectProfileReadAdapter received a malformed profile for project-atlas',
      );
      const listAdapter = new ProjectProfileReadAdapter({
        list: async () => ({
          outcome: 'listed',
          profiles: [listProfile(clones) as never],
        }),
      });
      await expect(listAdapter.listActiveProfiles!()).rejects.toThrow(
        'ProjectProfileReadAdapter received a malformed profile for project-atlas',
      );
    }

    // A throwing `getPrototypeOf` trap on the clones map, on a clone value,
    // and a throwing getter for the `clones` property: the malformed error,
    // never the trap's own error.
    const hostileProto = (target: object): unknown =>
      new Proxy(target, {
        getPrototypeOf(): never {
          throw new Error('hostile getPrototypeOf');
        },
      });
    await expect(readWith(foundAnswer(hostileProto(validClones)))).rejects.toThrow(
      'ProjectProfileReadAdapter received a malformed profile for project-atlas',
    );
    await expect(
      readWith(foundAnswer({ host1: hostileProto(validClones.host1) })),
    ).rejects.toThrow('ProjectProfileReadAdapter received a malformed profile for project-atlas');
    const throwingClonesGetter: Record<string, unknown> = {
      projectId: 'project-atlas',
      status: 'active',
      repository: 'atlas/repo',
      gateProcedures: [],
      revision: 2,
    };
    Object.defineProperty(throwingClonesGetter, 'clones', {
      enumerable: true,
      get(): never {
        throw new Error('hostile clones getter');
      },
    });
    await expect(
      readWith({ outcome: 'found', profile: throwingClonesGetter }),
    ).rejects.toThrow('ProjectProfileReadAdapter received a malformed profile for project-atlas');

    // A revoked Proxy as the clones map or as a clone value throws its own
    // TypeError from `Array.isArray`: the malformed-profile error, never the
    // raw TypeError.
    const revokedMap = Proxy.revocable(validClones, {});
    revokedMap.revoke();
    await expect(readWith(foundAnswer(revokedMap.proxy))).rejects.toThrow(
      'ProjectProfileReadAdapter received a malformed profile for project-atlas',
    );
    const revokedClone = Proxy.revocable(validClones.host1, {});
    revokedClone.revoke();
    await expect(readWith(foundAnswer({ host1: revokedClone.proxy }))).rejects.toThrow(
      'ProjectProfileReadAdapter received a malformed profile for project-atlas',
    );

    // Outcomes that stay as they are: no delegate, not-found, rejected, other.
    await expect(new ProjectProfileReadAdapter().readProjectProfile('p')).rejects.toThrow(
      'Not implemented: ProjectProfileReadAdapter',
    );
    await expect(readWith({ outcome: 'not-found' })).resolves.toBeNull();
    await expect(readWith({ outcome: 'rejected', reason: 'refused-by-owner' })).rejects.toThrow(
      'refused-by-owner',
    );
    await expect(readWith({ outcome: 'surprise' })).rejects.toThrow(
      'ProjectProfileReadAdapter received a malformed profile for project-atlas',
    );
  });
});

describe('ProjectProfileReadAdapter clone barePath control characters', () => {
  it('refuses a control character or DEL in barePath and keeps a plain one', async () => {
    for (const barePath of ['/srv/relay\n.git', '/srv/relay\u0000.git', '/srv/relay\u001f.git', '/srv/relay\u007f.git']) {
      await expect(
        readWith(foundAnswer({ host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath } })),
      ).rejects.toThrow('ProjectProfileReadAdapter received a malformed profile for project-atlas');
    }
    await expect(
      readWith(foundAnswer({ host1: { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: '/srv/relay.git' } })),
    ).resolves.toBeTruthy();
  });

  it('refuses a clone with an accessor path, a relative root, a missing path or a barePath inside the worktree root', async () => {
    const accessor: Record<string, unknown> = { worktreeRoot: '/srv/wt' };
    Object.defineProperty(accessor, 'path', {
      enumerable: true,
      get(): never {
        throw new Error('hostile getter');
      },
    });
    for (const host1 of [
      accessor,
      { path: '/srv/clone', worktreeRoot: '/srv/wt', barePath: '/srv/wt/relay.git' },
      { path: '/srv/clone', worktreeRoot: 'relative' },
      { worktreeRoot: '/srv/wt' },
    ]) {
      await expect(readWith(foundAnswer({ host1 }))).rejects.toThrow(
        'ProjectProfileReadAdapter received a malformed profile for project-atlas',
      );
    }
  });
});
