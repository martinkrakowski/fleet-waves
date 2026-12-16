// `conductor park label <run> <label>` (CRI C8) over a real temporary state directory.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { parkLabelCommand } from '../conductor-park-label.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-16T10:00:00.000Z';
const RUN = 'run-01JB0000000000000000000000';

function throwingRunSubprocess(): never {
  throw new Error('no subprocess expected');
}

function setup(): { runtime: FleetCliRuntime; stateDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-park-label-'));
  return { stateDir, runtime: createFleetCliRuntime({ stateDir, runSubprocess: throwingRunSubprocess }) };
}

async function run(runtime: FleetCliRuntime, stateDir: string | undefined, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
  const code = await parkLabelCommand(args, io, runtime, { now: () => NOW, ...(stateDir === undefined ? {} : { stateDir }) });
  return { code, out: out.join(''), err: err.join('') };
}

describe('conductor park label', () => {
  it.each([
    ['no arguments', []],
    ['a missing label', ['label', RUN, '--park', '1']],
    ['an extra argument', ['label', RUN, 'no-op', '--park', '1', 'x']],
    ['another verb', ['set', RUN, 'no-op', '--park', '1']],
    ['a missing --park', ['label', RUN, 'no-op']],
    ['a malformed --park', ['label', RUN, 'no-op', '--park', 'a/b']],
    ['a flag as the run', ['label', '--yes', 'no-op', '--park', '1']],
  ])('%s is a usage error', async (_name, args) => {
    const { runtime, stateDir } = setup();
    expect((await run(runtime, stateDir, args)).code).toBe(2);
  });

  it('needs a durable state directory', async () => {
    const { runtime } = setup();
    expect((await run(runtime, undefined, ['label', RUN, 'no-op', '--park', '1'])).code).toBe(2);
  });

  it('an unknown run exits 1 with not-found and an unknown label exits 1 with invalid-request', async () => {
    const { runtime, stateDir } = setup();
    const missing = await run(runtime, stateDir, ['label', RUN, 'no-op', '--park', '1']);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.out)).toEqual({ outcome: 'not-found', runId: RUN });
    const bad = await run(runtime, stateDir, ['label', RUN, 'nonsense', '--park', '1']);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });
});
