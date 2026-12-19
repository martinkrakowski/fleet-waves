import { describe, expect, it } from 'vitest';

import { canonicalConductorJson, conductorRevision } from '../conductor-revision.js';
import {
  CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS,
} from '../keys.js';
import { parseInstallation } from '../parse.js';
import { DEFAULT_CONDUCTOR_POLICY, resolveConductorPolicy } from '../policy.js';

const TICK_PATH = 'policy.conductor.orchestratorTick';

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
      },
    },
    'agy-host': {
      transport: 'ssh',
      sshAlias: 'agy-host',
      worktreeRoot: '/srv/fleet/agy-worktrees',
      roles: ['lane-runner'],
      runner: {
        kind: 'agy',
        port: 46001,
        agyMode: 'edit-only',
      },
    },
    'verifier-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/verifier-worktrees',
      roles: ['verifier'],
    },
  },
  tools: ['opencode', 'agy'],
  seats: [
    {
      id: 'seat-a',
      tool: 'opencode',
      model: 'example-provider/model-a',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
    {
      id: 'seat-b',
      tool: 'agy',
      model: 'example-provider/model-b',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
    {
      id: 'seat-c',
      tool: 'opencode',
      model: 'example-provider/model-c',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
    {
      id: 'seat-d',
      tool: 'agy',
      model: 'example-provider/model-d',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'seat-a' }] },
  policy: { conductor: { enabled: true } },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
};

const defaultTick = {
  mode: 'off',
  actEnabled: false,
  effectiveMode: 'off',
  everyPasses: 10,
  chain: [],
  caps: {
    dispatch: 4,
    stop: 3,
    resume: 3,
    close: 3,
    ack: 20,
    escalate: 3,
  },
  timeoutMinutes: 20,
  keepDays: 7,
  scratch: {},
  operatorDir: null,
};

function withTick(tick: unknown): unknown {
  return {
    ...validV2,
    policy: {
      ...validV2.policy,
      conductor: {
        enabled: true,
        orchestratorTick: tick,
      },
    },
  };
}

function parseErrors(tick: unknown): readonly string[] {
  const result = parseInstallation(withTick(tick));
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error('the tick fixture must be refused');
  }
  return result.errors;
}

function resolveTick(tick: unknown) {
  const result = parseInstallation(withTick(tick));
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error('the tick fixture must parse');
  }
  return resolveConductorPolicy(result.installation.policy).orchestratorTick;
}

describe('policy.conductor.orchestratorTick', () => {
  it('defaults to mode off with act not enabled', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.orchestratorTick).toEqual(defaultTick);
    expect(resolveConductorPolicy(undefined).orchestratorTick).toEqual(defaultTick);
    expect(resolveTick({})).toEqual(defaultTick);
    expect(resolveTick({ mode: 'off', actEnabled: false })).toEqual(defaultTick);
  });

  it('defaults operatorDir to null', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.orchestratorTick.operatorDir).toBeNull();
    expect(resolveConductorPolicy(undefined).orchestratorTick.operatorDir).toBeNull();
    expect(resolveTick({}).operatorDir).toBeNull();
  });

  it('accepts an absolute normalised operatorDir', () => {
    const operatorDir = '/srv/fleet/operator';
    expect(resolveTick({ operatorDir })).toEqual({ ...defaultTick, operatorDir });
  });

  it('refuses a relative, dotted or oversized operatorDir naming only the key path', () => {
    const operatorDirError =
      `${TICK_PATH}.operatorDir: must be an absolute normalised path (not /) with no empty, "." or ".." segment and at most 512 characters`;
    const badValues = [
      'relative/operator',
      '/srv/./operator',
      '/srv/../operator',
      '/srv//operator',
      '/',
      '/srv/operator/',
      `/${'a'.repeat(512)}`,
      '/srv/operator\u0000',
      42,
    ];

    for (const operatorDir of badValues) {
      expect(parseErrors({ operatorDir })).toEqual([operatorDirError]);
    }
  });

  it('leaves the conductor revision unchanged when operatorDir is absent', () => {
    const base = resolveConductorPolicy({ conductor: { enabled: true } });
    const tickWithoutOperatorDir = resolveConductorPolicy({
      conductor: { enabled: true, orchestratorTick: {} },
    } as never);
    expect(conductorRevision(tickWithoutOperatorDir)).toBe(conductorRevision(base));
  });

  it('changes the conductor revision when any single orchestratorTick key changes, enumerated from the key list', () => {
    const revisionOf = (tick: unknown): string => {
      const fixture = withTick(tick) as typeof validV2;
      // A second opencode lane host, so the scratch host can change on its own.
      const withSecondHost = {
        ...fixture,
        hosts: {
          ...fixture.hosts,
          'lane-host-2': {
            transport: 'local',
            worktreeRoot: '/srv/fleet/worktrees-2',
            roles: ['lane-runner'],
            runner: { kind: 'opencode', port: 46100 },
          },
        },
      };
      const result = parseInstallation(withSecondHost);
      if (!result.ok) {
        throw new Error(`the tick fixture must parse: ${result.errors.join('; ')}`);
      }
      return conductorRevision(resolveConductorPolicy(result.installation.policy));
    };
    // A non-empty chain is allowed with mode off, so a mode change can be tested alone.
    const base = { chain: ['seat-a'] };
    const baseline = revisionOf(base);
    const defaults = DEFAULT_CONDUCTOR_POLICY.orchestratorTick;
    const otherNumber = (current: number): number => (current === 1 ? 2 : 1);
    const capVariants = Object.fromEntries(
      CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS.map((key) => [
        key,
        { [key]: otherNumber((defaults.caps as unknown as Record<string, number>)[key]) },
      ]),
    );

    // One changed value per key. A new key in the list fails the next assertion until a variant is added here.
    const variants: Record<string, unknown> = {
      mode: 'shadow',
      actEnabled: true,
      everyPasses: otherNumber(defaults.everyPasses),
      chain: ['seat-b'],
      caps: { dispatch: otherNumber(defaults.caps.dispatch) },
      timeoutMinutes: otherNumber(defaults.timeoutMinutes),
      keepDays: otherNumber(defaults.keepDays),
      scratch: { opencode: { host: 'lane-host', cloneDir: '/srv/fleet/scratch-clone' } },
      operatorDir: '/srv/fleet/operator',
    };
    expect(Object.keys(variants).sort()).toEqual([...CONDUCTOR_ORCHESTRATOR_TICK_KEYS].sort());

    for (const key of CONDUCTOR_ORCHESTRATOR_TICK_KEYS) {
      expect(revisionOf({ ...base, [key]: variants[key] }), `key ${key}`).not.toBe(baseline);
    }
    for (const key of CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS) {
      expect(revisionOf({ ...base, caps: capVariants[key] }), `caps.${key}`).not.toBe(baseline);
    }
    const scratchBase = { host: 'lane-host', cloneDir: '/srv/fleet/scratch-clone' };
    for (const tool of CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS) {
      const host = tool === 'agy' ? 'agy-host' : 'lane-host';
      expect(revisionOf({ ...base, scratch: { [tool]: { ...scratchBase, host } } }), `scratch.${tool}`).not.toBe(baseline);
    }
    const entryVariants: Record<string, string> = { host: 'lane-host-2', cloneDir: '/srv/fleet/other-clone' };
    expect(Object.keys(entryVariants).sort()).toEqual([...CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS].sort());
    const scratchRevision = revisionOf({ ...base, scratch: { opencode: scratchBase } });
    for (const key of CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS) {
      expect(
        revisionOf({ ...base, scratch: { opencode: { ...scratchBase, [key]: entryVariants[key] } } }),
        `scratch entry ${key}`,
      ).not.toBe(scratchRevision);
    }
  });

  it('hashes operatorDir into the canonical form only when it is set', () => {
    const without = resolveConductorPolicy({ conductor: { enabled: true } });
    expect(canonicalConductorJson(without)).not.toContain('operatorDir');
    const withDir = resolveTick({ operatorDir: '/srv/fleet/operator' });
    expect(withDir.operatorDir).toBe('/srv/fleet/operator');
    const policy = parseInstallation(withTick({ operatorDir: '/srv/fleet/operator' }));
    expect(policy.ok).toBe(true);
    if (policy.ok) {
      const resolved = resolveConductorPolicy(policy.installation.policy);
      expect(canonicalConductorJson(resolved)).toContain('"operatorDir":"/srv/fleet/operator"');
      const other = parseInstallation(withTick({ operatorDir: '/srv/fleet/other' }));
      expect(other.ok && conductorRevision(resolveConductorPolicy(other.installation.policy))).not.toBe(
        conductorRevision(resolved),
      );
    }
  });

  it('resolves act only when mode is act and actEnabled is true', () => {
    expect(resolveTick({ mode: 'act', chain: ['seat-a'] }).effectiveMode).toBe('shadow');
    expect(
      resolveTick({ mode: 'act', actEnabled: true, chain: ['seat-a'] }).effectiveMode,
    ).toBe('act');
    expect(resolveTick({ mode: 'shadow', chain: ['seat-a'] }).effectiveMode).toBe('shadow');
    expect(resolveTick({ mode: 'shadow', actEnabled: true, chain: ['seat-a'] }).effectiveMode).toBe(
      'shadow',
    );
    expect(resolveTick({ mode: 'off', actEnabled: true }).effectiveMode).toBe('off');
  });

  it('refuses an unknown key, a wrong type and an out-of-range number in the block', () => {
    expect(parseErrors({ unknown: true })).toEqual([`${TICK_PATH}: unknown key`]);
    expect(parseErrors({ mode: 'live' })).toEqual([
      `${TICK_PATH}.mode: must be one of off, shadow, act`,
    ]);
    expect(parseErrors({ actEnabled: 'yes' })).toEqual([
      `${TICK_PATH}.actEnabled: must be a boolean`,
    ]);
    expect(parseErrors({ everyPasses: 1.5 })).toEqual([
      `${TICK_PATH}.everyPasses: must be an integer 1..1000`,
    ]);
    expect(parseErrors({ caps: { unknown: 1 } })).toEqual([
      `${TICK_PATH}.caps: unknown key`,
    ]);
    expect(parseErrors({ scratch: { unknown: {} } })).toEqual([
      `${TICK_PATH}.scratch: unknown key`,
    ]);
    expect(
      parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir: '/srv/clone', extra: true } } }),
    ).toEqual([`${TICK_PATH}.scratch.opencode: unknown key`]);
  });

  it('refuses a chain id that is not an installation seat', () => {
    expect(parseErrors({ chain: ['missing-seat'] })).toEqual([
      `${TICK_PATH}.chain: unknown seat id`,
    ]);
    expect(parseErrors({ chain: ['seat-a', 'seat-a'] })).toEqual([
      `${TICK_PATH}.chain: duplicate seat id`,
    ]);
    expect(parseErrors({ mode: 'shadow' })).toEqual([
      `${TICK_PATH}.chain: must not be empty unless mode is off`,
    ]);
    expect(parseErrors({ chain: ['seat-a', 'seat-b', 'seat-c', 'seat-d', 'seat-a'] })).toEqual([
      `${TICK_PATH}.chain: must contain at most 4 seat ids`,
    ]);
  });

  it('refuses caps above their per-tick upper bounds', () => {
    const cases = [
      ['dispatch', 4],
      ['stop', 3],
      ['resume', 3],
      ['close', 3],
      ['ack', 20],
      ['escalate', 3],
    ] as const;
    for (const [name, maximum] of cases) {
      expect(resolveTick({ caps: { [name]: 0 } }).caps[name]).toBe(0);
      expect(resolveTick({ caps: { [name]: maximum } }).caps[name]).toBe(maximum);
      expect(parseErrors({ caps: { [name]: -1 } })).toEqual([
        `${TICK_PATH}.caps.${name}: must be an integer 0..${maximum}`,
      ]);
      expect(parseErrors({ caps: { [name]: maximum + 1 } })).toEqual([
        `${TICK_PATH}.caps.${name}: must be an integer 0..${maximum}`,
      ]);
    }
    expect(parseErrors({ caps: { dispatch: 1.5 } })).toEqual([
      `${TICK_PATH}.caps.dispatch: must be an integer 0..4`,
    ]);
  });

  it('refuses a scratch entry whose host is not a lane-runner host of that runner kind or whose clone path is unusable', () => {
    const hostError = `${TICK_PATH}.scratch.opencode.host: must name a lane-runner host with runner kind "opencode"`;
    const cloneError = `${TICK_PATH}.scratch.opencode.cloneDir: must be an absolute normalised path (not /) with no empty, "." or ".." segment and at most 512 characters`;
    expect(parseErrors({ scratch: { opencode: { host: 'missing-host', cloneDir: '/srv/clone' } } })).toEqual([
      hostError,
    ]);
    expect(parseErrors({ scratch: { opencode: { host: 'verifier-host', cloneDir: '/srv/clone' } } })).toEqual([
      hostError,
    ]);
    expect(parseErrors({ scratch: { agy: { host: 'lane-host', cloneDir: '/srv/clone' } } })).toEqual([
      `${TICK_PATH}.scratch.agy.host: must name a lane-runner host with runner kind "agy"`,
    ]);
    expect(parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir: 'relative/clone' } } })).toEqual([
      cloneError,
    ]);
    expect(parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir: '/' } } })).toEqual([
      cloneError,
    ]);
    expect(parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir: '/srv/../clone' } } })).toEqual([
      cloneError,
    ]);
    expect(parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir: '/srv//clone' } } })).toEqual([
      cloneError,
    ]);
    expect(parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir: '/srv/./clone' } } })).toEqual([
      cloneError,
    ]);
    expect(
      parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir: `/${'a'.repeat(512)}` } } }),
    ).toEqual([cloneError]);
  });

  it('refuses a clone path that holds a control character', () => {
    const cloneError = `${TICK_PATH}.scratch.opencode.cloneDir: must be an absolute normalised path (not /) with no empty, "." or ".." segment and at most 512 characters`;
    for (const cloneDir of ['/srv/clone\nextra', '/srv/clone\r', '/srv/\tclone', '/srv/clone\u007f', '/srv/clone\u0000']) {
      expect(parseErrors({ scratch: { opencode: { host: 'lane-host', cloneDir } } })).toEqual([cloneError]);
    }
    expect(resolveTick({ scratch: { opencode: { host: 'lane-host', cloneDir: '/srv/clone dir' } } }).scratch).toEqual({
      opencode: { host: 'lane-host', cloneDir: '/srv/clone dir' },
    });
  });

  it('leaves the conductor revision unchanged when the block is absent', () => {
    const base = resolveConductorPolicy({ conductor: { enabled: true } });
    const absent = resolveConductorPolicy(undefined);
    expect(canonicalConductorJson(base)).not.toContain('orchestratorTick');
    expect(conductorRevision(absent)).not.toBe(conductorRevision(base));
    expect(
      conductorRevision(
        resolveConductorPolicy({ conductor: { enabled: true, orchestratorTick: {} } } as never),
      ),
    ).toBe(conductorRevision(base));
    expect(
      conductorRevision(
        resolveConductorPolicy({
          conductor: { enabled: true, orchestratorTick: { mode: 'shadow', chain: ['seat-a'] } },
        } as never),
      ),
    ).not.toBe(conductorRevision(base));
  });

  it('checks every numeric bound below, at and above its limit', () => {
    for (const everyPasses of [1, 1000]) {
      expect(resolveTick({ everyPasses }).everyPasses).toBe(everyPasses);
    }
    expect(parseErrors({ everyPasses: 0 })).toEqual([
      `${TICK_PATH}.everyPasses: must be an integer 1..1000`,
    ]);
    expect(parseErrors({ everyPasses: 1001 })).toEqual([
      `${TICK_PATH}.everyPasses: must be an integer 1..1000`,
    ]);

    for (const timeoutMinutes of [1, 30]) {
      expect(resolveTick({ timeoutMinutes }).timeoutMinutes).toBe(timeoutMinutes);
    }
    expect(parseErrors({ timeoutMinutes: 0 })).toEqual([
      `${TICK_PATH}.timeoutMinutes: must be an integer 1..30`,
    ]);
    expect(parseErrors({ timeoutMinutes: 31 })).toEqual([
      `${TICK_PATH}.timeoutMinutes: must be an integer 1..30`,
    ]);

    for (const keepDays of [1, 30]) {
      expect(resolveTick({ keepDays }).keepDays).toBe(keepDays);
    }
    expect(parseErrors({ keepDays: 0 })).toEqual([
      `${TICK_PATH}.keepDays: must be an integer 1..30`,
    ]);
    expect(parseErrors({ keepDays: 31 })).toEqual([
      `${TICK_PATH}.keepDays: must be an integer 1..30`,
    ]);

    const maxPath = `/${'a'.repeat(511)}`;
    expect(
      resolveTick({ scratch: { opencode: { host: 'lane-host', cloneDir: maxPath } } }).scratch.opencode
        ?.cloneDir,
    ).toBe(maxPath);
  });

  it('resolves valid scratch entries and no entries for an absent scratch block', () => {
    expect(resolveTick({}).scratch).toEqual({});
    const scratch = {
      opencode: { host: 'lane-host', cloneDir: '/srv/fleet/checkouts/opencode' },
      agy: { host: 'agy-host', cloneDir: '/srv/fleet/checkouts/agy' },
    };
    expect(resolveTick({ scratch }).scratch).toEqual(scratch);
  });

  it('refuses a getter or Proxy block without running the getter', () => {
    let getterRan = false;
    const conductor = {
      enabled: true,
      get orchestratorTick(): unknown {
        getterRan = true;
        return {};
      },
    };
    const result = parseInstallation({
      ...validV2,
      policy: { conductor },
    });
    expect(result.ok).toBe(false);
    expect(getterRan).toBe(false);

    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('hostile proxy');
        },
      },
    );
    expect(() => parseInstallation(withTick(proxy))).not.toThrow();
    expect(parseInstallation(withTick(proxy)).ok).toBe(false);
  });
});
