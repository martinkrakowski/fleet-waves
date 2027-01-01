// `conductor halt --new-work-only` over a real temporary state directory, and who treats that halt as none.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { creditFloorHaltScope } from '../conductor-halt-new-work.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';
import { conductorCommand } from '../conductor.js';
import type { CliIo } from '../index.js';

const T0 = '2026-12-31T10:00:00.000Z';

afterEach(() => {
  vi.unstubAllEnvs();
});

function setup() {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-halt-new-work-'));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const runtime = createFleetCliRuntime({
    stateDir,
    runSubprocess: () => {
      throw new Error('no subprocess expected');
    },
  });
  const run = async (args: readonly string[], options: { readonly stateDir?: string } = { stateDir }) => {
    const out: string[] = [];
    const io: CliIo = { stdout: (text) => void out.push(text), stderr: () => undefined };
    const code = await conductorCommand(['halt', ...args], io, runtime, { now: () => T0, ...options });
    return { code, printed: out.length === 0 ? null : (JSON.parse(out.join('')) as Record<string, unknown>) };
  };
  return { runtime, run, stateDir };
}

describe('conductor halt --new-work-only', () => {
  it('records the halt with its scope, and the plain lift ends it', async () => {
    const { run, runtime } = setup();
    expect(await run(['--new-work-only'])).toEqual({
      code: 0,
      printed: { outcome: 'recorded', halted: true, changed: true, changedAtIso: T0, scope: 'new-model-work' },
    });
    expect((await run(['--lift'])).printed).toMatchObject({ halted: false, changed: true });
    expect(await runtime.conductor.halt.read()).toMatchObject({ state: 'clear' });
  });

  it('says that a full halt in force stays full', async () => {
    const { run } = setup();
    await run([]);
    expect(await run(['--new-work-only'])).toMatchObject({ code: 0, printed: { changed: false, scope: 'all' } });
  });

  it('a plain halt over it makes it a full halt', async () => {
    const { run } = setup();
    await run(['--new-work-only']);
    expect((await run([])).printed).toMatchObject({ halted: true, changed: false });
    expect((await run(['--new-work-only'])).printed).toMatchObject({ scope: 'all' });
  });

  it.each([
    ['--lift', ['--new-work-only', '--lift']],
    ['a stamp', ['--new-work-only', '--lift', '--if-changed-at', T0]],
    ['itself', ['--new-work-only', '--new-work-only']],
    ['a run id', ['--new-work-only', 'run-example']],
  ])('with %s is a usage error that writes nothing', async (_name, args) => {
    const { run, runtime } = setup();
    expect((await run(args)).code).toBe(2);
    expect(await runtime.conductor.halt.read()).toEqual({ state: 'clear', record: null });
  });

  it('needs a durable state directory', async () => {
    expect((await setup().run(['--new-work-only'], {})).code).toBe(2);
  });

  it('lets a merge be enqueued, which a full halt refuses', async () => {
    const { run, runtime } = setup();
    const enqueue = (pullRequest: number) =>
      runtime.execution.enqueueMerge.enqueue({
        repository: { owner: 'fleet', repo: 'v2' },
        pullRequest,
        headOid: 'a'.repeat(40),
        tier: 0,
        enqueuedBy: 'conductor',
        runId: null,
        entryId: runtime.conductor.newUlid(),
        successorEntryId: runtime.conductor.newUlid(),
        enqueuedAtIso: new Date().toISOString(),
        deadlineIso: new Date(Date.now() + 60_000).toISOString(),
      });
    await run(['--new-work-only']);
    expect(await enqueue(1)).toMatchObject({ outcome: 'created' });
    await run([]);
    expect(await enqueue(2)).toMatchObject({ outcome: 'refused', reason: 'halted' });
  });
});

describe('FLEET_CREDIT_FLOOR_NEW_WORK_ONLY', () => {
  it.each([undefined, '', '0', 'true', ' 1'])('%o keeps the full halt', (value) => {
    expect(creditFloorHaltScope({ FLEET_CREDIT_FLOOR_NEW_WORK_ONLY: value })).toEqual({});
  });

  it('set to 1 reaches the floor of the live driver', () => {
    vi.stubEnv('FLEET_CREDIT_FLOOR_USD', '10');
    vi.stubEnv('FLEET_REVIEW_API_BASE_URL', 'https://credit-proxy.example.invalid');
    const floorOf = () => {
      const { runtime, stateDir } = setup();
      const { pass } = buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir });
      return (pass as unknown as { readonly deps: { readonly creditFloor: object } }).deps.creditFloor;
    };
    expect(floorOf()).not.toHaveProperty('haltScope');
    vi.stubEnv('FLEET_CREDIT_FLOOR_NEW_WORK_ONLY', '1');
    expect(floorOf()).toMatchObject({ haltScope: 'new-model-work' });
  });
});
