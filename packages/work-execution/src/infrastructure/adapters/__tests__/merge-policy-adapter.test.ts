import { describe, expect, it, vi } from 'vitest';

import type {
  MergePolicyAnswer,
  MergePolicyRepository,
  MergePolicySource,
} from '../../../application/ports/out/MergePolicyPort.out-port.js';
import { MergePolicyAdapter } from '../MergePolicyAdapter.adapter.js';

function repository(overrides: Record<string, unknown> = {}): MergePolicyRepository {
  return {
    owner: 'acme',
    repo: 'widgets',
    repositoryKey: 'acme/widgets',
    projectId: 'project-a',
    shadow: true,
    unattended: false,
    requiredContexts: ['gate', 'premerge'],
    updateBranch: false,
    macosProcedure: null,
    maxAttempts: 9,
    checksGraceMinutes: 30,
    premergePosterLogin: null,
    veto: { mode: 'off', holdConfidence: 0.8 },
    ...overrides,
  } as MergePolicyRepository;
}

function resolved(overrides: Record<string, unknown> = {}): MergePolicySource {
  return {
    outcome: 'resolved',
    policyRevision: 'abcdef012345',
    repositories: [repository()],
    daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'shadow' },
    ...overrides,
  } as MergePolicySource;
}

function adapterFor(read: () => unknown): MergePolicyAdapter {
  return new MergePolicyAdapter({ readInstallation: async () => read() as MergePolicySource });
}

function throwingGetter(target: object, key: string): void {
  Object.defineProperty(target, key, {
    enumerable: true,
    get: () => {
      throw new Error('getter ran');
    },
  });
}

const installationInvalid: MergePolicyAnswer = { outcome: 'unknown', reason: 'installation-invalid' };

describe('MergePolicyAdapter', () => {
  it('readMergePolicy answers known with the repositories, daemon settings and revision', async () => {
    const source = resolved({
      repositories: [
        repository(),
        repository({
          owner: 'acme',
          repo: 'gadgets',
          repositoryKey: 'acme/gadgets',
          shadow: false,
          unattended: true,
          macosProcedure: 'macos-smoke',
          requiredContexts: ['gate'],
          veto: { mode: 'live', holdConfidence: 0 },
        }),
      ],
      daemon: { intervalSeconds: 120, budgetSeconds: 90, settleSeconds: 0, chainRefresh: 'shadow' },
    });
    const answer = await adapterFor(() => source).readMergePolicy();
    expect(answer).toEqual({
      outcome: 'known',
      policyRevision: 'abcdef012345',
      repositories: [
        repository(),
        repository({
          owner: 'acme',
          repo: 'gadgets',
          repositoryKey: 'acme/gadgets',
          shadow: false,
          unattended: true,
          macosProcedure: 'macos-smoke',
          requiredContexts: ['gate'],
          veto: { mode: 'live', holdConfidence: 0 },
        }),
      ],
      daemon: { intervalSeconds: 120, budgetSeconds: 90, settleSeconds: 0, chainRefresh: 'shadow' },
    });
  });

  it('PT1a: stallAfterMinutes is accepted when valid and never a refusal when unusable: it reads as 30', async () => {
    const daemon = { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'shadow' };
    const valid = await adapterFor(() => resolved({ daemon: { ...daemon, stallAfterMinutes: 45 } })).readMergePolicy();
    expect(valid).toMatchObject({ outcome: 'known', daemon: { stallAfterMinutes: 45 } });
    for (const bad of [0, 1441, 2.5, '30', null, true]) {
      const answer = await adapterFor(() => resolved({ daemon: { ...daemon, stallAfterMinutes: bad } })).readMergePolicy();
      expect(answer).toMatchObject({ outcome: 'known', daemon: { stallAfterMinutes: 30 } });
    }
    const absent = await adapterFor(() => resolved()).readMergePolicy();
    expect(absent.outcome === 'known' && 'stallAfterMinutes' in absent.daemon).toBe(false);
  });

  it('PT1b1: autoResumeMax is accepted when valid and never a refusal when unusable: an unusable value reads fail-closed as 0', async () => {
    const daemon = { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'shadow' };
    // A policy carrying `autoResumeMax: 2` round-trips through the adapter.
    const valid = await adapterFor(() => resolved({ daemon: { ...daemon, autoResumeMax: 2 } })).readMergePolicy();
    expect(valid).toMatchObject({ outcome: 'known', daemon: { autoResumeMax: 2 } });
    for (const bad of [-1, 33, 2.5, '2', null, true, 'plenty']) {
      // A bad `autoResumeMax` still returns the rest of the daemon settings, fail-closed: the
      // unusable value reads as `0` (never auto-resume), never as the permissive default.
      const answer = await adapterFor(() => resolved({ daemon: { ...daemon, autoResumeMax: bad } })).readMergePolicy();
      expect(answer).toMatchObject({ outcome: 'known', daemon: { autoResumeMax: 0 } });
    }
    const absent = await adapterFor(() => resolved()).readMergePolicy();
    expect(absent.outcome === 'known' && 'autoResumeMax' in absent.daemon).toBe(false);
  });

  it('accepts an optional settle mode and reads an unusable one as off', async () => {
    const daemon = { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'shadow' };
    const live = await adapterFor(() => resolved({ daemon: { ...daemon, settleMergeQueue: 'live' } })).readMergePolicy();
    expect(live).toMatchObject({ outcome: 'known', daemon: { settleMergeQueue: 'live' } });
    for (const bad of ['off', 'shadow', 'LIVE', '', null, true, 1, {}, []]) {
      const answer = await adapterFor(() => resolved({ daemon: { ...daemon, settleMergeQueue: bad } })).readMergePolicy();
      expect(answer.outcome).toBe('known');
      if (answer.outcome === 'known') {
        expect(Object.hasOwn(answer.daemon, 'settleMergeQueue')).toBe(false);
      }
    }
    const absent = await adapterFor(() => resolved()).readMergePolicy();
    expect(absent.outcome === 'known' && 'settleMergeQueue' in absent.daemon).toBe(false);
    expect(
      await adapterFor(() => resolved({ daemon: { ...daemon, settleMergeQueue: 'live', unexpected: true } })).readMergePolicy(),
    ).toEqual(installationInvalid);
  });

  it('readMergePolicy answers known with zero repositories when none is configured', async () => {
    const answer = await adapterFor(() => resolved({ repositories: [] })).readMergePolicy();
    expect(answer).toMatchObject({ outcome: 'known', repositories: [] });
  });

  it('readMergePolicy hands back frozen copies, never the source objects', async () => {
    const source = resolved();
    const answer = await adapterFor(() => source).readMergePolicy();
    if (answer.outcome !== 'known' || source.outcome !== 'resolved') {
      throw new Error('expected a known answer');
    }
    expect(answer.repositories).not.toBe(source.repositories);
    expect(answer.repositories[0]).not.toBe(source.repositories[0]);
    expect(answer.repositories[0].requiredContexts).not.toBe(source.repositories[0].requiredContexts);
    expect(answer.daemon).not.toBe(source.daemon);
    expect(Object.isFrozen(answer)).toBe(true);
    expect(Object.isFrozen(answer.repositories)).toBe(true);
    expect(Object.isFrozen(answer.repositories[0])).toBe(true);
    expect(Object.isFrozen(answer.repositories[0].requiredContexts)).toBe(true);
    expect(Object.isFrozen(answer.repositories[0].veto)).toBe(true);
    expect(Object.isFrozen(answer.daemon)).toBe(true);
    (source.repositories as MergePolicyRepository[])[0] = repository({ projectId: 'changed' });
    expect(answer.repositories[0].projectId).toBe('project-a');
  });

  it('readMergePolicy answers unknown when the installation read throws', async () => {
    const rejecting = new MergePolicyAdapter({
      readInstallation: () => Promise.reject(new Error('boom')),
    });
    expect(await rejecting.readMergePolicy()).toEqual({
      outcome: 'unknown',
      reason: 'installation-unreadable',
    });
    const throwing = new MergePolicyAdapter({
      readInstallation: () => {
        throw new Error('boom');
      },
    });
    expect(await throwing.readMergePolicy()).toEqual({
      outcome: 'unknown',
      reason: 'installation-unreadable',
    });
  });

  it('readMergePolicy answers unknown when the section is invalid', async () => {
    const answer = await adapterFor(() => ({
      outcome: 'invalid',
      reason: 'policy-merge-invalid',
    })).readMergePolicy();
    expect(answer).toEqual({ outcome: 'unknown', reason: 'policy-invalid' });
  });

  it('readMergePolicy answers unknown for a null or non-object source', async () => {
    for (const source of [null, undefined, 'resolved', 7, true, [], [resolved()], { outcome: 'other' }, {}]) {
      expect([source, await adapterFor(() => source).readMergePolicy()]).toEqual([
        source,
        installationInvalid,
      ]);
    }
  });

  it('readMergePolicy answers unknown for a source whose getter throws', async () => {
    const outcomeGetter = {};
    throwingGetter(outcomeGetter, 'outcome');
    expect(await adapterFor(() => outcomeGetter).readMergePolicy()).toEqual(installationInvalid);

    for (const key of ['policyRevision', 'repositories', 'daemon']) {
      const source = resolved();
      Object.defineProperty(source, key, {
        enumerable: true,
        get: () => {
          throw new Error('getter ran');
        },
      });
      expect([key, await adapterFor(() => source).readMergePolicy()]).toEqual([key, installationInvalid]);
    }

    const entry = repository();
    throwingGetter(entry, 'maxAttempts');
    expect(await adapterFor(() => resolved({ repositories: [entry] })).readMergePolicy()).toEqual(
      installationInvalid,
    );

    const veto = { mode: 'off', holdConfidence: 0.8 };
    throwingGetter(veto, 'mode');
    expect(
      await adapterFor(() => resolved({ repositories: [repository({ veto })] })).readMergePolicy(),
    ).toEqual(installationInvalid);

    const contexts = ['gate'];
    throwingGetter(contexts, '0');
    expect(
      await adapterFor(() => resolved({ repositories: [repository({ requiredContexts: contexts })] })).readMergePolicy(),
    ).toEqual(installationInvalid);

    const daemon = { intervalSeconds: 60, budgetSeconds: 45, chainRefresh: 'shadow' };
    throwingGetter(daemon, 'settleSeconds');
    expect(await adapterFor(() => resolved({ daemon })).readMergePolicy()).toEqual(installationInvalid);

    const proxy = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('trap ran');
        },
      },
    );
    expect(await adapterFor(() => proxy).readMergePolicy()).toEqual(installationInvalid);
  });

  it('readMergePolicy answers unknown for a sparse repositories array', async () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [repository(), , repository({ repo: 'other', repositoryKey: 'acme/other' })];
    expect(await adapterFor(() => resolved({ repositories: sparse })).readMergePolicy()).toEqual(
      installationInvalid,
    );
    const holes = new Array<MergePolicyRepository>(1);
    expect(await adapterFor(() => resolved({ repositories: holes })).readMergePolicy()).toEqual(
      installationInvalid,
    );
    // eslint-disable-next-line no-sparse-arrays
    const sparseContexts = ['gate', , 'premerge'];
    expect(
      await adapterFor(() => resolved({ repositories: [repository({ requiredContexts: sparseContexts })] })).readMergePolicy(),
    ).toEqual(installationInvalid);
  });

  it('readMergePolicy answers unknown when a custom iterator on requiredContexts hides a malformed slot', async () => {
    const contexts = new Array<string>(1);
    contexts[0] = 42 as unknown as string;
    Object.defineProperty(contexts, Symbol.iterator, {
      value: function* () {
        yield 'gate';
      },
    });
    expect(
      await adapterFor(() => resolved({ repositories: [repository({ requiredContexts: contexts })] })).readMergePolicy(),
    ).toEqual(installationInvalid);
  });

  it('readMergePolicy answers unknown when a custom iterator on repositories hides a malformed slot', async () => {
    const sources = new Array<MergePolicyRepository>(1);
    sources[0] = { owner: 123 } as unknown as MergePolicyRepository;
    Object.defineProperty(sources, Symbol.iterator, {
      value: function* () {
        yield repository();
      },
    });
    expect(await adapterFor(() => resolved({ repositories: sources })).readMergePolicy()).toEqual(
      installationInvalid,
    );
  });

  it('readMergePolicy never runs the iterator of requiredContexts or repositories', async () => {
    let contextIteratorRan = 0;
    const contexts = ['gate', 'premerge'];
    Object.defineProperty(contexts, Symbol.iterator, {
      value: function* () {
        contextIteratorRan += 1;
        yield 'gate';
      },
    });
    let repositoriesIteratorRan = 0;
    const sources = [repository({ requiredContexts: contexts })];
    Object.defineProperty(sources, Symbol.iterator, {
      value: function* () {
        repositoriesIteratorRan += 1;
        yield repository();
      },
    });
    const answer = await adapterFor(() => resolved({ repositories: sources })).readMergePolicy();
    expect(answer).toMatchObject({ outcome: 'known' });
    expect(contextIteratorRan).toBe(0);
    expect(repositoriesIteratorRan).toBe(0);
  });

  it('readMergePolicy answers unknown for an unknown veto mode', async () => {
    for (const veto of [
      { mode: 'sometimes', holdConfidence: 0.8 },
      { mode: 'off', holdConfidence: 1.5 },
      { mode: 'off', holdConfidence: -0.1 },
      { mode: 'off', holdConfidence: Number.NaN },
      { mode: 'off', holdConfidence: '0.8' },
      { mode: 'off' },
      null,
      'off',
    ]) {
      const answer = await adapterFor(() => resolved({ repositories: [repository({ veto })] })).readMergePolicy();
      expect([veto, answer]).toEqual([veto, installationInvalid]);
    }
  });

  it('readMergePolicy answers unknown for a malformed policy revision', async () => {
    for (const policyRevision of ['', 'ABCDEF012345', 'abcdef01234', 'abcdef0123456', 'abcdef01234g', 12, null, undefined]) {
      const answer = await adapterFor(() => resolved({ policyRevision })).readMergePolicy();
      expect([policyRevision, answer]).toEqual([policyRevision, installationInvalid]);
    }
  });

  it('readMergePolicy answers unknown for a malformed repository or daemon block', async () => {
    const badRepositories: readonly Record<string, unknown>[] = [
      { owner: 1 },
      { repo: '' },
      { repositoryKey: null },
      { projectId: undefined },
      { shadow: 'true' },
      { unattended: 0 },
      { updateBranch: undefined },
      { macosProcedure: undefined },
      { macosProcedure: 5 },
      { maxAttempts: 0 },
      { maxAttempts: 2.5 },
      { maxAttempts: Number.NaN },
      { checksGraceMinutes: '30' },
      { requiredContexts: 'gate' },
      { requiredContexts: ['gate', 3] },
      { requiredContexts: ['c'.repeat(65)] },
      { requiredContexts: Array.from({ length: 17 }, (_, index) => `c${index}`) },
    ];
    for (const overrides of badRepositories) {
      const answer = await adapterFor(() => resolved({ repositories: [repository(overrides)] })).readMergePolicy();
      expect([overrides, answer]).toEqual([overrides, installationInvalid]);
    }
    expect(await adapterFor(() => resolved({ repositories: [null] })).readMergePolicy()).toEqual(installationInvalid);
    expect(await adapterFor(() => resolved({ repositories: 'none' })).readMergePolicy()).toEqual(installationInvalid);

    const badDaemons: readonly unknown[] = [
      null,
      [],
      {},
      { intervalSeconds: 0, budgetSeconds: 45, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 0, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: -1 },
      { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: Number.POSITIVE_INFINITY },
      { intervalSeconds: '60', budgetSeconds: 45, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: Number.NaN, settleSeconds: 20 },
    ];
    for (const daemon of badDaemons) {
      expect([daemon, await adapterFor(() => resolved({ daemon })).readMergePolicy()]).toEqual([
        daemon,
        installationInvalid,
      ]);
    }
  });

  it('readMergePolicy answers unknown for a repository value outside the contract bounds', async () => {
    const outOfBounds: readonly Record<string, unknown>[] = [
      { maxAttempts: 0 },
      { maxAttempts: 33 },
      { maxAttempts: 1.5 },
      { checksGraceMinutes: 0 },
      { checksGraceMinutes: 1441 },
      { checksGraceMinutes: 2.5 },
      { projectId: ' ' },
      { projectId: 'p'.repeat(129) },
      { macosProcedure: ' ' },
      { macosProcedure: 'm'.repeat(201) },
      { owner: 'own er', repositoryKey: 'own er/widgets' },
      { owner: 'o'.repeat(101), repositoryKey: `${'o'.repeat(101)}/widgets` },
      { repo: 'a/b', repositoryKey: 'acme/a/b' },
      { requiredContexts: [] },
      { requiredContexts: ['gate', 'gate'] },
      { requiredContexts: ['gate', ' '] },
      { requiredContexts: ['c'.repeat(65)] },
      { requiredContexts: Array.from({ length: 17 }, (_, index) => `ctx-${index}`) },
    ];
    for (const override of outOfBounds) {
      const answer = await adapterFor(() =>
        resolved({ repositories: [repository(override)] }),
      ).readMergePolicy();
      expect([override, answer]).toEqual([override, installationInvalid]);
    }
  });

  it('readMergePolicy accepts a repository value exactly on the contract bounds', async () => {
    const answer = await adapterFor(() =>
      resolved({
        repositories: [repository({ maxAttempts: 32, checksGraceMinutes: 1440 })],
        daemon: { intervalSeconds: 10, budgetSeconds: 5, settleSeconds: 600, chainRefresh: 'shadow' },
      }),
    ).readMergePolicy();
    expect(answer.outcome).toBe('known');
    const lower = await adapterFor(() =>
      resolved({
        repositories: [repository({ maxAttempts: 1, checksGraceMinutes: 1 })],
        daemon: { intervalSeconds: 3600, budgetSeconds: 600, settleSeconds: 0, chainRefresh: 'shadow' },
      }),
    ).readMergePolicy();
    expect(lower.outcome).toBe('known');
  });

  it('readMergePolicy accepts the resolved shadow, invalid and off chain-refresh modes and refuses any other value', async () => {
    for (const mode of ['shadow', 'invalid', 'off']) {
      const answer = await adapterFor(() =>
        resolved({ daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: mode } }),
      ).readMergePolicy();
      expect([mode, answer.outcome]).toEqual([mode, 'known']);
      expect(answer).toMatchObject({ outcome: 'known', daemon: { chainRefresh: mode } });
    }
    for (const mode of ['live', 'SHADOW', 'OFF', 1, null]) {
      const answer = await adapterFor(() =>
        resolved({ daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: mode } }),
      ).readMergePolicy();
      expect([mode, answer]).toEqual([mode, installationInvalid]);
    }
  });

  it('readMergePolicy answers unknown for daemon settings outside the contract bounds', async () => {
    const outOfBounds: readonly Record<string, unknown>[] = [
      { intervalSeconds: 10, budgetSeconds: 600, settleSeconds: 20 },
      { intervalSeconds: 9, budgetSeconds: 5, settleSeconds: 20 },
      { intervalSeconds: 3601, budgetSeconds: 45, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 4, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 601, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 60, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: -1 },
      { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 601 },
      { intervalSeconds: 60.5, budgetSeconds: 45, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 45.5, settleSeconds: 20 },
      { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 2.5 },
    ];
    for (const daemon of outOfBounds) {
      const answer = await adapterFor(() => resolved({ daemon })).readMergePolicy();
      expect([daemon, answer]).toEqual([daemon, installationInvalid]);
    }
  });

  it('readMergePolicy never echoes a path or a file name', async () => {
    const thrown = new Error('ENOENT: no such file /home/operator/.config/fleet/installation.json');
    const answers = [
      await adapterFor(() => {
        throw thrown;
      }).readMergePolicy(),
      await adapterFor(() => ({
        outcome: 'invalid',
        reason: 'cannot parse /etc/fleet/installation.json',
      })).readMergePolicy(),
      await adapterFor(() => null).readMergePolicy(),
      await adapterFor(() => resolved({ policyRevision: '/etc/fleet/installation.json' })).readMergePolicy(),
    ];
    for (const answer of answers) {
      expect(answer.outcome).toBe('unknown');
      if (answer.outcome !== 'unknown') {
        continue;
      }
      expect(['installation-unreadable', 'policy-invalid', 'installation-invalid']).toContain(answer.reason);
      const text = JSON.stringify(answer);
      expect(text).not.toMatch(/\/(home|etc|srv|tmp|var|usr)\//);
      expect(text).not.toContain('installation.json');
      expect(text).not.toContain('ENOENT');
      expect(text).not.toContain(thrown.message);
      expect(Object.keys(answer).sort()).toEqual(['outcome', 'reason']);
    }
  });

  it('readMergePolicy reads the installation on every call', async () => {
    let reads = 0;
    const adapter = new MergePolicyAdapter({
      readInstallation: async () => {
        reads += 1;
        return reads === 1
          ? resolved()
          : resolved({ policyRevision: '0123456789ab', repositories: [repository({ projectId: 'project-b' })] });
      },
    });
    const first = await adapter.readMergePolicy();
    expect(reads).toBe(1);
    const second = await adapter.readMergePolicy();
    expect(reads).toBe(2);
    expect(first).toMatchObject({ outcome: 'known', policyRevision: 'abcdef012345' });
    expect(second).toMatchObject({
      outcome: 'known',
      policyRevision: '0123456789ab',
      repositories: [{ projectId: 'project-b' }],
    });
  });

  it('readMergePolicy follows the installation from known to unknown and back without caching', async () => {
    const reads: (() => unknown)[] = [
      () => resolved(),
      () => {
        throw new Error('gone');
      },
      () => resolved(),
    ];
    const adapter = new MergePolicyAdapter({
      readInstallation: async () => {
        const next = reads.shift();
        if (next === undefined) {
          throw new Error('unexpected read');
        }
        return next() as MergePolicySource;
      },
    });
    expect((await adapter.readMergePolicy()).outcome).toBe('known');
    expect(await adapter.readMergePolicy()).toEqual({ outcome: 'unknown', reason: 'installation-unreadable' });
    expect((await adapter.readMergePolicy()).outcome).toBe('known');
  });

  it('readMergePolicy refuses a repository list beyond the bound', async () => {
    const many = (count: number): MergePolicyRepository[] =>
      Array.from({ length: count }, (_, index) =>
        repository({ repo: `repo-${index}`, repositoryKey: `acme/repo-${index}` }),
      );
    expect(await adapterFor(() => resolved({ repositories: many(257) })).readMergePolicy()).toEqual(
      installationInvalid,
    );
    const atBound = await adapterFor(() => resolved({ repositories: many(256) })).readMergePolicy();
    expect(atBound).toMatchObject({ outcome: 'known' });
    if (atBound.outcome === 'known') {
      expect(atBound.repositories).toHaveLength(256);
    }
  });

  it('readMergePolicy refuses extra fields in repository, veto or daemon objects', async () => {
    const extraRepository = repository({ unexpected: true });
    expect(await adapterFor(() => resolved({ repositories: [extraRepository] })).readMergePolicy()).toEqual(
      installationInvalid,
    );
    const extraVeto = { mode: 'off', holdConfidence: 0.8, unexpected: true };
    expect(
      await adapterFor(() => resolved({ repositories: [repository({ veto: extraVeto })] })).readMergePolicy(),
    ).toEqual(installationInvalid);
    const extraDaemon = { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, unexpected: true };
    expect(await adapterFor(() => resolved({ daemon: extraDaemon })).readMergePolicy()).toEqual(
      installationInvalid,
    );
    const symbolRepository = repository();
    (symbolRepository as unknown as Record<PropertyKey, unknown>)[Symbol('extra')] = true;
    expect(await adapterFor(() => resolved({ repositories: [symbolRepository] })).readMergePolicy()).toEqual(
      installationInvalid,
    );
  });

  it('readMergePolicy refuses a repositoryKey that does not match owner/repo', async () => {
    for (const repositoryKey of ['acme/other', 'acme/widgets/', '/acme/widgets', 'acme', 'ACME/widgets']) {
      const answer = await adapterFor(() =>
        resolved({ repositories: [repository({ repositoryKey })] }),
      ).readMergePolicy();
      expect([repositoryKey, answer]).toEqual([repositoryKey, installationInvalid]);
    }
  });

  describe('requiredContextApps', () => {
    const baseRepo = repository({ requiredContexts: ['gate', 'build', 'premerge'] });

    it('forwards requiredContextApps when valid and present', async () => {
      const answer = await adapterFor(() =>
        resolved({
          repositories: [
            repository({
              requiredContexts: ['gate', 'build', 'premerge'],
              requiredContextApps: { gate: 'github-actions', build: 'app-b' },
            }),
          ],
        }),
      ).readMergePolicy();
      expect(answer.outcome).toBe('known');
      if (answer.outcome === 'known') {
        expect(answer.repositories[0].requiredContextApps).toEqual({
          gate: 'github-actions',
          build: 'app-b',
        });
      }
    });

    it('omits requiredContextApps when absent (absent-preserving)', async () => {
      const answer = await adapterFor(() =>
        resolved({ repositories: [baseRepo] }),
      ).readMergePolicy();
      expect(answer.outcome).toBe('known');
      if (answer.outcome === 'known') {
        expect(Object.hasOwn(answer.repositories[0], 'requiredContextApps')).toBe(false);
      }
    });

    it('refuses installation-invalid when requiredContextApps is an empty object', async () => {
      const answer = await adapterFor(() =>
        resolved({
          repositories: [repository({ requiredContexts: ['gate'], requiredContextApps: {} })],
        }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps is null', async () => {
      const answer = await adapterFor(() =>
        resolved({
          repositories: [repository({ requiredContexts: ['gate'], requiredContextApps: null })],
        }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps is an array', async () => {
      const answer = await adapterFor(() =>
        resolved({
          repositories: [repository({ requiredContexts: ['gate'], requiredContextApps: ['github-actions'] })],
        }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps is an array-like object', async () => {
      for (const arrayLike of [
        { 0: 'github-actions', length: 1 },
        { length: 1, gate: 'github-actions' },
        { 0: 'github-actions', length: 'github-actions' },
      ]) {
        const answer = await adapterFor(() =>
          resolved({
            repositories: [repository({ requiredContexts: ['gate'], requiredContextApps: arrayLike })],
          }),
        ).readMergePolicy();
        expect([arrayLike, answer]).toEqual([arrayLike, installationInvalid]);
      }
    });

    it('refuses installation-invalid when requiredContextApps is a getter, and never runs it', async () => {
      const get = vi.fn(() => ({ gate: 'github-actions' }));
      const entry = repository({ requiredContexts: ['gate'] });
      Object.defineProperty(entry, 'requiredContextApps', { enumerable: true, get });
      const answer = await adapterFor(() => resolved({ repositories: [entry] })).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
      expect(get).not.toHaveBeenCalled();
    });

    it('refuses installation-invalid when requiredContextApps is an own property with the value undefined', async () => {
      const entry = repository({ requiredContexts: ['gate'], requiredContextApps: undefined });
      expect(Object.hasOwn(entry, 'requiredContextApps')).toBe(true);
      const answer = await adapterFor(() => resolved({ repositories: [entry] })).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it.each([
      ['a getter', { enumerable: true, get: () => 'github-actions' }],
      ['a hidden value', { enumerable: false, value: 'github-actions' }],
    ])('refuses installation-invalid when an entry of requiredContextApps is %s', async (_name, descriptor) => {
      const requiredContextApps = Object.defineProperty({}, 'gate', descriptor);
      const answer = await adapterFor(() =>
        resolved({ repositories: [repository({ requiredContexts: ['gate'], requiredContextApps })] }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps has a reserved own key', async () => {
      for (const reserved of ['__proto__', 'constructor', 'prototype']) {
        const apps: Record<string, string> = { gate: 'github-actions' };
        Object.defineProperty(apps, reserved, {
          value: 'github-actions',
          enumerable: true,
          writable: true,
          configurable: true,
        });
        expect(Object.hasOwn(apps, reserved)).toBe(true);
        const answer = await adapterFor(() =>
          resolved({
            repositories: [
              repository({ requiredContexts: ['gate', reserved], requiredContextApps: apps }),
            ],
          }),
        ).readMergePolicy();
        expect([reserved, answer]).toEqual([reserved, installationInvalid]);
      }
    });

    it('refuses installation-invalid when requiredContextApps has a symbol key', async () => {
      const requiredContextApps = { gate: 'github-actions', [Symbol('app')]: 'github-actions' };
      const answer = await adapterFor(() =>
        resolved({ repositories: [repository({ requiredContexts: ['gate'], requiredContextApps })] }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps has more entries than the 16 allowed checks', async () => {
      const names = Array.from({ length: 17 }, (_, i) => `ctx${i}`);
      const answer = await adapterFor(() =>
        resolved({
          repositories: [
            repository({
              requiredContexts: names.slice(0, 16),
              requiredContextApps: Object.fromEntries(names.map((name) => [name, 'github-actions'])),
            }),
          ],
        }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps names a context not in requiredContexts', async () => {
      const answer = await adapterFor(() =>
        resolved({
          repositories: [repository({ requiredContexts: ['gate'], requiredContextApps: { build: 'github-actions' } })],
        }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps names premerge', async () => {
      const answer = await adapterFor(() =>
        resolved({
          repositories: [repository({ requiredContexts: ['gate', 'premerge'], requiredContextApps: { premerge: 'github-actions' } })],
        }),
      ).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('refuses installation-invalid when requiredContextApps has an invalid app slug', async () => {
      for (const app of ['GitHub-Actions', 'github actions', 'github@actions', 'a'.repeat(101), 'constructor']) {
        const answer = await adapterFor(() =>
          resolved({
            repositories: [repository({ requiredContexts: ['gate'], requiredContextApps: { gate: app } })],
          }),
        ).readMergePolicy();
        expect([app, answer]).toEqual([app, installationInvalid]);
      }
    });

    it('refuses installation-invalid when requiredContextApps app slug is a reserved name', async () => {
      for (const app of ['__proto__', 'constructor', 'prototype']) {
        const answer = await adapterFor(() =>
          resolved({
            repositories: [repository({ requiredContexts: ['gate'], requiredContextApps: { gate: app } })],
          }),
        ).readMergePolicy();
        expect([app, answer]).toEqual([app, installationInvalid]);
      }
    });

    it('refuses installation-invalid when requiredContextApps has a non-plain object (prototype)', async () => {
      const entry = repository({ requiredContexts: ['gate'], requiredContextApps: { gate: 'github-actions' } });
      Object.setPrototypeOf(entry.requiredContextApps, null);
      const answer = await adapterFor(() => resolved({ repositories: [entry] })).readMergePolicy();
      expect(answer).toEqual(installationInvalid);
    });

    it('accepts requiredContextApps at the maximum bound of 16 entries', async () => {
      const sixteen = Object.fromEntries(
        Array.from({ length: 16 }, (_, i) => [`ctx${i}`, 'github-actions']),
      );
      const answer = await adapterFor(() =>
        resolved({
          repositories: [repository({ requiredContexts: Object.keys(sixteen), requiredContextApps: sixteen })],
        }),
      ).readMergePolicy();
      expect(answer.outcome).toBe('known');
    });
  });
});
