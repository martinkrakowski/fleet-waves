import { isAbsolute } from 'node:path';
import { types } from 'node:util';

import {
  LANE_DIFF_SECRET_PATTERNS,
  SECRET_PATTERNS,
  containsSecretShape,
  isValidHostName,
  parseIsoInstantMs,
} from '@fleet/shared';

import { AGY_SECURITY_TEXT_VERSION } from './agy-security.js';

import { isCanonicalBase64Of32Bytes, readOwnerSection } from './owner.js';

import type {
  AlertsPolicy,
  AutoMergePolicy,
  BoardPolicySection,
  ChainStep,
  ChainTrigger,
  ChainsSection,
  CiRunnerSlotSection,
  ConductorAutoStartPolicy,
  ConductorOrchestratorTickCaps,
  ConductorOrchestratorTickMode,
  ConductorOrchestratorTickPolicy,
  ConductorOrchestratorTickScratch,
  ConductorOrchestratorTickScratchEntry,
  ConductorOrchestratorTickTool,
  ConductorPolicy,
  ConductorReviewFixRoundsPolicy,
  ConductorWatchLogsPolicy,
  ConductorWorkOrdersPolicy,
  ConductorPremergeMode,
  ConductorLaneRepository,
  ConductorSlowSuites,
  ConductorReaperArchivePolicy,
  ConductorReaperDiskPolicy,
  ConductorReaperPolicy,
  ConductorReaperRepairs,
  ConductorReaperWorktreePolicy,
  CostClass,
  CoverageReaderName,
  CoverageUnitKind,
  DaemonProofPeriodMode,
  DaemonSection,
  DaemonShadowSection,
  DecisionConsumers,
  DecisionsSectionV2,
  FallbackSeat,
  DispatchPolicy,
  UnitSizePolicy,
  UnitSizeTierPolicy,
  FleetInstallation,
  FleetInstallationV2,
  ForgeSection,
  ForgeSectionV2,
  AgyGuardSection,
  GateSlotSection,
  HostRole,
  HostdMode,
  HostdSection,
  HostSection,
  HostRunnerSection,
  HostTransport,
  LiveTailPolicy,
  MergeDaemonSection,
  MergePolicySection,
  MergeRepositoryPolicy,
  MergeRuleMode,
  MergeRuleName,
  MergeVetoConsumerSettings,
  MergeVetoPolicy,
  OwnerSection,
  PolicySection,
  ProcedureCoverage,
  ReviewerSection,
  ReviewerTool,
  RunnerAvailability,
  RunnerCapabilityDeclaration,
  RunnerSection,
} from './types.js';

import {
  MAX_RUNNER_RANK,
  RUNNER_AVAILABILITY_VALUES,
} from './types.js';

import type {
  SeatHealth,
  SeatSection,
  SeatRole,
  SeatsPolicy,
  SentinelPolicy,
  ShelfSection,
  ShelfSectionV2,
  VerificationProcedure,
  VerificationProceduresSection,
  VerificationSection,
  WavesSection,
  WorktreeSection,
} from './types.js';

import {
  BOARD_BOUNDS,
  CONDUCTOR_AUTO_START_BOUNDS,
  CONDUCTOR_CI_FIX_ROUNDS_BOUNDS,
  CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS,
  CONDUCTOR_MAX_SEAT_PARKS_BOUNDS,
  CONDUCTOR_MAX_DIFF_LINES_BOUNDS,
  CONDUCTOR_MAX_DIFF_FILES_BOUNDS,
  CONDUCTOR_ORCHESTRATOR_TICK_CAP_BOUNDS,
  CONDUCTOR_ORCHESTRATOR_TICK_CHAIN_MAX,
  CONDUCTOR_ORCHESTRATOR_TICK_EVERY_PASSES_BOUNDS,
  CONDUCTOR_ORCHESTRATOR_TICK_KEEP_DAYS_BOUNDS,
  CONDUCTOR_ORCHESTRATOR_TICK_TIMEOUT_MINUTES_BOUNDS,
  CONDUCTOR_WAIT_ATTENTION_HOURS_BOUNDS,
  CONDUCTOR_MINUTE_BOUNDS,
  CONDUCTOR_REAPER_ARCHIVE_BOUNDS,
  CONDUCTOR_REAPER_DISK_BOUNDS,
  isArchiveDestination,
  isExtraRootPath,
  isConductorOrchestratorTickCloneDir,
  readExtraRoots,
  isArchiveProjectIdList,
  CONDUCTOR_REAPER_WORKTREE_BOUNDS,
  DEFAULT_MERGE_DAEMON_POLICY,
  DEFAULT_MERGE_REPOSITORY_SETTINGS,
  MERGE_POLICY_BOUNDS,
  PREPARE_FORBIDDEN_CHAR_RE,
  PREPARE_PARENT_TRAVERSAL_RE,
  isValidGithubLogin,
  parseMergeRepositoryKey,
  readRequiredContextApps,
  SEAT_CONTEXT_TOKENS_BOUNDS,
  UNIT_SIZE_BOUNDS,
} from './policy.js';
import { readAlertsPolicyBlock } from './alerts-policy.js';
import { readSentinelPolicyBlock } from './sentinel-policy.js';
import { appendAll, hasUnknownKeys, isPlainRecord, readOwnDataProperty } from './policy-read.js';
import {
  AGY_ACKNOWLEDGEMENT_KEYS,
  AGY_GUARD_KEYS,
  AGY_HOST_RUNNER_KEYS,
  AGY_ONLY_RUNNER_KEYS,
  ANSWER_FILE_DECISIONS_KEYS,
  AUTO_MERGE_KEYS,
  BOARD_KEYS,
  CAPABILITY_KEYS,
  CHAIN_KEYS,
  CHAIN_STEP_KEYS,
  CI_RUNNER_SLOT_KEYS,
  CLAIM_TRIAGE_CONSUMER_KEYS,
  CONDUCTOR_AUTO_START_KEYS,
  CONDUCTOR_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS,
  CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS,
  CONDUCTOR_REVIEW_FIX_ROUNDS_KEYS,
  CONDUCTOR_WATCH_LOGS_KEYS,
  CONDUCTOR_WORK_ORDERS_KEYS,
  DISPATCH_POLICY_KEYS,
  UNIT_SIZE_KEYS,
  UNIT_SIZE_TIER_KEYS,
  CONDUCTOR_REAPER_ARCHIVE_KEYS,
  CONDUCTOR_REAPER_DISK_KEYS,
  CONDUCTOR_REAPER_KEYS,
  CONDUCTOR_REAPER_REPAIR_KINDS,
  CONDUCTOR_REAPER_WORKTREE_KEYS,
  DAEMON_KEYS,
  DAEMON_SHADOW_KEYS,
  DECISION_CONSUMERS_KEYS,
  FORBIDDEN_ROUTE_KEYS,
  FORGE_KEYS,
  GATE_SLOT_KEYS,
  GITHUB_FORGE_KEYS,
  GIT_SHELF_KEYS,
  HOST_KEYS,
  HOSTD_KEYS,
  HOST_ROLES,
  JEV_DECISIONS_KEYS,
  KNOWLEDGE_RANKING_CONSUMER_KEYS,
  LIVE_TAIL_KEYS,
  LOCAL_SHELF_KEYS,
  MERGE_KEYS,
  MERGE_REPO_KEYS,
  MERGE_RULE_MODES,
  MERGE_RULE_NAMES,
  MERGE_VETO_CONSUMER_KEYS,
  MERGE_VETO_KEYS,
  NO_DECISIONS_KEYS,
  NO_FORGE_KEYS,
  POLICY_DAEMON_KEYS,
  POLICY_KEYS,
  PROVIDER_BUDGET_KEYS,
  PROCEDURE_COVERAGE_KEYS,
  PROCEDURE_KEYS,
  REVIEWER_KEYS,
  RUNNER_KEYS,
  SEAT_KEYS,
  SHELF_KEYS,
  V1_ROOT_KEYS,
  V2_ROOT_KEYS,
  V2_SEAT_KEYS,
  V2_VERIFICATION_KEYS,
  VERIFICATION_KEYS,
  WAVES_KEYS,
  WORKTREE_KEYS,
} from './keys.js';

export { POLICY_KEYS };
import { readTelemetryPolicyBlock } from './telemetry-policy.js';
import { readSeatsPolicyBlock } from './seats-policy.js';
import { readSeatAvailability, SEAT_DAILY_REQUEST_BUDGET_BOUNDS } from './seat-availability.js';

export type ParseResult =
  | { ok: true; installation: FleetInstallation; warnings?: string[] }
  | { ok: false; errors: string[] };

type JsonObject = { readonly [key: string]: unknown };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const READER_UNIT_KINDS: Readonly<Record<CoverageReaderName, CoverageUnitKind>> = {
  'vitest-summary': 'tests',
  'hexagen-lint-json': 'files',
  'eslint-json': 'files',
};
// Credential shapes a daemon field never carries: the raw string is checked
// (the value is never echoed), so a prefix anywhere in it refuses the path.
const DAEMON_CREDENTIAL_PATTERN =
  /ghp_|github_pat_|sk-|AKIA|PRIVATE KEY|xox[barps]-/;
const SEAT_ROLES: readonly SeatRole[] = [
  'implementer',
  'reviewer',
  'high-risk-reviewer',
];
const COST_CLASSES: readonly CostClass[] = ['free', 'plan-quota', 'paid'];
const SEAT_HEALTH_VALUES: readonly SeatHealth[] = ['healthy', 'unhealthy'];
const CHAIN_TRIGGERS: readonly ChainTrigger[] = [
  '429',
  '402',
  'timeout',
  'quota',
  'no-commit',
];

const PROCEDURE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** Container names share the procedure-name shape; see parseHostContainer. */
const CONTAINER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const MAX_CONTAINER_NAME_LENGTH = 64;
const MAX_REVIEW_API_MODEL_LENGTH = 128;
const REVIEW_API_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const FORBIDDEN_REVIEW_API_MODEL_PREFIXES = ['openrouter/', 'opencode/'] as const;
/** CI runner slots are bounded so a host cannot declare an unbounded unit list (OG-28a). */
const MAX_CI_RUNNER_SLOTS = 16;
/** Slot names share the lowercase identifier shape with an extra separator set. */
const CI_RUNNER_SLOT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A slot's unit must be a systemd service unit name ending in `.service`. */
const CI_RUNNER_SLOT_UNIT_PATTERN = /^[A-Za-z0-9@._:-]{1,128}\.service$/;
const MAX_INSTALLATION_STATE_DIR_LENGTH = 4096;
/** The tunnel offset is bounded so a dial port stays far below 65535. */
const MAX_TUNNEL_OFFSET = 1024;
const FORBIDDEN_PROCEDURE_NAMES: ReadonlySet<string> = new Set([
  'constructor',
  'prototype',
  '__proto__',
  'hasownproperty',
]);

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function collectUnknownKeys(
  record: JsonObject,
  allowedKeys: readonly string[],
  parentPath: string,
  errors: string[],
): void {
  const path = parentPath === '' ? 'installation' : parentPath;
  for (const key of Object.keys(record)) {
    if (!allowedKeys.includes(key)) {
      errors.push(`${path}: unknown key`);
    }
  }
}

function readRequiredString(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  return readOptionalString(record, key, fieldPath, errors);
}

function readOptionalString(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (!isNonEmptyString(value)) {
    errors.push(`${fieldPath}: must be a non-empty string`);
    return undefined;
  }
  return value.trim();
}

function readOptionalPort(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 65535
  ) {
    errors.push(`${fieldPath}: must be an integer 1..65535`);
    return undefined;
  }
  return value;
}

function readRequiredPort(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  return readOptionalPort(record, key, fieldPath, errors);
}

function readRequiredBoolean(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): boolean | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'boolean') {
    errors.push(`${fieldPath}: must be a boolean`);
    return undefined;
  }
  return value;
}

function readOptionalPositiveInteger(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    errors.push(`${fieldPath}: must be an integer 1 or greater`);
    return undefined;
  }
  return value;
}

function isHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'https:' &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

function readRequiredHttpsUrl(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  return readOptionalHttpsUrl(record, key, fieldPath, errors);
}

function readOptionalHttpsUrl(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (!isNonEmptyString(value) || !isHttpsUrl(value.trim())) {
    errors.push(`${fieldPath}: must be an https URL`);
    return undefined;
  }
  return value.trim();
}

function readRequiredAbsolutePath(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  return readOptionalAbsolutePath(record, key, fieldPath, errors);
}

function readOptionalAbsolutePath(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  const trimmed = isNonEmptyString(value) ? value.trim() : '';
  if (
    !isAbsolute(trimmed) ||
    trimmed.includes('\u0000') ||
    /[\n\r]/.test(trimmed) ||
    hasParentSegment(trimmed)
  ) {
    errors.push(`${fieldPath}: must be an absolute path`);
    return undefined;
  }
  return trimmed;
}

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/).includes('..');
}

/**
 * A daemon section path field: an absolute path that carries no whitespace or
 * unit/shell metacharacters and no credential shape. Reuses
 * `readRequiredAbsolutePath`; every message names only the field.
 */
function readRequiredDaemonPath(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  const raw = record[key];
  const value = readRequiredAbsolutePath(record, key, fieldPath, errors);
  if (value === undefined) {
    return undefined;
  }
  // The credential check comes first so a value carrying both a credential
  // shape and a refused character reports `refused`, never the milder shape
  // error, and the credential prefix is never echoed either way.
  if (typeof raw === 'string' && DAEMON_CREDENTIAL_PATTERN.test(raw)) {
    errors.push(`${fieldPath}: refused`);
    return undefined;
  }
  if (/\s/.test(value) || /["'`\\{}%*?]/.test(value)) {
    errors.push(
      `${fieldPath}: must be an absolute path with no spaces or quotes`,
    );
    return undefined;
  }
  return value;
}

/**
 * The optional root `stateDir` field: an absolute installation state directory,
 * distinct from `daemon.stateDir` and never defaulted. Reads the own data
 * property only, so a getter or proxy trap never runs and the prototype is not
 * walked. Messages name only the field; the value is never echoed.
 */
function readOptionalInstallationStateDir(
  record: JsonObject,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, 'stateDir')) {
    return undefined;
  }
  const value = readOwnDataProperty(record, 'stateDir');
  if (typeof value !== 'string') {
    errors.push('stateDir: must be an absolute path');
    return undefined;
  }
  const raw = value;
  if (raw.length > MAX_INSTALLATION_STATE_DIR_LENGTH) {
    errors.push(
      'stateDir: must be an absolute path no longer than 4096 characters',
    );
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === '' || !isAbsolute(trimmed) || hasParentSegment(trimmed)) {
    errors.push('stateDir: must be an absolute path');
    return undefined;
  }
  // The credential check comes first so a value carrying both a credential
  // shape and a refused character reports `refused`, never the milder shape
  // error, and the credential prefix is never echoed either way.
  if (DAEMON_CREDENTIAL_PATTERN.test(raw)) {
    errors.push('stateDir: refused');
    return undefined;
  }
  if (
    /\s/.test(trimmed) ||
    /["'`\\{}%*?]/.test(trimmed) ||
    trimmed.includes('\u0000')
  ) {
    errors.push('stateDir: must be an absolute path with no spaces, quotes or NUL');
    return undefined;
  }
  return trimmed;
}

function readOptionalOwnerPublicKey(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'string' || !isCanonicalBase64Of32Bytes(value)) {
    errors.push(`${fieldPath}: must be base64 of exactly 32 bytes`);
    return undefined;
  }
  return value;
}

/**
 * Error text for one `readOwnerSection` refusal. The offending value is
 * never echoed — only the named code.
 */
function ownerSectionError(code: string): string {
  if (
    code === 'owner-key-invalid-type' ||
    code === 'owner-key-too-long' ||
    code === 'owner-key-secret-shape' ||
    code === 'owner-key-invalid-format' ||
    code === 'owner-key-accessor'
  ) {
    return `owner.publicKey: ${code}`;
  }
  return `owner: ${code}`;
}

/**
 * Parse the optional `owner` section (the pinned Ed25519 owner public key)
 * through `readOwnerSection`, which reads own data properties only so a
 * getter never runs. Absent when the file does not carry `owner`.
 */
function parseOwnerSection(
  value: JsonObject,
  errors: string[],
): OwnerSection | undefined {
  if (!Object.hasOwn(value, 'owner')) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, 'owner');
  if (descriptor !== undefined && !('value' in descriptor)) {
    errors.push(ownerSectionError('owner-key-accessor'));
    return undefined;
  }
  const result = readOwnerSection(readOwnDataProperty(value, 'owner'));
  if (!result.ok) {
    errors.push(ownerSectionError(result.code));
    return undefined;
  }
  return result.value;
}

/**
 * `waves.ownerPublicKey` is non-authoritative: it is accepted (it predates
 * the `owner` section) but when both it and the pinned `owner.publicKey`
 * are present they must agree, or the file is refused — a file that pins
 * two different owner keys is ambiguous about who arms the installation.
 */
function parseOwnerConsistency(
  owner: OwnerSection | undefined,
  waves: WavesSection | undefined,
  errors: string[],
): void {
  if (owner === undefined || waves === undefined) {
    return;
  }
  const wavesOwnerPublicKey = readOwnDataProperty(
    waves as unknown as Record<string, unknown>,
    'ownerPublicKey',
  );
  if (
    typeof wavesOwnerPublicKey === 'string' &&
    isCanonicalBase64Of32Bytes(wavesOwnerPublicKey) &&
    wavesOwnerPublicKey !== owner.publicKey
  ) {
    errors.push(
      'waves.ownerPublicKey: must equal owner.publicKey when both are present',
    );
  }
}

function readOptionalStringArray(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): string[] | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (!Array.isArray(value)) {
    errors.push(`${fieldPath}: must be an array`);
    return undefined;
  }
  const entries: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isNonEmptyString(entry)) {
      errors.push(`${fieldPath}[${index}]: must be a non-empty string`);
      continue;
    }
    entries.push(entry.trim());
  }
  return entries;
}

/**
 * Build a seat (`agent`/`model` required, `variant` optional). Returns
 * `undefined` once any error is recorded; the caller then skips the seat.
 */
function buildSeat(
  entry: JsonObject,
  entryPath: string,
  errors: string[],
): FallbackSeat | undefined {
  const agent = readRequiredString(
    entry,
    'agent',
    `${entryPath}.agent`,
    errors,
  );
  const model = readRequiredString(
    entry,
    'model',
    `${entryPath}.model`,
    errors,
  );
  const variant = readOptionalString(
    entry,
    'variant',
    `${entryPath}.variant`,
    errors,
  );
  if (agent === undefined || model === undefined) {
    return undefined;
  }
  return {
    agent,
    model,
    ...(variant !== undefined ? { variant } : {}),
  };
}

function parseFallbackChain(
  section: JsonObject,
  errors: string[],
): readonly FallbackSeat[] | undefined {
  if (!Object.hasOwn(section, 'fallbackChain')) {
    return undefined;
  }
  const value = section.fallbackChain;
  if (!Array.isArray(value)) {
    errors.push('runner.fallbackChain: must be an array');
    return undefined;
  }
  const seats: FallbackSeat[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entryPath = `runner.fallbackChain[${index}]`;
    const entry = value[index];
    if (!isJsonObject(entry)) {
      errors.push(`${entryPath}: must be an object`);
      continue;
    }
    collectUnknownKeys(entry, SEAT_KEYS, entryPath, errors);
    const seat = buildSeat(entry, entryPath, errors);
    if (seat !== undefined) {
      seats.push(seat);
    }
  }
  return seats;
}

function parseRunnerSection(
  value: JsonObject,
  errors: string[],
): RunnerSection | undefined {
  if (!Object.hasOwn(value, 'runner')) {
    return undefined;
  }
  const section = value.runner;
  if (!isJsonObject(section)) {
    errors.push('runner: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, RUNNER_KEYS, 'runner', errors);
  const agent = readRequiredString(section, 'agent', 'runner.agent', errors);
  const model = readRequiredString(section, 'model', 'runner.model', errors);
  const variant = readOptionalString(
    section,
    'variant',
    'runner.variant',
    errors,
  );
  const remotePort = readOptionalPort(
    section,
    'remotePort',
    'runner.remotePort',
    errors,
  );
  const host = readOptionalString(section, 'host', 'runner.host', errors);
  const ocmRunBin = readOptionalString(
    section,
    'ocmRunBin',
    'runner.ocmRunBin',
    errors,
  );
  const fallbackChain = parseFallbackChain(section, errors);
  if (agent === undefined || model === undefined) {
    return undefined;
  }
  const runner: RunnerSection = {
    agent,
    model,
    ...(variant !== undefined ? { variant } : {}),
    ...(remotePort !== undefined ? { remotePort } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(ocmRunBin !== undefined ? { ocmRunBin } : {}),
    ...(fallbackChain !== undefined ? { fallbackChain } : {}),
  };
  return runner;
}

function parseWorktreeSection(
  value: JsonObject,
  errors: string[],
): WorktreeSection | undefined {
  if (!Object.hasOwn(value, 'worktree')) {
    return undefined;
  }
  const section = value.worktree;
  if (!isJsonObject(section)) {
    errors.push('worktree: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, WORKTREE_KEYS, 'worktree', errors);
  const sshHost = readRequiredString(
    section,
    'sshHost',
    'worktree.sshHost',
    errors,
  );
  if (sshHost === undefined) {
    return undefined;
  }
  return { sshHost };
}

function parseProcedureCoverage(
  entry: JsonObject,
  procedurePath: string,
  errors: string[],
): ProcedureCoverage | undefined {
  if (!Object.hasOwn(entry, 'coverage')) {
    return undefined;
  }
  const p = `${procedurePath}.coverage`;
  const value = entry.coverage;
  if (!isJsonObject(value)) {
    errors.push(`${p}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(value, PROCEDURE_COVERAGE_KEYS, p, errors);

  const reader = value.reader;
  if (!Object.hasOwn(value, 'reader')) {
    errors.push(`${p}.reader: required`);
    return undefined;
  }
  if (typeof reader !== 'string') {
    errors.push(
      `${p}.reader: must be one of vitest-summary, hexagen-lint-json, eslint-json`,
    );
    return undefined;
  }
  if (!Object.hasOwn(READER_UNIT_KINDS, reader)) {
    errors.push(
      `${p}.reader: must be one of vitest-summary, hexagen-lint-json, eslint-json`,
    );
    return undefined;
  }
  const readerName = reader as CoverageReaderName;

  const unitKind = value.unitKind;
  if (!Object.hasOwn(value, 'unitKind')) {
    errors.push(`${p}.unitKind: required`);
    return undefined;
  }
  if (unitKind !== 'tests' && unitKind !== 'files' && unitKind !== 'checks') {
    errors.push(`${p}.unitKind: must be one of tests, files, checks`);
    return undefined;
  }
  if (unitKind !== READER_UNIT_KINDS[readerName]) {
    errors.push(`${p}.unitKind: does not match the reader`);
    return undefined;
  }

  const minUnits = value.minUnits;
  if (!Object.hasOwn(value, 'minUnits')) {
    errors.push(`${p}.minUnits: required`);
    return undefined;
  }
  if (
    typeof minUnits !== 'number' ||
    !Number.isSafeInteger(minUnits) ||
    minUnits < 1
  ) {
    errors.push(`${p}.minUnits: must be an integer 1 or greater`);
    return undefined;
  }

  return { reader: readerName, unitKind, minUnits };
}

function parseProcedures(
  record: JsonObject,
  errors: string[],
): Readonly<Record<string, VerificationProcedure>> {
  const procedures: Record<string, VerificationProcedure> = Object.create(null);
  for (const name of Object.keys(record)) {
    if (
      !PROCEDURE_NAME_PATTERN.test(name) ||
      FORBIDDEN_PROCEDURE_NAMES.has(name.toLowerCase())
    ) {
      errors.push('verification.procedures: invalid procedure name');
      continue;
    }
    const procedurePath = `verification.procedures.${name}`;
    const entry = record[name];
    if (!isJsonObject(entry)) {
      errors.push(`${procedurePath}: must be an object`);
      continue;
    }
    collectUnknownKeys(entry, PROCEDURE_KEYS, procedurePath, errors);
    const command = readRequiredString(
      entry,
      'command',
      `${procedurePath}.command`,
      errors,
    );
    const args = readOptionalStringArray(
      entry,
      'args',
      `${procedurePath}.args`,
      errors,
    );
    const coverage = parseProcedureCoverage(entry, procedurePath, errors);
    if (command === undefined) {
      continue;
    }
    procedures[name] = {
      command,
      ...(args !== undefined ? { args } : {}),
      ...(coverage !== undefined ? { coverage } : {}),
    };
  }
  return procedures;
}

function parseVerificationSection(
  value: JsonObject,
  errors: string[],
): VerificationSection | undefined {
  if (!Object.hasOwn(value, 'verification')) {
    return undefined;
  }
  const section = value.verification;
  if (!isJsonObject(section)) {
    errors.push('verification: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, VERIFICATION_KEYS, 'verification', errors);
  const sshHost = readOptionalString(
    section,
    'sshHost',
    'verification.sshHost',
    errors,
  );
  let procedures: Readonly<Record<string, VerificationProcedure>> | undefined;
  if (!Object.hasOwn(section, 'procedures')) {
    errors.push('verification.procedures: required');
  } else {
    const rawProcedures = section.procedures;
    if (!isJsonObject(rawProcedures)) {
      errors.push('verification.procedures: must be an object');
    } else {
      procedures = parseProcedures(rawProcedures, errors);
    }
  }
  if (procedures === undefined) {
    return undefined;
  }
  return {
    procedures,
    ...(sshHost !== undefined ? { sshHost } : {}),
  };
}

function parseForgeSection(
  value: JsonObject,
  errors: string[],
): ForgeSection | undefined {
  if (!Object.hasOwn(value, 'forge')) {
    return undefined;
  }
  const section = value.forge;
  if (!isJsonObject(section)) {
    errors.push('forge: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, FORGE_KEYS, 'forge', errors);
  const owner = readRequiredString(section, 'owner', 'forge.owner', errors);
  const repo = readRequiredString(section, 'repo', 'forge.repo', errors);
  if (owner === undefined || repo === undefined) {
    return undefined;
  }
  return { owner, repo };
}

/** The review tools the review transport router dispatches (D1A). */
const REVIEWER_TOOLS: ReadonlySet<string> = new Set([
  'opencode',
  'api',
  'grok',
  'agy',
  'claude',
]);

function parseReviewerSection(
  value: JsonObject,
  errors: string[],
): ReviewerSection | undefined {
  if (!Object.hasOwn(value, 'reviewer')) {
    return undefined;
  }
  const section = value.reviewer;
  if (!isJsonObject(section)) {
    errors.push('reviewer: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, REVIEWER_KEYS, 'reviewer', errors);
  const field = readOptionalDataField(section, 'tool');
  let tool: ReviewerTool | undefined;
  let toolError = false;
  if (field.kind === 'accessor') {
    errors.push('reviewer.tool: must be a plain data property');
    toolError = true;
  } else if (field.kind === 'value') {
    if (typeof field.value === 'string' && REVIEWER_TOOLS.has(field.value)) {
      tool = field.value as ReviewerTool;
    } else {
      errors.push('reviewer.tool: must be a known review tool');
      toolError = true;
    }
  }
  const seat = buildSeat(section, 'reviewer', errors);
  if (seat === undefined || toolError) {
    return undefined;
  }
  return { ...seat, ...(tool !== undefined ? { tool } : {}) };
}

function parseWavesSection(
  value: JsonObject,
  errors: string[],
): WavesSection | undefined {
  if (!Object.hasOwn(value, 'waves')) {
    return undefined;
  }
  const section = value.waves;
  if (!isJsonObject(section)) {
    errors.push('waves: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, WAVES_KEYS, 'waves', errors);
  const baseUrl = readRequiredHttpsUrl(
    section,
    'baseUrl',
    'waves.baseUrl',
    errors,
  );
  const tokenFile = readRequiredAbsolutePath(
    section,
    'tokenFile',
    'waves.tokenFile',
    errors,
  );
  const caFile = readOptionalAbsolutePath(
    section,
    'caFile',
    'waves.caFile',
    errors,
  );
  const ownerPublicKey = readOptionalOwnerPublicKey(
    section,
    'ownerPublicKey',
    'waves.ownerPublicKey',
    errors,
  );
  if (baseUrl === undefined || tokenFile === undefined) {
    return undefined;
  }
  return {
    baseUrl,
    tokenFile,
    ...(caFile !== undefined ? { caFile } : {}),
    ...(ownerPublicKey !== undefined ? { ownerPublicKey } : {}),
  };
}

function parseShelfSection(
  value: JsonObject,
  errors: string[],
): ShelfSection | undefined {
  if (!Object.hasOwn(value, 'shelf')) {
    return undefined;
  }
  const section = value.shelf;
  if (!isJsonObject(section)) {
    errors.push('shelf: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, SHELF_KEYS, 'shelf', errors);
  const baseUrl = readRequiredHttpsUrl(
    section,
    'baseUrl',
    'shelf.baseUrl',
    errors,
  );
  const keyFile = readRequiredAbsolutePath(
    section,
    'keyFile',
    'shelf.keyFile',
    errors,
  );
  if (baseUrl === undefined || keyFile === undefined) {
    return undefined;
  }
  return { baseUrl, keyFile };
}

// ---------------------------------------------------------------------------
// Schema v2 sections
// ---------------------------------------------------------------------------

/**
 * The loader's host-map key rule, exported for the composition roots' adapters
 * (H3b): a host name passed to a runner adapter must be one the loader would
 * accept as a v2 `hosts` key, so an unvalidated name can never reach a
 * subprocess. The implementation lives in `@fleet/shared` so the runtime
 * adapters validate with the same rule without a cross-context dependency.
 */
export { isValidHostName };

/** Refused once a v2 `hosts` key carries secret-shaped text; never echoes the key. */
export const HOST_NAME_SECRET_REFUSAL =
  'hosts: host name must not contain secret-shaped text; rename it with fleet hosts rename';

export const HOST_NAME_TOO_LONG = 'hosts: a host name is too long';

export const MAX_HOST_NAME_ARGUMENT_LENGTH = 4096;

/**
 * The ONE host-name secret screen: the shared legacy six plus the canonical
 * lane-diff seventeen. `containsSecretShape` alone scans only the legacy six,
 * so the union lives here and every hosts surface (loader, draft, CLI) uses it.
 */
export function hostNameHasSecretShape(name: string): boolean {
  return (
    typeof name === 'string' &&
    (containsSecretShape(name) ||
      LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(name)))
  );
}

/**
 * Replace every span of `text` that matches a screened secret shape (the same
 * union `hostNameHasSecretShape` tests) with `replacement`.
 */
export function redactSecretShapes(text: string, replacement: string): string {
  let out = text;
  for (const regex of [
    ...SECRET_PATTERNS,
    ...LANE_DIFF_SECRET_PATTERNS.map((pattern) => pattern.regex),
  ]) {
    out = out.replace(new RegExp(regex.source, 'g'), replacement);
  }
  return out;
}

/**
 * A long run of alphanumeric characters is the shape of an opaque token even
 * without a known prefix, so a host key carrying one is withheld from every
 * error line too — the loader still accepts such a key, but the key text is
 * never echoed back (HN1 fix round 1, finding 1).
 */
const HOST_KEY_TOKEN_RUN = /[A-Za-z0-9]{20,}/;

/** The placeholder that stands in for a host key the screen withholds. */
export const HOST_KEY_WITHHELD = '<host key withheld>';

/**
 * The key text an error line may carry: the key itself only when it passes
 * the secret screen, otherwise the withheld placeholder. A key the loader
 * refused for secret-shaped text and a key carrying a long opaque token run
 * are both withheld; an ordinary host name is echoed unchanged.
 */
export function screenHostKey(key: string): string {
  return typeof key === 'string' &&
    (hostNameHasSecretShape(key) || HOST_KEY_TOKEN_RUN.test(key))
    ? HOST_KEY_WITHHELD
    : key;
}

/** The placeholder that stands in for an error line the screen withholds. */
export const ERROR_LINE_WITHHELD =
  '<error line withheld: it carried secret-shaped text>';

/**
 * The last screen before any CLI line reaches the operator: a line carrying
 * secret-shaped text is withheld whole, because removing the matched text
 * would mean quoting it. Host keys are screened at their source
 * (`screenHostKey`); this is the defence in depth behind that.
 */
export function screenErrorLine(line: string): string {
  return typeof line === 'string' && containsSecretShape(line)
    ? ERROR_LINE_WITHHELD
    : line;
}

function readRequiredEnum<T extends string>(
  record: JsonObject,
  key: string,
  fieldPath: string,
  allowed: readonly T[],
  problem: string,
  errors: string[],
): T | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  const value = record[key];
  for (const candidate of allowed) {
    if (value === candidate) {
      return candidate;
    }
  }
  errors.push(`${fieldPath}: ${problem}`);
  return undefined;
}

function parseRunnerCapabilities(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): RunnerCapabilityDeclaration | undefined {
  if (!Object.hasOwn(runner, 'capabilities')) {
    return undefined;
  }
  const section = runner.capabilities;
  const fieldPath = `${runnerPath}.capabilities`;
  if (!isJsonObject(section)) {
    errors.push(`${fieldPath}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(section, CAPABILITY_KEYS, fieldPath, errors);
  const networkEgressRestricted = readRequiredBoolean(
    section,
    'networkEgressRestricted',
    `${fieldPath}.networkEgressRestricted`,
    errors,
  );
  const cpuAndMemoryLimited = readRequiredBoolean(
    section,
    'cpuAndMemoryLimited',
    `${fieldPath}.cpuAndMemoryLimited`,
    errors,
  );
  const processTreeTermination = readRequiredBoolean(
    section,
    'processTreeTermination',
    `${fieldPath}.processTreeTermination`,
    errors,
  );
  const filesystemScope = readRequiredEnum(
    section,
    'filesystemScope',
    `${fieldPath}.filesystemScope`,
    ['scoped-worktree', 'inherited-directory'],
    'must be a known filesystem scope',
    errors,
  );
  if (
    networkEgressRestricted === undefined ||
    cpuAndMemoryLimited === undefined ||
    processTreeTermination === undefined ||
    filesystemScope === undefined
  ) {
    return undefined;
  }
  return {
    networkEgressRestricted,
    cpuAndMemoryLimited,
    processTreeTermination,
    filesystemScope,
  };
}

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A zoned ISO-8601 timestamp of a real calendar date. `Date.parse` normalizes
 * an impossible date (`2026-02-30` becomes `2026-03-02`), so the calendar
 * date is checked as written: `parseIsoInstantMs` refuses it.
 */
function isIsoTimestamp(value: string): boolean {
  return ISO_TIMESTAMP_PATTERN.test(value) && parseIsoInstantMs(value) !== null;
}

function parseAgyAcknowledgement(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): { textVersion: string; acceptedAt: string } | undefined {
  if (!Object.hasOwn(runner, 'agyAcknowledgement')) {
    return undefined;
  }
  const section = runner.agyAcknowledgement;
  const fieldPath = `${runnerPath}.agyAcknowledgement`;
  if (!isJsonObject(section)) {
    errors.push(`${fieldPath}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(section, AGY_ACKNOWLEDGEMENT_KEYS, fieldPath, errors);
  const textVersion = readRequiredString(
    section,
    'textVersion',
    `${fieldPath}.textVersion`,
    errors,
  );
  const acceptedAt = readRequiredString(
    section,
    'acceptedAt',
    `${fieldPath}.acceptedAt`,
    errors,
  );
  if (acceptedAt !== undefined && !isIsoTimestamp(acceptedAt)) {
    errors.push(`${fieldPath}.acceptedAt: must be an ISO 8601 timestamp`);
    return undefined;
  }
  if (textVersion === undefined || acceptedAt === undefined) {
    return undefined;
  }
  if (textVersion !== AGY_SECURITY_TEXT_VERSION) {
    errors.push(
      `${fieldPath}: agyAcknowledgement is stale; re-confirm with init or /settings`,
    );
    return undefined;
  }
  return { textVersion, acceptedAt };
}

/** An ssh alias for the guard host: no leading dash, no whitespace, no slash. */
const AGY_GUARD_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The one guard command shape: a plain path, one space, the check flag. */
const AGY_GUARD_COMMAND = /^[A-Za-z0-9_./-]+ --check-hashes$/;
const AGY_GUARD_COMMAND_MAX = 512;
const AGY_GUARD_SETTLE_MAX = 3600;

/** One guard field read without ever echoing a getter's message. */
function readGuardString(
  section: JsonObject,
  key: 'sshAlias' | 'command',
  fieldPath: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(section, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  let value: unknown;
  try {
    value = section[key];
  } catch {
    errors.push(`${fieldPath}: must be a string`);
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.push(`${fieldPath}: must be a string`);
    return undefined;
  }
  return value;
}

/** The guard alias, validated; undefined (with an error pushed) when absent or refused. */
function readGuardAlias(section: JsonObject, fieldPath: string, errors: string[]): string | undefined {
  const sshAlias = readGuardString(section, 'sshAlias', `${fieldPath}.sshAlias`, errors);
  if (sshAlias === undefined) {
    return undefined;
  }
  if (!AGY_GUARD_ALIAS.test(sshAlias)) {
    errors.push(`${fieldPath}.sshAlias: must be an ssh alias`);
    return undefined;
  }
  return sshAlias;
}

/** The guard command, validated; undefined (with an error pushed) when absent or refused. */
function readGuardCommand(section: JsonObject, fieldPath: string, errors: string[]): string | undefined {
  const command = readGuardString(section, 'command', `${fieldPath}.command`, errors);
  if (command === undefined) {
    return undefined;
  }
  if (command.length > AGY_GUARD_COMMAND_MAX || !AGY_GUARD_COMMAND.test(command)) {
    errors.push(`${fieldPath}.command: must be one single-line command`);
    return undefined;
  }
  return command;
}

/** The optional settle seconds: `{ value }` when valid or absent, `undefined` (error pushed) when refused. */
function readGuardSettle(
  section: JsonObject,
  fieldPath: string,
  errors: string[],
): { readonly value: number | undefined } | undefined {
  if (!Object.hasOwn(section, 'settleSeconds')) {
    return { value: undefined };
  }
  let raw: unknown;
  try {
    raw = section.settleSeconds;
  } catch {
    raw = undefined;
  }
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= AGY_GUARD_SETTLE_MAX) {
    return { value: raw };
  }
  errors.push(`${fieldPath}.settleSeconds: must be an integer from 0 to ${AGY_GUARD_SETTLE_MAX}`);
  return undefined;
}

function parseAgyGuard(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): AgyGuardSection | undefined {
  if (!Object.hasOwn(runner, 'guard')) {
    return undefined;
  }
  const fieldPath = `${runnerPath}.guard`;
  let section: unknown;
  try {
    section = runner.guard;
  } catch {
    errors.push(`${fieldPath}: must be an object`);
    return undefined;
  }
  if (!isJsonObject(section)) {
    errors.push(`${fieldPath}: must be an object`);
    return undefined;
  }
  if (Reflect.ownKeys(section).some((key) => typeof key === 'symbol' || !AGY_GUARD_KEYS.includes(key))) {
    errors.push(`${fieldPath}: unknown key`);
  }
  const sshAlias = readGuardAlias(section, fieldPath, errors);
  const command = readGuardCommand(section, fieldPath, errors);
  const settle = readGuardSettle(section, fieldPath, errors);
  if (sshAlias === undefined || command === undefined || settle === undefined) {
    return undefined;
  }
  return {
    sshAlias,
    command,
    ...(settle.value !== undefined ? { settleSeconds: settle.value } : {}),
  };
}

/** The largest gate slot count `runner.gateSlot.slots` accepts. */
const MAX_GATE_SLOTS = 4096;

/**
 * The optional `runner.gateSlot.cacheRoot`: the absolute folder on that host
 * meant for the task caches of the worktrees. Absent means no cache folder is
 * declared, and nothing is filled in. No command uses the setting yet.
 */
function readGateSlotCacheRoot(
  section: JsonObject,
  fieldPath: string,
  errors: string[],
): { readonly value: string | undefined; readonly refused: boolean } {
  const field = readOptionalDataField(section, 'cacheRoot');
  if (field.kind === 'absent') {
    return { value: undefined, refused: false };
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}.cacheRoot: must be a plain data property`);
    return { value: undefined, refused: true };
  }
  const value = field.value;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    errors.push(`${fieldPath}.cacheRoot: must be an absolute path`);
    return { value: undefined, refused: true };
  }
  if (!isExtraRootPath(value)) {
    errors.push(
      `${fieldPath}.cacheRoot: must be an absolute path other than "/" with no empty, "." or ".." segment, trailing slash or control character`,
    );
    return { value: undefined, refused: true };
  }
  return { value, refused: false };
}

function parseGateSlot(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): GateSlotSection | undefined {
  if (!Object.hasOwn(runner, 'gateSlot')) {
    return undefined;
  }
  const section = runner.gateSlot;
  const fieldPath = `${runnerPath}.gateSlot`;
  if (!isJsonObject(section)) {
    errors.push(`${fieldPath}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(section, GATE_SLOT_KEYS, fieldPath, errors);
  const path = readRequiredAbsolutePath(section, 'path', `${fieldPath}.path`, errors);
  if (!Object.hasOwn(section, 'slots')) {
    errors.push(`${fieldPath}.slots: required`);
  }
  const slots = readOptionalPositiveInteger(section, 'slots', `${fieldPath}.slots`, errors);
  const cacheRoot = readGateSlotCacheRoot(section, fieldPath, errors);
  if (path === undefined || slots === undefined || cacheRoot.refused) {
    return undefined;
  }
  // gate-slot opens one lock file per slot on every poll: keep the count small and exact.
  if (!Number.isSafeInteger(slots) || slots > MAX_GATE_SLOTS) {
    errors.push(`${fieldPath}.slots: must be an integer from 1 to ${MAX_GATE_SLOTS}`);
    return undefined;
  }
  return {
    path,
    slots,
    ...(cacheRoot.value !== undefined ? { cacheRoot: cacheRoot.value } : {}),
  };
}

/**
 * Read one optional own property without ever running a getter. An accessor
 * property is reported as `accessor`, never treated as an absent field, so
 * the caller refuses it with a typed message instead of accepting the file.
 */
function readOptionalDataField(
  record: JsonObject,
  key: string,
):
  | { readonly kind: 'absent' }
  | { readonly kind: 'accessor' }
  | { readonly kind: 'value'; readonly value: unknown } {
  if (!Object.hasOwn(record, key)) {
    return { kind: 'absent' };
  }
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || 'get' in descriptor || 'set' in descriptor) {
    return { kind: 'accessor' };
  }
  return descriptor.value === undefined
    ? { kind: 'absent' }
    : { kind: 'value', value: descriptor.value };
}

/**
 * The optional `hosts.<name>.runner.tunnelOffset` field: how far above
 * `runner.port` the bundled runner program dials the server. The frozen
 * `bin/ocm-run` dials `port + 1` and refuses a different `OCM_PORT`, so the
 * file may only declare the offset that program implements; absent means 1.
 */
function parseRunnerTunnelOffset(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): number | undefined {
  const fieldPath = `${runnerPath}.tunnelOffset`;
  // Read without running a getter; an accessor is refused, not absent.
  const field = readOptionalDataField(runner, 'tunnelOffset');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_TUNNEL_OFFSET
  ) {
    errors.push(`${fieldPath}: must be an integer from 0 to ${MAX_TUNNEL_OFFSET}`);
    return undefined;
  }
  if (value !== 1) {
    errors.push(
      `${fieldPath}: must be 1 while the bundled runner program dials the server at port + 1`,
    );
    return undefined;
  }
  return value;
}

/**
 * The optional `hosts.<name>.runner.optional` flag: absent means required.
 * Read without running a getter; an accessor or a non-boolean is refused.
 */
function parseRunnerOptional(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): boolean | undefined {
  const fieldPath = `${runnerPath}.optional`;
  const field = readOptionalDataField(runner, 'optional');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  if (typeof field.value !== 'boolean') {
    errors.push(`${fieldPath}: must be a boolean`);
    return undefined;
  }
  return field.value;
}

/**
 * The optional `hosts.<name>.runner.rank` field (AB-TP3A): scheduling rank
 * among comparable runners. Read without running a getter; an accessor or a
 * number outside the documented range is refused.
 */
function parseRunnerRank(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): number | undefined {
  const fieldPath = `${runnerPath}.rank`;
  const field = readOptionalDataField(runner, 'rank');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_RUNNER_RANK
  ) {
    errors.push(`${fieldPath}: must be an integer from 0 to ${MAX_RUNNER_RANK}`);
    return undefined;
  }
  return value;
}

/**
 * The optional `hosts.<name>.runner.availability` field (AB-TP3A): the
 * declared availability of the runner. Read without running a getter; an
 * accessor or a value outside the documented set is refused.
 */
function parseRunnerAvailability(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): RunnerAvailability | undefined {
  const fieldPath = `${runnerPath}.availability`;
  const field = readOptionalDataField(runner, 'availability');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (
    typeof value !== 'string' ||
    !RUNNER_AVAILABILITY_VALUES.includes(value as RunnerAvailability)
  ) {
    errors.push(
      `${fieldPath}: must be one of ${RUNNER_AVAILABILITY_VALUES.join(', ')}`,
    );
    return undefined;
  }
  return value as RunnerAvailability;
}

/** Bounds of the optional `runner.projects` list (CB2b). */
const RUNNER_PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;
const MAX_RUNNER_PROJECTS = 64;

/**
 * The optional `hosts.<name>.runner.projects` field (CB2b): the project ids
 * the runner's server can see. Read without running a getter; a non-array,
 * an over-long list, a malformed id or a duplicate is refused.
 */
function parseRunnerProjects(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): readonly string[] | undefined {
  const fieldPath = `${runnerPath}.projects`;
  const field = readOptionalDataField(runner, 'projects');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RUNNER_PROJECTS) {
    errors.push(`${fieldPath}: must be a non-empty array of at most ${MAX_RUNNER_PROJECTS} project ids`);
    return undefined;
  }
  const ids: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    // An index read goes through the own property descriptor: a getter or a
    // hole is refused and never invoked.
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    const id: unknown = descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
    if (typeof id !== 'string' || !RUNNER_PROJECT_ID_PATTERN.test(id)) {
      errors.push(`${fieldPath}[${index}]: must be a project id (lowercase letters, digits, hyphen)`);
      return undefined;
    }
    if (ids.includes(id)) {
      errors.push(`${fieldPath}[${index}]: duplicate project id`);
      return undefined;
    }
    ids.push(id);
  }
  return ids;
}

/**
 * The optional `runner.worktreeHost` of an agy runner. Which host it names is
 * checked once every host is parsed; here only its shape and the guard.
 */
function parseRunnerWorktreeHost(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): string | undefined {
  const fieldPath = `${runnerPath}.worktreeHost`;
  const field = readOptionalDataField(runner, 'worktreeHost');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor' || typeof field.value !== 'string') {
    errors.push(`${fieldPath}: must be a string`);
    return undefined;
  }
  if (!Object.hasOwn(runner, 'guard')) {
    errors.push(`${fieldPath}: requires runner.guard`);
  }
  return field.value;
}

/** Every declared `runner.worktreeHost` names another, non-agy lane-runner host. */
function checkWorktreeHosts(
  hosts: Readonly<Record<string, HostSection>>,
  declared: JsonObject,
  errors: string[],
): void {
  for (const [name, host] of Object.entries(hosts)) {
    const runner = host.runner;
    if (runner?.kind !== 'agy' || runner.worktreeHost === undefined) {
      continue;
    }
    const fieldPath = `hosts.${screenHostKey(name)}.runner.worktreeHost`;
    const target = runner.worktreeHost;
    if (target === name) {
      errors.push(`${fieldPath}: must not name its own host`);
      continue;
    }
    if (!Object.hasOwn(declared, target)) {
      errors.push(`${fieldPath}: must name a declared host`);
      continue;
    }
    // A declared host that did not parse already carries its own errors.
    const named = hosts[target];
    if (named === undefined) {
      continue;
    }
    if (!named.roles.includes('lane-runner')) {
      errors.push(`${fieldPath}: must name a host with the lane-runner role`);
    } else if (named.runner?.kind === 'agy') {
      errors.push(`${fieldPath}: must name a host whose runner is not agy`);
    }
  }
}

function parseHostRunner(
  runner: JsonObject,
  runnerPath: string,
  errors: string[],
): HostRunnerSection | undefined {
  // `projects` is opencode-only; an agy runner that names it gets its own error below.
  collectUnknownKeys(runner, [...AGY_HOST_RUNNER_KEYS, 'projects'], runnerPath, errors);
  const kind = readRequiredEnum(
    runner,
    'kind',
    `${runnerPath}.kind`,
    ['opencode', 'agy'],
    'must be a known runner kind',
    errors,
  );
  // The agy-only fields are unknown keys on an opencode runner (D7).
  if (kind === 'opencode') {
    for (const agyOnlyKey of AGY_ONLY_RUNNER_KEYS) {
      if (Object.hasOwn(runner, agyOnlyKey)) {
        errors.push(`${runnerPath}: unknown key`);
      }
    }
  }
  const port = readRequiredPort(runner, 'port', `${runnerPath}.port`, errors);
  const tunnelOffset = parseRunnerTunnelOffset(
    runner,
    runnerPath,
    errors,
  );
  const authFile = readOptionalAbsolutePath(
    runner,
    'authFile',
    `${runnerPath}.authFile`,
    errors,
  );
  const capabilities = parseRunnerCapabilities(runner, runnerPath, errors);
  const maxLanes = readOptionalPositiveInteger(
    runner,
    'maxLanes',
    `${runnerPath}.maxLanes`,
    errors,
  );
  const gateSlot = parseGateSlot(runner, runnerPath, errors);
  const optional = parseRunnerOptional(runner, runnerPath, errors);
  const rank = parseRunnerRank(runner, runnerPath, errors);
  const availability = parseRunnerAvailability(runner, runnerPath, errors);
  const projects = parseRunnerProjects(runner, runnerPath, errors);
  if (kind === 'agy' && Object.hasOwn(runner, 'projects')) {
    errors.push(`${runnerPath}.projects: not accepted on an agy runner`);
  }
  let agyMode: 'edit-only' | 'full' | undefined;
  let agyAcknowledgement:
    { textVersion: string; acceptedAt: string } | undefined;
  let guard: AgyGuardSection | undefined;
  let worktreeHost: string | undefined;
  if (kind === 'agy') {
    guard = parseAgyGuard(runner, runnerPath, errors);
    worktreeHost = parseRunnerWorktreeHost(runner, runnerPath, errors);
    agyMode = readRequiredEnum(
      runner,
      'agyMode',
      `${runnerPath}.agyMode`,
      ['edit-only', 'full'],
      'must be a known agy runner mode',
      errors,
    );
    agyAcknowledgement = parseAgyAcknowledgement(runner, runnerPath, errors);
    // Loader rule (D7): `full` requires a declared isolation floor and a
    // current acknowledgement of the security text. The messages name the
    // field and the rule, never the file's values.
    if (agyMode === 'full') {
      const floorOk =
        capabilities !== undefined &&
        capabilities.filesystemScope === 'scoped-worktree' &&
        capabilities.networkEgressRestricted === true &&
        capabilities.processTreeTermination === true;
      if (!floorOk) {
        errors.push(
          `${runnerPath}.agyMode: full requires the declared isolation floor` +
            ' (scoped-worktree filesystem, restricted network egress, process tree termination)',
        );
      }
      if (!Object.hasOwn(runner, 'agyAcknowledgement')) {
        errors.push(
          `${runnerPath}.agyAcknowledgement: full requires an acknowledgement of the current security text`,
        );
      }
    }
  }
  if (kind === undefined || port === undefined) {
    return undefined;
  }
  const common = {
    port,
    ...(tunnelOffset !== undefined ? { tunnelOffset } : {}),
    ...(authFile !== undefined ? { authFile } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(maxLanes !== undefined ? { maxLanes } : {}),
    ...(gateSlot !== undefined ? { gateSlot } : {}),
    ...(optional !== undefined ? { optional } : {}),
    ...(rank !== undefined ? { rank } : {}),
    ...(availability !== undefined ? { availability } : {}),
  };
  if (kind === 'agy') {
    if (agyMode === undefined) {
      return undefined;
    }
    return {
      kind,
      ...common,
      agyMode,
      ...(agyAcknowledgement !== undefined ? { agyAcknowledgement } : {}),
      ...(guard !== undefined ? { guard } : {}),
      ...(worktreeHost !== undefined ? { worktreeHost } : {}),
    };
  }
  return {
    kind: 'opencode',
    ...common,
    ...(projects !== undefined ? { projects } : {}),
  };
}

function parseRoles<T extends string>(
  entry: JsonObject,
  parentPath: string,
  allowed: readonly T[],
  problem: string,
  errors: string[],
): T[] | undefined {
  const rolesPath = `${parentPath}.roles`;
  if (!Object.hasOwn(entry, 'roles')) {
    errors.push(`${rolesPath}: required`);
    return undefined;
  }
  const value = entry.roles;
  if (!Array.isArray(value)) {
    errors.push(`${rolesPath}: must be an array`);
    return undefined;
  }
  const roles: T[] = [];
  let repeated = false;
  for (let index = 0; index < value.length; index += 1) {
    const role = value[index];
    if (
      typeof role !== 'string' ||
      !(allowed as readonly string[]).includes(role)
    ) {
      errors.push(`${rolesPath}[${index}]: ${problem}`);
      continue;
    }
    if ((roles as readonly string[]).includes(role)) {
      repeated = true;
      continue;
    }
    roles.push(role as T);
  }
  if (roles.length === 0) {
    errors.push(`${rolesPath}: at least one role is required`);
    return undefined;
  }
  if (repeated) {
    errors.push(`${rolesPath}: roles must not repeat`);
  }
  return roles;
}

/**
 * Validate that an SSH host string is safe to pass to subprocess commands.
 * Matches `^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$` and does not start with `-`.
 *
 * The same rule `WorkspaceAdapter` applies before an ssh destination reaches
 * an argv; it is copied here on purpose so the loader is the first gate, and
 * importing a context package into the loader would invert the dependency
 * direction.
 */
const SAFE_SSH_HOST_PATTERN = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$/;

export function isSafeSshHost(host: string): boolean {
  if (typeof host !== 'string' || host.startsWith('-')) {
    return false;
  }
  const atIndex = host.indexOf('@');
  if (atIndex !== -1 && host.slice(atIndex + 1).startsWith('-')) {
    return false;
  }
  return SAFE_SSH_HOST_PATTERN.test(host);
}

/**
 * The optional `hosts.<name>.container` field: a lowercase container name the
 * host's runner runs in. A refused value never appears in the message.
 */
function parseHostContainer(
  entry: JsonObject,
  hostPath: string,
  errors: string[],
): string | undefined {
  const fieldPath = `${hostPath}.container`;
  // An accessor property is refused, never treated as an absent field.
  const field = readOptionalDataField(entry, 'container');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (typeof value !== 'string' || !isNonEmptyString(value)) {
    errors.push(`${fieldPath}: must be a non-empty string`);
    return undefined;
  }
  if (value !== value.trim()) {
    errors.push(`${fieldPath}: must not have leading or trailing whitespace`);
    return undefined;
  }
  const name = value;
  if (name.length > MAX_CONTAINER_NAME_LENGTH) {
    errors.push(`${fieldPath}: must be at most 64 characters`);
    return undefined;
  }
  // The credential check comes first, so a value carrying both a secret
  // shape and a bad identifier shape reports the credential refusal and
  // never the shape refusal.
  if (containsSecretShape(name)) {
    errors.push(`${fieldPath}: must not contain secret-shaped text`);
    return undefined;
  }
  if (!CONTAINER_NAME_PATTERN.test(name)) {
    errors.push(
      `${fieldPath}: must be a lowercase container name matching ^[a-z0-9][a-z0-9-]*$`,
    );
    return undefined;
  }
  return name;
}

/**
 * Reads the optional `reviewApiModel` of one v2 seat. The value is a bare
 * provider wire model id for the `api` review transport. A refused value
 * never appears in the message.
 */
function parseSeatReviewApiModel(
  entry: JsonObject,
  seatPath: string,
  errors: string[],
): string | undefined {
  const fieldPath = `${seatPath}.reviewApiModel`;
  const field = readOptionalDataField(entry, 'reviewApiModel');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (typeof value !== 'string' || !isNonEmptyString(value)) {
    errors.push(`${fieldPath}: must be a non-empty string`);
    return undefined;
  }
  if (value !== value.trim()) {
    errors.push(`${fieldPath}: must not have leading or trailing whitespace`);
    return undefined;
  }
  if (value.length > MAX_REVIEW_API_MODEL_LENGTH) {
    errors.push(`${fieldPath}: must be at most 128 characters`);
    return undefined;
  }
  if (containsSecretShape(value)) {
    errors.push(`${fieldPath}: must not contain secret-shaped text`);
    return undefined;
  }
  const lowered = value.toLowerCase();
  if (FORBIDDEN_REVIEW_API_MODEL_PREFIXES.some((prefix) => lowered.startsWith(prefix))) {
    errors.push(
      `${fieldPath}: must be a bare provider model id (not model ids with the \`openrouter\` prefix or model ids with the \`opencode\` prefix)`,
    );
    return undefined;
  }
  if (!REVIEW_API_MODEL_PATTERN.test(value)) {
    errors.push(
      `${fieldPath}: must match ^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$`,
    );
    return undefined;
  }
  return value;
}

/**
 * The optional `hosts.<name>.roleAliases` map: one ssh alias per held role
 * that overrides the host's own alias for that role. Only an ssh host may
 * declare it, only held roles may appear as keys, and every value must pass
 * the loader's own safe-host rule. A refused value never appears in the
 * message.
 */
function parseHostRoleAliases(
  entry: JsonObject,
  hostPath: string,
  transport: HostTransport | undefined,
  roles: readonly HostRole[] | undefined,
  errors: string[],
): Partial<Record<HostRole, string>> | undefined {
  const fieldPath = `${hostPath}.roleAliases`;
  // An accessor property is refused, never treated as an absent field.
  const field = readOptionalDataField(entry, 'roleAliases');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (!isJsonObject(value)) {
    errors.push(`${fieldPath}: must be an object`);
    return undefined;
  }
  if (transport === 'local') {
    // A local host has no alias to override.
    errors.push(`${fieldPath}: must be absent when transport is "local"`);
    return undefined;
  }
  if (roles === undefined) {
    // The roles field already carried its own refusal; do not add more.
    return undefined;
  }
  const aliases: Partial<Record<HostRole, string>> = {};
  for (const key of Object.keys(value)) {
    if (!HOST_ROLES.includes(key as HostRole)) {
      // The key is operator input and never appears in the message.
      errors.push(`${fieldPath}: every key must be a known host role`);
      continue;
    }
    if (!roles.includes(key as HostRole)) {
      errors.push(`${fieldPath}.${key}: the host does not hold that role`);
      continue;
    }
    // Read through the record's own data property so a getter never runs.
    const rawAlias = readOwnDataProperty(value, key);
    if (!isNonEmptyString(rawAlias)) {
      errors.push(`${fieldPath}.${key}: must be a non-empty string`);
      continue;
    }
    // Validated as supplied: a padded alias is refused, never trimmed.
    const alias = rawAlias;
    if (!isSafeSshHost(alias)) {
      // The value never appears in the message: an alias is operator input.
      errors.push(
        `${fieldPath}.${key}: must match ^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$ and must not start with "-", so it can never be read as an ssh option`,
      );
      continue;
    }
    aliases[key as HostRole] = alias;
  }
  return Object.keys(aliases).length > 0 ? aliases : undefined;
}

/**
 * The optional `hosts.<name>.ciRunnerSlots` list: the systemd CI runner units
 * a host declares (OG-28a). Both local and ssh hosts may carry it. Every
 * element is read through `readOptionalDataField` and the safe own-property
 * readers, so a getter never runs, and a rejected value never appears in the
 * message: slot names and unit names are operator input.
 */
function parseHostCiRunnerSlots(
  entry: JsonObject,
  hostPath: string,
  errors: string[],
): readonly CiRunnerSlotSection[] | undefined {
  const fieldPath = `${hostPath}.ciRunnerSlots`;
  // An accessor property is refused, never treated as an absent field.
  const field = readOptionalDataField(entry, 'ciRunnerSlots');
  if (field.kind === 'absent') {
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${fieldPath}: must be a plain data property`);
    return undefined;
  }
  if (!Array.isArray(field.value)) {
    errors.push(`${fieldPath}: must be an array`);
    return undefined;
  }
  if (field.value.length > MAX_CI_RUNNER_SLOTS) {
    errors.push(`${fieldPath}: must have at most 16 entries`);
    return undefined;
  }
  const seenNames = new Set<string>();
  const slots: CiRunnerSlotSection[] = [];
  // Index reads go through own property descriptors: a getter at an index, or
  // a hole, is refused and never invoked.
  for (let index = 0; index < field.value.length; index += 1) {
    const slotPath = `${fieldPath}[${index}]`;
    const descriptor = Object.getOwnPropertyDescriptor(field.value, index);
    const item: unknown = descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
    const slot = parseCiRunnerSlotEntry(item, slotPath, seenNames, errors);
    if (slot !== undefined) {
      slots.push(slot);
    }
  }
  return slots;
}

function parseCiRunnerSlotEntry(
  item: unknown,
  slotPath: string,
  seenNames: Set<string>,
  errors: string[],
): CiRunnerSlotSection | undefined {
  if (!isJsonObject(item)) {
    errors.push(`${slotPath}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(item, CI_RUNNER_SLOT_KEYS, slotPath, errors);
  const name = readCiRunnerSlotName(item, slotPath, seenNames, errors);
  const unit = readCiRunnerSlotUnit(item, slotPath, errors);
  return name !== undefined && unit !== undefined ? { name, unit } : undefined;
}

function readCiRunnerSlotName(
  item: JsonObject,
  slotPath: string,
  seenNames: Set<string>,
  errors: string[],
): string | undefined {
  const field = readOptionalDataField(item, 'name');
  if (field.kind === 'absent') {
    errors.push(`${slotPath}.name: required`);
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${slotPath}.name: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`${slotPath}.name: must be a non-empty string`);
    return undefined;
  }
  if (!CI_RUNNER_SLOT_NAME_PATTERN.test(value)) {
    errors.push(`${slotPath}.name: must match ^[a-z0-9][a-z0-9._-]{0,63}$`);
    return undefined;
  }
  if (seenNames.has(value)) {
    errors.push(`${slotPath}.name: duplicate slot name`);
    return undefined;
  }
  seenNames.add(value);
  return value;
}

function readCiRunnerSlotUnit(item: JsonObject, slotPath: string, errors: string[]): string | undefined {
  const field = readOptionalDataField(item, 'unit');
  if (field.kind === 'absent') {
    errors.push(`${slotPath}.unit: required`);
    return undefined;
  }
  if (field.kind === 'accessor') {
    errors.push(`${slotPath}.unit: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`${slotPath}.unit: must be a non-empty string`);
    return undefined;
  }
  if (value.startsWith('-') || !CI_RUNNER_SLOT_UNIT_PATTERN.test(value)) {
    errors.push(
      `${slotPath}.unit: must be a systemd service unit name ending in .service and not starting with "-"`,
    );
    return undefined;
  }
  return value;
}

function parseHost(
  entry: JsonObject,
  hostPath: string,
  errors: string[],
): HostSection | undefined {
  collectUnknownKeys(entry, HOST_KEYS, hostPath, errors);
  const transport = readRequiredEnum(
    entry,
    'transport',
    `${hostPath}.transport`,
    ['local', 'ssh'],
    'must be "local" or "ssh"',
    errors,
  );
  let sshAlias: string | undefined;
  if (Object.hasOwn(entry, 'sshAlias')) {
    if (transport === 'local') {
      errors.push(
        `${hostPath}.sshAlias: must be absent when transport is "local"`,
      );
    } else {
      sshAlias = readOptionalString(
        entry,
        'sshAlias',
        `${hostPath}.sshAlias`,
        errors,
      );
      if (sshAlias !== undefined && !isSafeSshHost(sshAlias)) {
        // The value never appears in the message: an alias is operator input.
        errors.push(
          `${hostPath}.sshAlias: must match ^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$ and must not start with "-", so it can never be read as an ssh option`,
        );
        sshAlias = undefined;
      }
    }
  } else if (transport === 'ssh') {
    errors.push(`${hostPath}.sshAlias: required when transport is "ssh"`);
  }
  const worktreeRoot = readRequiredAbsolutePath(
    entry,
    'worktreeRoot',
    `${hostPath}.worktreeRoot`,
    errors,
  );
  const container = parseHostContainer(entry, hostPath, errors);
  const tmpDir = readOptionalAbsolutePath(
    entry,
    'tmpDir',
    `${hostPath}.tmpDir`,
    errors,
  );
  const roles = parseRoles(
    entry,
    hostPath,
    HOST_ROLES,
    'must be a known host role',
    errors,
  );
  const roleAliases = parseHostRoleAliases(
    entry,
    hostPath,
    transport,
    roles,
    errors,
  );
  // A host of either transport may declare systemd CI runner slots (OG-28a).
  const ciRunnerSlots = parseHostCiRunnerSlots(entry, hostPath, errors);
  let runner: HostRunnerSection | undefined;
  if (Object.hasOwn(entry, 'runner')) {
    const runnerValue = entry.runner;
    if (!isJsonObject(runnerValue)) {
      errors.push(`${hostPath}.runner: must be an object`);
    } else {
      runner = parseHostRunner(runnerValue, `${hostPath}.runner`, errors);
    }
  }
  if (
    transport === undefined ||
    worktreeRoot === undefined ||
    roles === undefined
  ) {
    return undefined;
  }
  // A lane-runner host without a runner block is an undeclared runner (D4):
  // the loader refuses it instead of deriving an undispatchable host.
  if (roles.includes('lane-runner') && !Object.hasOwn(entry, 'runner')) {
    errors.push(
      `${hostPath}.runner: required when the host holds the lane-runner role`,
    );
  }
  const cacheRoot = runner?.gateSlot?.cacheRoot;
  if (cacheRoot !== undefined) {
    const cache = pathComparisonSegments(cacheRoot);
    const root = pathComparisonSegments(worktreeRoot);
    const cacheInsideRoot = root.every((segment, index) => cache[index] === segment);
    const rootInsideCache = cache.every((segment, index) => root[index] === segment);
    if (cacheInsideRoot || rootInsideCache) {
      errors.push(
        `${hostPath}.runner.gateSlot.cacheRoot: must not be, lie inside or contain the worktreeRoot of its host`,
      );
    }
  }
  const hostd = parseHostd(entry, hostPath, transport, errors);
  return {
    transport,
    ...(sshAlias !== undefined ? { sshAlias } : {}),
    ...(container !== undefined ? { container } : {}),
    ...(roleAliases !== undefined ? { roleAliases } : {}),
    worktreeRoot,
    ...(tmpDir !== undefined ? { tmpDir } : {}),
    roles,
    ...(ciRunnerSlots !== undefined ? { ciRunnerSlots } : {}),
    ...(runner !== undefined ? { runner } : {}),
    ...(hostd !== undefined ? { hostd } : {}),
  };
}

/** Whole path segments after dropping empty and `.` segments, so a comparison sees normalized paths. */
function pathComparisonSegments(value: string): readonly string[] {
  return value.split('/').filter((segment) => segment !== '' && segment !== '.');
}

const HOSTD_MODES: readonly HostdMode[] = ['off', 'shadow', 'on'];

/** The optional host agent setting; every refusal is a typed error, none is read as `off`. */
function parseHostd(
  entry: JsonObject,
  hostPath: string,
  transport: HostTransport | undefined,
  errors: string[],
): HostdSection | undefined {
  const field = readOptionalDataField(entry, 'hostd');
  if (field.kind === 'absent') {
    return undefined;
  }
  const path = `${hostPath}.hostd`;
  if (field.kind === 'accessor') {
    errors.push(`${path}: must be a plain data property`);
    return undefined;
  }
  const value = field.value;
  if (!isJsonObject(value)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  if (transport === 'local') {
    errors.push(`${path}: must be absent when transport is "local"`);
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, HOSTD_KEYS, path, errors);
  const mode = readOwnDataProperty(value, 'mode');
  if (typeof mode !== 'string' || !HOSTD_MODES.includes(mode as HostdMode)) {
    errors.push(`${path}.mode: must be "off", "shadow", or "on"`);
  }
  let sshAlias: string | undefined;
  if (Object.hasOwn(value, 'sshAlias')) {
    const alias = readOwnDataProperty(value, 'sshAlias');
    if (typeof alias !== 'string' || alias === '') {
      errors.push(`${path}.sshAlias: must be a non-empty string`);
    } else if (!isSafeSshHost(alias)) {
      // The value never appears in the message: an alias is operator input.
      errors.push(
        `${path}.sshAlias: must match ^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$ and must not start with "-", so it can never be read as an ssh option`,
      );
    } else {
      sshAlias = alias;
    }
  }
  if (errors.length !== before) {
    return undefined;
  }
  return { mode: mode as HostdMode, ...(sshAlias !== undefined ? { sshAlias } : {}) };
}

function parseV2Hosts(
  value: JsonObject,
  errors: string[],
): Readonly<Record<string, HostSection>> | undefined {
  if (!Object.hasOwn(value, 'hosts')) {
    errors.push('hosts: required');
    return undefined;
  }
  const section = value.hosts;
  if (!isJsonObject(section)) {
    errors.push('hosts: must be an object');
    return undefined;
  }
  const hosts: Record<string, HostSection> = Object.create(null);
  for (const name of Object.keys(section)) {
    // Every error line carries the key only through the screen: a
    // secret-shaped key, or one carrying a long opaque token run, is never
    // echoed (HN1 fix round 1, finding 1).
    const keyText = screenHostKey(name);
    const hostPath = `hosts.${keyText}`;
    if (hostNameHasSecretShape(name)) {
      errors.push(HOST_NAME_SECRET_REFUSAL);
      continue;
    }
    if (!isValidHostName(name)) {
      errors.push('hosts: invalid host name');
      continue;
    }
    const entry = section[name];
    if (!isJsonObject(entry)) {
      errors.push(`${hostPath}: must be an object`);
      continue;
    }
    const host = parseHost(entry, hostPath, errors);
    if (host !== undefined) {
      hosts[name] = host;
    }
  }
  let orchestrators = 0;
  let laneRunners = 0;
  const dialPorts = new Map<number, string>();
  for (const [name, host] of Object.entries(hosts)) {
    // These hosts parsed, but a key carrying a long opaque token run is
    // still never echoed (HN1 fix round 1, finding 1).
    const hostPath = `hosts.${screenHostKey(name)}`;
    if (host.roles.includes('orchestrator')) {
      orchestrators += 1;
      // The runtime always forces a local orchestrator executor, so an
      // orchestrator host reached over ssh could never run it (plan section 1).
      if (host.transport !== 'local') {
        errors.push(
          `${hostPath}.transport: must be "local" when the host holds the orchestrator role`,
        );
      }
    }
    if (host.roles.includes('lane-runner')) {
      laneRunners += 1;
    }
    // Every host with a runner takes part in the dial-port rule, whatever the
    // runner kind: a local host dials its own `port`, an ssh host the
    // `port + tunnelOffset` forward (the offset the bundled runner program
    // implements; absent means 1). Two equal dial ports would race for one
    // server.
    if (host.runner !== undefined) {
      const offset = host.runner.tunnelOffset ?? 1;
      const dialPort =
        host.transport === 'local' ? host.runner.port : host.runner.port + offset;
      if (dialPort > 65535) {
        // An ssh host on 65535 would need forward port 65536, which cannot be bound.
        errors.push(
          `${hostPath}.runner.port: must leave room for the ssh forward port`,
        );
      } else if (dialPorts.has(dialPort)) {
        errors.push(
          `${hostPath}.runner.port: derived dial port must be unique across hosts`,
        );
      } else {
        dialPorts.set(dialPort, name);
      }
    }
  }
  if (orchestrators !== 1) {
    errors.push('hosts: exactly one host must hold the orchestrator role');
  }
  // At least one lane-runner host is required (H9a1); several lane-runner
  // hosts now load. The host a lane runs on is chosen when capacity is
  // reserved (H9a2), not here.
  if (laneRunners < 1) {
    errors.push('hosts: at least one host must hold the lane-runner role');
  }
  checkWorktreeHosts(hosts, section, errors);
  return hosts;
}

function parseV2Tools(
  value: JsonObject,
  errors: string[],
): string[] | undefined {
  if (!Object.hasOwn(value, 'tools')) {
    return undefined;
  }
  const section = value.tools;
  if (!Array.isArray(section)) {
    errors.push('tools: must be an array');
    return undefined;
  }
  // A set keeps the file's order and finds a repeat at once, however long the list is.
  const tools = new Set<string>();
  let repeated = false;
  for (let index = 0; index < section.length; index += 1) {
    const entry = section[index];
    if (!isNonEmptyString(entry)) {
      errors.push(`tools[${index}]: must be a non-empty string`);
      continue;
    }
    const tool = entry.trim();
    repeated ||= tools.has(tool);
    tools.add(tool);
  }
  if (repeated) {
    errors.push('tools: entries must be unique');
  }
  return [...tools];
}

function parseV2Seats(
  value: JsonObject,
  errors: string[],
): SeatSection[] | undefined {
  if (!Object.hasOwn(value, 'seats')) {
    return undefined;
  }
  const section = value.seats;
  if (!Array.isArray(section)) {
    errors.push('seats: must be an array');
    return undefined;
  }
  const seats: SeatSection[] = [];
  const seenIds = new Set<string>();
  let repeated = false;
  for (let index = 0; index < section.length; index += 1) {
    const seatPath = `seats[${index}]`;
    const entry = section[index];
    if (!isJsonObject(entry)) {
      errors.push(`${seatPath}: must be an object`);
      continue;
    }
    collectUnknownKeys(entry, V2_SEAT_KEYS, seatPath, errors);
    const id = readRequiredString(entry, 'id', `${seatPath}.id`, errors);
    const tool = readRequiredString(entry, 'tool', `${seatPath}.tool`, errors);
    const model = readRequiredString(
      entry,
      'model',
      `${seatPath}.model`,
      errors,
    );
    const variant = readOptionalString(
      entry,
      'variant',
      `${seatPath}.variant`,
      errors,
    );
    const agent = readOptionalString(
      entry,
      'agent',
      `${seatPath}.agent`,
      errors,
    );
    const roles = parseRoles(
      entry,
      seatPath,
      SEAT_ROLES,
      'must be a known seat role',
      errors,
    );
    const costClass = readRequiredEnum(
      entry,
      'costClass',
      `${seatPath}.costClass`,
      COST_CLASSES,
      'must be a known cost class',
      errors,
    );
    let health: SeatHealth | undefined;
    if (Object.hasOwn(entry, 'health')) {
      health = readRequiredEnum(
        entry,
        'health',
        `${seatPath}.health`,
        SEAT_HEALTH_VALUES,
        'must be healthy or unhealthy',
        errors,
      );
    }
    const availability = readSeatAvailability(entry, seatPath, errors, false);
    const reviewApiModel = parseSeatReviewApiModel(entry, seatPath, errors);
    const contextTokens = readConductorMinutes(entry, 'contextTokens', seatPath, SEAT_CONTEXT_TOKENS_BOUNDS, errors);
    const dailyRequestBudget = readConductorMinutes(entry, 'dailyRequestBudget', seatPath, SEAT_DAILY_REQUEST_BUDGET_BOUNDS, errors);
    if (id !== undefined) {
      if (seenIds.has(id)) {
        repeated = true;
      } else {
        seenIds.add(id);
      }
    }
    if (
      id === undefined ||
      tool === undefined ||
      model === undefined ||
      roles === undefined ||
      costClass === undefined
    ) {
      continue;
    }
    seats.push({
      id,
      tool,
      model,
      ...(variant !== undefined ? { variant } : {}),
      ...(agent !== undefined ? { agent } : {}),
      roles,
      costClass,
      ...(health !== undefined ? { health } : {}),
      ...(availability as Pick<SeatSection, 'state' | 'reason' | 'until'>),
      ...(reviewApiModel !== undefined ? { reviewApiModel } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(dailyRequestBudget !== undefined ? { dailyRequestBudget } : {}),
    });
  }
  if (repeated) {
    errors.push('seats: seat ids must be unique');
  }
  return seats;
}

function parseChainSteps(
  entry: unknown,
  chainPath: string,
  errors: string[],
): ChainStep[] | undefined {
  if (!Array.isArray(entry)) {
    errors.push(`${chainPath}: must be an array`);
    return undefined;
  }
  if (entry.length === 0) {
    errors.push(`${chainPath}: must be a non-empty array`);
    return undefined;
  }
  const steps: ChainStep[] = [];
  for (let index = 0; index < entry.length; index += 1) {
    const stepPath = `${chainPath}[${index}]`;
    const step = entry[index];
    if (!isJsonObject(step)) {
      errors.push(`${stepPath}: must be an object`);
      continue;
    }
    collectUnknownKeys(step, CHAIN_STEP_KEYS, stepPath, errors);
    const seatId = readRequiredString(
      step,
      'seatId',
      `${stepPath}.seatId`,
      errors,
    );
    let triggers: ChainTrigger[] | undefined;
    if (Object.hasOwn(step, 'triggers')) {
      const triggerValue = step.triggers;
      if (!Array.isArray(triggerValue)) {
        errors.push(`${stepPath}.triggers: must be an array`);
      } else {
        const list: ChainTrigger[] = [];
        for (
          let triggerIndex = 0;
          triggerIndex < triggerValue.length;
          triggerIndex += 1
        ) {
          const trigger = triggerValue[triggerIndex];
          const known =
            typeof trigger === 'string'
              ? CHAIN_TRIGGERS.find((candidate) => candidate === trigger)
              : undefined;
          if (known === undefined) {
            errors.push(
              `${stepPath}.triggers[${triggerIndex}]: must be a known trigger`,
            );
            continue;
          }
          list.push(known);
        }
        triggers = list;
      }
    }
    const availability = readSeatAvailability(step, stepPath, errors, true);
    if (seatId === undefined) {
      continue;
    }
    steps.push({
      seatId,
      ...(triggers !== undefined ? { triggers } : {}),
      ...availability,
    });
  }
  return steps;
}

function parseV2Chains(
  value: JsonObject,
  knownSeatIds: ReadonlySet<string>,
  errors: string[],
): ChainsSection | undefined {
  if (!Object.hasOwn(value, 'chains')) {
    return undefined;
  }
  const section = value.chains;
  if (!isJsonObject(section)) {
    errors.push('chains: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, CHAIN_KEYS, 'chains', errors);
  const chains: Mutable<ChainsSection> = {};
  for (const role of CHAIN_KEYS) {
    if (!Object.hasOwn(section, role)) {
      continue;
    }
    const steps = parseChainSteps(section[role], `chains.${role}`, errors);
    if (steps === undefined) {
      continue;
    }
    for (let index = 0; index < steps.length; index += 1) {
      if (!knownSeatIds.has(steps[index].seatId)) {
        errors.push(`chains.${role}[${index}].seatId: unknown seat`);
      }
    }
    chains[role] = steps;
  }
  return chains;
}

function parseV2Policy(
  value: JsonObject,
  errors: string[],
  warnings: string[],
  installationSeats: readonly SeatSection[] | undefined,
  hosts: Readonly<Record<string, HostSection>> | undefined,
): PolicySection | undefined {
  if (!Object.hasOwn(value, 'policy')) {
    return undefined;
  }
  const section = value.policy;
  if (!isJsonObject(section)) {
    errors.push('policy: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, POLICY_KEYS, 'policy', errors);
  let forbiddenRoutes: PolicySection['forbiddenRoutes'];
  if (Object.hasOwn(section, 'forbiddenRoutes')) {
    const routes = section.forbiddenRoutes;
    if (!Array.isArray(routes)) {
      errors.push('policy.forbiddenRoutes: must be an array');
    } else {
      const list: { tool: string; modelPattern: string }[] = [];
      for (let index = 0; index < routes.length; index += 1) {
        const routePath = `policy.forbiddenRoutes[${index}]`;
        const route = routes[index];
        if (!isJsonObject(route)) {
          errors.push(`${routePath}: must be an object`);
          continue;
        }
        collectUnknownKeys(route, FORBIDDEN_ROUTE_KEYS, routePath, errors);
        const tool = readRequiredString(
          route,
          'tool',
          `${routePath}.tool`,
          errors,
        );
        const modelPattern = readRequiredString(
          route,
          'modelPattern',
          `${routePath}.modelPattern`,
          errors,
        );
        if (tool === undefined || modelPattern === undefined) {
          continue;
        }
        list.push({ tool, modelPattern });
      }
      forbiddenRoutes = list;
    }
  }
  let perLaneCostCeiling: number | undefined;
  const providerBudgets = parseProviderBudgets(section, errors);
  if (Object.hasOwn(section, 'perLaneCostCeiling')) {
    const ceiling = section.perLaneCostCeiling;
    if (
      typeof ceiling !== 'number' ||
      !Number.isFinite(ceiling) ||
      ceiling < 0
    ) {
      errors.push('policy.perLaneCostCeiling: must be a non-negative number');
    } else {
      perLaneCostCeiling = ceiling;
    }
  }
  let useFreeSeats: boolean | undefined;
  if (Object.hasOwn(section, 'useFreeSeats')) {
    const value = section.useFreeSeats;
    if (typeof value !== 'boolean') {
      errors.push('policy.useFreeSeats: must be a boolean');
    } else {
      useFreeSeats = value;
    }
  }
  let notifications: boolean | undefined;
  if (Object.hasOwn(section, 'notifications')) {
    const value = section.notifications;
    if (typeof value !== 'boolean') {
      errors.push('policy.notifications: must be a boolean');
    } else {
      notifications = value;
    }
  }
  const liveTail = parseLiveTailPolicy(section, errors);
  const autoMerge = parseAutoMergePolicy(section, errors);
  const conductor = parseConductorPolicy(section, errors, installationSeats, hosts);
  const board = parseBoardPolicy(section, errors);
  const telemetry = parsePolicyBlock(section, 'telemetry', readTelemetryPolicyBlock, errors);
  const seats: SeatsPolicy | undefined = parsePolicyBlock(section, 'seats', readSeatsPolicyBlock, errors);
  const sentinel: SentinelPolicy | undefined = parsePolicyBlock(section, 'sentinel', readSentinelPolicyBlock, errors);
  const merge = parseMergePolicy(section, errors);
  const daemon = parseMergeDaemonPolicy(section, errors, warnings);
  const unitSize = parseUnitSizePolicy(section, errors);
  const dispatch = parseDispatchPolicy(section, errors);
  const alerts: AlertsPolicy | undefined = parsePolicyBlock(section, 'alerts', readAlertsPolicyBlock, errors);
  return {
    ...(forbiddenRoutes !== undefined ? { forbiddenRoutes } : {}),
    ...(providerBudgets !== undefined ? { providerBudgets } : {}),
    ...(perLaneCostCeiling !== undefined ? { perLaneCostCeiling } : {}),
    ...(useFreeSeats !== undefined ? { useFreeSeats } : {}),
    ...(notifications !== undefined ? { notifications } : {}),
    ...(liveTail !== undefined ? { liveTail } : {}),
    ...(autoMerge !== undefined ? { autoMerge } : {}),
    ...(conductor !== undefined ? { conductor } : {}),
    ...(board !== undefined ? { board } : {}),
    ...(telemetry !== undefined ? { telemetry } : {}),
    ...(seats !== undefined ? { seats } : {}),
    ...(sentinel !== undefined ? { sentinel } : {}),
    ...(merge !== undefined ? { merge } : {}),
    ...(daemon !== undefined ? { daemon } : {}),
    ...(unitSize !== undefined ? { unitSize } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    ...(alerts !== undefined ? { alerts } : {}),
  };
}

/** The largest number of provider budgets one policy may declare (CL2). */
const MAX_PROVIDER_BUDGETS = 16;

const PROVIDER_BUDGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * `policy.providerBudgets` (CL2): absent means no cap anywhere. Every entry
 * is read through its own data properties, so a getter never runs; a
 * non-array, an array hole, more than 16 entries, an unknown key, an
 * accessor, a non-positive or non-finite `monthlyUsd`, an invalid or
 * secret-shaped `provider`, or a duplicate `provider` is refused with an
 * error that names the field and never echoes the value.
 */
function parseProviderBudgets(
  section: JsonObject,
  errors: string[],
): PolicySection['providerBudgets'] {
  if (!Object.hasOwn(section, 'providerBudgets')) {
    return undefined;
  }
  const raw = readOwnDataProperty(section, 'providerBudgets');
  if (!Array.isArray(raw)) {
    errors.push('policy.providerBudgets: must be an array');
    return undefined;
  }
  if (raw.length > MAX_PROVIDER_BUDGETS) {
    errors.push(`policy.providerBudgets: at most ${MAX_PROVIDER_BUDGETS} entries`);
    return undefined;
  }
  const budgets: { provider: string; monthlyUsd: number }[] = [];
  const seenProviders = new Set<string>();
  let hadError = false;
  for (let index = 0; index < raw.length; index += 1) {
    const entryPath = `policy.providerBudgets[${index}]`;
    if (!Object.hasOwn(raw, String(index))) {
      errors.push(`${entryPath}: must be present (no array hole)`);
      hadError = true;
      continue;
    }
    const entry = readOwnDataProperty(raw as unknown as Record<string, unknown>, String(index));
    if (!isPlainRecord(entry)) {
      errors.push(`${entryPath}: must be an object`);
      hadError = true;
      continue;
    }
    if (hasUnknownKeys(entry, PROVIDER_BUDGET_KEYS)) {
      errors.push(`${entryPath}: has an unknown key`);
      hadError = true;
      continue;
    }
    const provider = readOwnDataProperty(entry, 'provider');
    if (
      typeof provider !== 'string' ||
      !PROVIDER_BUDGET_ID_PATTERN.test(provider) ||
      containsSecretShape(provider)
    ) {
      errors.push(`${entryPath}.provider: must be a provider identifier`);
      hadError = true;
      continue;
    }
    const monthlyUsd = readOwnDataProperty(entry, 'monthlyUsd');
    if (typeof monthlyUsd !== 'number' || !Number.isFinite(monthlyUsd) || monthlyUsd <= 0) {
      errors.push(`${entryPath}.monthlyUsd: must be a positive number`);
      hadError = true;
      continue;
    }
    if (seenProviders.has(provider)) {
      errors.push(`${entryPath}.provider: duplicate provider`);
      hadError = true;
      continue;
    }
    seenProviders.add(provider);
    budgets.push({ provider, monthlyUsd });
  }
  return hadError ? undefined : budgets;
}

function parseLiveTailPolicy(
  section: JsonObject,
  errors: string[],
): LiveTailPolicy | undefined {
  if (!Object.hasOwn(section, 'liveTail')) {
    return undefined;
  }
  const value = section.liveTail;
  if (!isJsonObject(value)) {
    errors.push('policy.liveTail: must be an object');
    return undefined;
  }
  collectUnknownKeys(value, LIVE_TAIL_KEYS, 'policy.liveTail', errors);
  if (!Object.hasOwn(value, 'content')) {
    errors.push('policy.liveTail.content: required');
    return undefined;
  }
  const content = value.content;
  if (content !== 'summaries' && content !== 'full') {
    errors.push('policy.liveTail.content: must be one of summaries, full');
    return undefined;
  }
  return { content };
}

function readAutoMergeBoolean(
  record: JsonObject,
  field: string,
  errors: string[],
): boolean {
  if (!Object.hasOwn(record, field)) {
    errors.push(`policy.autoMerge.${field}: required`);
    return false;
  }
  const value = record[field];
  if (typeof value !== 'boolean') {
    errors.push(`policy.autoMerge.${field}: must be a boolean`);
    return false;
  }
  return value;
}

function parseAutoMergePolicy(
  section: JsonObject,
  errors: string[],
): AutoMergePolicy | undefined {
  if (!Object.hasOwn(section, 'autoMerge')) {
    return undefined;
  }
  const value = section.autoMerge;
  if (!isJsonObject(value)) {
    errors.push('policy.autoMerge: must be an object');
    return undefined;
  }
  // The field readers return placeholders on error; the errors.length guard
  // below discards them, so a placeholder never reaches the returned policy.
  const before = errors.length;
  collectUnknownKeys(value, AUTO_MERGE_KEYS, 'policy.autoMerge', errors);
  const enabled = readAutoMergeBoolean(value, 'enabled', errors);
  const allowHighRisk = readAutoMergeBoolean(value, 'allowHighRisk', errors);
  let onBlocked: AutoMergePolicy['onBlocked'] = 'ask-owner';
  if (!Object.hasOwn(value, 'onBlocked')) {
    errors.push('policy.autoMerge.onBlocked: required');
  } else {
    const candidate = value.onBlocked;
    if (candidate !== 'ask-owner' && candidate !== 'hold') {
      errors.push('policy.autoMerge.onBlocked: must be one of ask-owner, hold');
    } else {
      onBlocked = candidate;
    }
  }
  if (errors.length !== before) {
    return undefined;
  }
  return { enabled, allowHighRisk, onBlocked };
}

function readConductorBoolean(
  record: JsonObject,
  field: string,
  path: string,
  errors: string[],
  required: boolean,
): boolean | undefined {
  if (!Object.hasOwn(record, field)) {
    if (required) {
      errors.push(`${path}.${field}: required`);
    }
    return undefined;
  }
  const value = record[field];
  if (typeof value !== 'boolean') {
    errors.push(`${path}.${field}: must be a boolean`);
    return undefined;
  }
  return value;
}

/** The optional `policy.dispatch` block. */
function parseDispatchPolicy(section: JsonObject, errors: string[]): DispatchPolicy | undefined {
  if (!Object.hasOwn(section, 'dispatch')) {
    return undefined;
  }
  const value = section.dispatch;
  if (!isJsonObject(value)) {
    errors.push('policy.dispatch: must be an object');
    return undefined;
  }
  collectUnknownKeys(value, DISPATCH_POLICY_KEYS, 'policy.dispatch', errors);
  const holdOnRedBase = readConductorBoolean(value, 'holdOnRedBase', 'policy.dispatch', errors, false);
  return holdOnRedBase === undefined ? {} : { holdOnRedBase };
}

/** The optional `policy.unitSize` block: a budget per tier, every field optional. */
function parseUnitSizePolicy(section: JsonObject, errors: string[]): UnitSizePolicy | undefined {
  if (!Object.hasOwn(section, 'unitSize')) {
    return undefined;
  }
  const value = section.unitSize;
  if (!isJsonObject(value)) {
    errors.push('policy.unitSize: must be an object');
    return undefined;
  }
  collectUnknownKeys(value, UNIT_SIZE_KEYS, 'policy.unitSize', errors);
  const tier1 = parseUnitSizeTier(value, 'tier1', errors);
  const tier2 = parseUnitSizeTier(value, 'tier2', errors);
  return { ...(tier1 === undefined ? {} : { tier1 }), ...(tier2 === undefined ? {} : { tier2 }) };
}

function parseUnitSizeTier(unitSize: JsonObject, tier: 'tier1' | 'tier2', errors: string[]): UnitSizeTierPolicy | undefined {
  if (!Object.hasOwn(unitSize, tier)) {
    return undefined;
  }
  const path = `policy.unitSize.${tier}`;
  const value = unitSize[tier];
  if (!isJsonObject(value)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(value, UNIT_SIZE_TIER_KEYS, path, errors);
  const maxOwnedFiles = readConductorMinutes(value, 'maxOwnedFiles', path, UNIT_SIZE_BOUNDS.maxOwnedFiles, errors);
  const maxChangedLines = readConductorMinutes(value, 'maxChangedLines', path, UNIT_SIZE_BOUNDS.maxChangedLines, errors);
  return {
    ...(maxOwnedFiles === undefined ? {} : { maxOwnedFiles }),
    ...(maxChangedLines === undefined ? {} : { maxChangedLines }),
  };
}

function readConductorMinutes(
  record: JsonObject,
  field: string,
  path: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, field)) {
    return undefined;
  }
  const value = record[field];
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    errors.push(`${path}.${field}: must be an integer ${bounds.min}..${bounds.max}`);
    return undefined;
  }
  return value;
}

function readConductorPremergeMode(
  record: JsonObject,
  errors: string[],
): ConductorPremergeMode | undefined {
  if (!Object.hasOwn(record, 'premergeMode')) {
    return undefined;
  }
  const value = record.premergeMode;
  if (value !== 'human-gate' && value !== 'auto-attest') {
    errors.push('policy.conductor.premergeMode: must be one of human-gate, auto-attest');
    return undefined;
  }
  return value;
}

function readConductorSlowSuites(record: JsonObject, errors: string[]): ConductorSlowSuites | undefined {
  if (!Object.hasOwn(record, 'slowSuites')) {
    return undefined;
  }
  const value = record.slowSuites;
  if (value !== 'local' && value !== 'ci') {
    errors.push('policy.conductor.slowSuites: must be one of local, ci');
    return undefined;
  }
  return value;
}

function readConductorLaneRepository(record: JsonObject, errors: string[]): ConductorLaneRepository | undefined {
  if (!Object.hasOwn(record, 'laneRepository')) {
    return undefined;
  }
  const value = record.laneRepository;
  if (value !== 'worktree' && value !== 'own') {
    errors.push('policy.conductor.laneRepository: must be one of worktree, own');
    return undefined;
  }
  return value;
}

function parseConductorRepairs(
  reaper: JsonObject,
  errors: string[],
): ConductorReaperRepairs | undefined {
  if (!Object.hasOwn(reaper, 'repairs')) {
    return undefined;
  }
  const value = reaper.repairs;
  if (!isJsonObject(value)) {
    errors.push('policy.conductor.reaper.repairs: must be an object');
    return undefined;
  }
  collectUnknownKeys(
    value,
    CONDUCTOR_REAPER_REPAIR_KINDS,
    'policy.conductor.reaper.repairs',
    errors,
  );
  const repairs: Mutable<ConductorReaperRepairs> = {};
  for (const kind of CONDUCTOR_REAPER_REPAIR_KINDS) {
    if (!Object.hasOwn(value, kind)) {
      continue;
    }
    const flag = readOwnDataProperty(value, kind);
    if (typeof flag !== 'boolean') {
      errors.push(`policy.conductor.reaper.repairs.${kind}: must be a boolean`);
      continue;
    }
    repairs[kind] = flag;
  }
  return repairs;
}

function readConductorReaperNumber(
  record: JsonObject,
  field: string,
  path: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, field)) {
    return undefined;
  }
  const value = readOwnDataProperty(record as Record<string, unknown>, field);
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    errors.push(`${path}.${field}: must be an integer ${bounds.min}..${bounds.max}`);
    return undefined;
  }
  return value;
}

function parseConductorWorktrees(
  reaper: JsonObject,
  errors: string[],
): ConductorReaperWorktreePolicy | undefined {
  if (!Object.hasOwn(reaper, 'worktrees')) {
    return undefined;
  }
  const value = readOwnDataProperty(reaper as Record<string, unknown>, 'worktrees');
  if (!isJsonObject(value)) {
    errors.push('policy.conductor.reaper.worktrees: must be an object');
    return undefined;
  }
  collectUnknownKeys(
    value,
    CONDUCTOR_REAPER_WORKTREE_KEYS,
    'policy.conductor.reaper.worktrees',
    errors,
  );
  const retentionHours = readConductorReaperNumber(
    value,
    'retentionHours',
    'policy.conductor.reaper.worktrees',
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.retentionHours,
    errors,
  );
  const maxRemovalsPerPass = readConductorReaperNumber(
    value,
    'maxRemovalsPerPass',
    'policy.conductor.reaper.worktrees',
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.maxRemovalsPerPass,
    errors,
  );
  const passBudgetSeconds = readConductorReaperNumber(
    value,
    'passBudgetSeconds',
    'policy.conductor.reaper.worktrees',
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.passBudgetSeconds,
    errors,
  );
  const gateJobRetentionDays = readConductorReaperNumber(
    value,
    'gateJobRetentionDays',
    'policy.conductor.reaper.worktrees',
    CONDUCTOR_REAPER_WORKTREE_BOUNDS.gateJobRetentionDays,
    errors,
  );
  let extraRoots: ConductorReaperWorktreePolicy['extraRoots'];
  if (Object.hasOwn(value, 'extraRoots')) {
    const read = readExtraRoots(readOwnDataProperty(value as Record<string, unknown>, 'extraRoots'));
    if ('problems' in read) {
      for (const problem of read.problems) {
        errors.push(`policy.conductor.reaper.worktrees.extraRoots${problem.startsWith('[') ? '' : ': '}${problem}`);
      }
    } else {
      extraRoots = read.roots;
    }
  }
  return {
    ...(retentionHours !== undefined ? { retentionHours } : {}),
    ...(maxRemovalsPerPass !== undefined ? { maxRemovalsPerPass } : {}),
    ...(passBudgetSeconds !== undefined ? { passBudgetSeconds } : {}),
    ...(gateJobRetentionDays !== undefined ? { gateJobRetentionDays } : {}),
    ...(extraRoots !== undefined ? { extraRoots } : {}),
  };
}

function parseConductorDisk(
  reaper: JsonObject,
  errors: string[],
): ConductorReaperDiskPolicy | undefined {
  if (!Object.hasOwn(reaper, 'disk')) {
    return undefined;
  }
  const value = readOwnDataProperty(reaper as Record<string, unknown>, 'disk');
  if (!isJsonObject(value)) {
    errors.push('policy.conductor.reaper.disk: must be an object');
    return undefined;
  }
  collectUnknownKeys(
    value,
    CONDUCTOR_REAPER_DISK_KEYS,
    'policy.conductor.reaper.disk',
    errors,
  );
  const minFreePercent = readConductorReaperNumber(
    value,
    'minFreePercent',
    'policy.conductor.reaper.disk',
    CONDUCTOR_REAPER_DISK_BOUNDS.minFreePercent,
    errors,
  );
  const clearFreePercent = readConductorReaperNumber(
    value,
    'clearFreePercent',
    'policy.conductor.reaper.disk',
    CONDUCTOR_REAPER_DISK_BOUNDS.clearFreePercent,
    errors,
  );
  if ((minFreePercent ?? 15) >= (clearFreePercent ?? 20)) {
    errors.push('policy.conductor.reaper.disk: minFreePercent must be less than clearFreePercent');
  }
  return {
    ...(minFreePercent !== undefined ? { minFreePercent } : {}),
    ...(clearFreePercent !== undefined ? { clearFreePercent } : {}),
  };
}

function parseConductorArchive(
  reaper: JsonObject,
  errors: string[],
): ConductorReaperArchivePolicy | undefined {
  if (!Object.hasOwn(reaper, 'archive')) {
    return undefined;
  }
  const value = readOwnDataProperty(reaper as Record<string, unknown>, 'archive');
  if (!isJsonObject(value)) {
    errors.push('policy.conductor.reaper.archive: must be an object');
    return undefined;
  }
  collectUnknownKeys(value, CONDUCTOR_REAPER_ARCHIVE_KEYS, 'policy.conductor.reaper.archive', errors);
  let destination: string | undefined;
  if (Object.hasOwn(value, 'destination')) {
    const raw = readOwnDataProperty(value as Record<string, unknown>, 'destination');
    if (isArchiveDestination(raw)) {
      destination = raw;
    } else {
      errors.push(
        'policy.conductor.reaper.archive.destination: must be an absolute directory path with no ".." segment',
      );
    }
  }
  const retentionDays = readConductorReaperNumber(
    value,
    'retentionDays',
    'policy.conductor.reaper.archive',
    CONDUCTOR_REAPER_ARCHIVE_BOUNDS.retentionDays,
    errors,
  );
  let excludeProjects: readonly string[] | undefined;
  if (Object.hasOwn(value, 'excludeProjects')) {
    const raw = readOwnDataProperty(value as Record<string, unknown>, 'excludeProjects');
    if (isArchiveProjectIdList(raw)) {
      excludeProjects = [...raw];
    } else {
      errors.push(
        'policy.conductor.reaper.archive.excludeProjects: must be an array of project ids (letters, digits, ".", "_", "-"; at most 64 characters; no duplicates; at most 256 ids)',
      );
    }
  }
  return {
    ...(destination !== undefined ? { destination } : {}),
    ...(retentionDays !== undefined ? { retentionDays } : {}),
    ...(excludeProjects !== undefined ? { excludeProjects } : {}),
    ...parseLaneArchive(value, errors),
  };
}

/** The opt-in lane archive keys; their relation to other folders is judged by `refuseUnsafeLaneArchive`. */
function parseLaneArchive(
  archive: JsonObject,
  errors: string[],
): Pick<ConductorReaperArchivePolicy, 'lanes' | 'laneParkedMinutes'> {
  const path = 'policy.conductor.reaper.archive';
  let lanes: string | undefined;
  if (Object.hasOwn(archive, 'lanes')) {
    const raw = readOwnDataProperty(archive as Record<string, unknown>, 'lanes');
    if (isExtraRootPath(raw)) {
      lanes = raw;
    } else {
      errors.push(`${path}.lanes: must be an absolute directory path other than "/", with no empty, "." or ".." segment`);
    }
  }
  const laneParkedMinutes = readConductorReaperNumber(
    archive,
    'laneParkedMinutes',
    path,
    CONDUCTOR_REAPER_ARCHIVE_BOUNDS.laneParkedMinutes,
    errors,
  );
  if (Object.hasOwn(archive, 'laneParkedMinutes') && !Object.hasOwn(archive, 'lanes')) {
    errors.push(`${path}.laneParkedMinutes: needs lanes`);
  }
  return {
    ...(lanes !== undefined ? { lanes } : {}),
    ...(laneParkedMinutes !== undefined ? { laneParkedMinutes } : {}),
  };
}

/**
 * Refuses a lane archive that equals, lies inside or contains a folder the clean-up removes worktrees from, or the
 * clone of one. Project clones are not in this file: the archive itself checks those, and every link, on the host.
 */
function refuseUnsafeLaneArchive(
  reaper: ConductorReaperPolicy | undefined,
  hosts: Readonly<Record<string, HostSection>> | undefined,
  errors: string[],
): void {
  const lanes = reaper?.archive?.lanes;
  if (lanes === undefined) {
    return;
  }
  const folders = [
    ...Object.values(hosts ?? {}).map((host) => host.worktreeRoot),
    ...(reaper?.worktrees?.extraRoots ?? []).flatMap((root) => [root.path, root.repository]),
  ].map((folder) => folder.replace(/\/+$/, ''));
  if (folders.some((folder) => `${lanes}/`.startsWith(`${folder}/`) || `${folder}/`.startsWith(`${lanes}/`))) {
    errors.push(
      'policy.conductor.reaper.archive.lanes: must not be, lie inside or contain a worktreeRoot, an extra root or its repository',
    );
  }
}

function parseConductorReaper(
  conductor: JsonObject,
  errors: string[],
): ConductorReaperPolicy | undefined {
  if (!Object.hasOwn(conductor, 'reaper')) {
    return undefined;
  }
  const value = conductor.reaper;
  if (!isJsonObject(value)) {
    errors.push('policy.conductor.reaper: must be an object');
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, CONDUCTOR_REAPER_KEYS, 'policy.conductor.reaper', errors);
  const enabled = readConductorBoolean(value, 'enabled', 'policy.conductor.reaper', errors, true);
  const intervalMinutes = readConductorMinutes(
    value,
    'intervalMinutes',
    'policy.conductor.reaper',
    CONDUCTOR_MINUTE_BOUNDS.intervalMinutes,
    errors,
  );
  const graceMinutes = readConductorMinutes(
    value,
    'graceMinutes',
    'policy.conductor.reaper',
    CONDUCTOR_MINUTE_BOUNDS.graceMinutes,
    errors,
  );
  const staleStopMinutes = readConductorMinutes(
    value,
    'staleStopMinutes',
    'policy.conductor.reaper',
    CONDUCTOR_MINUTE_BOUNDS.staleStopMinutes,
    errors,
  );
  const repairs = parseConductorRepairs(value, errors);
  const worktrees = parseConductorWorktrees(value, errors);
  const disk = parseConductorDisk(value, errors);
  const archive = parseConductorArchive(value, errors);
  if (errors.length !== before || enabled === undefined) {
    return undefined;
  }
  return {
    enabled,
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(graceMinutes !== undefined ? { graceMinutes } : {}),
    ...(staleStopMinutes !== undefined ? { staleStopMinutes } : {}),
    ...(repairs !== undefined ? { repairs } : {}),
    ...(worktrees !== undefined ? { worktrees } : {}),
    ...(disk !== undefined ? { disk } : {}),
    ...(archive !== undefined ? { archive } : {}),
  };
}

function isConductorOrchestratorTickObject(value: unknown): value is JsonObject {
  return isJsonObject(value) && !types.isProxy(value);
}

function parseConductorOrchestratorInteger(
  record: JsonObject,
  field: string,
  path: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): number | undefined {
  const value = readOwnDataProperty(record as Record<string, unknown>, field);
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    errors.push(`${path}.${field}: must be an integer ${bounds.min}..${bounds.max}`);
    return undefined;
  }
  return value;
}

function parseConductorOrchestratorModeField(
  value: JsonObject,
  path: string,
  errors: string[],
): ConductorOrchestratorTickMode | undefined {
  if (!Object.hasOwn(value, 'mode')) {
    return undefined;
  }
  const mode = readOwnDataProperty(value as Record<string, unknown>, 'mode');
  if (mode === 'off' || mode === 'shadow' || mode === 'act') {
    return mode;
  }
  errors.push(`${path}.mode: must be one of off, shadow, act`);
  return undefined;
}

function parseConductorOrchestratorActEnabledField(
  value: JsonObject,
  path: string,
  errors: string[],
): boolean | undefined {
  if (!Object.hasOwn(value, 'actEnabled')) {
    return undefined;
  }
  const actEnabled = readOwnDataProperty(value as Record<string, unknown>, 'actEnabled');
  if (typeof actEnabled === 'boolean') {
    return actEnabled;
  }
  errors.push(`${path}.actEnabled: must be a boolean`);
  return undefined;
}

function parseConductorOrchestratorIntegerField(
  value: JsonObject,
  field: string,
  path: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(value, field)) {
    return undefined;
  }
  return parseConductorOrchestratorInteger(value, field, path, bounds, errors);
}

function parseConductorOrchestratorChain(
  value: unknown,
  seatIds: ReadonlySet<string>,
  errors: string[],
): readonly string[] | undefined {
  const path = 'policy.conductor.orchestratorTick.chain';
  if (!Array.isArray(value) || types.isProxy(value)) {
    errors.push(`${path}: must be an array`);
    return undefined;
  }
  if (value.length > CONDUCTOR_ORCHESTRATOR_TICK_CHAIN_MAX) {
    errors.push(`${path}: must contain at most ${CONDUCTOR_ORCHESTRATOR_TICK_CHAIN_MAX} seat ids`);
    return undefined;
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !('value' in descriptor)) {
      errors.push(`${path}: must contain seat ids`);
      return undefined;
    }
    const seatId = descriptor.value;
    if (typeof seatId !== 'string' || seatId.length === 0) {
      errors.push(`${path}: must contain seat ids`);
      return undefined;
    }
    if (!seatIds.has(seatId)) {
      errors.push(`${path}: unknown seat id`);
      return undefined;
    }
    if (seen.has(seatId)) {
      errors.push(`${path}: duplicate seat id`);
      return undefined;
    }
    seen.add(seatId);
    chain.push(seatId);
  }
  return chain;
}

function parseConductorOrchestratorChainField(
  value: JsonObject,
  mode: ConductorOrchestratorTickMode | undefined,
  seats: readonly SeatSection[] | undefined,
  errors: string[],
): readonly string[] | undefined {
  const path = 'policy.conductor.orchestratorTick.chain';
  if (!Object.hasOwn(value, 'chain')) {
    if (mode !== undefined && mode !== 'off') {
      errors.push(`${path}: must not be empty unless mode is off`);
    }
    return undefined;
  }
  const seatIds = new Set<string>((seats ?? []).map((seat) => seat.id));
  const chain = parseConductorOrchestratorChain(
    readOwnDataProperty(value as Record<string, unknown>, 'chain'),
    seatIds,
    errors,
  );
  if (chain?.length === 0 && mode !== undefined && mode !== 'off') {
    errors.push(`${path}: must not be empty unless mode is off`);
  }
  return chain;
}

function parseConductorOrchestratorCaps(
  value: JsonObject,
  errors: string[],
): ConductorOrchestratorTickCaps | undefined {
  const path = 'policy.conductor.orchestratorTick.caps';
  const before = errors.length;
  collectUnknownKeys(value, CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS, path, errors);
  const caps: {
    dispatch?: number;
    stop?: number;
    resume?: number;
    close?: number;
    ack?: number;
    escalate?: number;
  } = {};
  for (const key of CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    const cap = parseConductorOrchestratorInteger(
      value,
      key,
      path,
      CONDUCTOR_ORCHESTRATOR_TICK_CAP_BOUNDS[
        key as keyof ConductorOrchestratorTickCaps
      ],
      errors,
    );
    if (cap !== undefined) {
      caps[key as keyof ConductorOrchestratorTickCaps] = cap;
    }
  }
  return errors.length === before ? caps : undefined;
}

function parseConductorOrchestratorCapsField(
  value: JsonObject,
  errors: string[],
): ConductorOrchestratorTickCaps | undefined {
  if (!Object.hasOwn(value, 'caps')) {
    return undefined;
  }
  const caps = readOwnDataProperty(value as Record<string, unknown>, 'caps');
  if (!isConductorOrchestratorTickObject(caps)) {
    errors.push('policy.conductor.orchestratorTick.caps: must be an object');
    return undefined;
  }
  return parseConductorOrchestratorCaps(caps, errors);
}

function isConductorOrchestratorTickHost(
  hostName: string,
  tool: ConductorOrchestratorTickTool,
  hosts: Readonly<Record<string, HostSection>> | undefined,
): boolean {
  if (hosts === undefined || !Object.hasOwn(hosts, hostName)) {
    return false;
  }
  const host = readOwnDataProperty(hosts as Record<string, unknown>, hostName) as
    | HostSection
    | undefined;
  return (
    host !== undefined &&
    host.roles.includes('lane-runner') &&
    host.runner?.kind === tool
  );
}

function parseConductorOrchestratorScratchEntry(
  tool: ConductorOrchestratorTickTool,
  value: JsonObject,
  hosts: Readonly<Record<string, HostSection>> | undefined,
  errors: string[],
): ConductorOrchestratorTickScratchEntry | undefined {
  const path = `policy.conductor.orchestratorTick.scratch.${tool}`;
  collectUnknownKeys(value, CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS, path, errors);
  const host = readOwnDataProperty(value as Record<string, unknown>, 'host');
  const cloneDir = readOwnDataProperty(value as Record<string, unknown>, 'cloneDir');
  let valid = true;
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    !isConductorOrchestratorTickHost(host, tool, hosts)
  ) {
    errors.push(
      `${path}.host: must name a lane-runner host with runner kind "${tool}"`,
    );
    valid = false;
  }
  if (!isConductorOrchestratorTickCloneDir(cloneDir)) {
    errors.push(
      `${path}.cloneDir: must be an absolute normalised path (not /) with no empty, "." or ".." segment and at most 512 characters`,
    );
    valid = false;
  }
  if (!valid || typeof host !== 'string' || typeof cloneDir !== 'string') {
    return undefined;
  }
  return { host, cloneDir };
}

function parseConductorOrchestratorScratch(
  value: JsonObject,
  hosts: Readonly<Record<string, HostSection>> | undefined,
  errors: string[],
): ConductorOrchestratorTickScratch | undefined {
  const path = 'policy.conductor.orchestratorTick.scratch';
  const before = errors.length;
  collectUnknownKeys(value, CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS, path, errors);
  const scratch: {
    opencode?: ConductorOrchestratorTickScratchEntry;
    agy?: ConductorOrchestratorTickScratchEntry;
  } = {};
  for (const key of CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    const entryValue = readOwnDataProperty(value as Record<string, unknown>, key);
    if (!isConductorOrchestratorTickObject(entryValue)) {
      errors.push(`${path}.${key}: must be an object`);
      continue;
    }
    const entry = parseConductorOrchestratorScratchEntry(
      key as ConductorOrchestratorTickTool,
      entryValue,
      hosts,
      errors,
    );
    if (entry !== undefined) {
      scratch[key as ConductorOrchestratorTickTool] = entry;
    }
  }
  return errors.length === before ? scratch : undefined;
}

function parseConductorOrchestratorScratchField(
  value: JsonObject,
  hosts: Readonly<Record<string, HostSection>> | undefined,
  errors: string[],
): ConductorOrchestratorTickScratch | undefined {
  if (!Object.hasOwn(value, 'scratch')) {
    return undefined;
  }
  const scratch = readOwnDataProperty(value as Record<string, unknown>, 'scratch');
  if (!isConductorOrchestratorTickObject(scratch)) {
    errors.push('policy.conductor.orchestratorTick.scratch: must be an object');
    return undefined;
  }
  return parseConductorOrchestratorScratch(scratch, hosts, errors);
}

function parseConductorOrchestratorOperatorDirField(
  value: JsonObject,
  path: string,
  errors: string[],
): string | undefined {
  if (!Object.hasOwn(value, 'operatorDir')) {
    return undefined;
  }
  const operatorDir = readOwnDataProperty(value as Record<string, unknown>, 'operatorDir');
  if (!isConductorOrchestratorTickCloneDir(operatorDir)) {
    errors.push(
      `${path}.operatorDir: must be an absolute normalised path (not /) with no empty, "." or ".." segment and at most 512 characters`,
    );
    return undefined;
  }
  return operatorDir;
}

function parseConductorOrchestratorTick(
  conductor: JsonObject,
  seats: readonly SeatSection[] | undefined,
  hosts: Readonly<Record<string, HostSection>> | undefined,
  errors: string[],
): ConductorOrchestratorTickPolicy | undefined {
  if (!Object.hasOwn(conductor, 'orchestratorTick')) {
    return undefined;
  }
  const path = 'policy.conductor.orchestratorTick';
  const value = readOwnDataProperty(conductor as Record<string, unknown>, 'orchestratorTick');
  if (!isConductorOrchestratorTickObject(value)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, CONDUCTOR_ORCHESTRATOR_TICK_KEYS, path, errors);

  const mode = parseConductorOrchestratorModeField(value, path, errors);
  const actEnabled = parseConductorOrchestratorActEnabledField(value, path, errors);
  const everyPasses = parseConductorOrchestratorIntegerField(
    value,
    'everyPasses',
    path,
    CONDUCTOR_ORCHESTRATOR_TICK_EVERY_PASSES_BOUNDS,
    errors,
  );
  const chain = parseConductorOrchestratorChainField(value, mode, seats, errors);
  const caps = parseConductorOrchestratorCapsField(value, errors);
  const timeoutMinutes = parseConductorOrchestratorIntegerField(
    value,
    'timeoutMinutes',
    path,
    CONDUCTOR_ORCHESTRATOR_TICK_TIMEOUT_MINUTES_BOUNDS,
    errors,
  );
  const keepDays = parseConductorOrchestratorIntegerField(
    value,
    'keepDays',
    path,
    CONDUCTOR_ORCHESTRATOR_TICK_KEEP_DAYS_BOUNDS,
    errors,
  );
  const scratch = parseConductorOrchestratorScratchField(value, hosts, errors);
  const operatorDir = parseConductorOrchestratorOperatorDirField(value, path, errors);

  if (errors.length !== before) {
    return undefined;
  }
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(actEnabled !== undefined ? { actEnabled } : {}),
    ...(everyPasses !== undefined ? { everyPasses } : {}),
    ...(chain !== undefined ? { chain } : {}),
    ...(caps !== undefined ? { caps } : {}),
    ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
    ...(keepDays !== undefined ? { keepDays } : {}),
    ...(scratch !== undefined ? { scratch } : {}),
    ...(operatorDir !== undefined ? { operatorDir } : {}),
  };
}

function parseConductorPolicy(
  section: JsonObject,
  errors: string[],
  seats: readonly SeatSection[] | undefined,
  hosts: Readonly<Record<string, HostSection>> | undefined,
): ConductorPolicy | undefined {
  if (!Object.hasOwn(section, 'conductor')) {
    return undefined;
  }
  const value = section.conductor;
  if (!isJsonObject(value)) {
    errors.push('policy.conductor: must be an object');
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, CONDUCTOR_KEYS, 'policy.conductor', errors);
  const enabled = readConductorBoolean(value, 'enabled', 'policy.conductor', errors, true);
  const stopGraceMinutes = readConductorMinutes(
    value,
    'stopGraceMinutes',
    'policy.conductor',
    CONDUCTOR_MINUTE_BOUNDS.stopGraceMinutes,
    errors,
  );
  const phantomRunGraceMinutes = readConductorMinutes(
    value,
    'phantomRunGraceMinutes',
    'policy.conductor',
    CONDUCTOR_MINUTE_BOUNDS.phantomRunGraceMinutes,
    errors,
  );
  const fixNoProgressCapMinutes = readConductorMinutes(
    value,
    'fixNoProgressCapMinutes',
    'policy.conductor',
    CONDUCTOR_MINUTE_BOUNDS.fixNoProgressCapMinutes,
    errors,
  );
  const reviewSeatUnavailableWindowMinutes = readConductorMinutes(
    value,
    'reviewSeatUnavailableWindowMinutes',
    'policy.conductor',
    CONDUCTOR_MINUTE_BOUNDS.reviewSeatUnavailableWindowMinutes,
    errors,
  );
  const codeReviewBesideBriefCheck = Object.hasOwn(value, 'codeReviewBesideBriefCheck')
    ? readRequiredBoolean(value, 'codeReviewBesideBriefCheck', 'policy.conductor.codeReviewBesideBriefCheck', errors)
    : undefined;
  const convergingReviews = Object.hasOwn(value, 'convergingReviews')
    ? readRequiredBoolean(value, 'convergingReviews', 'policy.conductor.convergingReviews', errors)
    : undefined;
  const testsOnlyFixRound = Object.hasOwn(value, 'testsOnlyFixRound')
    ? readRequiredBoolean(value, 'testsOnlyFixRound', 'policy.conductor.testsOnlyFixRound', errors)
    : undefined;
  const premergeMode = readConductorPremergeMode(value, errors);
  const ciFixRounds = readConductorMinutes(
    value,
    'ciFixRounds',
    'policy.conductor',
    CONDUCTOR_CI_FIX_ROUNDS_BOUNDS,
    errors,
  );
  const slowSuites = readConductorSlowSuites(value, errors);
  const maxSeatParks = readConductorMinutes(
    value,
    'maxSeatParks',
    'policy.conductor',
    CONDUCTOR_MAX_SEAT_PARKS_BOUNDS,
    errors,
  );
  const waitAttentionHours = readConductorMinutes(
    value,
    'waitAttentionHours',
    'policy.conductor',
    CONDUCTOR_WAIT_ATTENTION_HOURS_BOUNDS,
    errors,
  );
  const maxDiffLines = readConductorMinutes(
    value,
    'maxDiffLines',
    'policy.conductor',
    CONDUCTOR_MAX_DIFF_LINES_BOUNDS,
    errors,
  );
  const maxDiffFiles = readConductorMinutes(
    value,
    'maxDiffFiles',
    'policy.conductor',
    CONDUCTOR_MAX_DIFF_FILES_BOUNDS,
    errors,
  );
  const gateSequence = Object.hasOwn(value, 'gateSequence')
    ? readRequiredBoolean(value, 'gateSequence', 'policy.conductor.gateSequence', errors)
    : undefined;
  const attestAllowOldQualityFindings = Object.hasOwn(value, 'attestAllowOldQualityFindings')
    ? readRequiredBoolean(value, 'attestAllowOldQualityFindings', 'policy.conductor.attestAllowOldQualityFindings', errors)
    : undefined;
  const detachedReviews = Object.hasOwn(value, 'detachedReviews')
    ? readRequiredBoolean(value, 'detachedReviews', 'policy.conductor.detachedReviews', errors)
    : undefined;
  const reviewQueueCap = Object.hasOwn(value, 'reviewQueueCap')
    ? readRequiredBoolean(value, 'reviewQueueCap', 'policy.conductor.reviewQueueCap', errors)
    : undefined;
  const ciRerunFailedOnce = Object.hasOwn(value, 'ciRerunFailedOnce')
    ? readRequiredBoolean(value, 'ciRerunFailedOnce', 'policy.conductor.ciRerunFailedOnce', errors)
    : undefined;
  const salvageResume = Object.hasOwn(value, 'salvageResume')
    ? readRequiredBoolean(value, 'salvageResume', 'policy.conductor.salvageResume', errors)
    : undefined;
  const mergeOwnerItems = Object.hasOwn(value, 'mergeOwnerItems')
    ? readRequiredBoolean(value, 'mergeOwnerItems', 'policy.conductor.mergeOwnerItems', errors)
    : undefined;
  const laneRepository = readConductorLaneRepository(value, errors);
  const orchestratorTick = parseConductorOrchestratorTick(value, seats, hosts, errors);
  const reaper = parseConductorReaper(value, errors);
  refuseUnsafeLaneArchive(reaper, hosts, errors);
  const reviewFixRounds = parseConductorReviewFixRounds(value, errors);
  const workOrders = parseConductorWorkOrders(value, errors);
  const watchLogs = parseConductorWatchLogs(value, errors);
  const autoStart = parseConductorAutoStart(value, errors);
  if (errors.length !== before || enabled === undefined) {
    return undefined;
  }
  return {
    enabled,
    ...(stopGraceMinutes !== undefined ? { stopGraceMinutes } : {}),
    ...(phantomRunGraceMinutes !== undefined ? { phantomRunGraceMinutes } : {}),
    ...(fixNoProgressCapMinutes !== undefined ? { fixNoProgressCapMinutes } : {}),
    ...(reviewSeatUnavailableWindowMinutes !== undefined ? { reviewSeatUnavailableWindowMinutes } : {}),
    ...(codeReviewBesideBriefCheck !== undefined ? { codeReviewBesideBriefCheck } : {}),
    ...(convergingReviews !== undefined ? { convergingReviews } : {}),
    ...(testsOnlyFixRound !== undefined ? { testsOnlyFixRound } : {}),
    ...(premergeMode !== undefined ? { premergeMode } : {}),
    ...(ciFixRounds !== undefined ? { ciFixRounds } : {}),
    ...(slowSuites !== undefined ? { slowSuites } : {}),
    ...(maxSeatParks !== undefined ? { maxSeatParks } : {}),
    ...(waitAttentionHours !== undefined ? { waitAttentionHours } : {}),
    ...(maxDiffLines !== undefined ? { maxDiffLines } : {}),
    ...(maxDiffFiles !== undefined ? { maxDiffFiles } : {}),
    ...(gateSequence !== undefined ? { gateSequence } : {}),
    ...(attestAllowOldQualityFindings !== undefined ? { attestAllowOldQualityFindings } : {}),
    ...(detachedReviews !== undefined ? { detachedReviews } : {}),
    ...(reviewQueueCap !== undefined ? { reviewQueueCap } : {}),
    ...(ciRerunFailedOnce !== undefined ? { ciRerunFailedOnce } : {}),
    ...(salvageResume !== undefined ? { salvageResume } : {}),
    ...(mergeOwnerItems !== undefined ? { mergeOwnerItems } : {}),
    ...(laneRepository !== undefined ? { laneRepository } : {}),
    ...(orchestratorTick !== undefined ? { orchestratorTick } : {}),
    ...(reaper !== undefined ? { reaper } : {}),
    ...(reviewFixRounds !== undefined ? { reviewFixRounds } : {}),
    ...(workOrders !== undefined ? { workOrders } : {}),
    ...(watchLogs !== undefined ? { watchLogs } : {}),
    ...(autoStart !== undefined ? { autoStart } : {}),
  };
}

function parseConductorReviewFixRounds(conductor: JsonObject, errors: string[]): ConductorReviewFixRoundsPolicy | undefined {
  if (!Object.hasOwn(conductor, 'reviewFixRounds')) {
    return undefined;
  }
  const path = 'policy.conductor.reviewFixRounds';
  const value = conductor.reviewFixRounds;
  if (!isJsonObject(value)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(value, CONDUCTOR_REVIEW_FIX_ROUNDS_KEYS, path, errors);
  const tier1 = readConductorMinutes(value, 'tier1', path, CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS, errors);
  const tier2 = readConductorMinutes(value, 'tier2', path, CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS, errors);
  return { ...(tier1 === undefined ? {} : { tier1 }), ...(tier2 === undefined ? {} : { tier2 }) };
}

function parseConductorWorkOrders(conductor: JsonObject, errors: string[]): ConductorWorkOrdersPolicy | undefined {
  if (!Object.hasOwn(conductor, 'workOrders')) {
    return undefined;
  }
  const value = conductor.workOrders;
  if (!isJsonObject(value)) {
    errors.push('policy.conductor.workOrders: must be an object');
    return undefined;
  }
  collectUnknownKeys(value, CONDUCTOR_WORK_ORDERS_KEYS, 'policy.conductor.workOrders', errors);
  const approvedTtlMinutes = readConductorMinutes(
    value,
    'approvedTtlMinutes',
    'policy.conductor.workOrders',
    CONDUCTOR_MINUTE_BOUNDS.approvedTtlMinutes,
    errors,
  );
  return approvedTtlMinutes === undefined ? {} : { approvedTtlMinutes };
}

function parseConductorWatchLogs(conductor: JsonObject, errors: string[]): ConductorWatchLogsPolicy | undefined {
  if (!Object.hasOwn(conductor, 'watchLogs')) {
    return undefined;
  }
  const path = 'policy.conductor.watchLogs';
  const value = conductor.watchLogs;
  if (!isJsonObject(value)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(value, CONDUCTOR_WATCH_LOGS_KEYS, path, errors);
  if (!Object.hasOwn(value, 'enabled')) {
    return {};
  }
  const enabled = readRequiredBoolean(value, 'enabled', `${path}.enabled`, errors);
  return enabled === undefined ? {} : { enabled };
}

function parseConductorAutoStart(conductor: JsonObject, errors: string[]): ConductorAutoStartPolicy | undefined {
  if (!Object.hasOwn(conductor, 'autoStart')) {
    return undefined;
  }
  const path = 'policy.conductor.autoStart';
  const value = conductor.autoStart;
  if (!isJsonObject(value)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(value, CONDUCTOR_AUTO_START_KEYS, path, errors);
  const enabled = readRequiredBoolean(value, 'enabled', `${path}.enabled`, errors);
  const maxPerPass = readConductorMinutes(value, 'maxPerPass', path, CONDUCTOR_AUTO_START_BOUNDS.maxPerPass, errors);
  const staleAfterDays = readConductorMinutes(
    value,
    'staleAfterDays',
    path,
    CONDUCTOR_AUTO_START_BOUNDS.staleAfterDays,
    errors,
  );
  if (enabled === undefined) {
    return undefined;
  }
  return {
    enabled,
    ...(maxPerPass === undefined ? {} : { maxPerPass }),
    ...(staleAfterDays === undefined ? {} : { staleAfterDays }),
  };
}

function readBoardMinutes(
  record: JsonObject,
  field: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, field)) {
    return undefined;
  }
  const value = readOwnDataProperty(record as Record<string, unknown>, field);
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    errors.push(`policy.board.${field}: must be an integer ${bounds.min}..${bounds.max}`);
    return undefined;
  }
  return value;
}

function parseBoardPolicy(
  section: JsonObject,
  errors: string[],
): BoardPolicySection | undefined {
  if (!Object.hasOwn(section, 'board')) {
    return undefined;
  }
  const value = readOwnDataProperty(section as Record<string, unknown>, 'board');
  if (!isJsonObject(value)) {
    errors.push('policy.board: must be an object');
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, BOARD_KEYS, 'policy.board', errors);
  const forgeStaleMinutes = readBoardMinutes(
    value,
    'forgeStaleMinutes',
    BOARD_BOUNDS.forgeStaleMinutes,
    errors,
  );
  const declarationTtlMinutes = readBoardMinutes(
    value,
    'declarationTtlMinutes',
    BOARD_BOUNDS.declarationTtlMinutes,
    errors,
  );
  const doneWindowDays = readBoardMinutes(
    value,
    'doneWindowDays',
    BOARD_BOUNDS.doneWindowDays,
    errors,
  );
  const forgeSyncMinutes = readBoardMinutes(
    value,
    'forgeSyncMinutes',
    BOARD_BOUNDS.forgeSyncMinutes,
    errors,
  );
  const stallMultiplier = readBoardMinutes(
    value,
    'stallMultiplier',
    BOARD_BOUNDS.stallMultiplier,
    errors,
  );
  if (errors.length !== before) {
    return undefined;
  }
  return {
    ...(forgeStaleMinutes !== undefined ? { forgeStaleMinutes } : {}),
    ...(declarationTtlMinutes !== undefined ? { declarationTtlMinutes } : {}),
    ...(doneWindowDays !== undefined ? { doneWindowDays } : {}),
    ...(forgeSyncMinutes !== undefined ? { forgeSyncMinutes } : {}),
    ...(stallMultiplier !== undefined ? { stallMultiplier } : {}),
  };
}

function mergeRepositoryPath(key: string, index: number): string {
  const readable = parseMergeRepositoryKey(key) !== undefined && !containsSecretShape(key);
  const label = readable ? JSON.stringify(key) : `#${index}`;
  return `policy.merge.repos[${label}]`;
}

function readMergeText(
  record: JsonObject,
  field: string,
  path: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): string | undefined {
  const value = record[field];
  if (typeof value !== 'string') {
    errors.push(`${path}.${field}: must be a string`);
    return undefined;
  }
  if (containsSecretShape(value)) {
    errors.push(`${path}.${field}: must not contain secret-shaped text`);
    return undefined;
  }
  if (value.length < bounds.min || value.length > bounds.max || value.trim() === '') {
    errors.push(
      `${path}.${field}: must be a non-blank string of ${bounds.min} to ${bounds.max} characters`,
    );
    return undefined;
  }
  return value;
}

function readMergeBoolean(
  record: JsonObject,
  field: string,
  path: string,
  errors: string[],
): boolean | undefined {
  const value = record[field];
  if (typeof value !== 'boolean') {
    errors.push(`${path}.${field}: must be a boolean`);
    return undefined;
  }
  return value;
}

function readMergeInteger(
  record: JsonObject,
  field: string,
  path: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): number | undefined {
  const value = record[field];
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    errors.push(`${path}.${field}: must be an integer between ${bounds.min} and ${bounds.max}`);
    return undefined;
  }
  return value;
}

function readMergeRequiredContexts(
  record: JsonObject,
  path: string,
  errors: string[],
): readonly string[] | undefined {
  const value = record.requiredContexts;
  const bounds = MERGE_POLICY_BOUNDS.requiredContexts;
  const lengths = MERGE_POLICY_BOUNDS.requiredContextLength;
  const field = `${path}.requiredContexts`;
  if (!Array.isArray(value)) {
    errors.push(`${field}: must be an array`);
    return undefined;
  }
  if (value.length < bounds.min || value.length > bounds.max) {
    errors.push(`${field}: must hold ${bounds.min} to ${bounds.max} entries`);
    return undefined;
  }
  const contexts: string[] = [];
  let valid = true;
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = readOwnDataProperty(
      value as unknown as Record<string, unknown>,
      String(index),
    );
    if (typeof entry !== 'string') {
      errors.push(`${field}[${index}]: must be a string`);
      valid = false;
    } else if (containsSecretShape(entry)) {
      errors.push(`${field}[${index}]: must not contain secret-shaped text`);
      valid = false;
    } else if (entry.length < lengths.min || entry.length > lengths.max || entry.trim() === '') {
      errors.push(
        `${field}[${index}]: must be a non-blank string of ${lengths.min} to ${lengths.max} characters`,
      );
      valid = false;
    } else if (contexts.includes(entry)) {
      errors.push(`${field}[${index}]: must be unique`);
      valid = false;
    } else {
      contexts.push(entry);
    }
  }
  return valid ? contexts : undefined;
}

/**
 * Read the optional check-to-app map of one merge repository. The map is
 * checked against the contexts written beside it, or against the default
 * contexts when that key is absent. The returned object is ordinary and keeps
 * the written key order; an error names only the field and a fixed rule.
 */
function readMergeRequiredContextApps(
  entry: JsonObject,
  path: string,
  requiredContexts: readonly string[],
  errors: string[],
): Readonly<Record<string, string>> | undefined {
  const field = `${path}.requiredContextApps`;
  const bounds = MERGE_POLICY_BOUNDS.requiredContexts;
  const value = readOwnDataProperty(entry as Record<string, unknown>, 'requiredContextApps');
  const result = readRequiredContextApps(value, requiredContexts);
  if (!result.ok) {
    switch (result.problem) {
      case 'not-an-object':
        errors.push(`${field}: must be an object`);
        break;
      case 'entry-count':
        errors.push(
          `${field}: must hold ${bounds.min} to ${bounds.max} entries`,
        );
        break;
      case 'not-plain-data':
        errors.push(`${field}: must hold plain data properties only`);
        break;
      case 'reserved-key':
        errors.push(`${field}: must not use a reserved key`);
        break;
      case 'secret-shape':
        errors.push(`${field}: must not contain secret-shaped text`);
        break;
      case 'premerge':
        errors.push(`${field}: premerge is a commit status and can name no app`);
        break;
      case 'not-required':
        errors.push(`${field}: every name must be listed in requiredContexts`);
        break;
      case 'app-slug':
        errors.push(`${field}: every app must match ^[a-z0-9][a-z0-9-]{0,99}$`);
        break;
    }
    return undefined;
  }
  return Object.fromEntries(result.entries);
}

function parseMergeVeto(
  record: JsonObject,
  path: string,
  errors: string[],
): MergeVetoPolicy | undefined {
  const value = record.veto;
  const field = `${path}.veto`;
  if (!isJsonObject(value)) {
    errors.push(`${field}: must be an object`);
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, MERGE_VETO_KEYS, field, errors);
  let mode: MergeVetoPolicy['mode'];
  if (Object.hasOwn(value, 'mode')) {
    const candidate = value.mode;
    if (candidate !== 'off' && candidate !== 'shadow' && candidate !== 'live') {
      errors.push(`${field}.mode: must be one of off, shadow, live`);
    } else {
      mode = candidate;
    }
  }
  let holdConfidence: number | undefined;
  if (Object.hasOwn(value, 'holdConfidence')) {
    const candidate = value.holdConfidence;
    const bounds = MERGE_POLICY_BOUNDS.holdConfidence;
    if (
      typeof candidate !== 'number' ||
      !Number.isFinite(candidate) ||
      candidate < bounds.min ||
      candidate > bounds.max
    ) {
      errors.push(`${field}.holdConfidence: must be a number between ${bounds.min} and ${bounds.max}`);
    } else {
      holdConfidence = candidate;
    }
  }
  if (errors.length !== before) {
    return undefined;
  }
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(holdConfidence !== undefined ? { holdConfidence } : {}),
  };
}

type MergeRepositoryFields = {
  readonly [K in keyof Omit<Required<MergeRepositoryPolicy>, 'projectId'>]:
    | Required<MergeRepositoryPolicy>[K]
    | undefined;
};

/**
 * EV1a: read `premergePosterLogin` from a written repository entry. The value
 * is read through its own data property (never `entry.premergePosterLogin`),
 * so a getter on the entry never runs. Error messages name the field only and
 * never echo the rejected value.
 */
const MERGE_LAND_ADOPTION_MODES: readonly string[] = ['off', 'shadow', 'live'];

/** F223B-B2: read `landAdoption` through its own data property; the rejected value is never echoed. */
function readMergeLandAdoption(
  entry: JsonObject,
  path: string,
  errors: string[],
): MergeRepositoryPolicy['landAdoption'] {
  const value = readOwnDataProperty(entry as Record<string, unknown>, 'landAdoption');
  if (typeof value !== 'string' || !MERGE_LAND_ADOPTION_MODES.includes(value)) {
    errors.push(`${path}.landAdoption: must be one of off, shadow, live`);
    return undefined;
  }
  return value as MergeRepositoryPolicy['landAdoption'];
}

/**
 * Read `mergeRules` through its own data property. A rejected name or value is
 * never in a message, and one bad rule refuses the whole setting.
 */
function readMergeRules(
  entry: JsonObject,
  path: string,
  errors: string[],
): MergeRepositoryPolicy['mergeRules'] {
  const value = readOwnDataProperty(entry as Record<string, unknown>, 'mergeRules');
  if (!isPlainRecord(value)) {
    errors.push(`${path}.mergeRules: must be an object`);
    return undefined;
  }
  const before = errors.length;
  if (hasUnknownKeys(value, MERGE_RULE_NAMES)) {
    errors.push(`${path}.mergeRules: names must be among ${MERGE_RULE_NAMES.join(', ')}`);
  }
  const rules: Partial<Record<MergeRuleName, MergeRuleMode>> = {};
  for (const name of MERGE_RULE_NAMES.filter((rule) => Object.hasOwn(value, rule))) {
    const written = readOwnDataProperty(value, name);
    const mode = MERGE_RULE_MODES.find((known) => known === written);
    if (mode === undefined) {
      errors.push(`${path}.mergeRules.${name}: must be one of ${MERGE_RULE_MODES.join(', ')}`);
    } else {
      rules[name] = mode;
    }
  }
  return errors.length === before ? rules : undefined;
}

function readMergePremergePosterLogin(
  entry: JsonObject,
  path: string,
  errors: string[],
): string | undefined {
  const value = readOwnDataProperty(entry as Record<string, unknown>, 'premergePosterLogin');
  if (typeof value !== 'string') {
    errors.push(`${path}.premergePosterLogin: must be a string`);
    return undefined;
  }
  // Cost bound: the length check inside `isValidGithubLogin` is O(1) and runs
  // before the O(n) secret scan, so an enormous string never reaches
  // `containsSecretShape`.
  if (!isValidGithubLogin(value)) {
    errors.push(
      `${path}.premergePosterLogin: must be a valid GitHub login (1-39 characters of A-Z, a-z, 0-9, or -, with no leading, trailing, or consecutive hyphen)`,
    );
    return undefined;
  }
  if (containsSecretShape(value)) {
    errors.push(`${path}.premergePosterLogin: must not contain secret-shaped text`);
    return undefined;
  }
  return value;
}
function ifPresent<T>(entry: JsonObject, field: string, read: () => T): T | undefined {
  return Object.hasOwn(entry, field) ? read() : undefined;
}

function checkMergeRepositoryKey(key: string, path: string, errors: string[]): void {
  if (parseMergeRepositoryKey(key) === undefined) {
    errors.push(`${path}: key must be <owner>/<repo>`);
  } else if (containsSecretShape(key)) {
    errors.push(`${path}: key must not contain secret-shaped text`);
  }
}

function readMergeProjectId(entry: JsonObject, path: string, errors: string[]): string | undefined {
  if (!Object.hasOwn(entry, 'projectId')) {
    errors.push(`${path}.projectId: required`);
    return undefined;
  }
  return readMergeText(entry, 'projectId', path, MERGE_POLICY_BOUNDS.projectIdLength, errors);
}

/**
 * CO22: validate a per-project prepare argv as written. The rules mirror the
 * policy reader (`readPrepareArgv`): 1..32 own-data-property string tokens of
 * 1..256 characters, no whitespace, control characters, shell metacharacters
 * or secret shape, and an `argv[0]` that is an executable name or path rather
 * than a flag, a dot directory or a `..` traversal. Array length is checked
 * before any element is touched, so a hostile array fails in O(1). Each
 * offending element is reported by index and code only — the token is never
 * echoed — and the whole argv is refused the moment any element fails, so an
 * unvalidated argv is never passed through.
 */
export function parsePrepareArgv(
  value: unknown,
  path: string,
  errors: string[],
): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  // One try/catch covers the whole array/length probe: a throwing or revoked
  // Proxy fails closed here. `length` is read once and cached so the loop never
  // triggers a second (possibly throwing) `length` trap.
  let length: number;
  try {
    if (!Array.isArray(value)) {
      errors.push(`${path}: must be an array`);
      return undefined;
    }
    length = value.length;
  } catch {
    errors.push(`${path}: must be an array`);
    return undefined;
  }
  const maxArgs = MERGE_POLICY_BOUNDS.prepareMaxArgs;
  // A Proxy may report NaN or a fractional length; reject it before the range
  // comparisons, where NaN would pass both bounds and skip the element scan.
  if (!Number.isInteger(length) || length < 1 || length > maxArgs) {
    errors.push(`${path}: must hold 1 to ${maxArgs} entries`);
    return undefined;
  }
  const out: string[] = [];
  for (let index = 0; index < length; index += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, index);
    } catch {
      errors.push(`${path}[${index}]: must be a non-empty string`);
      continue;
    }
    const item: unknown = descriptor?.value;
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof item !== 'string' ||
      item.trim().length === 0
    ) {
      errors.push(`${path}[${index}]: must be a non-empty string`);
      continue;
    }
    if (item.length > MERGE_POLICY_BOUNDS.prepareArgMaxLength) {
      errors.push(`${path}[${index}]: must be at most ${MERGE_POLICY_BOUNDS.prepareArgMaxLength} characters`);
      continue;
    }
    if (containsSecretShape(item)) {
      errors.push(`${path}[${index}]: must not look like a credential or secret`);
      continue;
    }
    if (PREPARE_FORBIDDEN_CHAR_RE.test(item)) {
      errors.push(`${path}[${index}]: must not contain whitespace, control characters or shell metacharacters`);
      continue;
    }
    if (
      index === 0 &&
      (item.startsWith('-') || item === '.' || item === '..' || PREPARE_PARENT_TRAVERSAL_RE.test(item))
    ) {
      errors.push(`${path}[0]: must be an executable name or path without flag prefix or parent traversal`);
      continue;
    }
    out.push(item);
  }
  return out.length === length ? out : undefined;
}

function buildMergeRepositoryPolicy(
  projectId: string,
  fields: MergeRepositoryFields,
): MergeRepositoryPolicy {
  const { shadow, unattended, requiredContexts, requiredContextApps, updateBranch } = fields;
  const { macosProcedure, maxAttempts, checksGraceMinutes, veto, prepare } = fields;
  const { premergePosterLogin, landAdoption, mergeRules } = fields;
  return {
    projectId,
    ...(shadow !== undefined ? { shadow } : {}),
    ...(unattended !== undefined ? { unattended } : {}),
    ...(requiredContexts !== undefined ? { requiredContexts } : {}),
    ...(requiredContextApps !== undefined ? { requiredContextApps } : {}),
    ...(updateBranch !== undefined ? { updateBranch } : {}),
    ...(macosProcedure !== undefined ? { macosProcedure } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(premergePosterLogin !== undefined ? { premergePosterLogin } : {}),
    ...(landAdoption !== undefined ? { landAdoption } : {}),
    ...(mergeRules !== undefined ? { mergeRules } : {}),
    ...(checksGraceMinutes !== undefined ? { checksGraceMinutes } : {}),
    ...(veto !== undefined ? { veto } : {}),
    ...(prepare !== undefined ? { prepare } : {}),
  };
}

function parseMergeRepository(
  key: string,
  index: number,
  entry: unknown,
  errors: string[],
): MergeRepositoryPolicy | undefined {
  const path = mergeRepositoryPath(key, index);
  const before = errors.length;
  checkMergeRepositoryKey(key, path, errors);
  if (!isJsonObject(entry)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(entry, MERGE_REPO_KEYS, path, errors);
  const projectId = readMergeProjectId(entry, path, errors);
  const requiredContextsWritten = Object.hasOwn(entry, 'requiredContexts');
  const requiredContexts = requiredContextsWritten
    ? readMergeRequiredContexts(entry, path, errors)
    : undefined;
  const requiredContextsInvalid = requiredContextsWritten && requiredContexts === undefined;
  const requiredContextApps = requiredContextsInvalid
    ? undefined
    : ifPresent(entry, 'requiredContextApps', () =>
        readMergeRequiredContextApps(
          entry,
          path,
          requiredContexts ?? DEFAULT_MERGE_REPOSITORY_SETTINGS.requiredContexts,
          errors,
        ),
      );
  const fields: MergeRepositoryFields = {
    shadow: ifPresent(entry, 'shadow', () => readMergeBoolean(entry, 'shadow', path, errors)),
    unattended: ifPresent(entry, 'unattended', () =>
      readMergeBoolean(entry, 'unattended', path, errors),
    ),
    requiredContexts,
    requiredContextApps,
    updateBranch: ifPresent(entry, 'updateBranch', () =>
      readMergeBoolean(entry, 'updateBranch', path, errors),
    ),
    macosProcedure: ifPresent(entry, 'macosProcedure', () =>
      readMergeText(entry, 'macosProcedure', path, MERGE_POLICY_BOUNDS.macosProcedureLength, errors),
    ),
    maxAttempts: ifPresent(entry, 'maxAttempts', () =>
      readMergeInteger(entry, 'maxAttempts', path, MERGE_POLICY_BOUNDS.maxAttempts, errors),
    ),
    premergePosterLogin: ifPresent(entry, 'premergePosterLogin', () =>
      readMergePremergePosterLogin(entry, path, errors),
    ),
    landAdoption: ifPresent(entry, 'landAdoption', () =>
      readMergeLandAdoption(entry, path, errors),
    ),
    mergeRules: ifPresent(entry, 'mergeRules', () => readMergeRules(entry, path, errors)),
    checksGraceMinutes: ifPresent(entry, 'checksGraceMinutes', () =>
      readMergeInteger(
        entry,
        'checksGraceMinutes',
        path,
        MERGE_POLICY_BOUNDS.checksGraceMinutes,
        errors,
      ),
    ),
    veto: ifPresent(entry, 'veto', () => parseMergeVeto(entry, path, errors)),
    prepare: ifPresent(entry, 'prepare', () =>
      parsePrepareArgv(entry.prepare, `${path}.prepare`, errors),
    ),
  };
  if (errors.length !== before || projectId === undefined) {
    return undefined;
  }
  return buildMergeRepositoryPolicy(projectId, fields);
}

function readMergeRepos(
  written: unknown,
  errors: string[],
): Record<string, MergeRepositoryPolicy> | undefined {
  if (!isJsonObject(written)) {
    errors.push('policy.merge.repos: must be an object');
    return undefined;
  }
  if (Object.keys(written).length > MERGE_POLICY_BOUNDS.repositories.max) {
    errors.push(`policy.merge.repos: at most ${MERGE_POLICY_BOUNDS.repositories.max} entries`);
    return undefined;
  }
  const repos: Record<string, MergeRepositoryPolicy> = {};
  let index = 0;
  for (const key of Object.keys(written)) {
    const entry = parseMergeRepository(key, index, written[key], errors);
    if (entry !== undefined) {
      repos[key] = entry;
    }
    index += 1;
  }
  return repos;
}

function parseMergePolicy(
  section: JsonObject,
  errors: string[],
): MergePolicySection | undefined {
  if (!Object.hasOwn(section, 'merge')) {
    return undefined;
  }
  const value = section.merge;
  if (!isJsonObject(value)) {
    errors.push('policy.merge: must be an object');
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, MERGE_KEYS, 'policy.merge', errors);
  const repos = ifPresent(value, 'repos', () => readMergeRepos(value.repos, errors));
  if (errors.length !== before) {
    return undefined;
  }
  return repos !== undefined ? { repos } : {};
}

function parseMergeDaemonPolicy(
  section: JsonObject,
  errors: string[],
  warnings: string[],
): MergeDaemonSection | undefined {
  if (!Object.hasOwn(section, 'daemon')) {
    return undefined;
  }
  const value = section.daemon;
  if (!isJsonObject(value)) {
    errors.push('policy.daemon: must be an object');
    return undefined;
  }
  const before = errors.length;
  collectUnknownKeys(value, POLICY_DAEMON_KEYS, 'policy.daemon', errors);
  const read = (field: 'intervalSeconds' | 'budgetSeconds' | 'settleSeconds'): number | undefined =>
    Object.hasOwn(value, field)
      ? readMergeInteger(value, field, 'policy.daemon', MERGE_POLICY_BOUNDS[field], errors)
      : undefined;
  const intervalSeconds = read('intervalSeconds');
  const budgetSeconds = read('budgetSeconds');
  const settleSeconds = read('settleSeconds');
  // PT1a: like `chainRefresh`, a bad `stallAfterMinutes` is a warning, never an error: it gates
  // only the stall attention, so it must not stop the installation from loading or the merge
  // pass from running. The raw value is kept so a write round-trips the operator's own text;
  // the resolver reads the default (30). The warning names the key and a code, never the value.
  const stallAfterMinutes: unknown = Object.hasOwn(value, 'stallAfterMinutes')
    ? value.stallAfterMinutes
    : undefined;
  const stallBounds = MERGE_POLICY_BOUNDS.stallAfterMinutes;
  if (
    Object.hasOwn(value, 'stallAfterMinutes') &&
    !(
      typeof stallAfterMinutes === 'number' &&
      Number.isInteger(stallAfterMinutes) &&
      stallAfterMinutes >= stallBounds.min &&
      stallAfterMinutes <= stallBounds.max
    )
  ) {
    warnings.push('policy.daemon.stallAfterMinutes: stall-after-minutes-invalid');
  }
  // PT1b1: like `stallAfterMinutes`, a bad `autoResumeMax` is a warning, never an error: it gates
  // only the auto-resume budget. The raw value is kept so a write round-trips the operator's own
  // text; the resolver reads `0` (fail-closed, never auto-resume). The warning names the key and
  // a code, never the value.
  const autoResumeMax: unknown = Object.hasOwn(value, 'autoResumeMax')
    ? value.autoResumeMax
    : undefined;
  const autoResumeBounds = MERGE_POLICY_BOUNDS.autoResumeMax;
  if (
    Object.hasOwn(value, 'autoResumeMax') &&
    !(
      typeof autoResumeMax === 'number' &&
      Number.isInteger(autoResumeMax) &&
      autoResumeMax >= autoResumeBounds.min &&
      autoResumeMax <= autoResumeBounds.max
    )
  ) {
    warnings.push('policy.daemon.autoResumeMax: auto-resume-max-invalid');
  }
  // CO8a: a `chainRefresh` other than `shadow` or `off` is a warning, never an error:
  // the file still parses and the raw value round-trips so the operator sees
  // and fixes their own text. The warning names the key and the reason code
  // only, never the value.
  if (Object.hasOwn(value, 'chainRefresh') && value.chainRefresh !== 'shadow' && value.chainRefresh !== 'off') {
    warnings.push('policy.daemon.chainRefresh: chain-refresh-mode-invalid');
  }
  // A `settleMergeQueue` other than `off` or `live` is a warning, never an error: the file still
  // parses and the raw value round-trips so the operator sees and fixes their own text. The
  // warning names the key and the reason code only, never the value.
  if (
    Object.hasOwn(value, 'settleMergeQueue') &&
    value.settleMergeQueue !== 'off' &&
    value.settleMergeQueue !== 'live'
  ) {
    warnings.push('policy.daemon.settleMergeQueue: settle-merge-queue-mode-invalid');
  }
  if (
    errors.length === before &&
    (budgetSeconds ?? DEFAULT_MERGE_DAEMON_POLICY.budgetSeconds) >=
      (intervalSeconds ?? DEFAULT_MERGE_DAEMON_POLICY.intervalSeconds)
  ) {
    errors.push('policy.daemon.budgetSeconds: must be less than intervalSeconds');
  }
  if (errors.length !== before) {
    return undefined;
  }
  return {
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
    ...(budgetSeconds !== undefined ? { budgetSeconds } : {}),
    ...(settleSeconds !== undefined ? { settleSeconds } : {}),
    ...(Object.hasOwn(value, 'stallAfterMinutes')
      ? { stallAfterMinutes: stallAfterMinutes as MergeDaemonSection['stallAfterMinutes'] }
      : {}),
    ...(Object.hasOwn(value, 'autoResumeMax')
      ? { autoResumeMax: autoResumeMax as MergeDaemonSection['autoResumeMax'] }
      : {}),
    ...(Object.hasOwn(value, 'chainRefresh')
      ? { chainRefresh: value.chainRefresh as MergeDaemonSection['chainRefresh'] }
      : {}),
    ...(Object.hasOwn(value, 'settleMergeQueue')
      ? { settleMergeQueue: value.settleMergeQueue as MergeDaemonSection['settleMergeQueue'] }
      : {}),
  };
}

function parsePolicyBlock<T>(
  section: JsonObject,
  key: string,
  read: (value: unknown) => { readonly ok: true; readonly policy: T } | { readonly ok: false; readonly errors: readonly string[] },
  errors: string[],
): T | undefined {
  if (!Object.hasOwn(section, key)) {
    return undefined;
  }
  const result = read(section[key]);
  if (!result.ok) {
    appendAll(errors, result.errors);
    return undefined;
  }
  return result.policy;
}

function parseV2Shelf(
  value: JsonObject,
  errors: string[],
): ShelfSectionV2 | undefined {
  if (!Object.hasOwn(value, 'shelf')) {
    return undefined;
  }
  const section = value.shelf;
  if (!isJsonObject(section)) {
    errors.push('shelf: must be an object');
    return undefined;
  }
  if (!Object.hasOwn(section, 'provider')) {
    collectUnknownKeys(section, GIT_SHELF_KEYS, 'shelf', errors);
    errors.push('shelf.provider: required');
    return undefined;
  }
  const provider = section.provider;
  if (provider === 'local') {
    collectUnknownKeys(section, LOCAL_SHELF_KEYS, 'shelf', errors);
    return { provider: 'local' };
  }
  if (provider === 'git') {
    collectUnknownKeys(section, GIT_SHELF_KEYS, 'shelf', errors);
    const repoDir = readRequiredAbsolutePath(
      section,
      'repoDir',
      'shelf.repoDir',
      errors,
    );
    const branch = readRequiredString(
      section,
      'branch',
      'shelf.branch',
      errors,
    );
    const pathPrefix = readRequiredString(
      section,
      'pathPrefix',
      'shelf.pathPrefix',
      errors,
    );
    if (
      repoDir === undefined ||
      branch === undefined ||
      pathPrefix === undefined
    ) {
      return undefined;
    }
    return { provider: 'git', repoDir, branch, pathPrefix };
  }
  collectUnknownKeys(section, GIT_SHELF_KEYS, 'shelf', errors);
  errors.push('shelf.provider: must be a known provider');
  return undefined;
}

function parseV2Forge(
  value: JsonObject,
  errors: string[],
): ForgeSectionV2 | undefined {
  // A v2 file always declares a forge mode (D6); only the v1 file and the
  // env-only setup may run without one.
  if (!Object.hasOwn(value, 'forge')) {
    errors.push('forge: required');
    return undefined;
  }
  const section = value.forge;
  if (!isJsonObject(section)) {
    errors.push('forge: must be an object');
    return undefined;
  }
  if (!Object.hasOwn(section, 'mode')) {
    collectUnknownKeys(section, GITHUB_FORGE_KEYS, 'forge', errors);
    errors.push('forge.mode: required');
    return undefined;
  }
  const mode = section.mode;
  if (mode === 'none') {
    collectUnknownKeys(section, NO_FORGE_KEYS, 'forge', errors);
    return { mode: 'none' };
  }
  if (mode === 'github') {
    collectUnknownKeys(section, GITHUB_FORGE_KEYS, 'forge', errors);
    const owner = readRequiredString(section, 'owner', 'forge.owner', errors);
    const repo = readRequiredString(section, 'repo', 'forge.repo', errors);
    if (owner === undefined || repo === undefined) {
      return undefined;
    }
    return { mode: 'github', owner, repo };
  }
  collectUnknownKeys(section, GITHUB_FORGE_KEYS, 'forge', errors);
  errors.push('forge.mode: must be a known forge mode');
  return undefined;
}

function readOptionalFraction(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    errors.push(`${fieldPath}: must be a number between 0 and 1`);
    return undefined;
  }
  return value;
}

function readOptionalPositiveNumber(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    errors.push(`${fieldPath}: must be a number greater than 0`);
    return undefined;
  }
  return value;
}

function readRequiredFraction(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  return readOptionalFraction(record, key, fieldPath, errors);
}

function readRequiredPositiveNumber(
  record: JsonObject,
  key: string,
  fieldPath: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(record, key)) {
    errors.push(`${fieldPath}: required`);
    return undefined;
  }
  return readOptionalPositiveNumber(record, key, fieldPath, errors);
}

/**
 * Parse the optional `merge-veto` consumer entry (OG16c1). Absent -> undefined
 * with no error (not configured). Present -> an object with only known keys, a
 * required finite `monthlyBudgetUsd` greater than 0 and the acknowledgement
 * literally true; anything else pushes a named, value-free error and the entry
 * is not stored.
 */
function parseMergeVetoConsumer(
  consumersValue: JsonObject,
  errors: string[],
): MergeVetoConsumerSettings | undefined {
  if (!Object.hasOwn(consumersValue, 'merge-veto')) {
    return undefined;
  }
  const entry = consumersValue['merge-veto'];
  const entryPath = 'decisions.consumers.merge-veto';
  if (!isJsonObject(entry)) {
    errors.push(`${entryPath}: must be an object`);
    return undefined;
  }
  collectUnknownKeys(entry, MERGE_VETO_CONSUMER_KEYS, entryPath, errors);
  const monthlyBudgetUsd = readRequiredPositiveNumber(
    entry,
    'monthlyBudgetUsd',
    `${entryPath}.monthlyBudgetUsd`,
    errors,
  );
  const ackPath = `${entryPath}.acknowledgePullRequestTitleAndPathsLeaveHost`;
  if (!Object.hasOwn(entry, 'acknowledgePullRequestTitleAndPathsLeaveHost')) {
    errors.push(`${ackPath}: required`);
    return undefined;
  }
  if (entry.acknowledgePullRequestTitleAndPathsLeaveHost !== true) {
    errors.push(`${ackPath}: must be true`);
    return undefined;
  }
  if (monthlyBudgetUsd === undefined) {
    return undefined;
  }
  return { monthlyBudgetUsd, acknowledgePullRequestTitleAndPathsLeaveHost: true };
}

/**
 * Parse the optional per-consumer settings map of a decisions block (K3, plan
 * section 2). Unknown consumer names and unknown keys inside an entry are
 * refused; `minConfidence` must be a finite number in [0,1]; a
 * `monthlyBudgetUsd` must be finite and greater than 0; the `claim-triage`
 * acknowledgement must be literally true whenever the entry is present; the
 * `merge-veto` entry, whenever present, requires a positive finite
 * `monthlyBudgetUsd` and a literal `true` acknowledgement.
 * Messages name the field, never the value.
 */
function parseDecisionConsumers(
  section: JsonObject,
  errors: string[],
): DecisionConsumers | undefined {
  if (!Object.hasOwn(section, 'consumers')) {
    return undefined;
  }
  const consumersValue = section.consumers;
  if (!isJsonObject(consumersValue)) {
    errors.push('decisions.consumers: must be an object');
    return undefined;
  }
  collectUnknownKeys(
    consumersValue,
    DECISION_CONSUMERS_KEYS,
    'decisions.consumers',
    errors,
  );
  const consumers: Mutable<DecisionConsumers> = {};
  if (Object.hasOwn(consumersValue, 'knowledge-ranking')) {
    const entry = consumersValue['knowledge-ranking'];
    const entryPath = 'decisions.consumers.knowledge-ranking';
    if (!isJsonObject(entry)) {
      errors.push(`${entryPath}: must be an object`);
    } else {
      collectUnknownKeys(
        entry,
        KNOWLEDGE_RANKING_CONSUMER_KEYS,
        entryPath,
        errors,
      );
      const minConfidence = readOptionalFraction(
        entry,
        'minConfidence',
        `${entryPath}.minConfidence`,
        errors,
      );
      const monthlyBudgetUsd = readOptionalPositiveNumber(
        entry,
        'monthlyBudgetUsd',
        `${entryPath}.monthlyBudgetUsd`,
        errors,
      );
      consumers['knowledge-ranking'] = {
        ...(minConfidence !== undefined ? { minConfidence } : {}),
        ...(monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd } : {}),
      };
    }
  }
  if (Object.hasOwn(consumersValue, 'claim-triage')) {
    const entry = consumersValue['claim-triage'];
    const entryPath = 'decisions.consumers.claim-triage';
    if (!isJsonObject(entry)) {
      errors.push(`${entryPath}: must be an object`);
    } else {
      collectUnknownKeys(entry, CLAIM_TRIAGE_CONSUMER_KEYS, entryPath, errors);
      const minConfidence = readOptionalFraction(
        entry,
        'minConfidence',
        `${entryPath}.minConfidence`,
        errors,
      );
      const monthlyBudgetUsd = readOptionalPositiveNumber(
        entry,
        'monthlyBudgetUsd',
        `${entryPath}.monthlyBudgetUsd`,
        errors,
      );
      let acknowledged = false;
      if (!Object.hasOwn(entry, 'acknowledgeCandidateClaimsLeaveHost')) {
        errors.push(
          `${entryPath}.acknowledgeCandidateClaimsLeaveHost: required`,
        );
      } else if (entry.acknowledgeCandidateClaimsLeaveHost !== true) {
        errors.push(
          `${entryPath}.acknowledgeCandidateClaimsLeaveHost: must be true`,
        );
      } else {
        acknowledged = true;
      }
      if (acknowledged) {
        consumers['claim-triage'] = {
          ...(minConfidence !== undefined ? { minConfidence } : {}),
          ...(monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd } : {}),
          acknowledgeCandidateClaimsLeaveHost: true,
        };
      }
    }
  }
  const mergeVeto = parseMergeVetoConsumer(consumersValue, errors);
  if (mergeVeto !== undefined) {
    consumers['merge-veto'] = mergeVeto;
  }
  return consumers;
}

/**
 * A consumer `monthlyBudgetUsd` must not sit above the block's own
 * `monthlyBudgetUsd` (K3). Answer-file blocks carry no block budget, so the
 * check only runs when the block declares a valid one. The message names both
 * fields and never a value.
 */
function enforceConsumerSubBudgets(
  consumers: DecisionConsumers | undefined,
  blockMonthlyBudgetUsd: number | undefined,
  errors: string[],
): void {
  if (consumers === undefined || blockMonthlyBudgetUsd === undefined) {
    return;
  }
  for (const name of DECISION_CONSUMERS_KEYS) {
    const budget = consumers[name]?.monthlyBudgetUsd;
    if (budget !== undefined && budget > blockMonthlyBudgetUsd) {
      errors.push(
        `decisions.consumers.${name}.monthlyBudgetUsd: must not exceed decisions.monthlyBudgetUsd`,
      );
    }
  }
}

function parseV2Decisions(
  value: JsonObject,
  errors: string[],
): DecisionsSectionV2 | undefined {
  if (!Object.hasOwn(value, 'decisions')) {
    return undefined;
  }
  const section = value.decisions;
  if (!isJsonObject(section)) {
    errors.push('decisions: must be an object');
    return undefined;
  }
  if (!Object.hasOwn(section, 'provider')) {
    collectUnknownKeys(section, JEV_DECISIONS_KEYS, 'decisions', errors);
    errors.push('decisions.provider: required');
    return undefined;
  }
  const provider = section.provider;
  if (provider === 'none') {
    collectUnknownKeys(section, NO_DECISIONS_KEYS, 'decisions', errors);
    return { provider: 'none' };
  }
  if (provider === 'jev') {
    collectUnknownKeys(section, JEV_DECISIONS_KEYS, 'decisions', errors);
    const model = readRequiredString(
      section,
      'model',
      'decisions.model',
      errors,
    );
    const keyFile = readRequiredAbsolutePath(
      section,
      'keyFile',
      'decisions.keyFile',
      errors,
    );
    const minConfidence = readRequiredFraction(
      section,
      'minConfidence',
      'decisions.minConfidence',
      errors,
    );
    const monthlyBudgetUsd = readRequiredPositiveNumber(
      section,
      'monthlyBudgetUsd',
      'decisions.monthlyBudgetUsd',
      errors,
    );
    const assumedCostPerCallUsd = readRequiredPositiveNumber(
      section,
      'assumedCostPerCallUsd',
      'decisions.assumedCostPerCallUsd',
      errors,
    );
    let acknowledgedProse = false;
    if (!Object.hasOwn(section, 'acknowledgeProseLeavesHost')) {
      errors.push('decisions.acknowledgeProseLeavesHost: required');
    } else if (section.acknowledgeProseLeavesHost !== true) {
      errors.push('decisions.acknowledgeProseLeavesHost: must be true');
    } else {
      acknowledgedProse = true;
    }
    const disabledProjects = readOptionalStringArray(
      section,
      'disabledProjects',
      'decisions.disabledProjects',
      errors,
    );
    const consumers = parseDecisionConsumers(section, errors);
    // A consumer sub-budget must not exceed the block total; an invalid block
    // budget is refused on its own, so the comparison only runs on a valid one.
    enforceConsumerSubBudgets(consumers, monthlyBudgetUsd, errors);
    if (
      model === undefined ||
      keyFile === undefined ||
      minConfidence === undefined ||
      monthlyBudgetUsd === undefined ||
      assumedCostPerCallUsd === undefined ||
      !acknowledgedProse
    ) {
      return undefined;
    }
    return {
      provider: 'jev',
      model,
      keyFile,
      minConfidence,
      monthlyBudgetUsd,
      assumedCostPerCallUsd,
      acknowledgeProseLeavesHost: true,
      ...(disabledProjects !== undefined ? { disabledProjects } : {}),
      ...(consumers !== undefined ? { consumers } : {}),
    };
  }
  if (provider === 'answer-file') {
    collectUnknownKeys(
      section,
      ANSWER_FILE_DECISIONS_KEYS,
      'decisions',
      errors,
    );
    const answerFile = readRequiredAbsolutePath(
      section,
      'answerFile',
      'decisions.answerFile',
      errors,
    );
    // An answer-file block declares no block budget, so any finite positive
    // consumer sub-budget is accepted (K3).
    const consumers = parseDecisionConsumers(section, errors);
    if (answerFile === undefined) {
      return undefined;
    }
    return {
      provider: 'answer-file',
      answerFile,
      ...(consumers !== undefined ? { consumers } : {}),
    };
  }
  collectUnknownKeys(section, JEV_DECISIONS_KEYS, 'decisions', errors);
  errors.push('decisions.provider: must be a known provider');
  return undefined;
}

/**
 * Parse the optional v2 `daemon` section: five required absolute paths with no
 * whitespace, shell/unit metacharacters or credential shapes (CO6). Unknown
 * keys are refused; messages name only the field, never a value.
 */
function parseV2Daemon(
  value: JsonObject,
  errors: string[],
): DaemonSection | undefined {
  if (!Object.hasOwn(value, 'daemon')) {
    return undefined;
  }
  const section = value.daemon;
  if (!isJsonObject(section)) {
    errors.push('daemon: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, DAEMON_KEYS, 'daemon', errors);
  const nodePath = readRequiredDaemonPath(
    section,
    'nodePath',
    'daemon.nodePath',
    errors,
  );
  const cliPath = readRequiredDaemonPath(
    section,
    'cliPath',
    'daemon.cliPath',
    errors,
  );
  const stateDir = readRequiredDaemonPath(
    section,
    'stateDir',
    'daemon.stateDir',
    errors,
  );
  const unitDir = readRequiredDaemonPath(
    section,
    'unitDir',
    'daemon.unitDir',
    errors,
  );
  const installationFile = readRequiredDaemonPath(
    section,
    'installationFile',
    'daemon.installationFile',
    errors,
  );
  if (
    nodePath === undefined ||
    cliPath === undefined ||
    stateDir === undefined ||
    unitDir === undefined ||
    installationFile === undefined
  ) {
    return undefined;
  }
  const shadow = parseV2DaemonShadow(section, errors);
  if (shadow === undefined) {
    // An absent `shadow` returns undefined only with no error pushed; a
    // malformed one already pushed its message.
    return errors.length === 0
      ? { nodePath, cliPath, stateDir, unitDir, installationFile }
      : undefined;
  }
  return { nodePath, cliPath, stateDir, unitDir, installationFile, shadow };
}

/**
 * The optional `daemon.shadow` block (OD7a1): a plain object with only
 * `legacyStateDir` (required absolute path, same rules as the daemon paths),
 * `grantId` (optional non-secret handle: non-empty, trimmed, no whitespace or
 * unit/shell metacharacter, no credential shape) and `proofPeriod` (optional
 * mode: `off`, `record` or `require`). Unknown keys are refused; messages name
 * only the field, never a value. Cost is linear in the capped section size
 * (the daemon section's own key cap).
 */
function parseV2DaemonShadow(
  section: JsonObject,
  errors: string[],
): DaemonShadowSection | undefined {
  if (!Object.hasOwn(section, 'shadow')) {
    return undefined;
  }
  const raw = readOwnDataProperty(section, 'shadow');
  if (!isJsonObject(raw)) {
    errors.push('daemon.shadow: must be an object');
    return undefined;
  }
  collectUnknownKeys(raw, DAEMON_SHADOW_KEYS, 'daemon.shadow', errors);
  const legacyStateDir = readRequiredDaemonPath(
    raw,
    'legacyStateDir',
    'daemon.shadow.legacyStateDir',
    errors,
  );
  let grantId: string | undefined;
  if (Object.hasOwn(raw, 'grantId')) {
    const value = readOwnDataProperty(raw, 'grantId');
    if (typeof value !== 'string') {
      errors.push('daemon.shadow.grantId: must be a non-empty id');
    } else {
      const trimmed = value.trim();
      if (
        trimmed === '' ||
        /[\s\\%"'`$&|<>^{}*?#[\]!;,()]/.test(trimmed)
      ) {
        errors.push('daemon.shadow.grantId: must be a non-empty id');
      } else if (
        containsSecretShape(trimmed) ||
        DAEMON_CREDENTIAL_PATTERN.test(trimmed)
      ) {
        errors.push('daemon.shadow.grantId: refused');
      } else {
        grantId = trimmed;
      }
    }
  }
  let proofPeriod: DaemonProofPeriodMode | undefined;
  if (Object.hasOwn(raw, 'proofPeriod')) {
    const value = readOwnDataProperty(raw, 'proofPeriod');
    if (value !== 'off' && value !== 'record' && value !== 'require') {
      errors.push('daemon.shadow.proofPeriod: must be off, record or require');
    } else {
      proofPeriod = value;
    }
  }
  if (legacyStateDir === undefined) {
    return undefined;
  }
  const shadow: {
    legacyStateDir: string;
    grantId?: string;
    proofPeriod?: DaemonProofPeriodMode;
  } = { legacyStateDir };
  if (grantId !== undefined) {
    shadow.grantId = grantId;
  }
  if (proofPeriod !== undefined) {
    shadow.proofPeriod = proofPeriod;
  }
  return shadow;
}

function parseV2Verification(
  value: JsonObject,
  errors: string[],
): VerificationProceduresSection | undefined {
  if (!Object.hasOwn(value, 'verification')) {
    return undefined;
  }
  const section = value.verification;
  if (!isJsonObject(section)) {
    errors.push('verification: must be an object');
    return undefined;
  }
  collectUnknownKeys(section, V2_VERIFICATION_KEYS, 'verification', errors);
  if (!Object.hasOwn(section, 'procedures')) {
    errors.push('verification.procedures: required');
    return undefined;
  }
  const rawProcedures = section.procedures;
  if (!isJsonObject(rawProcedures)) {
    errors.push('verification.procedures: must be an object');
    return undefined;
  }
  return { procedures: parseProcedures(rawProcedures, errors) };
}

/**
 * Validate an already-decoded `installation/fleet.json` value, version 1 or 2.
 *
 * Every problem is collected as `"<json path>: <problem>"`; a field's value is
 * never echoed in an error. Unknown keys anywhere are rejected. A v1 file
 * carries only v1 sections, a v2 file only v2 sections, and the v2 rules
 * (exactly one orchestrator host on the local transport, exactly one
 * lane-runner host, unique derived dial ports, and a required forge section,
 * D6) hold.
 */
export function parseInstallation(value: unknown): ParseResult {
  try {
    if (!isJsonObject(value)) {
      return { ok: false, errors: ['installation: must be an object'] };
    }
    // Read the discriminator through the record's own data property so a
    // getter never runs.
    const version = readOwnDataProperty(value, 'schemaVersion');
    if (version === 2) {
      return parseInstallationV2(value);
    }
    return parseInstallationV1(value);
  } catch {
    return { ok: false, errors: ['installation: unreadable'] };
  }
}

function parseInstallationV1(value: JsonObject): ParseResult {
  const errors: string[] = [];
  collectUnknownKeys(value, V1_ROOT_KEYS, 'installation', errors);

  if (!Object.hasOwn(value, 'schemaVersion')) {
    errors.push('schemaVersion: required');
  } else {
    const version = readOwnDataProperty(value, 'schemaVersion');
    if (
      typeof version !== 'number' ||
      !Number.isInteger(version) ||
      version !== 1
    ) {
      errors.push('schemaVersion: must be 1 or 2');
    }
  }

  const runner = parseRunnerSection(value, errors);
  const worktree = parseWorktreeSection(value, errors);
  const verification = parseVerificationSection(value, errors);
  const forge = parseForgeSection(value, errors);
  const reviewer = parseReviewerSection(value, errors);
  const waves = parseWavesSection(value, errors);
  const shelf = parseShelfSection(value, errors);
  const owner = parseOwnerSection(value, errors);
  parseOwnerConsistency(owner, waves, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const installation: Mutable<FleetInstallation> = { schemaVersion: 1 };
  if (runner !== undefined) {
    installation.runner = runner;
  }
  if (worktree !== undefined) {
    installation.worktree = worktree;
  }
  if (verification !== undefined) {
    installation.verification = verification;
  }
  if (forge !== undefined) {
    installation.forge = forge;
  }
  if (reviewer !== undefined) {
    installation.reviewer = reviewer;
  }
  if (waves !== undefined) {
    installation.waves = waves;
  }
  if (shelf !== undefined) {
    installation.shelf = shelf;
  }
  if (owner !== undefined) {
    installation.owner = owner;
  }
  return { ok: true, installation };
}

function parseInstallationV2(value: JsonObject): ParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  collectUnknownKeys(value, V2_ROOT_KEYS, 'installation', errors);

  const hosts = parseV2Hosts(value, errors);
  const tools = parseV2Tools(value, errors);
  const seats = parseV2Seats(value, errors);
  const knownSeatIds = new Set<string>((seats ?? []).map((seat) => seat.id));
  const chains = parseV2Chains(value, knownSeatIds, errors);
  const policy = parseV2Policy(value, errors, warnings, seats, hosts);
  const shelf = parseV2Shelf(value, errors);
  const forge = parseV2Forge(value, errors);
  const verification = parseV2Verification(value, errors);
  const waves = parseWavesSection(value, errors);
  const decisions = parseV2Decisions(value, errors);
  const daemon = parseV2Daemon(value, errors);
  const owner = parseOwnerSection(value, errors);
  parseOwnerConsistency(owner, waves, errors);
  const stateDir = readOptionalInstallationStateDir(value, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  if (forge === undefined) {
    // Unreachable once errors is empty: parseV2Forge refuses a v2 file
    // without a forge section. The guard keeps the required type honest.
    return { ok: false, errors: [...errors, 'forge: required'] };
  }
  const installation: Mutable<FleetInstallationV2> = {
    schemaVersion: 2,
    hosts: hosts ?? {},
    forge,
  };
  if (tools !== undefined) {
    installation.tools = tools;
  }
  if (seats !== undefined) {
    installation.seats = seats;
  }
  if (chains !== undefined) {
    installation.chains = chains;
  }
  if (policy !== undefined) {
    installation.policy = policy;
  }
  if (shelf !== undefined) {
    installation.shelf = shelf;
  }
  if (verification !== undefined) {
    installation.verification = verification;
  }
  if (waves !== undefined) {
    installation.waves = waves;
  }
  if (decisions !== undefined) {
    installation.decisions = decisions;
  }
  if (daemon !== undefined) {
    installation.daemon = daemon;
  }
  if (owner !== undefined) {
    installation.owner = owner;
  }
  if (stateDir !== undefined) {
    installation.stateDir = stateDir;
  }
  return { ok: true, installation, ...(warnings.length > 0 ? { warnings } : {}) };
}
