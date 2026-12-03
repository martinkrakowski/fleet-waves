/**
 * `doctor --host` container disk-quota line (AB-OP1B): a lane-runner host
 * with a declared container reports its root-quota headroom through the
 * injected `ContainerDiskQuotaPort`, numbers only; every unreadable,
 * malformed or hostile state is `quota-unknown`, and a host with no declared
 * container is `not-checked` and passes.
 */

import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel } from '@fleet/installation';
import type {
  ContainerDiskQuotaPort,
  ContainerDiskQuotaRequest,
  ContainerDiskQuotaResult,
} from '@fleet/work-execution';

import { doctorCommand, type CliIo, type DoctorCliOptions } from './index.js';

const MODEL = {
  schemaVersion: 2,
  hosts: {
    lanehost: {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['lane-runner'],
    },
  },
  tools: ['claude-code'],
  seats: [],
} as unknown as FleetInstallationModel;

const INSTALLATION_HOSTS = (container: string | undefined, transport = 'local') => ({
  schemaVersion: 2,
  forge: { mode: 'none' },
  hosts: {
    lanehost: {
      transport,
      ...(transport === 'ssh' ? { sshAlias: 'm' } : {}),
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['lane-runner'],
      ...(container !== undefined ? { container } : {}),
    },
  },
});

const loadResultWith = (container: string | undefined, transport = 'local') =>
  ({
    status: 'loaded',
    file: '/installation/fleet.json',
    installation: INSTALLATION_HOSTS(container, transport),
    model: MODEL,
    warnings: [],
  }) as unknown as NonNullable<DoctorCliOptions['loadResult']>;

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  };
}

/** A passing host-probe executor: mktemp answers a path, nc answers closed. */
const passingProbeExecutor = {
  async run(argv: readonly string[]) {
    if (argv.join(' ').includes('.fleet-probe.XXXXXX')) {
      return { exitCode: 0, signal: null, stdout: '/srv/fleet/worktrees/.fleet-probe.probe1', stderr: '' };
    }
    if (argv.includes('nc')) {
      return { exitCode: 1, signal: null, stdout: '', stderr: '' };
    }
    return { exitCode: 0, signal: null, stdout: 'tool 1.0.0', stderr: '' };
  },
};

/** A fake container-quota port recording its request and answering once. */
function fakePort(answer: unknown | ((request: ContainerDiskQuotaRequest) => unknown), opts?: {
  method?: unknown;
}): { port: ContainerDiskQuotaPort; requests: ContainerDiskQuotaRequest[] } {
  const requests: ContainerDiskQuotaRequest[] = [];
  const method =
    opts?.method ??
    (async (request: ContainerDiskQuotaRequest): Promise<ContainerDiskQuotaResult | unknown> => {
      requests.push(request);
      return typeof answer === 'function' ? (answer as (r: ContainerDiskQuotaRequest) => unknown)(request) : answer;
    });
  return { requests, port: { readContainerDiskQuota: method as ContainerDiskQuotaPort['readContainerDiskQuota'] } };
}

const GB = 1024 ** 3;
const ok = (usedBytes: number, totalBytes: number): ContainerDiskQuotaResult => ({
  outcome: 'ok',
  usedBytes,
  totalBytes,
});

describe('doctor --host container disk quota (AB-OP1B)', () => {
  it('passes with numbers-only detail when headroom is at or above 10%', async () => {
    const { io, stdout } = captureIo();
    const { port, requests } = fakePort(ok(4 * GB, 10 * GB));
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
    });
    expect(code).toBe(0);
    expect(requests).toEqual([{ instanceName: 'lane1' }]);
    const line = stdout.find((text) => text.includes('container-disk-quota')) ?? '';
    expect(line).toContain('PASS host lanehost container-disk-quota — ');
    expect(line).toContain('6.0 GiB (60.0%) free of 10.0 GiB');
    expect(line).not.toMatch(/quota-unknown|quota-low/);
    expect(line).not.toContain('lxc');
    expect(line).not.toContain('json');
  });

  it('fails quota-low with numbers-only detail when headroom is below 10%', async () => {
    const { io, stdout } = captureIo();
    const { port } = fakePort(ok(9.5 * GB, 10 * GB));
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
    });
    expect(code).toBe(1);
    const line = stdout.find((text) => text.includes('container-disk-quota')) ?? '';
    expect(line).toContain('FAIL host lanehost container-disk-quota — quota-low: 0.5 GiB (5.0%) free of 10.0 GiB');
  });

  it('honours the diskQuotaMinHeadroom override', async () => {
    const { io, stdout } = captureIo();
    const { port } = fakePort(ok(7 * GB, 10 * GB));
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
      diskQuotaMinHeadroom: 0.5,
    });
    expect(code).toBe(1);
    const line = stdout.find((text) => text.includes('container-disk-quota')) ?? '';
    expect(line).toContain('quota-low: 3.0 GiB (30.0%) free of 10.0 GiB');
  });

  it('reports UNKNOWN quota-unknown on unreadable or zero-total port result', async () => {
    for (const answer of [
      { outcome: 'unavailable', reason: 'quota-unknown' },
      { outcome: 'ok', usedBytes: 0, totalBytes: 0 },
      { outcome: 'ok', usedBytes: 10, totalBytes: -5 },
      { outcome: 'ok' },
    ] as unknown[]) {
      const { io, stdout } = captureIo();
      const { port } = fakePort(answer);
      const code = await doctorCommand(['--host', 'lanehost'], io, {
        loadResult: loadResultWith('lane1'),
        hostProbeExecutor: passingProbeExecutor,
        containerDiskQuota: port,
      });
      expect(code).toBe(1);
      expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
    }
  });

  it('reports UNKNOWN quota-unknown when port returns an array or primitive', async () => {
    for (const answer of [[400, 1000], [100, 1000], 'ok', 42, true]) {
      const { io, stdout } = captureIo();
      const { port } = fakePort(answer as unknown);
      const code = await doctorCommand(['--host', 'lanehost'], io, {
        loadResult: loadResultWith('lane1'),
        hostProbeExecutor: passingProbeExecutor,
        containerDiskQuota: port,
      });
      expect(code).toBe(1);
      expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
    }
  });

  it('reports UNKNOWN quota-unknown when port returns null or undefined', async () => {
    for (const answer of [null, undefined]) {
      const { io, stdout } = captureIo();
      const { port } = fakePort(answer);
      const code = await doctorCommand(['--host', 'lanehost'], io, {
        loadResult: loadResultWith('lane1'),
        hostProbeExecutor: passingProbeExecutor,
        containerDiskQuota: port,
      });
      expect(code).toBe(1);
      expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
    }
  });

  it('reports UNKNOWN quota-unknown on malformed port result', async () => {
    for (const answer of [{ outcome: 'surprise' }, { outcome: 'unavailable' }, 'unavailable', 7]) {
      const { io, stdout } = captureIo();
      const { port } = fakePort(answer);
      const code = await doctorCommand(['--host', 'lanehost'], io, {
        loadResult: loadResultWith('lane1'),
        hostProbeExecutor: passingProbeExecutor,
        containerDiskQuota: port,
      });
      expect(code).toBe(1);
      expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
    }
  });

  it('reports UNKNOWN quota-unknown when optional port method is missing or non-function', async () => {
    for (const port of [{}, { readContainerDiskQuota: 'nope' }]) {
      const { io, stdout } = captureIo();
      const code = await doctorCommand(['--host', 'lanehost'], io, {
        loadResult: loadResultWith('lane1'),
        hostProbeExecutor: passingProbeExecutor,
        containerDiskQuota: port as unknown as ContainerDiskQuotaPort,
      });
      expect(code).toBe(1);
      expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
    }
  });

  it('reports UNKNOWN quota-unknown without invoking throwing getters on port or result', async () => {
    const hostilePort = {
      get readContainerDiskQuota(): ContainerDiskQuotaPort['readContainerDiskQuota'] {
        throw new Error('getter must never run');
      },
    };
    const { io, stdout } = captureIo();
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: hostilePort as unknown as ContainerDiskQuotaPort,
    });
    expect(code).toBe(1);
    expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');

    const hostileResult = {
      get outcome(): string {
        throw new Error('getter must never run');
      },
    };
    const { io: io2, stdout: stdout2 } = captureIo();
    const { port } = fakePort(() => hostileResult);
    const code2 = await doctorCommand(['--host', 'lanehost'], io2, {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
    });
    expect(code2).toBe(1);
    expect(stdout2.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
  });

  it('never falls back to a real adapter when a supplied port lacks a method, even if the fallback would pass', async () => {
    const lxdState = JSON.stringify({ disk: { root: { usage: 1, total: 1000 } } });
    const probe = {
      async run(argv: readonly string[]) {
        if (argv.join(' ').includes('lxc')) {
          return { exitCode: 0, signal: null, stdout: lxdState, stderr: '' };
        }
        return passingProbeExecutor.run(argv);
      },
    };
    for (const port of [{}, { readContainerDiskQuota: 'nope' }]) {
      const { io, stdout } = captureIo();
      await doctorCommand(['--host', 'lanehost'], io, {
        loadResult: loadResultWith('lane1'),
        hostProbeExecutor: probe,
        containerDiskQuota: port as unknown as ContainerDiskQuotaPort,
      });
      const out = stdout.join('');
      expect(out).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
      expect(out).not.toContain('PASS host lanehost container-disk-quota');
    }
  });

  it('reports UNKNOWN quota-unknown when options carry throwing getters', async () => {
    const hostileOptions = {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      get containerDiskQuota(): ContainerDiskQuotaPort {
        throw new Error('getter must never run');
      },
    };
    const { io, stdout } = captureIo();
    const code = await doctorCommand(['--host', 'lanehost'], io, hostileOptions);
    expect(code).toBe(1);
    expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');

    const { port } = fakePort(ok(900, 1000));
    const hostileThreshold = {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
      get diskQuotaMinHeadroom(): number {
        throw new Error('getter must never run');
      },
    };
    const { io: io2, stdout: stdout2 } = captureIo();
    const code2 = await doctorCommand(['--host', 'lanehost'], io2, hostileThreshold);
    expect(code2).toBe(1);
    expect(stdout2.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
  });

  it('reports UNKNOWN quota-unknown when the port returns a class instance rather than a plain record', async () => {
    class Reading {
      outcome = 'ok';
      usedBytes = 100;
      totalBytes = 1000;
    }
    const { io, stdout } = captureIo();
    const { port } = fakePort(new Reading());
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
    });
    expect(code).toBe(1);
    expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
  });

  it('passes not-checked for a lane-runner host with no declared container', async () => {
    const { io, stdout } = captureIo();
    let portUsed = false;
    const { port } = fakePort(() => {
      portUsed = true;
      return ok(0, 1000);
    });
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith(undefined),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
    });
    expect(code).toBe(0);
    expect(portUsed).toBe(false);
    expect(stdout.join('')).toContain('PASS host lanehost container-disk-quota — not-checked');
  });

  it('adapts an injected host probe executor over ssh and reports the reading', async () => {
    const calls: string[][] = [];
    const executor = {
      async run(argv: readonly string[]) {
        calls.push([...argv]);
        if (argv.join(' ').includes('lxc')) {
          return { exitCode: 0, signal: null, stdout: JSON.stringify({ disk: { root: { usage: 100, total: 1000 } } }), stderr: '' };
        }
        if (argv.join(' ').includes('.fleet-probe.XXXXXX')) {
          return { exitCode: 0, signal: null, stdout: '/srv/fleet/worktrees/.fleet-probe.probe1', stderr: '' };
        }
        if (argv.includes('nc') || argv.join(' ').includes(' nc ')) {
          return { exitCode: 1, signal: null, stdout: '', stderr: '' };
        }
        return { exitCode: 0, signal: null, stdout: 'tool 1.0.0', stderr: '' };
      },
    };
    const { io, stdout } = captureIo();
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith('lane1', 'ssh'),
      hostProbeExecutor: executor,
    });
    expect(code).toBe(0);
    const quotaCall = calls.find((argv) => argv.join(' ').includes('lxc')) ?? [];
    expect(quotaCall[0]).toBe('ssh');
    expect(quotaCall.join(' ')).toContain('lxc');
    expect(quotaCall.join(' ')).toContain('/1.0/instances/lane1/state');
    expect(stdout.join('')).toContain('PASS host lanehost container-disk-quota — 0.0 GiB (90.0%) free of 0.0 GiB');
  });

  it('reports UNKNOWN quota-unknown for an unsafe ssh alias without probing the container', async () => {
    const calls: string[][] = [];
    const executor = {
      async run(argv: readonly string[]) {
        calls.push([...argv]);
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const hosts = INSTALLATION_HOSTS('lane1', 'ssh') as Record<string, unknown>;
    (hosts.hosts as Record<string, unknown>).lanehost = {
      transport: 'ssh',
      sshAlias: '-bad-alias',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['lane-runner'],
      container: 'lane1',
    };
    const { io, stdout } = captureIo();
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: {
        status: 'loaded',
        file: '/installation/fleet.json',
        installation: hosts,
        model: MODEL,
        warnings: [],
      } as unknown as NonNullable<DoctorCliOptions['loadResult']>,
      hostProbeExecutor: executor,
    });
    expect(code).toBe(1);
    expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
    expect(calls.every((argv) => !argv.includes('lxc'))).toBe(true);
  });

  it('never echoes raw command output in doctor detail', async () => {
    const { io, stdout } = captureIo();
    const { port } = fakePort(() => ({
      outcome: 'ok',
      usedBytes: 400,
      totalBytes: 1000,
      raw: 'SECRET-LXC-OUTPUT',
    }));
    const code = await doctorCommand(['--host', 'lanehost'], io, {
      loadResult: loadResultWith('lane1'),
      hostProbeExecutor: passingProbeExecutor,
      containerDiskQuota: port,
    });
    expect(code).toBe(0);
    expect(stdout.join('')).not.toContain('SECRET');
  });

  it('reports UNKNOWN quota-unknown with an invalid diskQuotaMinHeadroom', async () => {
    for (const diskQuotaMinHeadroom of [0, -1, Number.NaN, Infinity]) {
      const { io, stdout } = captureIo();
      const { port } = fakePort(ok(400, 1000));
      const code = await doctorCommand(['--host', 'lanehost'], io, {
        loadResult: loadResultWith('lane1'),
        hostProbeExecutor: passingProbeExecutor,
        containerDiskQuota: port,
        diskQuotaMinHeadroom,
      });
      expect(code).toBe(1);
      expect(stdout.join('')).toContain('UNKNOWN host lanehost container-disk-quota — quota-unknown');
    }
  });
});
