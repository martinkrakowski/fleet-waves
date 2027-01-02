/**
 * `fleet-v2 alerts <tick|status|test>`: the operator boundary for owner-alert
 * delivery. The group composes only the alert state store, the attention item
 * store, the read-only liveness readers, the ntfy delivery adapter and the
 * delivery use case; it never composes the CLI runtime or takes the conductor
 * driver lock.
 *
 * What a tick watches beside the attention items: the conductor's passes and
 * halt marker always; the merge train with `FLEET_TRAIN_STATE`; the release job
 * with `FLEET_ALERTS_RELEASE_RESULT_FILE`; the orchestrator with
 * `FLEET_ALERTS_AGY_EXPECTED_ON=1` and `FLEET_ALERTS_AGY_ACTIVITY_PATH`. An
 * unset source is not watched, and `status` says which ones are. The conductor's own credit halt is reported as
 * a problem of its own with `FLEET_CREDIT_WARN_USD`, the setting that also gives the conductor its warning level.
 *
 * Exit codes: 0 completed or disabled, 1 refused or unreadable, 2 usage error.
 * No endpoint, token path, token value or free-form stored text is ever printed.
 */

import { createHash } from 'node:crypto';
import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';
import { loadInstallation, resolveAlertsPolicy, type LoadResult } from '@fleet/installation';
import {
  AttentionItemRepositoryAdapter,
  ClearAttentionItemUseCase,
  OWNER_ALERT_TOPICS,
  OWNER_NOTIFICATION_DELIVERY_FAILURE_CODES,
  OwnerAlertStateFileAdapter,
  RecordAttentionItemUseCase,
  SendOwnerAlertsUseCase,
  attentionItemKey,
  isStrictIsoInstant,
  type AttentionItemRepositoryPort,
  type OwnerAlertAttention,
  type OwnerAlertSignalPort,
  type OwnerAlertSignalReadResult,
  type OwnerAlertSignals,
  type OwnerNotificationDeliveryPort,
} from '@fleet/operator-coordination';
import { OWNER_ALERT_NTFY_PUBLISHER, OwnerAlertNtfyAdapter } from '@fleet/work-execution';

import { readOwnerAlertLivenessSignals } from './alerts-liveness.js';
import type { CliIo } from './index.js';
import { newUlid } from './ulid.js';

export const ALERTS_HELP = `Usage: fleet-v2 alerts <tick|status|test> [--json] (state: --state-dir <dir> or FLEET_STATE_DIR)
  alerts tick [--json]    run one delivery tick (requires a durable state dir; sends only when policy.alerts.enabled is true)
  alerts status [--json]  read the delivery state and configuration booleans (read-only)
  alerts test [--json]    send one fixed bland test message through the configured ntfy channel
Exit codes: 0 completed or disabled, 1 refused or unreadable, 2 usage error.`;

const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];
const SUBCOMMANDS: readonly string[] = ['tick', 'status', 'test'];
const MAX_OPEN_ATTENTION_ITEMS = 2_000;
const UNREADABLE: OwnerAlertSignalReadResult = {
  outcome: 'unreadable', unreadableSources: ['attention-items'],
};
const PARK_KIND = 'conductor-park';
const STALL_KIND = 'conductor-stall';
const PREMERGE_WAIT_KIND = 'conductor-premerge-wait';
const CREDIT_LOW_KINDS: ReadonlySet<string> = new Set(['invariant-doctor-inv4', 'credit-warning-low']);
const CREDIT_HALT_KINDS: ReadonlySet<string> = new Set(['credit-floor-halted', 'credit-floor-config-invalid']);
const REVIEWER_SILENT_KIND = 'invariant-doctor-inv25';
/** Raised by the merge notices for an entry that waits for a person. */
const MERGE_HELD_KIND = 'merge-held';
const FAILURE_KIND = 'alert-delivery-failing';
const DEFAULT_PROJECT_ID = 'fleet-v2';
const ATTENTION_ACTOR = 'owner-alerts';
const FAILURE_CODE_PATTERN = /^[a-z][a-z-]{0,63}$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface AlertsCliOptions {
  /** The selected state directory; required for `tick` and `status`. */
  readonly stateDir?: string;
  /** The environment the ntfy and project settings are read from; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The clock used for the tick instant and attention timestamps. */
  readonly now?: () => string;
  /** Replaces the installation loader (tests only). */
  readonly loadInstallation?: () => LoadResult;
  /** Replaces the attention item store (tests only). */
  readonly attentionItemRepo?: AttentionItemRepositoryPort;
  /** Replaces the ntfy delivery port (tests only). */
  readonly delivery?: OwnerNotificationDeliveryPort;
  /** Replaces the liveness reader (tests only). */
  readonly readLiveness?: typeof readOwnerAlertLivenessSignals;
  /** Replaces the proxy detector used by the shared snapshot kernel. */
  readonly isProxy?: IsProxy;
}

interface OpenRow {
  readonly kind: string;
  readonly subjectKind: string;
  readonly subjectRef: string;
  readonly firstMs: number;
  readonly lastMs: number;
  /** Names this raise of this item: the same item raised again has another key. */
  readonly raiseKey: string;
}

interface NtfyConfig {
  readonly endpoint: string;
  readonly tokenFile: string;
}

/** True for the alerts help positions; never composes a store or loads an installation. */
export function alertsHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return false;
    if (HELP_TOKENS.includes(argv[0]) && argv.length === 1) return true;
    return SUBCOMMANDS.includes(argv[0]) && argv.length === 2 && (argv[1] === '--help' || argv[1] === '-h');
  } catch {
    return false;
  }
}

function usage(io: CliIo): number {
  io.stderr(`Invalid alerts arguments\n${ALERTS_HELP}\n`);
  return 2;
}

function envValue(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readNtfy(env: Readonly<Record<string, string | undefined>>): NtfyConfig | undefined {
  const endpoint = envValue(env, 'FLEET_ALERTS_NTFY_ENDPOINT');
  const tokenFile = envValue(env, 'FLEET_ALERTS_NTFY_TOKEN_FILE');
  return endpoint === undefined || tokenFile === undefined ? undefined : { endpoint, tokenFile };
}

function projectIdOf(env: Readonly<Record<string, string | undefined>>): string {
  const configured = envValue(env, 'FLEET_DOCTOR_PROJECT_ID');
  return configured !== undefined && PROJECT_ID_PATTERN.test(configured) ? configured : DEFAULT_PROJECT_ID;
}

/** The alerts policy, or null when the installation file is invalid: a broken file is never read as "switched off". */
function resolvedAlertsPolicy(options: AlertsCliOptions): ReturnType<typeof resolveAlertsPolicy> | null {
  try {
    const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
    if (loaded.status === 'invalid') return null;
    return resolveAlertsPolicy((loaded.installation as { policy?: unknown }).policy);
  } catch {
    return null;
  }
}

function print(io: CliIo, json: boolean, result: Record<string, unknown>, text: string): void {
  io.stdout(json ? `${JSON.stringify(result)}\n` : text);
}

function refusal(io: CliIo, json: boolean, reason: string): number {
  print(io, json, { outcome: 'refused', reason }, `refused ${reason}\n`);
  return 1;
}

/** The one open attention item row this reader uses, or null when it is malformed. */
function parseOpenRow(raw: unknown): OpenRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const item = (raw as { item?: unknown }).item;
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  const subject = record.subject;
  if (typeof subject !== 'object' || subject === null || Array.isArray(subject)) return null;
  const sub = subject as Record<string, unknown>;
  if (typeof record.kind !== 'string' || typeof sub.kind !== 'string' || typeof sub.ref !== 'string') return null;
  if (typeof record.itemId !== 'string' || !Number.isSafeInteger(record.raisedCount)) return null;
  if (!isStrictIsoInstant(record.firstRaisedAtIso) || !isStrictIsoInstant(record.lastRaisedAtIso)) return null;
  return {
    kind: record.kind,
    subjectKind: sub.kind,
    subjectRef: sub.ref,
    firstMs: Date.parse(record.firstRaisedAtIso),
    lastMs: Date.parse(record.lastRaisedAtIso),
    raiseKey: createHash('sha256').update(`${record.itemId} ${record.raisedCount}`).digest('hex').slice(0, 16),
  };
}

function ageMinutesAt(ms: number, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - ms) / 60_000));
}

/** Fold the closed set of open rows into the owner-alert signals, with one age per stopped run. */
function signalsOf(rows: readonly OpenRow[], nowMs: number, watchCreditHalt: boolean): OwnerAlertSignals {
  const parkAges = new Map<string, number>();
  const stallAges = new Map<string, number>();
  let signoffCount = 0;
  let signoffOldest = 0;
  const creditLow = rows.some((row) => CREDIT_LOW_KINDS.has(row.kind));
  const creditHalted = watchCreditHalt && rows.some((row) => CREDIT_HALT_KINDS.has(row.kind));
  let reviewerSilent = false;
  const heldKeys: string[] = [];
  for (const row of rows) {
    if (row.kind === PARK_KIND && row.subjectKind === 'run') {
      parkAges.set(row.subjectRef, ageMinutesAt(row.lastMs, nowMs));
    } else if (row.kind === STALL_KIND && row.subjectKind === 'run') {
      stallAges.set(row.subjectRef, ageMinutesAt(row.firstMs, nowMs));
    } else if (row.kind === PREMERGE_WAIT_KIND) {
      signoffCount += 1;
      signoffOldest = Math.max(signoffOldest, ageMinutesAt(row.lastMs, nowMs));
    } else if (row.kind === REVIEWER_SILENT_KIND) {
      reviewerSilent = true;
    } else if (row.kind === MERGE_HELD_KIND && row.subjectKind === 'pr') {
      heldKeys.push(row.raiseKey);
    }
  }
  const runsStopped = runAgesOf(parkAges, stallAges);
  const signals: { -readonly [K in keyof OwnerAlertSignals]?: OwnerAlertSignals[K] } = {};
  if (runsStopped !== undefined) signals.runsStopped = runsStopped;
  if (signoffCount > 0) signals.signoffWaiting = { count: signoffCount, oldestAgeMinutes: signoffOldest };
  if (creditLow) signals.creditLow = true;
  if (creditHalted) signals.creditHalted = true;
  if (reviewerSilent) signals.reviewerSilent = true;
  if (heldKeys.length > 0) signals.mergesHeld = heldKeys;
  return signals;
}

/**
 * A park and a stall of one run count once: a parked run ages from its last
 * park, and a run with only a stall ages from that stall's first raise.
 */
function runAgesOf(parks: ReadonlyMap<string, number>, stalls: Map<string, number>):
  { readonly count: number; readonly oldestAgeMinutes: number } | undefined {
  let count = 0;
  let oldest = 0;
  for (const [ref, age] of parks) {
    count += 1;
    oldest = Math.max(oldest, age);
    stalls.delete(ref);
  }
  for (const age of stalls.values()) {
    count += 1;
    oldest = Math.max(oldest, age);
  }
  return count === 0 ? undefined : { count, oldestAgeMinutes: oldest };
}

/** The attention-item signal reader: an unreadable or oversized store is never clear. */
export function attentionSignalReader(repo: AttentionItemRepositoryPort, watchCreditHalt = false): OwnerAlertSignalPort {
  return {
    async readSignals(nowIso: string): Promise<OwnerAlertSignalReadResult> {
      try {
        if (!isStrictIsoInstant(nowIso)) return UNREADABLE;
        const rows = await repo.list({ state: 'open' });
        if (!Array.isArray(rows) || rows.length > MAX_OPEN_ATTENTION_ITEMS) return UNREADABLE;
        const parsed: OpenRow[] = [];
        for (const row of rows) {
          const entry = parseOpenRow(row);
          if (entry === null) return UNREADABLE;
          parsed.push(entry);
        }
        return { outcome: 'ok', signals: signalsOf(parsed, Date.parse(nowIso), watchCreditHalt) };
      } catch {
        return UNREADABLE;
      }
    },
  };
}

/** The liveness sources the environment names; an absent setting leaves its source unwatched. */
function livenessSettings(env: Readonly<Record<string, string | undefined>>) {
  const trainStateDir = envValue(env, 'FLEET_TRAIN_STATE')?.trim();
  const releaseResultFile = envValue(env, 'FLEET_ALERTS_RELEASE_RESULT_FILE')?.trim();
  const agyActivityPath = envValue(env, 'FLEET_ALERTS_AGY_ACTIVITY_PATH')?.trim();
  const agyExpectedOn = envValue(env, 'FLEET_ALERTS_AGY_EXPECTED_ON')?.trim();
  return {
    ...(trainStateDir === undefined ? {} : { trainStateDir }),
    ...(releaseResultFile === undefined ? {} : { releaseResultFile }),
    ...(agyActivityPath === undefined ? {} : { agyActivityPath }),
    ...(agyExpectedOn === undefined ? {} : { agyExpectedOn }),
  };
}

/**
 * The attention items and the liveness sources as one answer. One side that cannot be read is named and never
 * hides what the other side found.
 */
export function combinedSignalReader(
  attention: OwnerAlertSignalPort,
  liveness: (nowIso: string) => Promise<OwnerAlertSignals>,
): OwnerAlertSignalPort {
  return {
    async readSignals(nowIso: string): Promise<OwnerAlertSignalReadResult> {
      const [items, live] = await Promise.all([
        attention.readSignals(nowIso),
        liveness(nowIso).catch((): OwnerAlertSignals => ({ unreadableSources: ['liveness'] })),
      ]);
      const itemSignals = items.outcome === 'ok' ? items.signals : {};
      const unreadableSources = [
        ...(items.outcome === 'ok' ? items.signals.unreadableSources ?? [] : items.unreadableSources),
        ...(live.unreadableSources ?? []),
      ];
      return {
        outcome: 'ok',
        signals: { ...live, ...itemSignals, ...(unreadableSources.length === 0 ? {} : { unreadableSources }) },
      };
    },
  };
}

/** Raise and clear the one closed delivery-failure attention item through the typed use cases. */
function ownerAlertAttention(
  repo: AttentionItemRepositoryPort,
  clock: () => string,
): OwnerAlertAttention {
  const recordAttention = new RecordAttentionItemUseCase({
    itemRepo: repo,
    clock: { nowIso: clock },
    ids: { newItemId: () => `att-${newUlid()}` },
  });
  const clearAttention = new ClearAttentionItemUseCase({ itemRepo: repo, clock: { nowIso: clock } });
  return {
    async raiseFailure(id, failureCode, consecutiveFailures) {
      if (!FAILURE_CODE_PATTERN.test(failureCode) || !Number.isSafeInteger(consecutiveFailures) ||
          consecutiveFailures < 1) {
        throw new Error('invalid failure input');
      }
      const answer = await recordAttention.recordAttentionItem({
        projectId: id,
        kind: FAILURE_KIND,
        subject: { kind: 'project', ref: id },
        workOrderId: null,
        summary: `Owner alert delivery has failed ${consecutiveFailures} consecutive times (${failureCode}).`,
      }, ATTENTION_ACTOR);
      if (answer.outcome === 'refused') throw new Error('attention refused');
    },
    async clearFailure(id) {
      const existing = await repo.findByKey(attentionItemKey(id, { kind: 'project', ref: id }, FAILURE_KIND));
      if (existing === null || existing.item.state !== 'open') return;
      const answer = await clearAttention.clearAttentionItem({
        action: 'resolve', projectId: id, kind: FAILURE_KIND,
        subject: { kind: 'project', ref: id }, reason: 'resolved',
      }, 'machine', ATTENTION_ACTOR);
      if (answer.outcome === 'refused') throw new Error('clear refused');
    },
  };
}

function composeDelivery(ntfy: NtfyConfig, options: AlertsCliOptions): OwnerNotificationDeliveryPort {
  return options.delivery ?? new OwnerAlertNtfyAdapter({
    endpoint: ntfy.endpoint,
    tokenFile: ntfy.tokenFile,
    publisherId: OWNER_ALERT_NTFY_PUBLISHER,
    isProxy: options.isProxy ?? types.isProxy,
  });
}

async function tickCommand(io: CliIo, json: boolean, options: AlertsCliOptions): Promise<number> {
  const { stateDir, env = process.env } = options;
  if (stateDir === undefined) return refusal(io, json, 'state-dir-missing');
  const policy = resolvedAlertsPolicy(options);
  if (policy === null) return refusal(io, json, 'installation-invalid');
  if (policy.enabled !== true) {
    print(io, json, { outcome: 'disabled' }, 'disabled\n');
    return 0;
  }
  const ntfy = readNtfy(env);
  if (ntfy === undefined) return refusal(io, json, 'alerts-ntfy-unconfigured');
  const nowIso = (options.now ?? (() => new Date().toISOString()))();
  const stateStore = new OwnerAlertStateFileAdapter({ stateDir });
  const itemRepo = options.attentionItemRepo ?? new AttentionItemRepositoryAdapter({ stateDir });
  const projectId = projectIdOf(env);
  const useCase = new SendOwnerAlertsUseCase({
    stateStore,
    signalReader: combinedSignalReader(attentionSignalReader(itemRepo, envValue(env, 'FLEET_CREDIT_WARN_USD') !== undefined), (atIso) =>
      (options.readLiveness ?? readOwnerAlertLivenessSignals)({ stateDir, nowIso: atIso, ...livenessSettings(env) })),
    delivery: composeDelivery(ntfy, options),
    newClaimId: newUlid,
    attention: ownerAlertAttention(itemRepo, () => nowIso),
  });
  const outcome = await useCase.execute({ nowIso, policy, projectId });
  const stored = await stateStore.read();
  if (stored.outcome !== 'ok') return refusal(io, json, 'state-unreadable');
  const failures = stored.state.consecutiveSendFailures;
  const result: Record<string, unknown> = { ...outcome, consecutiveSendFailures: failures };
  const reason = outcome.outcome === 'refused' ? ` ${outcome.reason}` : '';
  print(io, json, result, `tick ${outcome.outcome}${reason} consecutive-send-failures=${failures}\n`);
  return outcome.outcome === 'refused' || failures >= 3 ? 1 : 0;
}

async function statusCommand(io: CliIo, json: boolean, options: AlertsCliOptions): Promise<number> {
  const { stateDir, env = process.env } = options;
  if (stateDir === undefined) return refusal(io, json, 'state-dir-missing');
  const read = await new OwnerAlertStateFileAdapter({ stateDir, readOnly: true }).read();
  if (read.outcome !== 'ok') return refusal(io, json, 'state-unreadable');
  const state = read.state;
  const endpointConfigured = envValue(env, 'FLEET_ALERTS_NTFY_ENDPOINT') !== undefined;
  const tokenFileConfigured = envValue(env, 'FLEET_ALERTS_NTFY_TOKEN_FILE') !== undefined;
  const ntfyConfigured = endpointConfigured && tokenFileConfigured;
  const policy = resolvedAlertsPolicy(options);
  const alertsEnabled = policy?.enabled ?? null;
  const liveness = livenessSettings(env);
  const watched = {
    train: liveness.trainStateDir !== undefined,
    release: liveness.releaseResultFile !== undefined,
    agy: liveness.agyExpectedOn === '1',
  };
  const activeTopics = OWNER_ALERT_TOPICS.filter((topic) => state.planState.topics[topic].active);
  const result = {
    outcome: policy === null ? 'refused' : 'ok',
    ...(policy === null ? { reason: 'installation-invalid' } : {}),
    alertsEnabled,
    ntfyEndpointConfigured: endpointConfigured,
    ntfyTokenFileConfigured: tokenFileConfigured,
    ntfyConfigured,
    consecutiveSendFailures: state.consecutiveSendFailures,
    lastFailureCode: state.lastFailureCode,
    watched,
    activeTopics,
  };
  const text = [
    `alerts enabled=${alertsEnabled === null ? 'unknown' : String(alertsEnabled)} ntfy-configured=${String(ntfyConfigured)}`,
    `consecutive-send-failures=${state.consecutiveSendFailures}`,
    `last-failure-code=${state.lastFailureCode ?? 'none'}`,
    `watched-train=${String(watched.train)} watched-release=${String(watched.release)} watched-agy=${String(watched.agy)}`,
    `active-topics=${activeTopics.join(',') || 'none'}`,
  ].join(' ');
  print(io, json, result, `${text}\n`);
  return alertsEnabled === null ? 1 : 0;
}

function closedFailureCode(reason: string): string {
  return (OWNER_NOTIFICATION_DELIVERY_FAILURE_CODES as readonly string[]).includes(reason)
    ? reason : 'delivery-failed';
}

async function testCommand(io: CliIo, json: boolean, options: AlertsCliOptions): Promise<number> {
  const ntfy = readNtfy(options.env ?? process.env);
  if (ntfy === undefined) return refusal(io, json, 'alerts-ntfy-unconfigured');
  const answer = await composeDelivery(ntfy, options).deliverOwnerNotification({
    title: 'Fleet owner alert test',
    body: 'Owner alert test message.',
  });
  if (answer.outcome !== 'delivered') {
    return refusal(io, json, closedFailureCode(answer.reason));
  }
  print(io, json, { outcome: 'delivered' }, 'delivered\n');
  return 0;
}

export async function alertsCommand(
  argv: readonly string[],
  io: CliIo,
  options: AlertsCliOptions = {},
): Promise<number> {
  let json = false;
  try {
    if (!Array.isArray(argv) || argv.length === 0 || argv.length > 2) return usage(io);
    if (alertsHelpRequested(argv)) {
      io.stdout(`${ALERTS_HELP}\n`);
      return 0;
    }
    const subcommand = argv[0];
    if (!SUBCOMMANDS.includes(subcommand)) return usage(io);
    if (argv.length === 2 && argv[1] !== '--json') return usage(io);
    json = argv.length === 2;
    if (subcommand === 'tick') return await tickCommand(io, json, options);
    if (subcommand === 'status') return await statusCommand(io, json, options);
    return await testCommand(io, json, options);
  } catch {
    return refusal(io, json, 'alerts-failed');
  }
}
