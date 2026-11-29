import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { OrganizationRecord } from '../../../domain/entities/Organization.js';
import type {
  OrganizationRepositoryPort,
  StoredOrganization,
} from '../../ports/out/OrganizationRepositoryPort.out-port.js';
import {
  DEFAULT_OPERATOR_ACCESS_TTL_MS,
  GrantOperatorAccessUseCase,
} from '../GrantOperatorAccessUseCase.use-case.js';

const NOW = '2026-03-01T10:00:00.000Z';

function org(overrides: Partial<OrganizationRecord> = {}): OrganizationRecord {
  return {
    organizationId: 'acme',
    displayName: 'Acme',
    status: 'active',
    createdAtIso: '2026-01-01T00:00:00.000Z',
    retiredAtIso: null,
    ...overrides,
  };
}

type Finder = (id: string) => Promise<StoredOrganization | null>;

function repoWith(find: Finder): { repo: OrganizationRepositoryPort; calls: string[] } {
  const calls: string[] = [];
  const repo = {
    findOrganization: async (id: string) => {
      calls.push(id);
      return find(id);
    },
  } as unknown as OrganizationRepositoryPort;
  return { repo, calls };
}

function activeRepo() {
  return repoWith(async () => ({ record: org(), revision: 0 }));
}

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requester: {
      actor: 'operator-1',
      kind: 'operator',
      organizationId: 'default',
      scopes: ['read', 'orchestrate'],
    },
    organizationId: 'acme',
    reason: 'investigate a stuck run',
    nowIso: NOW,
    ...overrides,
  };
}

function withoutKey(key: string): Record<string, unknown> {
  const copy = validInput();
  delete copy[key];
  return copy;
}

function withRequester(overrides: Record<string, unknown>): Record<string, unknown> {
  return validInput({ requester: { ...(validInput().requester as object), ...overrides } });
}

async function run(input: unknown, repo = activeRepo().repo, detector: unknown = types.isProxy) {
  return new GrantOperatorAccessUseCase(
    repo,
    detector as (value: unknown) => boolean,
  ).execute(input);
}

function expectRefusal(result: Awaited<ReturnType<typeof run>>, reason: string) {
  expect(result.outcome).toBe('refused');
  if (result.outcome !== 'refused') {
    return;
  }
  expect(result.reason).toBe(reason);
  expect(result.auditRow.decision).toBe('refused');
  expect(result.auditRow.reason).toBe(reason);
}

function throwingGetter(target: object, key: string, counter: { n: number }): object {
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      counter.n += 1;
      throw new Error('getter must not run');
    },
  });
  return target;
}

function trapProxy(target: object, counter: { n: number }): object {
  const trap = () => {
    counter.n += 1;
    throw new Error('trap must not run');
  };
  return new Proxy(target, {
    get: trap,
    has: trap,
    ownKeys: trap,
    getOwnPropertyDescriptor: trap,
    getPrototypeOf: trap,
  });
}

describe('GrantOperatorAccessUseCase', () => {
  it('grants an operator access and returns an allowed audit row for the same grant', async () => {
    const result = await run(validInput());
    expect(result.outcome).toBe('granted');
    if (result.outcome !== 'granted') {
      return;
    }
    expect(result.grant).toEqual({
      actor: 'operator-1',
      organizationId: 'acme',
      reason: 'investigate a stuck run',
      grantedAtIso: NOW,
      expiresAtIso: '2026-03-01T11:00:00.000Z',
    });
    expect(result.auditRow).toEqual({ decision: 'allowed', ...result.grant });
    expect(Object.isFrozen(result.grant)).toBe(true);
    expect(Object.isFrozen(result.auditRow)).toBe(true);
  });

  it('refuses a non-function or throwing isProxy detector with detector-threw and an audit row', async () => {
    const nonFunction = await run(validInput(), activeRepo().repo, 'nope');
    expectRefusal(nonFunction, 'detector-threw');
    const throwing = await run(validInput(), activeRepo().repo, () => {
      throw new Error('boom');
    });
    expectRefusal(throwing, 'detector-threw');
  });

  it('refuses null, undefined, primitives, arrays, array-likes, and non-plain prototypes for input with invalid-input', async () => {
    class Custom {
      requester = 1;
    }
    const arrayLike = { length: 1, 0: 'x' };
    for (const bad of [null, undefined, 1, 'x', true, [], [validInput()], arrayLike, new Custom(), new Map(), new Date(0)]) {
      expectRefusal(await run(bad), 'invalid-input');
    }
  });

  it('refuses throwing getters on input, requester, and scopes without invoking them', async () => {
    const counter = { n: 0 };
    expectRefusal(
      await run(throwingGetter(validInput(), 'reason', counter)),
      'invalid-reason',
    );
    expectRefusal(
      await run(validInput({ requester: throwingGetter({ ...(validInput().requester as object) }, 'actor', counter) })),
      'invalid-requester',
    );
    expectRefusal(
      await run(withRequester({ scopes: throwingGetter(['orchestrate'], '1', counter) })),
      'invalid-requester',
    );
    const rootGetter = throwingGetter({}, 'requester', counter);
    expectRefusal(await run(rootGetter), 'invalid-requester');
    expectRefusal(await run(throwingGetter({ ...validInput() }, 'unknown-key', counter)), 'invalid-input');
    expect(counter.n).toBe(0);
  });

  it('refuses Proxy-wrapped input, requester, or scopes via types.isProxy without running traps', async () => {
    const counter = { n: 0 };
    expectRefusal(await run(trapProxy(validInput(), counter)), 'invalid-input');
    expectRefusal(
      await run(validInput({ requester: trapProxy({ ...(validInput().requester as object) }, counter) })),
      'invalid-requester',
    );
    expectRefusal(
      await run(withRequester({ scopes: trapProxy(['orchestrate'], counter) })),
      'invalid-requester',
    );
    expect(counter.n).toBe(0);
  });

  it('refuses non-array scopes, sparse arrays with holes, non-string elements, and oversized scopes with invalid-requester', async () => {
    const sparse = ['orchestrate', 'hole', 'read'];
    delete sparse[1];
    const bad: unknown[] = [
      'orchestrate',
      { 0: 'orchestrate', length: 1 },
      sparse,
      ['orchestrate', 1],
      ['orchestrate', null],
      [''],
      new Array<string>(65).fill('read'),
      ['x'.repeat(5000)],
    ];
    for (const scopes of bad) {
      expectRefusal(await run(withRequester({ scopes })), 'invalid-requester');
    }
  });

  it('refuses prototype-polluting, symbol, non-enumerable, and extra unknown keys without echoing them', async () => {
    const polluted = JSON.parse('{"__proto__": {"x": 1}}') as object;
    const symbolKeyed = validInput();
    (symbolKeyed as Record<symbol, unknown>)[Symbol('s')] = 1;
    const hidden = validInput();
    Object.defineProperty(hidden, 'hidden-key-xyz', { value: 1, enumerable: false });
    const cases: Array<[unknown, string]> = [
      [{ ...validInput(), ...polluted, constructor: 1 }, 'invalid-input'],
      [Object.defineProperty(validInput(), '__proto__', { value: 1, enumerable: true }), 'invalid-input'],
      [validInput({ prototype: 1 }), 'invalid-input'],
      [validInput({ 'unknown-key-xyz': 1 }), 'invalid-input'],
      [symbolKeyed, 'invalid-input'],
      [hidden, 'invalid-input'],
      [withRequester({ 'unknown-key-xyz': 1 }), 'invalid-requester'],
      [withRequester({ constructor: 'x' }), 'invalid-requester'],
      [validInput({ requester: { ...(validInput().requester as object), ...JSON.parse('{"__proto__":1}') } }), 'invalid-requester'],
    ];
    for (const [input, reason] of cases) {
      const result = await run(input);
      expectRefusal(result, reason);
      expect(JSON.stringify(result)).not.toContain('xyz');
    }
  });

  it('refuses missing or malformed organizationId with invalid-organization-id before querying the repository', async () => {
    const { repo, calls } = activeRepo();
    const missing = withoutKey('organizationId');
    for (const bad of [missing, validInput({ organizationId: '' }), validInput({ organizationId: 'Acme' }), validInput({ organizationId: 'a'.repeat(64) }), validInput({ organizationId: 5 }), validInput({ organizationId: null })]) {
      expectRefusal(await run(bad, repo), 'invalid-organization-id');
    }
    expect(calls).toEqual([]);
  });

  it('refuses missing or malformed reason and nowIso with field-specific refusal reasons', async () => {
    const noReason = withoutKey('reason');
    const noNow = withoutKey('nowIso');
    for (const bad of [noReason, validInput({ reason: '' }), validInput({ reason: '   ' }), validInput({ reason: 'a\u0000b' }), validInput({ reason: 'x'.repeat(513) }), validInput({ reason: 7 })]) {
      expectRefusal(await run(bad), 'invalid-reason');
    }
    for (const bad of [noNow, validInput({ nowIso: 'yesterday' }), validInput({ nowIso: '2026-03-01T10:00:00' }), validInput({ nowIso: 3 }), validInput({ nowIso: '2026-02-30T10:00:00Z' })]) {
      expectRefusal(await run(bad), 'invalid-now-iso');
    }
  });

  it('refuses non-positive, fractional, NaN, infinite, negative-zero, and explicit-undefined ttlMs with invalid-ttl', async () => {
    for (const ttlMs of [0, -1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2, undefined, '60000', null]) {
      expectRefusal(await run(validInput({ ttlMs })), 'invalid-ttl');
    }
  });

  it('refuses org-admin, viewer, operator without orchestrate scope, and non-platform requester org with not-permitted and an audit row', async () => {
    const { repo, calls } = activeRepo();
    for (const bad of [
      withRequester({ kind: 'org-admin' }),
      withRequester({ kind: 'viewer' }),
      withRequester({ scopes: ['read'] }),
      withRequester({ scopes: [] }),
      withRequester({ organizationId: 'acme' }),
    ]) {
      const result = await run(bad, repo);
      expectRefusal(result, 'not-permitted');
      expect(result.auditRow).toMatchObject({ actor: 'operator-1', organizationId: 'acme', nowIso: NOW });
    }
    expect(calls).toEqual([]);
  });

  it('refuses an unknown organizationId with organization-not-found and an audit row', async () => {
    const { repo, calls } = repoWith(async () => null);
    const result = await run(validInput(), repo);
    expectRefusal(result, 'organization-not-found');
    expect(calls).toEqual(['acme']);
    expect(result.auditRow).toEqual({
      decision: 'refused',
      reason: 'organization-not-found',
      actor: 'operator-1',
      organizationId: 'acme',
      nowIso: NOW,
    });
  });

  it('refuses a retired organization with organization-retired and an audit row', async () => {
    const retired = repoWith(async () => ({
      record: org({ status: 'retired', retiredAtIso: '2026-02-01T00:00:00.000Z' }),
      revision: 1,
    }));
    expectRefusal(await run(validInput(), retired.repo), 'organization-retired');
    const invalid = repoWith(async () => ({ record: { nonsense: true } as unknown as OrganizationRecord, revision: 1 }));
    expectRefusal(await run(validInput(), invalid.repo), 'organization-retired');
  });

  it('refuses a missing findOrganization method or repository rejection with repository-unavailable and an audit row', async () => {
    const missing = {} as unknown as OrganizationRepositoryPort;
    expectRefusal(await run(validInput(), missing), 'repository-unavailable');
    const nullRepo = null as unknown as OrganizationRepositoryPort;
    expectRefusal(await run(validInput(), nullRepo), 'repository-unavailable');
    const throwingLookup = Object.defineProperty({}, 'findOrganization', {
      get() {
        throw new Error('lookup getter');
      },
    }) as unknown as OrganizationRepositoryPort;
    expectRefusal(await run(validInput(), throwingLookup), 'repository-unavailable');
    const rejecting = repoWith(async () => {
      throw new Error('stored-secret-xyz');
    });
    const result = await run(validInput(), rejecting.repo);
    expectRefusal(result, 'repository-unavailable');
    expect(JSON.stringify(result)).not.toContain('xyz');
  });

  it('defaults expiry to 1 hour, honors a shorter ttlMs, and clamps a longer ttlMs to 1 hour (within OPERATOR_ACCESS_MAX_DURATION_MS)', async () => {
    expect(DEFAULT_OPERATOR_ACCESS_TTL_MS).toBe(3_600_000);
    const expiry = async (ttlMs?: number) => {
      const result = await run(ttlMs === undefined ? validInput() : validInput({ ttlMs }));
      return result.outcome === 'granted' ? result.grant.expiresAtIso : result.reason;
    };
    expect(await expiry()).toBe('2026-03-01T11:00:00.000Z');
    expect(await expiry(60_000)).toBe('2026-03-01T10:01:00.000Z');
    expect(await expiry(1)).toBe('2026-03-01T10:00:00.001Z');
    expect(await expiry(4 * 60 * 60 * 1000)).toBe('2026-03-01T11:00:00.000Z');
    expect(await expiry(Number.MAX_SAFE_INTEGER)).toBe('2026-03-01T11:00:00.000Z');
  });

  it('produces two distinct grants across two consecutive calls with no standing grant', async () => {
    const { repo } = activeRepo();
    const useCase = new GrantOperatorAccessUseCase(repo, types.isProxy);
    const first = await useCase.execute(validInput());
    const second = await useCase.execute(validInput({ nowIso: '2026-03-01T12:00:00.000Z' }));
    expect(first.outcome).toBe('granted');
    expect(second.outcome).toBe('granted');
    if (first.outcome !== 'granted' || second.outcome !== 'granted') {
      return;
    }
    expect(second.grant).not.toBe(first.grant);
    expect(first.grant.expiresAtIso).toBe('2026-03-01T11:00:00.000Z');
    expect(second.grant.grantedAtIso).toBe('2026-03-01T12:00:00.000Z');
    expect(second.grant.expiresAtIso).toBe('2026-03-01T13:00:00.000Z');
    // The first call's grant does not cover the second call's instant.
    expect(Date.parse(first.grant.expiresAtIso)).toBeLessThan(Date.parse(second.grant.grantedAtIso));
  });
});
