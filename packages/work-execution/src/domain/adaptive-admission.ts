/**
 * AA1: pure adaptive lane-admission controller, SHADOW MODE ONLY. Given a
 * policy, the previous controller state and one host-pressure sample, it
 * computes the level (green, amber, red), an AIMD lane allowance and an
 * advisory `wouldAdmit`. Domain-only: no port, no adapter, no clock read, no
 * randomness, no I/O. The state is plain JSON-serialisable data so a later
 * unit can journal it and restore it after a restart; `stepAdmission` never
 * mutates its input and a refused step returns no state, so the caller keeps
 * the old one.
 *
 * `wouldAdmit` and `allowance` are ADVISORY: no code reads them to admit or
 * refuse a run in this part. The existing fixed caps stay authoritative, and
 * `effectiveAdmissionCap` states that explicitly. No returned type carries a
 * kill, stop or cancel action: running lanes are never touched.
 *
 * Unknown is never green: a core signal that is `null` (a failed or missing
 * read) makes that sample amber. It never starts or continues the green
 * window, never lets the allowance grow, never lets the level fall from amber
 * to green, and does not by itself enter red.
 *
 * Hostile input is read through `snapshotPlainData` from `@fleet/shared`, so
 * no getter and no Proxy trap ever runs, and no input value is ever echoed
 * into a refusal. Cost bound: the limits passed to `snapshotPlainData` plus
 * O(metrics) numeric checks, with a fixed metric list.
 */

import { isValidHostName, snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

export type { IsProxy };

export type AdmissionLevel = 'green' | 'amber' | 'red';

/** Closed refusal tokens; a refusal never echoes an input value. */
export type AdmissionRefusalReason =
  | 'invalid-policy'
  | 'invalid-state'
  | 'invalid-signals'
  | 'invalid-host-name'
  | 'invalid-active-runs'
  | 'non-monotonic-timestamp'
  | 'hostile-input';

export interface PsiMetricSample {
  readonly someAvg10: number | null;
  readonly fullAvg10: number | null;
}

export interface AdmissionSignals {
  readonly hostName: string;
  readonly sampledAtMs: number;
  readonly psi: {
    readonly cpu: PsiMetricSample;
    readonly memory: PsiMetricSample;
    readonly io: PsiMetricSample;
  };
  readonly memAvailableBytes: number | null;
  readonly worktreeFreeBytes: number | null;
  readonly rootFreeBytes: number | null;
  readonly btrfsCommitMs: {
    readonly maxMs: number | null;
    readonly lastMs: number | null;
  } | null;
  readonly gateSlotQueueDepth: number | null;
  readonly gateSlotWaitMs: number | null;
  readonly lookAheadGateDemand: number;
  readonly provider429Count: number;
  readonly provider402Count: number;
  readonly remainingCreditUsd: number | null;
  readonly spendBudget: {
    readonly dailyBudgetUsd: number | null;
    readonly dailySpentUsd: number;
  } | null;
}

/** Higher is worse: growthMax <= amberExit < amberEnter < redExit < redEnter. */
export interface UpperBoundThreshold {
  readonly amberEnter: number;
  readonly amberExit: number;
  readonly redEnter: number;
  readonly redExit: number;
  readonly growthMax: number;
}

/** Lower is worse: redEnter < redExit < amberEnter < amberExit <= growthMin. */
export interface LowerBoundThreshold {
  readonly amberEnter: number;
  readonly amberExit: number;
  readonly redEnter: number;
  readonly redExit: number;
  readonly growthMin: number;
}

export interface AdmissionPolicy {
  readonly floor: number;
  readonly ceiling: number;
  readonly sampleIntervalMs: number;
  readonly fastWindowMs: number;
  readonly slowWindowMs: number;
  readonly growthWindowMs: number;
  readonly growthStep: number;
  readonly psiSomeAvg10: UpperBoundThreshold;
  readonly psiFullAvg10: UpperBoundThreshold;
  readonly memAvailableBytes: LowerBoundThreshold;
  readonly worktreeFreeBytes: LowerBoundThreshold;
  readonly rootFreeBytes: LowerBoundThreshold;
  readonly btrfsCommitMs: UpperBoundThreshold;
  readonly gateSlotQueueDepth: UpperBoundThreshold;
  readonly gateSlotWaitMs: UpperBoundThreshold;
  readonly lookAheadGateDemand: UpperBoundThreshold;
  readonly provider429Count: UpperBoundThreshold;
  readonly provider402Count: UpperBoundThreshold;
  readonly remainingCreditUsd: LowerBoundThreshold;
}

const GIB = 1024 * 1024 * 1024;

function freezeUpper(value: UpperBoundThreshold): UpperBoundThreshold {
  return Object.freeze({ ...value });
}

function freezeLower(value: LowerBoundThreshold): LowerBoundThreshold {
  return Object.freeze({ ...value });
}

/**
 * Placeholder defaults; the real values come from the installation policy in
 * a later unit. `floor` 4 and `ceiling` 6 are the small-host figures (the
 * large host runs 14 and 30).
 */
export const DEFAULT_ADMISSION_POLICY: AdmissionPolicy = Object.freeze({
  floor: 4,
  ceiling: 6,
  sampleIntervalMs: 10_000,
  fastWindowMs: 60_000,
  slowWindowMs: 600_000,
  growthWindowMs: 600_000,
  growthStep: 2,
  psiSomeAvg10: freezeUpper({ amberEnter: 20, amberExit: 10, redEnter: 50, redExit: 35, growthMax: 5 }),
  psiFullAvg10: freezeUpper({ amberEnter: 10, amberExit: 5, redEnter: 30, redExit: 20, growthMax: 2 }),
  memAvailableBytes: freezeLower({
    redEnter: 4 * GIB,
    redExit: 6 * GIB,
    amberEnter: 8 * GIB,
    amberExit: 10 * GIB,
    growthMin: 12 * GIB,
  }),
  worktreeFreeBytes: freezeLower({
    redEnter: 20 * GIB,
    redExit: 30 * GIB,
    amberEnter: 40 * GIB,
    amberExit: 50 * GIB,
    growthMin: 60 * GIB,
  }),
  rootFreeBytes: freezeLower({
    redEnter: 2 * GIB,
    redExit: 3 * GIB,
    amberEnter: 5 * GIB,
    amberExit: 8 * GIB,
    growthMin: 10 * GIB,
  }),
  btrfsCommitMs: freezeUpper({ amberEnter: 2000, amberExit: 1000, redEnter: 10_000, redExit: 5000, growthMax: 500 }),
  gateSlotQueueDepth: freezeUpper({ amberEnter: 4, amberExit: 2, redEnter: 12, redExit: 8, growthMax: 1 }),
  gateSlotWaitMs: freezeUpper({
    amberEnter: 60_000,
    amberExit: 30_000,
    redEnter: 300_000,
    redExit: 180_000,
    growthMax: 10_000,
  }),
  lookAheadGateDemand: freezeUpper({ amberEnter: 8, amberExit: 4, redEnter: 24, redExit: 16, growthMax: 2 }),
  provider429Count: freezeUpper({ amberEnter: 3, amberExit: 1, redEnter: 10, redExit: 5, growthMax: 0 }),
  provider402Count: freezeUpper({ amberEnter: 1, amberExit: 0, redEnter: 3, redExit: 2, growthMax: 0 }),
  remainingCreditUsd: freezeLower({ redEnter: 1, redExit: 2, amberEnter: 5, amberExit: 8, growthMin: 10 }),
});

/** Plain, JSON-serialisable controller state. */
export interface AdmissionState {
  readonly level: AdmissionLevel;
  readonly allowance: number;
  readonly greenSinceMs: number | null;
  readonly lastSampledAtMs: number | null;
  readonly fastEwma: Readonly<Record<string, number>> | null;
  readonly slowEwma: Readonly<Record<string, number>> | null;
  readonly unknownSinceMs: Readonly<Record<string, number>> | null;
}

/** Advisory output of one step. There is deliberately no kill/stop/cancel field. */
export interface AdmissionDecision {
  readonly level: AdmissionLevel;
  readonly allowance: number;
  readonly effectiveCeiling: number;
  readonly wouldAdmit: boolean;
  readonly paused: boolean;
  /** True when at least one core signal was unknown in this sample. */
  readonly unknownSignal: boolean;
}

export type AdmissionStepResult =
  | { readonly ok: true; readonly state: AdmissionState; readonly decision: AdmissionDecision }
  | { readonly ok: false; readonly reason: AdmissionRefusalReason };

/** A fixed, small cap on the plain-data a policy, state or sample may carry. */
const LIMITS: PlainDataLimits = {
  maxDepth: 5,
  maxKeys: 32,
  maxArrayLength: 0,
  maxNodes: 256,
  maxStringLength: 128,
};

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

type Rec = Readonly<Record<string, unknown>>;

/** A plain record with exactly `keys`, or null. Cost bound: O(own keys). */
function exactRecord(value: unknown, keys: readonly string[]): Rec | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const own = Object.keys(value);
  if (own.length !== keys.length) {
    return null;
  }
  for (const key of own) {
    if (FORBIDDEN_KEYS.has(key) || !keys.includes(key)) {
      return null;
    }
  }
  return value as Rec;
}

function isNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && !Object.is(value, -0);
}

function isNonNegativeOrNull(value: unknown): value is number | null {
  return value === null || isNonNegative(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

const UPPER_KEYS = ['amberEnter', 'amberExit', 'redEnter', 'redExit', 'growthMax'] as const;
const LOWER_KEYS = ['amberEnter', 'amberExit', 'redEnter', 'redExit', 'growthMin'] as const;

function readUpper(value: unknown): UpperBoundThreshold | null {
  const r = exactRecord(value, UPPER_KEYS);
  if (r === null) {
    return null;
  }
  const { amberEnter, amberExit, redEnter, redExit, growthMax } = r;
  if (![amberEnter, amberExit, redEnter, redExit, growthMax].every(isNonNegative)) {
    return null;
  }
  const t = r as unknown as UpperBoundThreshold;
  return t.growthMax <= t.amberExit && t.amberExit < t.amberEnter && t.amberEnter < t.redExit && t.redExit < t.redEnter
    ? t
    : null;
}

function readLower(value: unknown): LowerBoundThreshold | null {
  const r = exactRecord(value, LOWER_KEYS);
  if (r === null) {
    return null;
  }
  const { amberEnter, amberExit, redEnter, redExit, growthMin } = r;
  if (![amberEnter, amberExit, redEnter, redExit, growthMin].every(isNonNegative)) {
    return null;
  }
  const t = r as unknown as LowerBoundThreshold;
  return t.redEnter < t.redExit && t.redExit < t.amberEnter && t.amberEnter < t.amberExit && t.amberExit <= t.growthMin
    ? t
    : null;
}

const POLICY_KEYS = [
  'floor',
  'ceiling',
  'sampleIntervalMs',
  'fastWindowMs',
  'slowWindowMs',
  'growthWindowMs',
  'growthStep',
  'psiSomeAvg10',
  'psiFullAvg10',
  'memAvailableBytes',
  'worktreeFreeBytes',
  'rootFreeBytes',
  'btrfsCommitMs',
  'gateSlotQueueDepth',
  'gateSlotWaitMs',
  'lookAheadGateDemand',
  'provider429Count',
  'provider402Count',
  'remainingCreditUsd',
] as const;

const UPPER_POLICY_KEYS = [
  'psiSomeAvg10',
  'psiFullAvg10',
  'btrfsCommitMs',
  'gateSlotQueueDepth',
  'gateSlotWaitMs',
  'lookAheadGateDemand',
  'provider429Count',
  'provider402Count',
] as const;

const LOWER_POLICY_KEYS = [
  'memAvailableBytes',
  'worktreeFreeBytes',
  'rootFreeBytes',
  'remainingCreditUsd',
] as const;

type Snap = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

function snap(value: unknown, isProxy: IsProxy): Snap {
  let result;
  try {
    result = snapshotPlainData(value, isProxy, LIMITS);
  } catch {
    return { ok: false };
  }
  return result.ok ? { ok: true, value: result.value } : { ok: false };
}

/** A refusal reason for a failed snapshot: hostile when it was a trap/getter, else the caller's. */
function snapRefusal(value: unknown, isProxy: IsProxy, fallback: AdmissionRefusalReason): AdmissionRefusalReason {
  let result;
  try {
    result = snapshotPlainData(value, isProxy, LIMITS);
  } catch {
    return 'hostile-input';
  }
  if (result.ok) {
    return fallback;
  }
  return result.reason === 'proxy' || result.reason === 'accessor' || result.reason === 'hostile'
    || result.reason === 'detector-threw'
    ? 'hostile-input'
    : fallback;
}

function readPolicy(value: Rec): AdmissionPolicy | null {
  const r = exactRecord(value, POLICY_KEYS);
  if (r === null) {
    return null;
  }
  if (!isPositiveInt(r.floor) || !isPositiveInt(r.ceiling) || r.ceiling < r.floor) {
    return null;
  }
  if (!isPositiveInt(r.growthStep)) {
    return null;
  }
  for (const key of ['sampleIntervalMs', 'fastWindowMs', 'slowWindowMs', 'growthWindowMs'] as const) {
    const v = r[key];
    if (!isNonNegative(v) || v <= 0) {
      return null;
    }
  }
  for (const key of UPPER_POLICY_KEYS) {
    if (readUpper(r[key]) === null) {
      return null;
    }
  }
  for (const key of LOWER_POLICY_KEYS) {
    if (readLower(r[key]) === null) {
      return null;
    }
  }
  return r as unknown as AdmissionPolicy;
}

const PSI_KEYS = ['someAvg10', 'fullAvg10'] as const;
const SIGNAL_KEYS = [
  'hostName',
  'sampledAtMs',
  'psi',
  'memAvailableBytes',
  'worktreeFreeBytes',
  'rootFreeBytes',
  'btrfsCommitMs',
  'gateSlotQueueDepth',
  'gateSlotWaitMs',
  'lookAheadGateDemand',
  'provider429Count',
  'provider402Count',
  'remainingCreditUsd',
  'spendBudget',
] as const;

type SignalsRead =
  | { readonly ok: true; readonly signals: AdmissionSignals }
  | { readonly ok: false; readonly reason: AdmissionRefusalReason };

function readPsi(value: unknown): PsiMetricSample | null {
  const r = exactRecord(value, PSI_KEYS);
  if (r === null || !isNonNegativeOrNull(r.someAvg10) || !isNonNegativeOrNull(r.fullAvg10)) {
    return null;
  }
  return r as unknown as PsiMetricSample;
}

function readSignals(value: unknown): SignalsRead {
  const r = exactRecord(value, SIGNAL_KEYS);
  if (r === null) {
    return { ok: false, reason: 'invalid-signals' };
  }
  if (typeof r.hostName !== 'string' || !isValidHostName(r.hostName)) {
    return { ok: false, reason: 'invalid-host-name' };
  }
  const psi = exactRecord(r.psi, ['cpu', 'memory', 'io']);
  if (psi === null || readPsi(psi.cpu) === null || readPsi(psi.memory) === null || readPsi(psi.io) === null) {
    return { ok: false, reason: 'invalid-signals' };
  }
  if (!isNonNegative(r.sampledAtMs)) {
    return { ok: false, reason: 'invalid-signals' };
  }
  for (const key of [
    'memAvailableBytes',
    'worktreeFreeBytes',
    'rootFreeBytes',
    'gateSlotQueueDepth',
    'gateSlotWaitMs',
    'remainingCreditUsd',
  ] as const) {
    if (!isNonNegativeOrNull(r[key])) {
      return { ok: false, reason: 'invalid-signals' };
    }
  }
  for (const key of ['lookAheadGateDemand', 'provider429Count', 'provider402Count'] as const) {
    if (!isNonNegative(r[key])) {
      return { ok: false, reason: 'invalid-signals' };
    }
  }
  if (r.btrfsCommitMs !== null) {
    const b = exactRecord(r.btrfsCommitMs, ['maxMs', 'lastMs']);
    if (b === null || !isNonNegativeOrNull(b.maxMs) || !isNonNegativeOrNull(b.lastMs)) {
      return { ok: false, reason: 'invalid-signals' };
    }
  }
  if (r.spendBudget !== null) {
    const s = exactRecord(r.spendBudget, ['dailyBudgetUsd', 'dailySpentUsd']);
    if (s === null || !isNonNegativeOrNull(s.dailyBudgetUsd) || !isNonNegative(s.dailySpentUsd)) {
      return { ok: false, reason: 'invalid-signals' };
    }
  }
  return { ok: true, signals: r as unknown as AdmissionSignals };
}

const STATE_KEYS = ['level', 'allowance', 'greenSinceMs', 'lastSampledAtMs', 'fastEwma', 'slowEwma', 'unknownSinceMs'] as const;

function readEwma(value: unknown): Readonly<Record<string, number>> | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, number> = {};
  for (const key of Object.keys(value)) {
    const v = (value as Rec)[key];
    if (FORBIDDEN_KEYS.has(key) || !METRIC_NAMES.includes(key) || !isNonNegative(v)) {
      return undefined;
    }
    out[key] = v;
  }
  return out;
}

function readState(value: Rec, policy: AdmissionPolicy): AdmissionState | null {
  const r = exactRecord(value, STATE_KEYS);
  if (r === null) {
    return null;
  }
  if (r.level !== 'green' && r.level !== 'amber' && r.level !== 'red') {
    return null;
  }
  if (!isPositiveInt(r.allowance) || r.allowance < policy.floor || r.allowance > policy.ceiling) {
    return null;
  }
  if (!isNonNegativeOrNull(r.greenSinceMs) || !isNonNegativeOrNull(r.lastSampledAtMs)) {
    return null;
  }
  const fast = readEwma(r.fastEwma);
  const slow = readEwma(r.slowEwma);
  const unknownSince = readEwma(r.unknownSinceMs);
  if (fast === undefined || slow === undefined || unknownSince === undefined) {
    return null;
  }
  return { ...(r as unknown as AdmissionState), fastEwma: fast, slowEwma: slow, unknownSinceMs: unknownSince };
}

/** The fixed metric names; the order is the evaluation order. */
const METRIC_NAMES: readonly string[] = [
  'psi.cpu.some',
  'psi.cpu.full',
  'psi.memory.some',
  'psi.memory.full',
  'psi.io.some',
  'psi.io.full',
  'memAvailableBytes',
  'worktreeFreeBytes',
  'rootFreeBytes',
  'btrfsCommitMs',
  'gateSlotQueueDepth',
  'gateSlotWaitMs',
  'lookAheadGateDemand',
  'provider429Count',
  'provider402Count',
  'remainingCreditUsd',
];

interface Metric {
  readonly name: string;
  readonly value: number | null;
  /** A core metric: null means unknown, which holds the sample at amber. */
  readonly core: boolean;
  readonly upper: UpperBoundThreshold | null;
  readonly lower: LowerBoundThreshold | null;
}

function metricsOf(policy: AdmissionPolicy, s: AdmissionSignals): readonly Metric[] {
  const up = (name: string, value: number | null, core: boolean, t: UpperBoundThreshold): Metric => ({
    name,
    value,
    core,
    upper: t,
    lower: null,
  });
  const low = (name: string, value: number | null, core: boolean, t: LowerBoundThreshold): Metric => ({
    name,
    value,
    core,
    upper: null,
    lower: t,
  });
  // `lastMs`, never the since-mount `maxMs`: one slow commit would latch red forever.
  const btrfs = s.btrfsCommitMs === null ? null : (s.btrfsCommitMs.lastMs ?? null);
  return [
    // The kernel may not report cpu `full` at all, so its absence is not unknown.
    up('psi.cpu.some', s.psi.cpu.someAvg10, true, policy.psiSomeAvg10),
    up('psi.cpu.full', s.psi.cpu.fullAvg10, false, policy.psiFullAvg10),
    up('psi.memory.some', s.psi.memory.someAvg10, true, policy.psiSomeAvg10),
    up('psi.memory.full', s.psi.memory.fullAvg10, true, policy.psiFullAvg10),
    up('psi.io.some', s.psi.io.someAvg10, true, policy.psiSomeAvg10),
    up('psi.io.full', s.psi.io.fullAvg10, true, policy.psiFullAvg10),
    low('memAvailableBytes', s.memAvailableBytes, true, policy.memAvailableBytes),
    low('worktreeFreeBytes', s.worktreeFreeBytes, true, policy.worktreeFreeBytes),
    low('rootFreeBytes', s.rootFreeBytes, true, policy.rootFreeBytes),
    up('btrfsCommitMs', btrfs, false, policy.btrfsCommitMs),
    up('gateSlotQueueDepth', s.gateSlotQueueDepth, true, policy.gateSlotQueueDepth),
    up('gateSlotWaitMs', s.gateSlotWaitMs, true, policy.gateSlotWaitMs),
    up('lookAheadGateDemand', s.lookAheadGateDemand, false, policy.lookAheadGateDemand),
    up('provider429Count', s.provider429Count, false, policy.provider429Count),
    up('provider402Count', s.provider402Count, false, policy.provider402Count),
    low('remainingCreditUsd', s.remainingCreditUsd, false, policy.remainingCreditUsd),
  ];
}

const RANK: Readonly<Record<AdmissionLevel, number>> = { green: 0, amber: 1, red: 2 };

/** Level of one metric value with hysteresis relative to the previous overall level. */
function metricLevel(m: Metric, fast: number, prev: AdmissionLevel): AdmissionLevel {
  if (m.upper !== null) {
    const t = m.upper;
    if (fast >= t.redEnter || (prev === 'red' && fast > t.redExit)) {
      return 'red';
    }
    if (fast >= t.amberEnter || (prev !== 'green' && fast > t.amberExit)) {
      return 'amber';
    }
    return 'green';
  }
  const t = m.lower as LowerBoundThreshold;
  if (fast <= t.redEnter || (prev === 'red' && fast < t.redExit)) {
    return 'red';
  }
  if (fast <= t.amberEnter || (prev !== 'green' && fast < t.amberExit)) {
    return 'amber';
  }
  return 'green';
}

/** Whether the value and its slow EWMA both sit inside the growth threshold. */
function growthOk(m: Metric, value: number, slow: number): boolean {
  if (m.upper !== null) {
    return value <= m.upper.growthMax && slow <= m.upper.growthMax;
  }
  const t = m.lower as LowerBoundThreshold;
  return value >= t.growthMin && slow >= t.growthMin;
}

function ewmaStep(prev: number | undefined, sample: number, dtMs: number, windowMs: number): number {
  if (prev === undefined) {
    return sample;
  }
  const alpha = 1 - Math.exp(-dtMs / windowMs);
  return alpha * sample + (1 - alpha) * prev;
}

/** The state before any sample: green, at the floor, no history. */
export function initialAdmissionState(policy: AdmissionPolicy): AdmissionState {
  return {
    level: 'green',
    allowance: Math.min(policy.ceiling, policy.floor),
    greenSinceMs: null,
    lastSampledAtMs: null,
    fastEwma: null,
    slowEwma: null,
    unknownSinceMs: null,
  };
}

/** Shadow mode: the fixed cap is the effective admission cap, whatever the samples say. */
export function effectiveAdmissionCap(fixedCap: number, _decision?: AdmissionDecision | null): number {
  return fixedCap;
}

/**
 * One controller step. Pure: `state` is never mutated and a refusal returns
 * no state. `policy`, `state` and `signals` are untrusted `unknown`.
 */
export function stepAdmission(
  policy: unknown,
  state: unknown,
  signals: unknown,
  activeRuns: unknown,
  isProxy: IsProxy,
): AdmissionStepResult {
  const policySnap = snap(policy, isProxy);
  if (!policySnap.ok) {
    return { ok: false, reason: snapRefusal(policy, isProxy, 'invalid-policy') };
  }
  const pol = policySnap.value === null || typeof policySnap.value !== 'object'
    ? null
    : readPolicy(policySnap.value as Rec);
  if (pol === null) {
    return { ok: false, reason: 'invalid-policy' };
  }
  const stateSnap = snap(state, isProxy);
  if (!stateSnap.ok) {
    return { ok: false, reason: snapRefusal(state, isProxy, 'invalid-state') };
  }
  const prev = stateSnap.value === null || typeof stateSnap.value !== 'object'
    ? null
    : readState(stateSnap.value as Rec, pol);
  if (prev === null) {
    return { ok: false, reason: 'invalid-state' };
  }
  const signalSnap = snap(signals, isProxy);
  if (!signalSnap.ok) {
    return { ok: false, reason: snapRefusal(signals, isProxy, 'invalid-signals') };
  }
  const read = readSignals(signalSnap.value);
  if (!read.ok) {
    return { ok: false, reason: read.reason };
  }
  if (typeof activeRuns !== 'number' || !Number.isSafeInteger(activeRuns) || activeRuns < 0) {
    return { ok: false, reason: 'invalid-active-runs' };
  }
  const s = read.signals;
  if (prev.lastSampledAtMs !== null && s.sampledAtMs < prev.lastSampledAtMs) {
    return { ok: false, reason: 'non-monotonic-timestamp' };
  }

  const dtMs = prev.lastSampledAtMs === null ? 0 : s.sampledAtMs - prev.lastSampledAtMs;
  const fastEwma: Record<string, number> = { ...(prev.fastEwma ?? {}) };
  const slowEwma: Record<string, number> = { ...(prev.slowEwma ?? {}) };
  const unknownSinceMs: Record<string, number> = { ...(prev.unknownSinceMs ?? {}) };
  let worst: AdmissionLevel = 'green';
  let unknownSignal = false;
  let nonCoreHoldRed = false;
  let growthClear = true;
  // A sampling gap restarts the green window, so one green sample after a
  // gap can never complete a growth window by itself.
  const gap = prev.lastSampledAtMs !== null && dtMs > 3 * pol.sampleIntervalMs;

  for (const m of metricsOf(pol, s)) {
    if (m.value === null) {
      if (m.core) {
        unknownSignal = true;
      } else if (prev.fastEwma?.[m.name] !== undefined) {
        const since = unknownSinceMs[m.name] ?? s.sampledAtMs;
        unknownSinceMs[m.name] = since;
        if (s.sampledAtMs - since < pol.slowWindowMs) {
          nonCoreHoldRed = true;
        } else {
          delete fastEwma[m.name];
          delete slowEwma[m.name];
          delete unknownSinceMs[m.name];
        }
      }
      continue;
    }
    delete unknownSinceMs[m.name];
    const fast = ewmaStep(fastEwma[m.name], m.value, dtMs, pol.fastWindowMs);
    const slow = ewmaStep(slowEwma[m.name], m.value, dtMs, pol.slowWindowMs);
    fastEwma[m.name] = fast;
    slowEwma[m.name] = slow;
    // The fast signal is the worse of the raw value and its fast EWMA, so a
    // spike enters in one sample and clearing needs both to be below exit.
    const effective = m.upper !== null ? Math.max(m.value, fast) : Math.min(m.value, fast);
    const level = metricLevel(m, effective, prev.level);
    if (RANK[level] > RANK[worst]) {
      worst = level;
    }
    if (!growthOk(m, m.value, slow)) {
      growthClear = false;
    }
  }

  // Unknown is amber: never green, and not red by itself.
  let level: AdmissionLevel = worst;
  if (unknownSignal && level === 'green') {
    level = 'amber';
  }
  // A red level never clears on missing data: a metric that turned unknown
  // holds red until known samples clear it.
  if ((unknownSignal || nonCoreHoldRed) && prev.level === 'red') {
    level = 'red';
  }

  let effectiveCeiling = pol.ceiling;
  if (s.spendBudget !== null && s.spendBudget.dailyBudgetUsd !== null) {
    const budget = s.spendBudget.dailyBudgetUsd;
    const ratio = budget <= 0 ? 1 : Math.min(1, Math.max(0, s.spendBudget.dailySpentUsd / budget));
    effectiveCeiling = Math.max(pol.floor, Math.floor(pol.ceiling * (1 - ratio)));
  }

  let allowance = prev.allowance;
  if (level === 'red' && prev.level !== 'red') {
    allowance = Math.max(pol.floor, Math.floor(allowance / 2));
  }
  let greenSinceMs = gap ? null : prev.greenSinceMs;
  if (level === 'green') {
    if (greenSinceMs === null) {
      greenSinceMs = s.sampledAtMs;
    } else if (s.sampledAtMs - greenSinceMs >= pol.growthWindowMs && growthClear) {
      allowance += pol.growthStep;
      greenSinceMs = s.sampledAtMs;
    }
  } else {
    greenSinceMs = null;
  }
  allowance = Math.min(effectiveCeiling, Math.max(pol.floor, allowance));

  const paused = level === 'red';
  const decision: AdmissionDecision = {
    level,
    allowance,
    effectiveCeiling,
    wouldAdmit: level === 'green' && activeRuns < allowance,
    paused,
    unknownSignal,
  };
  return {
    ok: true,
    state: {
      level,
      allowance,
      greenSinceMs,
      lastSampledAtMs: s.sampledAtMs,
      fastEwma,
      slowEwma,
      unknownSinceMs,
    },
    decision,
  };
}
