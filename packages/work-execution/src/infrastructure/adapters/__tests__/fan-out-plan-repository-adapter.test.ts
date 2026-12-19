import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FAN_OUT_PLAN_MAX_BYTES,
  FAN_OUT_PLAN_MAX_COUNT,
} from '../../../application/ports/out/FanOutPlanRepositoryPort.out-port.js';
import { createFanOutPlanRecord } from '../../../domain/fan-out-plan.js';
import type { FanOutPlanRecord } from '../../../domain/fan-out-plan.js';
import { FanOutPlanRepositoryAdapter } from '../FanOutPlanRepositoryAdapter.adapter.js';

const NOW = '2026-12-17T10:00:00.000Z';

/** A secret-shaped id built from parts, so this file never carries a secret-shaped literal. */
const secretShapedId = `gh${'p_'}${'A'.repeat(30)}`;

function planInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    planId: 'plan-001',
    chainName: 'example-chain',
    parts: [
      { partId: 'part-a', workOrderId: 'wo-a', landsAfter: ['part-b'] },
      { partId: 'part-b', workOrderId: 'wo-b', landsAfter: ['part-c'] },
      { partId: 'part-c', workOrderId: 'wo-c', landsAfter: [] },
    ],
    createdAtIso: NOW,
    ...overrides,
  };
}

function recordOf(overrides: Record<string, unknown> = {}): FanOutPlanRecord {
  const created = createFanOutPlanRecord(planInput(overrides));
  if (!created.ok) throw new Error('setup');
  return created.record;
}

function planFile(stateDir: string, planId: string): string {
  const key = createHash('sha256').update(planId).digest('hex');
  return path.join(stateDir, 'fan-out-plans', `${key}.json`);
}

/** A second valid plan under a different id, carrying the `workOrderId` in one of its parts. */
function planWithWorkOrder(planId: string, workOrderId: string): FanOutPlanRecord {
  return recordOf({
    planId,
    parts: [
      { partId: 'q-a', workOrderId, landsAfter: [] },
      { partId: 'q-b', workOrderId: `${workOrderId}-z`, landsAfter: [] },
    ],
  });
}

describe.each([['memory'], ['file']] as const)('FanOutPlanRepositoryAdapter (%s)', (mode) => {
  let stateDir: string;
  let adapter: FanOutPlanRepositoryAdapter;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-plans-'));
    adapter = mode === 'file' ? new FanOutPlanRepositoryAdapter({ stateDir }) : new FanOutPlanRepositoryAdapter();
  });
  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  it('saves a plan and finds it by plan id and by work-order id', async () => {
    const record = recordOf();
    expect(await adapter.savePlan(record)).toEqual({ outcome: 'saved' });
    expect(await adapter.findPlanById('plan-001')).toEqual({ status: 'ok', record });
    expect(await adapter.findPlanByWorkOrderId('wo-a')).toEqual({ status: 'ok', record });
    expect(await adapter.findPlanByWorkOrderId('wo-c')).toEqual({ status: 'ok', record });
    expect(await adapter.findPlanById('plan-absent')).toEqual({ status: 'not-found' });
    expect(await adapter.findPlanByWorkOrderId('wo-absent')).toEqual({ status: 'not-found' });
  });

  it('a repeat save of the identical plan is already-saved and a different plan under the same id is refused', async () => {
    const record = recordOf();
    expect(await adapter.savePlan(record)).toEqual({ outcome: 'saved' });
    expect(await adapter.savePlan(recordOf())).toEqual({ outcome: 'already-saved' });
    const different = recordOf({
      parts: [
        { partId: 'part-a', workOrderId: 'wo-x', landsAfter: ['part-b'] },
        { partId: 'part-b', workOrderId: 'wo-y', landsAfter: [] },
      ],
    });
    expect(await adapter.savePlan(different)).toEqual({ outcome: 'refused', reason: 'plan-conflict' });
    expect(await adapter.findPlanById('plan-001')).toEqual({ status: 'ok', record });
  });

  it('refuses malformed, hostile and oversized plans without writing', async () => {
    const record = recordOf();
    const hostiles: unknown[] = [
      null,
      undefined,
      7,
      'text',
      [],
      {},
      { ...record, version: 2 },
      { ...record, schemaVersion: 2 },
      new Proxy({}, { get() { throw new Error('trap'); }, ownKeys() { throw new Error('trap'); } }),
    ];
    // A forwarding Proxy around a valid plan answers like the plan itself, so only the detector refuses it.
    hostiles.push(new Proxy({ ...record }, {}));
    // A prototype-polluting key at the top level and inside a part.
    hostiles.push(JSON.parse(`{"__proto__":{"x":1},"planId":"plan-001","chainName":"c","parts":[],"createdAtIso":"${NOW}"}`));
    hostiles.push({ ...record, parts: [JSON.parse('{"partId":"a","workOrderId":"w","landsAfter":[],"__proto__":{"y":1}}')] });
    const throwing = {};
    Object.defineProperty(throwing, 'planId', { get() { throw new Error('getter'); } });
    hostiles.push(throwing);

    for (const hostile of hostiles) {
      expect(await adapter.savePlan(hostile)).toEqual({ outcome: 'refused', reason: 'invalid-plan' });
    }

    // A work-order id packed with JSON-escaped control characters serializes
    // past FAN_OUT_PLAN_MAX_BYTES and must be refused, never truncated.
    const padA = '\u0007'.repeat(250);
    const padB = '\u000e'.repeat(250);
    const padC = '\u001f'.repeat(250);
    const oversized = createFanOutPlanRecord({
      planId: 'plan-oversized',
      chainName: 'example-chain',
      parts: [
        { partId: 'os-a', workOrderId: padA, landsAfter: ['os-b'] },
        { partId: 'os-b', workOrderId: padB, landsAfter: ['os-c'] },
        { partId: 'os-c', workOrderId: padC, landsAfter: [] },
      ],
      createdAtIso: NOW,
    });
    if (!oversized.ok) throw new Error('setup: oversized plan rejected by the domain');
    expect(Buffer.byteLength(JSON.stringify(oversized.record), 'utf8')).toBeGreaterThan(FAN_OUT_PLAN_MAX_BYTES);
    expect(await adapter.savePlan(oversized.record)).toEqual({ outcome: 'refused', reason: 'invalid-plan' });

    expect(await adapter.findPlanById('plan-001')).toEqual({ status: 'not-found' });
    expect(await adapter.findPlanById('plan-oversized')).toEqual({ status: 'not-found' });
  });

  it('refuses an empty, oversized or secret-shaped id on a lookup', async () => {
    for (const bad of ['', '   ', secretShapedId, 'x'.repeat(129), 7, null]) {
      expect(await adapter.findPlanById(bad)).toEqual({ status: 'refused', reason: 'invalid-request' });
    }
    for (const bad of ['', '   ', secretShapedId, 'y'.repeat(257), 7, null]) {
      expect(await adapter.findPlanByWorkOrderId(bad)).toEqual({ status: 'refused', reason: 'invalid-request' });
    }
  });

  it('refuses, under the lock, a save naming a work order a stored plan already names', async () => {
    await adapter.savePlan(recordOf());
    expect(await adapter.savePlan(planWithWorkOrder('plan-002', 'wo-b'))).toEqual({
      outcome: 'refused',
      reason: 'work-order-conflict',
    });
    expect(await adapter.findPlanById('plan-002')).toEqual({ status: 'not-found' });
    expect(await adapter.findPlanByWorkOrderId('wo-b')).toEqual(
      expect.objectContaining({ status: 'ok', record: recordOf() }),
    );
    // A save of the identical plan is still already-saved, and a disjoint plan still saves.
    expect(await adapter.savePlan(recordOf())).toEqual({ outcome: 'already-saved' });
    expect(await adapter.savePlan(planWithWorkOrder('plan-003', 'wo-fresh'))).toEqual({ outcome: 'saved' });
  });

  it('never throws on a hostile input object', async () => {
    await adapter.savePlan(recordOf());
    const trap = new Proxy({}, { get() { throw new Error('trap'); }, getOwnPropertyDescriptor() { throw new Error('trap'); } });
    await expect(adapter.findPlanById(trap)).resolves.toMatchObject({ status: 'refused' });
    await expect(adapter.findPlanByWorkOrderId(trap)).resolves.toMatchObject({ status: 'refused' });
    await expect(adapter.savePlan(trap)).resolves.toMatchObject({ outcome: 'refused' });
  });

  it('refuses a save when the store is full', async () => {
    if (mode === 'file') {
      await adapter.savePlan(planWithWorkOrder('fill-seed', 'wo-fill-seed'));
      const dir = path.join(stateDir, 'fan-out-plans');
      for (let i = 1; i < FAN_OUT_PLAN_MAX_COUNT; i += 1) {
        await fs.writeFile(path.join(dir, `filler-${i}.json`), '{}');
      }
    } else {
      for (let i = 0; i < FAN_OUT_PLAN_MAX_COUNT; i += 1) {
        await adapter.savePlan(planWithWorkOrder(`fill-${i}`, `wo-fill-${i}`));
      }
    }
    expect(await adapter.savePlan(recordOf({ planId: 'plan-over' }))).toEqual({
      outcome: 'refused',
      reason: 'store-full',
    });
    // the plan that would not fit was not written
    expect(await adapter.findPlanById('plan-over')).toEqual({ status: 'not-found' });
  }, 30_000);
});

describe('FanOutPlanRepositoryAdapter (file store)', () => {
  let stateDir: string;
  let adapter: FanOutPlanRepositoryAdapter;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-plans-file-'));
    adapter = new FanOutPlanRepositoryAdapter({ stateDir });
  });
  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  async function seed(): Promise<string> {
    await adapter.savePlan(recordOf());
    return planFile(stateDir, 'plan-001');
  }

  it('a torn or unknown-version file is unreadable, never absent', async () => {
    const file = await seed();
    const good = await fs.readFile(file, 'utf8');
    for (const bytes of [good.slice(0, good.length / 2), '', 'not json', '[]', '{}', 'null']) {
      await fs.writeFile(file, bytes);
      expect(await adapter.findPlanById('plan-001')).toEqual(expect.objectContaining({ status: 'unreadable' }));
      expect(await adapter.findPlanByWorkOrderId('wo-a')).toEqual(expect.objectContaining({ status: 'unreadable' }));
    }
    const parsed = JSON.parse(good) as Record<string, unknown>;
    await fs.writeFile(file, JSON.stringify({ ...parsed, version: 2 }));
    expect(await adapter.findPlanById('plan-001')).toEqual({ status: 'unreadable', reason: 'malformed' });
    await fs.writeFile(file, JSON.stringify({ ...parsed, schemaVersion: 2 }));
    expect(await adapter.findPlanById('plan-001')).toEqual({ status: 'unreadable', reason: 'unknown-schema-version' });
    await fs.writeFile(file, ' '.repeat(FAN_OUT_PLAN_MAX_BYTES + 10));
    expect(await adapter.findPlanById('plan-001')).toEqual({ status: 'unreadable', reason: 'record-too-large' });
  });

  it('a save never overwrites an unreadable stored file', async () => {
    const file = await seed();
    const good = await fs.readFile(file, 'utf8');
    for (const bytes of [good.slice(0, good.length / 2), JSON.stringify({ ...JSON.parse(good), schemaVersion: 2 })]) {
      await fs.writeFile(file, bytes);
      const result = await adapter.savePlan(recordOf());
      expect(result.outcome).toBe('refused');
      expect(await fs.readFile(file, 'utf8')).toBe(bytes);
    }
  });

  it('a lookup scan that meets an unreadable file reports unreadable instead of not-found', async () => {
    // a work-order id in two plans is ambiguous, never the first match
    await adapter.savePlan(recordOf());
    await fs.writeFile(planFile(stateDir, 'plan-002'), JSON.stringify(planWithWorkOrder('plan-002', 'wo-b')));
    expect(await adapter.findPlanByWorkOrderId('wo-b')).toEqual({
      status: 'unreadable',
      reason: 'ambiguous-work-order',
    });

    // a torn file among the scan makes an otherwise absent id unreadable
    await fs.writeFile(planFile(stateDir, 'plan-torn'), '{"torn":');
    expect(await adapter.findPlanByWorkOrderId('wo-nonexistent')).toEqual(
      expect.objectContaining({ status: 'unreadable' }),
    );
  });

  it('a scan past the record cap reports unreadable, never a partial not-found', async () => {
    await seed();
    const dir = path.join(stateDir, 'fan-out-plans');
    for (let i = 0; i <= FAN_OUT_PLAN_MAX_COUNT; i += 1) {
      await fs.writeFile(path.join(dir, `filler-${i}.json`), '{}');
    }
    expect(await adapter.findPlanByWorkOrderId('wo-x')).toEqual({ status: 'unreadable', reason: 'record-limit' });
  }, 30_000);

  it('a symlinked plans directory and a stale store lock fail closed', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-plans-outside-'));
    const plansPath = path.join(stateDir, 'fan-out-plans');
    await fs.rm(plansPath, { recursive: true, force: true });
    await fs.symlink(outside, plansPath);
    const linked = new FanOutPlanRepositoryAdapter({ stateDir });
    expect(await linked.savePlan(recordOf())).toEqual({ outcome: 'refused', reason: 'store-unavailable' });
    expect(await linked.findPlanById('plan-001')).toEqual({ status: 'unreadable', reason: 'store-unavailable' });
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.rm(outside, { recursive: true, force: true });
    await fs.rm(plansPath, { force: true });

    // a stale store lock fails closed; reads ignore it, and it recovers once removed
    const fresh = new FanOutPlanRepositoryAdapter({ stateDir });
    await fresh.savePlan(recordOf());
    const lock = path.join(stateDir, 'fan-out-plans', '.store.lock');
    await fs.writeFile(lock, 'other-holder');
    const impatient = new FanOutPlanRepositoryAdapter({ stateDir, lockTimeoutMs: 100 });
    expect(await impatient.savePlan(planWithWorkOrder('plan-002', 'wo-p2'))).toEqual({ outcome: 'refused', reason: 'store-busy' });
    expect(await impatient.findPlanById('plan-001')).toEqual(expect.objectContaining({ status: 'ok' }));
    await fs.rm(lock);
    expect(await impatient.savePlan(planWithWorkOrder('plan-002', 'wo-p2'))).toEqual({ outcome: 'saved' });
    expect(await impatient.findPlanById('plan-002')).toEqual(expect.objectContaining({ status: 'ok' }));
  });

  it('takes over the lock of a dead holder, and never one that is malformed or live', async () => {
    await seed();
    const lock = path.join(stateDir, 'fan-out-plans', '.store.lock');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    const bootId = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const host = os.hostname().replace(/[^A-Za-z0-9.]/g, '_').slice(0, 64) || 'host';
    const token = (pid: number): string =>
      JSON.stringify({ pid, nonce: 'n', time: Date.now() - 60_000, host, bootId });
    const patient = new FanOutPlanRepositoryAdapter({ stateDir, lockTimeoutMs: 400 });
    await fs.writeFile(lock, token(process.pid));
    expect(await patient.savePlan(planWithWorkOrder('plan-002', 'wo-live'))).toEqual({
      outcome: 'refused',
      reason: 'store-busy',
    });
    await fs.writeFile(lock, token(dead));
    expect(await patient.savePlan(planWithWorkOrder('plan-002', 'wo-live'))).toEqual({
      outcome: 'saved',
    });
  });

  it('answers unreadable for a record file copied under another plan id', async () => {
    const file = await seed();
    await fs.copyFile(file, planFile(stateDir, 'plan-other'));
    expect(await adapter.findPlanById('plan-other')).toEqual({ status: 'unreadable', reason: 'plan-id-mismatch' });
    expect(await adapter.findPlanById('plan-001')).toEqual(expect.objectContaining({ status: 'ok' }));
    expect(await adapter.findPlanByWorkOrderId('wo-a')).toEqual({ status: 'unreadable', reason: 'plan-id-mismatch' });
  });

  it('creates nothing at construction and refuses a state directory swapped after first use', async () => {
    const root = path.join(stateDir, 'root');
    const fresh = new FanOutPlanRepositoryAdapter({ stateDir: root });
    await expect(fs.stat(root)).rejects.toThrow();
    expect(await fresh.findPlanById('plan-001')).toEqual({ status: 'not-found' });
    await expect(fs.stat(root)).rejects.toThrow();
    expect(await fresh.savePlan(recordOf())).toEqual({ outcome: 'saved' });
    expect((await fs.stat(path.join(root, 'fan-out-plans'))).mode & 0o777).toBe(0o700);

    // Replace the pinned directory by another one at the same path: nothing is read or written through it.
    const moved = path.join(stateDir, 'moved');
    await fs.rename(root, moved);
    await fs.mkdir(path.join(root, 'fan-out-plans'), { recursive: true });
    expect(await fresh.savePlan(planWithWorkOrder('plan-002', 'wo-z'))).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    expect(await fresh.findPlanById('plan-001')).toEqual({ status: 'unreadable', reason: 'store-unavailable' });
    expect(await fs.readdir(path.join(root, 'fan-out-plans'))).toEqual([]);
  });

  it('refuses a write whose plans directory was replaced between open and rename', async () => {
    await seed();
    const plans = path.join(stateDir, 'fan-out-plans');
    let swapped = false;
    const swapping = new FanOutPlanRepositoryAdapter({
      stateDir,
      beforeRename: async () => {
        if (swapped) return;
        swapped = true;
        await fs.rename(plans, path.join(stateDir, 'plans-moved'));
        await fs.mkdir(plans);
      },
    });
    expect(await swapping.savePlan(planWithWorkOrder('plan-002', 'wo-p2'))).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    expect(swapped).toBe(true);
    // Nothing reached the replacement directory, and the new record was never published.
    expect((await fs.readdir(plans)).filter((name) => name.endsWith('.json'))).toEqual([]);
    expect((await fs.readdir(path.join(stateDir, 'plans-moved'))).filter((name) => name.endsWith('.json'))).toHaveLength(1);
    // Between two operations a replaced directory is accepted (the owner may restore a copy).
    expect(await swapping.findPlanById('plan-002')).toEqual({ status: 'not-found' });
  });

  async function swapPlansDir(): Promise<void> {
    const plans = path.join(stateDir, 'fan-out-plans');
    await fs.rename(plans, path.join(stateDir, 'plans-moved'));
    await fs.mkdir(plans);
  }

  it('refuses when the plans directory is replaced during the removal of an orphan temp file', async () => {
    const file = await seed();
    const orphan = file.replace(/\.json$/, '') + '.99999-deadbeef0123.tmp';
    await fs.writeFile(orphan, '{"half":');
    let swapped = false;
    const swapping = new FanOutPlanRepositoryAdapter({
      stateDir,
      beforeRemove: async () => {
        if (swapped) return;
        swapped = true;
        await swapPlansDir();
      },
    });
    expect(await swapping.savePlan(planWithWorkOrder('plan-002', 'wo-p2'))).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    expect(swapped).toBe(true);
    // The orphan was not removed through the replaced directory's name or handle.
    await expect(fs.stat(path.join(stateDir, 'plans-moved', path.basename(orphan)))).resolves.toBeDefined();
  });

  it('refuses a read whose plans directory was replaced after its last read', async () => {
    await seed();
    let swapped = false;
    const swapping = new FanOutPlanRepositoryAdapter({
      stateDir,
      afterUse: async () => {
        if (swapped) return;
        swapped = true;
        await swapPlansDir();
      },
    });
    expect(await swapping.findPlanById('plan-001')).toEqual({ status: 'unreadable', reason: 'store-unavailable' });
    expect(swapped).toBe(true);
  });

  it('works through a linked state directory but refuses a linked fan-out-plans', async () => {
    const real = path.join(stateDir, 'real-state');
    const link = path.join(stateDir, 'linked-state');
    await fs.mkdir(real);
    await fs.symlink(real, link);
    const viaLink = new FanOutPlanRepositoryAdapter({ stateDir: link });
    expect(await viaLink.savePlan(recordOf())).toEqual({ outcome: 'saved' });
    expect(await viaLink.findPlanById('plan-001')).toEqual(expect.objectContaining({ status: 'ok' }));
    expect((await fs.readdir(path.join(real, 'fan-out-plans'))).some((name) => name.endsWith('.json'))).toBe(true);

    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-plans-link-'));
    await fs.rm(path.join(real, 'fan-out-plans'), { recursive: true });
    await fs.symlink(outside, path.join(real, 'fan-out-plans'));
    const refused = new FanOutPlanRepositoryAdapter({ stateDir: link });
    expect(await refused.savePlan(planWithWorkOrder('plan-002', 'wo-p2'))).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('keeps the old record bytes and removes a crash-left temp file on the next write', async () => {
    const file = await seed();
    const orphan = file.replace(/\.json$/, '') + '.99999-deadbeef0123.tmp';
    await fs.writeFile(orphan, '{"half":');
    expect((await adapter.findPlanById('plan-001')).status).toBe('ok');
    expect(await adapter.savePlan(planWithWorkOrder('plan-002', 'wo-q'))).toEqual({ outcome: 'saved' });
    await expect(fs.stat(orphan)).rejects.toThrow();
    expect((await adapter.findPlanById('plan-001')).status).toBe('ok');
  });

  it('reports an unreadable plan, not not-found, when a record file is a symlink', async () => {
    const file = await seed();
    const elsewhere = path.join(stateDir, 'elsewhere.json');
    await fs.copyFile(file, elsewhere);
    await fs.rm(file);
    await fs.symlink(elsewhere, file);
    expect(await adapter.findPlanById('plan-001')).toEqual({ status: 'unreadable', reason: 'symlink-refused' });
  });

  it('echoes no input value in any refusal or unreadable reason', async () => {
    const file = await seed();
    await fs.writeFile(file, 'garbage');
    const results = [
      await adapter.findPlanById('plan-001'),
      await adapter.findPlanByWorkOrderId('wo-a'),
      await adapter.savePlan(secretShapedId),
      await adapter.findPlanByWorkOrderId(secretShapedId),
    ];
    for (const result of results) expect(JSON.stringify(result)).not.toContain(secretShapedId);
    expect(JSON.stringify(results)).not.toContain(stateDir);
  });
});

describe('FanOutPlanRepositoryAdapter (mode equivalence)', () => {
  it('the in-memory mode behaves like the state-dir mode', async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-plans-equiv-'));
    try {
      const mem = new FanOutPlanRepositoryAdapter();
      const file = new FanOutPlanRepositoryAdapter({ stateDir });
      expect(mem.mode).toBe('memory');
      expect(file.mode).toBe('file');

      const record = recordOf();
      expect(await mem.savePlan(record)).toEqual({ outcome: 'saved' });
      expect(await file.savePlan(record)).toEqual({ outcome: 'saved' });
      expect(await mem.savePlan(record)).toEqual(await file.savePlan(record));
      expect(await mem.findPlanById('plan-001')).toEqual(await file.findPlanById('plan-001'));
      expect(await mem.findPlanByWorkOrderId('wo-b')).toEqual(await file.findPlanByWorkOrderId('wo-b'));
      expect(await mem.findPlanById('plan-absent')).toEqual(await file.findPlanById('plan-absent'));
      expect(await mem.findPlanByWorkOrderId('wo-absent')).toEqual(await file.findPlanByWorkOrderId('wo-absent'));
      expect(
        await mem.savePlan(planWithWorkOrder('plan-other', 'wo-p')),
      ).toEqual(await file.savePlan(planWithWorkOrder('plan-other', 'wo-p')));
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});