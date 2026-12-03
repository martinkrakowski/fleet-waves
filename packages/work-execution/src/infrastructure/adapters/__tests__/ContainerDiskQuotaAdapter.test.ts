/**
 * ContainerDiskQuotaAdapter (AB-OP1B) against a fake CommandExecutorPort:
 * the exact argv it runs, the numbers it reports, and every refusal path —
 * each returning `quota-unknown`, never echoing raw command output.
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  ContainerDiskQuotaRequest,
} from '../../../application/ports/out/ContainerDiskQuotaPort.out-port.js';
import { ContainerDiskQuotaAdapter } from '../ContainerDiskQuotaAdapter.adapter.js';

/** A fake executor that records argv and answers with a canned outcome. */
function fakeExecutor(result: Partial<CommandRunResult> | ((argv: readonly string[]) => Partial<CommandRunResult>)): {
  executor: CommandExecutorPort;
  argvs: readonly (readonly string[])[];
} {
  const argvs: string[][] = [];
  const executor: CommandExecutorPort = {
    async run(argv: readonly string[]) {
      argvs.push([...argv]);
      const answer = typeof result === 'function' ? result(argv) : result;
      return {
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        ...answer,
      };
    },
  };
  return { executor, argvs };
}

const OK_STATE = JSON.stringify({
  disk: { root: { usage: 400, total: 1000 } },
});

const okAdapter = (executor: CommandExecutorPort) => new ContainerDiskQuotaAdapter({ executor });

describe('ContainerDiskQuotaAdapter', () => {
  it('runs the exact lxc query argv and reports the root quota numbers', async () => {
    const { executor, argvs } = fakeExecutor({ stdout: OK_STATE });
    const adapter = okAdapter(executor);
    await expect(adapter.readContainerDiskQuota({ instanceName: 'lane-1' })).resolves.toEqual({
      outcome: 'ok',
      usedBytes: 400,
      totalBytes: 1000,
    });
    expect(argvs).toEqual([['lxc', 'query', '/1.0/instances/lane-1/state']]);
  });

  it('sends the declared timeout and buffer budget to the executor', async () => {
    const options: { timeoutMs?: number; maxBufferBytes?: number }[] = [];
    const executor: CommandExecutorPort = {
      async run(_argv: readonly string[], runOptions?: CommandRunOptions) {
        options.push({ timeoutMs: runOptions?.timeoutMs, maxBufferBytes: runOptions?.maxBufferBytes });
        return { exitCode: 0, signal: null, stdout: OK_STATE, stderr: '' };
      },
    };
    const adapter = new ContainerDiskQuotaAdapter({ executor, timeoutMs: 500, maxBufferBytes: 1024 });
    await expect(adapter.readContainerDiskQuota({ instanceName: 'lane-1' })).resolves.toMatchObject({ outcome: 'ok' });
    expect(options).toEqual([{ timeoutMs: 500, maxBufferBytes: 1024 }]);
  });

  it('returns quota-unknown on non-zero exit, spawn error, or signal', async () => {
    for (const answer of [
      { exitCode: 3 },
      { error: 'spawn failed' },
      { signal: 'SIGTERM' },
      { exitCode: null },
    ]) {
      const { executor, argvs } = fakeExecutor({ stdout: OK_STATE, ...answer });
      await expect(okAdapter(executor).readContainerDiskQuota({ instanceName: 'c' })).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'quota-unknown',
      });
      expect(argvs.length).toBe(1);
    }
  });

  it('returns quota-unknown on empty or non-json stdout', async () => {
    for (const stdout of ['', '   \n', 'not json', '[1,2]']) {
      const { executor } = fakeExecutor({ stdout });
      await expect(okAdapter(executor).readContainerDiskQuota({ instanceName: 'c' })).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'quota-unknown',
      });
    }
  });

  it('returns quota-unknown on zero total or usage exceeding total', async () => {
    for (const state of [
      JSON.stringify({ disk: { root: { usage: 0, total: 0 } } }),
      JSON.stringify({ disk: { root: { usage: 2000, total: 1000 } } }),
      JSON.stringify({ disk: { root: { usage: -1, total: 1000 } } }),
      JSON.stringify({ disk: { root: { usage: Number.NaN, total: 1000 } } }),
      JSON.stringify({ disk: { root: { usage: 1e308, total: 1e308 } } }),
    ]) {
      const { executor } = fakeExecutor({ stdout: state });
      await expect(okAdapter(executor).readContainerDiskQuota({ instanceName: 'c' })).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'quota-unknown',
      });
    }
  });

  it('returns quota-unknown when disk, disk.root or the numbers are missing or malformed', async () => {
    for (const state of [
      JSON.stringify({}),
      JSON.stringify({ disk: {} }),
      JSON.stringify({ disk: { root: {} } }),
      JSON.stringify({ disk: { root: { usage: '400', total: 1000 } } }),
      JSON.stringify({ disk: [400, 1000] }),
    ]) {
      const { executor } = fakeExecutor({ stdout: state });
      await expect(okAdapter(executor).readContainerDiskQuota({ instanceName: 'c' })).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'quota-unknown',
      });
    }
  });

  it('refuses malformed request without spawning', async () => {
    const { executor, argvs } = fakeExecutor({ stdout: OK_STATE });
    const adapter = okAdapter(executor);
    for (const request of [
      null,
      undefined,
      'lane-1',
      42,
      ['lane-1'],
      { instanceName: 42 },
      { instanceName: '' },
      { instanceName: '-lane' },
      { instanceName: 'lane/1' },
      { instanceName: 'lane/../secret' },
      { instanceName: `x${'y'.repeat(128)}` },
    ] as unknown[]) {
      await expect(
        adapter.readContainerDiskQuota(request as unknown as ContainerDiskQuotaRequest),
      ).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'quota-unknown',
      });
    }
    expect(argvs).toEqual([]);
  });

  it('refuses throwing getter or Proxy request without invoking getter', async () => {
    const { executor, argvs } = fakeExecutor({ stdout: OK_STATE });
    const adapter = okAdapter(executor);
    const hostile = {
      get instanceName(): string {
        throw new Error('must never run');
      },
    };
    await expect(adapter.readContainerDiskQuota(hostile)).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'quota-unknown',
    });
    const proxy = new Proxy(
      {},
      {
        get(): string {
          throw new Error('must never run');
        },
      },
    );
    await expect(
      adapter.readContainerDiskQuota(proxy as unknown as ContainerDiskQuotaRequest),
    ).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'quota-unknown',
    });
    expect(argvs).toEqual([]);
  });

  it('returns quota-unknown without spawning when timeout budget is exhausted', async () => {
    const { executor, argvs } = fakeExecutor({ stdout: OK_STATE });
    for (const budget of [{ timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: Number.NaN }, { timeoutMs: Infinity }, { maxBufferBytes: 0 }, { maxBufferBytes: -5 }, { maxBufferBytes: Number.POSITIVE_INFINITY }]) {
      await expect(new ContainerDiskQuotaAdapter({ executor, ...budget }).readContainerDiskQuota({ instanceName: 'c' })).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'quota-unknown',
      });
    }
    expect(argvs).toEqual([]);
  });

  it('returns quota-unknown when the executor rejects', async () => {
    const executor: CommandExecutorPort = {
      run: vi.fn(async () => {
        throw new Error('transport died');
      }),
    };
    await expect(okAdapter(executor).readContainerDiskQuota({ instanceName: 'c' })).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'quota-unknown',
    });
  });

  it('never echoes raw command output in the returned value', async () => {
    const raw = 'SECRET-LXC-OUTPUT {"disk":{"root":{"usage":400,"total":1000}}}';
    const { executor } = fakeExecutor({ stdout: raw, stderr: 'SECRET-STDERR' });
    const answer = await okAdapter(executor).readContainerDiskQuota({ instanceName: 'c' });
    expect(JSON.stringify(answer)).not.toContain('SECRET');
  });
});
