import { describe, expect, it, vi } from 'vitest';

import { checkRunnerEntry, checkRunnerRegistry, type RunnerDoctorProbes } from '../runner-health.js';
import { MAX_RUNNERS, type RunnerRegistryEntry, type RunnerRegistryResult } from '../runner-registry.js';

const ENTRY: RunnerRegistryEntry = {
  runnerId: 'runner-a',
  host: 'box1',
  leaseScope: 'gates',
  credentialFile: '/etc/fleet/runner-a.digest',
  maxHeartbeatAgeMs: 120_000,
};
const NOW = 1_000_000;
const opts = { nowMs: () => NOW };
const probes = (fileMode: unknown, beat?: unknown): RunnerDoctorProbes =>
  ({
    fileMode: async () => fileMode,
    ...(beat === undefined ? {} : { runnerHeartbeatMs: async () => beat }),
  }) as unknown as RunnerDoctorProbes;
const find = (lines: { check: string }[], check: string) => lines.find((l) => l.check === check) as never as {
  status: string;
  detail: string;
  scope: string;
  subject: string;
};

describe('checkRunnerEntry', () => {
  it('emits three lines in fixed order with the right scopes', async () => {
    const lines = await checkRunnerEntry(ENTRY, probes(0o600, NOW - 1000), opts);
    expect(lines.map((l) => [l.scope, l.check, l.status])).toEqual([
      ['host', 'lease-scope', 'PASS'],
      ['host', 'heartbeat-age', 'PASS'],
      ['credential', 'credential-mode', 'PASS'],
    ]);
    expect(lines[0]?.detail).toBe('lease scope gates on box1');
    expect(lines[2]?.subject).toBe(ENTRY.credentialFile);
  });

  it('fails lease-scope when scope or host is invalid', async () => {
    for (const bad of [{ leaseScope: '' }, { host: '' }, { host: 'a b' }, { leaseScope: 'x\ny' }]) {
      const lines = await checkRunnerEntry({ ...ENTRY, ...bad }, probes(0o600), opts);
      expect(find(lines, 'lease-scope').status).toBe('FAIL');
    }
  });

  it('reports UNKNOWN when runnerHeartbeatMs is omitted', async () => {
    const lines = await checkRunnerEntry(ENTRY, probes(0o600), opts);
    expect(find(lines, 'heartbeat-age')).toMatchObject({ status: 'UNKNOWN', detail: 'heartbeat probe not available' });
  });

  it('fails heartbeat-age when last heartbeat exceeds maxHeartbeatAgeMs', async () => {
    const stale = await checkRunnerEntry(ENTRY, probes(0o600, NOW - 120_001), opts);
    expect(find(stale, 'heartbeat-age').status).toBe('FAIL');
    const edge = await checkRunnerEntry(ENTRY, probes(0o600, NOW - 120_000), opts);
    expect(find(edge, 'heartbeat-age').status).toBe('PASS');
  });

  it('reports UNKNOWN for hostile, failing, invalid, or future heartbeat readings', async () => {
    for (const beat of [null, 'x', 1.5, -1, NOW + 1, Number.NaN]) {
      const p = { fileMode: async () => 0o600, runnerHeartbeatMs: async () => beat } as unknown as RunnerDoctorProbes;
      expect(find(await checkRunnerEntry(ENTRY, p, opts), 'heartbeat-age').status).toBe('UNKNOWN');
    }
    const rejecting = { fileMode: async () => 0o600, runnerHeartbeatMs: async () => Promise.reject(new Error('x')) };
    expect(find(await checkRunnerEntry(ENTRY, rejecting, opts), 'heartbeat-age').status).toBe('UNKNOWN');
    const throwing = {
      fileMode: async () => 0o600,
      runnerHeartbeatMs: () => {
        throw new Error('x');
      },
    };
    expect(find(await checkRunnerEntry(ENTRY, throwing as never, opts), 'heartbeat-age').status).toBe('UNKNOWN');
    const getter = {
      fileMode: async () => 0o600,
      get runnerHeartbeatMs(): unknown {
        throw new Error('getter invoked');
      },
    };
    expect(find(await checkRunnerEntry(ENTRY, getter as never, opts), 'heartbeat-age').status).toBe('UNKNOWN');
    for (const nowMs of [() => -1, () => 1.5, () => Number.NaN, () => 'x', () => { throw new Error('x'); }]) {
      const lines = await checkRunnerEntry(ENTRY, probes(0o600, 5), { nowMs: nowMs as never });
      expect(find(lines, 'heartbeat-age').status).toBe('UNKNOWN');
    }
  });

  it('reports UNKNOWN on exhausted timeout budget and timed-out probes', async () => {
    const fileMode = vi.fn(async () => 0o600);
    const beat = vi.fn(async () => NOW);
    const p = { fileMode, runnerHeartbeatMs: beat };
    for (const timeoutMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const lines = await checkRunnerEntry(ENTRY, p, { ...opts, timeoutMs });
      expect(find(lines, 'heartbeat-age').status).toBe('UNKNOWN');
      expect(find(lines, 'credential-mode').status).toBe('UNKNOWN');
    }
    expect(beat).not.toHaveBeenCalled();
    expect(fileMode).not.toHaveBeenCalled();
    const hang = { fileMode: () => new Promise<number>(() => undefined), runnerHeartbeatMs: () => new Promise<number>(() => undefined) };
    const lines = await checkRunnerEntry(ENTRY, hang, { ...opts, timeoutMs: 20 });
    expect(find(lines, 'heartbeat-age').status).toBe('UNKNOWN');
    expect(find(lines, 'credential-mode').status).toBe('UNKNOWN');
  });

  it('fails credential-mode when file is missing', async () => {
    const lines = await checkRunnerEntry(ENTRY, probes(undefined), opts);
    expect(find(lines, 'credential-mode')).toMatchObject({ status: 'FAIL', detail: 'missing' });
  });

  it('fails credential-mode for any mode other than 0600', async () => {
    for (const [mode, octal] of [[0o644, '0644'], [0o640, '0640'], [0o400, '0400'], [0o700, '0700'], [0o666, '0666']] as const) {
      const line = find(await checkRunnerEntry(ENTRY, probes(mode), opts), 'credential-mode');
      expect(line.status).toBe('FAIL');
      expect(line.detail).toBe(`mode ${octal}, expected 0600`);
    }
    const ok = find(await checkRunnerEntry(ENTRY, probes(0o100600), opts), 'credential-mode');
    expect(ok.status).toBe('UNKNOWN');
  });

  it('reports UNKNOWN when fileMode fails or returns an invalid mode', async () => {
    for (const mode of [-1, 1.5, 0o10000, 'x', null, Number.NaN]) {
      expect(find(await checkRunnerEntry(ENTRY, probes(mode), opts), 'credential-mode').status).toBe('UNKNOWN');
    }
    const rejecting = { fileMode: () => Promise.reject(new Error('x')) };
    expect(find(await checkRunnerEntry(ENTRY, rejecting, opts), 'credential-mode').status).toBe('UNKNOWN');
    const getter = {
      get fileMode(): unknown {
        throw new Error('getter invoked');
      },
    };
    expect(find(await checkRunnerEntry(ENTRY, getter as never, opts), 'credential-mode').status).toBe('UNKNOWN');
  });

  it('reports UNKNOWN for a host that failed validation without calling fileMode', async () => {
    const fileMode = vi.fn(async () => 0o600);
    for (const host of ['', 'a b', '-x', 'h\nx']) {
      const lines = await checkRunnerEntry({ ...ENTRY, host }, { fileMode }, opts);
      expect(find(lines, 'credential-mode').status).toBe('UNKNOWN');
    }
    expect(fileMode).not.toHaveBeenCalled();
  });

  it('calls only fileMode for the credential and never a content reader', async () => {
    const readFile = vi.fn();
    const fileMode = vi.fn(async () => 0o600);
    await checkRunnerEntry(ENTRY, { fileMode, readFile } as never, opts);
    expect(fileMode).toHaveBeenCalledWith('box1', ENTRY.credentialFile);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('survives a throwing getter on the entry without reading further', async () => {
    const hostile = {
      runnerId: 'r',
      get credentialFile(): string {
        throw new Error('getter invoked');
      },
    };
    const lines = await checkRunnerEntry(hostile as never, probes(0o600), opts);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe('UNKNOWN');
  });

  it('redacts token-shaped strings from details', async () => {
    const lines = await checkRunnerEntry({ ...ENTRY, leaseScope: 'sk-abcdefghijklmnopqrstuvwxyz0123456789' }, probes(0o600), opts);
    expect(JSON.stringify(lines)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
  });
});

describe('checkRunnerRegistry', () => {
  const ok = (runners: RunnerRegistryEntry[]): RunnerRegistryResult => ({ ok: true, registry: { schemaVersion: 1, runners } });

  it('checks each runner in declared order', async () => {
    const b = { ...ENTRY, runnerId: 'runner-b' };
    const lines = await checkRunnerRegistry(ok([ENTRY, b]), probes(0o600, NOW), opts);
    expect(lines).toHaveLength(6);
    expect(lines.filter((l) => l.check === 'lease-scope').map((l) => l.subject)).toEqual(['runner-a', 'runner-b']);
  });

  it('reports UNKNOWN when registry result is refused or unreadable', async () => {
    const refused = await checkRunnerRegistry({ ok: false, reason: 'missing' }, probes(0o600), opts);
    expect(refused).toEqual([
      { scope: 'installation', subject: 'runner-registry', check: 'runner-registry', status: 'UNKNOWN', detail: 'runner registry unreadable: missing' },
    ]);
    for (const bad of [null, undefined, 5, { ok: true }, { ok: true, registry: { runners: 'x' } }]) {
      const lines = await checkRunnerRegistry(bad as never, probes(0o600), opts);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.status).toBe('UNKNOWN');
    }
    const getter = { get ok(): boolean { throw new Error('x'); } };
    const many = Array.from({ length: MAX_RUNNERS + 1 }, (_, i) => ({ ...ENTRY, runnerId: `r${i}` }));
    const sparse = [ENTRY, , { ...ENTRY, runnerId: 'b' }]; // eslint-disable-line no-sparse-arrays
    const lying = Object.assign([ENTRY], { length: 2 ** 31 });
    const fileMode = vi.fn(async () => 0o600);
    for (const runners of [many, sparse, lying, new Proxy([ENTRY], {})]) {
      const lines = await checkRunnerRegistry(ok(runners as never), { fileMode }, opts);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ check: 'runner-registry', status: 'UNKNOWN' });
    }
    expect(fileMode).not.toHaveBeenCalled();
    const exactly = Array.from({ length: MAX_RUNNERS }, (_, i) => ({ ...ENTRY, runnerId: `r${i}` }));
    expect(await checkRunnerRegistry(ok(exactly), { fileMode }, opts)).toHaveLength(MAX_RUNNERS * 3);
    expect((await checkRunnerRegistry(getter as never, probes(0o600), opts))[0]?.status).toBe('UNKNOWN');
  });
});
