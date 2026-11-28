import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel, FleetInstallationV2, HostModel, PolicySection } from '../types.js';
import { parseInstallation } from '../parse.js';
import {
  MAX_NOTIFICATION_HOSTS,
  isNotificationsExplicitlyDisabled,
  isSingleMachineProfile,
  resolveNotificationsEnabled,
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
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

function parseV2(value: unknown): FleetInstallationV2 {
  const result = parseInstallation(value);
  if (!result.ok || !isFleetInstallationV2(result.installation)) {
    throw new Error('the fixture must parse as a v2 file');
  }
  return result.installation;
}

describe('parseInstallation policy.notifications (E4-1)', () => {
  it('accepts an explicit boolean true and false', () => {
    for (const notifications of [true, false]) {
      const input = {
        ...validV2,
        policy: { notifications },
      };
      expect(parseInstallation(input)).toEqual({ ok: true, installation: input });
      expect(parseV2(input).policy?.notifications).toBe(notifications);
    }
  });

  it('absent policy.notifications stays absent on the parsed model', () => {
    const parsed = parseV2({ ...validV2, policy: {} });
    const policy = parsed.policy;
    expect(policy).toBeDefined();
    expect(Object.hasOwn(policy as object, 'notifications')).toBe(false);
  });

  it('refuses a string, a number, null and an object without echoing the value', () => {
    for (const notifications of ['true', 1, null, {}]) {
      const result = parseInstallation({
        ...validV2,
        policy: { notifications },
      });
      expect(result).toEqual({
        ok: false,
        errors: ['policy.notifications: must be a boolean'],
      });
      const printed = JSON.stringify(result);
      expect(printed).not.toContain(String(JSON.stringify(notifications)));
    }
  });

  it('a throwing getter on policy.notifications is caught as installation: unreadable', () => {
    const input: Record<string, unknown> = {
      ...validV2,
      policy: {},
    };
    const policy = input.policy as Record<string, unknown>;
    Object.defineProperty(policy, 'notifications', {
      get() {
        throw new Error('never run a getter');
      },
    });
    expect(parseInstallation(input)).toEqual({
      ok: false,
      errors: ['installation: unreadable'],
    });
  });

  it('writeInstallationV2 round-trips an explicit boolean through POLICY_KEYS', () => {
    for (const notifications of [true, false]) {
      const parsed = parseV2({ ...validV2, policy: { notifications } });
      const written = JSON.parse(writeInstallationV2(parsed)) as {
        policy?: { notifications?: unknown };
      };
      expect(written.policy?.notifications).toBe(notifications);
      // And the written file parses back to the same value.
      const reparsed = parseInstallation(JSON.parse(writeInstallationV2(parsed)));
      if (!reparsed.ok || !isFleetInstallationV2(reparsed.installation)) {
        throw new Error('the written file must parse');
      }
      expect(reparsed.installation.policy?.notifications).toBe(notifications);
    }
  });

  it('writeInstallationV2 omits the key when notifications is absent', () => {
    const parsed = parseV2({ ...validV2, policy: {} });
    const written = JSON.parse(writeInstallationV2(parsed)) as {
      policy?: Record<string, unknown>;
    };
    expect(Object.hasOwn(written.policy as object, 'notifications')).toBe(false);
  });
});

describe('resolveNotificationsEnabled (E4-1)', () => {
  const localHost: HostModel = {
    transport: 'local',
    worktreeRoot: '/srv/fleet/worktrees',
    roles: ['orchestrator', 'lane-runner'],
    runner: {
      kind: 'opencode',
      port: 46000,
      capabilities: {
        source: 'declared',
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
        filesystemScope: 'scoped-worktree',
      },
      maxLanes: 2,
    },
  };
  const sshHost: HostModel = {
    transport: 'ssh',
    sshAlias: 'verifier-host',
    worktreeRoot: '/srv/fleet/verify',
    roles: ['verifier'],
  };
  type Model = Pick<FleetInstallationModel, 'hosts' | 'policy'>;
  const hosts = (...entries: [string, HostModel][]): Model['hosts'] =>
    Object.fromEntries(entries);

  it('returns false for undefined, null and non-object models', () => {
    for (const model of [undefined, null, 5, 'model', []]) {
      expect(resolveNotificationsEnabled(model as never)).toBe(false);
    }
  });

  it('an explicit true wins over a multi-host topology', () => {
    const model: Model = {
      hosts: hosts(['one', localHost], ['two', sshHost]),
      policy: { notifications: true },
    };
    expect(resolveNotificationsEnabled(model)).toBe(true);
  });

  it('an explicit false wins over a single-machine topology', () => {
    const model: Model = {
      hosts: hosts(['one', localHost]),
      policy: { notifications: false },
    };
    expect(resolveNotificationsEnabled(model)).toBe(false);
  });

  it('absent defaults on for at least one all-local host', () => {
    const model: Model = {
      hosts: hosts(['one', localHost], ['two', { ...localHost }]),
    };
    expect(resolveNotificationsEnabled(model)).toBe(true);
  });

  it('absent defaults off when any host transport is ssh or unknown', () => {
    for (const transport of ['ssh', 'carrier-pigeon', undefined]) {
      const model: Model = {
        hosts: hosts(
          ['one', localHost],
          [
            'two',
            {
              ...sshHost,
              ...(transport !== undefined ? { transport } : {}),
            } as HostModel,
          ],
        ),
      };
      expect(resolveNotificationsEnabled(model)).toBe(false);
    }
  });

  it('absent defaults off for empty, absent or non-record hosts', () => {
    expect(resolveNotificationsEnabled({ hosts: {} })).toBe(false);
    expect(resolveNotificationsEnabled({} as Model)).toBe(false);
    expect(
      resolveNotificationsEnabled({ hosts: undefined as never }),
    ).toBe(false);
    expect(resolveNotificationsEnabled({ hosts: null as never })).toBe(false);
  });

  it('absent defaults off when a host entry is not a plain record', () => {
    const model: Model = {
      hosts: hosts(
        ['one', localHost],
        ['two', 'lane-host' as unknown as HostModel],
      ),
    };
    expect(resolveNotificationsEnabled(model)).toBe(false);
  });

  it('a non-boolean policy.notifications fails closed to false', () => {
    for (const notifications of ['yes', 1, null, {}]) {
      const single: Model = {
        hosts: hosts(['one', localHost]),
        policy: { notifications } as PolicySection,
      };
      expect(resolveNotificationsEnabled(single)).toBe(false);
      const multi: Model = {
        hosts: hosts(['one', localHost], ['two', sshHost]),
        policy: { notifications } as PolicySection,
      };
      expect(resolveNotificationsEnabled(multi)).toBe(false);
    }
  });

  it('a throwing getter on policy.notifications fails closed to false', () => {
    const model: Record<string, unknown> = { hosts: hosts(['one', localHost]), policy: {} };
    Object.defineProperty(model.policy as object, 'notifications', {
      get() {
        throw new Error('never run a getter');
      },
    });
    expect(resolveNotificationsEnabled(model as never)).toBe(false);
  });

  it('a throwing getter on hosts fails closed to false', () => {
    const model: Record<string, unknown> = {};
    Object.defineProperty(model, 'hosts', {
      get() {
        throw new Error('never run a getter');
      },
    });
    expect(resolveNotificationsEnabled(model as never)).toBe(false);
  });

  it('isSingleMachineProfile matches resolveNotificationsEnabled topology defaults', () => {
    expect(isSingleMachineProfile(undefined)).toBe(false);
    expect(isSingleMachineProfile({ hosts: hosts(['one', localHost]) })).toBe(true);
    expect(
      isSingleMachineProfile({ hosts: hosts(['one', localHost], ['two', sshHost]) }),
    ).toBe(false);
  });
});

describe('resolveNotificationsEnabled fail-closed against hostile containers (fix round 1)', () => {
  const localHost: HostModel = {
    transport: 'local',
    worktreeRoot: '/srv/fleet/worktrees',
    roles: ['orchestrator', 'lane-runner'],
    runner: {
      kind: 'opencode',
      port: 46000,
      capabilities: {
        source: 'declared',
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
        filesystemScope: 'scoped-worktree',
      },
      maxLanes: 2,
    },
  };
  type Model = Pick<FleetInstallationModel, 'hosts' | 'policy'>;
  const hosts = (...entries: [string, HostModel][]): Model['hosts'] =>
    Object.fromEntries(entries);

  /** A Proxy around `target` whose traps all throw. */
  function hostileProxy(target: object): object {
    return new Proxy(target, {
      getPrototypeOf() {
        throw new Error('never reach a Proxy trap');
      },
      getOwnPropertyDescriptor() {
        throw new Error('never reach a Proxy trap');
      },
      has() {
        throw new Error('never reach a Proxy trap');
      },
      ownKeys() {
        throw new Error('never reach a Proxy trap');
      },
      get() {
        throw new Error('never reach a Proxy trap');
      },
    });
  }

  it('a Proxy model whose traps throw fails closed to false, not a thrown error', () => {
    const model = hostileProxy({
      hosts: hosts(['one', localHost]),
      policy: { notifications: true },
    });
    expect(() => resolveNotificationsEnabled(model as never)).not.toThrow();
    expect(resolveNotificationsEnabled(model as never)).toBe(false);
    expect(isSingleMachineProfile(hostileProxy({ hosts: {} }) as never)).toBe(false);
  });

  it('a Proxy hosts record whose traps throw fails closed to false', () => {
    const model: Model = {
      hosts: hostileProxy({ one: localHost }) as never,
    };
    expect(resolveNotificationsEnabled(model)).toBe(false);
  });

  it('a hosts record with more than the bounded host count fails closed to false', () => {
    const many: Record<string, HostModel> = {};
    for (let index = 0; index <= MAX_NOTIFICATION_HOSTS; index += 1) {
      many[`host${index}`] = localHost;
    }
    expect(resolveNotificationsEnabled({ hosts: many })).toBe(false);
    const atLimit: Record<string, HostModel> = {};
    for (let index = 0; index < MAX_NOTIFICATION_HOSTS; index += 1) {
      atLimit[`host${index}`] = localHost;
    }
    expect(resolveNotificationsEnabled({ hosts: atLimit })).toBe(true);
  });

  it('a hidden non-enumerable ssh host entry makes the absent-policy default off', () => {
    const record: Record<string, HostModel> = { one: localHost };
    Object.defineProperty(record, 'hidden', {
      enumerable: false,
      value: { transport: 'ssh', sshAlias: 'x', worktreeRoot: '/w', roles: ['verifier'] },
    });
    expect(resolveNotificationsEnabled({ hosts: record })).toBe(false);
    expect(resolveNotificationsEnabled({ hosts: { one: localHost } })).toBe(true);
  });

  it('isNotificationsExplicitlyDisabled is true only for an own data false and never runs a getter or trap', () => {
    expect(isNotificationsExplicitlyDisabled({ policy: { notifications: false } })).toBe(true);
    expect(isNotificationsExplicitlyDisabled({ policy: { notifications: true } })).toBe(false);
    expect(isNotificationsExplicitlyDisabled({ policy: {} })).toBe(false);
    expect(isNotificationsExplicitlyDisabled(undefined)).toBe(false);
    let getterRuns = 0;
    const policy = {};
    Object.defineProperty(policy, 'notifications', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return false;
      },
    });
    expect(isNotificationsExplicitlyDisabled({ policy } as never)).toBe(false);
    expect(getterRuns).toBe(0);
    const transparent = new Proxy({ notifications: false }, {});
    expect(isNotificationsExplicitlyDisabled({ policy: transparent } as never)).toBe(false);
    expect(isNotificationsExplicitlyDisabled({ policy: hostileProxy({ notifications: false }) } as never)).toBe(false);
  });

  it('an accessor in the policy slot fails closed to false on a single-machine profile', () => {
    const model: Record<string, unknown> = { hosts: hosts(['one', localHost]) };
    Object.defineProperty(model, 'policy', {
      get() {
        return { notifications: true };
      },
    });
    expect(resolveNotificationsEnabled(model as never)).toBe(false);
  });

  it('a malformed non-record policy value fails closed to false on a single-machine profile', () => {
    for (const policy of ['yes', 5, true, [], null]) {
      const model = { hosts: hosts(['one', localHost]), policy } as unknown as Model;
      expect(resolveNotificationsEnabled(model)).toBe(false);
    }
  });

  it('an absent policy data property still defaults to the single-machine topology', () => {
    const model: Model = { hosts: hosts(['one', localHost]) };
    expect(Object.hasOwn(model, 'policy')).toBe(false);
    expect(resolveNotificationsEnabled(model)).toBe(true);
  });

  /**
   * A transparent Proxy around `target`: every trap forwards normally and
   * never throws, so the value looks exactly like its target to any read —
   * and must still fail closed.
   */
  function transparentProxy(target: object): object {
    return new Proxy(target, {});
  }

  it('a transparent Proxy model (traps never throw) fails closed to false (fix round 2)', () => {
    const model = transparentProxy({
      hosts: hosts(['one', localHost]),
      policy: { notifications: true },
    });
    expect(() => resolveNotificationsEnabled(model as never)).not.toThrow();
    expect(resolveNotificationsEnabled(model as never)).toBe(false);
    expect(isSingleMachineProfile(transparentProxy({ hosts: {} }) as never)).toBe(false);
  });

  it('a transparent Proxy hosts record fails closed to false (fix round 2)', () => {
    const model: Model = {
      hosts: transparentProxy(hosts(['one', localHost])) as never,
    };
    expect(resolveNotificationsEnabled(model)).toBe(false);
  });

  it('a transparent Proxy policy record fails closed to false (fix round 2)', () => {
    const model: Model = {
      hosts: hosts(['one', localHost]),
      policy: transparentProxy({ notifications: true }) as never,
    };
    expect(resolveNotificationsEnabled(model)).toBe(false);
  });

  it('a transparent Proxy host entry fails closed to false (fix round 2)', () => {
    const model: Model = {
      hosts: hosts(['one', transparentProxy(localHost) as never]),
    };
    expect(resolveNotificationsEnabled(model)).toBe(false);
  });
});
