import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  OrchestratorSession,
  ORCHESTRATOR_SESSION_ROLE_SCAN_LIMIT,
  assessPeerRoleAdmission,
  peerPresence,
} from './OrchestratorSession.js';
import type { OrchestratorSessionRecord } from '../orchestrator-session-records.js';

const assess = (
  candidate: OrchestratorSessionRecord,
  existing: readonly OrchestratorSessionRecord[],
  nowIso: string,
  isProxy: (value: unknown) => boolean = types.isProxy,
) => assessPeerRoleAdmission(candidate, existing, nowIso, isProxy);

const NOW = '2026-10-27T10:00:00.000Z';
const STARTED = '2026-10-27T09:59:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:01:30.000Z';

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    orchestratorId: 'orch-example-1',
    cliKind: 'claude-code',
    model: 'example-provider/example-model',
    host: 'example-host',
    projects: ['proj-a'],
    claims: ['dispatch-attempt'],
    scopes: ['message'],
    registeredByTokenId: 'token-example-1',
    startedAtIso: STARTED,
    lastHeartbeatIso: NOW,
    leaseUntilIso: LEASE_UNTIL,
    lastPolledRequestsAtIso: null,
    status: 'active',
    ...overrides,
  };
}

function record(overrides: Record<string, unknown> = {}): OrchestratorSessionRecord {
  const created = OrchestratorSession.create(input(overrides));
  if (!created.success) {
    throw created.error;
  }
  return created.value.toRecord();
}

function recordWithLease(
  orchestratorId: string,
  role: 'primary' | 'shadow',
  project: string,
  leaseUntilIso: string,
): OrchestratorSessionRecord {
  return record({
    orchestratorId,
    role,
    projects: [project],
    leaseUntilIso,
  });
}

describe('OrchestratorSession roles and topics', () => {
  it('a record without role or topics is an observer with empty topics', () => {
    const withoutBoth = OrchestratorSession.create(input());
    expect(withoutBoth.success).toBe(true);
    if (!withoutBoth.success) {
      return;
    }
    expect(withoutBoth.value.toRecord().role).toBe('observer');
    expect(withoutBoth.value.toRecord().topics).toEqual([]);

    const observer = OrchestratorSession.create(input({ role: 'observer' }));
    expect(observer.success).toBe(true);
    if (observer.success) {
      expect(observer.value.toRecord().role).toBe('observer');
      expect(observer.value.toRecord().topics).toEqual([]);
    }

    const topicsOnly = OrchestratorSession.create(input({ topics: ['gate-failed'] }));
    expect(topicsOnly.success).toBe(true);
    if (topicsOnly.success) {
      expect(topicsOnly.value.toRecord().role).toBe('observer');
      expect(topicsOnly.value.toRecord().topics).toEqual(['gate-failed']);
    }
  });

  it('renewLease keeps role and topics', () => {
    const created = OrchestratorSession.create(
      input({ role: 'primary', topics: ['gate-failed'] }),
    );
    expect(created.success).toBe(true);
    if (!created.success) {
      return;
    }
    const renewed = created.value.renewLease('2026-10-27T10:00:30.000Z');
    expect(renewed.success).toBe(true);
    if (!renewed.success) {
      return;
    }
    expect(renewed.value.toRecord().role).toBe('primary');
    expect(renewed.value.toRecord().topics).toEqual(['gate-failed']);
  });

  it('presence follows the lease and is never a stored field', () => {
    const live = record();
    expect(peerPresence(live, '2026-10-27T10:01:29.999Z')).toBe('present');
    expect(peerPresence(live, LEASE_UNTIL)).toBe('absent');
    expect(peerPresence(record({ status: 'retired' }), '2026-10-27T10:00:30.000Z')).toBe('absent');
    expect(peerPresence(live, 'not-a-time')).toBe('absent');
    expect(peerPresence(null, NOW)).toBe('absent');
    expect(peerPresence([], NOW)).toBe('absent');
    expect(peerPresence(Object.create({ inherited: true }), NOW)).toBe('absent');
    expect(Object.hasOwn(live, 'presence')).toBe(false);
  });

  it('a second live primary for one project is role-taken and a fifth live shadow is shadow-cap', () => {
    const primary = recordWithLease('orch-primary-1', 'primary', 'proj-a', LEASE_UNTIL);
    const candidatePrimary = recordWithLease('orch-primary-2', 'primary', 'proj-a', LEASE_UNTIL);
    expect(assess(candidatePrimary, [primary], NOW)).toEqual({
      ok: false,
      reason: 'role-taken',
    });
    expect(assess(primary, [primary], NOW)).toEqual({ ok: true });
    expect(
      assess(
        recordWithLease('orch-primary-3', 'primary', 'proj-b', LEASE_UNTIL),
        [primary],
        NOW,
      ),
    ).toEqual({ ok: true });

    const shadows = Array.from({ length: 4 }, (_, index) =>
      recordWithLease(`orch-shadow-${index}`, 'shadow', 'proj-a', LEASE_UNTIL),
    );
    expect(
      assess(
        recordWithLease('orch-shadow-4', 'shadow', 'proj-a', LEASE_UNTIL),
        shadows,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'shadow-cap' });
    expect(
      assess(
        recordWithLease('orch-shadow-other', 'shadow', 'proj-b', LEASE_UNTIL),
        shadows,
        NOW,
      ),
    ).toEqual({ ok: true });
    expect(
      assess(
        record({ orchestratorId: 'orch-observer', role: 'observer' }),
        [primary],
        NOW,
      ),
    ).toEqual({ ok: true });
    expect(
      assess(
        recordWithLease('orch-shadow-beside-primary', 'shadow', 'proj-a', LEASE_UNTIL),
        [primary],
        NOW,
      ),
    ).toEqual({ ok: true });
    expect(
      assess(
        { ...candidatePrimary, role: 'not-a-role' } as unknown as OrchestratorSessionRecord,
        [],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'role-taken' });
  });

  it('a lapsed or retired holder does not keep the slot', () => {
    const lapsed = record({
      orchestratorId: 'orch-lapsed',
      role: 'primary',
      lastHeartbeatIso: '2026-10-27T09:59:30.000Z',
      leaseUntilIso: NOW,
    });
    const candidate = recordWithLease('orch-live', 'primary', 'proj-a', LEASE_UNTIL);
    expect(assess(candidate, [lapsed], NOW)).toEqual({ ok: true });
    expect(
      assess(
        candidate,
        [record({ orchestratorId: 'orch-retired', role: 'primary', status: 'retired' })],
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('a primary with no projects takes no project slot', () => {
    const noProjects = record({
      orchestratorId: 'orch-no-project-1',
      role: 'primary',
      projects: [],
    });
    const anotherWithoutProjects = record({
      orchestratorId: 'orch-no-project-2',
      role: 'primary',
      projects: [],
    });
    expect(noProjects.projects).toEqual([]);
    expect(assess(anotherWithoutProjects, [noProjects], NOW)).toEqual({
      ok: true,
    });
    expect(
      assess(
        recordWithLease('orch-project-a', 'primary', 'proj-a', LEASE_UNTIL),
        [noProjects],
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('hostile session input is refused and never echoed', () => {
    const refusals: Array<{ input: unknown; reason: string }> = [
      { input: null, reason: 'OrchestratorSession requires a record' },
      { input: undefined, reason: 'OrchestratorSession requires a record' },
      { input: 1, reason: 'OrchestratorSession requires a record' },
      { input: 'x', reason: 'OrchestratorSession requires a record' },
      { input: [], reason: 'OrchestratorSession requires a record' },
      { input: Object.create({ inherited: true }), reason: 'OrchestratorSession requires a record' },
      { input: input({ role: null }), reason: 'OrchestratorSession role is not one of primary, shadow, observer' },
      { input: input({ role: 7 }), reason: 'OrchestratorSession role is not one of primary, shadow, observer' },
      { input: input({ role: ['primary'] }), reason: 'OrchestratorSession role is not one of primary, shadow, observer' },
      { input: input({ role: { name: 'primary' } }), reason: 'OrchestratorSession role is not one of primary, shadow, observer' },
      { input: input({ role: 'p'.repeat(17) }), reason: 'OrchestratorSession role is not one of primary, shadow, observer' },
      { input: input({ topics: 'gate-failed' }), reason: 'OrchestratorSession topics must be distinct trigger codes' },
      { input: input({ topics: [1] }), reason: 'OrchestratorSession topics must be distinct trigger codes' },
      { input: input({ topics: ['Gate-failed'] }), reason: 'OrchestratorSession topics must be distinct trigger codes' },
      { input: input({ topics: ['gate-failed', 'gate-failed'] }), reason: 'OrchestratorSession topics must be distinct trigger codes' },
      { input: input({ topics: ['gate-failed', undefined, 'run-parked'] }), reason: 'OrchestratorSession topics must be distinct trigger codes' },
      { input: input({ topics: undefined }), reason: 'OrchestratorSession topics must be distinct trigger codes' },
      { input: input({ note: 'unknown' }), reason: 'OrchestratorSession has an unknown key' },
      { input: input({ constructor: 'unknown' }), reason: 'OrchestratorSession has an unknown key' },
      { input: input({ prototype: 'unknown' }), reason: 'OrchestratorSession has an unknown key' },
    ];

    for (const refusal of refusals) {
      const result = OrchestratorSession.create(refusal.input);
      expect(result.success).toBe(false);
      if (result.success) {
        continue;
      }
      expect(result.error.message).toBe(refusal.reason);
      expect(result.error.message).not.toContain('XYZZY');
    }

    let roleGetterCalls = 0;
    const roleAccessor = input();
    Object.defineProperty(roleAccessor, 'role', {
      configurable: true,
      enumerable: true,
      get() {
        roleGetterCalls += 1;
        throw new Error('role getter exploded');
      },
    });
    const roleResult = OrchestratorSession.create(roleAccessor);
    expect(roleResult.success).toBe(false);
    if (!roleResult.success) {
      expect(roleResult.error.message).toBe(
        'OrchestratorSession role is not one of primary, shadow, observer',
      );
    }
    expect(roleGetterCalls).toBe(0);

    const protoPolluted = input({ note: 'unknown' });
    Object.defineProperty(protoPolluted, '__proto__', {
      configurable: true,
      enumerable: true,
      value: { polluted: true },
      writable: true,
    });
    const protoResult = OrchestratorSession.create(protoPolluted);
    expect(protoResult.success).toBe(false);
    if (!protoResult.success) {
      expect(protoResult.error.message).toBe('OrchestratorSession has an unknown key');
    }

    let topicIndexReads = 0;
    const longTopics = new Proxy(['gate-failed'], {
      get(target, property, receiver) {
        if (property === 'length') {
          return 9;
        }
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          topicIndexReads += 1;
          throw new Error('topic index exploded');
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const longResult = OrchestratorSession.create(input({ topics: longTopics }));
    expect(longResult.success).toBe(false);
    if (!longResult.success) {
      expect(longResult.error.message).toBe(
        'OrchestratorSession topics must be distinct trigger codes',
      );
    }
    expect(topicIndexReads).toBe(0);

    const throwingLength = new Proxy([], {
      get(target, property, receiver) {
        if (property === 'length') {
          throw new Error('length exploded');
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const throwingResult = OrchestratorSession.create(input({ topics: throwingLength }));
    expect(throwingResult.success).toBe(false);
    if (!throwingResult.success) {
      expect(throwingResult.error.message).toBe('OrchestratorSession input could not be read');
    }
  });

  it('role admission is fail-closed for hostile arrays and elements', () => {
    const candidate = recordWithLease('orch-candidate', 'primary', 'proj-a', LEASE_UNTIL);
    expect(
      assess(
        candidate,
        null as unknown as readonly OrchestratorSessionRecord[],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'role-taken' });
    expect(assess(candidate, [], 'not-a-time')).toEqual({
      ok: false,
      reason: 'role-taken',
    });

    const throwing = {
      length: 1,
      0: {
        get orchestratorId(): string {
          throw new Error('element exploded');
        },
      },
    } as unknown as readonly OrchestratorSessionRecord[];
    expect(assess(candidate, throwing, NOW)).toEqual({
      ok: false,
      reason: 'role-taken',
    });

    const throwingProjects = {
      length: 1,
      0: {
        get projects(): readonly string[] {
          throw new Error('projects exploded');
        },
        orchestratorId: 'orch-hostile',
        role: 'primary',
        status: 'active',
        leaseUntilIso: LEASE_UNTIL,
      },
    } as unknown as readonly OrchestratorSessionRecord[];
    expect(assess(candidate, throwingProjects, NOW)).toEqual({
      ok: false,
      reason: 'role-taken',
    });

    const sparse: OrchestratorSessionRecord[] = [];
    sparse.length = 1;
    // A hole is a malformed entry, not an absent session: it refuses like any other.
    expect(assess(candidate, sparse, NOW)).toEqual({ ok: false, reason: 'role-taken' });

    const tooLong = {
      length: ORCHESTRATOR_SESSION_ROLE_SCAN_LIMIT + 1,
    } as unknown as readonly OrchestratorSessionRecord[];
    expect(assess(candidate, tooLong, NOW)).toEqual({
      ok: false,
      reason: 'role-taken',
    });
  });

  it('registration candidates use a captured topics length', () => {
    let lengthReads = 0;
    let indexReads = 0;
    const topics = new Proxy(['gate-failed'], {
      get(target, property, receiver) {
        if (property === 'length') {
          lengthReads += 1;
          return lengthReads === 1 ? 1 : 9;
        }
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          indexReads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const created = OrchestratorSession.create(input({ topics }));
    expect(created.success).toBe(true);
    expect(lengthReads).toBe(1);
    expect(indexReads).toBeLessThanOrEqual(8);
  });
});

describe('assessPeerRoleAdmission reads existing entries as own data only', () => {
  const live = (): OrchestratorSessionRecord => recordWithLease('orch-live-primary', 'primary', 'proj-a', LEASE_UNTIL);
  const candidate = (): OrchestratorSessionRecord => recordWithLease('orch-candidate', 'primary', 'proj-a', LEASE_UNTIL);

  it('a live primary is a conflict, but an entry that only inherits its fields is refused, never admitted', () => {
    expect(assess(candidate(), [live()], NOW)).toEqual({ ok: false, reason: 'role-taken' });
    const inherited = Object.create({ ...live() }) as OrchestratorSessionRecord;
    expect(assess(candidate(), [inherited], NOW)).toEqual({ ok: false, reason: 'role-taken' });
    // Read through its prototype an unrelated-project entry would be harmless; as own data it is
    // not there at all, so the whole admission is refused rather than guessed.
    const inheritedOther = Object.create({
      ...recordWithLease('orch-other', 'primary', 'proj-b', LEASE_UNTIL),
    }) as OrchestratorSessionRecord;
    expect(assess(candidate(), [inheritedOther], NOW)).toEqual({ ok: false, reason: 'role-taken' });
    // The same inherited entry in the candidate's own slot is not taken for the candidate's session.
    const asSelf = Object.create({ ...candidate() }) as OrchestratorSessionRecord;
    expect(assess(candidate(), [asSelf], NOW)).toEqual({ ok: false, reason: 'role-taken' });
  });

  it('a Proxy entry, an accessor entry and a malformed entry refuse the admission', () => {
    const proxied = new Proxy({ ...live() }, {}) as OrchestratorSessionRecord;
    expect(assess(candidate(), [proxied], NOW, (value) => value === proxied)).toEqual({
      ok: false,
      reason: 'role-taken',
    });
    const withGetter = { ...live() };
    Object.defineProperty(withGetter, 'role', { enumerable: true, get: () => 'observer' });
    expect(assess(candidate(), [withGetter as OrchestratorSessionRecord], NOW)).toEqual({
      ok: false,
      reason: 'role-taken',
    });
    const malformed = { ...live(), leaseUntilIso: 42 } as unknown as OrchestratorSessionRecord;
    expect(assess(candidate(), [malformed], NOW)).toEqual({ ok: false, reason: 'role-taken' });
  });

  it('an undefined, null, hole, number or string entry, or a list that is no array, refuses; only an empty list admits', () => {
    const hole: unknown[] = [live(), , live()]; // eslint-disable-line no-sparse-arrays
    for (const bad of [[undefined], [null], hole, [42], ['orch-live-primary'], [live(), undefined]]) {
      expect(assess(candidate(), bad as OrchestratorSessionRecord[], NOW)).toEqual({ ok: false, reason: 'role-taken' });
    }
    for (const notAnArray of [undefined, null, 'list', 7, { length: 0 }]) {
      expect(assess(candidate(), notAnArray as unknown as OrchestratorSessionRecord[], NOW)).toEqual({
        ok: false,
        reason: 'role-taken',
      });
    }
    expect(assess(candidate(), [], NOW)).toEqual({ ok: true });
    // A shadow candidate refuses the same way, with its own reason.
    const shadowCandidate = recordWithLease('orch-shadow-c', 'shadow', 'proj-a', LEASE_UNTIL);
    expect(assess(shadowCandidate, [undefined as unknown as OrchestratorSessionRecord], NOW)).toEqual({
      ok: false,
      reason: 'shadow-cap',
    });
  });
});
