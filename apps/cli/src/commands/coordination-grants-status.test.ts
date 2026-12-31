// SX27 — `coordination grants-status` tests.
/**
 * The read-only standing-grant listing: it judges every standing grant
 * against a clock, names the owner items the expiries deserve, and refuses a
 * hostile flag or an unreadable store. It writes nothing, and what it prints
 * carries grant metadata only — no key path, no private key, no signature.
 */

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { CoordinationRequestRecord } from '@fleet/operator-coordination';

import { coordinationCommands } from './coordination.js';
import { CliUsageError } from './payload.js';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';

const NOW = '2026-12-31T00:00:00.000Z';
const SCOPE = 'merge:import-shadow';
const REPOSITORY = { owner: 'org', repo: 'repo' };

/** The shape the listing answers with; the handler returns a JSON payload. */
interface GrantsStatusResult {
  readonly outcome: string;
  readonly reason?: string;
  readonly store?: string;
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
 * A runtime whose coordination store answers `readRequests` and remembers the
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
      coordinationRequestReadRepository: {
        readRequests: async (projectId?: string) => {
          asked.push(projectId);
          return {
            store: 'present',
            records:
              projectId === undefined
                ? records
                : records.filter((record) => record.projectId === projectId),
          };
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
    const stateDir = mkdtempSync(join(tmpdir(), 'grants-status-project-'));
    onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
    const runtime = createFleetCliRuntime({ stateDir });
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
        coordinationRequestReadRepository: {
          readRequests: async () => {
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
      'store',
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

const STORE_FILE = 'coordination-requests.json';

/** Every entry under a folder with its bytes, so that a read can be shown to have changed nothing. */
function snapshot(folder: string): readonly (readonly [string, string])[] {
  return (readdirSync(folder, { recursive: true }) as string[]).sort().map((name) => {
    const path = join(folder, name);
    return [name, lstatSync(path).isFile() ? readFileSync(path).toString('base64') : 'no-file'] as const;
  });
}

describe('coordination grants-status over real files', () => {
  let root: string;

  beforeEach(() => {
    vi.stubEnv('FLEET_STATE_DIR', '');
    root = mkdtempSync(join(tmpdir(), 'grants-status-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** Runs the command through the CLI entry point, with a composed runtime of its own. */
  async function run(
    stateDir: string | undefined,
    ...flags: string[]
  ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
    let stdout = '';
    let stderr = '';
    const code = await runCli(
      [
        ...(stateDir === undefined ? [] : ['--state-dir', stateDir]),
        'coordination',
        'grants-status',
        ...flags,
      ],
      { stdout: (text) => void (stdout += text), stderr: (text) => void (stderr += text) },
    );
    return { code, stdout, stderr };
  }

  it('refuses without a state directory', async () => {
    const { code, stdout } = await run(undefined);

    expect(JSON.parse(stdout)).toEqual({ outcome: 'refused', reason: 'state-dir-required' });
    expect(code).toBe(1);
  });

  it('refuses a state directory that does not exist and does not create it', async () => {
    const { code, stdout } = await run(join(root, 'mistyped'));

    expect(JSON.parse(stdout)).toEqual({ outcome: 'refused', reason: 'state-dir-missing' });
    expect(code).toBe(1);
    expect(snapshot(root)).toEqual([]);
  });

  it('refuses a state directory that is a file and leaves the file as it is', async () => {
    writeFileSync(join(root, 'file'), 'text');
    const before = snapshot(root);

    const { code, stdout } = await run(join(root, 'file'));

    expect(JSON.parse(stdout)).toEqual({ outcome: 'refused', reason: 'state-dir-missing' });
    expect(code).toBe(1);
    expect(snapshot(root)).toEqual(before);
  });

  it('names the store absent in an existing state directory without the file', async () => {
    const { code, stdout } = await run(root);

    expect(JSON.parse(stdout)).toMatchObject({ outcome: 'listed', store: 'absent', rows: [] });
    expect(code).toBe(0);
    expect(snapshot(root)).toEqual([]);
  });

  it('lists an existing empty store as present without grants', async () => {
    writeFileSync(join(root, STORE_FILE), '[]');
    const before = snapshot(root);

    const { code, stdout } = await run(root);

    expect(JSON.parse(stdout)).toMatchObject({ outcome: 'listed', store: 'present', rows: [] });
    expect(code).toBe(0);
    expect(snapshot(root)).toEqual(before);
  });

  it('lists a stored grant and leaves the folder byte-identical', async () => {
    writeFileSync(join(root, STORE_FILE), JSON.stringify([grant()]));
    const before = snapshot(root);

    const { code, stdout } = await run(root, '--now-iso', NOW);

    expect(JSON.parse(stdout)).toMatchObject({
      outcome: 'listed',
      store: 'present',
      rows: [{ grantId: 'grant-1', status: 'active' }],
    });
    expect(code).toBe(0);
    expect(snapshot(root)).toEqual(before);
  });

  it.each([
    ['cut-off JSON', '[{"id":"req-1"'],
    ['a zero-byte file', ''],
    ['an invalid record', '[{"id":"req-1"}]'],
  ])('refuses a store holding %s, with no copy written and no older copy removed', async (_name, text) => {
    writeFileSync(join(root, STORE_FILE), text);
    for (let index = 0; index < 12; index += 1) {
      // The names the writable store gives its copies, so that it would prune the oldest.
      const name = `202601${String(index + 1).padStart(2, '0')}T000000.000Z-1.${'a'.repeat(12)}`;
      mkdirSync(join(root, 'quarantine'), { recursive: true });
      writeFileSync(join(root, 'quarantine', `${STORE_FILE}.${name}`), `copy ${index}`);
    }
    const before = snapshot(root);

    const { code, stdout } = await run(root);

    expect(JSON.parse(stdout)).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    expect(code).toBe(1);
    expect(snapshot(root)).toEqual(before);
  });

  it.each([
    ['an unknown flag', ['--warn-day', '3']],
    ['an unknown --json key', ['--json', '{"projectId":"proj-1"}']],
  ])('refuses %s as a usage error', async (_name, flags) => {
    const { code, stdout, stderr } = await run(root, ...flags);

    expect(code).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain('does not accept');
  });

  it.each([' 007 ', '007', '07', ' 7', '7 ', '+7', '7.0', '0x7', ''])(
    'refuses --warn-days %j as a usage error',
    async (value) => {
      const { code, stdout } = await run(root, `--warn-days=${value}`);

      expect(code).toBe(2);
      expect(stdout).toBe('');
    },
  );

  it.each(['1', '90'])('accepts --warn-days %s', async (value) => {
    const { code, stdout } = await run(root, '--warn-days', value);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ warnDays: Number(value) });
  });
});
