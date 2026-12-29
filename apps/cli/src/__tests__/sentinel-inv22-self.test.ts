import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { AdvisoryStoreAdapter, type AdvisoryCondition } from '@fleet/work-execution';

import { sentinelCommand } from '../sentinel.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-27T12:00:00.000Z';
const OVERDUE_OPEN = '2026-12-27T09:00:00.000Z';
const LAST_SEEN = '2026-12-27T11:00:00.000Z';
const MATERIAL = 'aaaaaaaaaaaaaaaa';

function condition(over: Partial<AdvisoryCondition> = {}): AdvisoryCondition {
  return {
    projectId: 'fleet-v2',
    invariantId: 'INV5',
    state: 'open',
    openedAtIso: OVERDUE_OPEN,
    lastVerdictAtIso: LAST_SEEN,
    lastFailAtIso: LAST_SEEN,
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

async function inv22Result(stateDir: string): Promise<{ readonly verdict: string; readonly evidence: readonly string[] }> {
  const out: string[] = [];
  const io: CliIo = { stdout: (text) => void out.push(text), stderr: () => undefined };
  await sentinelCommand(['invariants', '--json'], io, {
    stateDir,
    now: () => NOW,
    env: {
      FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service',
      FLEET_SENTINEL_WORKTREE_CLONE: stateDir,
      FLEET_SENTINEL_WORKTREE_LIMIT: '10',
      FLEET_SENTINEL_WORKTREE_FS: stateDir,
    },
  });
  const printed = JSON.parse(out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] };
  const result = printed.results.find((entry) => entry.id === 'INV22');
  expect(result).toBeDefined();
  return result!;
}

describe('the sentinel advisory age reading', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function dir(): string {
    const value = mkdtempSync(join(tmpdir(), 'sentinel-inv22-self-'));
    dirs.push(value);
    return value;
  }

  async function save(records: readonly AdvisoryCondition[]): Promise<string> {
    const stateDir = dir();
    const saved = await new AdvisoryStoreAdapter({ stateDir }).save(records, 'absent');
    expect(saved).toEqual({ outcome: 'saved', revision: 1 });
    return stateDir;
  }

  it("excludes INV22's own overdue advisory so INV22 recovers once other advisories clear", async () => {
    const stateDir = await save([condition({ invariantId: 'INV22' })]);

    await expect(inv22Result(stateDir)).resolves.toMatchObject({
      verdict: 'ok',
      evidence: ['open=0', 'acting=0', 'oldestMin=0', 'openLimitMin=120', 'actingLimitMin=1440'],
    });
  });

  it("still fails INV22 for another check's overdue advisory without counting INV22's own", async () => {
    const stateDir = await save([condition({ invariantId: 'INV5' }), condition({ invariantId: 'INV22' })]);

    await expect(inv22Result(stateDir)).resolves.toMatchObject({
      verdict: 'fail',
      evidence: ['open=1', 'acting=0', 'oldestMin=180', 'openLimitMin=120', 'actingLimitMin=1440'],
    });
  });
});
