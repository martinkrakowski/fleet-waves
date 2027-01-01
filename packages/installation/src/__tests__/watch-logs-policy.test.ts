import { describe, expect, it } from 'vitest';

import type { ResolvedConductorPolicy } from '../types.js';
import { canonicalConductorJson, conductorRevision } from '../conductor-revision.js';
import { DEFAULT_CONDUCTOR_POLICY, resolveConductorPolicy } from '../policy.js';
import { parseInstallation } from '../parse.js';

/** A minimal valid v2 file: one host with both required roles and a runner. */
const validV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

/** The minimal file with this `policy.conductor` section. */
function fileWith(conductor: unknown): unknown {
  return { ...validV2, policy: { ...validV2.policy, conductor } };
}

describe('policy.conductor.watchLogs', () => {
  it('defaults watchLogs to off', () => {
    const expected = { enabled: false };
    expect(DEFAULT_CONDUCTOR_POLICY.watchLogs).toEqual(expected);
    expect(resolveConductorPolicy(undefined).watchLogs).toEqual(expected);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).watchLogs).toEqual(expected);
    // Deeply frozen.
    expect(Object.isFrozen(DEFAULT_CONDUCTOR_POLICY.watchLogs)).toBe(true);
    expect(Object.isFrozen(resolveConductorPolicy(undefined).watchLogs)).toBe(true);
    expect(Object.isFrozen(resolveConductorPolicy({ conductor: { enabled: true } } as never).watchLogs)).toBe(true);
  });

  it('answers the block without adding a data field to the policy', () => {
    // The file does not accept the key yet and the block is not hashed, so it is not one of the
    // data fields of a resolved policy: the data stays the shape the pinned fixtures state.
    for (const policy of [
      DEFAULT_CONDUCTOR_POLICY,
      resolveConductorPolicy(undefined),
      resolveConductorPolicy({ conductor: { enabled: true } } as never),
    ]) {
      expect(policy.watchLogs).toEqual({ enabled: false });
      expect(Object.keys(policy)).not.toContain('watchLogs');
      expect(Object.keys({ ...policy })).not.toContain('watchLogs');
      expect(JSON.parse(JSON.stringify(policy))).not.toHaveProperty('watchLogs');
      expect(Object.isFrozen(policy)).toBe(true);
    }
  });

  it('keeps the revision with a default watchLogs block', () => {
    // Every resolved policy carries the default block, so a policy without the setting and one
    // with only the default block hash the same canonical JSON.
    expect(resolveConductorPolicy(undefined).watchLogs).toEqual(DEFAULT_CONDUCTOR_POLICY.watchLogs);
    expect(conductorRevision(resolveConductorPolicy(undefined))).toBe(conductorRevision(DEFAULT_CONDUCTOR_POLICY));
    // The default revision is pinned, so naming the block in the canonical JSON would fail here
    // before any consumer sees a moved revision.
    expect(conductorRevision(DEFAULT_CONDUCTOR_POLICY)).toBe('78cc1fdb1b30');
  });

  it('still refuses an installation that carries watchLogs', () => {
    const conductor = { enabled: true, watchLogs: { enabled: false } };
    expect(parseInstallation(fileWith(conductor))).toEqual({ ok: false, errors: ['policy.conductor: unknown key'] });
    // The resolver fails closed: the whole default policy, not a merged one.
    expect(resolveConductorPolicy({ conductor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });

  it('includes watchLogs in the conductor revision only when enabled', () => {
    // The installation file does not accept the key yet, so hand-built resolved policies
    // stand in for the enabled and disabled blocks.
    const base = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    const policyWith = (enabled: boolean): ResolvedConductorPolicy => ({
      ...base,
      watchLogs: Object.freeze({ enabled }),
    });
    const off = policyWith(false);
    const on = policyWith(true);
    expect(conductorRevision(DEFAULT_CONDUCTOR_POLICY)).toBe('78cc1fdb1b30');
    expect(conductorRevision(base)).toBe('ed656a35e15c');
    expect(conductorRevision(off)).toBe(conductorRevision(base));
    expect(canonicalConductorJson(off)).not.toContain('"watchLogs"');
    expect(canonicalConductorJson(on)).toContain('"watchLogs"');
    expect(conductorRevision(on)).not.toBe(conductorRevision(off));
    expect(conductorRevision(policyWith(true))).toBe(conductorRevision(on));
  });

  it('a malformed watchLogs block gives the default revision', () => {
    const defaultRevision = conductorRevision(DEFAULT_CONDUCTOR_POLICY);
    // The conductor around the setting is on, so an answer that only dropped the setting would differ.
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never))).not.toBe(defaultRevision);
    for (const watchLogs of ['true', 1, null, [], {}, { enabled: 'yes' }, { enabled: 1 }]) {
      expect(
        conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, watchLogs } } as never)),
      ).toBe(defaultRevision);
    }
  });
});
