/**
 * Pure owner-alert planning: turns closed, structured signals into a small
 * number of fixed plain-English push messages.
 *
 * The planner reads no clock, performs no I/O and imports nothing. Every
 * message text is rendered from a fixed template using only integer counts
 * and rounded durations, so no caller-supplied string, id, path, host or
 * reason text can ever reach an outgoing message.
 */

/** The closed list of owner-alert topics. */
export const OWNER_ALERT_TOPICS = [
  'runs-stopped',
  'signoff-waiting',
  'release-failed',
  'conductor-quiet',
  'train-quiet',
  'agy-quiet',
  'credit-low',
  'reviewer-silent',
  'source-unreadable',
] as const;

export type OwnerAlertTopic = (typeof OWNER_ALERT_TOPICS)[number];

export type OwnerAlertMessageKind = 'alert' | 'reminder' | 'solved' | 'morning';

/** Closed structured alert signals. No free-form strings are rendered. */
export interface OwnerAlertSignals {
  readonly runsStopped?: {
    readonly count?: number;
    readonly oldestAgeMinutes?: number;
  };
  readonly signoffWaiting?: {
    readonly count?: number;
    readonly oldestAgeMinutes?: number;
  };
  readonly releaseConsecutiveFailures?: number;
  readonly conductorLastFinishedPassAtIso?: string | null;
  readonly haltedOnPurpose?: boolean;
  readonly trainLastTickAtIso?: string | null;
  readonly agyLastActivityAtIso?: string | null;
  readonly agyExpectedOn?: boolean;
  readonly creditLow?: boolean;
  readonly reviewerSilent?: boolean;
  readonly unreadableSources?: readonly string[];
  readonly activeRunsCount?: number;
}

/** Policy knobs; omitted or invalid values take their documented defaults. */
export interface OwnerAlertPlanPolicy {
  readonly enabled?: boolean;
  readonly runsStoppedWaitMinutes?: number;
  readonly signoffWaitMinutes?: number;
  readonly signoffOverdueMinutes?: number;
  readonly conductorQuietMinutes?: number;
  readonly trainQuietMinutes?: number;
  readonly agyQuietMinutes?: number;
  readonly sourceUnreadableTicks?: number;
  readonly joinWindowMinutes?: number;
  readonly reminderMinutes?: number;
  readonly solvedClearMinutes?: number;
  readonly quietHoursStart?: number;
  readonly quietHoursEnd?: number;
  readonly timeZone?: string;
  readonly maxMessagesPerHour?: number;
  readonly morningLineHour?: number;
}

export const DEFAULT_OWNER_ALERT_PLAN_POLICY: Required<OwnerAlertPlanPolicy> = {
  enabled: true,
  runsStoppedWaitMinutes: 90,
  signoffWaitMinutes: 60,
  signoffOverdueMinutes: 120,
  conductorQuietMinutes: 15,
  trainQuietMinutes: 30,
  agyQuietMinutes: 60,
  sourceUnreadableTicks: 3,
  joinWindowMinutes: 120,
  reminderMinutes: 360,
  solvedClearMinutes: 15,
  quietHoursStart: 22,
  quietHoursEnd: 8,
  timeZone: 'America/New_York',
  maxMessagesPerHour: 4,
  morningLineHour: 8,
};

export interface OwnerAlertTopicState {
  readonly active: boolean;
  readonly announced: boolean;
  readonly firstEmptyAtIso: string | null;
  readonly lastSentAtIso: string | null;
  readonly unreadableStreak: number;
}

export interface OwnerAlertPlanState {
  readonly topics: Readonly<Record<OwnerAlertTopic, OwnerAlertTopicState>>;
  readonly recentSentAtIsos: readonly string[];
  readonly lastMorningLineDate: string | null;
}

export interface OwnerAlertMessage {
  readonly kind: OwnerAlertMessageKind;
  readonly topics: readonly OwnerAlertTopic[];
  readonly text: string;
}

export interface OwnerAlertPlanResult {
  readonly messages: readonly OwnerAlertMessage[];
  readonly nextState: OwnerAlertPlanState;
}

function emptyTopicState(): OwnerAlertTopicState {
  return {
    active: false,
    announced: false,
    firstEmptyAtIso: null,
    lastSentAtIso: null,
    unreadableStreak: 0,
  };
}

/** A fresh, all-empty planning state. */
export function initialOwnerAlertPlanState(): OwnerAlertPlanState {
  const topics = {} as Record<OwnerAlertTopic, OwnerAlertTopicState>;
  for (const topic of OWNER_ALERT_TOPICS) {
    topics[topic] = emptyTopicState();
  }
  return { topics, recentSentAtIsos: [], lastMorningLineDate: null };
}

interface ResolvedPolicy {
  readonly enabled: boolean;
  readonly runsStoppedWaitMinutes: number;
  readonly signoffWaitMinutes: number;
  readonly signoffOverdueMinutes: number;
  readonly conductorQuietMinutes: number;
  readonly trainQuietMinutes: number;
  readonly agyQuietMinutes: number;
  readonly sourceUnreadableTicks: number;
  readonly joinWindowMinutes: number;
  readonly reminderMinutes: number;
  readonly solvedClearMinutes: number;
  readonly quietHoursStart: number;
  readonly quietHoursEnd: number;
  readonly timeZone: string;
  readonly maxMessagesPerHour: number;
  readonly morningLineHour: number;
}

interface NormalisedSignals {
  readonly runsCount: number;
  readonly runsOldestMinutes: number;
  readonly signoffCount: number;
  readonly signoffOldestMinutes: number;
  readonly releaseConsecutiveFailures: number;
  readonly conductorLastMs: number | null;
  readonly haltedOnPurpose: boolean;
  readonly trainLastMs: number | null;
  readonly agyLastMs: number | null;
  readonly agyExpectedOn: boolean;
  readonly creditLow: boolean;
  readonly reviewerSilent: boolean;
  readonly unreadable: boolean;
  readonly activeRunsCount: number;
}

interface WorkingTopic {
  active: boolean;
  announced: boolean;
  firstEmptyAtIso: string | null;
  lastSentAtIso: string | null;
  unreadableStreak: number;
}

interface TopicCandidate {
  readonly topic: OwnerAlertTopic;
  readonly kind: 'alert' | 'reminder' | 'solved';
  readonly baseText: string;
}

interface Delivery {
  readonly message: OwnerAlertMessage;
  readonly updates: readonly { readonly topic: OwnerAlertTopic; readonly kind: 'alert' | 'reminder' | 'solved' }[];
}

const MAX_RECENT_SENT = 1000;
const MAX_TIMESTAMP_LENGTH = 64;
const MAX_TIME_ZONE_LENGTH = 64;
const MAX_STREAK = 1_000_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nonNegativeNumberOr(value: unknown, fallback: number): number {
  const numeric = numberOr(value, fallback);
  return numeric >= 0 ? numeric : fallback;
}

function countOr(value: unknown, fallback: number): number {
  const numeric = numberOr(value, fallback);
  return numeric >= 0 ? Math.floor(numeric) : fallback;
}

function hourOr(value: unknown, fallback: number): number {
  const numeric = numberOr(value, fallback);
  return Number.isInteger(numeric) && numeric >= 0 && numeric <= 23 ? numeric : fallback;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TIMESTAMP_LENGTH) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function validTimeZone(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TIME_ZONE_LENGTH) {
    return fallback;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return fallback;
  }
}

function resolvePolicy(policyInput: unknown): ResolvedPolicy {
  const raw = asRecord(policyInput) ?? {};
  const defaults = DEFAULT_OWNER_ALERT_PLAN_POLICY;
  return {
    enabled: booleanOr(raw.enabled, defaults.enabled),
    runsStoppedWaitMinutes: nonNegativeNumberOr(
      raw.runsStoppedWaitMinutes,
      defaults.runsStoppedWaitMinutes,
    ),
    signoffWaitMinutes: nonNegativeNumberOr(raw.signoffWaitMinutes, defaults.signoffWaitMinutes),
    signoffOverdueMinutes: nonNegativeNumberOr(
      raw.signoffOverdueMinutes,
      defaults.signoffOverdueMinutes,
    ),
    conductorQuietMinutes: nonNegativeNumberOr(
      raw.conductorQuietMinutes,
      defaults.conductorQuietMinutes,
    ),
    trainQuietMinutes: nonNegativeNumberOr(raw.trainQuietMinutes, defaults.trainQuietMinutes),
    agyQuietMinutes: nonNegativeNumberOr(raw.agyQuietMinutes, defaults.agyQuietMinutes),
    sourceUnreadableTicks: countOr(raw.sourceUnreadableTicks, defaults.sourceUnreadableTicks),
    joinWindowMinutes: nonNegativeNumberOr(raw.joinWindowMinutes, defaults.joinWindowMinutes),
    reminderMinutes: nonNegativeNumberOr(raw.reminderMinutes, defaults.reminderMinutes),
    solvedClearMinutes: nonNegativeNumberOr(raw.solvedClearMinutes, defaults.solvedClearMinutes),
    quietHoursStart: hourOr(raw.quietHoursStart, defaults.quietHoursStart),
    quietHoursEnd: hourOr(raw.quietHoursEnd, defaults.quietHoursEnd),
    timeZone: validTimeZone(raw.timeZone, defaults.timeZone),
    maxMessagesPerHour: countOr(raw.maxMessagesPerHour, defaults.maxMessagesPerHour),
    morningLineHour: hourOr(raw.morningLineHour, defaults.morningLineHour),
  };
}

function normaliseSignals(signalsInput: unknown): NormalisedSignals {
  const raw = asRecord(signalsInput) ?? {};
  const runs = asRecord(raw.runsStopped) ?? {};
  const signoff = asRecord(raw.signoffWaiting) ?? {};
  const sources = raw.unreadableSources;
  const unreadable = Array.isArray(sources) && sources.length > 0;
  return {
    runsCount: countOr(runs.count, 0),
    runsOldestMinutes: nonNegativeNumberOr(runs.oldestAgeMinutes, 0),
    signoffCount: countOr(signoff.count, 0),
    signoffOldestMinutes: nonNegativeNumberOr(signoff.oldestAgeMinutes, 0),
    releaseConsecutiveFailures: countOr(raw.releaseConsecutiveFailures, 0),
    conductorLastMs: parseIsoMs(raw.conductorLastFinishedPassAtIso),
    haltedOnPurpose: raw.haltedOnPurpose === true,
    trainLastMs: parseIsoMs(raw.trainLastTickAtIso),
    agyLastMs: parseIsoMs(raw.agyLastActivityAtIso),
    agyExpectedOn: raw.agyExpectedOn === true,
    creditLow: raw.creditLow === true,
    reviewerSilent: raw.reviewerSilent === true,
    unreadable,
    activeRunsCount: countOr(raw.activeRunsCount, 0),
  };
}

function normaliseState(stateInput: unknown): {
  topics: Record<OwnerAlertTopic, WorkingTopic>;
  recentSentAtIsos: string[];
  lastMorningLineDate: string | null;
} {
  const raw = asRecord(stateInput) ?? {};
  const rawTopics = asRecord(raw.topics) ?? {};
  const topics = {} as Record<OwnerAlertTopic, WorkingTopic>;
  for (const topic of OWNER_ALERT_TOPICS) {
    const entry = asRecord(rawTopics[topic]) ?? {};
    const lastSentAtIso = parseIsoMs(entry.lastSentAtIso) !== null ? (entry.lastSentAtIso as string) : null;
    const firstEmptyAtIso =
      parseIsoMs(entry.firstEmptyAtIso) !== null ? (entry.firstEmptyAtIso as string) : null;
    topics[topic] = {
      active: entry.active === true,
      announced: entry.announced === true,
      firstEmptyAtIso,
      lastSentAtIso,
      unreadableStreak: Math.min(MAX_STREAK, countOr(entry.unreadableStreak, 0)),
    };
  }
  const recent: string[] = [];
  const rawRecent = raw.recentSentAtIsos;
  if (Array.isArray(rawRecent) && rawRecent.length <= MAX_RECENT_SENT) {
    for (const value of rawRecent) {
      if (parseIsoMs(value) !== null && typeof value === 'string') {
        recent.push(value);
      }
    }
  }
  const rawDate = raw.lastMorningLineDate;
  const lastMorningLineDate =
    typeof rawDate === 'string' && rawDate.length === 10 && DATE_PATTERN.test(rawDate) ? rawDate : null;
  return { topics, recentSentAtIsos: recent, lastMorningLineDate };
}

function localTime(nowMs: number, timeZone: string): { hour: number; date: string } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(nowMs));
  let year = '1970';
  let month = '01';
  let day = '01';
  let hour = 0;
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') {
      const parsed = Number(part.value);
      hour = Number.isFinite(parsed) ? parsed % 24 : 0;
    }
  }
  return { hour, date: `${year}-${month}-${day}` };
}

function isQuietHour(hour: number, policy: ResolvedPolicy): boolean {
  const start = policy.quietHoursStart;
  const end = policy.quietHoursEnd;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function roundedDuration(ageMinutes: number): string {
  const minutes = Math.max(0, Math.round(ageMinutes));
  if (minutes < 60) {
    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  }
  const hours = Math.max(1, Math.round(minutes / 60));
  return hours === 1 ? 'an hour' : `${hours} hours`;
}

function runsStoppedText(count: number, oldestAgeMinutes: number): string {
  const safeCount = Math.max(1, Math.floor(count));
  const subject =
    safeCount === 1
      ? '1 run has stopped and needs a decision.'
      : `${safeCount} runs have stopped and need a decision.`;
  return `${subject} The oldest has waited ${roundedDuration(oldestAgeMinutes)}.`;
}

function signoffWaitingText(count: number, overdue: boolean): string {
  const safeCount = Math.max(1, Math.floor(count));
  const subject =
    safeCount === 1
      ? '1 change is waiting for a sign-off.'
      : `${safeCount} changes are waiting for a sign-off.`;
  if (!overdue) return subject;
  return `${subject} ${safeCount === 1 ? 'It is' : 'They are'} overdue.`;
}

const SOLVED_TEXTS: Readonly<Record<OwnerAlertTopic, string>> = {
  'runs-stopped': 'Runs are moving again.',
  'signoff-waiting': 'Sign-offs are no longer waiting.',
  'release-failed': 'Releases are succeeding again.',
  'conductor-quiet': 'The conductor is running again.',
  'train-quiet': 'The merge train is ticking again.',
  'agy-quiet': 'The agy session is active again.',
  'credit-low': 'The model credit is no longer low.',
  'reviewer-silent': 'The reviewer is answering again.',
  'source-unreadable': 'The list of problems can be read again.',
};

function activeBodies(
  signals: NormalisedSignals,
  policy: ResolvedPolicy,
  nowMs: number,
  unreadableStreak: number,
): Record<OwnerAlertTopic, string> {
  const ageMinutes = (timestampMs: number | null): number =>
    timestampMs === null ? 0 : Math.max(0, (nowMs - timestampMs) / MINUTE_MS);
  return {
    'runs-stopped': runsStoppedText(signals.runsCount, signals.runsOldestMinutes),
    'signoff-waiting': signoffWaitingText(
      signals.signoffCount,
      signals.signoffOldestMinutes >= policy.signoffOverdueMinutes,
    ),
    'release-failed': 'The last two releases failed. The old version is still running.',
    'conductor-quiet': `The conductor has been quiet for ${roundedDuration(ageMinutes(signals.conductorLastMs))}.`,
    'train-quiet': `The merge train has been quiet for ${roundedDuration(ageMinutes(signals.trainLastMs))}.`,
    'agy-quiet': `The agy session has been quiet for ${roundedDuration(ageMinutes(signals.agyLastMs))}.`,
    'credit-low': 'The model credit is low.',
    'reviewer-silent': 'A reviewer is not answering.',
    'source-unreadable':
      unreadableStreak > 0 ? 'I cannot read the list of problems.' : 'I cannot read the list of problems.',
  };
}

function topicCondition(
  topic: OwnerAlertTopic,
  signals: NormalisedSignals,
  policy: ResolvedPolicy,
  nowMs: number,
  unreadableStreak: number,
): boolean {
  const ageMs = (timestampMs: number | null): number =>
    timestampMs === null ? Number.NEGATIVE_INFINITY : nowMs - timestampMs;
  switch (topic) {
    case 'runs-stopped':
      return (
        signals.runsCount > 0 &&
        signals.runsOldestMinutes >= policy.runsStoppedWaitMinutes
      );
    case 'signoff-waiting':
      return (
        signals.signoffCount > 0 &&
        signals.signoffOldestMinutes >= policy.signoffWaitMinutes
      );
    case 'release-failed':
      return signals.releaseConsecutiveFailures >= 2;
    case 'conductor-quiet':
      return (
        !signals.haltedOnPurpose &&
        ageMs(signals.conductorLastMs) >= policy.conductorQuietMinutes * MINUTE_MS
      );
    case 'train-quiet':
      return ageMs(signals.trainLastMs) >= policy.trainQuietMinutes * MINUTE_MS;
    case 'agy-quiet':
      return (
        signals.agyExpectedOn &&
        ageMs(signals.agyLastMs) >= policy.agyQuietMinutes * MINUTE_MS
      );
    case 'credit-low':
      return signals.creditLow;
    case 'reviewer-silent':
      return signals.reviewerSilent;
    case 'source-unreadable':
      return signals.unreadable && unreadableStreak >= policy.sourceUnreadableTicks;
  }
}

function joinBodies(candidates: readonly TopicCandidate[]): string {
  return candidates.map((candidate) => candidate.baseText).join(' ');
}

function buildTopicDeliveries(
  candidates: readonly TopicCandidate[],
  joinAll: boolean,
): Delivery[] {
  if (candidates.length === 0) return [];
  if (joinAll && candidates.length > 1) {
    const topics = candidates.map((candidate) => candidate.topic);
    const kinds = candidates.map((candidate) => candidate.kind);
    const anyAlert = kinds.includes('alert');
    const anyReminder = kinds.includes('reminder');
    const kind: OwnerAlertMessageKind = anyAlert
      ? 'alert'
      : anyReminder
        ? 'reminder'
        : 'solved';
    const body = joinBodies(candidates);
    const text =
      kind === 'reminder'
        ? `Reminder: ${body}`
        : candidates
            .map((candidate) =>
              candidate.kind === 'solved' ? SOLVED_TEXTS[candidate.topic] : candidate.baseText,
            )
            .join(' ');
    return [
      {
        message: { kind, topics, text },
        updates: candidates.map((candidate) => ({ topic: candidate.topic, kind: candidate.kind })),
      },
    ];
  }
  return candidates.map((candidate) => {
    const text =
      candidate.kind === 'reminder'
        ? `Reminder: ${candidate.baseText}`
        : candidate.kind === 'solved'
          ? SOLVED_TEXTS[candidate.topic]
          : candidate.baseText;
    return {
      message: { kind: candidate.kind, topics: [candidate.topic], text },
      updates: [{ topic: candidate.topic, kind: candidate.kind }],
    };
  });
}

function morningLineText(activeRunsCount: number): string {
  if (activeRunsCount <= 0) return 'All quiet: no runs working.';
  if (activeRunsCount === 1) return 'All quiet: 1 run working.';
  return `All quiet: ${activeRunsCount} runs working.`;
}

/**
 * Plan owner-alert messages for one tick. Pure: no I/O, no clock reads and
 * never throws on hostile input.
 */
export function planOwnerAlerts(
  signalsInput: OwnerAlertSignals,
  policyInput: OwnerAlertPlanPolicy,
  stateInput: OwnerAlertPlanState,
  nowIso: string,
): OwnerAlertPlanResult {
  try {
    if (typeof nowIso !== 'string' || nowIso.length === 0 || nowIso.length > MAX_TIMESTAMP_LENGTH) {
      return { messages: [], nextState: stateInput };
    }
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      return { messages: [], nextState: stateInput };
    }
    const policy = resolvePolicy(policyInput);
    if (!policy.enabled) {
      return { messages: [], nextState: stateInput };
    }
    const signals = normaliseSignals(signalsInput);
    const normalised = normaliseState(stateInput);
    const working = normalised.topics;
    const local = localTime(nowMs, policy.timeZone);
    const quiet = isQuietHour(local.hour, policy);

    const recentWindowStart = nowMs - HOUR_MS;
    const recent = normalised.recentSentAtIsos.filter((iso) => {
      const ms = parseIsoMs(iso);
      return ms !== null && ms > recentWindowStart;
    });

    const joinWindowMs = policy.joinWindowMinutes * MINUTE_MS;
    const reminderMs = policy.reminderMinutes * MINUTE_MS;
    const solvedClearMs = policy.solvedClearMinutes * MINUTE_MS;

    const candidates: TopicCandidate[] = [];
    const bodies = activeBodies(signals, policy, nowMs, 0);

    for (const topic of OWNER_ALERT_TOPICS) {
      const previous = working[topic];
      const nextStreak = signals.unreadable
        ? Math.min(MAX_STREAK, previous.unreadableStreak + 1)
        : 0;
      const rawActive = topicCondition(topic, signals, policy, nowMs, nextStreak);
      const unknownHold = signals.unreadable && previous.active;
      const active = rawActive || unknownHold;
      bodies[topic] = activeBodies(signals, policy, nowMs, nextStreak)[topic];

      const previousLastSentMs = parseIsoMs(previous.lastSentAtIso);
      const sinceLastSentMs =
        previousLastSentMs === null ? null : nowMs - previousLastSentMs;
      const joinSatisfied = sinceLastSentMs === null || sinceLastSentMs >= joinWindowMs;

      const next: WorkingTopic = {
        active,
        announced: previous.announced,
        firstEmptyAtIso: previous.firstEmptyAtIso,
        lastSentAtIso: previous.lastSentAtIso,
        unreadableStreak: nextStreak,
      };

      if (active) {
        next.firstEmptyAtIso = null;
        if (!previous.announced) {
          if (joinSatisfied) {
            candidates.push({ topic, kind: 'alert', baseText: bodies[topic] });
          }
        } else {
          const reminderDue =
            sinceLastSentMs === null ||
            (sinceLastSentMs >= reminderMs && sinceLastSentMs >= joinWindowMs);
          if (reminderDue) {
            candidates.push({ topic, kind: 'reminder', baseText: bodies[topic] });
          }
        }
      } else if (previous.announced) {
        if (!signals.unreadable) {
          const firstEmptyMs = parseIsoMs(previous.firstEmptyAtIso);
          const firstEmptyAtIso = next.firstEmptyAtIso ?? nowIso;
          next.firstEmptyAtIso = firstEmptyAtIso;
          const emptyMs = firstEmptyMs === null ? 0 : nowMs - firstEmptyMs;
          if (emptyMs >= solvedClearMs && joinSatisfied) {
            candidates.push({ topic, kind: 'solved', baseText: SOLVED_TEXTS[topic] });
          }
        }
      } else {
        next.firstEmptyAtIso = null;
      }

      working[topic] = next;
    }

    const deliveries: Delivery[] = [];
    if (!quiet) {
      const joinAll = local.hour === policy.morningLineHour;
      deliveries.push(...buildTopicDeliveries(candidates, joinAll));

      const morningDue =
        local.hour >= policy.morningLineHour && normalised.lastMorningLineDate !== local.date;
      if (morningDue) {
        deliveries.push({
          message: {
            kind: 'morning',
            topics: [],
            text: morningLineText(signals.activeRunsCount),
          },
          updates: [],
        });
      }
    }

    const messages: OwnerAlertMessage[] = [];
    let lastMorningLineDate = normalised.lastMorningLineDate;
    for (const delivery of deliveries) {
      if (recent.length >= policy.maxMessagesPerHour) {
        break;
      }
      messages.push(delivery.message);
      recent.push(nowIso);
      for (const update of delivery.updates) {
        const topicState = working[update.topic];
        if (update.kind === 'solved') {
          topicState.active = false;
          topicState.announced = false;
          topicState.firstEmptyAtIso = null;
          topicState.lastSentAtIso = nowIso;
        } else {
          topicState.active = true;
          topicState.announced = true;
          topicState.firstEmptyAtIso = null;
          topicState.lastSentAtIso = nowIso;
        }
      }
      if (delivery.message.kind === 'morning') {
        lastMorningLineDate = local.date;
      }
    }

    const topics = {} as Record<OwnerAlertTopic, OwnerAlertTopicState>;
    for (const topic of OWNER_ALERT_TOPICS) {
      const entry = working[topic];
      topics[topic] = {
        active: entry.active,
        announced: entry.announced,
        firstEmptyAtIso: entry.firstEmptyAtIso,
        lastSentAtIso: entry.lastSentAtIso,
        unreadableStreak: entry.unreadableStreak,
      };
    }

    return {
      messages,
      nextState: {
        topics,
        recentSentAtIsos: recent,
        lastMorningLineDate,
      },
    };
  } catch {
    return { messages: [], nextState: stateInput };
  }
}
