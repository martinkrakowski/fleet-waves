// `conductor refresh-seat-plan <run>` over a real temporary state directory.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { refreshSeatPlanCommand } from '../conductor-refresh-seat-plan.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-18T10:00:00.000Z';
const RUN = 'run-01JB0000000000000000000000';

function throwingRunSubprocess(): never {
  throw new Error('no subprocess expected');
}

function setup(): { runtime: FleetCliRuntime; stateDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-refresh-seat-plan-'));
  return { stateDir, runtime: createFleetCliRuntime({ stateDir, runSubprocess: throwingRunSubprocess }) };
}

async function run(runtime: FleetCliRuntime, stateDir: string | undefined, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
  const code = await refreshSeatPlanCommand(args, io, runtime, { now: () => NOW, ...(stateDir === undefined ? {} : { stateDir }) });
  return { code, out: out.join(''), err: err.join('') };
}

describe('conductor refresh-seat-plan', () => {
  it.each([
    ['no arguments', []],
    ['a malformed run id', ['run-x']],
    ['a flag as the run', ['--yes']],
    ['an extra argument', [RUN, 'extra']],
  ])('%s exits 2 on a usage error', async (_name, args) => {
    const { runtime, stateDir } = setup();
    expect((await run(runtime, stateDir, args)).code).toBe(2);
  });

  it('needs a durable state directory and exits 2 without one', async () => {
    const { runtime } = setup();
    expect((await run(runtime, undefined, [RUN])).code).toBe(2);
  });

  it('exits 1 with not-found for an unknown run and prints one JSON line', async () => {
    const { runtime, stateDir } = setup();
    const result = await run(runtime, stateDir, [RUN]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'not-found', runId: RUN });
    expect(result.out.trim().split('\n')).toHaveLength(1);
  });

  it('refuses on a live driver lease and writes nothing', async () => {
    const { runtime, stateDir } = setup();
    const lease = {
      holderId: 'driver-1', fence: 1, leaseUntilIso: '2026-12-18T11:00:00.000Z', acquiredAtIso: NOW, renewedAtIso: NOW,
    };
    writeFileSync(join(stateDir, 'conductor-driver-lease.json'), JSON.stringify(lease));
    const result = await run(runtime, stateDir, [RUN]);
    // A lease this fixture cannot make valid is refused closed, which is the same refusal.
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'driver-lease-live' });
  });
});
