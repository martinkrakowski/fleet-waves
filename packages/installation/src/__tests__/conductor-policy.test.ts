import { describe, expect, it } from 'vitest';

import type { FleetInstallationV2, ResolvedConductorPolicy } from '../types.js';
import { canonicalConductorJson, conductorRevision } from '../conductor-revision.js';
import { requireValidInstallationModel } from '../load.js';
import { parseInstallation } from '../parse.js';
import {
  CONDUCTOR_REAPER_REPAIR_KINDS,
  DEFAULT_CONDUCTOR_POLICY,
  resolveConductorPolicy,
} from '../policy.js';
import { isFleetInstallationV2, writeInstallationV2 } from '../write.js';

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

function parseV2Fixture(value: unknown): FleetInstallationV2 {
  const result = parseInstallation(value);
  if (!result.ok || !isFleetInstallationV2(result.installation)) {
    throw new Error('the fixture must parse as a v2 file');
  }
  return result.installation;
}

function withConductor(conductor: unknown): unknown {
  return {
    ...validV2,
    policy: { ...validV2.policy, conductor },
  };
}

/** `validV2` without a `policy` section at all. */
function validV2WithoutPolicy(): unknown {
  const copy = { ...validV2 };
  delete (copy as { policy?: unknown }).policy;
  return copy;
}

const RECORD_ONLY = {
  'dead-attempt': true,
  'leaked-slot': true,
  'stale-stop': true,
  'stale-attention': true,
};

const REVERSED_DEFAULT_ON = {
  reaper: {
    repairs: {
      'orphan-session': false,
      'stale-attention': false,
      'stale-stop': false,
      'leaked-slot': false,
      'dead-attempt': false,
    },
    staleStopMinutes: 30,
    graceMinutes: 5,
    intervalMinutes: 10,
    enabled: true,
  },
  stopGraceMinutes: 45,
  enabled: true,
};

describe('policy.conductor (K2)', () => {
  it('accepts well-formed blocks', () => {
    const blocks = [
      { enabled: false },
      { enabled: true },
      {
        enabled: true,
        stopGraceMinutes: 30,
        reaper: {
          enabled: true,
          intervalMinutes: 10,
          graceMinutes: 5,
          staleStopMinutes: 30,
          repairs: { 'leaked-slot': true },
        },
      },
    ];
    for (const block of blocks) {
      const input = withConductor(block);
      expect(parseInstallation(input)).toEqual({ ok: true, installation: input });
    }
  });

  it('treats an absent block as off', () => {
    const parsed = parseV2Fixture(validV2);
    const policy = parsed.policy;
    expect(policy).toBeDefined();
    if (policy !== undefined) {
      expect(Object.hasOwn(policy, 'conductor')).toBe(false);
    }
    const off = DEFAULT_CONDUCTOR_POLICY;
    expect(resolveConductorPolicy(policy)).toEqual(off);
    expect(resolveConductorPolicy(undefined)).toEqual(off);
    expect(resolveConductorPolicy(parseV2Fixture(validV2WithoutPolicy()).policy)).toEqual(off);
    expect(off.enabled).toBe(false);
    expect(off.stopGraceMinutes).toBe(45);
    expect(off.reaper.enabled).toBe(true);
    expect(off.reaper.intervalMinutes).toBe(10);
    expect(off.reaper.graceMinutes).toBe(5);
    expect(off.reaper.staleStopMinutes).toBe(30);
    expect(off.reaper.repairs).toEqual({
      'dead-attempt': false,
      'leaked-slot': false,
      'stale-stop': false,
      'stale-attention': false,
      'merged-worktree': false,
      'park-release': false,
      'orphan-session': false,
    });
    expect(Object.isFrozen(off)).toBe(true);
    expect(Object.isFrozen(off.reaper)).toBe(true);
    expect(Object.isFrozen(off.reaper.repairs)).toBe(true);
  });

  it('defaults fill only absent fields', () => {
    const defaultRepairs = { ...DEFAULT_CONDUCTOR_POLICY.reaper.repairs };
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never)).toEqual({
      ...DEFAULT_CONDUCTOR_POLICY,
      enabled: true,
    });
    expect(
      resolveConductorPolicy({ conductor: { enabled: true, reaper: { enabled: false } } } as never),
    ).toEqual({
      ...DEFAULT_CONDUCTOR_POLICY,
      enabled: true,
      reaper: { ...DEFAULT_CONDUCTOR_POLICY.reaper, enabled: false },
    });
    expect(
      resolveConductorPolicy({
        conductor: { enabled: true, reaper: { enabled: true, repairs: { 'stale-stop': true } } },
      } as never),
    ).toEqual({
      ...DEFAULT_CONDUCTOR_POLICY,
      enabled: true,
      reaper: {
        ...DEFAULT_CONDUCTOR_POLICY.reaper,
        repairs: { ...defaultRepairs, 'stale-stop': true },
      },
    });
    expect(
      resolveConductorPolicy({
        conductor: { enabled: true, reaper: { repairs: { 'stale-stop': true } } },
      } as never),
    ).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });

  it('keeps the destructive repair opt-in only', () => {
    const off = DEFAULT_CONDUCTOR_POLICY.reaper.repairs['orphan-session'];
    expect(off).toBe(false);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).reaper.repairs['orphan-session']).toBe(false);
    expect(
      resolveConductorPolicy({
        conductor: { enabled: true, reaper: { enabled: true, repairs: RECORD_ONLY } },
      } as never).reaper.repairs['orphan-session'],
    ).toBe(false);
    expect(
      resolveConductorPolicy({
        conductor: { enabled: true, reaper: { enabled: true, repairs: { 'orphan-session': true } } },
      } as never).reaper.repairs['orphan-session'],
    ).toBe(true);
  });

  it('requires enabled in a present block', () => {
    expect(parseInstallation(withConductor({}))).toEqual({
      ok: false,
      errors: ['policy.conductor.enabled: required'],
    });
    expect(parseInstallation(withConductor({ enabled: true, reaper: {} }))).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.enabled: required'],
    });
  });

  it('refuses wrong types and bounds with their paths', () => {
    expect(parseInstallation(withConductor({ enabled: 'yes' }))).toEqual({
      ok: false,
      errors: ['policy.conductor.enabled: must be a boolean'],
    });
    for (const stopGraceMinutes of [4, 481, 45.5, '45']) {
      const result = parseInstallation(withConductor({ enabled: true, stopGraceMinutes }));
      expect(result).toEqual({
        ok: false,
        errors: ['policy.conductor.stopGraceMinutes: must be an integer 5..480'],
      });
      if (!result.ok) {
        expect(result.errors.join('\n')).not.toContain('45');
      }
    }
    for (const intervalMinutes of [0, 1441]) {
      expect(
        parseInstallation(
          withConductor({ enabled: true, reaper: { enabled: true, intervalMinutes } }),
        ),
      ).toEqual({
        ok: false,
        errors: ['policy.conductor.reaper.intervalMinutes: must be an integer 1..1440'],
      });
    }
    expect(
      parseInstallation(
        withConductor({ enabled: true, reaper: { enabled: true, graceMinutes: 3 } }),
      ),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.graceMinutes: must be an integer 4..1440'],
    });
    expect(
      parseInstallation(
        withConductor({ enabled: true, reaper: { enabled: true, staleStopMinutes: 4 } }),
      ),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.staleStopMinutes: must be an integer 5..1440'],
    });
    expect(
      parseInstallation(
        withConductor({
          enabled: true,
          reaper: { enabled: true, repairs: { 'leaked-slot': 'on' } },
        }),
      ),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.repairs.leaked-slot: must be a boolean'],
    });
    expect(
      parseInstallation(
        withConductor({
          enabled: true,
          stopGraceMinutes: 4,
          reaper: { enabled: true, intervalMinutes: 1441, graceMinutes: 3 },
        }),
      ),
    ).toEqual({
      ok: false,
      errors: [
        'policy.conductor.stopGraceMinutes: must be an integer 5..480',
        'policy.conductor.reaper.intervalMinutes: must be an integer 1..1440',
        'policy.conductor.reaper.graceMinutes: must be an integer 4..1440',
      ],
    });
  });

  it('refuses non-object sections', () => {
    for (const conductor of [true, [{ enabled: true }]]) {
      expect(parseInstallation(withConductor(conductor))).toEqual({
        ok: false,
        errors: ['policy.conductor: must be an object'],
      });
    }
    expect(
      parseInstallation(withConductor({ enabled: true, reaper: 'on' })),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper: must be an object'],
    });
    expect(
      parseInstallation(withConductor({ enabled: true, reaper: { enabled: true, repairs: [] } })),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.repairs: must be an object'],
    });
  });

  it('refuses unknown keys (D15 and report-only kinds)', () => {
    expect(
      parseInstallation(
        withConductor({
          enabled: true,
          reaper: { enabled: true, repairs: { 'orphan-worktree': true } },
        }),
      ),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.repairs: unknown key'],
    });
    expect(
      parseInstallation(
        withConductor({
          enabled: true,
          reaper: { enabled: true, repairs: { 'driverless-run': true } },
        }),
      ),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.repairs: unknown key'],
    });
    expect(
      parseInstallation(
        withConductor({
          enabled: true,
          reaper: { enabled: true, repairs: { 'remove-worktree': true } },
        }),
      ),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper.repairs: unknown key'],
    });
    expect(
      parseInstallation(
        withConductor({ enabled: true, reaper: { enabled: true, removeWorktrees: true } }),
      ),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor.reaper: unknown key'],
    });
    expect(
      parseInstallation(withConductor({ enabled: true, forgeSyncMinutes: 10 })),
    ).toEqual({
      ok: false,
      errors: ['policy.conductor: unknown key'],
    });
    expect(parseInstallation(withConductor({ enabled: true, globalCap: 2 }))).toEqual({
      ok: false,
      errors: ['policy.conductor: unknown key'],
    });
  });

  it('round-trips through the writer', () => {
    const blocks = [
      { enabled: false },
      { enabled: true },
      {
        enabled: true,
        stopGraceMinutes: 30,
        reaper: {
          enabled: true,
          intervalMinutes: 10,
          graceMinutes: 5,
          staleStopMinutes: 30,
          repairs: { 'leaked-slot': true },
        },
      },
      REVERSED_DEFAULT_ON,
    ];
    for (const block of blocks) {
      const parsed = parseV2Fixture(withConductor(block));
      const written = writeInstallationV2(parsed);
      expect(parseInstallation(JSON.parse(written))).toEqual({
        ok: true,
        installation: parsed,
      });
      const writtenPolicy = JSON.parse(written).policy as Record<string, unknown>;
      expect(Object.keys(writtenPolicy).at(-1)).toBe('conductor');
    }
    const parsedRecordOnly = parseV2Fixture(
      withConductor({ enabled: true, reaper: { enabled: true, repairs: RECORD_ONLY } }),
    );
    const writtenRepairs = (
      (JSON.parse(writeInstallationV2(parsedRecordOnly)).policy as Record<string, unknown>)
        .conductor as Record<string, unknown>
    ).reaper as Record<string, unknown>;
    expect(Object.keys(writtenRepairs.repairs as Record<string, unknown>)).toEqual([
      'dead-attempt',
      'leaked-slot',
      'stale-stop',
      'stale-attention',
    ]);
  });

  it('leaves files without conductor unchanged', () => {
    const written = writeInstallationV2(parseV2Fixture(validV2));
    expect(written).not.toContain('conductor');
    const withAutoMergeOnly = {
      ...validV2,
      policy: {
        ...validV2.policy,
        autoMerge: { enabled: true, allowHighRisk: false, onBlocked: 'ask-owner' },
      },
    };
    const writtenAutoMergeOnly = writeInstallationV2(parseV2Fixture(withAutoMergeOnly));
    expect(writtenAutoMergeOnly).not.toContain('conductor');
  });

  it('carries the conductor section into the derived model', () => {
    const model = requireValidInstallationModel(
      parseV2Fixture(withConductor({ enabled: true })),
    );
    expect(model.policy?.conductor).toEqual({ enabled: true });
  });

  it('refuses policy on a v1 file', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      policy: { conductor: { enabled: true } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('installation: unknown key');
    }
  });

  it('fails closed to the default for malformed blocks', () => {
    const malformed = [
      { conductor: { enabled: 'true' } },
      { conductor: { enabled: true, stopGraceMinutes: 2 } },
      { conductor: { enabled: true, reaper: { enabled: true, repairs: { 'orphan-worktree': true } } } },
      { conductor: { enabled: true, reaper: { enabled: true, repairs: { 'orphan-session': 'yes' } } } },
      Object.create({ conductor: { enabled: true } }),
      { conductor: Object.create({ enabled: true }) },
      { conductor: Object.assign(Object.create({ reaper: { enabled: false } }), { enabled: true }) },
      { conductor: { enabled: true, reaper: Object.create({ enabled: false }) } },
      { conductor: { enabled: true, forgeSyncMinutes: 10 } },
      { conductor: { enabled: true, reaper: { enabled: true, removeWorktrees: true } } },
      { conductor: {} },
      { conductor: { stopGraceMinutes: 30, reaper: { enabled: false } } },
      { conductor: { enabled: undefined } },
      { conductor: { enabled: undefined, stopGraceMinutes: 30, reaper: { enabled: false } } },
      { conductor: { enabled: true, reaper: {} } },
      { conductor: { enabled: true, reaper: { intervalMinutes: 20 } } },
      { conductor: { enabled: true, reaper: { enabled: undefined } } },
      { conductor: { enabled: true, reaper: { enabled: undefined, intervalMinutes: 20 } } },
    ];
    for (const bad of malformed) {
      expect(resolveConductorPolicy(bad as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
    let getterRan = false;
    const withGetter = {
      conductor: {
        get enabled(): boolean {
          getterRan = true;
          return true;
        },
      },
    };
    expect(resolveConductorPolicy(withGetter as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    expect(getterRan).toBe(false);
    const resolved = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    expect(resolved).toEqual({
      ...DEFAULT_CONDUCTOR_POLICY,
      enabled: true,
    });
    expect(resolved).not.toBe(DEFAULT_CONDUCTOR_POLICY);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.reaper)).toBe(true);
    expect(Object.isFrozen(resolved.reaper.repairs)).toBe(true);
  });

  it('computes the revision from the canonical JSON', () => {
    const defaultPolicy = DEFAULT_CONDUCTOR_POLICY;
    const enabledPolicy = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    const recordOnlyPolicy = resolveConductorPolicy({
      conductor: { enabled: true, reaper: { enabled: true, repairs: RECORD_ONLY } },
    } as never);
    const orphanSessionPolicy = resolveConductorPolicy({
      conductor: { enabled: true, reaper: { enabled: true, repairs: { 'orphan-session': true } } },
    } as never);
    // Each pinned revision hashes exactly the canonical JSON carrying the new reaper keys
    // (the `merged-worktree` repair plus the `worktrees` / `disk` blocks).
    const pinned: Array<{
      policy: ResolvedConductorPolicy;
      canonical: string;
      revision: string;
    }> = [
      {
        policy: defaultPolicy,
        canonical:
          '{"enabled":false,"stopGraceMinutes":45,"reaper":{"enabled":true,"intervalMinutes":10,"graceMinutes":5,"staleStopMinutes":30,"repairs":{"dead-attempt":false,"leaked-slot":false,"stale-stop":false,"stale-attention":false,"merged-worktree":false,"orphan-session":false},"worktrees":{"retentionHours":24,"maxRemovalsPerPass":10,"passBudgetSeconds":120},"disk":{"minFreePercent":15,"clearFreePercent":20}}}',
        revision: '78cc1fdb1b30',
      },
      {
        policy: enabledPolicy,
        canonical:
          '{"enabled":true,"stopGraceMinutes":45,"reaper":{"enabled":true,"intervalMinutes":10,"graceMinutes":5,"staleStopMinutes":30,"repairs":{"dead-attempt":false,"leaked-slot":false,"stale-stop":false,"stale-attention":false,"merged-worktree":false,"orphan-session":false},"worktrees":{"retentionHours":24,"maxRemovalsPerPass":10,"passBudgetSeconds":120},"disk":{"minFreePercent":15,"clearFreePercent":20}}}',
        revision: 'ed656a35e15c',
      },
      {
        policy: recordOnlyPolicy,
        canonical:
          '{"enabled":true,"stopGraceMinutes":45,"reaper":{"enabled":true,"intervalMinutes":10,"graceMinutes":5,"staleStopMinutes":30,"repairs":{"dead-attempt":true,"leaked-slot":true,"stale-stop":true,"stale-attention":true,"merged-worktree":false,"orphan-session":false},"worktrees":{"retentionHours":24,"maxRemovalsPerPass":10,"passBudgetSeconds":120},"disk":{"minFreePercent":15,"clearFreePercent":20}}}',
        revision: 'b47b30195765',
      },
      {
        policy: orphanSessionPolicy,
        canonical:
          '{"enabled":true,"stopGraceMinutes":45,"reaper":{"enabled":true,"intervalMinutes":10,"graceMinutes":5,"staleStopMinutes":30,"repairs":{"dead-attempt":false,"leaked-slot":false,"stale-stop":false,"stale-attention":false,"merged-worktree":false,"orphan-session":true},"worktrees":{"retentionHours":24,"maxRemovalsPerPass":10,"passBudgetSeconds":120},"disk":{"minFreePercent":15,"clearFreePercent":20}}}',
        revision: '4e739224b097',
      },
    ];
    for (const { policy, canonical, revision } of pinned) {
      expect(canonicalConductorJson(policy)).toBe(canonical);
      expect(conductorRevision(policy)).toBe(revision);
      expect(revision).toMatch(/^[0-9a-f]{12}$/);
    }
  });

  it('is stable across key order', () => {
    const canonical = parseV2Fixture(withConductor({ enabled: true }));
    const reversed = parseV2Fixture(withConductor(REVERSED_DEFAULT_ON));
    expect(conductorRevision(resolveConductorPolicy(canonical.policy))).toBe('ed656a35e15c');
    expect(conductorRevision(resolveConductorPolicy(reversed.policy))).toBe('ed656a35e15c');
  });

  it('does not change the revision with the order of autoLandClasses, and a one-class list still differs from the default', () => {
    const revisionOf = (autoLandClasses: readonly string[]): string =>
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, autoLandClasses } } as never));
    expect(revisionOf(['tier-2', 'tier-1'])).toBe(revisionOf(['tier-1', 'tier-2']));
    expect(revisionOf(['tier-1', 'tier-2'])).not.toBe('ed656a35e15c');
    expect(revisionOf(['tier-1'])).not.toBe(revisionOf(['tier-1', 'tier-2']));
    expect(revisionOf(['tier-1'])).not.toBe('ed656a35e15c');
    expect(revisionOf(['tier-1'])).toBe('2a366a9c15df');
    expect(revisionOf(['tier-1', 'tier-2'])).toBe('d4c4eaa31ba3');
    // The default (no class) keeps today's revision.
    expect(revisionOf([])).toBe('ed656a35e15c');
  });

  it('hashes the auto-landing classes from a copy: the policy and the array it holds keep the order as written', () => {
    const resolved = resolveConductorPolicy({ conductor: { enabled: true, autoLandClasses: ['tier-1', 'tier-2'] } } as never);
    const sortedRevision = conductorRevision(resolved);
    for (const frozen of [true, false]) {
      const classes: ('tier-1' | 'tier-2')[] = ['tier-2', 'tier-1'];
      if (frozen) {
        Object.freeze(classes);
      }
      const policy = { ...resolved, autoLandClasses: classes };
      expect(conductorRevision(policy), frozen ? 'frozen array' : 'plain array').toBe(sortedRevision);
      // The array was neither sorted in place nor replaced.
      expect(policy.autoLandClasses).toBe(classes);
      expect([...classes]).toEqual(['tier-2', 'tier-1']);
      expect(Object.isFrozen(classes)).toBe(frozen);
    }
  });

  it('changes the revision when any field changes', () => {
    const base = 'ed656a35e15c';
    expect(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: false } } as never)),
    ).not.toBe(base);
    expect(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, stopGraceMinutes: 44 } } as never)),
    ).not.toBe(base);
    expect(
      conductorRevision(
        resolveConductorPolicy({ conductor: { enabled: true, reaper: { enabled: true, intervalMinutes: 11 } } } as never),
      ),
    ).not.toBe(base);
    expect(
      conductorRevision(
        resolveConductorPolicy({ conductor: { enabled: true, reaper: { enabled: true, graceMinutes: 6 } } } as never),
      ),
    ).not.toBe(base);
    expect(
      conductorRevision(
        resolveConductorPolicy({ conductor: { enabled: true, reaper: { enabled: true, staleStopMinutes: 31 } } } as never),
      ),
    ).not.toBe(base);
    expect(
      conductorRevision(
        resolveConductorPolicy({ conductor: { enabled: true, reaper: { enabled: false } } } as never),
      ),
    ).not.toBe(base);
    for (const kind of CONDUCTOR_REAPER_REPAIR_KINDS) {
      expect(
        conductorRevision(
          resolveConductorPolicy({
            conductor: { enabled: true, reaper: { enabled: true, repairs: { [kind]: true } } },
          } as never),
        ),
      ).not.toBe(base);
    }
  });
});

describe('policy.conductor.premergeMode (CO21)', () => {
  it('parses the two premergeMode literals and keeps the key', () => {
    for (const premergeMode of ['human-gate', 'auto-attest'] as const) {
      const input = withConductor({ enabled: true, premergeMode });
      expect(parseInstallation(input)).toEqual({ ok: true, installation: input });
    }
  });

  it('refuses any other premergeMode with its path and without echoing the value', () => {
    for (const value of ['AUTO-ATTEST', 'auto', '', 1, true, null, ['auto-attest'], { mode: 'auto-attest' }]) {
      expect(parseInstallation(withConductor({ enabled: true, premergeMode: value }))).toEqual({
        ok: false,
        errors: ['policy.conductor.premergeMode: must be one of human-gate, auto-attest'],
      });
    }
    const refused = parseInstallation(withConductor({ enabled: true, premergeMode: 'AUTO-ATTEST' }));
    const joined = refused.ok ? '' : refused.errors.join('\n');
    expect(joined).not.toContain('AUTO-ATTEST');
  });

  it('resolves an absent premergeMode to human-gate', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.premergeMode).toBe('human-gate');
    expect(resolveConductorPolicy(undefined).premergeMode).toBe('human-gate');
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).premergeMode).toBe(
      'human-gate',
    );
  });

  it('resolves each literal to itself and leaves the rest of the block applied', () => {
    const auto = resolveConductorPolicy({
      conductor: { enabled: true, premergeMode: 'auto-attest' },
    } as never);
    expect(auto).toEqual({ ...DEFAULT_CONDUCTOR_POLICY, enabled: true, premergeMode: 'auto-attest' });
    expect(Object.isFrozen(auto)).toBe(true);
    expect(
      resolveConductorPolicy({ conductor: { enabled: true, premergeMode: 'human-gate' } } as never),
    ).toEqual({ ...DEFAULT_CONDUCTOR_POLICY, enabled: true });
  });

  it('fails closed to the whole default for a malformed premergeMode and never runs a getter', () => {
    for (const value of ['AUTO-ATTEST', 'auto-attest ', '', 1, true, null, undefined, ['auto-attest'], {}]) {
      expect(
        resolveConductorPolicy({ conductor: { enabled: true, premergeMode: value } } as never),
      ).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
    let getterRan = false;
    const withGetter = {
      conductor: {
        enabled: true,
        get premergeMode(): string {
          getterRan = true;
          return 'auto-attest';
        },
      },
    };
    expect(resolveConductorPolicy(withGetter as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    expect(getterRan).toBe(false);
    expect(
      resolveConductorPolicy({
        conductor: Object.assign(Object.create({ premergeMode: 'auto-attest' }), { enabled: true }),
      } as never),
    ).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });

  it('keeps every existing revision without auto-attest and pins the auto-attest revision', () => {
    const human = canonicalConductorJson(
      resolveConductorPolicy({ conductor: { enabled: true } } as never),
    );
    const humanGate = canonicalConductorJson(
      resolveConductorPolicy({
        conductor: { enabled: true, premergeMode: 'human-gate' },
      } as never),
    );
    expect(human).toBe(humanGate);
    expect(human).not.toContain('premergeMode');
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never))).toBe(
      'ed656a35e15c',
    );
    expect(
      conductorRevision(
        resolveConductorPolicy({
          conductor: { enabled: true, premergeMode: 'human-gate' },
        } as never),
      ),
    ).toBe('ed656a35e15c');
    const auto = resolveConductorPolicy({
      conductor: { enabled: true, premergeMode: 'auto-attest' },
    } as never);
    expect(canonicalConductorJson(auto)).toBe(
      '{"enabled":true,"stopGraceMinutes":45,"premergeMode":"auto-attest","reaper":{"enabled":true,"intervalMinutes":10,"graceMinutes":5,"staleStopMinutes":30,"repairs":{"dead-attempt":false,"leaked-slot":false,"stale-stop":false,"stale-attention":false,"merged-worktree":false,"orphan-session":false},"worktrees":{"retentionHours":24,"maxRemovalsPerPass":10,"passBudgetSeconds":120},"disk":{"minFreePercent":15,"clearFreePercent":20}}}',
    );
    expect(conductorRevision(auto)).toBe('2d666f03d92f');
  });

  it('hashes an unknown premergeMode on a hand-built policy as human-gate', () => {
    expect(
      canonicalConductorJson({
        ...resolveConductorPolicy({ conductor: { enabled: true } } as never),
        premergeMode: 'AUTO-ATTEST' as never,
      }),
    ).toBe(canonicalConductorJson(resolveConductorPolicy({ conductor: { enabled: true } } as never)));
  });

  it('writes premergeMode in key order and round-trips it', () => {
    const parsed = parseV2Fixture(
      withConductor({ reaper: { enabled: true }, premergeMode: 'auto-attest', stopGraceMinutes: 30, enabled: true }),
    );
    const written = writeInstallationV2(parsed);
    const writtenConductor = (
      (JSON.parse(written).policy as Record<string, unknown>).conductor
    ) as Record<string, unknown>;
    expect(Object.keys(writtenConductor)).toEqual([
      'enabled',
      'stopGraceMinutes',
      'premergeMode',
      'reaper',
    ]);
    expect(parseInstallation(JSON.parse(written))).toEqual({ ok: true, installation: parsed });
  });
});

describe('policy.conductor.phantomRunGraceMinutes (PF2)', () => {
  it('defaults to 15 and keeps the default conductor revision', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.phantomRunGraceMinutes).toBe(15);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).phantomRunGraceMinutes).toBe(15);
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, phantomRunGraceMinutes: 15 } } as never))).toBe(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never)),
    );
  });

  it('accepts an integer from 1 to 1440 and changes the revision when it is not the default', () => {
    for (const minutes of [1, 20, 1440]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, phantomRunGraceMinutes: minutes }));
      expect(resolveConductorPolicy(parsed.policy).phantomRunGraceMinutes).toBe(minutes);
    }
    const base = conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never));
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, phantomRunGraceMinutes: 20 } } as never))).not.toBe(base);
  });

  it('refuses a value out of range or of the wrong type, without echoing it', () => {
    for (const phantomRunGraceMinutes of [0, 1441, 1.5, '15', null]) {
      const result = parseInstallation(withConductor({ enabled: true, phantomRunGraceMinutes }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.phantomRunGraceMinutes: must be an integer 1..1440']);
      }
    }
  });

  it('resolves a malformed value to the whole default policy', () => {
    expect(resolveConductorPolicy({ conductor: { enabled: true, phantomRunGraceMinutes: 0 } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });
});

describe('policy.conductor.fixNoProgressCapMinutes (CB42)', () => {
  it('defaults to 25 and keeps the default conductor revision', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.fixNoProgressCapMinutes).toBe(25);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).fixNoProgressCapMinutes).toBe(25);
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, fixNoProgressCapMinutes: 25 } } as never))).toBe(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never)),
    );
  });

  it('accepts an integer from 5 to 240 and changes the revision when it is not the default', () => {
    for (const minutes of [5, 40, 240]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, fixNoProgressCapMinutes: minutes }));
      expect(resolveConductorPolicy(parsed.policy).fixNoProgressCapMinutes).toBe(minutes);
    }
    const base = conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never));
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, fixNoProgressCapMinutes: 40 } } as never))).not.toBe(base);
  });

  it('refuses a value out of range or of the wrong type, without echoing it', () => {
    for (const fixNoProgressCapMinutes of [0, 4, 241, 1.5, '25', null]) {
      const result = parseInstallation(withConductor({ enabled: true, fixNoProgressCapMinutes }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.fixNoProgressCapMinutes: must be an integer 5..240']);
      }
    }
  });

  it('resolves a malformed value to the whole default policy', () => {
    expect(resolveConductorPolicy({ conductor: { enabled: true, fixNoProgressCapMinutes: 0 } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });
});

describe('policy.conductor.codeReviewBesideBriefCheck', () => {
  it('is off by default and changes the conductor revision only when it is on', () => {
    const revision = (block: object): string => conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, ...block } } as never));
    expect(DEFAULT_CONDUCTOR_POLICY.codeReviewBesideBriefCheck).toBe(false);
    expect(revision({ codeReviewBesideBriefCheck: false })).toBe(revision({}));
    expect(revision({ codeReviewBesideBriefCheck: true })).not.toBe(revision({}));
    for (const codeReviewBesideBriefCheck of [true, false]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, codeReviewBesideBriefCheck }));
      expect(resolveConductorPolicy(parsed.policy).codeReviewBesideBriefCheck).toBe(codeReviewBesideBriefCheck);
    }
  });

  it('refuses anything but a boolean, and resolves a malformed value to the default policy', () => {
    for (const codeReviewBesideBriefCheck of ['true', 1, null]) {
      const result = parseInstallation(withConductor({ enabled: true, codeReviewBesideBriefCheck }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.codeReviewBesideBriefCheck: must be a boolean']);
      }
      expect(resolveConductorPolicy({ conductor: { enabled: true, codeReviewBesideBriefCheck } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
  });
});

describe('policy.conductor.ciFixRounds (CB41)', () => {
  it('defaults to 1 and keeps the default conductor revision', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.ciFixRounds).toBe(1);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).ciFixRounds).toBe(1);
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, ciFixRounds: 1 } } as never))).toBe(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never)),
    );
  });

  it('accepts an integer from 0 to 2 and changes the revision when it is not the default', () => {
    for (const rounds of [0, 1, 2]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, ciFixRounds: rounds }));
      expect(resolveConductorPolicy(parsed.policy).ciFixRounds).toBe(rounds);
    }
    const base = conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never));
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, ciFixRounds: 0 } } as never))).not.toBe(base);
  });

  it('refuses a value out of range or of the wrong type, and resolves a malformed one to the default policy', () => {
    for (const ciFixRounds of [-1, 3, 1.5, '1', null]) {
      const result = parseInstallation(withConductor({ enabled: true, ciFixRounds }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.ciFixRounds: must be an integer 0..2']);
      }
    }
    expect(resolveConductorPolicy({ conductor: { enabled: true, ciFixRounds: 3 } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });
});

describe('policy.conductor.reviewFixRounds', () => {
  const resolved = (reviewFixRounds: unknown) =>
    resolveConductorPolicy({ conductor: { enabled: true, reviewFixRounds } } as never);

  it('defaults to 2 for each tier and keeps the default conductor revision', () => {
    const base = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    expect(base.reviewFixRounds).toEqual({ tier1: 2, tier2: 2 });
    expect(conductorRevision(resolved({ tier1: 2, tier2: 2 }))).toBe(conductorRevision(base));
    expect(conductorRevision(resolved({ tier2: 1 }))).not.toBe(conductorRevision(base));
  });

  it('parses each tier on its own', () => {
    const parsed = parseV2Fixture(withConductor({ enabled: true, reviewFixRounds: { tier2: 1 } }));
    expect(resolveConductorPolicy(parsed.policy).reviewFixRounds).toEqual({ tier1: 2, tier2: 1 });
  });

  it('refuses a malformed block and resolves it to the default policy', () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [{ tier1: 0 }, 'policy.conductor.reviewFixRounds.tier1: must be an integer 1..2'],
      [{ tier2: 3 }, 'policy.conductor.reviewFixRounds.tier2: must be an integer 1..2'],
      [{ tier2: '1' }, 'policy.conductor.reviewFixRounds.tier2: must be an integer 1..2'],
      [1, 'policy.conductor.reviewFixRounds: must be an object'],
    ];
    for (const [reviewFixRounds, message] of cases) {
      const result = parseInstallation(withConductor({ enabled: true, reviewFixRounds }));
      expect(result.ok ? [] : result.errors).toEqual([message]);
      expect(resolved(reviewFixRounds)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
    expect(parseInstallation(withConductor({ enabled: true, reviewFixRounds: { tier3: 1 } })).ok).toBe(false);
    expect(resolved({ tier3: 1 })).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });
});

describe('policy.conductor.gateSequence', () => {
  it('is off by default and changes the conductor revision only when it is on', () => {
    const revision = (block: object): string => conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, ...block } } as never));
    expect(DEFAULT_CONDUCTOR_POLICY.gateSequence).toBe(false);
    expect(revision({ gateSequence: false })).toBe(revision({}));
    expect(revision({ gateSequence: true })).not.toBe(revision({}));
    for (const gateSequence of [true, false]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, gateSequence }));
      expect(resolveConductorPolicy(parsed.policy).gateSequence).toBe(gateSequence);
    }
  });

  it('refuses anything but a boolean, and resolves a malformed value to the default policy', () => {
    for (const gateSequence of ['true', 1, null]) {
      const result = parseInstallation(withConductor({ enabled: true, gateSequence }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.gateSequence: must be a boolean']);
      }
      expect(resolveConductorPolicy({ conductor: { enabled: true, gateSequence } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
  });
});

describe('policy.conductor.detachedReviews', () => {
  const revision = (block: object): string => conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, ...block } } as never));

  it('defaults detachedReviews to false', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.detachedReviews).toBe(false);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).detachedReviews).toBe(false);
  });

  it('accepts a boolean detachedReviews and round-trips it', () => {
    for (const detachedReviews of [true, false]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, detachedReviews }));
      expect(parsed.policy?.conductor?.detachedReviews).toBe(detachedReviews);
      expect(resolveConductorPolicy(parsed.policy).detachedReviews).toBe(detachedReviews);
    }
  });

  it('refuses a non-boolean detachedReviews like its neighbours', () => {
    for (const detachedReviews of ['true', 1, null, [], {}]) {
      const result = parseInstallation(withConductor({ enabled: true, detachedReviews }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.detachedReviews: must be a boolean']);
      }
      expect(resolveConductorPolicy({ conductor: { enabled: true, detachedReviews } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
    const accessor = Object.defineProperty({ enabled: true }, 'detachedReviews', { enumerable: true, get: () => true });
    expect(resolveConductorPolicy({ conductor: accessor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });

  it('keeps the conductor revision unchanged when detachedReviews is absent or false', () => {
    const before = 'ed656a35e15c';
    expect(revision({})).toBe(before);
    expect(revision({ detachedReviews: false })).toBe(before);
  });

  it('changes the conductor revision only when detachedReviews is true', () => {
    expect(revision({ detachedReviews: true })).not.toBe(revision({}));
    expect(revision({ detachedReviews: true })).toBe(revision({ detachedReviews: true }));
  });
});

describe('policy.conductor escalation policy keys', () => {
  it('defaults escalationTriage off, escalationCostCapUsd null and autoLandClasses empty', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.escalationTriage).toBe('off');
    expect(DEFAULT_CONDUCTOR_POLICY.escalationCostCapUsd).toBeNull();
    expect(DEFAULT_CONDUCTOR_POLICY.autoLandClasses).toEqual([]);
    expect(Object.isFrozen(DEFAULT_CONDUCTOR_POLICY.autoLandClasses)).toBe(true);

    const resolved = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    expect(resolved.escalationTriage).toBe('off');
    expect(resolved.escalationCostCapUsd).toBeNull();
    expect(resolved.autoLandClasses).toEqual([]);
    expect(Object.isFrozen(resolved.autoLandClasses)).toBe(true);
    expect(resolveConductorPolicy(undefined).autoLandClasses).not.toBe(
      DEFAULT_CONDUCTOR_POLICY.autoLandClasses,
    );
  });

  it('parses and resolves each valid value of the three new keys', () => {
    const validValues: readonly unknown[] = [
      { escalationTriage: 'off' },
      { escalationTriage: 'on' },
      { escalationCostCapUsd: null },
      { escalationCostCapUsd: 0.5 },
      { escalationCostCapUsd: 3 },
      { escalationCostCapUsd: 50 },
      { autoLandClasses: [] },
      { autoLandClasses: ['tier-1'] },
      { autoLandClasses: ['tier-2'] },
      { autoLandClasses: ['tier-1', 'tier-2'] },
    ];

    for (const value of validValues) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, ...(value as object) }));
      const resolved = resolveConductorPolicy(parsed.policy);
      if ('escalationTriage' in (value as object)) {
        expect(resolved.escalationTriage).toBe((value as { escalationTriage: string }).escalationTriage);
      }
      if ('escalationCostCapUsd' in (value as object)) {
        expect(resolved.escalationCostCapUsd).toBe(
          (value as { escalationCostCapUsd: number | null }).escalationCostCapUsd,
        );
      }
      if ('autoLandClasses' in (value as object)) {
        expect(resolved.autoLandClasses).toEqual(
          (value as { autoLandClasses: readonly string[] }).autoLandClasses,
        );
      }
    }
  });

  it('refuses an invalid escalationTriage and falls back to the default policy', () => {
    for (const value of [true, 1, null, 'ON', '', undefined]) {
      const result = parseInstallation(withConductor({ enabled: true, escalationTriage: value }));
      expect(result).toEqual({
        ok: false,
        errors: ['policy.conductor.escalationTriage: must be one of off, on'],
      });
      expect(
        resolveConductorPolicy({ conductor: { enabled: true, escalationTriage: value } } as never),
      ).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }

    let getterRan = false;
    const withGetter = { enabled: true };
    Object.defineProperty(withGetter, 'escalationTriage', {
      enumerable: true,
      get: () => {
        getterRan = true;
        return 'on';
      },
    });
    expect(parseInstallation(withConductor(withGetter))).toEqual({
      ok: false,
      errors: ['policy.conductor.escalationTriage: must be one of off, on'],
    });
    expect(resolveConductorPolicy({ conductor: withGetter } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    expect(getterRan).toBe(false);
  });

  it('refuses an out-of-bounds or non-finite escalationCostCapUsd', () => {
    for (const value of [
      '3',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      0,
      0.49,
      50.01,
      undefined,
    ]) {
      const result = parseInstallation(withConductor({ enabled: true, escalationCostCapUsd: value }));
      expect(result).toEqual({
        ok: false,
        errors: ['policy.conductor.escalationCostCapUsd: must be a finite number 0.5..50 or null'],
      });
      expect(
        resolveConductorPolicy({ conductor: { enabled: true, escalationCostCapUsd: value } } as never),
      ).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }

    let getterRan = false;
    const withGetter = { enabled: true };
    Object.defineProperty(withGetter, 'escalationCostCapUsd', {
      enumerable: true,
      get: () => {
        getterRan = true;
        return 3;
      },
    });
    expect(parseInstallation(withConductor(withGetter))).toEqual({
      ok: false,
      errors: ['policy.conductor.escalationCostCapUsd: must be a finite number 0.5..50 or null'],
    });
    expect(resolveConductorPolicy({ conductor: withGetter } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    expect(getterRan).toBe(false);
  });

  it('refuses a duplicate, unknown or non-string autoLandClasses element and an array hole', () => {
    const hole = Array(1);
    const invalidValues: readonly unknown[] = [
      'tier-1',
      { 0: 'tier-1', length: 1 },
      ['tier-1', 'tier-1'],
      ['tier-3'],
      [1],
      [null],
      ['tier-1', 'tier-2', 'tier-1'],
      hole,
      undefined,
    ];

    for (const value of invalidValues) {
      const result = parseInstallation(withConductor({ enabled: true, autoLandClasses: value }));
      expect(result).toEqual({
        ok: false,
        errors: [
          'policy.conductor.autoLandClasses: must be an array of at most 2 distinct tier-1 or tier-2 strings',
        ],
      });
      expect(
        resolveConductorPolicy({ conductor: { enabled: true, autoLandClasses: value } } as never),
      ).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }

    let getterRan = false;
    const withElementGetter = ['tier-1'];
    Object.defineProperty(withElementGetter, '0', {
      enumerable: true,
      get: () => {
        getterRan = true;
        return 'tier-1';
      },
    });
    expect(parseInstallation(withConductor({ enabled: true, autoLandClasses: withElementGetter }))).toEqual({
      ok: false,
      errors: [
        'policy.conductor.autoLandClasses: must be an array of at most 2 distinct tier-1 or tier-2 strings',
      ],
    });
    expect(
      resolveConductorPolicy({
        conductor: { enabled: true, autoLandClasses: withElementGetter },
      } as never),
    ).toEqual(DEFAULT_CONDUCTOR_POLICY);
    expect(getterRan).toBe(false);

    const proxiedClasses = new Proxy(['tier-1'], {});
    expect(parseInstallation(withConductor({ enabled: true, autoLandClasses: proxiedClasses }))).toEqual({
      ok: false,
      errors: [
        'policy.conductor.autoLandClasses: must be an array of at most 2 distinct tier-1 or tier-2 strings',
      ],
    });
    expect(
      resolveConductorPolicy({
        conductor: { enabled: true, autoLandClasses: proxiedClasses },
      } as never),
    ).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });

  it('keeps the conductor revision unchanged at the defaults and changes it for each non-default', () => {
    const basePolicy = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    const base = conductorRevision(basePolicy);
    expect(canonicalConductorJson(basePolicy)).not.toContain('"escalationTriage"');
    expect(canonicalConductorJson(basePolicy)).not.toContain('"escalationCostCapUsd"');
    expect(canonicalConductorJson(basePolicy)).not.toContain('"autoLandClasses"');
    expect(
      conductorRevision(
        resolveConductorPolicy({
          conductor: {
            enabled: true,
            escalationTriage: 'off',
            escalationCostCapUsd: null,
            autoLandClasses: [],
          },
        } as never),
      ),
    ).toBe(base);
    expect(
      conductorRevision(
        resolveConductorPolicy({
          conductor: { enabled: true, escalationTriage: 'on' },
        } as never),
      ),
    ).not.toBe(base);
    expect(
      conductorRevision(
        resolveConductorPolicy({
          conductor: { enabled: true, escalationCostCapUsd: 3 },
        } as never),
      ),
    ).not.toBe(base);
    expect(
      conductorRevision(
        resolveConductorPolicy({
          conductor: { enabled: true, autoLandClasses: ['tier-1'] },
        } as never),
      ),
    ).not.toBe(base);
  });
});

describe('policy.conductor.maxSeatParks', () => {
  it('defaults to 3 and keeps the default conductor revision', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.maxSeatParks).toBe(3);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).maxSeatParks).toBe(3);
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, maxSeatParks: 3 } } as never))).toBe(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never)),
    );
  });

  it('accepts an integer from 1 to 20 and changes the revision when it is not the default', () => {
    for (const cap of [1, 3, 20]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, maxSeatParks: cap }));
      expect(resolveConductorPolicy(parsed.policy).maxSeatParks).toBe(cap);
    }
    const base = conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never));
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, maxSeatParks: 5 } } as never))).not.toBe(base);
  });

  it('refuses a value out of range or of the wrong type, and resolves a malformed one to the default policy', () => {
    for (const maxSeatParks of [0, 21, -1, 1.5, '3', null]) {
      const result = parseInstallation(withConductor({ enabled: true, maxSeatParks }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.maxSeatParks: must be an integer 1..20']);
      }
    }
    expect(resolveConductorPolicy({ conductor: { enabled: true, maxSeatParks: 21 } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });
});

describe('policy.conductor.waitAttentionHours', () => {
  it('defaults to 24 and keeps the default conductor revision', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.waitAttentionHours).toBe(24);
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).waitAttentionHours).toBe(24);
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, waitAttentionHours: 24 } } as never))).toBe(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never)),
    );
  });

  it('accepts an integer from 1 to 168 and changes the revision when it is not the default', () => {
    for (const hours of [1, 24, 168]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, waitAttentionHours: hours }));
      expect(resolveConductorPolicy(parsed.policy).waitAttentionHours).toBe(hours);
    }
    const base = conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never));
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, waitAttentionHours: 48 } } as never))).not.toBe(base);
  });

  it('refuses a value out of range or of the wrong type, and resolves a malformed one to the default policy', () => {
    for (const waitAttentionHours of [0, 169, -1, 1.5, '24', null]) {
      const result = parseInstallation(withConductor({ enabled: true, waitAttentionHours }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual(['policy.conductor.waitAttentionHours: must be an integer 1..168']);
      }
    }
    expect(resolveConductorPolicy({ conductor: { enabled: true, waitAttentionHours: 169 } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });
});

describe('policy.conductor.reviewSeatUnavailableWindowMinutes (CB43)', () => {
  it('defaults to 120 and keeps the default conductor revision', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.reviewSeatUnavailableWindowMinutes).toBe(120);
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, reviewSeatUnavailableWindowMinutes: 120 } } as never))).toBe(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never)),
    );
  });

  it('accepts an integer from 5 to 1440 and changes the revision when it is not the default', () => {
    for (const minutes of [5, 60, 1440]) {
      const parsed = parseV2Fixture(withConductor({ enabled: true, reviewSeatUnavailableWindowMinutes: minutes }));
      expect(resolveConductorPolicy(parsed.policy).reviewSeatUnavailableWindowMinutes).toBe(minutes);
    }
    const base = conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never));
    expect(conductorRevision(resolveConductorPolicy({ conductor: { enabled: true, reviewSeatUnavailableWindowMinutes: 60 } } as never))).not.toBe(base);
  });

  it('refuses a value out of range or of the wrong type', () => {
    for (const reviewSeatUnavailableWindowMinutes of [0, 4, 1441, 1.5, '120', null]) {
      const result = parseInstallation(withConductor({ enabled: true, reviewSeatUnavailableWindowMinutes }));
      expect(result.ok).toBe(false);
    }
  });
});

describe('policy.conductor.workOrders.approvedTtlMinutes (C2)', () => {
  const withTtl = (ttl: number) => ({ policy: { conductor: { enabled: true, workOrders: { approvedTtlMinutes: ttl } } } });

  it('defaults to 120 and resolves a configured value', () => {
    expect(resolveConductorPolicy(undefined).workOrders.approvedTtlMinutes).toBe(120);
    expect(resolveConductorPolicy({ conductor: { enabled: true } }).workOrders.approvedTtlMinutes).toBe(120);
    expect(resolveConductorPolicy(withTtl(45).policy).workOrders.approvedTtlMinutes).toBe(45);
    expect(resolveConductorPolicy(withTtl(0).policy).workOrders.approvedTtlMinutes).toBe(120);
  });

  it('keeps the revision of an installation that does not set it, and changes it when set', () => {
    const base = resolveConductorPolicy({ conductor: { enabled: true } });
    expect(canonicalConductorJson(base)).not.toContain('workOrders');
    expect(conductorRevision(resolveConductorPolicy(withTtl(45).policy))).not.toBe(conductorRevision(base));
  });

  it('parses a valid value and rejects an out-of-range one and an unknown key', () => {
    const parse = (conductor: unknown) =>
      parseInstallation({ ...validV2, policy: { conductor } } as unknown as Record<string, unknown>);
    expect(JSON.stringify(parse({ enabled: true, workOrders: { approvedTtlMinutes: 60 } }))).not.toContain('approvedTtlMinutes: must');
    expect(JSON.stringify(parse({ enabled: true, workOrders: { approvedTtlMinutes: 1 } }))).toContain('policy.conductor.workOrders.approvedTtlMinutes');
    expect(JSON.stringify(parse({ enabled: true, workOrders: { bogus: 1 } }))).toContain('policy.conductor.workOrders');
  });
});

describe('policy.conductor.slowSuites', () => {
  it('defaults to local and keeps the default conductor revision; ci changes it', () => {
    const revisionOf = (conductor: object) => conductorRevision(resolveConductorPolicy({ conductor } as never));
    expect(DEFAULT_CONDUCTOR_POLICY.slowSuites).toBe('local');
    expect(resolveConductorPolicy({ conductor: { enabled: true } } as never).slowSuites).toBe('local');
    expect(revisionOf({ enabled: true, slowSuites: 'local' })).toBe(revisionOf({ enabled: true }));
    const parsed = parseV2Fixture(withConductor({ enabled: true, slowSuites: 'ci' }));
    expect(resolveConductorPolicy(parsed.policy).slowSuites).toBe('ci');
    expect(revisionOf({ enabled: true, slowSuites: 'ci' })).not.toBe(revisionOf({ enabled: true }));
  });

  it('refuses any other value, and resolves a malformed one to the default policy', () => {
    for (const slowSuites of ['CI', '', true, null]) {
      const result = parseInstallation(withConductor({ enabled: true, slowSuites }));
      expect(result.ok ? [] : result.errors).toEqual(['policy.conductor.slowSuites: must be one of local, ci']);
    }
    expect(resolveConductorPolicy({ conductor: { enabled: true, slowSuites: 'CI' } } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
  });
});
