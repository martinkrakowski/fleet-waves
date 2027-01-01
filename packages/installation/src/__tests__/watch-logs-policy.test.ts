import { describe, expect, it } from 'vitest';

import type { FleetInstallationV2, ResolvedConductorPolicy } from '../types.js';
import { canonicalConductorJson, conductorRevision } from '../conductor-revision.js';
import { DEFAULT_CONDUCTOR_POLICY, resolveConductorPolicy } from '../policy.js';
import { parseInstallation } from '../parse.js';
import { writeInstallationV2 } from '../write.js';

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

/** Parses the file with this `policy.conductor` section; the file must be valid. */
function parsedWith(conductor: unknown): FleetInstallationV2 {
  const parsed = parseInstallation(fileWith(conductor));
  if (!parsed.ok) {
    throw new Error(`expected the file to parse, got ${parsed.errors.join(', ')}`);
  }
  return parsed.installation as FleetInstallationV2;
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

  it('answers a switched-off block without adding a data field to the policy', () => {
    // An installation without the key, or with the switch off, keeps the data of its resolved
    // policy exactly as it was before the key existed.
    for (const policy of [
      DEFAULT_CONDUCTOR_POLICY,
      resolveConductorPolicy(undefined),
      resolveConductorPolicy({ conductor: { enabled: true } } as never),
      resolveConductorPolicy({ conductor: { enabled: true, watchLogs: { enabled: false } } } as never),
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

  it('reads watchLogs.enabled as false when absent', () => {
    const without = parsedWith({ enabled: true });
    expect(without.policy?.conductor).not.toHaveProperty('watchLogs');
    expect(resolveConductorPolicy(without.policy).watchLogs).toEqual({ enabled: false });

    const empty = parsedWith({ enabled: true, watchLogs: {} });
    expect(empty.policy?.conductor).toEqual({ enabled: true, watchLogs: {} });
    const resolved = resolveConductorPolicy(empty.policy);
    expect(resolved.watchLogs).toEqual({ enabled: false });
    // The conductor around the block is kept, so this is not the whole default answer.
    expect(resolved.enabled).toBe(true);
    expect(resolved).toEqual(resolveConductorPolicy(without.policy));
  });

  it('reads watchLogs.enabled true and false', () => {
    for (const enabled of [true, false]) {
      const installation = parsedWith({ enabled: true, stopGraceMinutes: 50, watchLogs: { enabled } });
      expect(installation.policy?.conductor).toEqual({ enabled: true, stopGraceMinutes: 50, watchLogs: { enabled } });
      const resolved = resolveConductorPolicy(installation.policy);
      expect(resolved.watchLogs).toEqual({ enabled });
      expect(resolved.stopGraceMinutes).toBe(50);
      expect(Object.isFrozen(resolved)).toBe(true);
      expect(Object.isFrozen(resolved.watchLogs)).toBe(true);
    }
  });

  it('reads off from a copy of a switched-off policy, which has no watchLogs', () => {
    const isOn = (policy: ResolvedConductorPolicy): boolean => policy.watchLogs?.enabled === true;
    for (const watchLogs of [undefined, {}, { enabled: false }]) {
      const conductor = { enabled: true, ...(watchLogs === undefined ? {} : { watchLogs }) };
      const copy = { ...resolveConductorPolicy(parsedWith(conductor).policy) };
      expect('watchLogs' in copy).toBe(false);
      expect(isOn(copy)).toBe(false);
    }
    const on = { ...resolveConductorPolicy(parsedWith({ enabled: true, watchLogs: { enabled: true } }).policy) };
    expect(isOn(on)).toBe(true);
  });

  it('keeps a switched-on block in a copy of the resolved policy', () => {
    const resolved = resolveConductorPolicy(parsedWith({ enabled: true, watchLogs: { enabled: true } }).policy);
    expect({ ...resolved }.watchLogs).toEqual({ enabled: true });
    expect(conductorRevision({ ...resolved })).toBe(conductorRevision(resolved));
  });

  it('refuses a non-boolean watchLogs.enabled naming the key and no value', () => {
    for (const enabled of [1, 'true', 'a-written-value', null, [], [true], {}]) {
      const conductor = { enabled: true, watchLogs: { enabled } };
      expect(parseInstallation(fileWith(conductor))).toEqual({
        ok: false,
        errors: ['policy.conductor.watchLogs.enabled: must be a boolean'],
      });
      expect(resolveConductorPolicy({ conductor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
  });

  it('refuses a watchLogs that is not a plain object', () => {
    for (const watchLogs of [null, [], [{ enabled: true }], 'true', 1, true]) {
      const conductor = { enabled: true, watchLogs };
      expect(parseInstallation(fileWith(conductor))).toEqual({
        ok: false,
        errors: ['policy.conductor.watchLogs: must be an object'],
      });
      expect(resolveConductorPolicy({ conductor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
  });

  it('refuses an unknown watchLogs key', () => {
    // Parsed from text, as the file is, so a reserved name arrives as an own key.
    for (const key of ['retentionDays', '__proto__', 'constructor', 'prototype']) {
      const conductor: unknown = JSON.parse(`{"enabled":true,"watchLogs":{"enabled":true,"${key}":{}}}`);
      expect(parseInstallation(fileWith(conductor))).toEqual({
        ok: false,
        errors: ['policy.conductor.watchLogs: unknown key'],
      });
      expect(resolveConductorPolicy({ conductor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
  });

  it('round-trips the watchLogs key through write and read', () => {
    for (const watchLogs of [{ enabled: true }, { enabled: false }, {}]) {
      const installation = parsedWith({ enabled: true, watchLogs });
      const written: unknown = JSON.parse(writeInstallationV2(installation));
      expect(written).toMatchObject({ policy: { conductor: { watchLogs } } });
      expect(parseInstallation(written)).toMatchObject({ ok: true, installation });
      expect((written as FleetInstallationV2).policy?.conductor?.watchLogs).toEqual(watchLogs);
    }
  });

  it('includes watchLogs in the conductor revision only when enabled', () => {
    const base = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    const policyWith = (enabled: boolean): ResolvedConductorPolicy =>
      resolveConductorPolicy(parsedWith({ enabled: true, watchLogs: { enabled } }).policy);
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
    for (const watchLogs of ['true', 1, null, [], { enabled: 'yes' }, { enabled: 1 }]) {
      expect(
        conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, watchLogs } } as never)),
      ).toBe(defaultRevision);
    }
  });
});
