import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';
import { resolveMergePolicy } from '../policy.js';
import type { FleetInstallationV2, PolicySection } from '../types.js';
import { writeInstallationV2 } from '../write.js';

function resolveWith(daemon: Record<string, unknown>) {
  const read = resolveMergePolicy({ daemon } as PolicySection);
  if (read.outcome !== 'resolved') {
    throw new Error(`expected resolved, got ${read.reason}`);
  }
  return read;
}

describe('policy.daemon.chainRefresh off', () => {
  it('resolves a written off to off', () => {
    expect(resolveWith({ chainRefresh: 'off' }).daemon.chainRefresh).toBe('off');
  });

  it('resolves live, OFF and unknown values to invalid', () => {
    for (const value of ['live', 'OFF', 'Off', ' off', 'sometimes', '', 1, null]) {
      expect([value, resolveWith({ chainRefresh: value }).daemon.chainRefresh]).toEqual([value, 'invalid']);
    }
    expect(resolveWith({}).daemon.chainRefresh).toBe('shadow');
  });

  it('does not change the policy revision', () => {
    const off = resolveWith({ chainRefresh: 'off' });
    expect(off.daemon.chainRefresh).toBe('off');
    expect(off.policyRevision).toBe(resolveWith({}).policyRevision);
  });
});

function fileWith(chainRefresh: string) {
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/srv/fleet/worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: { kind: 'opencode', port: 46000 },
      },
    },
    forge: { mode: 'none' },
    policy: { daemon: { chainRefresh } },
  };
}

describe('policy.daemon.chainRefresh off parsing', () => {
  it('parses off without a warning and writes it back unchanged', () => {
    const parsed = parseInstallation(fileWith('off'));
    if (!parsed.ok) {
      throw new Error('expected the file to parse');
    }
    expect(parsed.warnings ?? []).toEqual([]);
    const written = writeInstallationV2(parsed.installation as FleetInstallationV2);
    expect(written).toContain('"chainRefresh": "off"');
    const reparsed = parseInstallation(JSON.parse(written));
    if (!reparsed.ok) {
      throw new Error('expected the written file to parse');
    }
    expect(reparsed.installation).toEqual(parsed.installation);
    expect(reparsed.warnings ?? []).toEqual([]);

    const upper = parseInstallation(fileWith('OFF'));
    expect(upper.ok && upper.warnings).toEqual(['policy.daemon.chainRefresh: chain-refresh-mode-invalid']);
  });
});
