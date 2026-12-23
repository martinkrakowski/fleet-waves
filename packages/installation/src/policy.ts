/**
 * Seat and chain policy (plan section 3, lane O5). Pure: no filesystem,
 * environment or clock access. The loader runs `validateSeatPolicy` on every
 * v2 installation so a hand-edited file cannot bypass it; v1 files are never
 * refused by policy and only reported through `v1FamilyWarnings`.
 *
 * The model-family rule is copied here rather than imported from
 * `@fleet/evidence-and-acceptance`: installation must not depend on it.
 */

// Hashing is pure computation: it performs no I/O.
import { createHash } from 'node:crypto';
// The Proxy detector is a pure runtime classification: it reads the value's
// Proxy slot and runs no trap, no getter and no I/O.
import { types } from 'node:util';

import { containsSecretShape } from '@fleet/shared';

import type {
  AutoMergePolicy,
  ChainRole,
  ChainStep,
  ChainsSection,
  ConductorOrchestratorTickCaps,
  ConductorOrchestratorTickMode,
  ConductorOrchestratorTickScratchEntry,
  ConductorOrchestratorTickTool,
  ConductorPremergeMode,
  ConductorReaperRepairKind,
  FleetInstallationModel,
  LiveTailContent,
  MergePolicyInvalidReason,
  MergePolicyRead,
  MergeLandAdoptionMode,
  MergeVetoMode,
  PolicySection,
  ProjectPrepareArgvInvalidReason,
  ProjectPrepareArgvRead,
  ResolvedConductorOrchestratorTickCaps,
  ResolvedConductorOrchestratorTickPolicy,
  ResolvedConductorPolicy,
  ResolvedConductorReviewFixRoundsPolicy,
  ResolvedConductorReaperArchivePolicy,
  ResolvedConductorReaperDiskPolicy,
  ConductorReaperExtraRoot,
  ResolvedConductorReaperPolicy,
  ResolvedConductorReaperWorktreePolicy,
  ResolvedFanOutAutoSplit,
  ResolvedFanOutBestOfN,
  ResolvedFanOutPolicy,
  ResolvedMergeDaemonPolicy,
  ResolvedMergeRepositoryPolicy,
  ResolvedSentinelInvariantsPolicy,
  ResolvedSentinelPolicy,
  SeatModel,
  SeatRole,
  SentinelInvariantsPolicy,
  SentinelPolicy,
} from './types.js';
import { hasUnknownKeys, isPlainRecord, readBoundedInteger, readOwnDataProperty } from './policy-read.js';
import {
  BOARD_KEYS,
  CHAIN_KEYS,
  CONDUCTOR_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS,
  CONDUCTOR_REAPER_ARCHIVE_KEYS,
  CONDUCTOR_REAPER_DISK_KEYS,
  CONDUCTOR_REAPER_KEYS,
  CONDUCTOR_REVIEW_FIX_ROUNDS_KEYS,
  CONDUCTOR_REAPER_REPAIR_KINDS,
  CONDUCTOR_REAPER_EXTRA_ROOT_FORGE_KEYS,
  CONDUCTOR_REAPER_EXTRA_ROOT_KEYS,
  CONDUCTOR_REAPER_WORKTREE_KEYS,
  FAN_OUT_AUTO_SPLIT_KEYS,
  FAN_OUT_BEST_OF_N_KEYS,
  FAN_OUT_KEYS,
  MERGE_KEYS,
  MERGE_REPO_KEYS,
  MERGE_VETO_KEYS,
  POLICY_DAEMON_KEYS,
  SENTINEL_INVARIANTS_KEYS,
  SENTINEL_POLICY_KEYS,
} from './keys.js';

export { CONDUCTOR_REAPER_REPAIR_KINDS, SENTINEL_INVARIANTS_KEYS, SENTINEL_POLICY_KEYS };

/** Roles whose chain must not share a family with the implementer chain. */
const REVIEWER_ROLES: readonly Exclude<SeatRole, 'implementer'>[] = [
  'reviewer',
  'high-risk-reviewer',
];

/** The seat role a chain's seats must hold: the fix chain is an implementer chain. */
function requiredSeatRole(chain: ChainRole): SeatRole {
  return chain === 'fix' ? 'implementer' : chain;
}

/**
 * The underlying model family of a model id — one family per vendor line
 * (owner decision 2026-10-16): the id is lowercased and trimmed, cut at the
 * first `#` (any `#variant`), everything up to and including the last `/` is
 * dropped (every provider prefix), the remainder is cut at the first `:` or
 * `@` (`:nitro`, `:free`, `@20250929`, ...), and the family is then the
 * leading run of ASCII letters only, stopping at the first character that is
 * not `a`-`z`. Every model of a vendor line is one family, so tier words
 * before the first digit never split a line: `claude-opus-5-5`,
 * `claude-3-5-sonnet-20241022` and `claude-haiku-4-5` are all `claude`;
 * `grok-4.7` and `grok-code-fast-4.7` are `grok`; `gemini-flash-latest` and
 * `models/gemini-2.5-pro` are `gemini`; `gpt-5` and `gpt-oss-120b` are `gpt`;
 * `glm-z1-32b` is `glm`; `laguna-s-2.1` is `laguna`;
 * `space-bunny-free` is `space`.
 *
 * An empty family (from `''`, `'4o-mini'`, `'/'`, `'z-ai/'`, `'#low'`) is
 * invalid; callers comparing families must fail closed and treat an empty
 * family as equal to every other family. The installation parser refuses a
 * seat whose model yields an empty family.
 */
export function underlyingModelFamily(model: string): string {
  let value = model.trim().toLowerCase();
  const hashIndex = value.indexOf('#');
  if (hashIndex !== -1) {
    value = value.slice(0, hashIndex);
  }
  const separatorIndex = value.lastIndexOf('/');
  if (separatorIndex !== -1) {
    value = value.slice(separatorIndex + 1);
  }
  const specialIndex = value.search(/[:@]/);
  if (specialIndex !== -1) {
    value = value.slice(0, specialIndex);
  }
  const letters = /^[a-z]*/.exec(value);
  return letters === null ? '' : letters[0];
}

/** Compile a glob (`*`, `?`) on a model id into a case-insensitive RegExp. */
function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (const character of pattern) {
    if (character === '*') {
      source += '.*';
    } else if (character === '?') {
      source += '.';
    } else {
      source += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, 'i');
}

function seatSteps(chains: ChainsSection | undefined, role: ChainRole): readonly ChainStep[] {
  return chains?.[role] ?? [];
}

/**
 * Validate the seat and chain policy of a derived v2 model and return every
 * violation as an error string. Rules: every chain references existing seats;
 * a seat's roles include the chain's role; the fix chain's seats hold
 * `implementer`, and the fix chain counts as an implementer chain for the
 * family rule; no seat in the reviewer or high-risk-reviewer chain shares a
 * family with any seat in the implementer chain; a seat holding implementer
 * and a reviewer role is refused; a free seat is never the only seat of a
 * role; forbidden routes refuse matching seats; the per-lane cost ceiling is
 * a positive number when present.
 *
 * `fileChains` are the chains as the installation file writes them. The two
 * reference rules report the positions of the chains they iterate, so the
 * loader hands the file chains in whenever the derived chains differ from
 * the file (`useFreeSeats` false drops free seats, FS1): the errors then
 * name the file's positions, and every other rule keeps running on the
 * derived chains. Without the parameter the derived chains are checked, as
 * before, and each reference error is still reported once.
 */
export function validateSeatPolicy(
  installation: FleetInstallationModel,
  fileChains?: ChainsSection,
): string[] {
  const errors: string[] = [];
  const seats = installation.seats ?? [];
  const chains = installation.chains;
  const policy = installation.policy;

  const seatsById = new Map<string, SeatModel>();
  for (const seat of seats) {
    seatsById.set(seat.id, seat);
  }

  // A seat whose model yields an empty model family is refused: an empty
  // family can never prove reviewer independence.
  for (const seat of seats) {
    if (underlyingModelFamily(seat.model) === '') {
      errors.push(`seats.${seat.id}: model "${seat.model}" yields an empty model family`);
    }
  }

  // A seat holding implementer and a reviewer role is refused.
  for (const seat of seats) {
    const holdsImplementer = seat.roles.includes('implementer');
    const holdsReviewer = seat.roles.some((role) => role !== 'implementer');
    if (holdsImplementer && holdsReviewer) {
      errors.push(`seats.${seat.id}: a seat must not hold implementer and a reviewer role`);
    }
  }

  const chainSeatIds = new Map<ChainRole, string[]>();
  for (const role of CHAIN_KEYS) {
    const ids: string[] = [];
    for (const step of seatSteps(chains, role)) {
      if (seatsById.has(step.seatId)) {
        ids.push(step.seatId);
      }
    }
    chainSeatIds.set(role, ids);
  }

  // The two reference rules report the positions of the chains they
  // iterate: the file chains when they are handed in (the flag is off, so
  // the derived chains lost their free seats), the derived chains
  // otherwise. One iteration over one chain set keeps every reference
  // error singular.
  for (const role of CHAIN_KEYS) {
    const steps = seatSteps(fileChains ?? chains, role);
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      const seat = seatsById.get(step.seatId);
      if (seat === undefined) {
        errors.push(`chains.${role}[${index}]: references unknown seat "${step.seatId}"`);
        continue;
      }
      if (!seat.roles.includes(requiredSeatRole(role))) {
        errors.push(
          `chains.${role}[${index}]: seat "${step.seatId}" does not hold the role "${requiredSeatRole(role)}"`,
        );
      }
    }
  }

  // A free seat is never the only seat of a role.
  for (const role of CHAIN_KEYS) {
    const ids = chainSeatIds.get(role) ?? [];
    if (ids.length === 1) {
      const seat = seatsById.get(ids[0]);
      if (seat !== undefined && seat.costClass === 'free') {
        errors.push(
          `chains.${role}: the free seat "${seat.id}" must not be the only seat of the role`,
        );
      }
    }
  }

  // With the flag off, a seat that looks free but is declared paid or
  // plan-quota is refused: the declaration is the source of truth, and the
  // pattern is a backstop against a mislabelled seat surviving (F2).
  if (policy?.useFreeSeats === false) {
    for (const seat of seats) {
      if (seat.costClass !== 'paid' && seat.costClass !== 'plan-quota') {
        continue;
      }
      const variant = seat.variant;
      const variantLooksFree =
        variant !== undefined &&
        (variant.toLowerCase() === 'free' || variant.toLowerCase().endsWith('-free'));
      const modelLooksFree =
        seat.model.toLowerCase().endsWith(':free') || seat.model.toLowerCase().endsWith('-free');
      if (modelLooksFree || variantLooksFree) {
        const variantPart = variantLooksFree ? ` variant "${variant}"` : '';
        errors.push(
          `seats.${seat.id}: model "${seat.model}"${variantPart} looks free but costClass is "${seat.costClass}"; declare it free or remove it`,
        );
      }
    }
  }

  // No seat holding a reviewer role shares a family with any implementer
  // seat, whether or not the seat is a chain member.
  const implementerIds = [
    ...(chainSeatIds.get('implementer') ?? []),
    ...(chainSeatIds.get('fix') ?? []),
  ];
  const implementerFamilies = new Set(
    implementerIds
      .map((id) => seatsById.get(id))
      .filter((seat): seat is SeatModel => seat !== undefined)
      .map((seat) => underlyingModelFamily(seat.model)),
  );
  if (implementerFamilies.size > 0) {
    const chainIdsByRole = new Map<SeatRole, Set<string>>(
      REVIEWER_ROLES.map((role) => [role, new Set(chainSeatIds.get(role) ?? [])]),
    );
    for (const seat of seats) {
      const reviewerRole = seat.roles.find((role) => role !== 'implementer');
      if (reviewerRole === undefined) {
        continue;
      }
      const seatFamily = underlyingModelFamily(seat.model);
      const shares = [...implementerFamilies].some(
        (family) => family === seatFamily || family === '' || seatFamily === '',
      );
      if (shares) {
        const inChain = chainIdsByRole.get(reviewerRole)?.has(seat.id) ?? false;
        errors.push(
          `${inChain ? `chains.${reviewerRole}` : `seats.${seat.id}`}: seat "${seat.id}" shares the implementer chain's model family (${seat.model})`,
        );
      }
    }
  }

  // Forbidden routes refuse matching seats.
  for (const [index, route] of (policy?.forbiddenRoutes ?? []).entries()) {
    const matcher = globToRegExp(route.modelPattern);
    for (const seat of seats) {
      if (seat.tool === route.tool && matcher.test(seat.model)) {
        errors.push(
          `policy.forbiddenRoutes[${index}]: seat "${seat.id}" matches the forbidden route (${seat.model})`,
        );
      }
    }
  }

  // The per-lane cost ceiling is a positive number when present.
  const ceiling = policy?.perLaneCostCeiling;
  if (ceiling !== undefined && !(typeof ceiling === 'number' && Number.isFinite(ceiling) && ceiling > 0)) {
    errors.push('policy.perLaneCostCeiling: must be a positive number');
  }

  // Fan-out (FANOUT-1): a present block is re-read through the same reader
  // the parser uses, so a hand-edited object cannot bypass it; absent adds
  // no error.
  errors.push(...fanOutPolicyErrors(policy));

  // Provider budgets (CL2): every entry is re-read through its own data
  // properties, so a hand-edited object with a getter or an unknown key is
  // refused here too; an error names the field and never echoes a value.
  errors.push(...providerBudgetPolicyErrors(policy));

  return errors;
}

/** The largest number of provider budgets one policy may declare (CL2). */
const MAX_PROVIDER_BUDGETS = 16;

const PROVIDER_BUDGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The policy.ts re-validation of `policy.providerBudgets` (CL2); empty when it
 * holds a valid cap list. It fails closed: the block is read through
 * `ownDataReadSafe`, so an accessor is refused rather than mistaken for an
 * absent field, and a Proxy — transparent or trap-throwing — is refused
 * through the `isPlainRecordSafe` check, never accepted as no cap.
 */
function providerBudgetPolicyErrors(policy: PolicySection | undefined): string[] {
  const errors: string[] = [];
  if (policy === undefined) {
    return errors;
  }
  const read = ownDataReadSafe(policy as unknown as Record<string, unknown>, 'providerBudgets');
  if (read.kind === 'absent') {
    return errors;
  }
  // An accessor or an unreadable read lands here too: neither is an array.
  const raw = read.kind === 'value' && !types.isProxy(read.value) ? read.value : undefined;
  if (!Array.isArray(raw)) {
    errors.push('policy.providerBudgets: must be an array');
    return errors;
  }
  if (raw.length > MAX_PROVIDER_BUDGETS) {
    errors.push(`policy.providerBudgets: at most ${MAX_PROVIDER_BUDGETS} entries`);
    return errors;
  }
  const seenProviders = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const entryPath = `policy.providerBudgets[${index}]`;
    // `raw` is already a validated non-Proxy array, so its indices are read
    // through `ownDataRead` directly; a throw (which cannot happen on a
    // plain array, but is not trusted) fails closed as a non-object.
    let entryRead:
      | { kind: 'absent' }
      | { kind: 'accessor' }
      | { kind: 'value'; value: unknown };
    try {
      entryRead = ownDataRead(raw as unknown as Record<string, unknown>, String(index));
    } catch {
      entryRead = { kind: 'accessor' };
    }
    if (entryRead.kind === 'absent') {
      errors.push(`${entryPath}: must be present (no array hole)`);
      continue;
    }
    if (entryRead.kind !== 'value' || !isPlainRecordSafe(entryRead.value)) {
      errors.push(`${entryPath}: must be an object`);
      continue;
    }
    const entry = entryRead.value;
    if (hasUnknownKeys(entry, ['provider', 'monthlyUsd'])) {
      errors.push(`${entryPath}: has an unknown key`);
      continue;
    }
    const providerRead = ownDataReadSafe(entry, 'provider');
    const provider = providerRead.kind === 'value' ? providerRead.value : undefined;
    if (
      typeof provider !== 'string' ||
      !PROVIDER_BUDGET_ID_PATTERN.test(provider) ||
      containsSecretShape(provider)
    ) {
      errors.push(`${entryPath}.provider: must be a provider identifier`);
      continue;
    }
    const monthlyUsdRead = ownDataReadSafe(entry, 'monthlyUsd');
    const monthlyUsd = monthlyUsdRead.kind === 'value' ? monthlyUsdRead.value : undefined;
    if (typeof monthlyUsd !== 'number' || !Number.isFinite(monthlyUsd) || monthlyUsd <= 0) {
      errors.push(`${entryPath}.monthlyUsd: must be a positive number`);
      continue;
    }
    if (seenProviders.has(provider)) {
      errors.push(`${entryPath}.provider: duplicate provider`);
      continue;
    }
    seenProviders.add(provider);
  }
  return errors;
}

/**
 * The v1 policy report (never a refusal): when the mapped v1 reviewer seat
 * shares the implementer chain's model family, the loader records this
 * warning instead of refusing, so v1 behaviour is kept.
 */
export const V1_FAMILY_WARNING_PREFIX = 'policy: v1 reviewer shares the implementer model family';

export function v1FamilyWarnings(installation: FleetInstallationModel): string[] {
  const seats = installation.seats ?? [];
  const chains = installation.chains;
  const implementerFamilies = new Set(
    seatSteps(chains, 'implementer')
      .map((step) => seats.find((seat) => seat.id === step.seatId))
      .filter((seat): seat is SeatModel => seat !== undefined)
      .map((seat) => underlyingModelFamily(seat.model)),
  );
  if (implementerFamilies.size === 0) {
    return [];
  }
  const warnings: string[] = [];
  for (const role of REVIEWER_ROLES) {
    for (const step of seatSteps(chains, role)) {
      const seat = seats.find((candidate) => candidate.id === step.seatId);
      if (seat !== undefined) {
        const seatFamily = underlyingModelFamily(seat.model);
        const shares = [...implementerFamilies].some(
          (family) => family === seatFamily || family === '' || seatFamily === '',
        );
        if (shares) {
          warnings.push(
            `${V1_FAMILY_WARNING_PREFIX} (${seat.model}); v1 files are warned, not refused`,
          );
        }
      }
    }
  }
  return warnings;
}

/** The tail content an installation gets when `policy.liveTail` is absent (D10). */
export const DEFAULT_LIVE_TAIL_CONTENT: LiveTailContent = 'summaries';

/**
 * The effective live-tail content: `full` only when the policy says exactly
 * `full`; absent, malformed or anything else is `summaries`.
 */
export function resolveLiveTailContent(policy: PolicySection | undefined): LiveTailContent {
  if (policy?.liveTail?.content === 'full') {
    return 'full';
  }
  return DEFAULT_LIVE_TAIL_CONTENT;
}

/** Auto-merge for an installation without `policy.autoMerge`: off (plan A1, the owner's default). */
export const DEFAULT_AUTO_MERGE_POLICY: AutoMergePolicy = Object.freeze({
  enabled: false,
  allowHighRisk: false,
  onBlocked: 'ask-owner',
});

/**
 * The effective auto-merge policy: the block's values only when all three are
 * well-typed (`enabled` and `allowHighRisk` booleans, `onBlocked` exactly
 * `ask-owner` or `hold`); absent or malformed in any field is the default (off).
 * Always a fresh frozen object with the keys in canonical order.
 */
export function resolveAutoMergePolicy(policy: PolicySection | undefined): AutoMergePolicy {
  const block = policy?.autoMerge;
  if (
    block === undefined ||
    typeof block?.enabled !== 'boolean' ||
    typeof block?.allowHighRisk !== 'boolean' ||
    (block?.onBlocked !== 'ask-owner' && block?.onBlocked !== 'hold')
  ) {
    return Object.freeze({ ...DEFAULT_AUTO_MERGE_POLICY });
  }
  return Object.freeze({
    enabled: block.enabled,
    allowHighRisk: block.allowHighRisk,
    onBlocked: block.onBlocked,
  });
}

// ---------------------------------------------------------------------------
// `policy.fanOut` (FANOUT-1). Absent means off. The block and both children
// are read only through their own data properties, so a getter never runs and
// a Proxy — transparent or trap-throwing — is refused, never accepted.
// ---------------------------------------------------------------------------

/** The read result for a fan-out block: the resolved policy, or the refusals. */
export type FanOutPolicyRead =
  | { readonly ok: true; readonly policy: ResolvedFanOutPolicy }
  | { readonly ok: false; readonly errors: readonly string[] };

/** The largest number of own string names one fan-out block or child may carry. */
const FAN_OUT_MAX_KEYS = 8;

function freezeFanOutPolicy(
  mode: 'off' | 'on',
  bestOfN: ResolvedFanOutBestOfN,
  autoSplit: ResolvedFanOutAutoSplit,
): ResolvedFanOutPolicy {
  return Object.freeze({
    mode,
    bestOfN: Object.freeze({
      enabled: bestOfN.enabled,
      n: bestOfN.n,
      tiers: Object.freeze([...bestOfN.tiers]),
      ...(bestOfN.budgetUsd !== undefined ? { budgetUsd: bestOfN.budgetUsd } : {}),
    }),
    autoSplit: Object.freeze({
      enabled: autoSplit.enabled,
      maxSubLanes: autoSplit.maxSubLanes,
      tiers: Object.freeze([...autoSplit.tiers]),
    }),
  });
}

/** Fan-out for an installation without `policy.fanOut`: off (FANOUT-1). */
export const DEFAULT_FAN_OUT_POLICY: ResolvedFanOutPolicy = freezeFanOutPolicy(
  'off',
  { enabled: false, n: 2, tiers: [1] },
  { enabled: false, maxSubLanes: 3, tiers: [1, 2] },
);

/** A fresh frozen copy of the default, so callers can never mutate the constant. */
function defaultFanOutPolicy(): ResolvedFanOutPolicy {
  return freezeFanOutPolicy(
    'off',
    { enabled: false, n: 2, tiers: [1] },
    { enabled: false, maxSubLanes: 3, tiers: [1, 2] },
  );
}

/**
 * The own string names of one fan-out block or child, bounded: more names
 * than `FAN_OUT_MAX_KEYS`, or any own symbol, refuses the object before a
 * single value is read. A Proxy is refused without running a trap.
 */
function readFanOutNames(
  value: object,
): { readonly ok: true; readonly names: readonly string[] } | { readonly ok: false; readonly tooMany: boolean } {
  try {
    if (types.isProxy(value)) {
      return { ok: false, tooMany: false };
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return { ok: false, tooMany: false };
    }
    const names = Object.getOwnPropertyNames(value);
    if (names.length > FAN_OUT_MAX_KEYS) {
      return { ok: false, tooMany: true };
    }
    return { ok: true, names };
  } catch {
    return { ok: false, tooMany: false };
  }
}

type FanOutChildRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly error: string }
  | { readonly kind: 'present'; readonly raw: Record<string, unknown> };

/** Read and shape-check one fan-out child block without running any getter. */
function readFanOutChild(
  parent: Record<string, unknown>,
  name: 'bestOfN' | 'autoSplit',
  allowedKeys: readonly string[],
): FanOutChildRead {
  const read = ownDataReadSafe(parent, name);
  if (read.kind === 'absent') {
    return { kind: 'absent' };
  }
  if (read.kind !== 'value') {
    return { kind: 'error', error: `policy.fanOut.${name}: must be a plain data property` };
  }
  const raw = read.value;
  if (!isPlainRecordSafe(raw)) {
    return { kind: 'error', error: `policy.fanOut.${name}: must be a plain object` };
  }
  const names = readFanOutNames(raw);
  if (!names.ok) {
    return {
      kind: 'error',
      error: names.tooMany
        ? `policy.fanOut.${name}: too many keys`
        : `policy.fanOut.${name}: must be a plain object`,
    };
  }
  for (const key of names.names) {
    if (!allowedKeys.includes(key)) {
      return { kind: 'error', error: `policy.fanOut.${name}: unknown key` };
    }
  }
  return { kind: 'present', raw };
}

/** Read one own property of a tier array through the descriptor, failing closed. */
function readArrayField(
  array: readonly unknown[],
  key: string,
):
  | { kind: 'absent' }
  | { kind: 'accessor' }
  | { kind: 'unreadable' }
  | { kind: 'value'; value: unknown } {
  try {
    return ownDataRead(array as unknown as Record<string, unknown>, key);
  } catch {
    return { kind: 'unreadable' };
  }
}

type FanOutTiersRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'value'; readonly tiers: readonly (1 | 2)[] }
  | { readonly kind: 'error'; readonly error: string };

/**
 * Read one child's `tiers` array: the `length` is read once and at most two
 * indexes are read; a length outside 1..2 refuses before any index read.
 */
function readFanOutTiers(
  record: Record<string, unknown>,
  name: 'bestOfN' | 'autoSplit',
): FanOutTiersRead {
  const prefix = `policy.fanOut.${name}.tiers`;
  const unreadable = (): FanOutTiersRead => ({
    kind: 'error',
    error: `${prefix}: must be an array of 1 or 2 tiers`,
  });
  const read = ownDataReadSafe(record, 'tiers');
  if (read.kind === 'absent') {
    return { kind: 'absent' };
  }
  if (read.kind !== 'value') {
    return unreadable();
  }
  const raw = read.value;
  try {
    if (types.isProxy(raw)) {
      return unreadable();
    }
  } catch {
    return unreadable();
  }
  if (!Array.isArray(raw)) {
    return unreadable();
  }
  const lengthRead = readArrayField(raw, 'length');
  if (lengthRead.kind !== 'value') {
    return unreadable();
  }
  const length = lengthRead.value;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 1 || length > 2) {
    return unreadable();
  }
  const tiers: (1 | 2)[] = [];
  for (let index = 0; index < length; index += 1) {
    const element = readArrayField(raw, String(index));
    if (element.kind === 'absent') {
      return { kind: 'error', error: `${prefix}[${index}]: must be present (no array hole)` };
    }
    if (element.kind !== 'value') {
      return { kind: 'error', error: `${prefix}[${index}]: must be a plain data property` };
    }
    if (element.value !== 1 && element.value !== 2) {
      return { kind: 'error', error: `${prefix}[${index}]: must be 1 or 2` };
    }
    tiers.push(element.value);
  }
  if (tiers.length === 2 && tiers[0] === tiers[1]) {
    return { kind: 'error', error: `${prefix}: tiers must not repeat` };
  }
  return { kind: 'value', tiers };
}

type FanOutBestOfNRead =
  | { readonly kind: 'error'; readonly error: string }
  | {
      readonly kind: 'value';
      readonly enabled: boolean;
      readonly n: 2 | 3;
      readonly tiers: readonly (1 | 2)[];
      readonly budgetUsd?: number;
    };

/** Read one `policy.fanOut.bestOfN` child, filling the omitted fields' defaults. */
function readFanOutBestOfN(record: Record<string, unknown>): FanOutBestOfNRead {
  const enabledRead = ownDataReadSafe(record, 'enabled');
  if (enabledRead.kind === 'absent') {
    return { kind: 'error', error: 'policy.fanOut.bestOfN.enabled: required' };
  }
  if (enabledRead.kind !== 'value') {
    return { kind: 'error', error: 'policy.fanOut.bestOfN.enabled: must be a plain data property' };
  }
  if (typeof enabledRead.value !== 'boolean') {
    return { kind: 'error', error: 'policy.fanOut.bestOfN.enabled: must be a boolean' };
  }
  const enabled = enabledRead.value;

  const nRead = ownDataReadSafe(record, 'n');
  let n: 2 | 3 = 2;
  if (nRead.kind === 'value') {
    if (nRead.value !== 2 && nRead.value !== 3) {
      return { kind: 'error', error: 'policy.fanOut.bestOfN.n: must be an integer 2..3' };
    }
    n = nRead.value;
  } else if (nRead.kind !== 'absent') {
    return { kind: 'error', error: 'policy.fanOut.bestOfN.n: must be a plain data property' };
  }

  const tiersRead = readFanOutTiers(record, 'bestOfN');
  if (tiersRead.kind === 'error') {
    return { kind: 'error', error: tiersRead.error };
  }
  const tiers: readonly (1 | 2)[] = tiersRead.kind === 'value' ? tiersRead.tiers : [1];

  const budgetRead = ownDataReadSafe(record, 'budgetUsd');
  let budgetUsd: number | undefined;
  if (budgetRead.kind === 'value') {
    const value = budgetRead.value;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return {
        kind: 'error',
        error: 'policy.fanOut.bestOfN.budgetUsd: must be a positive finite number',
      };
    }
    budgetUsd = value;
  } else if (budgetRead.kind !== 'absent') {
    return {
      kind: 'error',
      error: 'policy.fanOut.bestOfN.budgetUsd: must be a plain data property',
    };
  }

  if (enabled && budgetUsd === undefined) {
    return {
      kind: 'error',
      error: 'policy.fanOut.bestOfN.budgetUsd: must be a positive finite number',
    };
  }
  return { kind: 'value', enabled, n, tiers, budgetUsd };
}

type FanOutAutoSplitRead =
  | { readonly kind: 'error'; readonly error: string }
  | {
      readonly kind: 'value';
      readonly enabled: boolean;
      readonly maxSubLanes: 2 | 3;
      readonly tiers: readonly (1 | 2)[];
    };

/** Read one `policy.fanOut.autoSplit` child, filling the omitted fields' defaults. */
function readFanOutAutoSplit(record: Record<string, unknown>): FanOutAutoSplitRead {
  const enabledRead = ownDataReadSafe(record, 'enabled');
  if (enabledRead.kind === 'absent') {
    return { kind: 'error', error: 'policy.fanOut.autoSplit.enabled: required' };
  }
  if (enabledRead.kind !== 'value') {
    return {
      kind: 'error',
      error: 'policy.fanOut.autoSplit.enabled: must be a plain data property',
    };
  }
  if (typeof enabledRead.value !== 'boolean') {
    return { kind: 'error', error: 'policy.fanOut.autoSplit.enabled: must be a boolean' };
  }
  const enabled = enabledRead.value;

  const maxRead = ownDataReadSafe(record, 'maxSubLanes');
  let maxSubLanes: 2 | 3 = 3;
  if (maxRead.kind === 'value') {
    if (maxRead.value !== 2 && maxRead.value !== 3) {
      return {
        kind: 'error',
        error: 'policy.fanOut.autoSplit.maxSubLanes: must be an integer 2..3',
      };
    }
    maxSubLanes = maxRead.value;
  } else if (maxRead.kind !== 'absent') {
    return {
      kind: 'error',
      error: 'policy.fanOut.autoSplit.maxSubLanes: must be a plain data property',
    };
  }

  const tiersRead = readFanOutTiers(record, 'autoSplit');
  if (tiersRead.kind === 'error') {
    return { kind: 'error', error: tiersRead.error };
  }
  const tiers: readonly (1 | 2)[] = tiersRead.kind === 'value' ? tiersRead.tiers : [1, 2];

  return { kind: 'value', enabled, maxSubLanes, tiers };
}

/**
 * Read one present `policy.fanOut` block: shape, key bounds, `mode`, both
 * children, and the mode/child cross-rules. Every refusal names the field and
 * never echoes a value; nothing throws and nothing resolves enabled unless a
 * child's `enabled` was the boolean `true` and every check passed.
 */
export function readFanOutBlock(value: unknown): FanOutPolicyRead {
  if (!isPlainRecordSafe(value)) {
    return { ok: false, errors: ['policy.fanOut: must be a plain object'] };
  }
  const names = readFanOutNames(value);
  if (!names.ok) {
    return {
      ok: false,
      errors: [
        names.tooMany ? 'policy.fanOut: too many keys' : 'policy.fanOut: must be a plain object',
      ],
    };
  }
  for (const key of names.names) {
    if (!FAN_OUT_KEYS.includes(key)) {
      return { ok: false, errors: ['policy.fanOut: unknown key'] };
    }
  }
  const modeRead = ownDataReadSafe(value, 'mode');
  if (modeRead.kind === 'absent') {
    return { ok: false, errors: ['policy.fanOut.mode: required'] };
  }
  if (modeRead.kind !== 'value') {
    return { ok: false, errors: ['policy.fanOut.mode: must be a plain data property'] };
  }
  if (modeRead.value !== 'off' && modeRead.value !== 'on') {
    return { ok: false, errors: ['policy.fanOut.mode: must be one of off, on'] };
  }
  const mode: 'off' | 'on' = modeRead.value;

  const errors: string[] = [];
  let bestOfN:
    | { enabled: boolean; n: 2 | 3; tiers: readonly (1 | 2)[]; budgetUsd?: number }
    | undefined;
  const bestOfNChild = readFanOutChild(value, 'bestOfN', FAN_OUT_BEST_OF_N_KEYS);
  if (bestOfNChild.kind === 'error') {
    errors.push(bestOfNChild.error);
  } else if (bestOfNChild.kind === 'present') {
    const read = readFanOutBestOfN(bestOfNChild.raw);
    if (read.kind === 'error') {
      errors.push(read.error);
    } else {
      bestOfN = {
        enabled: read.enabled,
        n: read.n,
        tiers: read.tiers,
        ...(read.budgetUsd !== undefined ? { budgetUsd: read.budgetUsd } : {}),
      };
    }
  }
  let autoSplit: { enabled: boolean; maxSubLanes: 2 | 3; tiers: readonly (1 | 2)[] } | undefined;
  const autoSplitChild = readFanOutChild(value, 'autoSplit', FAN_OUT_AUTO_SPLIT_KEYS);
  if (autoSplitChild.kind === 'error') {
    errors.push(autoSplitChild.error);
  } else if (autoSplitChild.kind === 'present') {
    const read = readFanOutAutoSplit(autoSplitChild.raw);
    if (read.kind === 'error') {
      errors.push(read.error);
    } else {
      autoSplit = { enabled: read.enabled, maxSubLanes: read.maxSubLanes, tiers: read.tiers };
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const bestOfNEnabled = bestOfN?.enabled ?? false;
  const autoSplitEnabled = autoSplit?.enabled ?? false;
  if (bestOfNEnabled && autoSplitEnabled) {
    return {
      ok: false,
      errors: ['policy.fanOut: best-of-n and auto-split cannot both be enabled'],
    };
  }
  if (mode === 'off' && bestOfNEnabled) {
    return { ok: false, errors: ['policy.fanOut.bestOfN.enabled: allowed only when mode is on'] };
  }
  if (mode === 'off' && autoSplitEnabled) {
    return {
      ok: false,
      errors: ['policy.fanOut.autoSplit.enabled: allowed only when mode is on'],
    };
  }
  return {
    ok: true,
    policy: freezeFanOutPolicy(
      mode,
      bestOfN ?? { enabled: false, n: 2, tiers: [1] },
      autoSplit ?? { enabled: false, maxSubLanes: 3, tiers: [1, 2] },
    ),
  };
}

/**
 * The effective fan-out policy: the present block through `readFanOutBlock`,
 * or the off default when `policy` is absent or carries no own data
 * `fanOut`. Never throws; an unreadable `policy` is a refusal, not a crash.
 */
export function resolveFanOutPolicy(policy: PolicySection | undefined): FanOutPolicyRead {
  if (policy === undefined) {
    return { ok: true, policy: defaultFanOutPolicy() };
  }
  if (!isPlainRecordSafe(policy)) {
    return { ok: false, errors: ['policy: must be a plain object'] };
  }
  const read = ownDataReadSafe(policy as unknown as Record<string, unknown>, 'fanOut');
  if (read.kind === 'absent') {
    return { ok: true, policy: defaultFanOutPolicy() };
  }
  if (read.kind !== 'value') {
    return { ok: false, errors: ['policy.fanOut: must be a plain data property'] };
  }
  return readFanOutBlock(read.value);
}

/**
 * The `policy.fanOut` part of `validateSeatPolicy`: absent adds no error; an
 * accessor or unreadable read is refused; a present block contributes
 * `readFanOutBlock`'s errors.
 */
function fanOutPolicyErrors(policy: PolicySection | undefined): readonly string[] {
  if (policy === undefined) {
    return [];
  }
  const read = ownDataReadSafe(policy as unknown as Record<string, unknown>, 'fanOut');
  if (read.kind === 'absent') {
    return [];
  }
  if (read.kind !== 'value') {
    return ['policy.fanOut: must be a plain data property'];
  }
  const blockRead = readFanOutBlock(read.value);
  return blockRead.ok ? [] : blockRead.errors;
}

/**
 * `isPlainRecord` that fails closed: a Proxy is never a plain record. A Proxy
 * whose traps throw (for example a throwing `getPrototypeOf` trap) fails
 * closed through the catch; a *transparent* Proxy — one whose traps only
 * forward and never throw — is rejected by the `types.isProxy` detector,
 * which observes the runtime Proxy slot without running a single trap, so
 * neither shape can ever pass. The required result for either is `false`,
 * never an uncaught exception and never a pass.
 */
function isPlainRecordSafe(value: unknown): value is Record<string, unknown> {
  try {
    // The detector reads the value's runtime Proxy classification only; it
    // never invokes a trap, a getter, or any other observable operation.
    if (types.isProxy(value)) {
      return false;
    }
    return isPlainRecord(value);
  } catch {
    return false;
  }
}

/**
 * Read one own property through `ownDataRead` semantics, failing closed: a
 * Proxy trap that throws (a `has` or `getOwnPropertyDescriptor` trap, say)
 * is an `unreadable` read, never an uncaught exception. An accessor property
 * is `accessor` — it is never run.
 */
function ownDataReadSafe(
  record: Record<string, unknown>,
  key: string,
):
  | { kind: 'absent' }
  | { kind: 'accessor' }
  | { kind: 'unreadable' }
  | { kind: 'value'; value: unknown } {
  if (!isPlainRecordSafe(record)) {
    return { kind: 'unreadable' };
  }
  try {
    return ownDataRead(record, key);
  } catch {
    return { kind: 'unreadable' };
  }
}

/**
 * The most own host entries the single-machine check will walk. A record
 * with more keys is refused outright (not a single-machine profile) rather
 * than walked: the check costs one key enumeration plus at most this many
 * descriptor reads.
 */
export const MAX_NOTIFICATION_HOSTS = 128;

/**
 * Whether `policy.notifications` is absent and the model still is a
 * single-machine profile: at least one own configured host and every own host
 * entry a plain record whose own `transport` data property is exactly
 * `'local'`. Pure, and reads through property descriptors only, so a getter
 * or a Proxy never runs; anything unreadable — including a Proxy whose traps
 * throw — is not a single-machine profile.
 * One pass over the host keys bounds the cost.
 */
export function isSingleMachineProfile(
  model: Pick<FleetInstallationModel, 'hosts'> | undefined,
): boolean {
  if (!isPlainRecordSafe(model)) {
    return false;
  }
  const hostsRead = ownDataReadSafe(model, 'hosts');
  if (hostsRead.kind !== 'value' || !isPlainRecordSafe(hostsRead.value)) {
    return false;
  }
  const hosts = hostsRead.value;
  let names: (string | symbol)[];
  try {
    // ECMAScript has no count-only key primitive, so this is one engine-level
    // enumeration, `O(own keys)`, taken before the count bound applies. It
    // includes non-enumerable and symbol keys: a hidden own host entry is a
    // non-local candidate, never ignored.
    names = Reflect.ownKeys(hosts);
  } catch {
    // A Proxy `ownKeys` trap that throws is unreadable, not a machine profile.
    return false;
  }
  if (names.length === 0 || names.length > MAX_NOTIFICATION_HOSTS) {
    return false;
  }
  for (const name of names) {
    if (typeof name !== 'string') {
      return false;
    }
    const hostRead = ownDataReadSafe(hosts, name);
    if (hostRead.kind !== 'value' || !isPlainRecordSafe(hostRead.value)) {
      return false;
    }
    const transport = ownDataReadSafe(hostRead.value, 'transport');
    if (transport.kind !== 'value' || transport.value !== 'local') {
      return false;
    }
  }
  return true;
}

/**
 * Read one own data property through its descriptor without running any
 * getter: `absent` when the key is missing, `accessor` when the property is
 * a getter (refused — never run), `value` otherwise.
 */
function ownDataRead(
  record: Record<string, unknown>,
  key: string,
): { kind: 'absent' } | { kind: 'accessor' } | { kind: 'value'; value: unknown } {
  if (!Object.hasOwn(record, key)) {
    return { kind: 'absent' };
  }
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    return { kind: 'absent' };
  }
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    return { kind: 'accessor' };
  }
  return { kind: 'value', value: descriptor.value };
}

/**
 * The effective owner-notification switch: an explicit `policy.notifications`
 * boolean wins, an absent one defaults on for a single-machine profile (at
 * least one configured host and every host `transport: 'local'`) and off
 * otherwise. Pure and fail-closed: a non-boolean `policy.notifications` or a
 * getter in its place is `false`, never a pass and never a throw.
 */
export function resolveNotificationsEnabled(
  model: Pick<FleetInstallationModel, 'hosts' | 'policy'> | undefined,
): boolean {
  if (!isPlainRecordSafe(model)) {
    return false;
  }
  // An absent `policy` data property falls through to the topology default;
  // an accessor or a malformed value in its place, or a read a Proxy trap
  // throws on, is unreadable and fails closed instead.
  const policyRead = ownDataReadSafe(model, 'policy');
  if (policyRead.kind === 'accessor' || policyRead.kind === 'unreadable') {
    return false;
  }
  if (policyRead.kind === 'value') {
    if (!isPlainRecordSafe(policyRead.value)) {
      return false;
    }
    const read = ownDataReadSafe(policyRead.value, 'notifications');
    if (read.kind === 'accessor' || read.kind === 'unreadable') {
      return false;
    }
    if (read.kind === 'value') {
      return typeof read.value === 'boolean' ? read.value : false;
    }
  }
  return isSingleMachineProfile(model);
}

/**
 * Whether `policy.notifications` is an own data property that is exactly
 * `false`. Reads through descriptors behind the same Proxy and accessor
 * guards as the resolver, so a throwing getter or Proxy trap is `false`
 * here, never an exception: the doctor line uses this instead of reading
 * `model.policy.notifications` a second time.
 */
export function isNotificationsExplicitlyDisabled(
  model: Pick<FleetInstallationModel, 'policy'> | undefined,
): boolean {
  if (!isPlainRecordSafe(model)) {
    return false;
  }
  const policyRead = ownDataReadSafe(model, 'policy');
  if (policyRead.kind !== 'value' || !isPlainRecordSafe(policyRead.value)) {
    return false;
  }
  const read = ownDataReadSafe(policyRead.value, 'notifications');
  return read.kind === 'value' && read.value === false;
}

/** The destructive repair kinds: an opt-in per installation, never a default (D14, D17). */
export const CONDUCTOR_DESTRUCTIVE_REPAIR_KINDS: readonly ConductorReaperRepairKind[] = Object.freeze([
  'orphan-session', 'merged-worktree', 'park-release',
]);

/** Inclusive integer bounds per number, in minutes (K2 brief, decision 4). */
export const CONDUCTOR_MINUTE_BOUNDS = Object.freeze({
  stopGraceMinutes: Object.freeze({ min: 5, max: 480 }),
  phantomRunGraceMinutes: Object.freeze({ min: 1, max: 1440 }),
  fixNoProgressCapMinutes: Object.freeze({ min: 5, max: 240 }),
  reviewSeatUnavailableWindowMinutes: Object.freeze({ min: 5, max: 1440 }),
  intervalMinutes: Object.freeze({ min: 1, max: 1440 }),
  graceMinutes: Object.freeze({ min: 4, max: 1440 }),
  staleStopMinutes: Object.freeze({ min: 5, max: 1440 }),
  approvedTtlMinutes: Object.freeze({ min: 5, max: 10080 }),
});

/** CB41: inclusive bounds and default of `policy.conductor.ciFixRounds`. */
export const CONDUCTOR_CI_FIX_ROUNDS_BOUNDS = Object.freeze({ min: 0, max: 2 });
export const DEFAULT_CONDUCTOR_CI_FIX_ROUNDS = 1;

/** Inclusive bounds and per-tier default of `policy.conductor.reviewFixRounds`. */
export const CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS = Object.freeze({ min: 1, max: 2 });
export const DEFAULT_CONDUCTOR_REVIEW_FIX_ROUNDS = 2;

/** Inclusive bounds of a seat's `contextTokens`. */
export const SEAT_CONTEXT_TOKENS_BOUNDS = Object.freeze({ min: 1_000, max: 10_000_000 });

/** Inclusive bounds of one `policy.unitSize` tier. */
export const UNIT_SIZE_BOUNDS = Object.freeze({
  maxOwnedFiles: Object.freeze({ min: 1, max: 15 }),
  maxChangedLines: Object.freeze({ min: 50, max: 5000 }),
});

/** Default of `policy.conductor.escalationTriage`: automatic escalation triage is off. */
export const DEFAULT_CONDUCTOR_ESCALATION_TRIAGE = 'off' as const;

/** Inclusive bounds of `policy.conductor.escalationCostCapUsd`, in USD. */
export const CONDUCTOR_ESCALATION_COST_CAP_USD_BOUNDS = Object.freeze({ min: 0.5, max: 50 });

/** Default of `policy.conductor.escalationCostCapUsd`: no escalation cost cap. */
export const DEFAULT_CONDUCTOR_ESCALATION_COST_CAP_USD = null;

/** Default of `policy.conductor.autoLandClasses`: no automatic landing classes. */
export const DEFAULT_CONDUCTOR_AUTO_LAND_CLASSES: readonly ('tier-1' | 'tier-2')[] = Object.freeze([]);

/** Inclusive bounds and default of `policy.conductor.maxSeatParks`: seat-unavailable parks of one run before it escalates. */
export const CONDUCTOR_MAX_SEAT_PARKS_BOUNDS = Object.freeze({ min: 1, max: 20 });
export const DEFAULT_CONDUCTOR_MAX_SEAT_PARKS = 3;

/** Inclusive bounds and default of `policy.conductor.waitAttentionHours`. */
export const CONDUCTOR_WAIT_ATTENTION_HOURS_BOUNDS = Object.freeze({ min: 1, max: 168 });
export const DEFAULT_CONDUCTOR_WAIT_ATTENTION_HOURS = 24;

/** Inclusive bounds for the orchestrator tick's pass interval and retention settings. */
export const CONDUCTOR_ORCHESTRATOR_TICK_EVERY_PASSES_BOUNDS = Object.freeze({ min: 1, max: 1000 });
export const CONDUCTOR_ORCHESTRATOR_TICK_TIMEOUT_MINUTES_BOUNDS = Object.freeze({ min: 1, max: 30 });
export const CONDUCTOR_ORCHESTRATOR_TICK_KEEP_DAYS_BOUNDS = Object.freeze({ min: 1, max: 30 });

/** Inclusive bounds for each per-tick action cap. A configuration may only tighten the default. */
export const CONDUCTOR_ORCHESTRATOR_TICK_CAP_BOUNDS: Readonly<
  Record<keyof ConductorOrchestratorTickCaps, Readonly<{ min: number; max: number }>>
> = Object.freeze({
  dispatch: Object.freeze({ min: 0, max: 4 }),
  stop: Object.freeze({ min: 0, max: 3 }),
  resume: Object.freeze({ min: 0, max: 3 }),
  close: Object.freeze({ min: 0, max: 3 }),
  ack: Object.freeze({ min: 0, max: 20 }),
  escalate: Object.freeze({ min: 0, max: 3 }),
});

/** The default per-tick action caps. */
export const DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS: ResolvedConductorOrchestratorTickCaps =
  Object.freeze({
    dispatch: 4,
    stop: 3,
    resume: 3,
    close: 3,
    ack: 20,
    escalate: 3,
  });

/** The largest configured orchestrator-tick chain. */
export const CONDUCTOR_ORCHESTRATOR_TICK_CHAIN_MAX = 4;

/** Whether the text holds a control character (NUL to US, or DEL): none belongs in a clone path. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** The largest configured orchestrator-tick scratch clone path. */
export const CONDUCTOR_ORCHESTRATOR_TICK_CLONE_DIR_MAX_LENGTH = 512;

/**
 * Whether a tick scratch clone path is an absolute, already-normalised path:
 * it is not `/`, has no empty, `.` or `..` segment, no control character, and is at most 512 characters.
 */
export function isConductorOrchestratorTickCloneDir(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= CONDUCTOR_ORCHESTRATOR_TICK_CLONE_DIR_MAX_LENGTH &&
    value.startsWith('/') &&
    value !== '/' &&
    !hasControlCharacter(value) &&
    value
      .slice(1)
      .split('/')
      .every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/** C2: default minutes an approved work order may wait without a run. */
export const DEFAULT_APPROVED_WORK_ORDER_TTL_MINUTES = 120;

/** Inclusive integer bounds for `policy.conductor.reaper.worktrees` (KWp; the plan fixes none). */
export const CONDUCTOR_REAPER_WORKTREE_BOUNDS: Readonly<
  Record<string, Readonly<{ min: number; max: number }>>
> = Object.freeze({
  retentionHours: Object.freeze({ min: 1, max: 8760 }),
  maxRemovalsPerPass: Object.freeze({ min: 1, max: 1000 }),
  passBudgetSeconds: Object.freeze({ min: 1, max: 3600 }),
  gateJobRetentionDays: Object.freeze({ min: 1, max: 365 }),
});

/** Inclusive integer bounds for `policy.conductor.reaper.archive`. */
export const CONDUCTOR_REAPER_ARCHIVE_BOUNDS: Readonly<
  Record<string, Readonly<{ min: number; max: number }>>
> = Object.freeze({
  retentionDays: Object.freeze({ min: 1, max: 3650 }),
  // One minute to seven days: the range a parked release accepts.
  laneParkedMinutes: Object.freeze({ min: 1, max: 10_080 }),
});

/** How long a run is parked before its lane is archived and released, when the policy names no time. */
export const DEFAULT_LANE_PARKED_MINUTES = 120;

/** The bundle destination rule: an absolute directory with no NUL, no `..` segment, at most 4096 characters. */
export function isArchiveDestination(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    value.length <= 4096 &&
    !hasControlCharacter(value) &&
    !value.split('/').includes('..')
  );
}

/** The most extra cleanup roots `worktrees.extraRoots` may list. */
export const EXTRA_ROOTS_MAX = 16;

/** An absolute path with no empty, `.` or `..` segment, no NUL and no trailing slash. */
function isCleanAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 4096 &&
    value.startsWith('/') &&
    !hasControlCharacter(value) &&
    value.slice(1).split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/** An extra cleanup root's directory: a clean absolute path that is not `/`. (Home and the pool root are refused at sweep time.) */
export function isExtraRootPath(value: unknown): value is string {
  return isCleanAbsolutePath(value);
}

const FORGE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;

/**
 * Reads `worktrees.extraRoots`: an array of at most EXTRA_ROOTS_MAX plain `{ path, repository, forge? }` records
 * with clean absolute paths (path is not `/`; the two paths differ; no path repeats). Returns the problems when
 * malformed, never a partial list.
 */
export function readExtraRoots(
  raw: unknown,
): { readonly roots: readonly ConductorReaperExtraRoot[] } | { readonly problems: readonly string[] } {
  if (!Array.isArray(raw)) {
    return { problems: ['must be an array'] };
  }
  if (raw.length > EXTRA_ROOTS_MAX) {
    return { problems: [`must list at most ${EXTRA_ROOTS_MAX} roots`] };
  }
  const problems: string[] = [];
  const roots: ConductorReaperExtraRoot[] = [];
  const seen = new Set<string>();
  raw.forEach((entry: unknown, index) => {
    const at = `[${index}]`;
    if (!isPlainRecord(entry) || hasUnknownKeys(entry, CONDUCTOR_REAPER_EXTRA_ROOT_KEYS)) {
      problems.push(`${at}: must be an object with only path, repository, forge`);
      return;
    }
    const path = readOwnDataProperty(entry, 'path');
    const repository = readOwnDataProperty(entry, 'repository');
    if (!isExtraRootPath(path)) {
      problems.push(`${at}.path: must be an absolute path (not /) with no empty, "." or ".." segment`);
      return;
    }
    if (!isCleanAbsolutePath(repository) || repository === path) {
      problems.push(`${at}.repository: must be an absolute clone path, different from path`);
      return;
    }
    if (seen.has(path)) {
      problems.push(`${at}.path: repeats an earlier root`);
      return;
    }
    seen.add(path);
    let forge: { readonly owner: string; readonly repo: string } | undefined;
    if (Object.hasOwn(entry, 'forge')) {
      const block = readOwnDataProperty(entry, 'forge');
      const owner = isPlainRecord(block) ? readOwnDataProperty(block, 'owner') : undefined;
      const repo = isPlainRecord(block) ? readOwnDataProperty(block, 'repo') : undefined;
      if (
        !isPlainRecord(block) ||
        hasUnknownKeys(block, CONDUCTOR_REAPER_EXTRA_ROOT_FORGE_KEYS) ||
        typeof owner !== 'string' ||
        typeof repo !== 'string' ||
        !FORGE_NAME_RE.test(owner) ||
        !FORGE_NAME_RE.test(repo)
      ) {
        problems.push(`${at}.forge: must be { owner, repo }`);
        return;
      }
      forge = Object.freeze({ owner, repo });
    }
    roots.push(Object.freeze({ path, repository, ...(forge !== undefined ? { forge } : {}) }));
  });
  return problems.length > 0 ? { problems } : { roots: Object.freeze(roots) };
}

/** The most project ids `excludeProjects` may list (a bound on the setting, far above any real installation). */
export const ARCHIVE_EXCLUDE_PROJECTS_MAX = 256;

/** The bundle project-id rule (the use case's own PROJECT_ID): an array of at most 256 distinct ids. */
export function isArchiveProjectIdList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= ARCHIVE_EXCLUDE_PROJECTS_MAX &&
    value.every((id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) &&
    new Set(value).size === value.length
  );
}

/** Inclusive integer bounds for `policy.conductor.reaper.disk` (KWp; the plan fixes none). */
export const CONDUCTOR_REAPER_DISK_BOUNDS: Readonly<
  Record<string, Readonly<{ min: number; max: number }>>
> = Object.freeze({
  minFreePercent: Object.freeze({ min: 0, max: 100 }),
  clearFreePercent: Object.freeze({ min: 0, max: 100 }),
});

function readConductorRepairs(
  value: unknown,
): Readonly<Record<ConductorReaperRepairKind, boolean>> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const repairs: Record<ConductorReaperRepairKind, boolean> = {
    'dead-attempt': false,
    'leaked-slot': false,
    'stale-stop': false,
    'stale-attention': false,
    'merged-worktree': false,
    'park-release': false,
    'orphan-session': false,
  };
  for (const key of Object.keys(value)) {
    const kind = key as ConductorReaperRepairKind;
    if (!CONDUCTOR_REAPER_REPAIR_KINDS.includes(kind)) {
      return undefined;
    }
    const flag = readOwnDataProperty(value, kind);
    if (typeof flag !== 'boolean') {
      return undefined;
    }
    repairs[kind] = flag;
  }
  return Object.freeze(repairs);
}

function readConductorWorktrees(
  value: unknown,
): ResolvedConductorReaperWorktreePolicy | undefined {
  if (!isPlainRecord(value) || hasUnknownKeys(value, CONDUCTOR_REAPER_WORKTREE_KEYS)) {
    return undefined;
  }
  const retentionHours = readBoundedInteger(
    readOwnDataProperty(value, 'retentionHours'),
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.retentionHours,
  );
  if (Object.hasOwn(value, 'retentionHours') && retentionHours === undefined) {
    return undefined;
  }
  const maxRemovalsPerPass = readBoundedInteger(
    readOwnDataProperty(value, 'maxRemovalsPerPass'),
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.maxRemovalsPerPass,
  );
  if (Object.hasOwn(value, 'maxRemovalsPerPass') && maxRemovalsPerPass === undefined) {
    return undefined;
  }
  const passBudgetSeconds = readBoundedInteger(
    readOwnDataProperty(value, 'passBudgetSeconds'),
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.passBudgetSeconds,
  );
  if (Object.hasOwn(value, 'passBudgetSeconds') && passBudgetSeconds === undefined) {
    return undefined;
  }
  const gateJobRetentionDays = readBoundedInteger(
    readOwnDataProperty(value, 'gateJobRetentionDays'),
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.gateJobRetentionDays,
  );
  if (Object.hasOwn(value, 'gateJobRetentionDays') && gateJobRetentionDays === undefined) {
    return undefined;
  }
  let extraRoots: readonly ConductorReaperExtraRoot[] | undefined;
  if (Object.hasOwn(value, 'extraRoots')) {
    const read = readExtraRoots(readOwnDataProperty(value, 'extraRoots'));
    if ('problems' in read) {
      return undefined;
    }
    extraRoots = read.roots;
  }
  return Object.freeze({
    retentionHours: retentionHours ?? 24,
    maxRemovalsPerPass: maxRemovalsPerPass ?? 10,
    passBudgetSeconds: passBudgetSeconds ?? 120,
    gateJobRetentionDays: gateJobRetentionDays ?? 3,
    ...(extraRoots !== undefined && extraRoots.length > 0 ? { extraRoots } : {}),
  });
}

function freshDefaultConductorArchive(): ResolvedConductorReaperArchivePolicy {
  return Object.freeze({ destination: null, retentionDays: 30, excludeProjects: Object.freeze([]) });
}

function readConductorArchive(value: unknown): ResolvedConductorReaperArchivePolicy | undefined {
  if (!isPlainRecord(value) || hasUnknownKeys(value, CONDUCTOR_REAPER_ARCHIVE_KEYS)) {
    return undefined;
  }
  const destination = readOwnDataProperty(value, 'destination');
  if (Object.hasOwn(value, 'destination') && !isArchiveDestination(destination)) {
    return undefined;
  }
  const retentionDays = readBoundedInteger(
    readOwnDataProperty(value, 'retentionDays'),
    CONDUCTOR_REAPER_ARCHIVE_BOUNDS.retentionDays,
  );
  if (Object.hasOwn(value, 'retentionDays') && retentionDays === undefined) {
    return undefined;
  }
  let excludeProjects: readonly string[] = Object.freeze([]);
  if (Object.hasOwn(value, 'excludeProjects')) {
    const raw = readOwnDataProperty(value, 'excludeProjects');
    if (!isArchiveProjectIdList(raw)) {
      return undefined;
    }
    excludeProjects = Object.freeze([...raw]);
  }
  const lanes = readOwnDataProperty(value, 'lanes');
  const laneParkedMinutes = readBoundedInteger(
    readOwnDataProperty(value, 'laneParkedMinutes'),
    CONDUCTOR_REAPER_ARCHIVE_BOUNDS.laneParkedMinutes,
  );
  if (
    (Object.hasOwn(value, 'lanes') && !isExtraRootPath(lanes)) ||
    (Object.hasOwn(value, 'laneParkedMinutes') && (laneParkedMinutes === undefined || !Object.hasOwn(value, 'lanes')))
  ) {
    return undefined;
  }
  return Object.freeze({
    destination: typeof destination === 'string' ? destination : null,
    retentionDays: retentionDays ?? 30,
    excludeProjects,
    ...(typeof lanes === 'string'
      ? { lanes: Object.freeze({ root: lanes, parkedMinutes: laneParkedMinutes ?? DEFAULT_LANE_PARKED_MINUTES }) }
      : {}),
  });
}

function readConductorDisk(value: unknown): ResolvedConductorReaperDiskPolicy | undefined {
  if (!isPlainRecord(value) || hasUnknownKeys(value, CONDUCTOR_REAPER_DISK_KEYS)) {
    return undefined;
  }
  const minFreePercent = readBoundedInteger(
    readOwnDataProperty(value, 'minFreePercent'),
    CONDUCTOR_REAPER_DISK_BOUNDS.minFreePercent,
  );
  if (Object.hasOwn(value, 'minFreePercent') && minFreePercent === undefined) {
    return undefined;
  }
  const clearFreePercent = readBoundedInteger(
    readOwnDataProperty(value, 'clearFreePercent'),
    CONDUCTOR_REAPER_DISK_BOUNDS.clearFreePercent,
  );
  if (Object.hasOwn(value, 'clearFreePercent') && clearFreePercent === undefined) {
    return undefined;
  }
  if ((minFreePercent ?? 15) >= (clearFreePercent ?? 20)) {
    return undefined;
  }
  return Object.freeze({
    minFreePercent: minFreePercent ?? 15,
    clearFreePercent: clearFreePercent ?? 20,
  });
}

function freshDefaultConductorRepairs(): Readonly<Record<ConductorReaperRepairKind, boolean>> {
  return Object.freeze({
    'dead-attempt': false,
    'leaked-slot': false,
    'stale-stop': false,
    'stale-attention': false,
    'merged-worktree': false,
    'park-release': false,
    'orphan-session': false,
  });
}

function freshDefaultConductorWorktrees(): ResolvedConductorReaperWorktreePolicy {
  return Object.freeze({
    retentionHours: 24,
    maxRemovalsPerPass: 10,
    passBudgetSeconds: 120,
    gateJobRetentionDays: 3,
  });
}

function freshDefaultConductorDisk(): ResolvedConductorReaperDiskPolicy {
  return Object.freeze({
    minFreePercent: 15,
    clearFreePercent: 20,
  });
}

function freshDefaultConductorReaper(): ResolvedConductorReaperPolicy {
  return Object.freeze({
    enabled: true,
    intervalMinutes: 10,
    graceMinutes: 5,
    staleStopMinutes: 30,
    repairs: freshDefaultConductorRepairs(),
    worktrees: freshDefaultConductorWorktrees(),
    disk: freshDefaultConductorDisk(),
    archive: freshDefaultConductorArchive(),
  });
}

function readResolvedConductorPremergeMode(
  block: Record<string, unknown>,
): ConductorPremergeMode | undefined {
  if (!Object.hasOwn(block, 'premergeMode')) {
    return 'human-gate';
  }
  const value = readOwnDataProperty(block, 'premergeMode');
  if (value === 'human-gate' || value === 'auto-attest') {
    return value;
  }
  return undefined;
}

function freshDefaultConductorOrchestratorTick(): ResolvedConductorOrchestratorTickPolicy {
  return Object.freeze({
    mode: 'off',
    actEnabled: false,
    effectiveMode: 'off',
    everyPasses: 10,
    chain: Object.freeze([]),
    caps: Object.freeze({ ...DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS }),
    timeoutMinutes: 20,
    keepDays: 7,
    scratch: Object.freeze({}),
    operatorDir: null,
  });
}

function readResolvedOrchestratorTickMode(
  block: Record<string, unknown>,
): ConductorOrchestratorTickMode | undefined {
  const read = ownDataReadSafe(block, 'mode');
  if (read.kind === 'absent') {
    return 'off';
  }
  if (read.kind !== 'value') {
    return undefined;
  }
  if (read.value === 'off' || read.value === 'shadow' || read.value === 'act') {
    return read.value;
  }
  return undefined;
}

function readResolvedOrchestratorTickActEnabled(
  block: Record<string, unknown>,
): { readonly valid: boolean; readonly value: boolean } {
  const read = ownDataReadSafe(block, 'actEnabled');
  if (read.kind === 'absent') {
    return { valid: true, value: false };
  }
  if (read.kind !== 'value' || typeof read.value !== 'boolean') {
    return { valid: false, value: false };
  }
  return { valid: true, value: read.value };
}

function readResolvedOrchestratorTickInteger(
  block: Record<string, unknown>,
  key: string,
  bounds: Readonly<{ min: number; max: number }>,
): { readonly valid: boolean; readonly value: number | undefined } {
  const read = ownDataReadSafe(block, key);
  if (read.kind === 'absent') {
    return { valid: true, value: undefined };
  }
  if (read.kind !== 'value') {
    return { valid: false, value: undefined };
  }
  const value = readBoundedInteger(read.value, bounds);
  if (value === undefined) {
    return { valid: false, value: undefined };
  }
  return { valid: true, value };
}

function readResolvedOrchestratorTickChain(
  block: Record<string, unknown>,
  mode: ConductorOrchestratorTickMode,
): readonly string[] | undefined {
  const read = ownDataReadSafe(block, 'chain');
  if (read.kind === 'absent') {
    return mode === 'off' ? Object.freeze([]) : undefined;
  }
  if (read.kind !== 'value' || !Array.isArray(read.value) || types.isProxy(read.value)) {
    return undefined;
  }
  const value = read.value;
  if (value.length > CONDUCTOR_ORCHESTRATOR_TICK_CHAIN_MAX) {
    return undefined;
  }
  if (mode !== 'off' && value.length === 0) {
    return undefined;
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !('value' in descriptor)) {
      return undefined;
    }
    const seatId = descriptor.value;
    if (typeof seatId !== 'string' || seatId.length === 0 || seen.has(seatId)) {
      return undefined;
    }
    seen.add(seatId);
    chain.push(seatId);
  }
  return Object.freeze(chain);
}

function readResolvedOrchestratorTickCaps(
  block: Record<string, unknown>,
): ResolvedConductorOrchestratorTickCaps | undefined {
  const read = ownDataReadSafe(block, 'caps');
  if (read.kind === 'absent') {
    return DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS;
  }
  if (read.kind !== 'value' || !isPlainRecordSafe(read.value)) {
    return undefined;
  }
  const caps = read.value;
  if (hasUnknownKeys(caps, CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS)) {
    return undefined;
  }
  const values: Record<string, number> = {};
  for (const key of CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS) {
    const valueRead = ownDataReadSafe(caps, key);
    if (valueRead.kind === 'absent') {
      continue;
    }
    if (valueRead.kind !== 'value') {
      return undefined;
    }
    const value = readBoundedInteger(
      valueRead.value,
      CONDUCTOR_ORCHESTRATOR_TICK_CAP_BOUNDS[key as keyof ConductorOrchestratorTickCaps],
    );
    if (value === undefined) {
      return undefined;
    }
    values[key] = value;
  }
  return Object.freeze({
    dispatch: values.dispatch ?? DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS.dispatch,
    stop: values.stop ?? DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS.stop,
    resume: values.resume ?? DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS.resume,
    close: values.close ?? DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS.close,
    ack: values.ack ?? DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS.ack,
    escalate: values.escalate ?? DEFAULT_CONDUCTOR_ORCHESTRATOR_TICK_CAPS.escalate,
  });
}

function readResolvedOrchestratorTickScratch(
  block: Record<string, unknown>,
): ResolvedConductorOrchestratorTickPolicy['scratch'] | undefined {
  const read = ownDataReadSafe(block, 'scratch');
  if (read.kind === 'absent') {
    return Object.freeze({});
  }
  if (read.kind !== 'value' || !isPlainRecordSafe(read.value)) {
    return undefined;
  }
  const scratch = read.value;
  if (hasUnknownKeys(scratch, CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS)) {
    return undefined;
  }
  const entries: Partial<Record<ConductorOrchestratorTickTool, ConductorOrchestratorTickScratchEntry>> = {};
  for (const tool of CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS) {
    const entryRead = ownDataReadSafe(scratch, tool);
    if (entryRead.kind === 'absent') {
      continue;
    }
    if (entryRead.kind !== 'value' || !isPlainRecordSafe(entryRead.value)) {
      return undefined;
    }
    const entry = entryRead.value;
    if (hasUnknownKeys(entry, CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS)) {
      return undefined;
    }
    const hostRead = ownDataReadSafe(entry, 'host');
    const cloneRead = ownDataReadSafe(entry, 'cloneDir');
    if (
      hostRead.kind !== 'value' ||
      typeof hostRead.value !== 'string' ||
      hostRead.value.length === 0 ||
      cloneRead.kind !== 'value' ||
      !isConductorOrchestratorTickCloneDir(cloneRead.value)
    ) {
      return undefined;
    }
    entries[tool as ConductorOrchestratorTickTool] = Object.freeze({
      host: hostRead.value,
      cloneDir: cloneRead.value,
    });
  }
  return Object.freeze(entries);
}

function readResolvedOrchestratorTickOperatorDir(
  block: Record<string, unknown>,
): { readonly valid: boolean; readonly value: string | null } {
  const read = ownDataReadSafe(block, 'operatorDir');
  if (read.kind === 'absent') {
    return { valid: true, value: null };
  }
  if (read.kind !== 'value' || !isConductorOrchestratorTickCloneDir(read.value)) {
    return { valid: false, value: null };
  }
  return { valid: true, value: read.value };
}

function effectiveOrchestratorTickMode(
  mode: ConductorOrchestratorTickMode,
  actEnabled: boolean,
): ConductorOrchestratorTickMode {
  if (mode !== 'act') {
    return mode;
  }
  if (actEnabled) {
    return 'act';
  }
  return 'shadow';
}

function readResolvedConductorOrchestratorTick(
  conductor: Record<string, unknown>,
): ResolvedConductorOrchestratorTickPolicy | undefined {
  const read = ownDataReadSafe(conductor, 'orchestratorTick');
  if (read.kind === 'absent') {
    return freshDefaultConductorOrchestratorTick();
  }
  if (read.kind !== 'value' || !isPlainRecordSafe(read.value)) {
    return undefined;
  }
  const tick = read.value;
  if (hasUnknownKeys(tick, CONDUCTOR_ORCHESTRATOR_TICK_KEYS)) {
    return undefined;
  }
  const mode = readResolvedOrchestratorTickMode(tick);
  if (mode === undefined) {
    return undefined;
  }
  const actEnabledRead = readResolvedOrchestratorTickActEnabled(tick);
  if (!actEnabledRead.valid) {
    return undefined;
  }
  const everyPassesRead = readResolvedOrchestratorTickInteger(
    tick,
    'everyPasses',
    CONDUCTOR_ORCHESTRATOR_TICK_EVERY_PASSES_BOUNDS,
  );
  if (!everyPassesRead.valid) {
    return undefined;
  }
  const chain = readResolvedOrchestratorTickChain(tick, mode);
  if (chain === undefined) {
    return undefined;
  }
  const caps = readResolvedOrchestratorTickCaps(tick);
  if (caps === undefined) {
    return undefined;
  }
  const timeoutRead = readResolvedOrchestratorTickInteger(
    tick,
    'timeoutMinutes',
    CONDUCTOR_ORCHESTRATOR_TICK_TIMEOUT_MINUTES_BOUNDS,
  );
  if (!timeoutRead.valid) {
    return undefined;
  }
  const keepRead = readResolvedOrchestratorTickInteger(
    tick,
    'keepDays',
    CONDUCTOR_ORCHESTRATOR_TICK_KEEP_DAYS_BOUNDS,
  );
  if (!keepRead.valid) {
    return undefined;
  }
  const scratch = readResolvedOrchestratorTickScratch(tick);
  if (scratch === undefined) {
    return undefined;
  }
  const operatorDir = readResolvedOrchestratorTickOperatorDir(tick);
  if (!operatorDir.valid) {
    return undefined;
  }
  const everyPasses = everyPassesRead.value ?? 10;
  const timeoutMinutes = timeoutRead.value ?? 20;
  const keepDays = keepRead.value ?? 7;
  return Object.freeze({
    mode,
    actEnabled: actEnabledRead.value,
    effectiveMode: effectiveOrchestratorTickMode(mode, actEnabledRead.value),
    everyPasses,
    chain,
    caps,
    timeoutMinutes,
    keepDays,
    scratch,
    operatorDir: operatorDir.value,
  });
}

function freshDefaultConductorAutoLandClasses(): readonly ('tier-1' | 'tier-2')[] {
  return Object.freeze([...DEFAULT_CONDUCTOR_AUTO_LAND_CLASSES]);
}

/** The valid auto-landing classes, read from own data properties; a hole, accessor or Proxy is invalid. */
function readResolvedConductorAutoLandClasses(
  value: unknown,
): readonly ('tier-1' | 'tier-2')[] | undefined {
  if (!Array.isArray(value) || types.isProxy(value) || value.length > 2) {
    return undefined;
  }
  const classes: ('tier-1' | 'tier-2')[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !('value' in descriptor)) {
      return undefined;
    }
    const item = descriptor.value;
    if (item !== 'tier-1' && item !== 'tier-2') {
      return undefined;
    }
    if (seen.has(item)) {
      return undefined;
    }
    seen.add(item);
    classes.push(item);
  }
  return Object.freeze(classes);
}

function freshDefaultConductorReviewFixRounds(): ResolvedConductorReviewFixRoundsPolicy {
  return Object.freeze({ tier1: DEFAULT_CONDUCTOR_REVIEW_FIX_ROUNDS, tier2: DEFAULT_CONDUCTOR_REVIEW_FIX_ROUNDS });
}

/** The fix rounds by tier: the default for an absent block or field, `undefined` for a malformed one. */
function readReviewFixRounds(block: Record<string, unknown>): ResolvedConductorReviewFixRoundsPolicy | undefined {
  if (!Object.hasOwn(block, 'reviewFixRounds')) {
    return freshDefaultConductorReviewFixRounds();
  }
  const value = readOwnDataProperty(block, 'reviewFixRounds');
  if (!isPlainRecordSafe(value) || hasUnknownKeys(value, CONDUCTOR_REVIEW_FIX_ROUNDS_KEYS)) {
    return undefined;
  }
  const tierRounds = (tier: 'tier1' | 'tier2'): number | undefined =>
    Object.hasOwn(value, tier)
      ? readBoundedInteger(readOwnDataProperty(value, tier), CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS)
      : DEFAULT_CONDUCTOR_REVIEW_FIX_ROUNDS;
  const tier1 = tierRounds('tier1');
  const tier2 = tierRounds('tier2');
  return tier1 === undefined || tier2 === undefined ? undefined : Object.freeze({ tier1, tier2 });
}

function freshDefaultConductorPolicy(): ResolvedConductorPolicy {
  return Object.freeze({
    enabled: false,
    stopGraceMinutes: 45,
    phantomRunGraceMinutes: 15,
    fixNoProgressCapMinutes: 25,
    reviewSeatUnavailableWindowMinutes: 120,
    codeReviewBesideBriefCheck: false,
    premergeMode: 'human-gate',
    escalationTriage: DEFAULT_CONDUCTOR_ESCALATION_TRIAGE,
    escalationCostCapUsd: DEFAULT_CONDUCTOR_ESCALATION_COST_CAP_USD,
    autoLandClasses: freshDefaultConductorAutoLandClasses(),
    ciFixRounds: DEFAULT_CONDUCTOR_CI_FIX_ROUNDS,
    slowSuites: 'local',
    reviewFixRounds: freshDefaultConductorReviewFixRounds(),
    maxSeatParks: DEFAULT_CONDUCTOR_MAX_SEAT_PARKS,
    waitAttentionHours: DEFAULT_CONDUCTOR_WAIT_ATTENTION_HOURS,
    gateSequence: false,
    detachedReviews: false,
    orchestratorTick: freshDefaultConductorOrchestratorTick(),
    reaper: freshDefaultConductorReaper(),
    workOrders: Object.freeze({ approvedTtlMinutes: DEFAULT_APPROVED_WORK_ORDER_TTL_MINUTES }),
  });
}

/**
 * The conductor for an installation without `policy.conductor`: off; the reaper reports on
 * its default schedule and repairs nothing (D12, D13, D14). Deeply frozen.
 */
export const DEFAULT_CONDUCTOR_POLICY: ResolvedConductorPolicy = freshDefaultConductorPolicy();

/**
 * The effective conductor policy: the block's own data properties with every absent optional
 * field defaulted, only when every present block is a plain record with only known keys, a
 * boolean `enabled`, and well-formed optional fields (booleans, integers within
 * CONDUCTOR_MINUTE_BOUNDS / CONDUCTOR_REAPER_WORKTREE_BOUNDS / CONDUCTOR_REAPER_DISK_BOUNDS,
 * only known repair kinds, and an ordered disk pair); absent or malformed anywhere is the
 * whole default (off, report-only). Always a fresh, deeply frozen object with the keys in
 * canonical order.
 */
export function resolveConductorPolicy(policy: PolicySection | undefined): ResolvedConductorPolicy {
  if (!isPlainRecord(policy) || !Object.hasOwn(policy, 'conductor')) {
    return freshDefaultConductorPolicy();
  }
  const block = readOwnDataProperty(policy, 'conductor');
  if (!isPlainRecordSafe(block) || hasUnknownKeys(block, CONDUCTOR_KEYS)) {
    return freshDefaultConductorPolicy();
  }
  const enabled = readOwnDataProperty(block, 'enabled');
  if (typeof enabled !== 'boolean') {
    return freshDefaultConductorPolicy();
  }
  const stopGraceMinutes = readBoundedInteger(
    readOwnDataProperty(block, 'stopGraceMinutes'),
    CONDUCTOR_MINUTE_BOUNDS.stopGraceMinutes,
  );
  if (Object.hasOwn(block, 'stopGraceMinutes') && stopGraceMinutes === undefined) {
    return freshDefaultConductorPolicy();
  }
  const phantomRunGraceMinutes = readBoundedInteger(
    readOwnDataProperty(block, 'phantomRunGraceMinutes'),
    CONDUCTOR_MINUTE_BOUNDS.phantomRunGraceMinutes,
  );
  if (Object.hasOwn(block, 'phantomRunGraceMinutes') && phantomRunGraceMinutes === undefined) {
    return freshDefaultConductorPolicy();
  }
  const fixNoProgressCapMinutes = readBoundedInteger(
    readOwnDataProperty(block, 'fixNoProgressCapMinutes'),
    CONDUCTOR_MINUTE_BOUNDS.fixNoProgressCapMinutes,
  );
  if (Object.hasOwn(block, 'fixNoProgressCapMinutes') && fixNoProgressCapMinutes === undefined) {
    return freshDefaultConductorPolicy();
  }
  const reviewSeatUnavailableWindowMinutes = readBoundedInteger(
    readOwnDataProperty(block, 'reviewSeatUnavailableWindowMinutes'),
    CONDUCTOR_MINUTE_BOUNDS.reviewSeatUnavailableWindowMinutes,
  );
  if (Object.hasOwn(block, 'reviewSeatUnavailableWindowMinutes') && reviewSeatUnavailableWindowMinutes === undefined) {
    return freshDefaultConductorPolicy();
  }
  const codeReviewBesideBriefCheck = readOwnDataProperty(block, 'codeReviewBesideBriefCheck');
  if (Object.hasOwn(block, 'codeReviewBesideBriefCheck') && typeof codeReviewBesideBriefCheck !== 'boolean') {
    return freshDefaultConductorPolicy();
  }
  const premergeMode = readResolvedConductorPremergeMode(block);
  if (premergeMode === undefined) {
    return freshDefaultConductorPolicy();
  }
  const slowSuites = Object.hasOwn(block, 'slowSuites') ? readOwnDataProperty(block, 'slowSuites') : 'local';
  if (slowSuites !== 'local' && slowSuites !== 'ci') {
    return freshDefaultConductorPolicy();
  }
  const escalationTriageRead = ownDataReadSafe(block, 'escalationTriage');
  if (escalationTriageRead.kind === 'accessor' || escalationTriageRead.kind === 'unreadable') {
    return freshDefaultConductorPolicy();
  }
  let escalationTriage: 'off' | 'on' = DEFAULT_CONDUCTOR_ESCALATION_TRIAGE;
  if (escalationTriageRead.kind === 'value') {
    if (escalationTriageRead.value !== 'off' && escalationTriageRead.value !== 'on') {
      return freshDefaultConductorPolicy();
    }
    escalationTriage = escalationTriageRead.value;
  }
  const escalationCostCapUsdRead = ownDataReadSafe(block, 'escalationCostCapUsd');
  if (escalationCostCapUsdRead.kind === 'accessor' || escalationCostCapUsdRead.kind === 'unreadable') {
    return freshDefaultConductorPolicy();
  }
  let escalationCostCapUsd: number | null = DEFAULT_CONDUCTOR_ESCALATION_COST_CAP_USD;
  if (escalationCostCapUsdRead.kind === 'value') {
    const value = escalationCostCapUsdRead.value;
    if (value === null) {
      escalationCostCapUsd = null;
    } else if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= CONDUCTOR_ESCALATION_COST_CAP_USD_BOUNDS.min &&
      value <= CONDUCTOR_ESCALATION_COST_CAP_USD_BOUNDS.max
    ) {
      escalationCostCapUsd = value;
    } else {
      return freshDefaultConductorPolicy();
    }
  }
  const autoLandClassesRead = ownDataReadSafe(block, 'autoLandClasses');
  if (autoLandClassesRead.kind === 'accessor' || autoLandClassesRead.kind === 'unreadable') {
    return freshDefaultConductorPolicy();
  }
  let autoLandClasses = freshDefaultConductorAutoLandClasses();
  if (autoLandClassesRead.kind === 'value') {
    const classes = readResolvedConductorAutoLandClasses(autoLandClassesRead.value);
    if (classes === undefined) {
      return freshDefaultConductorPolicy();
    }
    autoLandClasses = classes;
  }
  const ciFixRounds = readBoundedInteger(
    readOwnDataProperty(block, 'ciFixRounds'),
    CONDUCTOR_CI_FIX_ROUNDS_BOUNDS,
  );
  if (Object.hasOwn(block, 'ciFixRounds') && ciFixRounds === undefined) {
    return freshDefaultConductorPolicy();
  }
  const reviewFixRounds = readReviewFixRounds(block);
  if (reviewFixRounds === undefined) {
    return freshDefaultConductorPolicy();
  }
  const maxSeatParks = readBoundedInteger(
    readOwnDataProperty(block, 'maxSeatParks'),
    CONDUCTOR_MAX_SEAT_PARKS_BOUNDS,
  );
  if (Object.hasOwn(block, 'maxSeatParks') && maxSeatParks === undefined) {
    return freshDefaultConductorPolicy();
  }
  const waitAttentionHours = readBoundedInteger(
    readOwnDataProperty(block, 'waitAttentionHours'),
    CONDUCTOR_WAIT_ATTENTION_HOURS_BOUNDS,
  );
  if (Object.hasOwn(block, 'waitAttentionHours') && waitAttentionHours === undefined) {
    return freshDefaultConductorPolicy();
  }
  const gateSequence = readOwnDataProperty(block, 'gateSequence');
  if (Object.hasOwn(block, 'gateSequence') && typeof gateSequence !== 'boolean') {
    return freshDefaultConductorPolicy();
  }
  const detachedReviews = readOwnDataProperty(block, 'detachedReviews');
  if (Object.hasOwn(block, 'detachedReviews') && typeof detachedReviews !== 'boolean') {
    return freshDefaultConductorPolicy();
  }
  const orchestratorTick = readResolvedConductorOrchestratorTick(block);
  if (orchestratorTick === undefined) {
    return freshDefaultConductorPolicy();
  }
  let approvedTtlMinutes: number | undefined;
  if (Object.hasOwn(block, 'workOrders')) {
    const workOrders = readOwnDataProperty(block, 'workOrders');
    if (!isPlainRecord(workOrders)) {
      return freshDefaultConductorPolicy();
    }
    approvedTtlMinutes = readBoundedInteger(
      readOwnDataProperty(workOrders, 'approvedTtlMinutes'),
      CONDUCTOR_MINUTE_BOUNDS.approvedTtlMinutes,
    );
    if (Object.hasOwn(workOrders, 'approvedTtlMinutes') && approvedTtlMinutes === undefined) {
      return freshDefaultConductorPolicy();
    }
  }
  let reaper: ResolvedConductorReaperPolicy | undefined;
  if (Object.hasOwn(block, 'reaper')) {
    const reaperValue = readOwnDataProperty(block, 'reaper');
    if (!isPlainRecord(reaperValue) || hasUnknownKeys(reaperValue, CONDUCTOR_REAPER_KEYS)) {
      return freshDefaultConductorPolicy();
    }
    const reaperEnabled = readOwnDataProperty(reaperValue, 'enabled');
    if (typeof reaperEnabled !== 'boolean') {
      return freshDefaultConductorPolicy();
    }
    const intervalMinutes = readBoundedInteger(
      readOwnDataProperty(reaperValue, 'intervalMinutes'),
      CONDUCTOR_MINUTE_BOUNDS.intervalMinutes,
    );
    if (Object.hasOwn(reaperValue, 'intervalMinutes') && intervalMinutes === undefined) {
      return freshDefaultConductorPolicy();
    }
    const graceMinutes = readBoundedInteger(
      readOwnDataProperty(reaperValue, 'graceMinutes'),
      CONDUCTOR_MINUTE_BOUNDS.graceMinutes,
    );
    if (Object.hasOwn(reaperValue, 'graceMinutes') && graceMinutes === undefined) {
      return freshDefaultConductorPolicy();
    }
    const staleStopMinutes = readBoundedInteger(
      readOwnDataProperty(reaperValue, 'staleStopMinutes'),
      CONDUCTOR_MINUTE_BOUNDS.staleStopMinutes,
    );
    if (Object.hasOwn(reaperValue, 'staleStopMinutes') && staleStopMinutes === undefined) {
      return freshDefaultConductorPolicy();
    }
    let repairs: Readonly<Record<ConductorReaperRepairKind, boolean>> | undefined;
    if (Object.hasOwn(reaperValue, 'repairs')) {
      repairs = readConductorRepairs(readOwnDataProperty(reaperValue, 'repairs'));
      if (repairs === undefined) {
        return freshDefaultConductorPolicy();
      }
    }
    let worktrees: ResolvedConductorReaperWorktreePolicy | undefined;
    if (Object.hasOwn(reaperValue, 'worktrees')) {
      worktrees = readConductorWorktrees(readOwnDataProperty(reaperValue, 'worktrees'));
      if (worktrees === undefined) {
        return freshDefaultConductorPolicy();
      }
    }
    let disk: ResolvedConductorReaperDiskPolicy | undefined;
    if (Object.hasOwn(reaperValue, 'disk')) {
      disk = readConductorDisk(readOwnDataProperty(reaperValue, 'disk'));
      if (disk === undefined) {
        return freshDefaultConductorPolicy();
      }
    }
    let archive: ResolvedConductorReaperArchivePolicy | undefined;
    if (Object.hasOwn(reaperValue, 'archive')) {
      archive = readConductorArchive(readOwnDataProperty(reaperValue, 'archive'));
      if (archive === undefined) {
        return freshDefaultConductorPolicy();
      }
    }
    reaper = Object.freeze({
      enabled: reaperEnabled,
      intervalMinutes: intervalMinutes ?? 10,
      graceMinutes: graceMinutes ?? 5,
      staleStopMinutes: staleStopMinutes ?? 30,
      repairs: repairs ?? freshDefaultConductorRepairs(),
      worktrees: worktrees ?? freshDefaultConductorWorktrees(),
      disk: disk ?? freshDefaultConductorDisk(),
      archive: archive ?? freshDefaultConductorArchive(),
    });
  }
  return Object.freeze({
    enabled,
    stopGraceMinutes: stopGraceMinutes ?? 45,
    phantomRunGraceMinutes: phantomRunGraceMinutes ?? 15,
    fixNoProgressCapMinutes: fixNoProgressCapMinutes ?? 25,
    reviewSeatUnavailableWindowMinutes: reviewSeatUnavailableWindowMinutes ?? 120,
    codeReviewBesideBriefCheck: codeReviewBesideBriefCheck === true,
    premergeMode,
    escalationTriage,
    escalationCostCapUsd,
    autoLandClasses,
    ciFixRounds: ciFixRounds ?? DEFAULT_CONDUCTOR_CI_FIX_ROUNDS,
    slowSuites,
    reviewFixRounds,
    maxSeatParks: maxSeatParks ?? DEFAULT_CONDUCTOR_MAX_SEAT_PARKS,
    waitAttentionHours: waitAttentionHours ?? DEFAULT_CONDUCTOR_WAIT_ATTENTION_HOURS,
    gateSequence: gateSequence === true,
    detachedReviews: detachedReviews === true,
    orchestratorTick,
    reaper: reaper ?? freshDefaultConductorReaper(),
    workOrders: Object.freeze({ approvedTtlMinutes: approvedTtlMinutes ?? DEFAULT_APPROVED_WORK_ORDER_TTL_MINUTES }),
  });
}

/** Inclusive integer bounds for `policy.board` (WB6p). The first three mirror
 * work-execution's `isValidPolicy` (work-board.ts:172-176); forgeSyncMinutes
 * mirrors the conductor's intervalMinutes (WB7c consumes it). */
export const BOARD_BOUNDS: Readonly<
  Record<string, Readonly<{ min: number; max: number }>>
> = Object.freeze({
  forgeStaleMinutes: Object.freeze({ min: 1, max: 1440 }),
  declarationTtlMinutes: Object.freeze({ min: 1, max: 10080 }),
  doneWindowDays: Object.freeze({ min: 1, max: 3650 }),
  forgeSyncMinutes: Object.freeze({ min: 1, max: 1440 }),
});

/** The board policy for an installation without `policy.board` (WB6p):
 * the plan's defaults (D3, D6, §3.4; forgeSyncMinutes per WB7c). Deeply frozen. */
export const DEFAULT_BOARD_POLICY: ResolvedBoardPolicy = Object.freeze({
  forgeStaleMinutes: 15,
  declarationTtlMinutes: 90,
  doneWindowDays: 14,
  forgeSyncMinutes: 10,
});

export interface ResolvedBoardPolicy {
  readonly forgeStaleMinutes: number;
  readonly declarationTtlMinutes: number;
  readonly doneWindowDays: number;
  readonly forgeSyncMinutes: number;
}

function freshDefaultBoardPolicy(): ResolvedBoardPolicy {
  return Object.freeze({ ...DEFAULT_BOARD_POLICY });
}

/**
 * The effective board policy: the block's own data properties with every
 * absent field defaulted, only when the block is a plain record with only
 * known keys and every present field is an integer within BOARD_BOUNDS;
 * absent or malformed anywhere is the whole default (fail closed). Always a
 * fresh, frozen object with the keys in canonical order.
 */
export function resolveBoardPolicy(policy: PolicySection | undefined): ResolvedBoardPolicy {
  if (!isPlainRecord(policy) || !Object.hasOwn(policy, 'board')) {
    return freshDefaultBoardPolicy();
  }
  const block = readOwnDataProperty(policy, 'board');
  if (!isPlainRecord(block) || hasUnknownKeys(block, BOARD_KEYS)) {
    return freshDefaultBoardPolicy();
  }
  const values: Record<string, number> = {};
  for (const key of BOARD_KEYS) {
    const value = readBoundedInteger(readOwnDataProperty(block, key), BOARD_BOUNDS[key]);
    if (Object.hasOwn(block, key) && value === undefined) {
      return freshDefaultBoardPolicy();
    }
    if (value !== undefined) {
      values[key] = value;
    }
  }
  return Object.freeze({
    forgeStaleMinutes: values.forgeStaleMinutes ?? DEFAULT_BOARD_POLICY.forgeStaleMinutes,
    declarationTtlMinutes: values.declarationTtlMinutes ?? DEFAULT_BOARD_POLICY.declarationTtlMinutes,
    doneWindowDays: values.doneWindowDays ?? DEFAULT_BOARD_POLICY.doneWindowDays,
    forgeSyncMinutes: values.forgeSyncMinutes ?? DEFAULT_BOARD_POLICY.forgeSyncMinutes,
  });
}

/** Inclusive bounds for `policy.merge.repos` and `policy.daemon` (daemon tick plan D-DT9; lane DTP). */
export const MERGE_POLICY_BOUNDS = Object.freeze({
  repositories: Object.freeze({ min: 0, max: 256 }),
  keyPartLength: Object.freeze({ min: 1, max: 100 }),
  projectIdLength: Object.freeze({ min: 1, max: 128 }),
  requiredContexts: Object.freeze({ min: 1, max: 16 }),
  requiredContextLength: Object.freeze({ min: 1, max: 64 }),
  macosProcedureLength: Object.freeze({ min: 1, max: 200 }),
  maxAttempts: Object.freeze({ min: 1, max: 32 }),
  /** EV1a: GitHub login bounds (1-39 characters). */
  premergePosterLoginLength: Object.freeze({ min: 1, max: 39 }),
  checksGraceMinutes: Object.freeze({ min: 1, max: 1440 }),
  holdConfidence: Object.freeze({ min: 0, max: 1 }),
  intervalSeconds: Object.freeze({ min: 10, max: 3600 }),
  budgetSeconds: Object.freeze({ min: 5, max: 600 }),
  settleSeconds: Object.freeze({ min: 0, max: 600 }),
  stallAfterMinutes: Object.freeze({ min: 1, max: 1440 }),
  autoResumeMax: Object.freeze({ min: 0, max: 32 }),
  /** CO22: per-repository prepare argv bounds. */
  prepareMaxArgs: 32,
  prepareArgMaxLength: 256,
});

/** The defaults of an absent `policy.daemon` (D-DT9). */
export const DEFAULT_MERGE_DAEMON_POLICY: ResolvedMergeDaemonPolicy = Object.freeze({
  intervalSeconds: 60,
  budgetSeconds: 45,
  settleSeconds: 20,
  chainRefresh: 'shadow',
  stallAfterMinutes: 30,
  autoResumeMax: 2,
});

/**
 * The per-repository defaults. `shadow` is `true` (the manifest contract wins over the daemon tick
 * plan's "absent shadow = false"); `checksGraceMinutes` 30 and the `maxAttempts` bound 32 are lane
 * decisions, the plan fixing only the default 9.
 */
export const DEFAULT_MERGE_REPOSITORY_SETTINGS = Object.freeze({
  shadow: true,
  unattended: false,
  requiredContexts: Object.freeze(['gate', 'premerge']) as readonly string[],
  updateBranch: false,
  macosProcedure: null,
  maxAttempts: 9,
  checksGraceMinutes: 30,
  veto: Object.freeze({ mode: 'off' as MergeVetoMode, holdConfidence: 0.8 as number }),
});

const MERGE_VETO_MODES: ReadonlySet<string> = new Set(['off', 'shadow', 'live']);
const MERGE_REPOSITORY_KEY_PATTERN = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;

/**
 * EV1a: a GitHub login is 1-39 characters of `A-Za-z0-9-` with no leading or
 * trailing hyphen and no consecutive hyphens. The pattern is built as runs of
 * alphanumerics joined by single hyphens, so a hyphen always separates two
 * alphanumeric characters. Backtracking is bounded: the segments' classes are
 * disjoint (`[A-Za-z0-9]` never matches the literal `-`), and `isValidGithubLogin`
 * enforces the 39-character bound with an O(1) length check before the regex runs.
 */
const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

/**
 * EV1a: whether `value` is a valid GitHub login. The length check runs first
 * (O(1)), so an enormous string is refused before the regex ever executes.
 */
export function isValidGithubLogin(value: string): boolean {
  if (value.length < MERGE_POLICY_BOUNDS.premergePosterLoginLength.min ||
      value.length > MERGE_POLICY_BOUNDS.premergePosterLoginLength.max) {
    return false;
  }
  return GITHUB_LOGIN_PATTERN.test(value);
}

/**
 * CO22: a prepare token never carries whitespace, an ASCII control character,
 * or a shell metacharacter, operator, quoting or expansion character — the
 * argv is executed directly, never through a shell, so no token may need
 * quoting. The same regex backs `parse.ts` and the policy reader.
 */
// The control-character range is the point of the check (an argv token never
// carries one), so the no-control-regex lint rule is disabled on purpose.
export const PREPARE_FORBIDDEN_CHAR_RE =
  // eslint-disable-next-line no-control-regex
  /[\s\u0000-\u001f\u007f;&|`$<>()\\'"*?!~#{}[\]]/u;
/** CO22: `argv[0]` never traverses a parent directory. */
export const PREPARE_PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;

/** The owner and repo of a `policy.merge.repos` key, or undefined when the key is not `<owner>/<repo>`. */
export function parseMergeRepositoryKey(
  key: string,
): { readonly owner: string; readonly repo: string } | undefined {
  const match = MERGE_REPOSITORY_KEY_PATTERN.exec(key);
  if (match === null) {
    return undefined;
  }
  const [, owner, repo] = match;
  const bounds = MERGE_POLICY_BOUNDS.keyPartLength;
  for (const part of [owner, repo]) {
    if (part.length < bounds.min || part.length > bounds.max || part === '.' || part === '..') {
      return undefined;
    }
  }
  return { owner, repo };
}

type MergeReadFailure = { readonly ok: false; readonly reason: string };
type MergeReadResult<T> = { readonly ok: true; readonly value: T } | MergeReadFailure;

const MERGE_INVALID: MergeReadFailure = Object.freeze({ ok: false, reason: 'policy-merge-invalid' });
const MERGE_SECRET: MergeReadFailure = Object.freeze({ ok: false, reason: 'policy-secret-shape' });
const MERGE_TOO_LARGE: MergeReadFailure = Object.freeze({ ok: false, reason: 'policy-too-large' });
const DAEMON_INVALID: MergeReadFailure = Object.freeze({ ok: false, reason: 'policy-daemon-invalid' });

function mergeOk<T>(value: T): MergeReadResult<T> {
  return { ok: true, value };
}

/** A string within the length bounds that is not blank; a secret-shaped string is its own refusal. */
function readMergeString(
  value: unknown,
  bounds: Readonly<{ min: number; max: number }>,
): MergeReadResult<string> {
  if (typeof value !== 'string') {
    return MERGE_INVALID;
  }
  if (containsSecretShape(value)) {
    return MERGE_SECRET;
  }
  if (value.length < bounds.min || value.length > bounds.max || value.trim() === '') {
    return MERGE_INVALID;
  }
  return mergeOk(value);
}

function readMergeRequiredContexts(value: unknown): MergeReadResult<readonly string[]> {
  if (!Array.isArray(value)) {
    return MERGE_INVALID;
  }
  const bounds = MERGE_POLICY_BOUNDS.requiredContexts;
  if (value.length < bounds.min || value.length > bounds.max) {
    return MERGE_INVALID;
  }
  const contexts: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const read = readMergeString(
      readOwnDataProperty(value as unknown as Record<string, unknown>, String(index)),
      MERGE_POLICY_BOUNDS.requiredContextLength,
    );
    if (!read.ok) {
      return read;
    }
    if (contexts.includes(read.value)) {
      return MERGE_INVALID;
    }
    contexts.push(read.value);
  }
  return mergeOk(Object.freeze(contexts));
}

/**
 * CO22: validate a per-project prepare argv. Absent stays absent; anything
 * else must be an own-data-property array of 1..32 non-blank tokens of at
 * most 256 characters each, without whitespace, control characters or shell
 * metacharacters, whose first token is an executable name or path (no flag
 * prefix, no `..` traversal, no secret shape). Array length is checked before
 * iterating, so an adversarial array fails in O(1) without scanning elements;
 * a getter never runs because indices are read through the own-data-property
 * descriptor. On any violation the whole argv is refused, never passed
 * through partially.
 */
function readPrepareArgv(raw: unknown): MergeReadResult<readonly string[] | undefined> {
  if (raw === undefined) {
    return mergeOk(undefined);
  }
  if (!Array.isArray(raw)) {
    return MERGE_INVALID;
  }
  if (raw.length < 1 || raw.length > MERGE_POLICY_BOUNDS.prepareMaxArgs) {
    return MERGE_INVALID;
  }
  const argv: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, index);
    const item: unknown = descriptor?.value;
    if (descriptor === undefined || !('value' in descriptor)) {
      return MERGE_INVALID;
    }
    if (
      typeof item !== 'string' ||
      item.trim().length === 0 ||
      item.length > MERGE_POLICY_BOUNDS.prepareArgMaxLength
    ) {
      return MERGE_INVALID;
    }
    if (containsSecretShape(item)) {
      return MERGE_SECRET;
    }
    if (PREPARE_FORBIDDEN_CHAR_RE.test(item)) {
      return MERGE_INVALID;
    }
    if (
      index === 0 &&
      (item.startsWith('-') || item === '.' || item === '..' || PREPARE_PARENT_TRAVERSAL_RE.test(item))
    ) {
      return MERGE_INVALID;
    }
    argv.push(item);
  }
  return mergeOk(Object.freeze(argv));
}

function readMergeVeto(
  value: unknown,
): MergeReadResult<{ readonly mode: MergeVetoMode; readonly holdConfidence: number }> {
  if (!isPlainRecord(value) || hasUnknownKeys(value, MERGE_VETO_KEYS)) {
    return MERGE_INVALID;
  }
  let mode: MergeVetoMode = DEFAULT_MERGE_REPOSITORY_SETTINGS.veto.mode;
  if (Object.hasOwn(value, 'mode')) {
    const written = readOwnDataProperty(value, 'mode');
    if (typeof written !== 'string' || !MERGE_VETO_MODES.has(written)) {
      return MERGE_INVALID;
    }
    mode = written as MergeVetoMode;
  }
  let holdConfidence = DEFAULT_MERGE_REPOSITORY_SETTINGS.veto.holdConfidence;
  if (Object.hasOwn(value, 'holdConfidence')) {
    const written = readOwnDataProperty(value, 'holdConfidence');
    const bounds = MERGE_POLICY_BOUNDS.holdConfidence;
    if (
      typeof written !== 'number' ||
      !Number.isFinite(written) ||
      written < bounds.min ||
      written > bounds.max
    ) {
      return MERGE_INVALID;
    }
    holdConfidence = written;
  }
  return mergeOk(Object.freeze({ mode, holdConfidence }));
}

function readMergeBoolean(
  entry: Record<string, unknown>,
  key: string,
  fallback: boolean,
): MergeReadResult<boolean> {
  if (!Object.hasOwn(entry, key)) {
    return mergeOk(fallback);
  }
  const written = readOwnDataProperty(entry, key);
  return typeof written === 'boolean' ? mergeOk(written) : MERGE_INVALID;
}

function readMergeInteger(
  entry: Record<string, unknown>,
  key: string,
  bounds: Readonly<{ min: number; max: number }>,
  fallback: number,
): MergeReadResult<number> {
  if (!Object.hasOwn(entry, key)) {
    return mergeOk(fallback);
  }
  const written = readBoundedInteger(readOwnDataProperty(entry, key), bounds);
  return written === undefined ? MERGE_INVALID : mergeOk(written);
}

function readMergeContextsField(
  entry: Record<string, unknown>,
  fallback: readonly string[],
): MergeReadResult<readonly string[]> {
  if (!Object.hasOwn(entry, 'requiredContexts')) {
    return mergeOk(Object.freeze([...fallback]));
  }
  return readMergeRequiredContexts(readOwnDataProperty(entry, 'requiredContexts'));
}

function readMergeMacosField(
  entry: Record<string, unknown>,
  fallback: string | null,
): MergeReadResult<string | null> {
  if (!Object.hasOwn(entry, 'macosProcedure')) {
    return mergeOk(fallback);
  }
  return readMergeString(
    readOwnDataProperty(entry, 'macosProcedure'),
    MERGE_POLICY_BOUNDS.macosProcedureLength,
  );
}

/**
 * EV1a: `premergePosterLogin` is absent-preserving like `prepare` — omitted on
 * the resolved entry when the written entry omits it, so an installation
 * without the key keeps a byte-identical `mergePolicyRevision`. The value is
 * read through its own data property, so a getter never runs.
 */
function readMergePremergePosterLoginField(
  entry: Record<string, unknown>,
): MergeReadResult<string | undefined> {
  if (!Object.hasOwn(entry, 'premergePosterLogin')) {
    return mergeOk(undefined);
  }
  const value = readOwnDataProperty(entry, 'premergePosterLogin');
  if (typeof value !== 'string') {
    return MERGE_INVALID;
  }
  // Cost bound: the length check inside `isValidGithubLogin` is O(1) and runs
  // before the O(n) secret scan, so an enormous string never reaches
  // `containsSecretShape`.
  if (!isValidGithubLogin(value)) {
    return MERGE_INVALID;
  }
  if (containsSecretShape(value)) {
    return MERGE_SECRET;
  }
  return mergeOk(value);
}

/**
 * F223B-B2: `landAdoption` is absent-preserving; present, it must be one of off, shadow, live
 * (anything else is `policy-merge-invalid`, never read as off). Read through its own data property.
 */
function readMergeLandAdoptionField(
  entry: Record<string, unknown>,
): MergeReadResult<MergeLandAdoptionMode | undefined> {
  if (!Object.hasOwn(entry, 'landAdoption')) {
    return mergeOk(undefined);
  }
  const value = readOwnDataProperty(entry, 'landAdoption');
  if (value === 'off' || value === 'shadow' || value === 'live') {
    return mergeOk(value);
  }
  return MERGE_INVALID;
}

function readMergeVetoField(
  entry: Record<string, unknown>,
  fallback: { readonly mode: MergeVetoMode; readonly holdConfidence: number },
): MergeReadResult<{ readonly mode: MergeVetoMode; readonly holdConfidence: number }> {
  if (!Object.hasOwn(entry, 'veto')) {
    return mergeOk(Object.freeze({ ...fallback }));
  }
  return readMergeVeto(readOwnDataProperty(entry, 'veto'));
}

function readMergeRepository(
  repositoryKey: string,
  entry: unknown,
): MergeReadResult<ResolvedMergeRepositoryPolicy> {
  if (containsSecretShape(repositoryKey)) {
    return MERGE_SECRET;
  }
  const parts = parseMergeRepositoryKey(repositoryKey);
  if (parts === undefined || !isPlainRecord(entry) || hasUnknownKeys(entry, MERGE_REPO_KEYS)) {
    return MERGE_INVALID;
  }
  const defaults = DEFAULT_MERGE_REPOSITORY_SETTINGS;
  const projectId = readMergeString(
    readOwnDataProperty(entry, 'projectId'),
    MERGE_POLICY_BOUNDS.projectIdLength,
  );
  if (!projectId.ok) {
    return projectId;
  }
  const shadow = readMergeBoolean(entry, 'shadow', defaults.shadow);
  if (!shadow.ok) {
    return shadow;
  }
  const unattended = readMergeBoolean(entry, 'unattended', defaults.unattended);
  if (!unattended.ok) {
    return unattended;
  }
  const updateBranch = readMergeBoolean(entry, 'updateBranch', defaults.updateBranch);
  if (!updateBranch.ok) {
    return updateBranch;
  }
  const requiredContexts = readMergeContextsField(entry, defaults.requiredContexts);
  if (!requiredContexts.ok) {
    return requiredContexts;
  }
  const macosProcedure = readMergeMacosField(entry, defaults.macosProcedure);
  if (!macosProcedure.ok) {
    return macosProcedure;
  }
  const maxAttempts = readMergeInteger(
    entry,
    'maxAttempts',
    MERGE_POLICY_BOUNDS.maxAttempts,
    defaults.maxAttempts,
  );
  if (!maxAttempts.ok) {
    return maxAttempts;
  }
  const checksGraceMinutes = readMergeInteger(
    entry,
    'checksGraceMinutes',
    MERGE_POLICY_BOUNDS.checksGraceMinutes,
    defaults.checksGraceMinutes,
  );
  if (!checksGraceMinutes.ok) {
    return checksGraceMinutes;
  }
  const veto = readMergeVetoField(entry, defaults.veto);
  if (!veto.ok) {
    return veto;
  }
  // CO22: `prepare` is absent-preserving — omitted on the resolved entry when
  // the written entry omits it, a frozen argv when present.
  const prepare = Object.hasOwn(entry, 'prepare')
    ? readPrepareArgv(readOwnDataProperty(entry, 'prepare'))
    : mergeOk(undefined);
  if (!prepare.ok) {
    return prepare;
  }
  // EV1a: `premergePosterLogin` is absent-preserving — omitted on the resolved
  // entry when the written entry omits it, a validated login when present.
  const premergePosterLogin = readMergePremergePosterLoginField(entry);
  if (!premergePosterLogin.ok) {
    return premergePosterLogin;
  }
  const landAdoption = readMergeLandAdoptionField(entry);
  if (!landAdoption.ok) {
    return landAdoption;
  }
  return mergeOk(
    Object.freeze({
      owner: parts.owner,
      repo: parts.repo,
      repositoryKey,
      projectId: projectId.value,
      shadow: shadow.value,
      unattended: unattended.value,
      requiredContexts: requiredContexts.value,
      updateBranch: updateBranch.value,
      macosProcedure: macosProcedure.value,
      maxAttempts: maxAttempts.value,
      checksGraceMinutes: checksGraceMinutes.value,
      veto: veto.value,
      ...(prepare.value !== undefined ? { prepare: prepare.value } : {}),
      ...(premergePosterLogin.value !== undefined
        ? { premergePosterLogin: premergePosterLogin.value }
        : {}),
      ...(landAdoption.value !== undefined ? { landAdoption: landAdoption.value } : {}),
    }),
  );
}

function readMergeRepositories(
  value: unknown,
): MergeReadResult<readonly ResolvedMergeRepositoryPolicy[]> {
  if (!isPlainRecord(value)) {
    return MERGE_INVALID;
  }
  const keys = Object.keys(value);
  if (keys.length > MERGE_POLICY_BOUNDS.repositories.max) {
    return MERGE_TOO_LARGE;
  }
  const repositories: ResolvedMergeRepositoryPolicy[] = [];
  for (const key of keys) {
    const read = readMergeRepository(key, readOwnDataProperty(value, key));
    if (!read.ok) {
      return read;
    }
    repositories.push(read.value);
  }
  repositories.sort(compareRepositoryKeys);
  return mergeOk(Object.freeze(repositories));
}

function readMergeSection(
  policy: Record<string, unknown>,
): MergeReadResult<readonly ResolvedMergeRepositoryPolicy[]> {
  if (!Object.hasOwn(policy, 'merge')) {
    return mergeOk(Object.freeze([]));
  }
  const block = readOwnDataProperty(policy, 'merge');
  if (!isPlainRecord(block) || hasUnknownKeys(block, MERGE_KEYS)) {
    return MERGE_INVALID;
  }
  if (!Object.hasOwn(block, 'repos')) {
    return mergeOk(Object.freeze([]));
  }
  return readMergeRepositories(readOwnDataProperty(block, 'repos'));
}

function readDaemonSection(
  policy: Record<string, unknown>,
): MergeReadResult<ResolvedMergeDaemonPolicy> {
  if (!Object.hasOwn(policy, 'daemon')) {
    return mergeOk(Object.freeze({ ...DEFAULT_MERGE_DAEMON_POLICY }));
  }
  const block = readOwnDataProperty(policy, 'daemon');
  if (!isPlainRecord(block) || hasUnknownKeys(block, POLICY_DAEMON_KEYS)) {
    return DAEMON_INVALID;
  }
  const defaults = DEFAULT_MERGE_DAEMON_POLICY;
  const intervalSeconds = readMergeInteger(
    block,
    'intervalSeconds',
    MERGE_POLICY_BOUNDS.intervalSeconds,
    defaults.intervalSeconds,
  );
  const budgetSeconds = readMergeInteger(
    block,
    'budgetSeconds',
    MERGE_POLICY_BOUNDS.budgetSeconds,
    defaults.budgetSeconds,
  );
  const settleSeconds = readMergeInteger(
    block,
    'settleSeconds',
    MERGE_POLICY_BOUNDS.settleSeconds,
    defaults.settleSeconds,
  );
  // PT1a: resolves, never refuses (like `chainRefresh`): a missing, out-of-range or non-integer
  // value reads as the default, so a typo in this optional key can never stop the merge policy.
  const stallAfterMinutes =
    (Object.hasOwn(block, 'stallAfterMinutes')
      ? readBoundedInteger(readOwnDataProperty(block, 'stallAfterMinutes'), MERGE_POLICY_BOUNDS.stallAfterMinutes)
      : undefined) ?? defaults.stallAfterMinutes;
  // PT1b1, fix round 1: resolves, never refuses, exactly like `stallAfterMinutes` — but an
  // invalid written value is fail-closed: it reads as `0` (never auto-resume), never as the
  // permissive default, so a restrictive operator intent can never widen into permissiveness.
  // An absent key still reads as the default.
  const autoResumeMax = Object.hasOwn(block, 'autoResumeMax')
    ? (readBoundedInteger(readOwnDataProperty(block, 'autoResumeMax'), MERGE_POLICY_BOUNDS.autoResumeMax) ?? 0)
    : defaults.autoResumeMax;
  if (!intervalSeconds.ok || !budgetSeconds.ok || !settleSeconds.ok) {
    return DAEMON_INVALID;
  }
  // The chain-refresh mode resolves, never refuses: `shadow` (written or
  // absent) is valid, and `live` or any unknown value becomes `invalid` so a
  // typo in this optional key can never stop the whole merge policy (CO8a).
  let chainRefresh: 'shadow' | 'invalid' = 'shadow';
  if (Object.hasOwn(block, 'chainRefresh')) {
    chainRefresh = readOwnDataProperty(block, 'chainRefresh') === 'shadow' ? 'shadow' : 'invalid';
  }
  if (budgetSeconds.value >= intervalSeconds.value) {
    return DAEMON_INVALID;
  }
  return mergeOk(
    Object.freeze({
      intervalSeconds: intervalSeconds.value,
      budgetSeconds: budgetSeconds.value,
      settleSeconds: settleSeconds.value,
      chainRefresh,
      stallAfterMinutes,
      autoResumeMax,
    }),
  );
}

/** Bytewise (UTF-16 code unit) order: the digest input must not depend on the locale. */
function compareBytewise(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function compareRepositoryKeys(
  left: Pick<ResolvedMergeRepositoryPolicy, 'repositoryKey'>,
  right: Pick<ResolvedMergeRepositoryPolicy, 'repositoryKey'>,
): number {
  if (left.repositoryKey < right.repositoryKey) {
    return -1;
  }
  return left.repositoryKey > right.repositoryKey ? 1 : 0;
}

/**
 * The effective merge policy: `policy.merge.repos` and `policy.daemon` normalized with every
 * default applied, at their `policyRevision`. An absent `policy.merge` is a valid empty
 * configuration and an absent `policy.daemon` is the D-DT9 defaults; anything malformed anywhere
 * in either section (wrong type, unknown key or enum, out-of-range number, bad repository key,
 * missing `projectId`, empty or sparse `requiredContexts`, secret-shaped text, more than 256
 * repositories) refuses the whole section. `policy.daemon.chainRefresh` is never a refusal: only
 * `shadow` (or absent) is `shadow`; `live` and any unknown value resolve to `invalid` (CO8a).
 * `policy.daemon.autoResumeMax` is likewise never a refusal, but an invalid written value
 * resolves fail-closed to `0` (never auto-resume), never to the permissive default.
 * Never salvages a field, never substitutes a default for a written value, never throws and never
 * runs a getter. `reason` is a code, never a value. Repositories come back sorted by
 * `repositoryKey`; `requiredContexts` keep their written order.
 */
export function resolveMergePolicy(policy: PolicySection | undefined): MergePolicyRead {
  try {
    if (!isPlainRecord(policy)) {
      return Object.freeze({ outcome: 'invalid', reason: 'policy-unreadable' });
    }
    const merge = readMergeSection(policy);
    if (!merge.ok) {
      return Object.freeze({ outcome: 'invalid', reason: merge.reason });
    }
    const daemon = readDaemonSection(policy);
    if (!daemon.ok) {
      return Object.freeze({ outcome: 'invalid', reason: daemon.reason });
    }
    return Object.freeze({
      outcome: 'resolved',
      policyRevision: mergePolicyRevision({ repositories: merge.value, daemon: daemon.value }),
      repositories: merge.value,
      daemon: daemon.value,
    });
  } catch {
    return Object.freeze({ outcome: 'invalid', reason: 'policy-unreadable' });
  }
}

/**
 * The canonical JSON the merge-policy revision hashes: `daemon` (`budgetSeconds`,
 * `intervalSeconds`, `settleSeconds`) then `merge.repos` keyed by `repositoryKey` in ascending
 * order, each entry with its keys in alphabetical order and `requiredContexts` sorted ascending,
 * no whitespace. Pass the resolved sections so an absent block hashes as its default.
 * `daemon.stallAfterMinutes` is excluded for the same reason (it gates only the stall attention),
 * and `daemon.autoResumeMax` likewise (it gates only the auto-resume budget).
 * `daemon.chainRefresh` is deliberately excluded: it only gates the chain-refresh job, not the
 * merge policy, so adding it here would change the revision for every existing installation even
 * when the key is absent and defaults to `shadow`.
 * `merge.repos[].landAdoption` is excluded likewise (F223B-B2): the digest is installation-wide and
 * readiness and macOS verification are keyed by it, so a mode flip must not re-verify queued entries.
 */
export function canonicalMergePolicyJson(input: {
  readonly repositories: readonly ResolvedMergeRepositoryPolicy[];
  readonly daemon: ResolvedMergeDaemonPolicy;
}): string {
  const repos: Record<string, unknown> = {};
  for (const repository of [...input.repositories].sort(compareRepositoryKeys)) {
    repos[repository.repositoryKey] = {
      checksGraceMinutes: repository.checksGraceMinutes,
      macosProcedure: repository.macosProcedure,
      maxAttempts: repository.maxAttempts,
      // EV1a: a login-holding repository changes the revision; an omitted one
      // keeps the digest byte-identical to pre-EV1a revisions.
      ...(repository.premergePosterLogin !== undefined
        ? { premergePosterLogin: repository.premergePosterLogin }
        : {}),
      projectId: repository.projectId,
      // CO22: a prepared repository changes the revision; an omitted one keeps
      // the digest byte-identical to pre-CO22 revisions.
      ...(repository.prepare !== undefined ? { prepare: [...repository.prepare] } : {}),
      requiredContexts: [...repository.requiredContexts].sort(compareBytewise),
      shadow: repository.shadow,
      unattended: repository.unattended,
      updateBranch: repository.updateBranch,
      veto: {
        holdConfidence: repository.veto.holdConfidence,
        mode: repository.veto.mode,
      },
    };
  }
  return JSON.stringify({
    daemon: {
      budgetSeconds: input.daemon.budgetSeconds,
      intervalSeconds: input.daemon.intervalSeconds,
      settleSeconds: input.daemon.settleSeconds,
    },
    merge: { repos },
  });
}

/**
 * First 12 hex characters of sha256 over `canonicalMergePolicyJson(input)`. Hashing is pure
 * computation and performs no I/O. The digest covers both normalized sections, so a change to any
 * field, to the repository set or to a daemon setting changes the revision.
 */
export function mergePolicyRevision(input: {
  readonly repositories: readonly ResolvedMergeRepositoryPolicy[];
  readonly daemon: ResolvedMergeDaemonPolicy;
}): string {
  return createHash('sha256').update(canonicalMergePolicyJson(input)).digest('hex').slice(0, 12);
}

/** The refusal codes `resolveMergePolicy` can return; anything else is unreadable (fail closed). */
const MERGE_POLICY_INVALID_REASONS: readonly MergePolicyInvalidReason[] = Object.freeze([
  'policy-merge-invalid',
  'policy-daemon-invalid',
  'policy-too-large',
  'policy-secret-shape',
  'policy-unreadable',
]);

/**
 * CO22: the per-project prepare argv for one project id, read from the merge
 * policy. Never throws under any input — hostile values, unparsed casts,
 * throwing getters and `Proxy` traps all come back as a typed refusal — and
 * never echoes a rejected value. Exactly one repository entry may name the
 * project: zero matches resolve with a null repository key and null argv, two
 * or more refuse as ambiguous, and an argv that cannot be validated by
 * `resolveMergePolicy` is never passed through.
 */
export function readProjectPrepareArgv(
  policy: PolicySection | undefined,
  projectId: string,
): ProjectPrepareArgvRead {
  try {
    if (typeof projectId !== 'string') {
      return Object.freeze({ outcome: 'invalid', reason: 'project-id-invalid' });
    }
    if (containsSecretShape(projectId)) {
      return Object.freeze({ outcome: 'invalid', reason: 'policy-secret-shape' });
    }
    const bounds = MERGE_POLICY_BOUNDS.projectIdLength;
    if (
      projectId.trim().length === 0 ||
      projectId !== projectId.trim() ||
      projectId.length > bounds.max
    ) {
      return Object.freeze({ outcome: 'invalid', reason: 'project-id-invalid' });
    }
    const resolved = resolveMergePolicy(policy);
    if (resolved.outcome === 'invalid') {
      const reason: ProjectPrepareArgvInvalidReason = MERGE_POLICY_INVALID_REASONS.includes(
        resolved.reason as MergePolicyInvalidReason,
      )
        ? (resolved.reason as ProjectPrepareArgvInvalidReason)
        : 'policy-unreadable';
      return Object.freeze({ outcome: 'invalid', reason });
    }
    const matches = resolved.repositories.filter((entry) => entry.projectId === projectId);
    if (matches.length > 1) {
      return Object.freeze({ outcome: 'invalid', reason: 'project-id-ambiguous' });
    }
    if (matches.length === 0) {
      return Object.freeze({
        outcome: 'resolved',
        projectId,
        repositoryKey: null,
        argv: null,
        policyRevision: resolved.policyRevision,
      });
    }
    const match = matches[0];
    return Object.freeze({
      outcome: 'resolved',
      projectId,
      repositoryKey: match.repositoryKey,
      argv: match.prepare ?? null,
      policyRevision: resolved.policyRevision,
    });
  } catch {
    return Object.freeze({ outcome: 'invalid', reason: 'policy-unreadable' });
  }
}

// ---------------------------------------------------------------------------
// policy.sentinel (invariant checks)
// ---------------------------------------------------------------------------

/** Inclusive bounds of every `policy.sentinel.invariants` field. */
export const SENTINEL_INVARIANTS_BOUNDS = Object.freeze({
  gatingStallMinutes: Object.freeze({ min: 1, max: 1440 }),
  gatingStallMinCount: Object.freeze({ min: 1, max: 1000 }),
  worktreeMargin: Object.freeze({ min: 0, max: 1000 }),
  creditMinUsd: Object.freeze({ min: 0, max: 1_000_000 }),
  seatErrorRateMax: Object.freeze({ min: 0, max: 1 }),
  driverRestartWindow: Object.freeze({ min: 1, max: 1440 }),
  driverLeaseLapseMinutes: Object.freeze({ min: 1, max: 1440 }),
  seatMinSample: Object.freeze({ min: 1, max: 1000 }),
  missingJobGraceMinutes: Object.freeze({ min: 0, max: 60 }),
  slowPassP50Seconds: Object.freeze({ min: 1, max: 86_400 }),
  slowPassMaxSeconds: Object.freeze({ min: 1, max: 86_400 }),
  slowPassWindow: Object.freeze({ min: 1, max: 32 }),
  blindAfterRuns: Object.freeze({ min: 2, max: 64 }),
  doctorUnchangedDebounceMinutes: Object.freeze({ min: 30, max: 1440 }),
  minFreeDiskGiB: Object.freeze({ min: 0, max: 1_000_000 }),
});

/** At most this many roots are read from `minFreeDiskGiB`. */
export const SENTINEL_MIN_FREE_DISK_ROOTS_MAX = 32;
const SENTINEL_ROOT_PATH_MAX_LENGTH = 256;

export const DEFAULT_SENTINEL_INVARIANTS_POLICY: ResolvedSentinelInvariantsPolicy = Object.freeze({
  gatingStallMinutes: 30,
  gatingStallMinCount: 5,
  worktreeMargin: 2,
  minFreeDiskGiB: Object.freeze({}),
  creditMinUsd: 5,
  seatErrorRateMax: 0.5,
  driverRestartWindow: 60,
  driverLeaseLapseMinutes: 15,
  seatMinSample: 10,
  missingJobGraceMinutes: 2,
  slowPassP50Seconds: 120,
  slowPassMaxSeconds: 900,
  slowPassWindow: 10,
  blindAfterRuns: 6,
  doctorUnchangedDebounceMinutes: 360,
});

export const DEFAULT_SENTINEL_POLICY: ResolvedSentinelPolicy = Object.freeze({
  invariants: DEFAULT_SENTINEL_INVARIANTS_POLICY,
});

export type SentinelPolicyRead =
  | { readonly ok: true; readonly policy: SentinelPolicy }
  | { readonly ok: false; readonly errors: readonly string[] };

function readBoundedFinite(value: unknown, bounds: Readonly<{ min: number; max: number }>): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
    return undefined;
  }
  return value >= bounds.min && value <= bounds.max ? value : undefined;
}

function isSafeSentinelRoot(path: string): boolean {
  if (path.length === 0 || path.length > SENTINEL_ROOT_PATH_MAX_LENGTH || !path.startsWith('/')) {
    return false;
  }
  if (path.includes('\0') || path.includes('\\')) {
    return false;
  }
  if (path.split('/').includes('..')) {
    return false;
  }
  return !containsSecretShape(path);
}

/** A plain record of at most 32 safe absolute roots mapped to bounded finite numbers, else undefined. */
function readMinFreeDiskGiB(value: unknown): Readonly<Record<string, number>> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  let count = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    count += 1;
    if (count > SENTINEL_MIN_FREE_DISK_ROOTS_MAX) {
      return undefined;
    }
  }
  const out: Record<string, number> = {};
  for (const key of Object.keys(value)) {
    if (!isSafeSentinelRoot(key)) {
      return undefined;
    }
    const number = readBoundedFinite(readOwnDataProperty(value, key), SENTINEL_INVARIANTS_BOUNDS.minFreeDiskGiB);
    if (number === undefined) {
      return undefined;
    }
    Object.defineProperty(out, key, { value: number, enumerable: true, writable: true, configurable: true });
  }
  return Object.freeze(out);
}

function readSentinelInvariantsBlock(value: unknown): SentinelInvariantsPolicy | readonly string[] {
  if (!isPlainRecord(value)) {
    return ['policy.sentinel.invariants: must be an object'];
  }
  const errors: string[] = [];
  if (hasUnknownKeys(value, SENTINEL_INVARIANTS_KEYS)) {
    errors.push('policy.sentinel.invariants: unknown key');
  }
  const out: { -readonly [K in keyof SentinelInvariantsPolicy]: SentinelInvariantsPolicy[K] } = {};
  const integerFields = [
    'gatingStallMinutes',
    'gatingStallMinCount',
    'worktreeMargin',
    'driverRestartWindow',
    'driverLeaseLapseMinutes',
    'seatMinSample',
    'missingJobGraceMinutes',
    'slowPassP50Seconds',
    'slowPassMaxSeconds',
    'slowPassWindow',
    'blindAfterRuns',
    'doctorUnchangedDebounceMinutes',
  ] as const;
  for (const field of integerFields) {
    const raw = readOwnDataProperty(value, field);
    if (raw === undefined) {
      continue;
    }
    const number = readBoundedInteger(raw, SENTINEL_INVARIANTS_BOUNDS[field]);
    if (number === undefined) {
      errors.push(`policy.sentinel.invariants.${field}: must be an integer from ${SENTINEL_INVARIANTS_BOUNDS[field].min} to ${SENTINEL_INVARIANTS_BOUNDS[field].max}`);
    } else {
      out[field] = number;
    }
  }
  const finiteFields = ['creditMinUsd', 'seatErrorRateMax'] as const;
  for (const field of finiteFields) {
    const raw = readOwnDataProperty(value, field);
    if (raw === undefined) {
      continue;
    }
    const number = readBoundedFinite(raw, SENTINEL_INVARIANTS_BOUNDS[field]);
    if (number === undefined) {
      errors.push(`policy.sentinel.invariants.${field}: must be a number from ${SENTINEL_INVARIANTS_BOUNDS[field].min} to ${SENTINEL_INVARIANTS_BOUNDS[field].max}`);
    } else {
      out[field] = number;
    }
  }
  const disk = readOwnDataProperty(value, 'minFreeDiskGiB');
  if (disk !== undefined) {
    const read = readMinFreeDiskGiB(disk);
    if (read === undefined) {
      errors.push('policy.sentinel.invariants.minFreeDiskGiB: must map at most 32 safe absolute root paths to numbers from 0 to 1000000');
    } else {
      out.minFreeDiskGiB = read;
    }
  }
  return errors.length > 0 ? errors : out;
}

/**
 * The v2 `policy.sentinel` validator. Pure, never throws, reads only own data properties (a getter never
 * runs), and its errors are fixed strings naming a path and a rule, never a value.
 */
export function readSentinelPolicyBlock(value: unknown): SentinelPolicyRead {
  try {
    if (!isPlainRecord(value)) {
      return { ok: false, errors: ['policy.sentinel: must be an object'] };
    }
    if (hasUnknownKeys(value, SENTINEL_POLICY_KEYS)) {
      return { ok: false, errors: ['policy.sentinel: unknown key'] };
    }
    const invariants = readOwnDataProperty(value, 'invariants');
    if (invariants === undefined) {
      return { ok: true, policy: {} };
    }
    const read = readSentinelInvariantsBlock(invariants);
    if (Array.isArray(read)) {
      return { ok: false, errors: read as readonly string[] };
    }
    return { ok: true, policy: { invariants: read as SentinelInvariantsPolicy } };
  } catch {
    return { ok: false, errors: ['policy.sentinel: must be an object'] };
  }
}

function freshDefaultSentinelPolicy(): ResolvedSentinelPolicy {
  return Object.freeze({
    invariants: Object.freeze({
      ...DEFAULT_SENTINEL_INVARIANTS_POLICY,
      minFreeDiskGiB: Object.freeze({}),
    }),
  });
}

/**
 * The effective sentinel policy: the file's values with absent fields defaulted, or the whole default when
 * the block is absent or malformed. A fresh, deeply frozen object.
 */
export function resolveSentinelPolicy(policy: unknown): ResolvedSentinelPolicy {
  try {
    if (!isPlainRecord(policy) || !Object.hasOwn(policy, 'sentinel')) {
      return freshDefaultSentinelPolicy();
    }
    const read = readSentinelPolicyBlock(readOwnDataProperty(policy, 'sentinel'));
    if (!read.ok) {
      return freshDefaultSentinelPolicy();
    }
    const block = read.policy.invariants ?? {};
    const defaults = DEFAULT_SENTINEL_INVARIANTS_POLICY;
    return Object.freeze({
      invariants: Object.freeze({
        gatingStallMinutes: block.gatingStallMinutes ?? defaults.gatingStallMinutes,
        gatingStallMinCount: block.gatingStallMinCount ?? defaults.gatingStallMinCount,
        worktreeMargin: block.worktreeMargin ?? defaults.worktreeMargin,
        minFreeDiskGiB: Object.freeze({ ...(block.minFreeDiskGiB ?? {}) }),
        creditMinUsd: block.creditMinUsd ?? defaults.creditMinUsd,
        seatErrorRateMax: block.seatErrorRateMax ?? defaults.seatErrorRateMax,
        driverRestartWindow: block.driverRestartWindow ?? defaults.driverRestartWindow,
        driverLeaseLapseMinutes: block.driverLeaseLapseMinutes ?? defaults.driverLeaseLapseMinutes,
        seatMinSample: block.seatMinSample ?? defaults.seatMinSample,
        missingJobGraceMinutes: block.missingJobGraceMinutes ?? defaults.missingJobGraceMinutes,
        slowPassP50Seconds: block.slowPassP50Seconds ?? defaults.slowPassP50Seconds,
        slowPassMaxSeconds: block.slowPassMaxSeconds ?? defaults.slowPassMaxSeconds,
        slowPassWindow: block.slowPassWindow ?? defaults.slowPassWindow,
        blindAfterRuns: block.blindAfterRuns ?? defaults.blindAfterRuns,
        doctorUnchangedDebounceMinutes: block.doctorUnchangedDebounceMinutes ?? defaults.doctorUnchangedDebounceMinutes,
      }),
    });
  } catch {
    return freshDefaultSentinelPolicy();
  }
}
