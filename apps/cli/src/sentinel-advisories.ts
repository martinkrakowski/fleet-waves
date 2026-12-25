/**
 * `sentinel advisories` and `sentinel advisory ack`: operator views over the persistent
 * advisory-condition store. The listing is strictly read-only; ack takes `sentinel/doctor.lock`
 * through the store's own compare-and-swap write and never retries a lost race.
 */

import { types } from 'node:util';

import {
  AdvisoryStoreAdapter,
  acknowledgeAdvisory,
  isUnknownInvariantId,
  isZonedIsoDateTime,
  type AdvisoryCondition,
  type AdvisoryStoreLoadResult,
  type AdvisoryStoreSaveResult,
} from '@fleet/work-execution';

import type { CliIo } from './index.js';
import type { SentinelCliOptions } from './sentinel.js';

const LOCK_TIMEOUT_MS = 2000;
const MAX_ITEMS = 200;
const SAFE_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ADVISORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}:INV[1-9][0-9]{0,2}$/;
const STATE_RANK: Readonly<Record<string, number>> = {
  open: 0,
  acknowledged: 1,
  acting: 2,
  recovered: 3,
  stale: 4,
};

export const ADVISORIES_HELP_LINES: readonly string[] = [
  '  sentinel advisories [--json]            list the stored advisory conditions, read-only (newest active first, at most 200)',
  '  sentinel advisory ack <id> [--json]     acknowledge one open advisory (<projectId>:<invariantId>)',
];

interface AdvisoryItem {
  readonly id: string;
  readonly projectId: string;
  readonly invariantId: string;
  readonly state: string;
  readonly openedAtIso: string;
  readonly lastVerdictAtIso: string;
  readonly lastFailAtIso: string | null;
  readonly consecutiveFails: number;
  readonly consecutiveOk: number;
  readonly askCount: number;
  readonly lastAskedAtIso: string | null;
  readonly acknowledgedAtIso: string | null;
  /** Present on a record of a check that this build does not list. */
  readonly unknownCheck?: true;
}

/** A stored record of a known or an unknown check. */
type ListedRecord = Omit<AdvisoryCondition, 'invariantId'> & { readonly invariantId: string };

interface AckArgs {
  readonly id: string;
  readonly json: boolean;
}

/** True only for `advisories --help|-h` or `advisory --help|-h`. Never throws. */
export function advisoriesHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length !== 2) return false;
    const first: unknown = argv[0];
    const second: unknown = argv[1];
    if (typeof first !== 'string' || typeof second !== 'string') return false;
    if (first !== 'advisories' && first !== 'advisory') return false;
    return second === '--help' || second === '-h';
  } catch {
    return false;
  }
}

function safeText(value: unknown, fallback: string): string {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : fallback;
}

function stateDirOf(options: SentinelCliOptions): string | null {
  const value = options.stateDir;
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  return value;
}

function advisoryId(record: ListedRecord): string {
  return `${record.projectId}:${record.invariantId}`;
}

function stateRank(state: string): number {
  const rank = STATE_RANK[state];
  return typeof rank === 'number' ? rank : 9;
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareConditions(a: ListedRecord, b: ListedRecord): number {
  const byState = stateRank(a.state) - stateRank(b.state);
  if (byState !== 0) return byState;
  const byTime = Date.parse(b.lastVerdictAtIso) - Date.parse(a.lastVerdictAtIso);
  if (byTime !== 0) return byTime;
  return compareIds(advisoryId(a), advisoryId(b));
}

function projectItem(record: ListedRecord): AdvisoryItem {
  return {
    id: advisoryId(record),
    projectId: record.projectId,
    invariantId: record.invariantId,
    state: record.state,
    openedAtIso: record.openedAtIso,
    lastVerdictAtIso: record.lastVerdictAtIso,
    lastFailAtIso: record.lastFailAtIso,
    consecutiveFails: record.consecutiveFails,
    consecutiveOk: record.consecutiveOk,
    askCount: record.askCount,
    lastAskedAtIso: record.lastAskedAtIso,
    acknowledgedAtIso: record.acknowledgedAtIso,
    ...(isUnknownInvariantId(record.invariantId) ? { unknownCheck: true as const } : {}),
  };
}

function refuse(io: CliIo, prefix: string, json: boolean, code: unknown, outcome: 'refused' | 'unreadable' = 'refused'): number {
  const reasonCode = safeText(code, 'unknown');
  if (json) {
    io.stdout(`${JSON.stringify({ outcome, exitCode: 1, reasonCode })}\n`);
  } else {
    io.stdout(`${prefix} ${outcome} ${reasonCode}\n`);
  }
  return 1;
}

function listJson(rest: readonly string[]): boolean | null {
  if (rest.length === 0) return false;
  if (rest.length === 1 && rest[0] === '--json') return true;
  return null;
}

function parseAckArgs(rest: readonly string[]): AckArgs | null {
  if (rest.length !== 2 && rest.length !== 3) return null;
  if (rest[0] !== 'ack') return null;
  if (rest.length === 3 && rest[2] !== '--json') return null;
  const id: unknown = rest[1];
  if (typeof id !== 'string' || !ADVISORY_ID.test(id)) return null;
  return { id, json: rest.length === 3 };
}

function clockIso(options: SentinelCliOptions): string | null {
  try {
    const value = (options.now ?? (() => new Date().toISOString()))();
    return isZonedIsoDateTime(value) ? value : null;
  } catch {
    return null;
  }
}

function saveRefusalCode(saved: AdvisoryStoreSaveResult): string {
  if (saved.outcome === 'conflict') return 'advisories-changed';
  if (saved.outcome === 'saved') return 'unknown';
  if (saved.reasonCode === 'lock-timeout') return 'doctor-busy';
  return saved.reasonCode;
}

/** Why `id` cannot be acknowledged when no record of a known check has it. */
function missingCode(loaded: Extract<AdvisoryStoreLoadResult, { outcome: 'loaded' }>, id: string): string {
  return (loaded.unknownCheckRecords ?? []).some((record) => advisoryId(record) === id) ? 'unknown-check' : 'not-found';
}

/** `sentinel advisories [--json]`: read-only listing of stored advisory conditions. */
export async function advisoriesCommand(
  rest: readonly string[],
  io: CliIo,
  options: SentinelCliOptions,
  usage: (io: CliIo) => number,
): Promise<number> {
  try {
    const json = listJson(rest);
    if (json === null) return usage(io);
    const stateDir = stateDirOf(options);
    if (stateDir === null) return refuse(io, 'advisories', json, 'state-dir-missing');

    const loaded = await new AdvisoryStoreAdapter({ stateDir, readOnly: true }).load();
    if (loaded.outcome !== 'loaded') {
      return refuse(io, 'advisories', json, loaded.reasonCode, 'unreadable');
    }
    const records: ListedRecord[] = [...loaded.records, ...(loaded.unknownCheckRecords ?? [])];
    const items = [...records].sort(compareConditions).slice(0, MAX_ITEMS).map(projectItem);
    if (json) {
      io.stdout(`${JSON.stringify({ outcome: 'listed', exitCode: 0, advisories: items, total: records.length })}\n`);
      return 0;
    }
    const lines = items.map(
      (item) =>
        `advisory ${item.id} ${item.state} opened=${item.openedAtIso} last=${item.lastVerdictAtIso} fails=${item.consecutiveFails} asked=${item.askCount}${item.unknownCheck === true ? ' unknown-check' : ''}`,
    );
    lines.push(`advisories shown=${items.length} total=${records.length}`);
    io.stdout(`${lines.join('\n')}\n`);
    return 0;
  } catch {
    io.stderr('advisories unavailable\n');
    return 1;
  }
}

/** `sentinel advisory ack <id> [--json]`: acknowledge one open advisory, under the store's lock. */
export async function advisoryCommand(
  rest: readonly string[],
  io: CliIo,
  options: SentinelCliOptions,
  usage: (io: CliIo) => number,
): Promise<number> {
  try {
    const args = parseAckArgs(rest);
    if (args === null) return usage(io);
    const stateDir = stateDirOf(options);
    if (stateDir === null) return refuse(io, 'advisory', args.json, 'state-dir-missing');
    const nowIso = clockIso(options);
    if (nowIso === null) return refuse(io, 'advisory', args.json, 'invalid-clock');

    const store = new AdvisoryStoreAdapter({ stateDir, lockTimeoutMs: LOCK_TIMEOUT_MS });
    const loaded = await store.load();
    if (loaded.outcome !== 'loaded') return refuse(io, 'advisory', args.json, loaded.reasonCode);

    const index = loaded.records.findIndex((record) => advisoryId(record) === args.id);
    if (index < 0) return refuse(io, 'advisory', args.json, missingCode(loaded, args.id));
    const ack = acknowledgeAdvisory({ condition: loaded.records[index], nowIso }, types.isProxy);
    if (!ack.ok) return refuse(io, 'advisory', args.json, ack.reason);
    const next = ack.condition;
    if (next === null) return refuse(io, 'advisory', args.json, 'invalid-input');

    const records = loaded.records.map((record, at) => (at === index ? next : record));
    const saved = await store.save(records, loaded.revision);
    if (saved.outcome !== 'saved') return refuse(io, 'advisory', args.json, saveRefusalCode(saved));

    if (args.json) {
      io.stdout(`${JSON.stringify({ outcome: 'acknowledged', exitCode: 0, id: args.id, state: 'acknowledged' })}\n`);
    } else {
      io.stdout(`advisory acknowledged ${args.id}\n`);
    }
    return 0;
  } catch {
    io.stderr('advisory unavailable\n');
    return 1;
  }
}
