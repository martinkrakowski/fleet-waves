// GCU4: the gate-job sweep resolves each lane-runner host with the routing block the installation confirms,
// so an ssh host is accepted by the recorded-host confirmation and a changed one is still refused.
import { describe, expect, it } from 'vitest';
import { confirmRecordedHost, type AttemptRunnerRecord } from '@fleet/work-execution';

import { gateHostExecutors, recordedHostRecord } from '../composition/conductor.js';

const installation = {
  schemaVersion: 2,
  hosts: {
    midnight: { transport: 'ssh', sshAlias: 'sol', roles: ['lane-runner'], runner: { kind: 'opencode', port: 4166 } },
    local1: { transport: 'local', roles: ['lane-runner'], runner: { kind: 'opencode', port: 4096 } },
    storage: { transport: 'ssh', sshAlias: 'store', roles: ['storage'] },
  },
} as never;

function resolverFor(hosts: Readonly<Record<string, unknown>>, seen: AttemptRunnerRecord[] = []) {
  return (recorded: AttemptRunnerRecord) => {
    seen.push(recorded);
    const confirmed = confirmRecordedHost(recorded, hosts as never);
    return confirmed.ok ? { ok: true as const, executor: { name: confirmed.name } as never } : { ok: false as const, reason: confirmed.reason };
  };
}

describe('gateHostExecutors', () => {
  it('accepts an ssh gate host and a local one, and leaves out a host that is not a lane runner', () => {
    const seen: AttemptRunnerRecord[] = [];
    const hosts = (installation as { hosts: Record<string, unknown> }).hosts;
    const executors = gateHostExecutors(installation, resolverFor(hosts, seen) as never);
    expect(executors).toHaveLength(2);
    expect(seen.map((r) => r.hostName)).toEqual(['midnight', 'local1']);
    expect(seen[0]).toMatchObject({ host: 'sol', remotePort: 4166 });
    expect(seen[1]).toMatchObject({ host: null, remotePort: 4096 });
  });

  it('a host whose alias or port changed since the record is still refused', () => {
    const record = recordedHostRecord(installation, 'midnight');
    expect(confirmRecordedHost(record, (installation as { hosts: never }).hosts).ok).toBe(true);
    const moved = { midnight: { transport: 'ssh', sshAlias: 'elsewhere', roles: ['lane-runner'], runner: { kind: 'opencode', port: 4166 } } };
    expect(confirmRecordedHost(record, moved as never).ok).toBe(false);
    const reported = { midnight: { transport: 'ssh', sshAlias: 'sol', roles: ['lane-runner'], runner: { kind: 'opencode', port: 4999 } } };
    expect(confirmRecordedHost(record, reported as never).ok).toBe(false);
    expect(confirmRecordedHost(recordedHostRecord(installation, 'gone'), (installation as { hosts: never }).hosts).ok).toBe(false);
  });
});
