// SX27 — `coordination grants-status` tests.
/**
 * The read-only standing-grant listing: it judges every standing grant
 * against a clock, names the owner items the expiries deserve, and refuses a
 * hostile flag or an unreadable store. It writes nothing, and what it prints
 * carries grant metadata only — no key path, no private key, no signature.
 */

import { describe, expect, it } from 'vitest';

import type { CoordinationRequestRecord } from '@fleet/operator-coordination';

import { coordinationCommands } from './coordination.js';
import { CliUsageError } from './payload.js';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';

const NOW = '2026-12-31T00:00:00.000Z';
const SCOPE = 'merge:import-shadow';
const REPOSITORY = { owner: 'org', repo: 'repo' };

/** The shape the listing answers with; the handler returns a JSON payload. */
interface GrantsStatusResult {
  readonly outcome: string;
  readonly reason?: string;
  readonly evaluatedAtIso?: string;
  readonly warnDays?: number;
  readonly unreadableCount?: number;
  readonly rows?: readonly Record<string, unknown>[];
  readonly notices?: readonly Record<string, unknown>[];
}

/** One stored coordination request: a standing shadow import grant by default. */
function grant(overrides: Partial<CoordinationRequestRecord> = {}): CoordinationRequestRecord {
  return {
    id: 'req-1',
    projectId: 'proj-1',
    kind: 'action-decision',
    state: 'approved',
    actionScope: SCOPE,
    expectedHeadSha: null,
    proposalDigest: 'digest-1',
    policyRevision: 'policy-1',
    decisionRevision: 'decision-1',
    grantId: 'grant-1',
    consumptions: [],
    acknowledgements: [],
    deliveryStatus: 'pending',
    deliveryGapReason: null,
    revision: 1,
    createdAtIso: '2026-01-01T00:00:00.000Z',
    updatedAtIso: '2026-01-01T00:00:00.000Z',
    shadowImportGrant: {
      repository: REPOSITORY,
      expiresAtIso: '2027-06-01T00:00:00.000Z',
    },
    ...overrides,
  };
}

/**
 * A runtime whose coordination store answers `listRequests` and remembers the
 * project it was asked for. The store carries no write method at all, so a
 * command that tried to write would fail the test.
 */
function runtimeOver(records: readonly CoordinationRequestRecord[]): {
  readonly runtime: FleetCliRuntime;
  readonly asked: (string | undefined)[];
} {
  const asked: (string | undefined)[] = [];
  const runtime = {
    coordination: {
      coordinationRequestRepository: {
        listRequests: async (projectId?: string) => {
          asked.push(projectId);
          return projectId === undefined
            ? records
            : records.filter((record) => record.projectId === projectId);
        },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, asked };
}

/** The listing's answer for one payload over one runtime. */
async function grantsStatus(
  payload: Record<string, unknown>,
  runtime: FleetCliRuntime,
): Promise<GrantsStatusResult> {
  const result = await coordinationCommands['grants-status'](payload, runtime);
  return result as GrantsStatusResult;
}

describe('coordination grants-status (SX27)', () => {
  it('classifies active, expiring, expired and revoked standing grants', async () => {
    const { runtime } = runtimeOver([
      grant({ id: 'req-active', grantId: 'grant-active' }),
      grant({
        id: 'req-expiring',
        grantId: 'grant-expiring',
        state: 'executing',
        shadowImportGrant: { repository: REPOSITORY, expiresAtIso: '2027-01-05T00:00:00.000Z' },
      }),
      grant({
        id: 'req-expired',
        grantId: 'grant-expired',
        state: 'expired',
        shadowImportGrant: { repository: REPOSITORY, expiresAtIso: '2026-12-30T00:00:00.000Z' },
      }),
      grant({ id: 'req-revoked', grantId: 'grant-revoked', state: 'cancelled' }),
    ]);

    const result = await grantsStatus({ nowIso: NOW }, runtime);

    expect(result.outcome).toBe('listed');
    expect(result.evaluatedAtIso).toBe(NOW);
    expect(result.warnDays).toBe(7);
    expect(result.unreadableCount).toBe(0);
    expect(result.rows).toEqual([
      {
        grantId: 'grant-active',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2027-06-01T00:00:00.000Z',
        status: 'active',
        daysRemaining: 152,
      },
      {
        grantId: 'grant-expired',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2026-12-30T00:00:00.000Z',
        status: 'expired',
        daysRemaining: 0,
      },
      {
        grantId: 'grant-expiring',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2027-01-05T00:00:00.000Z',
        status: 'expiring',
        daysRemaining: 5,
      },
      {
        grantId: 'grant-revoked',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2027-06-01T00:00:00.000Z',
        status: 'revoked',
        daysRemaining: null,
      },
    ]);
    expect(result.notices).toEqual([
      {
        key: 'grant-expired:grant-expired:2026-12-30T00:00:00.000Z',
        kind: 'grant-expired',
        grantId: 'grant-expired',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2026-12-30T00:00:00.000Z',
      },
      {
        key: 'grant-expiring:grant-expiring:2027-01-05T00:00:00.000Z',
        kind: 'grant-expiring',
        grantId: 'grant-expiring',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2027-01-05T00:00:00.000Z',
      },
    ]);
  });

  it('judges the grants against the given clock and warning window', async () => {
    const { runtime } = runtimeOver([
      grant({
        grantId: 'grant-window',
        shadowImportGrant: { repository: REPOSITORY, expiresAtIso: '2027-01-20T00:00:00.000Z' },
      }),
    ]);

    const active = await grantsStatus({ nowIso: NOW }, runtime);
    expect(active.rows).toEqual([
      {
        grantId: 'grant-window',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2027-01-20T00:00:00.000Z',
        status: 'active',
        daysRemaining: 20,
      },
    ]);
    expect(active.notices).toEqual([]);

    const warned = await grantsStatus({ nowIso: NOW, warnDays: '30' }, runtime);
    expect(warned.warnDays).toBe(30);
    expect(warned.rows?.[0]?.['status']).toBe('expiring');
    expect(warned.notices?.[0]?.['kind']).toBe('grant-expiring');

    const warnedByNumber = await grantsStatus({ nowIso: NOW, warnDays: 30 }, runtime);
    expect(warnedByNumber.warnDays).toBe(30);
    expect(warnedByNumber.rows?.[0]?.['status']).toBe('expiring');

    const lapsed = await grantsStatus({ nowIso: '2027-01-25T00:00:00.000Z' }, runtime);
    expect(lapsed.rows?.[0]?.['status']).toBe('expired');
    expect(lapsed.rows?.[0]?.['daysRemaining']).toBe(0);
    expect(lapsed.notices?.[0]?.['kind']).toBe('grant-expired');
  });

  it('skips requests that are no standing grant yet and counts an unreadable one', async () => {
    const { runtime } = runtimeOver([
      grant({ id: 'req-proposed', grantId: 'grant-proposed', state: 'proposed' }),
      grant({ id: 'req-awaiting', grantId: 'grant-awaiting', state: 'awaiting-decision' }),
      grant({ id: 'req-unknown', grantId: 'grant-unknown', state: 'unknown' }),
      grant({ id: 'req-cancelled', grantId: 'grant-cancelled', state: 'cancelled' }),
      grant({ id: 'req-plain', grantId: 'grant-plain', shadowImportGrant: undefined }),
      grant({ id: 'req-no-grant', grantId: null }),
    ]);

    const result = await grantsStatus({ nowIso: NOW }, runtime);

    expect(result.outcome).toBe('listed');
    expect(result.unreadableCount).toBe(1);
    expect(result.rows).toEqual([
      {
        grantId: 'grant-cancelled',
        scope: SCOPE,
        projectId: 'proj-1',
        expiresAtIso: '2027-06-01T00:00:00.000Z',
        status: 'revoked',
        daysRemaining: null,
      },
    ]);
    expect(result.notices).toEqual([]);
  });

  it('narrows the listing to one project', async () => {
    const runtime = createFleetCliRuntime({});
    const repository = runtime.coordination.coordinationRequestRepository;
    await repository.saveRequest(grant({ id: 'req-one', projectId: 'proj-1' }));
    await repository.saveRequest(
      grant({
        id: 'req-two',
        projectId: 'proj-2',
        grantId: 'grant-two',
        shadowImportGrant: { repository: REPOSITORY, expiresAtIso: '2027-06-01T00:00:00.000Z' },
      }),
    );

    const result = await grantsStatus({ project: 'proj-2', nowIso: NOW }, runtime);

    expect(result.outcome).toBe('listed');
    expect(result.rows?.map((row) => row['grantId'])).toEqual(['grant-two']);

    // A padded project id is trimmed before the store is asked.
    const padded = await grantsStatus({ project: '  proj-2  ', nowIso: NOW }, runtime);
    expect(padded.rows?.map((row) => row['grantId'])).toEqual(['grant-two']);

    const every = await grantsStatus({ nowIso: NOW }, runtime);
    expect(every.rows?.map((row) => row['grantId']).sort()).toEqual(['grant-1', 'grant-two']);
  });

  it('asks the store for the trimmed project id', async () => {
    const { runtime, asked } = runtimeOver([grant({ projectId: 'proj-1' })]);

    await grantsStatus({ project: '  proj-1  ', nowIso: NOW }, runtime);
    expect(asked).toEqual(['proj-1']);

    await grantsStatus({ nowIso: NOW }, runtime);
    expect(asked).toEqual(['proj-1', undefined]);
  });

  it('refuses a malformed project, warning window or clock', async () => {
    const { runtime, asked } = runtimeOver([]);

    await expect(grantsStatus({ project: 'not a project' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ project: '' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ project: '   ' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ project: 'a'.repeat(129) }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ warnDays: 0 }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ warnDays: 91 }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ warnDays: 'abc' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ warnDays: '7.5' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ nowIso: 'not-an-instant' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ nowIso: '' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ nowIso: '   ' }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ nowIso: '2026-02-30T00:00:00Z' }, runtime)).rejects.toThrow(
      CliUsageError,
    );

    // A refused flag never reaches the store.
    expect(asked).toEqual([]);
  });

  it('refuses a project that is not a text value', async () => {
    const { runtime, asked } = runtimeOver([grant({ projectId: 'true' })]);

    // A boolean (or a number) under `--project` is a wrong input type, not the
    // project named "true": it is refused instead of narrowing the listing to
    // a project the caller never named.
    await expect(grantsStatus({ project: true }, runtime)).rejects.toThrow(
      /'--project' must be a text value/,
    );
    await expect(grantsStatus({ project: false }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ project: 7 }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ project: null }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ project: ['proj-1'] }, runtime)).rejects.toThrow(CliUsageError);
    await expect(grantsStatus({ project: { id: 'proj-1' } }, runtime)).rejects.toThrow(CliUsageError);

    // A refused flag never reaches the store.
    expect(asked).toEqual([]);
  });

  it('refuses an unreadable store instead of listing no grants', async () => {
    const runtime = {
      coordination: {
        coordinationRequestRepository: {
          listRequests: async () => {
            throw new Error('the store is unreadable');
          },
        },
      },
    } as unknown as FleetCliRuntime;

    const result = await grantsStatus({ nowIso: NOW }, runtime);

    expect(result).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    expect(result.rows).toBeUndefined();
  });

  it('carries grant metadata only', async () => {
    const { runtime } = runtimeOver([
      grant({
        grantId: 'grant-active',
        shadowImportGrant: { repository: REPOSITORY, expiresAtIso: '2027-01-05T00:00:00.000Z' },
      }),
    ]);

    const result = await grantsStatus({ nowIso: NOW }, runtime);

    expect(Object.keys(result).sort()).toEqual([
      'evaluatedAtIso',
      'notices',
      'outcome',
      'rows',
      'unreadableCount',
      'warnDays',
    ]);
    for (const row of result.rows ?? []) {
      expect(Object.keys(row).sort()).toEqual([
        'daysRemaining',
        'expiresAtIso',
        'grantId',
        'projectId',
        'scope',
        'status',
      ]);
    }
    for (const notice of result.notices ?? []) {
      expect(Object.keys(notice).sort()).toEqual([
        'expiresAtIso',
        'grantId',
        'key',
        'kind',
        'projectId',
        'scope',
      ]);
    }
  });
});
