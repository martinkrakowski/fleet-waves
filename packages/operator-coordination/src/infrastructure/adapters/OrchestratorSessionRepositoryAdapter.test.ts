/**
 * O9b: the store's own invariant — one active orchestrator session per
 * conductor identity (host plus state directory). Every test here runs the
 * REAL adapter over a temp-directory store: two concurrent registers, a
 * retire-and-replace that lands before the other process's save, and a
 * process re-registering on a retired id. Each ends with exactly one active
 * session for the identity. Malformed runtime input is refused with typed
 * reasons and never a path or secret echo, and an unreadable store refuses
 * and never registers.
 */

import { mkdtempSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HeartbeatOrchestratorSessionUseCase } from '../../application/use-cases/HeartbeatOrchestratorSessionUseCase.use-case.js';
import { RetireOrchestratorSessionUseCase } from '../../application/use-cases/RetireOrchestratorSessionUseCase.use-case.js';
import { OrchestratorSession } from '../../domain/entities/OrchestratorSession.js';
import { ORCHESTRATOR_SESSION_REQUIRED_KEYS } from '../../domain/orchestrator-session-records.js';
import type { OrchestratorSessionRecord } from '../../domain/orchestrator-session-records.js';
import {
  OrchestratorSessionIdentityAlreadyActiveError,
  OrchestratorSessionRevisionConflictError,
  OrchestratorSessionRoleTakenError,
  OrchestratorSessionShadowCapError,
} from '../../application/ports/out/OrchestratorSessionRepositoryPort.out-port.js';
import type { OrchestratorSessionIdentity } from '../../application/ports/out/OrchestratorSessionRepositoryPort.out-port.js';
import { OrchestratorSessionRepositoryAdapter } from './OrchestratorSessionRepositoryAdapter.adapter.js';

const NOW = '2026-10-27T10:00:00.000Z';
const PAST = '2026-10-27T09:00:00.000Z';
const ATTACHED_LEASE = '2026-10-27T10:01:00.000Z';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'fleet-v2-orchestrator-store-test-'));
}

function fileAdapter(dir: string): OrchestratorSessionRepositoryAdapter {
  return new OrchestratorSessionRepositoryAdapter({ stateDir: dir, now: () => NOW });
}

function identityFor(
  dir: string,
  orchestratorId: string,
  overrides: Partial<OrchestratorSessionIdentity['registration']> = {},
): OrchestratorSessionIdentity {
  return {
    host: 'local-host',
    stateDir: dir,
    registration: {
      orchestratorId,
      model: null,
      projects: [],
      claims: ['start-lane-run'],
      scopes: ['orchestrate'],
      registeredByTokenId: 'conductor-driver',
      ...overrides,
    },
  };
}

function activeRecord(orchestratorId: string, host = 'local-host'): OrchestratorSessionRecord {
  const created = OrchestratorSession.create({
    orchestratorId,
    cliKind: 'conductor',
    model: null,
    host,
    projects: [],
    claims: ['start-lane-run'],
    scopes: ['orchestrate'],
    registeredByTokenId: 'conductor-driver',
    startedAtIso: PAST,
    lastHeartbeatIso: PAST,
    leaseUntilIso: '2026-10-27T09:00:30.000Z',
    lastPolledRequestsAtIso: null,
    status: 'active',
  });
  if (!created.success) {
    throw created.error;
  }
  return created.value.toRecord();
}

async function activeIds(
  adapter: OrchestratorSessionRepositoryAdapter,
): Promise<readonly string[]> {
  return (await adapter.list({ status: 'active' })).map((entry) => entry.session.orchestratorId);
}

function roleRecord(
  orchestratorId: string,
  role: 'primary' | 'shadow',
  projects: readonly string[],
): OrchestratorSessionRecord {
  const created = OrchestratorSession.create({
    orchestratorId,
    cliKind: 'claude-code',
    model: null,
    host: 'role-host',
    projects,
    claims: [],
    scopes: [],
    role,
    topics: [],
    registeredByTokenId: 'role-token',
    startedAtIso: '2026-10-27T09:59:00.000Z',
    lastHeartbeatIso: '2026-10-27T09:59:30.000Z',
    leaseUntilIso: '2026-10-27T10:01:00.000Z',
    lastPolledRequestsAtIso: null,
    status: 'active',
  });
  if (!created.success) {
    throw created.error;
  }
  return created.value.toRecord();
}

describe('one active session per conductor identity (real adapter, temp dir)', () => {
  it('concurrent register: two conductors registering the same identity at once end with one active session', async () => {
    const dir = tempDir();
    const [first, second] = await Promise.all([
      fileAdapter(dir).registerOrAdoptSession(identityFor(dir, 'orch-race-a'), NOW),
      fileAdapter(dir).registerOrAdoptSession(identityFor(dir, 'orch-race-b'), NOW),
    ]);
    // One registers over known absence; the other adopts the single live session.
    expect(new Set([first.outcome, second.outcome])).toEqual(new Set(['registered', 'adopted']));
    expect(await activeIds(fileAdapter(dir))).toHaveLength(1);
  });

  it('retire-and-replace before save: the lapsed writer reads a revision conflict, never "still live", and adopts the replacement', async () => {
    const dir = tempDir();
    const mine = fileAdapter(dir);
    const lapsed = await mine.save(activeRecord('orch-mine-1'), 0);
    // Another process retires the lapsed session and registers a replacement.
    const replacement = await fileAdapter(dir).registerOrAdoptSession(
      identityFor(dir, 'orch-replacement-1'),
      NOW,
    );
    expect(replacement.outcome).toBe('registered');
    expect(await activeIds(fileAdapter(dir))).toEqual(['orch-replacement-1']);

    // The retired id's save is a revision conflict, never a live renewal.
    await expect(
      mine.save(
        { ...lapsed.session, lastHeartbeatIso: NOW, leaseUntilIso: ATTACHED_LEASE },
        lapsed.revision,
      ),
    ).rejects.toThrow(OrchestratorSessionRevisionConflictError);
    expect(await activeIds(fileAdapter(dir))).toEqual(['orch-replacement-1']);

    // The next heartbeat calls registerOrAdoptSession once: it adopts the replacement.
    const adoption = await mine.registerOrAdoptSession(identityFor(dir, 'orch-mine-2'), NOW);
    expect(adoption).toMatchObject({ outcome: 'adopted' });
    if (adoption.outcome !== 'refused') {
      expect(adoption.session.orchestratorId).toBe('orch-replacement-1');
      expect(adoption.session.lastHeartbeatIso).toBe(NOW);
    }
    expect(await activeIds(fileAdapter(dir))).toEqual(['orch-replacement-1']);
  });

  it('adopting a retired id: re-registering next to the replacement adopts the replacement, never a duplicate', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    // A retired id is never reused; the replacement is the identity's live session.
    await adapter.save(
      { ...activeRecord('orch-old-1'), status: 'retired', leaseUntilIso: '2026-10-27T09:00:01.000Z' },
      0,
    );
    const registered = await adapter.registerOrAdoptSession(identityFor(dir, 'orch-current-1'), NOW);
    expect(registered.outcome).toBe('registered');
    expect(await activeIds(adapter)).toEqual(['orch-current-1']);

    const next = await adapter.registerOrAdoptSession(identityFor(dir, 'orch-old-2'), NOW);
    expect(next).toMatchObject({ outcome: 'adopted' });
    if (next.outcome !== 'refused') {
      expect(next.session.orchestratorId).toBe('orch-current-1');
    }
    expect(await activeIds(adapter)).toEqual(['orch-current-1']);
  });

  it('a second ACTIVE session for the same identity is refused with the typed identity-already-active error', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    await adapter.registerOrAdoptSession(identityFor(dir, 'orch-first-1'), NOW);
    const duplicate = activeRecord('orch-second-1');
    await expect(adapter.save(duplicate, 0)).rejects.toThrow(
      OrchestratorSessionIdentityAlreadyActiveError,
    );
    try {
      await adapter.save(duplicate, 0);
    } catch (error) {
      expect((error as OrchestratorSessionIdentityAlreadyActiveError).code).toBe(
        'identity-already-active',
      );
    }
    expect(await activeIds(adapter)).toEqual(['orch-first-1']);
  });

  it('the invariant leaves every other identity untouched: a second host registers, and heartbeats still save', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    const live = await adapter.registerOrAdoptSession(identityFor(dir, 'orch-host-a'), NOW);
    expect(live.outcome).toBe('registered');
    const otherHost = await adapter.registerOrAdoptSession(
      { ...identityFor(dir, 'orch-host-b'), host: 'other-host' },
      NOW,
    );
    expect(otherHost.outcome).toBe('registered');
    expect(await activeIds(adapter)).toEqual(['orch-host-a', 'orch-host-b']);

    // Heartbeating the live session saves through the same path.
    const stored = await adapter.get('orch-host-a');
    if (stored === null) {
      throw new Error('expected the session to be stored');
    }
    const loaded = OrchestratorSession.create(stored.session);
    if (!loaded.success) {
      throw loaded.error;
    }
    const renewed = loaded.value.renewLease('2026-10-27T10:00:30.000Z');
    if (!renewed.success) {
      throw renewed.error;
    }
    await expect(adapter.save(renewed.value.toRecord(), stored.revision)).resolves.toMatchObject({
      revision: stored.revision + 1,
    });
  });

  it('an old orchestrators file without role or topics loads and is not quarantined', async () => {
    const dir = tempDir();
    const legacySession = activeRecord('orch-legacy');
    const legacyWithoutRoleOrTopics: Record<string, unknown> = { ...legacySession };
    delete legacyWithoutRoleOrTopics.role;
    delete legacyWithoutRoleOrTopics.topics;
    await fs.writeFile(
      join(dir, 'orchestrators.json'),
      JSON.stringify([{ revision: 1, session: legacyWithoutRoleOrTopics }]),
      'utf8',
    );

    const adapter = fileAdapter(dir);
    await expect(adapter.get('orch-legacy')).resolves.toMatchObject({
      revision: 1,
      session: { role: 'observer', topics: [] },
    });
    await expect(fs.readFile(join(dir, 'orchestrators.json'), 'utf8')).resolves.toContain('orch-legacy');
  });

  it('saving a second live primary throws role-taken under the lock', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    await adapter.save(roleRecord('orch-primary-1', 'primary', ['proj-a']), 0);
    await expect(
      adapter.save(roleRecord('orch-primary-2', 'primary', ['proj-a']), 0),
    ).rejects.toMatchObject({
      constructor: OrchestratorSessionRoleTakenError,
      code: 'role-taken',
    });
    expect(await activeIds(adapter)).toEqual(['orch-primary-1']);

    const shadowDir = tempDir();
    const shadowAdapter = fileAdapter(shadowDir);
    for (let index = 0; index < 4; index += 1) {
      await shadowAdapter.save(
        roleRecord(`orch-shadow-${index}`, 'shadow', ['proj-shadow']),
        0,
      );
    }
    await expect(
      shadowAdapter.save(roleRecord('orch-shadow-new', 'shadow', ['proj-shadow']), 0),
    ).rejects.toMatchObject({
      constructor: OrchestratorSessionShadowCapError,
      code: 'shadow-cap',
    });
    expect(await activeIds(shadowAdapter)).toHaveLength(4);
  });

  it("a lapsed primary's renewing save throws role-taken once another primary is live", async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    const lapsed = {
      ...roleRecord('orch-primary-1', 'primary', ['proj-a']),
      startedAtIso: '2026-10-27T09:57:00.000Z',
      lastHeartbeatIso: '2026-10-27T09:58:00.000Z',
      leaseUntilIso: '2026-10-27T09:59:00.000Z',
    };
    await adapter.save(lapsed, 0);

    const replacement: OrchestratorSessionRecord = {
      ...roleRecord('orch-primary-2', 'primary', ['proj-a']),
      startedAtIso: NOW,
      lastHeartbeatIso: NOW,
      leaseUntilIso: '2026-10-27T10:01:30.000Z',
    };
    const legacy = [
      { revision: 1, session: replacement },
    ];
    await fs.writeFile(join(dir, 'orchestrators.json'), JSON.stringify(legacy), 'utf8');

    const created = OrchestratorSession.create({
      ...lapsed,
      lastHeartbeatIso: NOW,
      leaseUntilIso: '2026-10-27T10:01:30.000Z',
    });
    if (!created.success) {
      throw created.error;
    }
    await expect(adapter.save(created.value.toRecord(), 0)).rejects.toMatchObject({
      constructor: OrchestratorSessionRoleTakenError,
      code: 'role-taken',
    });
    expect(await activeIds(adapter)).toEqual(['orch-primary-2']);
  });

  it('a conductor adoption stays an observer and does not take a primary slot', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    const adopted = await adapter.registerOrAdoptSession(
      identityFor(dir, 'orch-conductor', { projects: ['proj-a'] }),
      NOW,
    );
    expect(adopted).toMatchObject({
      outcome: 'registered',
      session: { role: 'observer', topics: [] },
    });
    await expect(
      adapter.save(roleRecord('orch-primary', 'primary', ['proj-a']), 0),
    ).resolves.toMatchObject({ revision: 1 });
  });

  it('a role change is announced as orchestrator, not heartbeat', async () => {
    const dir = tempDir();
    const signals: string[] = [];
    const adapter = new OrchestratorSessionRepositoryAdapter({
      stateDir: dir,
      changeSignal: {
        emit(signal) {
          signals.push(signal.kind);
        },
      },
    });
    const observer = roleRecord('orch-role-change', 'primary', ['proj-a']);
    await adapter.save({ ...observer, role: 'observer' }, 0);
    await adapter.save(observer, 1);
    expect(signals.at(-1)).toBe('orchestrator');
  });

  it('malformed runtime input is refused with a typed reason and writes nothing', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    const fakeSecret = ['sk', '-', 'x9y8z7'.repeat(4)].join('');
    await expect(
      adapter.registerOrAdoptSession({ ...identityFor(dir, 'orch-any-1'), host: fakeSecret }, NOW),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the conductor identity host was refused' });
    await expect(
      adapter.registerOrAdoptSession(null as never, NOW),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the conductor identity must be a record' });
    await expect(
      adapter.registerOrAdoptSession({ ...identityFor(dir, 'orch-any-2'), host: 7 as never }, NOW),
    ).resolves.toMatchObject({ outcome: 'refused' });
    await expect(
      adapter.registerOrAdoptSession(identityFor(dir, 'orch-any-3'), 'not-a-time'),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the adoption time is not a valid timestamp' });
    await expect(
      adapter.registerOrAdoptSession(
        { ...identityFor(dir, 'orch-any-4'), registration: { ...identityFor(dir, 'x').registration, registeredByTokenId: fakeSecret } },
        NOW,
      ),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the presenting token could not be identified' });
    expect(await adapter.list()).toEqual([]);
  });

  it('hostile runtime input is refused, never thrown: a throwing getter, a null registration and a non-object', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    await expect(
      adapter.registerOrAdoptSession(
        {
          host: 'local-host',
          stateDir: dir,
          get registration(): OrchestratorSessionIdentity['registration'] {
            throw new Error('hostile getter');
          },
        } as unknown as OrchestratorSessionIdentity,
        NOW,
      ),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the conductor registration could not be read' });
    await expect(
      adapter.registerOrAdoptSession(
        { ...identityFor(dir, 'orch-any-9'), registration: null as never },
        NOW,
      ),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the conductor registration could not be read' });
    await expect(
      adapter.registerOrAdoptSession('not-a-record' as never, NOW),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the conductor identity must be a record' });
    expect(await adapter.list()).toEqual([]);
  });

  it('an unreadable store refuses and never registers', async () => {
    const dir = tempDir();
    await fs.writeFile(join(dir, 'orchestrators.json'), 'not json at all', 'utf8');
    const adapter = fileAdapter(dir);
    await expect(adapter.registerOrAdoptSession(identityFor(dir, 'orch-any-5'), NOW)).resolves.toEqual({
      outcome: 'refused',
      reason: 'the orchestrator session store could not be read',
    });
    expect(await fs.readFile(join(dir, 'orchestrators.json'), 'utf8')).toBe('not json at all');
    await expect(adapter.list()).rejects.toThrow();
  });

  it('a supplied identity state directory must name this store, and null keys on the store itself', async () => {
    const dir = tempDir();
    const adapter = fileAdapter(dir);
    await expect(
      adapter.registerOrAdoptSession(identityFor(join(dir, 'elsewhere'), 'orch-any-6'), NOW),
    ).resolves.toEqual({ outcome: 'refused', reason: 'the identity does not belong to this store' });
    expect(await adapter.list()).toEqual([]);
    await expect(adapter.registerOrAdoptSession(identityFor(null as never, 'orch-null-1'), NOW)).resolves.toMatchObject(
      { outcome: 'registered' },
    );
    expect(await activeIds(adapter)).toEqual(['orch-null-1']);
  });

  it('more than one live session for the identity is refused, never guessed', async () => {
    const dir = tempDir();
    // Two live rows can only exist as legacy state: the save invariant refuses them.
    const legacy = [
      { revision: 1, session: { ...activeRecord('orch-legacy-a'), lastHeartbeatIso: NOW, leaseUntilIso: '2026-10-27T10:00:30.000Z' } },
      { revision: 1, session: { ...activeRecord('orch-legacy-b'), lastHeartbeatIso: NOW, leaseUntilIso: '2026-10-27T10:00:30.000Z' } },
    ];
    await fs.writeFile(join(dir, 'orchestrators.json'), JSON.stringify(legacy), 'utf8');
    const adapter = fileAdapter(dir);
    await expect(adapter.registerOrAdoptSession(identityFor(dir, 'orch-any-7'), NOW)).resolves.toEqual({
      outcome: 'refused',
      reason: 'more than one live session exists for this conductor identity',
    });
    expect(await activeIds(adapter)).toEqual(['orch-legacy-a', 'orch-legacy-b']);
  });

  it('a legacy duplicate with exactly one live row heals: the lapsed row is retired and the live row adopted', async () => {
    const dir = tempDir();
    const lapsedRecord = activeRecord('orch-legacy-lapsed');
    const liveRecord = {
      ...activeRecord('orch-legacy-live'),
      lastHeartbeatIso: NOW,
      leaseUntilIso: '2026-10-27T10:01:30.000Z',
    };
    const legacy = [
      { revision: 1, session: lapsedRecord },
      { revision: 1, session: liveRecord },
    ];
    await fs.writeFile(join(dir, 'orchestrators.json'), JSON.stringify(legacy), 'utf8');
    const adapter = fileAdapter(dir);
    const result = await adapter.registerOrAdoptSession(identityFor(dir, 'orch-any-8'), NOW);
    expect(result).toMatchObject({ outcome: 'adopted' });
    expect(await activeIds(adapter)).toEqual(['orch-legacy-live']);
    const retired = (await adapter.list({ status: 'retired' })).map(
      (entry) => entry.session.orchestratorId,
    );
    expect(retired).toEqual(['orch-legacy-lapsed']);
  });
});

describe('role admission across retire, heartbeat and rollback (real adapter, temp dir)', () => {
  const LATER = '2026-10-27T10:05:00.000Z';

  /** One adapter whose clock the test moves; the use cases read the same clock. */
  function movableStore(dir: string) {
    let nowIso = NOW;
    const adapter = new OrchestratorSessionRepositoryAdapter({ stateDir: dir, now: () => nowIso });
    const clock = { nowIso: () => nowIso };
    return {
      adapter,
      setNow: (value: string) => {
        nowIso = value;
      },
      heartbeat: new HeartbeatOrchestratorSessionUseCase({ sessionRepo: adapter, clock }),
      retire: new RetireOrchestratorSessionUseCase({ sessionRepo: adapter, clock }),
    };
  }

  it('a lapsed primary whose slot was taken can still be retired, and its retiring save is never refused', async () => {
    const store = movableStore(tempDir());
    await store.adapter.save(roleRecord('orch-primary-1', 'primary', ['proj-a']), 0);
    store.setNow(LATER); // the first primary's lease has lapsed
    await store.adapter.save(
      { ...roleRecord('orch-primary-2', 'primary', ['proj-a']), lastHeartbeatIso: LATER, leaseUntilIso: '2026-10-27T10:06:30.000Z' },
      0,
    );
    const result = await store.retire.retireOrchestratorSession({ orchestratorId: 'orch-primary-1' }, 'role-token');
    expect(result).toMatchObject({ outcome: 'retired' });
    expect(await activeIds(store.adapter)).toEqual(['orch-primary-2']);
  });

  it('a heartbeat of a lapsed primary or shadow whose slot was taken answers a typed refusal and takes nothing back', async () => {
    const store = movableStore(tempDir());
    await store.adapter.save(roleRecord('orch-primary-1', 'primary', ['proj-a']), 0);
    for (let index = 0; index < 4; index += 1) {
      await store.adapter.save(roleRecord(`orch-shadow-${index}`, 'shadow', ['proj-s']), 0);
    }
    store.setNow(LATER);
    const live = (id: string, role: 'primary' | 'shadow', project: string): OrchestratorSessionRecord => ({
      ...roleRecord(id, role, [project]),
      lastHeartbeatIso: LATER,
      leaseUntilIso: '2026-10-27T10:06:30.000Z',
    });
    await store.adapter.save(live('orch-primary-2', 'primary', 'proj-a'), 0);
    // The four original shadows are lapsed; four new live shadows fill the project again.
    for (let index = 0; index < 4; index += 1) {
      await store.adapter.save(live(`orch-shadow-new-${index}`, 'shadow', 'proj-s'), 0);
    }
    expect(await store.heartbeat.heartbeatOrchestratorSession({ orchestratorId: 'orch-primary-1' }, 'role-token')).toEqual({
      outcome: 'refused',
      reason: 'role-taken',
    });
    expect(await store.heartbeat.heartbeatOrchestratorSession({ orchestratorId: 'orch-shadow-0' }, 'role-token')).toEqual({
      outcome: 'refused',
      reason: 'shadow-cap',
    });
    expect(await activeIds(store.adapter)).not.toContain('orch-primary-1-renewed');
    const stored = await store.adapter.get('orch-primary-1');
    expect(stored?.session.leaseUntilIso).toBe('2026-10-27T10:01:00.000Z');
  });

  it('retired rows carry neither role nor topics, so a store of retired sessions reads with the thirteen original keys', async () => {
    const dir = tempDir();
    const store = movableStore(dir);
    await store.adapter.save({ ...roleRecord('orch-shadow-1', 'shadow', ['proj-a']), topics: ['gate-failed'] }, 0);
    await store.adapter.save(roleRecord('orch-primary-1', 'primary', ['proj-b']), 0);
    const live = JSON.parse(await fs.readFile(join(dir, 'orchestrators.json'), 'utf8')) as { session: Record<string, unknown> }[];
    expect(live.some((row) => 'role' in row.session)).toBe(true);
    await store.retire.retireOrchestratorSession({ orchestratorId: 'orch-shadow-1' }, 'role-token');
    await store.retire.retireOrchestratorSession({ orchestratorId: 'orch-primary-1' }, 'role-token');
    const rows = JSON.parse(await fs.readFile(join(dir, 'orchestrators.json'), 'utf8')) as { session: Record<string, unknown> }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // What an older reader accepts: exactly the original keys, nothing else.
      expect(Object.keys(row.session).sort()).toEqual([...ORCHESTRATOR_SESSION_REQUIRED_KEYS].sort());
      expect(row.session.status).toBe('retired');
    }
    // The new build still reads them, as observers with no topics.
    const reread = await new OrchestratorSessionRepositoryAdapter({ stateDir: dir, now: () => NOW }).list();
    expect(reread.map((entry) => [entry.session.role, entry.session.topics])).toEqual([
      ['observer', []],
      ['observer', []],
    ]);
  });
});
