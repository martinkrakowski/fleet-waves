/**
 * Retired orchestrator sessions past retention leave the store on the next
 * write, on both branches of the adapter, and a dropped id never comes back:
 * no heartbeat, no retire and no new registration under it.
 */

import { promises as fs, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HeartbeatOrchestratorSessionUseCase } from '../../../application/use-cases/HeartbeatOrchestratorSessionUseCase.use-case.js';
import { RetireOrchestratorSessionUseCase } from '../../../application/use-cases/RetireOrchestratorSessionUseCase.use-case.js';
import { RegisterOrchestratorSessionUseCase } from '../../../application/use-cases/RegisterOrchestratorSessionUseCase.use-case.js';
import {
  ORCHESTRATOR_SESSION_RETAINED_NEWEST,
  ORCHESTRATOR_SESSION_RETENTION_DAYS,
  isOrchestratorIdPastRetention,
  retainOrchestratorSessions,
} from '../../../domain/orchestrator-session-retention.js';
import type { OrchestratorSessionRecord } from '../../../domain/orchestrator-session-records.js';
import { OrchestratorSessionRepositoryAdapter } from '../OrchestratorSessionRepositoryAdapter.adapter.js';

const NOW = '2026-10-27T10:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = ORCHESTRATOR_SESSION_RETENTION_DAYS * DAY_MS;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TOKEN = 'conductor-driver';

/** An `orch-<ULID>` id minted at `ms`; `n` stands in for the random part. */
function idAt(ms: number, n = 0): string {
  let time = '';
  for (let value = ms, index = 0; index < 10; index += 1, value = Math.floor(value / 32)) {
    time = ALPHABET[value % 32]! + time;
  }
  return `orch-${time}${String(n).padStart(16, '0')}`;
}

/** A session started at `startMs` whose lease ended (or ends) a minute later. */
function sessionAt(
  startMs: number,
  overrides: Partial<OrchestratorSessionRecord> = {},
): OrchestratorSessionRecord {
  return {
    orchestratorId: idAt(startMs),
    cliKind: 'conductor',
    model: null,
    host: 'local-host',
    projects: [],
    claims: ['start-lane-run'],
    scopes: ['orchestrate'],
    registeredByTokenId: TOKEN,
    startedAtIso: new Date(startMs).toISOString(),
    lastHeartbeatIso: new Date(startMs).toISOString(),
    leaseUntilIso: new Date(startMs + 60_000).toISOString(),
    lastPolledRequestsAtIso: null,
    status: 'retired',
    ...overrides,
  };
}

/** `count` retired sessions inside the window: they fill the newest-kept places. */
function recentRetired(count = ORCHESTRATOR_SESSION_RETAINED_NEWEST): OrchestratorSessionRecord[] {
  return Array.from({ length: count }, (_, n) =>
    sessionAt(NOW_MS - DAY_MS, { orchestratorId: idAt(NOW_MS - DAY_MS, n + 1) }),
  );
}

const OLD_MS = NOW_MS - WINDOW_MS - DAY_MS;
const OLD_ID = idAt(OLD_MS);

function registration(orchestratorId: string) {
  return {
    host: 'local-host',
    stateDir: null,
    registration: {
      orchestratorId,
      model: null,
      projects: [],
      claims: ['start-lane-run'] as const,
      scopes: ['orchestrate'] as const,
      registeredByTokenId: TOKEN,
    },
  };
}

/** A store holding `records`; the file is written directly, as an older build left it. */
async function storeOf(kind: 'file' | 'memory', records: readonly OrchestratorSessionRecord[]) {
  let now = new Date(OLD_MS).toISOString();
  if (kind === 'memory') {
    const adapter = new OrchestratorSessionRepositoryAdapter({ now: () => now });
    for (const record of records) {
      await adapter.save(record, 0);
    }
    now = NOW;
    return adapter;
  }
  const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-session-retention-'));
  await fs.writeFile(
    join(dir, 'orchestrators.json'),
    JSON.stringify(records.map((session) => ({ revision: 2, session }))),
  );
  return new OrchestratorSessionRepositoryAdapter({ stateDir: dir, now: () => NOW });
}

function kept(records: readonly OrchestratorSessionRecord[], nowIso = NOW): string[] {
  return retainOrchestratorSessions(records.map((session) => ({ session })), nowIso, new Set()).map(
    (entry) => entry.session.orchestratorId,
  );
}

describe('which sessions are kept', () => {
  it('drops a retired session past the window once enough newer ones exist', () => {
    expect(kept([sessionAt(OLD_MS), ...recentRetired()])).not.toContain(OLD_ID);
  });

  it('keeps the newest retired sessions however old they are', () => {
    expect(kept([sessionAt(OLD_MS), ...recentRetired(ORCHESTRATOR_SESSION_RETAINED_NEWEST - 1)])).toContain(OLD_ID);
  });

  it('keeps an active session, whatever its age', () => {
    expect(kept([sessionAt(OLD_MS, { status: 'active' }), ...recentRetired()])).toContain(OLD_ID);
  });

  it('keeps an old id whose lease ended inside the window', () => {
    const longLived = sessionAt(OLD_MS, { leaseUntilIso: new Date(NOW_MS - WINDOW_MS).toISOString() });
    expect(kept([longLived, ...recentRetired()])).toContain(OLD_ID);
  });

  it('keeps an old session that polled its mailbox inside the window, after its lease ended', () => {
    const polled = sessionAt(OLD_MS, { lastPolledRequestsAtIso: new Date(NOW_MS - DAY_MS).toISOString() });
    expect(kept([polled, ...recentRetired()])).toContain(OLD_ID);
  });

  it('keeps an old session whose id does not prove its age', () => {
    const untimed = ['mcp-0b8f', 'orch-example-1', `${OLD_ID}0`, idAt(NOW_MS)];
    const records = untimed.map((orchestratorId) => sessionAt(OLD_MS, { orchestratorId }));
    expect(kept([...records, ...recentRetired()])).toEqual(expect.arrayContaining(untimed));
  });

  it('keeps everything when the time cannot be read', () => {
    expect(kept([sessionAt(OLD_MS), ...recentRetired()], 'not a time')).toHaveLength(ORCHESTRATOR_SESSION_RETAINED_NEWEST + 1);
  });

  it('reads the mint time of a real ULID, to the millisecond at the window edge', () => {
    // 01ARYZ6S41 is the ULID specification's own example for 1469918176385.
    const example = 'orch-01ARYZ6S41TSV4RRFFQ69G5FAV';
    const edge = 1469918176385 + WINDOW_MS;
    expect(isOrchestratorIdPastRetention(example, new Date(edge).toISOString())).toBe(false);
    expect(isOrchestratorIdPastRetention(example, new Date(edge + 1).toISOString())).toBe(true);
  });
});

describe.each(['file', 'memory'] as const)('a write to the %s store', (kind) => {
  const seeded = () => storeOf(kind, [sessionAt(OLD_MS), ...recentRetired()]);

  it('drops the session past retention when a session is registered or adopted', async () => {
    const adapter = await seeded();
    expect(await adapter.get(OLD_ID)).not.toBeNull();
    const fresh = idAt(NOW_MS);
    expect(await adapter.registerOrAdoptSession(registration(fresh), NOW)).toMatchObject({ outcome: 'registered' });
    expect(await adapter.get(OLD_ID)).toBeNull();
    expect(await adapter.get(fresh)).not.toBeNull();
    expect(await adapter.list()).toHaveLength(ORCHESTRATOR_SESSION_RETAINED_NEWEST + 1);
  });

  it('drops the session past retention when a session is saved', async () => {
    const adapter = await seeded();
    await adapter.save(sessionAt(NOW_MS, { status: 'active' }), 0);
    expect(await adapter.get(OLD_ID)).toBeNull();
  });

  it('keeps a long-lapsed session in the write that retires it, by adoption and by its own retire', async () => {
    const lapsed = sessionAt(OLD_MS, { status: 'active' });
    const adopting = await storeOf(kind, [lapsed, ...recentRetired()]);
    expect(await adopting.registerOrAdoptSession(registration(idAt(NOW_MS)), NOW)).toMatchObject({ outcome: 'registered' });
    expect((await adopting.get(OLD_ID))?.session.status).toBe('retired');

    const retiring = await storeOf(kind, [lapsed, ...recentRetired()]);
    const retire = new RetireOrchestratorSessionUseCase({ sessionRepo: retiring, clock: { nowIso: () => NOW } });
    expect(await retire.retireOrchestratorSession({ orchestratorId: OLD_ID }, TOKEN)).toMatchObject({ outcome: 'retired' });
    expect((await retiring.get(OLD_ID))?.session.status).toBe('retired');
  });

  it('never lets a dropped id become a session again', async () => {
    const adapter = await seeded();
    await adapter.save(sessionAt(NOW_MS, { status: 'active', host: 'other-host' }), 0);
    const clock = { nowIso: () => NOW };

    const heartbeat = new HeartbeatOrchestratorSessionUseCase({ sessionRepo: adapter, clock });
    expect(await heartbeat.heartbeatOrchestratorSession({ orchestratorId: OLD_ID }, TOKEN)).toEqual({ outcome: 'not-found' });

    const register = new RegisterOrchestratorSessionUseCase({ sessionRepo: adapter, clock });
    const body = { orchestratorId: OLD_ID, cliKind: 'other', model: null, host: 'local-host', projects: [], claims: [] };
    expect(await register.registerOrchestratorSession(body, ['orchestrate'], TOKEN)).toEqual({
      outcome: 'refused',
      reason: 'an orchestrator session with this id already exists',
    });
    expect(await adapter.registerOrAdoptSession(registration(OLD_ID), NOW)).toEqual({
      outcome: 'refused',
      reason: 'an orchestrator session with this id already exists',
    });
    expect(await adapter.get(OLD_ID)).toBeNull();
  });

  it('still renews and retires a live session whose id is older than the window', async () => {
    const active = sessionAt(OLD_MS, {
      status: 'active',
      lastHeartbeatIso: new Date(NOW_MS - 1000).toISOString(),
      leaseUntilIso: new Date(NOW_MS + 60_000).toISOString(),
    });
    const adapter = await storeOf(kind, [active, ...recentRetired()]);
    const heartbeat = new HeartbeatOrchestratorSessionUseCase({ sessionRepo: adapter, clock: { nowIso: () => NOW } });
    expect(await heartbeat.heartbeatOrchestratorSession({ orchestratorId: OLD_ID }, TOKEN)).toMatchObject({ outcome: 'renewed' });
  });
});
