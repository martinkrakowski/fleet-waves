/**
 * Installation configuration health (PF4). Pure and total: a parsed model goes in, a typed assessment
 * comes out, and nothing throws. Every record is read through its own data properties only, so a getter
 * or a Proxy never runs; anything unreadable is reported as unreadable, never as healthy.
 *
 * Three questions: does each chain still have a usable seat (a seat id that does not exist, a seat the
 * operator marked unhealthy, or a seat whose tool is not a declared tool is unavailable), is the
 * worktree reaper on, and is the file's trust state known. Evidence is ids, counts and codes only.
 */

import { ORDERING_MAX_PROJECTS, ORDERING_MODES } from './ordering-policy.js';
import { isPlainRecord, readOwnDataProperty } from './policy-read.js';
import { isInactiveAt } from './seat-availability.js';

/** The chain roles the assessment walks, in report order. */
export const CONFIG_HEALTH_CHAIN_ROLES = ['implementer', 'fix', 'reviewer', 'high-risk-reviewer'] as const;
export type ConfigHealthChainRole = (typeof CONFIG_HEALTH_CHAIN_ROLES)[number];

const MAX_SEATS = 512;
const MAX_STEPS = 64;
const MAX_ID_LENGTH = 64;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Why one chain step cannot be used. */
export type SeatUnavailableReason = 'unknown-seat' | 'unhealthy' | 'no-provider' | 'unreadable' | 'agent-unsupported' | 'inactive';

export interface UnavailableSeat {
  readonly seatId: string;
  readonly reason: SeatUnavailableReason;
}

/** One chain: `warning` when some seat is unavailable, `error` when none is usable, else `ok`. */
export interface ChainHealth {
  readonly role: ConfigHealthChainRole;
  readonly severity: 'ok' | 'warning' | 'error';
  readonly steps: number;
  readonly usable: number;
  readonly unavailable: readonly UnavailableSeat[];
}

/** `absent` when the policy names no reaper section, `disabled` when it says `enabled: false`. */
export type ReaperState = 'enabled' | 'disabled' | 'absent' | 'unreadable';

/** Why one `policy.ordering` entry cannot be used: `*` names the whole block. */
export interface OrderingHealthIssue {
  readonly projectId: string;
  readonly reason: 'unknown-mode' | 'unreadable';
}

export interface ConfigHealth {
  readonly chains: readonly ChainHealth[];
  readonly reaper: ReaperState;
  readonly ordering: readonly OrderingHealthIssue[];
}

function readRecord(value: unknown, key: string): unknown {
  return isPlainRecord(value) ? readOwnDataProperty(value, key) : undefined;
}

function readIdArray(value: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_STEPS) {
    return undefined;
  }
  const out: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) {
      return undefined;
    }
    out.push(descriptor.value);
  }
  return out;
}

function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && ID_PATTERN.test(value)
    ? value
    : undefined;
}

interface SeatFacts {
  readonly unhealthy: boolean;
  readonly tool: string | undefined;
  readonly agentUnsupported: boolean;
  readonly inactive: boolean;
  readonly unknownState: boolean;
}

/** True for no state or one of `states`; anything else never counts as usable. */
function knownState(state: unknown, states: readonly string[]): boolean {
  return state === undefined || states.includes(state as string);
}

function readLabel(seat: Record<string, unknown>, key: string): boolean {
  const value = readOwnDataProperty(seat, key);
  return typeof value === 'string' && value.trim().length > 0;
}

function readSeats(model: unknown, nowMs: number): ReadonlyMap<string, SeatFacts> | undefined {
  const raw = readRecord(model, 'seats');
  if (raw === undefined) {
    return new Map();
  }
  if (!Array.isArray(raw) || raw.length > MAX_SEATS) {
    return undefined;
  }
  const seats = new Map<string, SeatFacts>();
  for (let index = 0; index < raw.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, index);
    const seat: unknown = descriptor !== undefined && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
    if (!isPlainRecord(seat)) {
      return undefined;
    }
    const id = safeId(readOwnDataProperty(seat, 'id'));
    if (id === undefined) {
      return undefined;
    }
    const tool = readOwnDataProperty(seat, 'tool');
    seats.set(id, {
      unhealthy: readOwnDataProperty(seat, 'health') === 'unhealthy',
      tool: typeof tool === 'string' ? tool : undefined,
      agentUnsupported: tool === 'agy' && (readLabel(seat, 'agent') || readLabel(seat, 'variant')),
      unknownState: !knownState(readOwnDataProperty(seat, 'state'), ['active', 'inactive']),
      inactive: isInactiveAt(readOwnDataProperty(seat, 'state'), readOwnDataProperty(seat, 'until'), nowMs),
    });
  }
  return seats;
}

/**
 * The declared tools: `undefined` when the model does not declare the key (reachability then cannot be judged),
 * `'unreadable'` when a declaration is present but is not a dense list of strings (every seat is then
 * unavailable, never usable), else the set.
 */
function readTools(model: unknown): ReadonlySet<string> | 'unreadable' | undefined {
  const raw = readRecord(model, 'tools');
  if (raw === undefined) {
    return undefined;
  }
  const items = readIdArray(raw);
  if (items === undefined || items.some((item) => typeof item !== 'string')) {
    return 'unreadable';
  }
  // A declared empty list is a declaration: no tool is reachable, so every seat is unavailable.
  return new Set(items as string[]);
}

function unreadableChain(role: ConfigHealthChainRole): ChainHealth {
  return { role, severity: 'error', steps: 1, usable: 0, unavailable: [{ seatId: 'unreadable', reason: 'unreadable' }] };
}

function assessChain(
  role: ConfigHealthChainRole,
  rawSteps: unknown,
  seats: ReadonlyMap<string, SeatFacts> | undefined,
  tools: ReadonlySet<string> | 'unreadable' | undefined,
  nowMs: number,
): ChainHealth | undefined {
  if (rawSteps === undefined) {
    return undefined;
  }
  const steps = readIdArray(rawSteps);
  if (steps === undefined) {
    return unreadableChain(role);
  }
  if (steps.length === 0) {
    return undefined;
  }
  const unavailable: UnavailableSeat[] = [];
  let usable = 0;
  // Turned-off steps are not faults: they are reported only when nothing else is left.
  const inactive: UnavailableSeat[] = [];
  for (const step of steps) {
    const seatId = safeId(readRecord(step, 'seatId'));
    if (seatId === undefined || seats === undefined) {
      unavailable.push({ seatId: seatId ?? 'unreadable', reason: 'unreadable' });
      continue;
    }
    const seat = seats.get(seatId);
    if (seat === undefined) {
      unavailable.push({ seatId, reason: 'unknown-seat' });
    } else if (seat.unknownState || !knownState(readRecord(step, 'state'), ['active', 'inactive', 'trial'])) {
      unavailable.push({ seatId, reason: 'unreadable' });
    } else if (seat.inactive || isInactiveAt(readRecord(step, 'state'), readRecord(step, 'until'), nowMs)) {
      inactive.push({ seatId, reason: 'inactive' });
    } else if (seat.unhealthy) {
      unavailable.push({ seatId, reason: 'unhealthy' });
    } else if (tools === 'unreadable') {
      unavailable.push({ seatId, reason: 'unreadable' });
    } else if (tools !== undefined && (seat.tool === undefined || !tools.has(seat.tool))) {
      unavailable.push({ seatId, reason: 'no-provider' });
    } else if (seat.agentUnsupported) {
      unavailable.push({ seatId, reason: 'agent-unsupported' });
    } else {
      usable += 1;
    }
  }
  const severity = usable === 0 ? 'error' : unavailable.length > 0 ? 'warning' : 'ok';
  return { role, severity, steps: steps.length, usable, unavailable: usable === 0 ? [...unavailable, ...inactive] : unavailable };
}

/** How the policy's reaper section reads: only an explicit `enabled: true` counts as on. */
export function assessReaper(policy: unknown): ReaperState {
  if (policy === undefined) {
    return 'absent';
  }
  if (!isPlainRecord(policy)) {
    return 'unreadable';
  }
  const conductor = readOwnDataProperty(policy, 'conductor');
  if (conductor === undefined) {
    return 'absent';
  }
  if (!isPlainRecord(conductor)) {
    return 'unreadable';
  }
  const reaper = readOwnDataProperty(conductor, 'reaper');
  if (reaper === undefined) {
    return 'absent';
  }
  if (!isPlainRecord(reaper)) {
    return 'unreadable';
  }
  const enabled = readOwnDataProperty(reaper, 'enabled');
  return enabled === true ? 'enabled' : enabled === false ? 'disabled' : 'unreadable';
}

const UNREADABLE_ORDERING: readonly OrderingHealthIssue[] = [{ projectId: '*', reason: 'unreadable' }];

/** How the policy's `ordering` block reads: an unknown or unreadable mode, or a block that cannot be walked. Never throws. */
export function assessOrdering(policy: unknown): readonly OrderingHealthIssue[] {
  if (policy === undefined) {
    return [];
  }
  try {
    if (!isPlainRecord(policy)) {
      return UNREADABLE_ORDERING;
    }
    if (hasAccessor(policy, 'ordering')) {
      return UNREADABLE_ORDERING;
    }
    const ordering = readOwnDataProperty(policy, 'ordering');
    if (ordering === undefined) {
      return [];
    }
    if (!isPlainRecord(ordering)) {
      return UNREADABLE_ORDERING;
    }
    const projectIds = Object.keys(ordering);
    if (projectIds.length > ORDERING_MAX_PROJECTS) {
      return UNREADABLE_ORDERING;
    }
    const issues: OrderingHealthIssue[] = [];
    for (const projectId of [...projectIds].sort(compareCodeUnits)) {
      const entry = readOwnDataProperty(ordering, projectId);
      if (!isPlainRecord(entry) || hasAccessor(entry, 'mode')) {
        issues.push({ projectId, reason: 'unreadable' });
        continue;
      }
      const mode = readOwnDataProperty(entry, 'mode');
      if ((mode !== undefined || Object.hasOwn(entry, 'mode')) && !(typeof mode === 'string' && (ORDERING_MODES as readonly string[]).includes(mode))) {
        issues.push({ projectId, reason: 'unknown-mode' });
      }
    }
    return issues;
  } catch {
    return UNREADABLE_ORDERING;
  }
}

function hasAccessor(record: Record<string, unknown>, key: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && !Object.hasOwn(descriptor, 'value');
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Assesses a parsed installation model. An undefined or non-record model yields no chains, an `absent` reaper and no ordering issues. */
export function assessConfigHealth(model: unknown, nowIso: string = new Date().toISOString()): ConfigHealth {
  if (!isPlainRecord(model)) {
    return { chains: [], reaper: 'absent', ordering: [] };
  }
  const nowMs = Date.parse(nowIso);
  const seats = readSeats(model, nowMs);
  const tools = readTools(model);
  const chainsRaw = readOwnDataProperty(model, 'chains');
  const chains: ChainHealth[] = [];
  if (chainsRaw !== undefined && !isPlainRecord(chainsRaw)) {
    // A present but unreadable `chains` container is an error on every role, never an empty healthy list.
    for (const role of CONFIG_HEALTH_CHAIN_ROLES) {
      chains.push(unreadableChain(role));
    }
  } else if (chainsRaw !== undefined) {
    for (const role of CONFIG_HEALTH_CHAIN_ROLES) {
      const health = isPlainRecord(chainsRaw)
        ? assessChain(role, readOwnDataProperty(chainsRaw, role), seats, tools, nowMs)
        : undefined;
      if (health !== undefined) {
        chains.push(health);
      }
    }
  }
  const policy = readOwnDataProperty(model, 'policy');
  return { chains, reaper: assessReaper(policy), ordering: assessOrdering(policy) };
}

/** One printable line per problem (warning or error), ids and codes only; empty when the configuration is healthy. */
export function configHealthMessages(health: ConfigHealth): { readonly warnings: readonly string[]; readonly errors: readonly string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  for (const chain of health.chains) {
    if (chain.severity === 'ok') {
      continue;
    }
    const list = chain.unavailable.map((entry) => `${entry.seatId}(${entry.reason})`).join(',');
    if (chain.severity === 'error') {
      errors.push(`chains.${chain.role}: no usable seat (${list})`);
    } else {
      warnings.push(`chains.${chain.role}: unavailable seat ${list}; ${chain.usable} of ${chain.steps} usable`);
    }
  }
  for (const issue of health.ordering) {
    warnings.push(`policy.ordering.${issue.projectId}: ${issue.reason}`);
  }
  if (health.reaper !== 'enabled') {
    warnings.push(`worktree GC is off (policy.conductor.reaper ${health.reaper})`);
  }
  return { warnings, errors };
}
