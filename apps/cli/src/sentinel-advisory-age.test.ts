import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdvisoryStoreAdapter, InvariantSnapshotAdapter, type AdvisoryCondition } from '@fleet/work-execution';

import { sentinelCommand } from './sentinel.js';
import type { CliIo } from './index.js';

const NOW = '2026-12-27T12:00:00.000Z';
const MATERIAL = 'aaaaaaaaaaaaaaaa';

function condition(over: Partial<AdvisoryCondition> = {}): AdvisoryCondition {
  return {
    projectId: 'fleet-v2',
    invariantId: 'INV1',
    state: 'open',
    openedAtIso: '2026-12-27T09:00:00.000Z',
    lastVerdictAtIso: '2026-12-27T11:00:00.000Z',
    lastFailAtIso: '2026-12-27T11:00:00.000Z',
    consecutiveFails: 3,
    consecutiveOk: 0,
    materialSignature: MATERIAL,
    lastAskedAtIso: null,
    lastAskedSignature: null,
    askCount: 0,
    acknowledgedAtIso: null,
    actingAtIso: null,
    lastPlaybookResult: null,
    playbookResultAtIso: null,
    recoveredAtIso: null,
    staleAtIso: null,
    ...over,
  };
}

function capture(): CliIo {
  return { stdout: () => undefined, stderr: () => undefined };
}

describe('the sentinel advisory age reading', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function dir(): string {
    const value = mkdtempSync(join(tmpdir(), 'sentinel-advisory-age-'));
    dirs.push(value);
    return value;
  }

  async function snapshotOf(stateDir: string | undefined): Promise<Record<string, unknown>> {
    const probeDir = stateDir ?? dir();
    const read = vi.spyOn(InvariantSnapshotAdapter.prototype, 'read');
    await sentinelCommand(['invariants'], capture(), {
      ...(stateDir === undefined ? {} : { stateDir }),
      now: () => NOW,
      env: {
        FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service',
        FLEET_SENTINEL_WORKTREE_CLONE: probeDir,
        FLEET_SENTINEL_WORKTREE_LIMIT: '10',
        FLEET_SENTINEL_WORKTREE_FS: probeDir,
      },
    });
    const answer = (await read.mock.results.at(-1)?.value) as
      | { readonly ok: true; readonly snapshot: Record<string, unknown> }
      | undefined;
    expect(answer?.ok).toBe(true);
    return answer?.snapshot ?? {};
  }

  it('an unreadable advisory store is unavailable and never empty', async () => {
    const unconfigured = await snapshotOf(undefined);
    expect(unconfigured.advisoryAge).toEqual({ unavailable: true });

    const stateDir = dir();
    expect((await snapshotOf(stateDir)).advisoryAge).toEqual([]);
    mkdirSync(join(stateDir, 'sentinel'), { recursive: true });
    const storePath = join(stateDir, 'sentinel', 'advisories.json');
    writeFileSync(storePath, 'not json');

    const snapshot = await snapshotOf(stateDir);

    expect(snapshot.advisoryAge).toEqual({ unavailable: true });
    expect(snapshot.advisoryAge).not.toEqual([]);
    expect(readFileSync(storePath, 'utf8')).toBe('not json');
    expect(readdirSync(join(stateDir, 'sentinel'))).not.toContain('doctor.lock');
  });

  it('the sentinel command feeds the stored advisories to the snapshot', async () => {
    const stateDir = dir();
    const stored = [
      condition(),
      condition({
        invariantId: 'INV2',
        state: 'acting',
        openedAtIso: '2026-12-27T08:00:00.000Z',
        actingAtIso: '2026-12-27T10:00:00.000Z',
        lastPlaybookResult: 'private-advisory-text',
        playbookResultAtIso: '2026-12-27T10:00:00.000Z',
      }),
    ];
    expect(await new AdvisoryStoreAdapter({ stateDir }).save(stored, 'absent')).toEqual({
      outcome: 'saved',
      revision: 1,
    });
    const storePath = join(stateDir, 'sentinel', 'advisories.json');
    const envelope = JSON.parse(readFileSync(storePath, 'utf8')) as {
      readonly schemaVersion: number;
      readonly revision: number;
      readonly records: unknown[];
    };
    envelope.records.push({
      ...condition(),
      invariantId: 'INV999',
      lastPlaybookResult: 'unknown-private-text',
    });
    writeFileSync(storePath, JSON.stringify({ ...envelope, revision: envelope.revision + 1 }));

    const snapshot = await snapshotOf(stateDir);

    expect(snapshot.advisoryAge).toEqual([
      { state: 'open', openedAtIso: '2026-12-27T09:00:00.000Z', actingAtIso: null },
      { state: 'acting', openedAtIso: '2026-12-27T08:00:00.000Z', actingAtIso: '2026-12-27T10:00:00.000Z' },
      { state: 'open', openedAtIso: '2026-12-27T09:00:00.000Z', actingAtIso: null },
    ]);
    expect(JSON.stringify(snapshot.advisoryAge)).not.toContain('private-advisory-text');
    expect(JSON.stringify(snapshot.advisoryAge)).not.toContain('unknown-private-text');
    expect(JSON.stringify(snapshot.advisoryAge)).not.toContain('INV1');
    expect(JSON.stringify(snapshot.advisoryAge)).not.toContain('INV999');
  });
});
