import { describe, expect, it, vi } from 'vitest';

import type { DoctorCommandExecutor } from '../probes-node.js';
import { hostdVerdict, probeHostd, type HostdProbeResult, type HostdProbeSpec } from '../probes-hostd.js';

function runResult(stdout: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { exitCode: 0, signal: null, stdout, stderr: '', ...extra };
}

function executorFor(answer: unknown): { executor: DoctorCommandExecutor; calls: string[][] } {
  const calls: string[][] = [];
  const executor = {
    run: async (argv: readonly string[]) => {
      calls.push([...argv]);
      return answer;
    },
  } as unknown as DoctorCommandExecutor;
  return { executor, calls };
}

const hello = (frame: Record<string, unknown>): string => `${JSON.stringify(frame)}\n`;
const GOOD = hello({ hello: 'fleet-hostd', protocol: 1, agent: '0.1.0' });

async function probe(answer: unknown, spec: HostdProbeSpec = { host: 'box' }) {
  const { executor, calls } = executorFor(answer);
  return { result: await probeHostd(spec, executor), calls };
}

describe('probeHostd', () => {
  it('passes a matching hello frame', async () => {
    const { result } = await probe(runResult(GOOD));
    expect(result).toEqual({
      outcome: 'pass',
      reason: 'hostd protocol 1 (agent 0.1.0)',
      protocol: 1,
      agent: '0.1.0',
    });
  });

  it('runs a constant script that closes stdin, never interpolating the host', async () => {
    const { calls } = await probe(runResult(GOOD), { host: 'box', sshAlias: 'alias' });
    expect(calls).toHaveLength(1);
    const argv = calls[0] ?? [];
    expect(argv[0]).toBe('ssh');
    expect(argv).toContain('alias');
    expect(argv[argv.length - 1]).toContain('</dev/null');
  });

  it('fails a protocol mismatch', async () => {
    const { result } = await probe(runResult(hello({ hello: 'fleet-hostd', protocol: 2, agent: '0.1.0' })));
    expect(result).toEqual({ outcome: 'fail', reason: 'hostd protocol mismatch: expected 1, got 2' });
  });

  it('a protocol mismatch whose hello has no agent field is unknown, not a mismatch', async () => {
    const { result } = await probe(runResult(hello({ hello: 'fleet-hostd', protocol: 2 })));
    expect(result.outcome).toBe('unknown');
    expect(result.reason).not.toContain('mismatch');
  });

  it.each([
    ['an empty agent', ''],
    ['a 101-character agent', 'a'.repeat(101)],
    ['an agent with a C1 control', 'a\u009bb'],
    ['an agent with a bidi override', 'a\u202eb'],
  ])('a protocol mismatch whose agent is unusable is unknown: %s', async (_name, agent) => {
    const { result } = await probe(runResult(hello({ hello: 'fleet-hostd', protocol: 2, agent })));
    expect(result.outcome).toBe('unknown');
  });

  it('a protocol mismatch with a usable agent still fails', async () => {
    const { result } = await probe(runResult(hello({ hello: 'fleet-hostd', protocol: 2, agent: '0.1.0' })));
    expect(result).toEqual({ outcome: 'fail', reason: 'hostd protocol mismatch: expected 1, got 2' });
  });

  it('stdout over the byte cap is unknown even when the first line is a valid hello', async () => {
    const { result } = await probe(runResult(GOOD + ' '.repeat(65_537 - GOOD.length)));
    expect(result.outcome).toBe('unknown');
    expect(result.reason).toContain('too large');
  });

  it('stdout over the byte cap in bytes but under it in characters is unknown', async () => {
    const stdout = GOOD + 'é'.repeat(32_769);
    expect(stdout.length).toBeLessThan(65_536);
    const { result } = await probe(runResult(stdout));
    expect(result.outcome).toBe('unknown');
    expect(result.reason).toContain('too large');
  });

  it('stdout exactly at the byte cap with a valid hello passes', async () => {
    const { result } = await probe(runResult(GOOD + ' '.repeat(65_536 - GOOD.length)));
    expect(result).toEqual({
      outcome: 'pass',
      reason: 'hostd protocol 1 (agent 0.1.0)',
      protocol: 1,
      agent: '0.1.0',
    });
  });

  it('is unknown and runs nothing when the mode is off', async () => {
    const { result, calls } = await probe(runResult(GOOD), { host: 'box', mode: 'off' });
    expect(result.outcome).toBe('unknown');
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['empty alias and host', { host: '' }],
    ['local host', { host: 'local' }],
    ['unsafe alias', { host: 'box', sshAlias: '-oProxyCommand=x' }],
  ] as const)('is unknown without running for %s', async (_name, spec) => {
    const { result, calls } = await probe(runResult(GOOD), spec);
    expect(result.outcome).toBe('unknown');
    expect(calls).toHaveLength(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'is unknown without running for timeout %s',
    async (timeoutMs) => {
      const { executor, calls } = executorFor(runResult(GOOD));
      const result = await probeHostd({ host: 'box' }, executor, { timeoutMs });
      expect(result.outcome).toBe('unknown');
      expect(calls).toHaveLength(0);
    },
  );

  it('is unknown for an executor whose run is a getter, without invoking it', async () => {
    const getter = vi.fn(() => async () => runResult(GOOD));
    const executor = Object.defineProperty({}, 'run', { get: getter, enumerable: true });
    const result = await probeHostd({ host: 'box' }, executor as DoctorCommandExecutor);
    expect(result.outcome).toBe('unknown');
    expect(getter).not.toHaveBeenCalled();
  });

  it('is unknown when the executor throws', async () => {
    const executor = {
      run: async () => {
        throw new Error('boom');
      },
    } as unknown as DoctorCommandExecutor;
    expect((await probeHostd({ host: 'box' }, executor)).outcome).toBe('unknown');
  });

  it.each([
    ['a non-zero exit without a frame', runResult('', { exitCode: 255 })],
    ['a timeout error', runResult('', { exitCode: null, error: 'timed out' })],
    ['a signal', runResult('', { exitCode: null, signal: 'SIGTERM' })],
    ['empty stdout', runResult('')],
    ['malformed JSON', runResult('{nope\n')],
    ['a non-object frame', runResult('[1]\n')],
    ['a frame with another hello', runResult(hello({ hello: 'other', protocol: 1, agent: 'x' }))],
    ['a frame without an agent', runResult(hello({ hello: 'fleet-hostd', protocol: 1 }))],
    ['an over-long agent', runResult(hello({ hello: 'fleet-hostd', protocol: 1, agent: 'a'.repeat(101) }))],
    ['an agent with a C1 control', runResult(hello({ hello: 'fleet-hostd', protocol: 1, agent: 'a\u009bb' }))],
    ['an agent with a bidi override', runResult(hello({ hello: 'fleet-hostd', protocol: 1, agent: 'a\u202eb' }))],
    ['an agent with a bidi isolate', runResult(hello({ hello: 'fleet-hostd', protocol: 1, agent: 'a\u2066b' }))],
    ['a first line over 4096 characters', runResult(`${'x'.repeat(4097)}\n${GOOD}`)],
    [
      'a __proto__ own key',
      runResult('{"hello":"fleet-hostd","protocol":1,"agent":"0.1.0","__proto__":{"a":1}}\n'),
    ],
    ['a Proxy result', new Proxy(runResult(GOOD), {})],
    [
      'a throwing-getter result',
      Object.defineProperty(runResult(GOOD), 'stdout', {
        get: () => {
          throw new Error('getter ran');
        },
        enumerable: true,
      }),
    ],
  ])('is unknown for %s', async (_name, answer) => {
    const { result } = await probe(answer);
    expect(result.outcome).toBe('unknown');
  });
});

describe('hostdVerdict', () => {
  it('maps pass to PASS, fail to FAIL and unknown to UNKNOWN', () => {
    const results: HostdProbeResult[] = [
      { outcome: 'pass', reason: 'ok', protocol: 1, agent: 'a' },
      { outcome: 'fail', reason: 'bad' },
      { outcome: 'unknown', reason: 'who knows' },
    ];
    expect(results.map((r) => hostdVerdict('box', r).status)).toEqual(['PASS', 'FAIL', 'UNKNOWN']);
    expect(hostdVerdict('box', results[0] as HostdProbeResult)).toMatchObject({
      scope: 'host',
      subject: 'box',
      check: 'hostd',
    });
  });
});
