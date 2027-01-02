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
  'credit-halted',
  'credit-low',
  'reviewer-silent',
  'merge-held',
  'source-unreadable',
] as const;

export type OwnerAlertTopic = (typeof OWNER_ALERT_TOPICS)[number];

/**
 * The topics added after the first release of the stored state. A state without one reads as never open, and
 * one that says nothing is not stored, so a build that does not know it still reads the file.
 */
export const LATER_OWNER_ALERT_TOPICS: readonly OwnerAlertTopic[] = ['credit-halted', 'merge-held'];

export type OwnerAlertMessageKind = 'alert' | 'reminder' | 'solved' | 'morning';

/**
 * Closed structured alert signals. No free-form strings are rendered.
 *
 * An absent count or flag means there is nothing to report. A source that
 * could not be read must be named in `unreadableSources`; a field of the wrong
 * shape, or a vanished time or release count of an open topic, counts as unreadable too.
 */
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
  /** The merge train was asked to stop and has answered. */
  readonly trainStoppedOnPurpose?: boolean;
  readonly agyLastActivityAtIso?: string | null;
  readonly agyExpectedOn?: boolean;
  /** The conductor halted itself over the model credit; reported without a waiting time. */
  readonly creditHalted?: boolean;
  readonly creditLow?: boolean;
  readonly reviewerSilent?: boolean;
  /** One key for each raise of a held merge, see `isHeldMergeKey`; each key is told once, without a waiting time. */
  readonly mergesHeld?: readonly string[];
  readonly unreadableSources?: readonly string[];
  readonly activeRunsCount?: number;
}

/** Policy knobs; omitted or invalid values take their defaults, so the planner is off unless enabled. */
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
  enabled: false,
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
  /** The keys of the open held merges the owner was told about. */
  readonly toldHolds: readonly string[];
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
  return { topics, recentSentAtIsos: [], lastMorningLineDate: null, toldHolds: [] };
}

type ResolvedPolicy = Required<OwnerAlertPlanPolicy>;

interface NormalisedSignals {
  readonly runsCount: number;
  readonly runsOldestMinutes: number;
  readonly signoffCount: number;
  readonly signoffOldestMinutes: number;
  /** `null` when the count was not given. */
  readonly releaseConsecutiveFailures: number | null;
  readonly conductorLastMs: number | null;
  /** `null` when the flag was not given. */
  readonly haltedOnPurpose: boolean | null;
  readonly trainLastMs: number | null;
  readonly trainStoppedOnPurpose: boolean | null;
  readonly agyLastMs: number | null;
  readonly agyExpectedOn: boolean | null;
  readonly creditHalted: boolean;
  readonly creditLow: boolean;
  readonly reviewerSilent: boolean;
  readonly heldKeys: readonly string[];
  readonly unreadable: boolean;
  /** `null` when unknown: the morning line then has no number to name. */
  readonly activeRunsCount: number | null;
}

type WorkingTopic = {
  -readonly [Key in keyof OwnerAlertTopicState]: OwnerAlertTopicState[Key];
};

/**
 * What the signals of one tick say about one topic:
 * - `open`: the limit of the topic is reached.
 * - `waiting`: something is there, but its limit is not reached yet.
 * - `clear`: read, and nothing is there.
 * - `off`: switched off on purpose, so the topic does not apply.
 * - `unknown`: it could not be read.
 */
type TopicReading = 'open' | 'waiting' | 'clear' | 'off' | 'unknown';

interface TopicCandidate {
  readonly topic: OwnerAlertTopic;
  readonly kind: 'alert' | 'reminder' | 'solved';
  readonly baseText: string;
}

interface Delivery {
  readonly message: OwnerAlertMessage;
  readonly updates: readonly {
    readonly topic: OwnerAlertTopic;
    readonly kind: 'alert' | 'reminder' | 'solved';
  }[];
}

const MAX_RECENT_SENT = 1000;
const MAX_TIMESTAMP_LENGTH = 64;
const MAX_TIME_ZONE_LENGTH = 64;
const MAX_STREAK = 1_000_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** An ISO time that names its zone; without one it would be read in the zone of the host. */
const ZONED_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const HELD_MERGE_KEY_PATTERN = /^[0-9a-f]{16}$/;
/** With keys of a fixed length this bounds what the stored state can hold of them. */
export const MAX_HELD_MERGES = 2_000;

/** Whether a value is the key of one raise of a held merge: 16 hexadecimal digits. */
export function isHeldMergeKey(value: unknown): value is string {
  return typeof value === 'string' && HELD_MERGE_KEY_PATTERN.test(value);
}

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
  if (typeof value !== 'string' || value.length > MAX_TIMESTAMP_LENGTH) return null;
  if (!ZONED_TIME_PATTERN.test(value)) return null;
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
  type NumberKey = Exclude<keyof ResolvedPolicy, 'enabled' | 'timeZone'>;
  const minutes = (key: NumberKey): number => nonNegativeNumberOr(raw[key], defaults[key]);
  const count = (key: NumberKey): number => countOr(raw[key], defaults[key]);
  const hour = (key: NumberKey): number => hourOr(raw[key], defaults[key]);
  return {
    enabled: booleanOr(raw.enabled, defaults.enabled),
    runsStoppedWaitMinutes: minutes('runsStoppedWaitMinutes'),
    signoffWaitMinutes: minutes('signoffWaitMinutes'),
    signoffOverdueMinutes: minutes('signoffOverdueMinutes'),
    conductorQuietMinutes: minutes('conductorQuietMinutes'),
    trainQuietMinutes: minutes('trainQuietMinutes'),
    agyQuietMinutes: minutes('agyQuietMinutes'),
    sourceUnreadableTicks: count('sourceUnreadableTicks'),
    joinWindowMinutes: minutes('joinWindowMinutes'),
    reminderMinutes: minutes('reminderMinutes'),
    solvedClearMinutes: minutes('solvedClearMinutes'),
    quietHoursStart: hour('quietHoursStart'),
    quietHoursEnd: hour('quietHoursEnd'),
    timeZone: validTimeZone(raw.timeZone, defaults.timeZone),
    maxMessagesPerHour: count('maxMessagesPerHour'),
    morningLineHour: hour('morningLineHour'),
  };
}

function normaliseSignals(signalsInput: unknown): NormalisedSignals {
  const raw = asRecord(signalsInput) ?? {};
  let malformed = asRecord(signalsInput) === null;
  /** An absent value is `null`; a value the parser refuses makes the tick unreadable. */
  const read = <Value>(value: unknown, parse: (value: unknown) => Value | null): Value | null => {
    if (value === undefined || value === null) return null;
    const parsed = parse(value);
    if (parsed === null) malformed = true;
    return parsed;
  };
  const amount = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const count = (value: unknown): number | null => {
    const numeric = amount(value);
    return numeric === null ? null : Math.floor(numeric);
  };
  const flag = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
  /** A number of items; when there is one, the age of the oldest must be known. */
  const items = (value: unknown): { count: number; oldest: number } | null => {
    const entry = asRecord(value);
    const total = count(entry?.count);
    const oldest = amount(entry?.oldestAgeMinutes);
    if (total === null || (total > 0 && oldest === null)) return null;
    return { count: total, oldest: oldest ?? 0 };
  };
  const held = read(raw.mergesHeld, (value) =>
    Array.isArray(value) && value.length <= MAX_HELD_MERGES && value.every(isHeldMergeKey)
      ? [...new Set(value)]
      : null,
  );
  const runs = read(raw.runsStopped, items);
  const signoff = read(raw.signoffWaiting, items);
  const sources = read(raw.unreadableSources, (value) =>
    Array.isArray(value) ? value.length : null,
  );
  const signals = {
    runsCount: runs?.count ?? 0,
    runsOldestMinutes: runs?.oldest ?? 0,
    signoffCount: signoff?.count ?? 0,
    signoffOldestMinutes: signoff?.oldest ?? 0,
    releaseConsecutiveFailures: read(raw.releaseConsecutiveFailures, count),
    conductorLastMs: read(raw.conductorLastFinishedPassAtIso, parseIsoMs),
    haltedOnPurpose: read(raw.haltedOnPurpose, flag),
    trainLastMs: read(raw.trainLastTickAtIso, parseIsoMs),
    trainStoppedOnPurpose: read(raw.trainStoppedOnPurpose, flag),
    agyLastMs: read(raw.agyLastActivityAtIso, parseIsoMs),
    agyExpectedOn: read(raw.agyExpectedOn, flag),
    creditHalted: read(raw.creditHalted, flag) === true,
    creditLow: read(raw.creditLow, flag) === true,
    reviewerSilent: read(raw.reviewerSilent, flag) === true,
    heldKeys: held ?? [],
    activeRunsCount: read(raw.activeRunsCount, count),
  };
  return { ...signals, unreadable: malformed || (sources ?? 0) > 0 };
}

/**
 * Whether an open topic lost the time or count it is judged by. Its absence is no proof
 * that the topic is solved, so such a tick is unreadable.
 */
function lostBasis(
  signals: NormalisedSignals,
  topics: Readonly<Record<OwnerAlertTopic, WorkingTopic>>,
): boolean {
  const open = (topic: OwnerAlertTopic): boolean => topics[topic].active || topics[topic].announced;
  return (
    (signals.conductorLastMs === null &&
      signals.haltedOnPurpose !== true &&
      open('conductor-quiet')) ||
    (signals.releaseConsecutiveFailures === null && open('release-failed')) ||
    (signals.trainLastMs === null &&
      signals.trainStoppedOnPurpose !== true &&
      open('train-quiet')) ||
    (signals.agyLastMs === null && signals.agyExpectedOn === true && open('agy-quiet'))
  );
}

function normaliseState(stateInput: unknown): {
  topics: Record<OwnerAlertTopic, WorkingTopic>;
  recentSentAtIsos: string[];
  lastMorningLineDate: string | null;
  toldHolds: string[];
} {
  const raw = asRecord(stateInput) ?? {};
  const rawTopics = asRecord(raw.topics) ?? {};
  const topics = {} as Record<OwnerAlertTopic, WorkingTopic>;
  for (const topic of OWNER_ALERT_TOPICS) {
    const entry = asRecord(rawTopics[topic]) ?? {};
    const lastSentAtIso =
      parseIsoMs(entry.lastSentAtIso) !== null ? (entry.lastSentAtIso as string) : null;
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
  if (Array.isArray(rawRecent)) {
    for (const value of rawRecent.slice(-MAX_RECENT_SENT)) {
      if (parseIsoMs(value) !== null && typeof value === 'string') {
        recent.push(value);
      }
    }
  }
  const rawDate = raw.lastMorningLineDate;
  const lastMorningLineDate =
    typeof rawDate === 'string' && rawDate.length === 10 && DATE_PATTERN.test(rawDate)
      ? rawDate
      : null;
  const toldHolds = Array.isArray(raw.toldHolds) ? raw.toldHolds.filter(isHeldMergeKey) : [];
  return { topics, recentSentAtIsos: recent, lastMorningLineDate, toldHolds };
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

function mergesHeldText(count: number): string {
  return count <= 1
    ? '1 merge is held and needs a decision.'
    : `${count} merges are held and need a decision.`;
}

const SOLVED_TEXTS: Readonly<Record<OwnerAlertTopic, string>> = {
  'runs-stopped': 'Runs are moving again.',
  'signoff-waiting': 'Sign-offs are no longer waiting.',
  'release-failed': 'Releases are succeeding again.',
  'conductor-quiet': 'The conductor is running again.',
  'train-quiet': 'The merge train is ticking again.',
  'agy-quiet': 'The agy session is active again.',
  'credit-halted': 'The conductor is no longer stopped over the model credit.',
  'credit-low': 'The model credit is no longer low.',
  'reviewer-silent': 'The reviewer is answering again.',
  'merge-held': 'No merge is held any more.',
  'source-unreadable': 'The list of problems can be read again.',
};

/** The fixed text of an open topic. Only an open topic has facts to render. */
function openText(
  topic: OwnerAlertTopic,
  signals: NormalisedSignals,
  policy: ResolvedPolicy,
  nowMs: number,
): string {
  const quietFor = (lastMs: number | null): string =>
    roundedDuration((nowMs - (lastMs ?? nowMs)) / MINUTE_MS);
  switch (topic) {
    case 'runs-stopped':
      return runsStoppedText(signals.runsCount, signals.runsOldestMinutes);
    case 'signoff-waiting':
      return signoffWaitingText(
        signals.signoffCount,
        signals.signoffOldestMinutes >= policy.signoffOverdueMinutes,
      );
    case 'release-failed':
      return 'The last two releases failed. The old version is still running.';
    case 'conductor-quiet':
      return `The conductor has been quiet for ${quietFor(signals.conductorLastMs)}.`;
    case 'train-quiet':
      return `The merge train has been quiet for ${quietFor(signals.trainLastMs)}.`;
    case 'agy-quiet':
      return `The agy session has been quiet for ${quietFor(signals.agyLastMs)}.`;
    case 'credit-halted':
      return 'The conductor has stopped starting new work because of the model credit check.';
    case 'credit-low':
      return 'The model credit is low.';
    case 'reviewer-silent':
      return 'A reviewer is not answering.';
    case 'merge-held':
      return mergesHeldText(signals.heldKeys.length);
    case 'source-unreadable':
      return 'I cannot read the list of problems.';
  }
}

/** Reads one topic. On an unreadable tick only a fact that is there counts, never a missing one. */
function readTopic(
  topic: OwnerAlertTopic,
  signals: NormalisedSignals,
  policy: ResolvedPolicy,
  nowMs: number,
  unreadableStreak: number,
): TopicReading {
  const nothing: TopicReading = signals.unreadable ? 'unknown' : 'clear';
  const counted = (count: number, reached: boolean): TopicReading => {
    if (count === 0) return nothing;
    return reached ? 'open' : 'waiting';
  };
  const quiet = (lastMs: number | null, limitMinutes: number): TopicReading =>
    lastMs !== null && nowMs - lastMs >= limitMinutes * MINUTE_MS ? 'open' : nothing;
  switch (topic) {
    case 'runs-stopped':
      return counted(signals.runsCount, signals.runsOldestMinutes >= policy.runsStoppedWaitMinutes);
    case 'signoff-waiting':
      return counted(
        signals.signoffCount,
        signals.signoffOldestMinutes >= policy.signoffWaitMinutes,
      );
    case 'release-failed':
      return counted(signals.releaseConsecutiveFailures ?? 0, (signals.releaseConsecutiveFailures ?? 0) >= 2);
    case 'conductor-quiet':
      if (signals.haltedOnPurpose === true) return 'off';
      if (signals.haltedOnPurpose === null && signals.unreadable) return 'unknown';
      return quiet(signals.conductorLastMs, policy.conductorQuietMinutes);
    case 'train-quiet':
      if (signals.trainStoppedOnPurpose === true) return 'off';
      return quiet(signals.trainLastMs, policy.trainQuietMinutes);
    case 'agy-quiet':
      if (signals.agyExpectedOn === true) return quiet(signals.agyLastMs, policy.agyQuietMinutes);
      return signals.agyExpectedOn === null && signals.unreadable ? 'unknown' : 'off';
    case 'credit-halted':
      return signals.creditHalted ? 'open' : nothing;
    case 'credit-low':
      return signals.creditLow ? 'open' : nothing;
    case 'reviewer-silent':
      return signals.reviewerSilent ? 'open' : nothing;
    case 'merge-held':
      return signals.heldKeys.length > 0 ? 'open' : nothing;
    case 'source-unreadable':
      if (!signals.unreadable) return 'clear';
      return unreadableStreak >= policy.sourceUnreadableTicks ? 'open' : 'waiting';
  }
}

/** The strength of a candidate kind: the strongest kind names the message. */
const KIND_PRIORITY: Readonly<Record<'alert' | 'reminder' | 'solved', number>> = {
  alert: 0,
  reminder: 1,
  solved: 2,
};

/** The fixed line of one candidate: a closed template, never a caller string. */
function candidateLine(candidate: TopicCandidate): string {
  if (candidate.kind === 'solved') return SOLVED_TEXTS[candidate.topic];
  if (candidate.kind === 'reminder') return `Reminder: ${candidate.baseText}`;
  return candidate.baseText;
}

/**
 * The message of one tick: every candidate of the tick is joined into it, so
 * problems that arise together reach the owner as one push at every hour, not
 * only in the morning. The message kind is the strongest kind among the
 * candidates and every candidate keeps its own fixed line.
 */
function buildTopicDeliveries(candidates: readonly TopicCandidate[]): Delivery[] {
  if (candidates.length === 0) return [];
  const ordered = [...candidates].sort(
    (left, right) => KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind],
  );
  return [
    {
      message: {
        kind: ordered[0].kind,
        topics: ordered.map((candidate) => candidate.topic),
        text: ordered.map(candidateLine).join(' '),
      },
      updates: ordered.map((candidate) => ({
        topic: candidate.topic,
        kind: candidate.kind,
      })),
    },
  ];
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
    const nowMs = parseIsoMs(nowIso);
    if (nowMs === null) {
      return { messages: [], nextState: stateInput };
    }
    const policy = resolvePolicy(policyInput);
    if (!policy.enabled) {
      return { messages: [], nextState: stateInput };
    }
    const normalised = normaliseState(stateInput);
    const working = normalised.topics;
    const given = normaliseSignals(signalsInput);
    const signals = {
      ...given,
      unreadable: given.unreadable || lostBasis(given, working),
    };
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
    // A lifted hold is forgotten, so the list never outgrows the open ones; what cannot be read stays as it was.
    let toldHolds: readonly string[] = normalised.toldHolds;
    if (signals.heldKeys.length > 0 || !signals.unreadable) {
      toldHolds = toldHolds.filter((key) => signals.heldKeys.includes(key));
    }

    const candidates: TopicCandidate[] = [];
    let nothingOpen = !signals.unreadable;

    for (const topic of OWNER_ALERT_TOPICS) {
      const entry = working[topic];
      entry.unreadableStreak = signals.unreadable
        ? Math.min(MAX_STREAK, entry.unreadableStreak + 1)
        : 0;
      const reading = readTopic(topic, signals, policy, nowMs, entry.unreadableStreak);
      const lastSentMs = parseIsoMs(entry.lastSentAtIso);
      const sentBefore = (waitMs: number): boolean =>
        lastSentMs === null || nowMs - lastSentMs >= waitMs;

      if (reading !== 'clear' && reading !== 'off') nothingOpen = false;
      // What cannot be read stays as it was, and nothing is said about it: the
      // state holds no facts of an earlier tick that a message could name.
      if (reading !== 'unknown') entry.active = reading === 'open';
      // Switched off on purpose is neither a problem nor solved: close silently.
      if (reading === 'off') entry.announced = false;
      if (reading !== 'clear' || !entry.announced) {
        entry.firstEmptyAtIso = null;
      } else {
        entry.firstEmptyAtIso ??= nowIso;
      }

      if (reading === 'open') {
        // A hold the owner was not told about is told at once, also while a told one is open.
        const untold = topic === 'merge-held' && signals.heldKeys.some((key) => !toldHolds.includes(key));
        const kind = entry.announced && !untold ? 'reminder' : 'alert';
        const due = untold || (sentBefore(joinWindowMs) && (kind === 'alert' || sentBefore(reminderMs)));
        if (due)
          candidates.push({
            topic,
            kind,
            baseText: openText(topic, signals, policy, nowMs),
          });
      } else if (entry.firstEmptyAtIso !== null && sentBefore(joinWindowMs)) {
        const emptySinceMs = parseIsoMs(entry.firstEmptyAtIso) ?? nowMs;
        if (nowMs - emptySinceMs >= solvedClearMs) {
          candidates.push({
            topic,
            kind: 'solved',
            baseText: SOLVED_TEXTS[topic],
          });
        }
      }
    }
    // A closed later topic outside the join window says nothing more: emptied, it leaves the stored file again.
    for (const topic of LATER_OWNER_ALERT_TOPICS) {
      const later = working[topic];
      const sentMs = parseIsoMs(later.lastSentAtIso);
      if (!later.active && !later.announced && sentMs !== null && nowMs - sentMs >= joinWindowMs) {
        later.lastSentAtIso = null;
      }
    }
    // An announced problem is over for the owner only with its solved message.
    const allQuiet =
      nothingOpen &&
      OWNER_ALERT_TOPICS.every(
        (topic) =>
          !working[topic].announced ||
          candidates.some((candidate) => candidate.topic === topic && candidate.kind === 'solved'),
      );

    const deliveries: Delivery[] = [];
    if (!quiet) {
      // Every candidate of this tick is joined into one message: simultaneous
      // problems reach the owner as a single push at any hour of the day.
      deliveries.push(...buildTopicDeliveries(candidates));

      const morningDue =
        local.hour >= policy.morningLineHour && normalised.lastMorningLineDate !== local.date;
      // While anything is open the line stays due: it may only say what is true.
      if (morningDue && allQuiet && signals.activeRunsCount !== null) {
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
        topicState.announced = update.kind !== 'solved';
        topicState.firstEmptyAtIso = null;
        topicState.lastSentAtIso = nowIso;
        if (update.topic === 'merge-held') toldHolds = signals.heldKeys;
      }
      if (delivery.message.kind === 'morning') {
        lastMorningLineDate = local.date;
      }
    }

    return {
      messages,
      nextState: {
        topics: working,
        recentSentAtIsos: recent,
        lastMorningLineDate,
        toldHolds,
      },
    };
  } catch {
    return { messages: [], nextState: stateInput };
  }
}
