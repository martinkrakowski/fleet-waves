import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import type { AdvanceLaneRunDependencies } from '@fleet/work-execution';

const advanceDeps = vi.hoisted(() => [] as unknown[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const OriginalAdvance = original.AdvanceLaneRunUseCase as new (deps: unknown) => object;
  return {
    ...original,
    AdvanceLaneRunUseCase: class extends OriginalAdvance {
      constructor(deps: unknown) {
        super(deps);
        advanceDeps.push(deps);
      }
    },
  };
});

import { createFleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';

let stateDir = '';
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

it.each([
  ['run', ['run', '--live', '--once'], undefined],
  ['run with the setting on', ['run', '--live', '--once'], true],
  ['start', ['start', '--brief-request', '/none.json', '--tier', '2'], false],
  ['start with the setting on', ['start', '--brief-request', '/none.json', '--tier', '2'], true],
] as const)('the live driver of `conductor %s` is given the CI rule and the setting of the owner attestation', async (_name, args, setting) => {
  const conductor = { enabled: false, ...(setting === undefined ? {} : { attestAllowOldQualityFindings: setting }) };
  const installation = {
    schemaVersion: 2, hosts: {}, forge: { mode: 'none' }, seats: [], chains: {}, policy: { conductor },
  } as unknown as FleetInstallation;
  stateDir = await mkdtemp(join(tmpdir(), 'ci-rule-wiring-'));
  advanceDeps.length = 0;
  const lines: string[] = [];
  const io = { stdout: (text: string) => void lines.push(text), stderr: () => undefined };
  // The conductor is not enabled, so the command builds its driver and then refuses.
  const code = await runCli(
    ['conductor', ...args],
    io as never,
    createFleetCliRuntime({ installation }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { stateDir },
  );
  expect(code).toBe(1);
  expect(lines.join('')).toContain('conductor-disabled');
  expect(advanceDeps).toHaveLength(1);
  const { readCiRule, attestAllowOldQualityFindings } = advanceDeps[0] as AdvanceLaneRunDependencies;
  await expect(readCiRule?.()).resolves.toEqual({ mustPass: ['gate'] });
  expect(attestAllowOldQualityFindings).toBe(setting === true);
});
