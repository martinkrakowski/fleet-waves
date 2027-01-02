import { describe, expect, it } from 'vitest';

import type { MergePolicyRepository, MergePolicySource } from '../../../application/ports/out/MergePolicyPort.out-port.js';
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
    veto: { mode: 'off', holdConfidence: 0.8 },
    ...overrides,
  } as MergePolicyRepository;
}

function source(repo: MergePolicyRepository): MergePolicySource {
  return {
    outcome: 'resolved',
    policyRevision: 'abcdef012345',
    repositories: [repo],
    daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'shadow' },
  } as MergePolicySource;
}

async function read(repo: MergePolicyRepository) {
  return new MergePolicyAdapter({ readInstallation: async () => source(repo) }).readMergePolicy();
}

const UNKNOWN_INSTALLATION_INVALID = { outcome: 'unknown', reason: 'installation-invalid' } as const;

function knownWith(mergeRules: Record<string, unknown>): Record<string, unknown> {
  return {
    outcome: 'known',
    policyRevision: 'abcdef012345',
    repositories: [
      {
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
        veto: { mode: 'off', holdConfidence: 0.8 },
        premergePosterLogin: null,
        mergeRules,
      },
    ],
    daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'shadow' },
  };
}

describe('MergePolicyAdapter mergeRules', () => {
  it('answers without the property when the source has none', async () => {
    const answer = await read(repository());
    expect(answer.outcome).toBe('known');
    if (answer.outcome !== 'known') {
      throw new Error('expected known');
    }
    expect(Object.hasOwn(answer.repositories[0], 'mergeRules')).toBe(false);
  });

  it('hands on the written rules and adds no others', async () => {
    const written = { size: 'shadow', checks: 'enforce' };
    const repo = repository({ mergeRules: written });
    const answer = await read(repo);
    expect(answer).toEqual(knownWith({ size: 'shadow', checks: 'enforce' }));
    if (answer.outcome !== 'known') {
      throw new Error('expected known');
    }
    expect(answer.repositories[0].mergeRules).not.toBe(written);
    expect(Object.isFrozen(answer.repositories[0].mergeRules)).toBe(true);
    expect(Object.isFrozen(written)).toBe(false);

    const names = ['identity', 'size', 'description', 'docs', 'base-overlap', 'checks'] as const;
    const modes = ['off', 'shadow', 'enforce'] as const;
    for (const name of names) {
      for (const mode of modes) {
        const one = await read(repository({ mergeRules: { [name]: mode } }));
        expect(one.outcome).toBe('known');
        if (one.outcome === 'known') {
          expect(one.repositories[0].mergeRules).toEqual({ [name]: mode });
        }
      }
    }

    const withBoth = await read(
      repository({ landAdoption: 'shadow', premergePosterLogin: 'fleet-bot', mergeRules: { size: 'shadow' } }),
    );
    expect(withBoth.outcome).toBe('known');

    const withExtra = await read(
      repository({ landAdoption: 'shadow', premergePosterLogin: 'fleet-bot', mergeRules: { size: 'shadow' }, surprise: 1 }),
    );
    expect(withExtra).toEqual(UNKNOWN_INSTALLATION_INVALID);
  });

  it('is unknown for a rule or mode it does not know', async () => {
    // Prove acceptance of a known name and mode first: refusing every `mergeRules` key would
    // satisfy the refusals below without ever reading the setting.
    const accepted = await read(repository({ mergeRules: { size: 'enforce', checks: 'shadow' } }));
    expect(accepted).toEqual(knownWith({ size: 'enforce', checks: 'shadow' }));

    const badNames = ['strange', Symbol('size'), '__proto__', 'constructor', 'prototype'] as const;
    for (const name of badNames) {
      if (name === '__proto__') {
        // through JSON.parse as the brief specifies
        const raw = JSON.parse('{"mergeRules":{"__proto__":"off"}}') as Record<string, unknown>;
        const answer = await read(repository(raw as unknown as Record<string, unknown>));
        expect(answer).toEqual(UNKNOWN_INSTALLATION_INVALID);
      } else if (typeof name === 'symbol') {
        const rules: Record<string | symbol, unknown> = { [name]: 'off' };
        const answer = await read(repository({ mergeRules: rules }));
        expect(answer).toEqual(UNKNOWN_INSTALLATION_INVALID);
      } else {
        const answer = await read(repository({ mergeRules: { [name]: 'off' } }));
        expect(answer).toEqual(UNKNOWN_INSTALLATION_INVALID);
      }
    }

    const badModes = ['live', 1, null, undefined] as const;
    for (const mode of badModes) {
      const answer = await read(repository({ mergeRules: { size: mode } }));
      expect(answer).toEqual(UNKNOWN_INSTALLATION_INVALID);
    }
  });

  it('is unknown for a setting that is not a plain object', async () => {
    const values = [null, undefined, 'text', 7, [], ['size'], { length: 1e9 }, new Map([['size', 'off']])] as const;
    for (const value of values) {
      const answer = await read(repository({ mergeRules: value }));
      expect(answer).toEqual(UNKNOWN_INSTALLATION_INVALID);
    }
  });

  it('is unknown for one bad rule among good ones', async () => {
    const good = await read(repository({ mergeRules: { size: 'shadow', checks: 'enforce' } }));
    expect(good).toEqual(knownWith({ size: 'shadow', checks: 'enforce' }));
    const answer = await read(repository({ mergeRules: { size: 'shadow', checks: 'maybe' } }));
    expect(answer).toEqual(UNKNOWN_INSTALLATION_INVALID);
  });

  it('reads the setting anew on every call', async () => {
    let mode: 'shadow' | 'enforce' = 'shadow';
    const adapter = new MergePolicyAdapter({
      readInstallation: async () => source(repository({ mergeRules: { size: mode } })),
    });
    const first = await adapter.readMergePolicy();
    mode = 'enforce';
    const second = await adapter.readMergePolicy();
    expect(first).toEqual(knownWith({ size: 'shadow' }));
    expect(second).toEqual(knownWith({ size: 'enforce' }));
  });

  it('hands on an empty setting', async () => {
    const answer = await read(repository({ mergeRules: {} }));
    expect(answer).toEqual(knownWith({}));
  });

  it('hands on only the written rules, leaving an omitted rule without an implicit mode', async () => {
    const answer = await read(repository({ mergeRules: { size: 'enforce' } }));
    expect(answer).toEqual(knownWith({ size: 'enforce' }));
    if (answer.outcome !== 'known') {
      throw new Error('expected known');
    }
    // The permissive `off` default of an omitted rule is left visible as absence, not filled
    // in silently; a future consumer must choose its own default deliberately.
    expect(Object.hasOwn(answer.repositories[0].mergeRules ?? {}, 'checks')).toBe(false);
  });

  it('never runs a getter of the setting', async () => {
    const accepted = await read(repository({ mergeRules: { size: 'shadow' } }));
    expect(accepted).toEqual(knownWith({ size: 'shadow' }));

    let sizeGets = 0;
    const rules: Record<string, unknown> = {};
    Object.defineProperty(rules, 'size', {
      enumerable: true,
      get: () => {
        sizeGets += 1;
        return 'shadow';
      },
    });
    const byRule = await read(repository({ mergeRules: rules }));
    expect(byRule).toEqual(UNKNOWN_INSTALLATION_INVALID);
    expect(sizeGets).toBe(0);

    let keyGets = 0;
    const repo = repository();
    Object.defineProperty(repo, 'mergeRules', {
      enumerable: true,
      get: () => {
        keyGets += 1;
        return { size: 'shadow' };
      },
    });
    const byKey = await read(repo);
    expect(byKey).toEqual(UNKNOWN_INSTALLATION_INVALID);
    expect(keyGets).toBe(0);
  });

  it('is unknown for a proxy, whose own keys it can hide', async () => {
    // A Proxy's own-key report is a trap: over `{surprise:'off'}` it can report no own keys at
    // all, and over `{size:'off', surprise:'off'}` it can report only `size`. A rule hidden that
    // way would read as absent, and an absent rule reads as off, so the whole policy is refused
    // instead of answering a policy that never carried the hidden rule.
    const hiding = new Proxy({ surprise: 'off' }, { ownKeys: () => [] });
    expect(await read(repository({ mergeRules: hiding }))).toEqual(UNKNOWN_INSTALLATION_INVALID);

    const partial = new Proxy({ size: 'off', surprise: 'off' }, { ownKeys: () => ['size'] });
    expect(await read(repository({ mergeRules: partial }))).toEqual(UNKNOWN_INSTALLATION_INVALID);

    // A Proxy without traps reports plain data and is refused all the same: no reflection channel
    // tells it apart from one that hides a key, so its data cannot be trusted to be all of it.
    const plain = new Proxy({ size: 'off' }, {});
    expect(await read(repository({ mergeRules: plain }))).toEqual(UNKNOWN_INSTALLATION_INVALID);

    // The repository record may be a Proxy too: it can hide an extra own key from the key check
    // that refuses every field the adapter does not know.
    const record = repository({ surprise: 1 });
    const hidingRecord = new Proxy(record, {
      ownKeys: () => Object.keys(record).filter((key) => key !== 'surprise'),
    });
    expect(await read(hidingRecord)).toEqual(UNKNOWN_INSTALLATION_INVALID);
  });

  it('never runs a trap of a proxy', async () => {
    // The Proxy is refused before any trap of it runs, so a throwing trap never runs either.
    let trapRuns = 0;
    const throwing = new Proxy(
      { size: 'off' },
      {
        getPrototypeOf() {
          trapRuns += 1;
          throw new Error('trap');
        },
      },
    );
    expect(await read(repository({ mergeRules: throwing }))).toEqual(UNKNOWN_INSTALLATION_INVALID);
    expect(trapRuns).toBe(0);
  });
});
