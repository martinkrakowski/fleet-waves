// The runner tunnel's ssh invocation: an absolute binary, non-interactive
// options, and no spawn when there is nothing safe to run.
import { describe, it, expect } from 'vitest';

import { RunnerTunnelAdapter, type TunnelChild } from '../runner-tunnel.js';

function adapterWith(options: { readonly sshHost?: string; readonly executable?: string }) {
  const argvs: string[][] = [];
  let probes = 0;
  const child: TunnelChild = {
    exited: new Promise(() => undefined),
    stop: () => undefined,
    release: () => undefined,
  };
  const adapter = new RunnerTunnelAdapter({
    sshHost: options.sshHost ?? 'lane-host',
    remotePort: 46000,
    sshCandidates: ['/first/ssh', '/second/ssh'],
    isExecutable: (candidate) => candidate === options.executable,
    isPortListening: async () => {
      probes += 1;
      return probes > 1;
    },
    spawner: (argv) => {
      argvs.push([...argv]);
      return child;
    },
    sleep: async () => undefined,
  });
  return { adapter, argvs };
}

describe('RunnerTunnelAdapter ssh invocation', () => {
  it('resolves absolute ssh binary and passes BatchMode and ConnectTimeout without disabling connection sharing', async () => {
    const { adapter, argvs } = adapterWith({ executable: '/second/ssh' });
    expect(await adapter.ensureTunnel()).toBe('opened');
    expect(argvs).toHaveLength(1);
    const argv = argvs[0]!;
    expect(argv[0]).toBe('/second/ssh');
    expect(argv).toContain('BatchMode=yes');
    expect(argv).toContain('ConnectTimeout=15');
    expect(argv).not.toContain('-F');
    expect(argv.filter((word) => /control(master|path|persist)/i.test(word))).toEqual([]);
  });

  it('returns failed without spawning when no ssh binary candidate is executable', async () => {
    const { adapter, argvs } = adapterWith({});
    expect(await adapter.ensureTunnel()).toBe('failed');
    expect(argvs).toEqual([]);
    expect(adapter.owned).toBe(false);
  });

  it('returns failed without spawning when sshHost is unsafe', async () => {
    for (const sshHost of ['-oProxyCommand=x', '   ']) {
      const { adapter, argvs } = adapterWith({ sshHost, executable: '/first/ssh' });
      expect(await adapter.ensureTunnel()).toBe('failed');
      expect(argvs).toEqual([]);
    }
  });
});
