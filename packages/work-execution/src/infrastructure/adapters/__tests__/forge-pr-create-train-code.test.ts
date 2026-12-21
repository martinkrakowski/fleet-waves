// Forge action adapter tests for the merge train title suffix: present at creation, exact, once, and only on a
// conducted lane's pull request into main with the operator switch on.

import { describe, expect, it } from 'vitest';

import { ForgeActionAdapter } from '../ForgeActionAdapter.adapter.js';
import type { ForgeActionRequest } from '../../../application/ports/out/ForgeActionPort.out-port.js';

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

async function titleOf(overrides: Partial<ForgeActionRequest>, mergeTrainTitleCode?: boolean): Promise<string> {
  const calls: string[][] = [];
  const adapter = new ForgeActionAdapter(
    {
      runGh: async (args: readonly string[]) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: '/pull/7', stderr: '' };
      },
      verifyCurrentHeadSha: async () => HEAD_SHA,
    },
    undefined,
    mergeTrainTitleCode === undefined ? undefined : { mergeTrainTitleCode },
  );
  const result = await adapter.performForgeAction({
    actionId: 'action-1',
    attemptId: 'attempt-1',
    workOrderId: 'wo-fleet-v2-x1-1221a',
    kind: 'push-and-open-pr',
    expectedHeadSha: HEAD_SHA,
    branchName: 'fleet/run-01ABC',
    ...overrides,
  });
  expect(result.outcome).toBe('executed');
  expect(calls).toHaveLength(1);
  const args = calls[0]!;
  return args[args.indexOf('--title') + 1]!;
}

describe('ForgeActionAdapter runPrCreate merge train suffix', () => {
  it('ends the title of a lane pull request with the exact suffix when switched on', async () => {
    expect(await titleOf({ title: 'A title' }, true)).toBe('A title [train]');
    expect(await titleOf({ baseBranch: 'main' }, true)).toBe('Fleet work order wo-fleet-v2-x1-1221a [train]');
  });

  it('adds nothing when the switch is off or absent', async () => {
    expect(await titleOf({ title: 'A title' }, false)).toBe('A title');
    expect(await titleOf({ title: 'A title' })).toBe('A title');
  });

  it('adds nothing for another branch or another base', async () => {
    expect(await titleOf({ title: 'A title', branchName: 'chain/x' }, true)).toBe('A title');
    expect(await titleOf({ title: 'A title', branchName: 'helper/fleet/run-1' }, true)).toBe('A title');
    expect(await titleOf({ title: 'A title', baseBranch: 'chain/x' }, true)).toBe('A title');
  });

  it('never doubles the suffix and never exceeds the forge title limit', async () => {
    expect(await titleOf({ title: 'A title [train]' }, true)).toBe('A title [train]');
    expect(await titleOf({ title: 'x'.repeat(248) }, true)).toBe(`${'x'.repeat(248)} [train]`);
    expect(await titleOf({ title: 'x'.repeat(249) }, true)).toBe('x'.repeat(249));
  });
});
