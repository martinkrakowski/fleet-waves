import { hasUnknownKeys, isPlainRecord, readBoundedInteger, readOwnDataProperty } from './policy-read.js';
import type { AlertsPolicy, ResolvedAlertsPolicy } from './types.js';

/** The exact allowed keys of the `policy.alerts` block, in canonical order. */
export const ALERTS_POLICY_KEYS: readonly (keyof AlertsPolicy)[] = Object.freeze([
  'enabled',
  'runsStoppedWaitMinutes',
  'signoffWaitMinutes',
  'signoffOverdueMinutes',
  'conductorQuietMinutes',
  'trainQuietMinutes',
  'agyQuietMinutes',
  'joinWindowMinutes',
  'reminderMinutes',
  'solvedClearMinutes',
  'maxMessagesPerHour',
  'quietHoursStart',
  'quietHoursEnd',
  'morningLineHour',
  'timeZone',
  'clearEndedAttentionItems',
  'suppressExpiredWorkOrderItems',
]);

const ALERTS_BOOLEAN_FIELDS = [
  'enabled',
  'clearEndedAttentionItems',
  'suppressExpiredWorkOrderItems',
] as const;

const ALERTS_INTEGER_FIELDS = [
  'runsStoppedWaitMinutes',
  'signoffWaitMinutes',
  'signoffOverdueMinutes',
  'conductorQuietMinutes',
  'trainQuietMinutes',
  'agyQuietMinutes',
  'joinWindowMinutes',
  'reminderMinutes',
  'solvedClearMinutes',
  'maxMessagesPerHour',
  'quietHoursStart',
  'quietHoursEnd',
  'morningLineHour',
] as const;

type AlertsBooleanField = (typeof ALERTS_BOOLEAN_FIELDS)[number];
type AlertsIntegerField = (typeof ALERTS_INTEGER_FIELDS)[number];

/** Inclusive bounds of every integer field in `policy.alerts`. */
export const ALERTS_POLICY_BOUNDS: Readonly<
  Record<AlertsIntegerField, Readonly<{ min: number; max: number }>>
> = Object.freeze({
  runsStoppedWaitMinutes: Object.freeze({ min: 1, max: 1440 }),
  signoffWaitMinutes: Object.freeze({ min: 1, max: 1440 }),
  signoffOverdueMinutes: Object.freeze({ min: 1, max: 2880 }),
  conductorQuietMinutes: Object.freeze({ min: 1, max: 1440 }),
  trainQuietMinutes: Object.freeze({ min: 1, max: 1440 }),
  agyQuietMinutes: Object.freeze({ min: 1, max: 1440 }),
  joinWindowMinutes: Object.freeze({ min: 1, max: 1440 }),
  reminderMinutes: Object.freeze({ min: 1, max: 10080 }),
  solvedClearMinutes: Object.freeze({ min: 1, max: 1440 }),
  maxMessagesPerHour: Object.freeze({ min: 1, max: 60 }),
  quietHoursStart: Object.freeze({ min: 0, max: 23 }),
  quietHoursEnd: Object.freeze({ min: 0, max: 23 }),
  morningLineHour: Object.freeze({ min: 0, max: 23 }),
});

const ALERTS_TIME_ZONE_MAX_LENGTH = 64;
const ALERTS_TIME_ZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+./-]*$/;

/** The effective alerts policy when nothing is configured: off and all thresholds at their defaults. */
export const DEFAULT_ALERTS_POLICY: ResolvedAlertsPolicy = Object.freeze({
  enabled: false,
  runsStoppedWaitMinutes: 90,
  signoffWaitMinutes: 60,
  signoffOverdueMinutes: 120,
  conductorQuietMinutes: 15,
  trainQuietMinutes: 30,
  agyQuietMinutes: 60,
  joinWindowMinutes: 120,
  reminderMinutes: 360,
  solvedClearMinutes: 15,
  maxMessagesPerHour: 4,
  quietHoursStart: 22,
  quietHoursEnd: 8,
  morningLineHour: 8,
  timeZone: 'America/New_York',
  clearEndedAttentionItems: false,
  suppressExpiredWorkOrderItems: false,
});

export type AlertsPolicyRead =
  | { readonly ok: true; readonly policy: AlertsPolicy }
  | { readonly ok: false; readonly errors: readonly string[] };

function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > ALERTS_TIME_ZONE_MAX_LENGTH) {
    return false;
  }
  if (!ALERTS_TIME_ZONE_PATTERN.test(value) || value.includes('..') || value.includes('//') || value.endsWith('/')) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Append a fixed rule under a dotted key, following the parser's parameterized-problem convention. */
function pushProblem(errors: string[], fieldPath: string, problem: string): void {
  errors.push(`${fieldPath}: ${problem}`);
}

/**
 * The v2 `policy.alerts` validator. Pure, never throws, reads only own data properties (a getter never
 * runs), and its errors are fixed strings naming a path and a rule, never a value.
 */
export function readAlertsPolicyBlock(value: unknown): AlertsPolicyRead {
  try {
    if (!isPlainRecord(value)) {
      return { ok: false, errors: ['policy.alerts: must be an object'] };
    }
    const errors: string[] = [];
    if (hasUnknownKeys(value, ALERTS_POLICY_KEYS)) {
      errors.push('policy.alerts: unknown key');
    }
    const out: { -readonly [K in keyof AlertsPolicy]?: AlertsPolicy[K] } = {};
    for (const field of ALERTS_BOOLEAN_FIELDS) {
      const raw = readOwnDataProperty(value, field);
      if (raw === undefined) {
        continue;
      }
      if (typeof raw !== 'boolean') {
        errors.push(`policy.alerts.${field}: must be a boolean`);
      } else {
        out[field as AlertsBooleanField] = raw;
      }
    }
    for (const field of ALERTS_INTEGER_FIELDS) {
      const raw = readOwnDataProperty(value, field);
      if (raw === undefined) {
        continue;
      }
      const bounds = ALERTS_POLICY_BOUNDS[field];
      const number = readBoundedInteger(raw, bounds);
      if (number === undefined) {
        errors.push(`policy.alerts.${field}: must be an integer from ${bounds.min} to ${bounds.max}`);
      } else {
        out[field as AlertsIntegerField] = number;
      }
    }
    const timeZone = readOwnDataProperty(value, 'timeZone');
    if (timeZone !== undefined) {
      if (isValidTimeZone(timeZone)) {
        out.timeZone = timeZone;
      } else {
        pushProblem(errors, 'policy.alerts.timeZone', 'must be a valid IANA time zone');
      }
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, policy: out };
  } catch {
    return { ok: false, errors: ['policy.alerts: must be an object'] };
  }
}

function freshDefaultAlertsPolicy(): ResolvedAlertsPolicy {
  return Object.freeze({ ...DEFAULT_ALERTS_POLICY });
}

/**
 * The effective alerts policy: the `policy.alerts` values with absent fields defaulted, or the whole
 * default when the block is absent or malformed. A fresh, frozen object.
 */
export function resolveAlertsPolicy(policy: unknown): ResolvedAlertsPolicy {
  try {
    const block = isPlainRecord(policy) && Object.hasOwn(policy, 'alerts')
      ? readAlertsPolicyBlock(readOwnDataProperty(policy, 'alerts'))
      : undefined;
    if (!block || !block.ok) {
      return freshDefaultAlertsPolicy();
    }
    const read = block.policy;
    const defaults = DEFAULT_ALERTS_POLICY;
    return Object.freeze({
      enabled: read.enabled ?? defaults.enabled,
      runsStoppedWaitMinutes: read.runsStoppedWaitMinutes ?? defaults.runsStoppedWaitMinutes,
      signoffWaitMinutes: read.signoffWaitMinutes ?? defaults.signoffWaitMinutes,
      signoffOverdueMinutes: read.signoffOverdueMinutes ?? defaults.signoffOverdueMinutes,
      conductorQuietMinutes: read.conductorQuietMinutes ?? defaults.conductorQuietMinutes,
      trainQuietMinutes: read.trainQuietMinutes ?? defaults.trainQuietMinutes,
      agyQuietMinutes: read.agyQuietMinutes ?? defaults.agyQuietMinutes,
      joinWindowMinutes: read.joinWindowMinutes ?? defaults.joinWindowMinutes,
      reminderMinutes: read.reminderMinutes ?? defaults.reminderMinutes,
      solvedClearMinutes: read.solvedClearMinutes ?? defaults.solvedClearMinutes,
      maxMessagesPerHour: read.maxMessagesPerHour ?? defaults.maxMessagesPerHour,
      quietHoursStart: read.quietHoursStart ?? defaults.quietHoursStart,
      quietHoursEnd: read.quietHoursEnd ?? defaults.quietHoursEnd,
      morningLineHour: read.morningLineHour ?? defaults.morningLineHour,
      timeZone: read.timeZone ?? defaults.timeZone,
      clearEndedAttentionItems: read.clearEndedAttentionItems ?? defaults.clearEndedAttentionItems,
      suppressExpiredWorkOrderItems: read.suppressExpiredWorkOrderItems ?? defaults.suppressExpiredWorkOrderItems,
    });
  } catch {
    return freshDefaultAlertsPolicy();
  }
}
