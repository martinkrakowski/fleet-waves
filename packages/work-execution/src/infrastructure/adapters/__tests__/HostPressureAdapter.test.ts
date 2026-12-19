/**
 * AA2 HostPressureAdapter against a fake CommandExecutorPort: the single
 * argv it runs (fixed script, parameters positional), its budget, and every
 * refusal path. Nothing raw ever crosses the return value.
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { HostPressureRequest } from '../../../application/ports/out/HostPressurePort.out-port.js';
import { HostPressureAdapter } from '../HostPressureAdapter.adapter.js';

const OK_STDOUT = [
  '===PSI_CPU===',
  'some avg10=1.00 avg60=0 avg300=0 total=0',
  '===MEMINFO===',
  'MemAvailable: 1000 kB',
  '===DF===',
  'DFPATH /mnt/pool',
  '6',
  '===GATE_SLOT===',
  'held=1',
  'waiting=0',
  'oldest_wait_s=0',
  '',
].join('\n');

const REQUEST: HostPressureRequest = { paths: ['/mnt/pool'] };

function fakeExecutor(result: Partial<CommandRunResult> = {}): {
  executor: CommandExecutorPort;
  argvs: string[][];
  options: (CommandRunOptions | undefined)[];
} {
  const argvs: string[][] = [];
  const options: (CommandRunOptions | undefined)[] = [];
  const executor: CommandExecutorPort = {
    async run(argv: readonly string[], runOptions?: CommandRunOptions) {
      argvs.push([...argv]);
      options.push(runOptions);
      return { exitCode: 0, signal: null, stdout: OK_STDOUT, stderr: '', ...result };
    },
  };
  return { executor, argvs, options };
}

const UNAVAILABLE = (reason: string) => ({ outcome: 'unavailable', reason });

describe('HostPressureAdapter', () => {
  it('runs exactly one fixed-script argv with positional parameters and the declared budget, and parses the reading', async () => {
    const { executor, argvs, options } = fakeExecutor();
    const adapter = new HostPressureAdapter({ executor, timeoutMs: 500, maxBufferBytes: 4096 });
    const answer = await adapter.readHostPressure({
      paths: ['/mnt/pool', '/'],
      gateSlotLockDir: '/var/lock/gates',
      gateSlotCount: 5,
    });
    expect(argvs).toHaveLength(1);
    const argv = argvs[0] ?? [];
    expect(argv.slice(0, 2)).toEqual(['sh', '-c']);
    expect(argv.slice(3)).toEqual(['host-pressure', '/var/lock/gates', '5', '/mnt/pool', '/']);
    expect(options).toEqual([{ timeoutMs: 500, maxBufferBytes: 4096 }]);
    expect(answer).toMatchObject({
      outcome: 'ok',
      reading: {
        psi: {
          cpu: { someAvg10: 1, fullAvg10: 'unknown', someAvg300: 0, fullAvg300: 'unknown' },
        },
        memAvailableBytes: 1000 * 1024,
        freeBytesByPath: { '/mnt/pool': 6, '/': 'unknown' },
        gateSlot: { heldSlots: 1, queueDepth: 0, oldestWaitSeconds: 0 },
      },
    });
  });

  it('uses the default lock directory and slot count and the default budget', async () => {
    const { executor, argvs, options } = fakeExecutor();
    await new HostPressureAdapter({ executor }).readHostPressure(REQUEST);
    expect((argvs[0] ?? []).slice(4)).toEqual(['/tmp', '8', '/mnt/pool']);
    expect(options).toEqual([{ timeoutMs: 10_000, maxBufferBytes: 65_536 }]);
  });

  it('never interpolates caller values into the script and never takes a lock', async () => {
    const { executor, argvs } = fakeExecutor();
    await new HostPressureAdapter({ executor }).readHostPressure({
      paths: ['/a; rm -rf /', '/$(id)', "/it's"],
      gateSlotLockDir: '/tmp/`x`',
    });
    const argv = argvs[0] ?? [];
    const script = argv[2] ?? '';
    for (const caller of ['rm -rf', '$(id)', "it's", '`x`']) {
      expect(script).not.toContain(caller);
    }
    expect(script).not.toMatch(/flock/);
    expect(script).not.toMatch(/>>|exec 9/);
    expect(argv.slice(6)).toEqual(['/a; rm -rf /', '/$(id)', "/it's"]);
  });

  it('derives queue depth and wait from processes still named gate-slot, by comm and elapsed seconds', async () => {
    const { executor, argvs } = fakeExecutor();
    await new HostPressureAdapter({ executor }).readHostPressure(REQUEST);
    const script = (argvs[0] ?? [])[2] ?? '';
    expect(script).toContain('ps -eo etimes=,comm=');
    expect(script).toContain('$2 == "gate-slot"');
    expect(script).toContain('waiting=');
    expect(script).toContain('oldest_wait_s=');
    expect(script).toContain('/proc/locks');
    expect(script).toContain('if ($1 + 0 > m) m = $1 + 0');
    expect(script).toContain('c++');
    // An existing lock file whose inode cannot be read makes held unknown, never 0.
    expect(script).toContain('[ -n "$ino" ] || ok=0');
    expect(script).toContain('[ "$ok" = 1 ] && echo "held=$held"');
  });

  it('prints each path with printf, never echo, and reads free bytes as one bare number', async () => {
    const { executor, argvs } = fakeExecutor();
    await new HostPressureAdapter({ executor }).readHostPressure(REQUEST);
    const script = (argvs[0] ?? [])[2] ?? '';
    expect(script).toContain("printf 'DFPATH %s");
    expect(script).not.toMatch(/echo "DFPATH/);
    expect(script).toContain('df -B1 --output=avail');
  });

  it('returns command-failed on non-zero exit, null exitCode, signal, spawn error, or max-buffer', async () => {
    for (const answer of [
      { exitCode: 3 },
      { exitCode: null },
      { signal: 'SIGKILL' },
      { error: 'spawn failed' },
      { exitCode: null, errorCode: 'spawn-error' as const },
      { exitCode: null, errorCode: 'max-buffer' as const },
    ]) {
      const { executor, argvs } = fakeExecutor(answer);
      await expect(new HostPressureAdapter({ executor }).readHostPressure(REQUEST)).resolves.toEqual(
        UNAVAILABLE('command-failed'),
      );
      expect(argvs).toHaveLength(1);
    }
  });

  it('returns timeout when CommandExecutorPort reports errorCode timeout', async () => {
    const { executor } = fakeExecutor({ exitCode: null, errorCode: 'timeout', error: 'timed out' });
    await expect(new HostPressureAdapter({ executor }).readHostPressure(REQUEST)).resolves.toEqual(
      UNAVAILABLE('timeout'),
    );
  });

  it('returns empty-output on empty, whitespace-only, non-string, or oversized stdout', async () => {
    for (const stdout of ['', '  \n\t', 42 as unknown as string, 'x'.repeat(2049)]) {
      const { executor } = fakeExecutor({ stdout });
      await expect(
        new HostPressureAdapter({ executor, maxBufferBytes: 2048 }).readHostPressure(REQUEST),
      ).resolves.toEqual(UNAVAILABLE('empty-output'));
    }
  });

  it('returns executor-error when executor.run rejects or throws', async () => {
    const rejecting: CommandExecutorPort = {
      run: vi.fn(async () => {
        throw new Error('transport died');
      }),
    };
    const throwing: CommandExecutorPort = {
      run: vi.fn(() => {
        throw new Error('sync throw');
      }),
    };
    for (const executor of [rejecting, throwing]) {
      await expect(new HostPressureAdapter({ executor }).readHostPressure(REQUEST)).resolves.toEqual(
        UNAVAILABLE('executor-error'),
      );
    }
  });

  it('returns missing-port-method when executor.run is absent', async () => {
    for (const executor of [undefined, null, {}, { run: 'nope' }] as unknown[]) {
      const adapter = new HostPressureAdapter({ executor: executor as CommandExecutorPort });
      await expect(adapter.readHostPressure(REQUEST)).resolves.toEqual(UNAVAILABLE('missing-port-method'));
    }
  });

  it('returns budget-exhausted without spawning when timeoutMs or maxBufferBytes is non-positive or non-finite', async () => {
    const { executor, argvs } = fakeExecutor();
    for (const budget of [
      { timeoutMs: 0 },
      { timeoutMs: -1 },
      { timeoutMs: Number.NaN },
      { timeoutMs: Number.POSITIVE_INFINITY },
      { maxBufferBytes: 0 },
      { maxBufferBytes: -5 },
      { maxBufferBytes: Number.POSITIVE_INFINITY },
    ]) {
      await expect(new HostPressureAdapter({ executor, ...budget }).readHostPressure(REQUEST)).resolves.toEqual(
        UNAVAILABLE('budget-exhausted'),
      );
    }
    expect(argvs).toEqual([]);
  });

  it('refuses null or undefined request and null path elements without spawning', async () => {
    const { executor, argvs } = fakeExecutor();
    const adapter = new HostPressureAdapter({ executor });
    for (const request of [null, undefined, 'x', 7, { paths: [null] }, { paths: [undefined] }, {}] as unknown[]) {
      await expect(adapter.readHostPressure(request as HostPressureRequest)).resolves.toEqual(
        UNAVAILABLE('invalid-request'),
      );
    }
    expect(argvs).toEqual([]);
  });

  it('refuses non-array or sparse paths without spawning', async () => {
    const { executor, argvs } = fakeExecutor();
    const adapter = new HostPressureAdapter({ executor });
    // eslint-disable-next-line no-sparse-arrays
    const sparse = ['/a', , '/b'];
    for (const paths of ['/a', 7, { 0: '/a', length: 1 }, sparse, [], Array.from({ length: 33 }, () => '/a')] as unknown[]) {
      await expect(adapter.readHostPressure({ paths } as unknown as HostPressureRequest)).resolves.toEqual(
        UNAVAILABLE('invalid-request'),
      );
    }
    expect(argvs).toEqual([]);
  });

  it('refuses unsafe paths, lock directories and slot counts without spawning', async () => {
    const { executor, argvs } = fakeExecutor();
    const adapter = new HostPressureAdapter({ executor });
    const bad: unknown[] = [
      { paths: ['relative'] },
      { paths: ['/a/../b'] },
      { paths: ['/a\nb'] },
      { paths: ['/a\0b'] },
      { paths: [`/${'x'.repeat(512)}`] },
      { paths: [42] },
      { paths: ['/a'], gateSlotLockDir: 'rel' },
      { paths: ['/a'], gateSlotLockDir: '/x/../y' },
      { paths: ['/a'], gateSlotLockDir: 7 },
      { paths: ['/a'], gateSlotCount: 0 },
      { paths: ['/a'], gateSlotCount: 65 },
      { paths: ['/a'], gateSlotCount: 1.5 },
      { paths: ['/a'], gateSlotCount: '8' },
    ];
    for (const request of bad) {
      await expect(adapter.readHostPressure(request as HostPressureRequest)).resolves.toEqual(
        UNAVAILABLE('invalid-request'),
      );
    }
    expect(argvs).toEqual([]);
  });

  it('refuses throwing getter or Proxy request without invoking getter or spawning', async () => {
    const { executor, argvs } = fakeExecutor();
    const adapter = new HostPressureAdapter({ executor });
    let runs = 0;
    const getterRequest = {
      get paths(): string[] {
        runs += 1;
        return ['/a'];
      },
    };
    const getterElement = ['/a'];
    Object.defineProperty(getterElement, 0, {
      get() {
        runs += 1;
        return '/a';
      },
    });
    const getterLock = {
      paths: ['/a'],
      get gateSlotLockDir(): string {
        runs += 1;
        return '/tmp';
      },
    };
    const proxyRequest = new Proxy({ paths: ['/a'] }, {
      get() {
        runs += 1;
        throw new Error('trap');
      },
      getOwnPropertyDescriptor() {
        runs += 1;
        throw new Error('trap');
      },
    });
    const proxyPaths = new Proxy(['/a'], {
      get() {
        runs += 1;
        throw new Error('trap');
      },
    });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const request of [getterRequest, { paths: getterElement }, getterLock, proxyRequest, { paths: proxyPaths }, revoked.proxy]) {
      await expect(adapter.readHostPressure(request as unknown as HostPressureRequest)).resolves.toEqual(
        UNAVAILABLE('invalid-request'),
      );
    }
    expect(runs).toBe(0);
    expect(argvs).toEqual([]);
  });

  it('never echoes raw command output or stderr in the returned value', async () => {
    const { executor } = fakeExecutor({
      stdout: `SECRET-RAW-LINE\n${OK_STDOUT}`,
      stderr: 'SECRET-STDERR',
    });
    const ok = await new HostPressureAdapter({ executor }).readHostPressure(REQUEST);
    expect(JSON.stringify(ok)).not.toContain('SECRET');
    const failed = fakeExecutor({ exitCode: 1, stdout: 'SECRET-OUT', stderr: 'SECRET-ERR', error: 'SECRET-ERROR' });
    const bad = await new HostPressureAdapter({ executor: failed.executor }).readHostPressure(REQUEST);
    expect(JSON.stringify(bad)).not.toContain('SECRET');
  });
});
