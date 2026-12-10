/**
 * The Lane Doctor's read-only gate-host census (DOC2b): one bounded `ps` snapshot and `/proc/loadavg`
 * reduced to counts of a fixed allowlist of process classes, the oldest allowlisted age in minutes and
 * the three load averages. Only class names and numbers ever leave this module: no argv text, path,
 * port or host name. Untrusted input is read once through the shared snapshot and never throws.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits, type PlainDataSnapshot } from '@fleet/shared';

export const GATE_HOST_PROCESS_CLASSES = ['sshTunnels', 'vitest', 'node', 'gateSlot'] as const;

export type GateHostProcessClass = (typeof GATE_HOST_PROCESS_CLASSES)[number];

/** Counts per allowlisted class, the oldest counted process in whole minutes (`null` when none) and the load averages (`'unknown'` when malformed). */
export interface GateHostCensus {
  readonly sshTunnels: number;
  readonly vitest: number;
  readonly node: number;
  readonly gateSlot: number;
  readonly oldestMinutes: number | null;
  readonly load1: number | 'unknown';
  readonly load5: number | 'unknown';
  readonly load15: number | 'unknown';
}

export type GateHostCensusResult =
  | { readonly ok: true; readonly census: GateHostCensus }
  | { readonly ok: false; readonly reason: 'invalid-input' | 'hostile-input' };

const CENSUS_LIMITS: PlainDataLimits = { maxDepth: 2, maxKeys: 4, maxArrayLength: 0, maxNodes: 8, maxStringLength: 524_288 };
const REQUIRED_KEYS: readonly string[] = ['psText', 'loadAvgText'];
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const NO_DETECTOR: IsProxy = () => false;
const PS_LINE = /^\s*([0-9]+)\s+(.*)$/;
const LOAD_TOKEN = /^(?:[0-9]{1,6}(?:\.[0-9]{1,6})?|\.[0-9]{1,6})$/;
const INTERPRETERS: readonly string[] = ['node', 'bash', 'sh', 'dash', 'env'];

function refusalFor(snapshot: Extract<PlainDataSnapshot, { ok: false }>): 'invalid-input' | 'hostile-input' {
  switch (snapshot.reason) {
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
      return 'hostile-input';
    default:
      return 'invalid-input';
  }
}

function basename(token: string): string {
  return token.slice(token.lastIndexOf('/') + 1);
}

/** The allowlisted class of one process's argv, or null for every other process. */
function classify(tokens: readonly string[]): GateHostProcessClass | null {
  const first = basename(tokens[0] ?? '');
  const second = tokens.length > 1 ? basename(tokens[1]) : '';
  if (first === 'ssh') return tokens.includes('-N') && tokens.includes('-L') ? 'sshTunnels' : null;
  const runner = INTERPRETERS.includes(first) ? second : first;
  if (runner === 'gate-slot') return 'gateSlot';
  if (runner === 'vitest') return 'vitest';
  if (first === 'node') return 'node';
  return null;
}

/** The three load averages, or `'unknown'` for each when the first three tokens are not all plain decimals. */
function parseLoad(text: string): readonly [number | 'unknown', number | 'unknown', number | 'unknown'] {
  const tokens = text.trim().split(/\s+/);
  if (tokens.length < 3 || !tokens.slice(0, 3).every((token) => LOAD_TOKEN.test(token))) {
    return ['unknown', 'unknown', 'unknown'];
  }
  return [Number(tokens[0]), Number(tokens[1]), Number(tokens[2])];
}

/** Counts and the oldest age over the allowlisted classes of `ps -eo etimes=,args=` lines. */
function countProcesses(psText: string): { counts: Record<GateHostProcessClass, number>; oldestMinutes: number | null } {
  const counts: Record<GateHostProcessClass, number> = { sshTunnels: 0, vitest: 0, node: 0, gateSlot: 0 };
  let maxEtimes: number | null = null;
  for (const line of psText.split('\n')) {
    const match = PS_LINE.exec(line);
    if (match === null) continue;
    const etimes = Number(match[1]);
    if (!Number.isSafeInteger(etimes)) continue;
    const cls = classify(match[2].trim().split(/\s+/));
    if (cls === null) continue;
    counts[cls] += 1;
    if (maxEtimes === null || etimes > maxEtimes) maxEtimes = etimes;
  }
  const total = GATE_HOST_PROCESS_CLASSES.reduce((sum, cls) => sum + counts[cls], 0);
  return { counts, oldestMinutes: total === 0 || maxEtimes === null ? null : Math.floor(maxEtimes / 60) };
}

/**
 * Reduces one gate-host census input `{ psText, loadAvgText }` to counts and load averages. Refuses with a
 * typed result, never throws: a non-record, extra or missing key, or a non-string field is `invalid-input`;
 * a Proxy, accessor, prototype-polluting key or unreadable value is `hostile-input`.
 */
export function parseGateHostCensus(input: unknown, isProxy?: IsProxy): GateHostCensusResult {
  try {
    const snapshot = snapshotPlainData(input, isProxy ?? NO_DETECTOR, CENSUS_LIMITS);
    if (!snapshot.ok) {
      return { ok: false, reason: refusalFor(snapshot) };
    }
    const value = snapshot.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { ok: false, reason: 'invalid-input' };
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    for (const key of keys) {
      if (POLLUTING_KEYS.includes(key)) {
        return { ok: false, reason: 'hostile-input' };
      }
      if (!REQUIRED_KEYS.includes(key)) {
        return { ok: false, reason: 'invalid-input' };
      }
    }
    for (const key of REQUIRED_KEYS) {
      if (!keys.includes(key)) {
        return { ok: false, reason: 'invalid-input' };
      }
    }
    const { psText, loadAvgText } = record;
    if (typeof psText !== 'string' || typeof loadAvgText !== 'string') {
      return { ok: false, reason: 'invalid-input' };
    }
    const { counts, oldestMinutes } = countProcesses(psText);
    const [load1, load5, load15] = parseLoad(loadAvgText);
    return {
      ok: true,
      census: Object.freeze({ ...counts, oldestMinutes, load1, load5, load15 }),
    };
  } catch {
    return { ok: false, reason: 'hostile-input' };
  }
}

/** One line of class names, counts, `OldestMin` and load averages; nothing from the process table itself. */
export function formatGateHostCensusExcerpt(census: GateHostCensus): string {
  const oldest = census.oldestMinutes === null ? 'none' : String(census.oldestMinutes);
  return `census sshTunnels=${census.sshTunnels} vitest=${census.vitest} node=${census.node} gateSlot=${census.gateSlot} OldestMin=${oldest} load1=${census.load1} load5=${census.load5} load15=${census.load15}`;
}
