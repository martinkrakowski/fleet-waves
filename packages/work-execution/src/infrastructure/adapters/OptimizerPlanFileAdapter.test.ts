import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OptimizerPlan } from '../../application/ports/out/OptimizerPlanPort.out-port.js';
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

  it('keeps the previous plan when the rollback cannot put it back', async () => {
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
      // The rendering cannot be installed, and the kept-aside plan cannot be
      // put back under its name either.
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

    expect(await fs.readFile(latestPath, 'utf8')).toBe('previous plan');
    // Neither version of the plan is lost: the plan this write installed
    // stays under its name, and the plan the store held stays in the
    // optimizer directory.
    expect(JSON.parse(await fs.readFile(planPath, 'utf8'))).toEqual(PLAN);
    const storedFiles = await fs.readdir(optimizerDir);
    expect(storedFiles).toContain(LATEST_FILE_NAME);
    const keptAside = storedFiles.find((name) => name.startsWith('.plan-json-previous-')) ?? '';
    expect(keptAside).not.toBe('');
    expect(JSON.parse(await fs.readFile(path.join(optimizerDir, keptAside), 'utf8'))).toEqual(previousPlan);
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
