import { describe, expect, it, vi } from 'vitest';

import {
  ALERTS_POLICY_BOUNDS,
  ALERTS_POLICY_KEYS,
  DEFAULT_ALERTS_POLICY,
  readAlertsPolicyBlock,
  resolveAlertsPolicy,
} from '../alerts-policy.js';
import { parseInstallation } from '../parse.js';
import { isFleetInstallationV2, writeInstallationV2 } from '../write.js';

/** A minimal valid v2 installation file that carries only the given `policy`. */
function v2FileWithPolicy(policy: object): unknown {
  return {
    schemaVersion: 2,
    hosts: {
      here: {
        transport: 'local',
        worktreeRoot: '/srv/fleet/worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: { kind: 'opencode', port: 46111 },
      },
    },
    forge: { mode: 'none' },
    policy,
  };
}

const fullAlertsBlock = {
  enabled: true,
  runsStoppedWaitMinutes: 15,
  signoffWaitMinutes: 20,
  signoffOverdueMinutes: 45,
  conductorQuietMinutes: 5,
  trainQuietMinutes: 10,
  agyQuietMinutes: 25,
  joinWindowMinutes: 30,
  reminderMinutes: 180,
  solvedClearMinutes: 5,
  maxMessagesPerHour: 2,
  quietHoursStart: 23,
  quietHoursEnd: 7,
  morningLineHour: 9,
  timeZone: 'Europe/London',
  clearEndedAttentionItems: true,
  suppressExpiredWorkOrderItems: true,
};

describe('policy.alerts', () => {
  it('defaults to disabled when policy.alerts is absent or malformed', () => {
    expect(DEFAULT_ALERTS_POLICY.enabled).toBe(false);
    expect(Object.isFrozen(DEFAULT_ALERTS_POLICY)).toBe(true);
    expect(ALERTS_POLICY_KEYS).toEqual(Object.keys(DEFAULT_ALERTS_POLICY));
    for (const policy of [
      undefined,
      null,
      7,
      'x',
      [],
      {},
      { alerts: null },
      { alerts: [] },
      { alerts: 'x' },
      { alerts: { enabled: 'yes' } },
      { alerts: { unknown: 1 } },
      { alerts: { timeZone: 'XYZZY/Not_A_Zone' } },
    ]) {
      expect(resolveAlertsPolicy(policy)).toEqual(DEFAULT_ALERTS_POLICY);
      expect(resolveAlertsPolicy(policy).enabled).toBe(false);
    }
    expect(resolveAlertsPolicy({})).not.toBe(resolveAlertsPolicy({}));
    expect(Object.isFrozen(resolveAlertsPolicy({}))).toBe(true);
  });

  it('accepts valid policy.alerts fields and resolves overrides over defaults', () => {
    const block = {
      enabled: true,
      runsStoppedWaitMinutes: 15,
      signoffWaitMinutes: 20,
      signoffOverdueMinutes: 45,
      conductorQuietMinutes: 5,
      trainQuietMinutes: 10,
      agyQuietMinutes: 25,
      joinWindowMinutes: 30,
      reminderMinutes: 180,
      solvedClearMinutes: 5,
      maxMessagesPerHour: 2,
      quietHoursStart: 23,
      quietHoursEnd: 7,
      morningLineHour: 9,
      timeZone: 'Europe/London',
      clearEndedAttentionItems: true,
      suppressExpiredWorkOrderItems: true,
    };
    expect(readAlertsPolicyBlock(block)).toEqual({ ok: true, policy: block });
    expect(readAlertsPolicyBlock({})).toEqual({ ok: true, policy: {} });
    expect(resolveAlertsPolicy({ alerts: block })).toEqual(block);
    expect(Object.isFrozen(resolveAlertsPolicy({ alerts: block }))).toBe(true);

    const partial = resolveAlertsPolicy({ alerts: { enabled: true, maxMessagesPerHour: 6, timeZone: 'UTC' } });
    expect(partial).toEqual({
      ...DEFAULT_ALERTS_POLICY,
      enabled: true,
      maxMessagesPerHour: 6,
      timeZone: 'UTC',
    });
  });

  it('accepts both inclusive bounds of every integer field', () => {
    for (const [field, bounds] of Object.entries(ALERTS_POLICY_BOUNDS)) {
      expect(readAlertsPolicyBlock({ [field]: bounds.min })).toEqual({ ok: true, policy: { [field]: bounds.min } });
      expect(readAlertsPolicyBlock({ [field]: bounds.max })).toEqual({ ok: true, policy: { [field]: bounds.max } });
      expect(readAlertsPolicyBlock({ [field]: bounds.min - 1 }).ok).toBe(false);
      expect(readAlertsPolicyBlock({ [field]: bounds.max + 1 }).ok).toBe(false);
    }
  });

  it('refuses non-object, unknown keys, and throwing proxies or getters without throwing', () => {
    const OBJECT_ERROR = { ok: false, errors: ['policy.alerts: must be an object'] };
    for (const value of [undefined, null, 7, 'x', [], new Date(), () => ({})]) {
      expect(readAlertsPolicyBlock(value)).toEqual(OBJECT_ERROR);
    }
    expect(readAlertsPolicyBlock({ XYZZY_extra: 1 })).toEqual({ ok: false, errors: ['policy.alerts: unknown key'] });
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      const parsed = JSON.parse(`{"${reserved}":{}}`);
      expect(readAlertsPolicyBlock(parsed)).toEqual({ ok: false, errors: ['policy.alerts: unknown key'] });
      expect(resolveAlertsPolicy({ alerts: parsed })).toEqual(DEFAULT_ALERTS_POLICY);
    }
    const throwingProxy = new Proxy({}, {
      ownKeys() { throw new Error('trap'); },
      getPrototypeOf() { throw new Error('trap'); },
      getOwnPropertyDescriptor() { throw new Error('trap'); },
    });
    expect(readAlertsPolicyBlock(throwingProxy)).toEqual(OBJECT_ERROR);
    expect(resolveAlertsPolicy({ alerts: throwingProxy })).toEqual(DEFAULT_ALERTS_POLICY);

    let getterRuns = 0;
    const getterBlock = {
      get enabled() { getterRuns += 1; return true; },
    };
    expect(readAlertsPolicyBlock(getterBlock)).toEqual({ ok: true, policy: {} });
    expect(getterRuns).toBe(0);
    const throwingGetter = {
      get timeZone() { throw new Error('trap'); },
    };
    expect(readAlertsPolicyBlock(throwingGetter)).toEqual({ ok: true, policy: {} });
    expect(resolveAlertsPolicy({ alerts: throwingGetter })).toEqual(DEFAULT_ALERTS_POLICY);
  });

  it('names only the key and rule and never echoes rejected values on invalid fields', () => {
    const marker = 'XYZZY_SENTINEL_VALUE';
    for (const field of ['enabled', 'clearEndedAttentionItems', 'suppressExpiredWorkOrderItems'] as const) {
      const result = readAlertsPolicyBlock({ [field]: marker });
      expect(result).toEqual({ ok: false, errors: [`policy.alerts.${field}: must be a boolean`] });
      expect(JSON.stringify(result)).not.toContain('XYZZY');
    }
    for (const [field, bounds] of Object.entries(ALERTS_POLICY_BOUNDS)) {
      for (const invalid of [bounds.min - 1, bounds.max + 1, 1.5, marker, Number.NaN, Number.POSITIVE_INFINITY, true]) {
        const result = readAlertsPolicyBlock({ [field]: invalid });
        expect(result).toEqual({
          ok: false,
          errors: [`policy.alerts.${field}: must be an integer from ${bounds.min} to ${bounds.max}`],
        });
        expect(JSON.stringify(result)).not.toContain('XYZZY');
      }
    }
    const unknown = readAlertsPolicyBlock({ XYZZY_key: marker });
    expect(unknown).toEqual({ ok: false, errors: ['policy.alerts: unknown key'] });
    expect(JSON.stringify(unknown)).not.toContain('XYZZY');
  });

  it('validates timeZone as a valid IANA time zone and rejects invalid strings without echoing them', () => {
    for (const timeZone of ['UTC', 'America/New_York', 'Europe/London', 'Asia/Ho_Chi_Minh', 'Etc/GMT+5']) {
      expect(readAlertsPolicyBlock({ timeZone })).toEqual({ ok: true, policy: { timeZone } });
      expect(resolveAlertsPolicy({ alerts: { timeZone } }).timeZone).toBe(timeZone);
    }
    for (const timeZone of [
      '',
      'XYZZY/Not_A_Zone',
      'America/New_York/XYZZY',
      '../etc',
      'America//New_York',
      'America/New_York\n',
      'a'.repeat(65),
      'America/' + 'A'.repeat(60),
      123,
      true,
      null,
    ]) {
      const result = readAlertsPolicyBlock({ timeZone });
      expect(result).toEqual({ ok: false, errors: ['policy.alerts.timeZone: must be a valid IANA time zone'] });
      expect(JSON.stringify(result)).not.toContain('XYZZY');
      expect(resolveAlertsPolicy({ alerts: { timeZone } })).toEqual(DEFAULT_ALERTS_POLICY);
    }
  });

  it('checks the timeZone byte bound before calling Intl.DateTimeFormat', () => {
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      expect(readAlertsPolicyBlock({ timeZone: 'A'.repeat(65) })).toEqual({
        ok: false,
        errors: ['policy.alerts.timeZone: must be a valid IANA time zone'],
      });
      expect(spy).not.toHaveBeenCalled();
      expect(readAlertsPolicyBlock({ timeZone: 'UTC' })).toEqual({ ok: true, policy: { timeZone: 'UTC' } });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('parses policy.alerts at the installation parse boundary and keeps absent off by default', () => {
    const parsed = parseInstallation(v2FileWithPolicy({ alerts: fullAlertsBlock }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || !isFleetInstallationV2(parsed.installation)) {
      return;
    }
    expect(parsed.installation.policy?.alerts).toEqual(fullAlertsBlock);
    expect(resolveAlertsPolicy(parsed.installation.policy)).toEqual(fullAlertsBlock);

    const withoutAlerts = parseInstallation(v2FileWithPolicy({ dispatch: { holdOnRedBase: true } }));
    expect(withoutAlerts.ok).toBe(true);
    if (!withoutAlerts.ok || !isFleetInstallationV2(withoutAlerts.installation)) {
      return;
    }
    expect(withoutAlerts.installation.policy?.alerts).toBeUndefined();
    expect(resolveAlertsPolicy(withoutAlerts.installation.policy)).toEqual(DEFAULT_ALERTS_POLICY);
    expect(resolveAlertsPolicy(withoutAlerts.installation.policy).enabled).toBe(false);

    const noPolicy = parseInstallation(v2FileWithPolicy({}));
    expect(noPolicy.ok).toBe(true);
    if (!noPolicy.ok || !isFleetInstallationV2(noPolicy.installation)) {
      return;
    }
    expect(noPolicy.installation.policy?.alerts).toBeUndefined();
    expect(resolveAlertsPolicy(noPolicy.installation.policy).enabled).toBe(false);
  });

  it('refuses malformed policy.alerts at the installation parse boundary without echoing values', () => {
    const marker = 'XYZZY_SENTINEL_VALUE';
    const cases: ReadonlyArray<readonly [unknown, readonly string[]]> = [
      [marker, ['policy.alerts: must be an object']],
      [null, ['policy.alerts: must be an object']],
      [{ XYZZY_key: marker }, ['policy.alerts: unknown key']],
      [{ enabled: marker }, ['policy.alerts.enabled: must be a boolean']],
      [
        { maxMessagesPerHour: marker },
        ['policy.alerts.maxMessagesPerHour: must be an integer from 1 to 60'],
      ],
      [{ timeZone: 'XYZZY/Not_A_Zone' }, ['policy.alerts.timeZone: must be a valid IANA time zone']],
      [
        { enabled: true, timeZone: '../etc', XYZZY_extra: 1 },
        ['policy.alerts: unknown key', 'policy.alerts.timeZone: must be a valid IANA time zone'],
      ],
    ];
    for (const [alerts, errors] of cases) {
      const result = parseInstallation(v2FileWithPolicy({ alerts }));
      expect(result).toEqual({ ok: false, errors });
      expect(JSON.stringify(result)).not.toContain('XYZZY');
    }
  });

  it('writes the alerts block under the policy section in the canonical key order', () => {
    const first = parseInstallation(
      v2FileWithPolicy({ dispatch: { holdOnRedBase: true }, alerts: { enabled: true } }),
    );
    expect(first.ok).toBe(true);
    if (!first.ok || !isFleetInstallationV2(first.installation)) {
      return;
    }
    const written = JSON.parse(writeInstallationV2(first.installation)) as {
      policy: Record<string, unknown>;
    };
    expect(Object.keys(written.policy)).toStrictEqual(['dispatch', 'alerts']);
    expect(written.policy.alerts).toEqual({ enabled: true });
  });

  it('round-trips policy.alerts through serializeInstallation and parseInstallation', () => {
    for (const block of [fullAlertsBlock, { enabled: true, timeZone: 'UTC' }, {}]) {
      const first = parseInstallation(v2FileWithPolicy({ alerts: block }));
      expect(first.ok).toBe(true);
      if (!first.ok || !isFleetInstallationV2(first.installation)) {
        return;
      }
      const text = writeInstallationV2(first.installation);
      const written = JSON.parse(text) as { policy: { alerts: Record<string, unknown> } };
      expect(Object.keys(written.policy.alerts)).toStrictEqual(
        ALERTS_POLICY_KEYS.filter((key) => Object.hasOwn(block, key)),
      );
      expect(written.policy.alerts).toEqual(block);
      const second = parseInstallation(JSON.parse(text));
      expect(second).toEqual(first);
      if (!second.ok || !isFleetInstallationV2(second.installation)) {
        return;
      }
      expect(second.installation.policy?.alerts).toEqual(block);
      expect(writeInstallationV2(second.installation)).toBe(text);
    }
  });
});
