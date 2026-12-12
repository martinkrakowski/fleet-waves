// `conductor halt --lift --if-changed-at` tests over a real temporary state directory. The command is called
// directly: its registration in conductorCommand waits for the conductor.ts edit (see the plan).

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { haltLiftIfCommand } from '../conductor-halt-lift.js';
import type { CliIo } from '../index.js';

const T0 = '2026-12-01T10:00:00.000Z';
const T1 = '2026-12-01T10:00:00.001Z';

function throwingRunSubprocess(): never {
  throw new Error('no subprocess expected');
}

function setup(): { runtime: FleetCliRuntime; stateDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-halt-lift-'));
  return { stateDir, runtime: createFleetCliRuntime({ stateDir, runSubprocess: throwingRunSubprocess }) };
}

async function run(runtime: FleetCliRuntime, stateDir: string | undefined, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
  const code = await haltLiftIfCommand(args, io, runtime, { now: () => T0, ...(stateDir === undefined ? {} : { stateDir }) });
  return { code, out, err };
}

describe('conductor halt --lift --if-changed-at', () => {
  it('lifts the halt whose stamp the caller holds', async () => {
    const { runtime, stateDir } = setup();
    expect((await runtime.conductor.halt.set({ halted: true, nowIso: T0 })).outcome).toBe('changed');
    const result = await run(runtime, stateDir, ['--lift', '--if-changed-at', T0]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out.join(''))).toEqual({
      outcome: 'recorded',
      halted: false,
      changed: true,
      changedAtIso: T1,
      haltedParkedRuns: expect.anything(),
    });
    expect((await runtime.conductor.halt.read()).state).toBe('clear');
  });

  it('accepts the flags in either order', async () => {
    const { runtime, stateDir } = setup();
    await runtime.conductor.halt.set({ halted: true, nowIso: T0 });
    expect((await run(runtime, stateDir, ['--if-changed-at', T0, '--lift'])).code).toBe(0);
  });

  it('refuses halt-not-ours with exit 1 and leaves the halt in place', async () => {
    const { runtime, stateDir } = setup();
    await runtime.conductor.halt.set({ halted: true, nowIso: T0 });
    await runtime.conductor.halt.set({ halted: false, nowIso: T0 });
    await runtime.conductor.halt.set({ halted: true, nowIso: T0 });
    const result = await run(runtime, stateDir, ['--lift', '--if-changed-at', T0]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out.join(''))).toEqual({
      outcome: 'halt-not-ours',
      halted: true,
      changedAtIso: '2026-12-01T10:00:00.002Z',
    });
    expect((await runtime.conductor.halt.read()).state).toBe('halted');
  });

  it('an already-clear marker exits 0 with already-clear', async () => {
    const { runtime, stateDir } = setup();
    const result = await run(runtime, stateDir, ['--lift', '--if-changed-at', T0]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out.join(''))).toEqual({ outcome: 'already-clear', halted: false, changed: false });
  });

  it.each([
    ['a missing value', ['--lift', '--if-changed-at']],
    ['the = form', ['--lift', `--if-changed-at=${T0}`]],
    ['a repeated flag', ['--lift', '--if-changed-at', T0, '--if-changed-at', T0]],
    ['a repeated --lift', ['--lift', '--lift', '--if-changed-at', T0]],
    ['an unknown flag', ['--lift', '--if-changed-at', T0, '--force']],
    ['no --lift', ['--if-changed-at', T0]],
    ['a non-ISO value', ['--lift', '--if-changed-at', 'yesterday']],
    ['an unzoned value', ['--lift', '--if-changed-at', '2026-12-01T10:00:00']],
    ['a positional', ['--lift', '--if-changed-at', T0, 'run-1']],
  ])('%s is a usage error, exit 2, nothing written', async (_label, args) => {
    const { runtime, stateDir } = setup();
    await runtime.conductor.halt.set({ halted: true, nowIso: T0 });
    const result = await run(runtime, stateDir, args);
    expect(result.code).toBe(2);
    expect(result.out).toEqual([]);
    expect((await runtime.conductor.halt.read()).state).toBe('halted');
  });

  it('no durable state directory is a usage error', async () => {
    const { runtime } = setup();
    expect((await run(runtime, undefined, ['--lift', '--if-changed-at', T0])).code).toBe(2);
  });

  it('an unreadable marker is refused with exit 1', async () => {
    const { runtime, stateDir } = setup();
    const refusing = {
      ...runtime,
      conductor: {
        ...runtime.conductor,
        halt: { liftIfChangedAt: async () => ({ outcome: 'refused', reason: 'marker-unreadable' }) },
      },
    } as unknown as FleetCliRuntime;
    const result = await run(refusing, stateDir, ['--lift', '--if-changed-at', T0]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out.join(''))).toEqual({ outcome: 'refused', reason: 'marker-unreadable' });
  });
});
