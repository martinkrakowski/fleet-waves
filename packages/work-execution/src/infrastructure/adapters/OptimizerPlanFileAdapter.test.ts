import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OptimizerPlan } from '../../application/ports/out/OptimizerPlanPort.out-port.js';
import { planWaves } from '../../domain/wave-planner.js';
import { OptimizerPlanFileAdapter } from './OptimizerPlanFileAdapter.adapter.js';

const NOW = '2026-10-27T10:00:00.000Z';
const PLAN_FILE_NAME = 'plan-20261027T100000000Z.json';
const LATEST_FILE_NAME = 'plan-latest.md';
const PRIVATE_CONTENT = 'PRIVATE-CONTENT-MUST-NOT-BE-RENDERED';

const PLAN: OptimizerPlan = {
  generatedAt: NOW,
  assumedCapacity: {
    freeSlots: 2,
    hosts: 1,
  },
  waves: [
    { index: 1, unitIds: ['unit-a', 'unit-b'], prerequisites: [] },
    { index: 2, unitIds: ['unit-c'], prerequisites: ['unit-a'] },
  ],
  held: ['unit-held'],
  blocked: [{ unitId: 'unit-blocked', reason: 'no-capacity', blockedBy: undefined }],
  conflicts: [
    {
      unitA: 'unit-a',
      unitB: 'unit-b',
      sharedPaths: [PRIVATE_CONTENT],
      reason: 'owned-path-overlap',
    },
  ],
  unlockAmendments: [
    {
      unitId: 'unit-amend',
      field: 'ownedPaths',
      oldValue: [PRIVATE_CONTENT],
      newValue: [],
      reason: 'barrel-remove-owned',
      note: undefined,
    },
  ],
  unlockBatches: [
    {
      hotFile: PRIVATE_CONTENT,
      unitIds: ['unit-batch-a', 'unit-batch-b'],
      reason: 'batch-hot-file-unit',
    },
  ],
  stale: [{ unitId: 'unit-stale', code: 'already-merged', severity: 'close' }],
  briefLint: [{ unitId: 'unit-lint', code: 'missing-venue', severity: 'error' }],
  capacityNotices: [{ host: 'private-host-id', code: 'host-added', from: 0, to: 1 }],
  seatSuggestions: [
    {
      unitId: 'unit-seat',
      action: 'split',
      reason: 'park-loop',
      seat: 'seat-a',
      hint: 'sonnet-first',
    },
  ],
};

const EXPECTED_MARKDOWN = `# Optimizer plan

## Waves
- wave 1: unit-a, unit-b
- wave 2: unit-c

## Held units
- unit-held

## Blocked units
- unit-blocked: no-capacity

## Conflicts
- unit-a, unit-b: owned-path-overlap

## Unlock amendments
- unit-amend: barrel-remove-owned

## Unlock batches
- unit-batch-a, unit-batch-b: batch-hot-file-unit

## Stale findings
- unit-stale: already-merged

## Brief lint findings
- unit-lint: missing-venue

## Capacity notices
- host-added

## Seat suggestions
- unit-seat: action=split reason=park-loop
`;

describe('OptimizerPlanFileAdapter', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-optimizer-plan-test-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('writes plan-ts.json and plan-latest.md under the optimizer directory', async () => {
    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });

    expect(await adapter.writePlan(PLAN, NOW)).toEqual({ ok: true });

    const optimizerDir = path.join(tempDir, 'optimizer');
    expect((await fs.readdir(optimizerDir)).sort()).toEqual([PLAN_FILE_NAME, LATEST_FILE_NAME].sort());
    expect(JSON.parse(await fs.readFile(path.join(optimizerDir, PLAN_FILE_NAME), 'utf8'))).toEqual(PLAN);
  });

  it('renders only unit ids and codes into the markdown', async () => {
    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });

    expect(await adapter.writePlan(PLAN, NOW)).toEqual({ ok: true });

    const markdown = await fs.readFile(path.join(tempDir, 'optimizer', LATEST_FILE_NAME), 'utf8');
    expect(markdown).toBe(EXPECTED_MARKDOWN);
    expect(markdown).not.toContain(PRIVATE_CONTENT);
    expect(markdown).not.toContain('private-host-id');
    expect(markdown).not.toContain('seat-a');
  });

  it('writes nothing outside the optimizer directory', async () => {
    const sentinel = path.join(tempDir, 'sentinel.txt');
    await fs.writeFile(sentinel, 'unchanged', 'utf8');
    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });

    expect(await adapter.writePlan(PLAN, NOW)).toEqual({ ok: true });

    expect((await fs.readdir(tempDir)).sort()).toEqual(['optimizer', 'sentinel.txt']);
    expect((await fs.readdir(path.join(tempDir, 'optimizer'))).sort()).toEqual(
      [PLAN_FILE_NAME, LATEST_FILE_NAME].sort(),
    );
    expect(await fs.readFile(sentinel, 'utf8')).toBe('unchanged');
  });

  it('refuses a bad timestamp, an oversized plan and an uncreatable directory without leaving files', async () => {
    const badTimestampState = path.join(tempDir, 'bad-timestamp-state');
    const badTimestampAdapter = new OptimizerPlanFileAdapter({ stateDir: badTimestampState });

    expect(await badTimestampAdapter.writePlan(PLAN, '2026-10-27T10:00:00')).toEqual({
      ok: false,
      reason: 'plan-not-written',
    });
    await expect(fs.access(badTimestampState)).rejects.toMatchObject({ code: 'ENOENT' });

    const oversizedState = path.join(tempDir, 'oversized-state');
    const oversizedAdapter = new OptimizerPlanFileAdapter({ stateDir: oversizedState });
    const oversizedPlan: OptimizerPlan = {
      ...PLAN,
      held: ['x'.repeat(4 * 1024 * 1024 + 1)],
    };

    expect(await oversizedAdapter.writePlan(oversizedPlan, NOW)).toEqual({
      ok: false,
      reason: 'plan-not-written',
    });
    await expect(fs.access(oversizedState)).rejects.toMatchObject({ code: 'ENOENT' });

    const blocker = path.join(tempDir, 'blocker');
    await fs.writeFile(blocker, 'not a directory', 'utf8');
    const uncreatableState = path.join(blocker, 'state');
    const uncreatableAdapter = new OptimizerPlanFileAdapter({ stateDir: uncreatableState });

    expect(await uncreatableAdapter.writePlan(PLAN, NOW)).toEqual({
      ok: false,
      reason: 'plan-not-written',
    });
    expect(await fs.readFile(blocker, 'utf8')).toBe('not a directory');
    expect(await fs.readdir(tempDir)).toEqual(['blocker']);
  });

  it('keeps the previous plan-latest when a write fails', async () => {
    const optimizerDir = path.join(tempDir, 'optimizer');
    await fs.mkdir(optimizerDir);
    const latestPath = path.join(optimizerDir, LATEST_FILE_NAME);
    await fs.writeFile(latestPath, 'previous plan', 'utf8');

    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (newPath === latestPath) {
        throw new Error('rename refused');
      }
      return realRename(oldPath, newPath);
    });

    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await adapter.writePlan(PLAN, NOW)).toEqual({
      ok: false,
      reason: 'plan-not-written',
    });
    expect(await fs.readFile(latestPath, 'utf8')).toBe('previous plan');
    expect((await fs.readdir(optimizerDir)).sort()).toEqual([LATEST_FILE_NAME]);
  });

  it('rolls the versioned plan back when the write fails', async () => {
    const optimizerDir = path.join(tempDir, 'optimizer');
    await fs.mkdir(optimizerDir);
    const planPath = path.join(optimizerDir, PLAN_FILE_NAME);
    const previousPlan: OptimizerPlan = { ...PLAN, generatedAt: '2026-10-26T09:00:00.000Z' };
    await fs.writeFile(planPath, JSON.stringify(previousPlan), 'utf8');
    const latestPath = path.join(optimizerDir, LATEST_FILE_NAME);
    await fs.writeFile(latestPath, 'previous plan', 'utf8');

    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (newPath === latestPath) {
        throw new Error('rename refused');
      }
      return realRename(oldPath, newPath);
    });

    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await adapter.writePlan(PLAN, NOW)).toEqual({
      ok: false,
      reason: 'plan-not-written',
    });

    expect(await fs.readFile(latestPath, 'utf8')).toBe('previous plan');
    expect((await fs.readdir(optimizerDir)).sort()).toEqual([PLAN_FILE_NAME, LATEST_FILE_NAME].sort());
    expect(JSON.parse(await fs.readFile(planPath, 'utf8'))).toEqual(previousPlan);
  });

  it('never leaves a new plan beside another plan rendering when the rollback fails', async () => {
    const optimizerDir = path.join(tempDir, 'optimizer');
    await fs.mkdir(optimizerDir);
    const planPath = path.join(optimizerDir, PLAN_FILE_NAME);
    const previousPlan: OptimizerPlan = { ...PLAN, generatedAt: '2026-10-26T09:00:00.000Z' };
    await fs.writeFile(planPath, JSON.stringify(previousPlan), 'utf8');
    const latestPath = path.join(optimizerDir, LATEST_FILE_NAME);
    await fs.writeFile(latestPath, 'previous plan', 'utf8');

    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const source = String(oldPath);
      if (String(newPath) === latestPath || source.includes('plan-json-previous')) {
        throw new Error('rename refused');
      }
      return realRename(oldPath, newPath);
    });

    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await adapter.writePlan(PLAN, NOW)).toEqual({
      ok: false,
      reason: 'plan-not-written',
    });

    // The new plan and the old rendering are never left together, and the
    // plan the store held is still on disk.
    const storedFiles = await fs.readdir(optimizerDir);
    expect(storedFiles).not.toContain(LATEST_FILE_NAME);
    const held = storedFiles.find((name) => name.startsWith('.plan-json-previous-')) ?? '';
    expect(held).not.toBe('');
    expect(JSON.parse(await fs.readFile(path.join(optimizerDir, held), 'utf8'))).toEqual(previousPlan);
  });

  it('never has the stored plan name absent while a write replaces it', async () => {
    const optimizerDir = path.join(tempDir, 'optimizer');
    await fs.mkdir(optimizerDir);
    const planPath = path.join(optimizerDir, PLAN_FILE_NAME);
    await fs.writeFile(planPath, JSON.stringify({ ...PLAN, generatedAt: '2026-10-26T09:00:00.000Z' }), 'utf8');

    const realRename = fs.rename.bind(fs);
    const missingAtRename: boolean[] = [];
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      missingAtRename.push(await fs.access(planPath).then(() => false, () => true));
      return realRename(oldPath, newPath);
    });

    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await adapter.writePlan(PLAN, NOW)).toEqual({ ok: true });
    expect(missingAtRename.length).toBeGreaterThan(0);
    expect(missingAtRename.every((missing) => !missing)).toBe(true);
    expect((await fs.readdir(optimizerDir)).sort()).toEqual([PLAN_FILE_NAME, LATEST_FILE_NAME].sort());
  });

  it('keys two spellings of one instant alike and two instants apart', async () => {
    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    const optimizerDir = path.join(tempDir, 'optimizer');

    expect(await adapter.writePlan(PLAN, '2026-10-27T10:00:00+03:00')).toEqual({ ok: true });
    expect(await adapter.writePlan(PLAN, '2026-10-27T10:00:00-03:00')).toEqual({ ok: true });
    expect((await fs.readdir(optimizerDir)).sort()).toEqual(
      ['plan-20261027T070000000Z.json', 'plan-20261027T130000000Z.json', LATEST_FILE_NAME].sort(),
    );

    expect(await adapter.writePlan(PLAN, '2026-10-27T13:00:00.0000Z')).toEqual({ ok: true });
    expect(await adapter.writePlan(PLAN, '2026-10-27T10:00:00.000123456-03:00')).toEqual({ ok: true });
    expect((await fs.readdir(optimizerDir)).sort()).toEqual(
      [
        'plan-20261027T070000000Z.json',
        'plan-20261027T130000000Z.json',
        'plan-20261027T130000000123456Z.json',
        LATEST_FILE_NAME,
      ].sort(),
    );
  });

  it('refuses an instant that is not a calendar date-time', async () => {
    const refused = [
      '2026-02-30T10:00:00Z',
      '2026-02-29T10:00:00Z',
      '2026-13-01T10:00:00Z',
      '2026-10-27T24:00:00Z',
      '2026-10-27T10:60:00Z',
      '2026-10-27T10:00:00+24:00',
      '2026-10-27T10:00:00+03:60',
      '2026-10-27 10:00:00Z',
      '0000-01-01T00:00:00+01:00',
      '',
    ];
    for (const instant of refused) {
      const state = path.join(tempDir, `state-${refused.indexOf(instant)}`);
      const adapter = new OptimizerPlanFileAdapter({ stateDir: state });
      expect(await adapter.writePlan(PLAN, instant), instant).toEqual({ ok: false, reason: 'plan-not-written' });
      await expect(fs.access(state)).rejects.toMatchObject({ code: 'ENOENT' });
    }

    const accepted = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await accepted.writePlan(PLAN, '2028-02-29T23:59:59-02:00')).toEqual({ ok: true });
    expect(await fs.readdir(path.join(tempDir, 'optimizer'))).toContain('plan-20280301T015959000Z.json');
  });

  it('refuses a plan whose rendered field holds a line break or control character', async () => {
    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    const badIds = ['unit-a\n## Waves\n- wave 9: x', 'unit\r', 'unit\u0000', 'unit\u2028b', 'unit\u0085', ''];
    for (const bad of badIds) {
      const plans: OptimizerPlan[] = [
        { ...PLAN, held: [bad] },
        { ...PLAN, waves: [{ index: 1, unitIds: [bad], prerequisites: [] }] },
        { ...PLAN, blocked: [{ unitId: 'unit-b', reason: bad as never, blockedBy: undefined }] },
        { ...PLAN, capacityNotices: [{ host: 'h', code: bad as never, from: 0, to: 1 }] },
      ];
      for (const plan of plans) {
        expect(await adapter.writePlan(plan, NOW)).toEqual({ ok: false, reason: 'plan-not-written' });
      }
    }
    await expect(fs.access(path.join(tempDir, 'optimizer', LATEST_FILE_NAME))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('renders the plan the real wave planner produces', async () => {
    const unit = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      repository: 'fleet-v2',
      ownedPaths: [`packages/${id}/src/`],
      dependsOn: [],
      tier: 1,
      venue: 'fleet-v2',
      seatHints: [],
      status: 'queued',
      briefFile: `briefs/${id}.md`,
      ...overrides,
    });
    const planned = planWaves(
      {
        units: [
          unit('unit-a'),
          unit('unit-b', { ownedPaths: ['packages/unit-a/src/'] }),
          unit('unit-c', { dependsOn: ['unit-a'] }),
          unit('unit-d', { status: 'active' }),
        ],
        freeSlots: 2,
        criticalPath: [],
        scores: [],
      },
      types.isProxy,
    );
    if (!planned.ok) {
      throw new Error('expected a plan');
    }
    const plan: OptimizerPlan = {
      ...PLAN,
      assumedCapacity: { freeSlots: planned.plan.assumedFreeSlots, hosts: 1 },
      waves: planned.plan.waves,
      held: planned.plan.held,
      blocked: planned.plan.blocked,
      conflicts: [],
      unlockAmendments: [],
      unlockBatches: [],
      stale: [],
      briefLint: [],
      capacityNotices: [],
      seatSuggestions: [],
    };

    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await adapter.writePlan(plan, NOW)).toEqual({ ok: true });

    const markdown = await fs.readFile(path.join(tempDir, 'optimizer', LATEST_FILE_NAME), 'utf8');
    for (const wave of planned.plan.waves) {
      expect(markdown).toContain(`- wave ${wave.index}: ${wave.unitIds.join(', ')}`);
    }
    expect(markdown).toContain('## Held units\n- unit-d\n');
    expect(JSON.parse(await fs.readFile(path.join(tempDir, 'optimizer', PLAN_FILE_NAME), 'utf8'))).toEqual(
      JSON.parse(JSON.stringify(plan)),
    );
  });

  it('puts the previous plan back when installing the new one fails', async () => {
    const optimizerDir = path.join(tempDir, 'optimizer');
    await fs.mkdir(optimizerDir);
    const planPath = path.join(optimizerDir, PLAN_FILE_NAME);
    const previousPlan: OptimizerPlan = { ...PLAN, generatedAt: '2026-10-26T09:00:00.000Z' };
    await fs.writeFile(planPath, JSON.stringify(previousPlan), 'utf8');
    const latestPath = path.join(optimizerDir, LATEST_FILE_NAME);
    await fs.writeFile(latestPath, 'previous plan', 'utf8');

    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const source = String(oldPath);
      // Only the rename that installs the new plan is refused; the one that
      // puts the kept-aside plan back is not.
      if (source.includes('.plan-json-') && !source.includes('plan-json-previous')) {
        throw new Error('rename refused');
      }
      return realRename(oldPath, newPath);
    });

    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await adapter.writePlan(PLAN, NOW)).toEqual({
      ok: false,
      reason: 'plan-not-written',
    });

    expect(await fs.readFile(latestPath, 'utf8')).toBe('previous plan');
    expect((await fs.readdir(optimizerDir)).sort()).toEqual([PLAN_FILE_NAME, LATEST_FILE_NAME].sort());
    expect(JSON.parse(await fs.readFile(planPath, 'utf8'))).toEqual(previousPlan);
  });

  it('replaces a plan stored under the same timestamp', async () => {
    const optimizerDir = path.join(tempDir, 'optimizer');
    await fs.mkdir(optimizerDir);
    const planPath = path.join(optimizerDir, PLAN_FILE_NAME);
    const previousPlan: OptimizerPlan = { ...PLAN, generatedAt: '2026-10-26T09:00:00.000Z' };
    await fs.writeFile(planPath, JSON.stringify(previousPlan), 'utf8');

    const adapter = new OptimizerPlanFileAdapter({ stateDir: tempDir });
    expect(await adapter.writePlan(PLAN, NOW)).toEqual({ ok: true });

    expect((await fs.readdir(optimizerDir)).sort()).toEqual([PLAN_FILE_NAME, LATEST_FILE_NAME].sort());
    expect(JSON.parse(await fs.readFile(planPath, 'utf8'))).toEqual(PLAN);
  });
});
