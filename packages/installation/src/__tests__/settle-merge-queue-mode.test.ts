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

describe('policy.daemon.settleMergeQueue', () => {
  it('resolves a written live settle mode to live and leaves the policy revision unchanged', () => {
    const live = resolveWith({ settleMergeQueue: 'live' });
    expect(live.daemon.settleMergeQueue).toBe('live');
    expect(live.policyRevision).toBe(resolveWith({}).policyRevision);
  });

  it('resolves an absent, off or unknown settle mode to no settle mode', () => {
    const live = resolveWith({ settleMergeQueue: 'live' }).daemon;
    expect(Object.hasOwn(live, 'settleMergeQueue')).toBe(true);
    expect(live.settleMergeQueue).toBe('live');
    for (const daemon of [{}, { settleMergeQueue: 'off' }, ...['LIVE', ' live', '', 1, null].map((value) => ({ settleMergeQueue: value }))]) {
      const resolved = resolveWith(daemon).daemon;
      expect(Object.hasOwn(resolved, 'settleMergeQueue')).toBe(false);
    }
  });
});

function fileWith(settleMergeQueue: unknown) {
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
    policy: { daemon: { settleMergeQueue } },
  };
}

describe('policy.daemon.settleMergeQueue parsing', () => {
  it('parses off and live without a warning and an unknown settle mode with one warning, and writes each back unchanged', () => {
    for (const value of ['off', 'live']) {
      const parsed = parseInstallation(fileWith(value));
      if (!parsed.ok) {
        throw new Error('expected the file to parse');
      }
      expect(parsed.warnings ?? []).toEqual([]);
      const written = writeInstallationV2(parsed.installation as FleetInstallationV2);
      expect(written).toContain(`"settleMergeQueue": "${value}"`);
      const reparsed = parseInstallation(JSON.parse(written));
      if (!reparsed.ok) {
        throw new Error('expected the written file to parse');
      }
      expect(reparsed.installation).toEqual(parsed.installation);
      expect(reparsed.warnings ?? []).toEqual([]);
    }

    for (const value of ['LIVE', ' live', '', 1, null]) {
      const parsed = parseInstallation(fileWith(value));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      // The warning names the key and the code only, never the written value.
      expect(parsed.warnings).toEqual(['policy.daemon.settleMergeQueue: settle-merge-queue-mode-invalid']);
      if (typeof value === 'string' && value !== '') {
        expect(parsed.warnings?.join(' ')).not.toContain(value);
      }
      expect(parsed.installation.policy?.daemon).toMatchObject({ settleMergeQueue: value });
      const written = writeInstallationV2(parsed.installation as FleetInstallationV2);
      expect(written).toContain(`"settleMergeQueue": ${JSON.stringify(value)}`);
      const reparsed = parseInstallation(JSON.parse(written));
      if (!reparsed.ok) {
        throw new Error('expected the written file to parse');
      }
      expect(reparsed.installation).toEqual(parsed.installation);
      expect(reparsed.warnings).toEqual(['policy.daemon.settleMergeQueue: settle-merge-queue-mode-invalid']);
    }
  });
});
