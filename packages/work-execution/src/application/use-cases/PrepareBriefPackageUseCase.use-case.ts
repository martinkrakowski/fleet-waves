// Implemented for migration step 2 — frozen brief packages before dispatch.
/**
 * PrepareBriefPackageUseCase: select applicable context, obtain the reviewed
 * prose brief and freeze its manifest, revision references and digest before
 * any dispatch. The package is placed only under verified ignored paths; the
 * digest is integrity, not a truth claim. Nothing enters the brief unreviewed.
 * The acceptance spec is validated and frozen into the manifest, so the
 * digest covers the gate. PR notes (D7) are validated when present and
 * frozen under `prNotes`; they are optional here because manual prepare
 * works without them, while a conducted start requires them.
 *
 * `previewBriefPackage` (plan §3.3, §3.7) validates the same request and
 * computes what a prepare would freeze — the digest and the seat plan —
 * and shows the acceptance spec only as a projection (commit required, diff
 * check, command count and one digest per command's argv): no frozen brief
 * is placed, no context selection is recorded, no seat is committed, and no
 * argv element, owned path, prefix, artifact path or note text is returned.
 */

import { parseSeatTool } from '../../domain/execution-records.js';
import type { AttemptRunnerRecord, RunnerKind } from '../../domain/execution-records.js';
import { validateAllowedPathPrefix } from '../../domain/lane-diff-check.js';
import {
  EXPECTED_ARTIFACT_MAX_CHARS,
  EXPECTED_ARTIFACTS_MAX_ENTRIES,
  RESERVED_PATH_LIST_ENTRIES,
  validateWorktreeRelativePath,
} from '../../domain/worktree-path.js';
import { isPlanSecretShaped } from '../../domain/lane-plan-sidecar.js';
import { applyCiGateParity } from '../../domain/ci-gate-parity.js';
import { isPlainRecordObject } from '../../domain/record-schema-version.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { AcceptanceSpec, isAcceptanceSpecShellError } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import type { AcceptanceSpecOptions } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import { resolveShellTestRunner } from './shell-test-runner-opt-in.js';
import { ExecutionLimits } from '../../domain/value-objects/ExecutionLimits.vo.js';
import {
  BRIEF_PACKAGE_SCHEMA_VERSION,
  BRIEF_PACKAGE_MAX_MANIFEST_BYTES,
  BRIEF_PACKAGE_MAX_STEP_LIMIT,
  BRIEF_PACKAGE_MAX_TIME_LIMIT_SECONDS,
  BRIEF_PACKAGE_MAX_RESOURCE_BOUNDS,
  BRIEF_PACKAGE_MAX_RESOURCE_KEY_CHARS,
  BRIEF_PACKAGE_MAX_RESOURCE_VALUE_CHARS,
  BRIEF_PACKAGE_MAX_DECISION_REFS,
  BRIEF_PACKAGE_MAX_PATH_CHARS,
  BriefPackage,
  byCodeUnit,
} from '../../domain/value-objects/BriefPackage.vo.js';
import { seatSelectionRecord } from '../../domain/seat-selection.js';
import type { AttemptSeatSelectionRecord } from '../../domain/execution-records.js';
import type {
  BriefContextDecision,
  PrepareBriefPackagePort,
  PrepareBriefPackageRequest,
  PrepareBriefPackageResult,
  PreviewBriefPackageResult,
  BriefPackagePreview,
  SelectedKnowledgeVersion,
} from '../ports/in/PrepareBriefPackagePort.in-port.js';
import type { AttemptArtifactPort } from '../ports/out/AttemptArtifactPort.out-port.js';
import type { CommitSeatSelectionPort } from '../ports/in/CommitSeatSelectionPort.in-port.js';
import type { AuthoredBriefResult, BriefAuthoringPort } from '../ports/out/BriefAuthoringPort.out-port.js';
import { readBriefFixRounds } from '../../domain/brief-header.js';
import { EDIT_ONLY_MANIFEST_FIELD, withEditOnlyInstruction, type RunnerCommandMode } from '../../domain/edit-only-instruction.js';
import type { LaneRunFixRoundLimit } from '../../domain/lane-run-records.js';
import type { BriefKnowledgePort } from '../ports/out/BriefKnowledgePort.out-port.js';
import { isSameModelFamily, underlyingModelFamily } from '@fleet/evidence-and-acceptance';
import { seatMatchesAssignment, seatPlanFamilyConflicts } from '../../domain/seat-selection.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';

export interface PrepareBriefPackageDependencies {
  readonly briefAuthoring: BriefAuthoringPort;
  readonly artifactPort: AttemptArtifactPort;
  readonly briefKnowledge?: BriefKnowledgePort;
  /**
   * SR5a: wired for `firstPassSeat: 'auto'`. When set, a prepare request with
   * `firstPassSeat: 'auto'` commits the first-pass seat and its ticket before
   * the brief is placed; previews never commit. Absent, an auto request is
   * rejected.
   */
  readonly commitSeatSelection?: CommitSeatSelectionPort;
  /** Infrastructure digest; when absent the pure helper below is used. */
  readonly computeDigest?: (content: string) => string;
  readonly worktreePath?: string;
  readonly attemptId?: string;
  readonly handWrittenBriefPath?: string | null;
  /** Resolves the project's `shellTestRunner` gate opt-in; absent means never opted in. */
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  /**
   * Whether the runner a seat of this tool is dispatched on lets it run shell commands. For `edit-only` the frozen
   * prose opens with the fixed edit-only instruction, before the digest is computed. Absent, the prose is frozen as
   * it was authored.
   */
  readonly runnerCommandModeOf?: (seatTool: RunnerKind) => RunnerCommandMode;
}

/** The request may carry placement details the composition root knows. */
export type PrepareBriefPackageUseCaseRequest = PrepareBriefPackageRequest & {
  readonly attemptId?: string;
  readonly worktreePath?: string;
  readonly handWrittenBriefPath?: string | null;
  /** The tool of the seat that runs the attempt, when it is not the one `modelAssignment` names (a fix seat). */
  readonly runnerTool?: RunnerKind;
  /** KF-8: the recorded host of the worktree; the placement writes there. */
  readonly recordedHost?: AttemptRunnerRecord | null;
  /**
   * Unit GATE1: when true (a conducted start), the frozen acceptance spec is
   * augmented to the CI-parity gate command set before it is frozen, so the
   * conducted gate runs every check CI's required `gate` job runs.
   */
  readonly ciGateParity?: boolean;
  /**
   * The seat role the model assignment is matched against: `first-pass` (the
   * default) matches the plan's first-pass seats, `fix` matches its fix
   * seats. Absent is `first-pass`, so every existing caller keeps its
   * behaviour.
   */
  readonly seatRole?: 'first-pass' | 'fix';
};

/**
 * Pure deterministic FNV-1a digest producing a 64-character hex string. It is
 * a test and fallback helper used only when no infrastructure digest is
 * injected; production composition roots inject SHA-256 (`sha256HexDigest`).
 * It keeps the application layer free of Node built-ins.
 */
/** FNV-1a test and fallback helper; production composition roots inject SHA-256 (`sha256HexDigest`). */
const DIGEST_SEEDS: readonly number[] = [
  0x811c9dc5, 0x01000193, 0x41c6ce57, 0x9e3779b9, 0xdeadbeef, 0x0badc0de, 0x12345678, 0x7fffffff,
];

function fnv1a32(content: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Pure deterministic FNV-1a test and fallback helper; production composition
 * roots inject SHA-256 (`sha256HexDigest`).
 */
export function simpleDeterministicHexDigest(content: string): string {
  return DIGEST_SEEDS.map((seed) => fnv1a32(content, seed).toString(16).padStart(8, '0')).join('');
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * PR notes (D7): each of the three sections is a non-empty string of at
 * most 4000 characters and carries no secret shape. Returns a fixed reason
 * or null; never echoes a value.
 */
const PR_NOTE_MAX_LENGTH = 4000;

/**
 * Frozen prose supplied by the caller (KF-6): a non-empty string of at most
 * 64 KiB carrying no secret shape. Returns a fixed reason or null; never
 * echoes a value.
 */
export const PROSE_MARKDOWN_MAX_BYTES = 64 * 1024;

const PROSE_TOO_LARGE = 'proseMarkdown must be at most 64 KiB';

function proseTooLarge(text: string): boolean {
  return new TextEncoder().encode(text).byteLength > PROSE_MARKDOWN_MAX_BYTES;
}

function proseMarkdownError(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return 'proseMarkdown must be a non-empty string';
  }
  if (proseTooLarge(value)) {
    return PROSE_TOO_LARGE;
  }
  if (isPlanSecretShaped(value)) {
    return 'proseMarkdown contains a secret-shaped value and was refused';
  }
  return null;
}

/**
 * CB6: maps a prepare-brief refusal reason to a closed detail token by exact
 * equality against `proseMarkdownError`'s fixed strings — never by scanning
 * free text. Anything unknown (including non-string values, null, undefined
 * and `'prepare-refused'`) falls back to the generic token; this function
 * never throws and never echoes a value.
 */
export function prepareBriefRejectionDetail(reason: unknown): string {
  switch (reason) {
    case PROSE_TOO_LARGE:
      return 'prepare-brief-rejected-too-large';
    case 'proseMarkdown contains a secret-shaped value and was refused':
      return 'prepare-brief-rejected-secret-shaped';
    case 'proseMarkdown must be a non-empty string':
      return 'prepare-brief-rejected-invalid';
    default:
      return 'prepare-brief-rejected';
  }
}

/** The tool of the seat that runs the attempt this request freezes a brief for. */
function runnerToolOf(request: PrepareBriefPackageUseCaseRequest): RunnerKind {
  return parseSeatTool(request.runnerTool ?? request.modelAssignment?.seatTool) ?? 'opencode';
}

/** The prose to freeze for a seat of this tool, and what the manifest records of it. The frozen text itself is held to the size limit and the secret screen. */
function instructedProse(
  proseMarkdown: string,
  seatTool: RunnerKind,
  deps: PrepareBriefPackageDependencies,
): { readonly proseMarkdown: string; readonly manifestFields: Readonly<Record<string, string>> } | { readonly reason: string } {
  if (deps.runnerCommandModeOf?.(seatTool) !== 'edit-only') {
    return { proseMarkdown, manifestFields: {} };
  }
  const instructed = withEditOnlyInstruction(proseMarkdown);
  const reason = proseMarkdownError(instructed);
  return reason === null ? { proseMarkdown: instructed, manifestFields: EDIT_ONLY_MANIFEST_FIELD } : { reason };
}

/** The runner agent pattern (KF-7): alphanumeric start, then letters, digits, dot, underscore, hyphen. */
const AGENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function prNotesError(notes: unknown): string | null {
  if (typeof notes !== 'object' || notes === null || Array.isArray(notes)) {
    return 'prNotes must be an object with hardToUndo, assumptions and challengeThis';
  }
  const record = notes as Record<string, unknown>;
  for (const key of ['hardToUndo', 'assumptions', 'challengeThis'] as const) {
    const value = record[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      return `prNotes.${key} must be a non-empty string`;
    }
    if (value.length > PR_NOTE_MAX_LENGTH) {
      return `prNotes.${key} must be at most ${PR_NOTE_MAX_LENGTH} characters`;
    }
    if (isPlanSecretShaped(value)) {
      return `prNotes.${key} contains a secret-shaped value and was refused`;
    }
  }
  return null;
}

/**
 * CO28b: the structured frozen inputs are validated — and the typed
 * `ExecutionLimits` is constructed — before any outbound call (authoring,
 * ignored-path verification or placement), so a rejected freeze writes
 * nothing to the worktree and a failing `ExecutionLimits.create` can never
 * be quietly downgraded to `null` limits on the frozen package. Returns the
 * validated limits or a fixed, path-free and value-free reason.
 */
function validateFrozenInputs(
  request: PrepareBriefPackageRequest,
): { readonly ok: true; readonly limits: ExecutionLimits } | { readonly ok: false; readonly reason: string } {
  if (
    typeof request.stepLimit !== 'number' ||
    typeof request.timeLimitSeconds !== 'number' ||
    !Number.isFinite(request.stepLimit) ||
    !Number.isFinite(request.timeLimitSeconds) ||
    request.stepLimit <= 0 ||
    request.timeLimitSeconds <= 0
  ) {
    return { ok: false, reason: 'stepLimit and timeLimitSeconds must be positive' };
  }
  if (!Number.isSafeInteger(request.stepLimit) || request.stepLimit > BRIEF_PACKAGE_MAX_STEP_LIMIT) {
    return {
      ok: false,
      reason: `stepLimit must be a whole number between 1 and ${BRIEF_PACKAGE_MAX_STEP_LIMIT}`,
    };
  }
  if (
    !Number.isSafeInteger(request.timeLimitSeconds) ||
    request.timeLimitSeconds > BRIEF_PACKAGE_MAX_TIME_LIMIT_SECONDS
  ) {
    return {
      ok: false,
      reason: `timeLimitSeconds must be a whole number between 1 and ${BRIEF_PACKAGE_MAX_TIME_LIMIT_SECONDS}`,
    };
  }
  const boundsSnapshot = snapshotPlainDataRecord(request.resourceBounds);
  if (boundsSnapshot === null) {
    return { ok: false, reason: 'resourceBounds must be an object of string values' };
  }
  if (Object.keys(boundsSnapshot).length > BRIEF_PACKAGE_MAX_RESOURCE_BOUNDS) {
    return {
      ok: false,
      reason: `resourceBounds must hold at most ${BRIEF_PACKAGE_MAX_RESOURCE_BOUNDS} entries`,
    };
  }
  // The bounds are sorted here once, so the manifest, the digest input and
  // the frozen `ExecutionLimits` all carry the same deterministic key order.
  const sortedBounds: Record<string, string> = {};
  for (const key of Object.keys(boundsSnapshot).sort(byCodeUnit)) {
    if (key.trim().length === 0 || key.includes('\u0000') || key.length > BRIEF_PACKAGE_MAX_RESOURCE_KEY_CHARS) {
      return {
        ok: false,
        reason: `resourceBounds keys must be non-empty strings of at most ${BRIEF_PACKAGE_MAX_RESOURCE_KEY_CHARS} characters`,
      };
    }
    const value = boundsSnapshot[key];
    if (typeof value !== 'string' || value.includes('\u0000') || value.length > BRIEF_PACKAGE_MAX_RESOURCE_VALUE_CHARS) {
      return {
        ok: false,
        reason: `resourceBounds values must be strings of at most ${BRIEF_PACKAGE_MAX_RESOURCE_VALUE_CHARS} characters`,
      };
    }
    if (isPlanSecretShaped(key) || isPlanSecretShaped(value)) {
      return { ok: false, reason: 'resourceBounds contains a secret-shaped value and was refused' };
    }
    sortedBounds[key] = value;
  }
  const decisions = request.ownerDecisionReferences;
  if (!Array.isArray(decisions)) {
    return { ok: false, reason: 'ownerDecisionReferences must be an array of strings' };
  }
  if (decisions.length > BRIEF_PACKAGE_MAX_DECISION_REFS) {
    return {
      ok: false,
      reason: `ownerDecisionReferences must hold at most ${BRIEF_PACKAGE_MAX_DECISION_REFS} entries`,
    };
  }
  for (let index = 0; index < decisions.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(decisions, index);
    if (descriptor === undefined || !descriptor.enumerable || descriptor.get !== undefined) {
      return { ok: false, reason: 'ownerDecisionReferences must be a dense array of strings' };
    }
    const entry = decisions[index];
    if (
      typeof entry !== 'string' ||
      entry.trim().length === 0 ||
      // A NUL-bearing reference must be refused here, before authoring and
      // ignored-path verification run against an input the domain would
      // reject only at the very end of the pipeline.
      entry.includes('\u0000') ||
      entry.length > BRIEF_PACKAGE_MAX_PATH_CHARS
    ) {
      return {
        ok: false,
        reason: `ownerDecisionReferences entries must be non-empty strings of at most ${BRIEF_PACKAGE_MAX_PATH_CHARS} characters`,
      };
    }
    if (isPlanSecretShaped(entry)) {
      return { ok: false, reason: 'ownerDecisionReferences contains a secret-shaped value and was refused' };
    }
  }
  // The typed limits are created up front: a failure here is a request
  // rejection, never a silent `null` limits field on the frozen package.
  const limitsCreated = ExecutionLimits.create({
    stepLimit: request.stepLimit,
    timeLimitSeconds: request.timeLimitSeconds,
    resourceBounds: sortedBounds,
  });
  if (!limitsCreated.success || limitsCreated.value === undefined) {
    return { ok: false, reason: 'Execution limits are invalid for a frozen brief' };
  }
  return { ok: true, limits: limitsCreated.value };
}

/** Fail-closed model-family comparison (owner rule 2026-10-16). */
function sameModelFamily(left: string, right: string): boolean {
  return isSameModelFamily(underlyingModelFamily(left), underlyingModelFamily(right));
}

/** The refusal when the assignment names no first-pass seat of the plan. */
const FIRST_PASS_SEAT_MISMATCH_REASON = 'Model assignment must match a first-pass seat of the seat plan';

/** The refusal when a fix-round assignment names no fix seat of the plan. */
const FIX_SEAT_MISMATCH_REASON = 'Model assignment must match a fix seat of the seat plan (seatRole is fix)';

/** Refuse an unsupported seat role, and a fix role that an auto commit would freeze as first-pass. */
function seatRoleRefusal(request: PrepareBriefPackageUseCaseRequest): string | null {
  if (request.seatRole !== undefined && request.seatRole !== 'first-pass' && request.seatRole !== 'fix') {
    return "seatRole must be 'first-pass' or 'fix'";
  }
  if (request.seatRole === 'fix' && request.firstPassSeat === 'auto') {
    return "seatRole 'fix' cannot be combined with firstPassSeat 'auto'";
  }
  return null;
}

/** Validate an optional seat plan against the assignment and reviewer; the plan or a refusal reason. */
function checkSeatPlan(
  request: PrepareBriefPackageUseCaseRequest,
): { readonly plan: SeatPlan | undefined } | { readonly reason: string } {
  const roleRefusal = seatRoleRefusal(request);
  if (roleRefusal !== null) {
    return { reason: roleRefusal };
  }
  if (request.seatPlan === undefined) {
    // SR5a: with `firstPassSeat: 'auto'` the commit runs against the request's
    // frozen plan; without one it would run against the installation
    // catalogue and the manifest would omit `seatPlan`. The boundary refuses
    // that combination here, before anything is committed.
    if (request.firstPassSeat === 'auto') {
      return { reason: "firstPassSeat 'auto' requires a seat plan on the request" };
    }
    return { plan: undefined };
  }
  const created = SeatPlan.create(request.seatPlan);
  if (!created.success || created.value === undefined) {
    return { reason: 'Seat plan is invalid: ' + (created.error?.message ?? 'unknown error') };
  }
  const plan = created.value;
  const conflicts = seatPlanFamilyConflicts(plan, sameModelFamily);
  if (conflicts.length > 0) {
    return { reason: 'Seat plan refused: ' + conflicts.join('; ') };
  }
  const implementerSeats = [...plan.getSeats('first-pass'), ...plan.getSeats('fix')];
  const reviewerClash = implementerSeats.find((seat) => sameModelFamily(seat.model, request.independentReviewer));
  if (reviewerClash !== undefined) {
    return { reason: 'Independent reviewer shares a model family with seat-plan seat ' + reviewerClash.id };
  }
  const assignment = request.modelAssignment;
  // The seat role the assignment is matched against: a fix round matches the
  // plan's fix seats, every other request matches the first-pass seats.
  const seatRole = request.seatRole === 'fix' ? 'fix' : 'first-pass';
  // SR5a: with `firstPassSeat: 'auto'` the request may carry a placeholder
  // assignment (blank model); the committed seat fills the manifest, so the
  // assignment match check is deferred until after the commit. The plan's
  // structure and reviewer-family checks above still run.
  if (request.firstPassSeat !== 'auto') {
    const matchesSeatRole = plan.getSeats(seatRole).some((seat) =>
      seatMatchesAssignment(seat, {
        model: assignment.model,
        tool: assignment.seatTool,
        variant: assignment.variant,
        agent: assignment.agent,
      }),
    );
    if (!matchesSeatRole) {
      return {
        reason: seatRole === 'first-pass' ? FIRST_PASS_SEAT_MISMATCH_REASON : FIX_SEAT_MISMATCH_REASON,
      };
    }
  }
  return { plan };
}

/** Early request-shape validation: required fields, owned paths, limits, model and seat tool. */
function validateBriefFields(
  request: PrepareBriefPackageRequest,
  options: { readonly requireBaseCommit: boolean },
): string | null {
  // RB4: a start-time static check runs before the base commit exists (the
  // worktree's tip is resolved after the reservation), so the base-commit
  // requirement stays with the prepare-time check that names it.
  const requiredFields: readonly (keyof PrepareBriefPackageRequest)[] = options.requireBaseCommit
    ? ['workOrderId', 'laneId', 'baseCommit']
    : ['workOrderId', 'laneId'];
  const missingFields = requiredFields.filter((field) => !isNonEmpty(request[field]));
  if (missingFields.length > 0) {
    return `Missing required brief fields: ${missingFields.join(', ')}`;
  }
  if (!Array.isArray(request.ownedPaths) || request.ownedPaths.length === 0) {
    return 'Brief must own at least one path';
  }
  if (
    typeof request.stepLimit !== 'number' ||
    typeof request.timeLimitSeconds !== 'number' ||
    request.stepLimit <= 0 ||
    request.timeLimitSeconds <= 0
  ) {
    return 'stepLimit and timeLimitSeconds must be positive';
  }
  // SR5a: with `firstPassSeat: 'auto'` the committed seat supplies the model,
  // so the request may carry a placeholder assignment; every other static
  // field check still runs.
  if (request.firstPassSeat !== 'auto') {
    if (!request.modelAssignment || !isNonEmpty(request.modelAssignment.model)) {
      return 'Model assignment requires a non-empty model';
    }
    // The seat tool is frozen into the manifest and covered by the digest
    // (H8); it is required and never defaulted to a declared kind.
    if (parseSeatTool(request.modelAssignment.seatTool) === undefined) {
      return 'Model assignment requires a declared seat tool (opencode or agy)';
    }
  }
  // The runner agent (KF-7) is optional and frozen into the manifest with the
  // rest of the assignment; when present it must be a non-empty string of at
  // most 64 characters matching the allowed pattern.
  // SR5a: with `firstPassSeat: 'auto'` the whole assignment may be omitted —
  // the committed seat supplies it — so the agent check only runs when an
  // assignment is present. The optional read never throws on an omitted one.
  const agent = request.modelAssignment?.agent;
  if (
    agent !== undefined &&
    (typeof agent !== 'string' ||
      agent.length === 0 ||
      agent.length > 64 ||
      !AGENT_PATTERN.test(agent))
  ) {
    return 'Model assignment agent must be a non-empty string of at most 64 characters matching [A-Za-z0-9][A-Za-z0-9._-]*';
  }
  return null;
}

/**
 * The allowed path prefixes feed the edit-only diff check. Required for an
 * agy seat, optional for opencode; every entry must be a non-empty relative
 * path that never names `.git` or `.lane`. Plan S2: the gate is data in the
 * frozen manifest, and its diff check needs at least one prefix. Returns the
 * validated prefixes and spec, or a refusal reason.
 */
function validatePathsAndSpec(
  request: PrepareBriefPackageRequest,
  specOptions?: AcceptanceSpecOptions,
): { readonly reason: string; readonly reasonClass?: 'acceptance-spec-shell' } | {
  readonly allowedPathPrefixes: readonly string[];
  readonly acceptanceSpec: AcceptanceSpec;
} {
  // `execute` takes untyped input from the CLI and the API: a string here
  // would pass the length and per-character checks and be frozen into the
  // manifest as a string, so the shape is checked first.
  const allowedPathPrefixes = request.allowedPathPrefixes ?? [];
  if (
    !Array.isArray(allowedPathPrefixes) ||
    !allowedPathPrefixes.every((prefix) => typeof prefix === 'string')
  ) {
    return { reason: 'allowedPathPrefixes must be an array of strings' };
  }
  if (request.modelAssignment?.seatTool === 'agy' && allowedPathPrefixes.length === 0) {
    return { reason: 'allowedPathPrefixes is required when the seat tool is agy' };
  }
  for (const prefix of allowedPathPrefixes) {
    const invalidPrefix = validateAllowedPathPrefix(prefix);
    if (invalidPrefix !== null) {
      return { reason: invalidPrefix };
    }
  }
  if (request.acceptanceSpec === undefined || request.acceptanceSpec === null) {
    return {
      reason: 'acceptanceSpec is required: commitRequired, diffCheck and at least one command',
    };
  }
  const acceptanceSpec = AcceptanceSpec.create(request.acceptanceSpec, specOptions);
  if (!acceptanceSpec.success || acceptanceSpec.value === undefined) {
    const message = acceptanceSpec.error?.message ?? 'acceptanceSpec is invalid';
    if (isAcceptanceSpecShellError(message)) {
      return { reason: message, reasonClass: 'acceptance-spec-shell' };
    }
    return { reason: message };
  }
  if (allowedPathPrefixes.length === 0) {
    return {
      reason:
        'allowedPathPrefixes is required: the acceptance spec diff check refuses every changed path outside them',
    };
  }
  // KF-13a: when acceptance checks are declared they must name one check per
  // acceptance spec command, in order; absent or empty stays allowed (reviews
  // then refuse `assessment-unavailable` as today).
  const acceptanceChecks = request.acceptanceChecks;
  if (
    acceptanceChecks !== undefined &&
    (!Array.isArray(acceptanceChecks) ||
      acceptanceChecks.some((entry) => typeof entry !== 'string' || entry.trim().length === 0))
  ) {
    return {
      reason: 'acceptanceChecks must name one check per acceptanceSpec command, in order',
    };
  }
  // Names are distinct: the evidence context keeps one receipt per name, so a
  // repeated name would let one receipt stand for two checks.
  if (
    acceptanceChecks !== undefined &&
    new Set(acceptanceChecks.map((entry) => entry.trim())).size !== acceptanceChecks.length
  ) {
    return {
      reason: 'acceptanceChecks must be distinct names',
    };
  }
  if (
    acceptanceChecks !== undefined &&
    acceptanceChecks.length > 0 &&
    acceptanceChecks.length !== acceptanceSpec.value.getCommands().length
  ) {
    return {
      reason: 'acceptanceChecks must name one check per acceptanceSpec command, in order',
    };
  }
  return { allowedPathPrefixes, acceptanceSpec: acceptanceSpec.value };
}

/**
 * The text of an expected artifact entry: the entry's own text, or `an object`
 * for an entry that is an object. A brief parsed from JSON can hold an object
 * whose `toString` is not a function, and `String(entry)` throws on such an
 * entry, so an object is named by its kind and never by its text.
 */
function expectedArtifactText(artifact: unknown): string {
  return typeof artifact === 'object' && artifact !== null ? 'an object' : String(artifact);
}

/**
 * The expected artifacts of a brief: the paths the frozen package promises to
 * leave in the worktree. A list that is not an array, a hole in the list, an
 * entry that is not a string and an entry that escapes the worktree or names
 * an absolute path are refused, each with the reason the prepare gives. So is
 * what the acceptance gate cannot read: a list or an entry over its limits, a
 * blank entry and a reserved name. The
 * check never throws and never answers "valid" for what it cannot read: an
 * entry it cannot turn into text is named by its kind.
 */
function expectedArtifactsFault(
  request: Pick<PrepareBriefPackageUseCaseRequest, 'expectedArtifacts'>,
  forPreview = false,
): { readonly reason: string; readonly entry: number | null } | null {
  if (!Array.isArray(request.expectedArtifacts)) {
    return { reason: 'expectedArtifacts must be an array of strings', entry: null };
  }
  if (request.expectedArtifacts.length > EXPECTED_ARTIFACTS_MAX_ENTRIES) {
    return { reason: `expectedArtifacts must not hold more than ${EXPECTED_ARTIFACTS_MAX_ENTRIES} entries`, entry: null };
  }
  let entry = 0;
  for (const artifact of request.expectedArtifacts) {
    entry += 1;
    if (typeof artifact === 'string' && artifact.length > EXPECTED_ARTIFACT_MAX_CHARS) {
      return { reason: `an expectedArtifacts entry must not be longer than ${EXPECTED_ARTIFACT_MAX_CHARS} characters`, entry };
    }
    const refusedReason = validateWorktreeRelativePath(artifact);
    if (refusedReason !== null) {
      const reason = forPreview
        ? 'an expected artifact path is invalid'
        : `expectedArtifacts entry is not a valid worktree-relative path: ${expectedArtifactText(artifact)}`;
      return { reason, entry };
    }
    if (artifact.trim() === '' || RESERVED_PATH_LIST_ENTRIES.includes(artifact)) {
      return { reason: 'an expectedArtifacts entry must not be blank or a reserved name', entry };
    }
  }
  return null;
}

/**
 * Where the list of expected artifacts is refused for exactly this reason: fixed words and the number of the entry,
 * never its text. Null when the reason is about something else.
 */
export function expectedArtifactsRefusalPlace(
  request: Pick<PrepareBriefPackageUseCaseRequest, 'expectedArtifacts'>,
  reason: string,
): string | null {
  const fault = expectedArtifactsFault(request);
  if (fault === null || fault.reason !== reason) {
    return null;
  }
  return fault.entry === null ? 'expectedArtifacts' : `expectedArtifacts, entry ${fault.entry}`;
}

/**
 * The worktree path names where the frozen package lands. It is required and
 * never defaulted to the process's current directory; the request wins over
 * the composition root, and both must be a non-empty absolute path that is
 * not the filesystem root (a relative or root path makes the containment
 * prefix degenerate). Expected artifacts are verified and frozen as relative
 * paths; an absolute or `..` entry would escape the worktree when read back.
 */
function validatePlacement(
  request: PrepareBriefPackageUseCaseRequest,
  configuredWorktreePath: string | undefined,
  forPreview = false,
): { readonly reason: string } | { readonly worktreePath: string } {
  const worktreePath = request.worktreePath ?? configuredWorktreePath;
  if (!isNonEmpty(worktreePath)) {
    return { reason: 'worktreePath is required' };
  }
  const trimmedWorktreePath = worktreePath.replace(/\/+$/, '');
  if (trimmedWorktreePath === '' || !worktreePath.startsWith('/')) {
    return {
      reason: 'worktreePath must be an absolute path that is not the filesystem root',
    };
  }
  const artifactsFault = expectedArtifactsFault(request, forPreview);
  if (artifactsFault !== null) {
    return { reason: artifactsFault.reason };
  }
  return { worktreePath };
}

/** Whether `value` is a well-shaped context decision with the declared fields. */
function isContextDecisionObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    isNonEmpty(record.proposalId) &&
    isNonEmpty(record.knowledgeEntryId) &&
    isNonEmpty(record.version) &&
    typeof record.proposedBecause === 'string' &&
    typeof record.accepted === 'boolean' &&
    typeof record.decisionBecause === 'string'
  );
}

/** Why `contextDecisions` is unusable, or null when it is a valid array of decisions (the contract requires it). */
function contextDecisionsError(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return 'contextDecisions must be an array of context decisions';
  }
  for (const decision of value) {
    if (!isContextDecisionObject(decision)) {
      return 'contextDecisions must be an array of context decisions';
    }
  }
  return null;
}

/**
 * The reviewer must be named and differ from the implementer model, an
 * optional seat plan is validated, pr notes are validated when present, and
 * every context decision must record decisionBecause. Returns the validated
 * plan or a refusal reason.
 */
function validateReviewerAndPlan(
  request: PrepareBriefPackageUseCaseRequest,
): { readonly reason: string } | { readonly plan: SeatPlan | undefined } {
  if (!isNonEmpty(request.independentReviewer)) {
    return { reason: 'Independent reviewer must be named' };
  }
  if (request.modelAssignment?.model === request.independentReviewer) {
    return { reason: 'Independent reviewer model must differ from the implementer model' };
  }
  const seatPlanCheck = checkSeatPlan(request);
  if ('reason' in seatPlanCheck) {
    return { reason: seatPlanCheck.reason };
  }
  // D7: PR notes are optional on a request (manual prepare works without
  // them), but when present each section must be a non-empty string of at
  // most 4000 characters with no secret shape. A conducted start refuses a
  // brief without them; nothing here depends on presence.
  if (request.prNotes !== undefined) {
    const notesError = prNotesError(request.prNotes);
    if (notesError !== null) {
      return { reason: notesError };
    }
  }
  if (contextDecisionsError(request.contextDecisions) !== null) {
    return { reason: 'contextDecisions must be an array of context decisions' };
  }
  const decisions = request.contextDecisions ?? [];
  if (decisions.some((decision) => !isNonEmpty(decision.decisionBecause))) {
    return { reason: 'Every context decision must record decisionBecause' };
  }
  return { plan: seatPlanCheck.plan };
}

/**
 * RB4: every brief-step refusal that depends only on the request itself — no
 * worktree, no file read, no authoring call — run before a start reserves
 * capacity. It replays, in `build`'s order, `validateBriefFields` (without
 * the `baseCommit` requirement: the worktree's tip is unknown before the
 * reservation), `validateFrozenInputs`, `validatePathsAndSpec`, the expected
 * artifacts of the request and `validateReviewerAndPlan`; only the
 * `worktreePath` part of `validatePlacement` is left out, because the start
 * supplies the worktree path from its reservation. The reasons are
 * byte-identical to the ones `prepareBriefPackage` returns for the same
 * request, so a start refusal reads exactly like the brief refusal it would
 * have become.
 *
 * Pure: no I/O, no port calls, no mutation of the request. Cost bound: one
 * pass over a bounded set of own properties per check (field list, prefix
 * array, artifact list, decision and reference arrays), each string comparison
 * length-bounded by the same constants prepare uses; `AcceptanceSpec.create`,
 * `SeatPlan.create` and `snapshotPlainDataRecord` read own descriptors only
 * and never invoke getters. A request that is not a non-null, non-array
 * object is refused (`request must be an object`), as is `null`,
 * `undefined` or any wrong primitive; a `Proxy` that lies consistently in
 * every trap is an accepted residual.
 */
export function validateStaticBriefRequest(
  request: PrepareBriefPackageUseCaseRequest,
  specOptions?: AcceptanceSpecOptions,
): { readonly ok: true } | {
  readonly ok: false;
  readonly reason: string;
  readonly reasonClass?: 'acceptance-spec-shell';
} {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return { ok: false, reason: 'request must be an object' };
  }
  const fieldsError = validateBriefFields(request, { requireBaseCommit: false });
  if (fieldsError !== null) {
    return { ok: false, reason: fieldsError };
  }
  const frozenCheck = validateFrozenInputs(request);
  if (!frozenCheck.ok) {
    return { ok: false, reason: frozenCheck.reason };
  }
  const pathsCheck = validatePathsAndSpec(request, specOptions);
  if ('reason' in pathsCheck) {
    return {
      ok: false,
      reason: pathsCheck.reason,
      ...(pathsCheck.reasonClass !== undefined ? { reasonClass: pathsCheck.reasonClass } : {}),
    };
  }
  // The expected artifacts belong to the brief, not to the reservation, so
  // they are judged here as well: `build` judges them in the same place, and
  // a brief with two faults gets the same reason from both.
  const artifactsFault = expectedArtifactsFault(request);
  if (artifactsFault !== null) {
    return { ok: false, reason: artifactsFault.reason };
  }
  const reviewerCheck = validateReviewerAndPlan(request);
  if ('reason' in reviewerCheck) {
    return { ok: false, reason: reviewerCheck.reason };
  }
  // The attempt, the base commit and the drawn seat are not known yet, so they are left out of the measure: it is a
  // little below the real size and never refuses what the prepare takes. The prepare measures the exact text.
  const manifest = {
    ...frozenManifestOf(request, {
      attemptId: '',
      plan: reviewerCheck.plan,
      allowedPathPrefixes: pathsCheck.allowedPathPrefixes,
      acceptanceSpec: pathsCheck.acceptanceSpec,
      limits: frozenCheck.limits,
    }),
    baseCommit: '',
    modelAssignment: undefined,
  };
  if (manifestTooLarge(JSON.stringify(manifest, null, 2))) {
    return { ok: false, reason: MANIFEST_TOO_LARGE };
  }
  return { ok: true };
}

const MANIFEST_TOO_LARGE = `the frozen manifest of this brief must be at most ${BRIEF_PACKAGE_MAX_MANIFEST_BYTES} bytes`;

/** Measured as the review of a frozen brief measures it: the encoded bytes of the stored text. */
function manifestTooLarge(manifestJson: string): boolean {
  return new TextEncoder().encode(manifestJson).byteLength > BRIEF_PACKAGE_MAX_MANIFEST_BYTES;
}

function selectedKnowledgeVersionsOf(request: PrepareBriefPackageUseCaseRequest): readonly SelectedKnowledgeVersion[] {
  return (request.contextDecisions ?? [])
    .filter((decision) => decision.accepted)
    .map((decision) => ({ knowledgeEntryId: decision.knowledgeEntryId, version: decision.version }));
}

/** The manifest a validated request freezes. The bounds come from the limits, which own a sorted copy of them. */
function frozenManifestOf(
  request: PrepareBriefPackageUseCaseRequest,
  parts: {
    readonly attemptId: string;
    readonly plan: SeatPlan | undefined;
    readonly allowedPathPrefixes: readonly string[];
    readonly acceptanceSpec: AcceptanceSpec;
    readonly limits: ExecutionLimits;
  },
): Record<string, unknown> {
  return {
    schemaVersion: BRIEF_PACKAGE_SCHEMA_VERSION,
    attemptId: parts.attemptId,
    workOrderId: request.workOrderId,
    projectId: request.projectId,
    taskId: request.taskId,
    laneId: request.laneId,
    repository: request.repository,
    baseCommit: request.baseCommit,
    policyRevision: request.policyRevision,
    modelAssignment: request.modelAssignment,
    ...(parts.plan !== undefined ? { seatPlan: parts.plan.toJSON() } : {}),
    independentReviewer: request.independentReviewer,
    ownedPaths: request.ownedPaths,
    allowedPathPrefixes: parts.allowedPathPrefixes,
    permissions: request.permissions,
    acceptanceChecks: request.acceptanceChecks,
    acceptanceSpec: parts.acceptanceSpec.toJSON(),
    stepLimit: request.stepLimit,
    timeLimitSeconds: request.timeLimitSeconds,
    resourceBounds: parts.limits.getResourceBounds(),
    expectedArtifacts: request.expectedArtifacts,
    ownerDecisionReferences: request.ownerDecisionReferences,
    ...(request.prNotes !== undefined
      ? {
          prNotes: {
            hardToUndo: request.prNotes.hardToUndo,
            assumptions: request.prNotes.assumptions,
            challengeThis: request.prNotes.challengeThis,
          },
        }
      : {}),
    selectedKnowledgeVersions: selectedKnowledgeVersionsOf(request),
  };
}

/** Everything a prepare would write or freeze, or the reason it would refuse. */
type BuiltBriefPackage =
  | { readonly reason: string; readonly reasonClass?: 'acceptance-spec-shell' }
  | {
      readonly authored: Extract<AuthoredBriefResult, { readonly outcome: 'authored' }>;
      readonly fixRoundLimit: LaneRunFixRoundLimit | undefined;
      readonly attemptId: string;
      readonly worktreePath: string;
      /** The prose as it is frozen: the authored text, with the edit-only instruction where the seat's runner needs it. */
      readonly frozenProse: string;
      readonly manifestJson: string;
      /** The manifest as data, so a post-commit freeze can fill the seat fields. */
      readonly manifestObject: Record<string, unknown>;
      readonly briefDigest: string;
      readonly acceptanceSpec: AcceptanceSpec;
      readonly plan: SeatPlan | undefined;
      readonly decisions: readonly BriefContextDecision[];
      readonly selectedKnowledgeVersions: readonly SelectedKnowledgeVersion[];
      /** The validated private copy of the request; the only source for everything after the build. */
      readonly request: PrepareBriefPackageUseCaseRequest;
    };

/**
 * A preview rejection that mentions any path the request or the configuration supplies (worktree, allowed prefixes,
 * expected artifacts, owned paths, the hand-written brief) becomes one fixed reason, whichever check produced it;
 * prepare's own messages are unchanged.
 */
const PREVIEW_PATH_REASON = 'the brief request was refused: a supplied path or path prefix is invalid or unavailable';

function redactRequestPaths(
  reason: string,
  request: PrepareBriefPackageUseCaseRequest,
  deps: { readonly handWrittenBriefPath?: string | null },
): string {
  const candidates: unknown[] = [
    request.worktreePath,
    request.handWrittenBriefPath,
    deps.handWrittenBriefPath,
    ...(Array.isArray(request.allowedPathPrefixes) ? request.allowedPathPrefixes : []),
    ...(Array.isArray(request.expectedArtifacts) ? request.expectedArtifacts : []),
    ...(Array.isArray(request.ownedPaths) ? request.ownedPaths : []),
  ];
  const paths = candidates
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .sort((left, right) => right.length - left.length);
  // A reason that mentions any supplied path is replaced as a whole by one fixed message: nothing is rewritten
  // inside the text (a short path such as `a` would otherwise mangle unrelated words), and no path survives.
  return paths.some((path) => reason.includes(path)) ? PREVIEW_PATH_REASON : reason;
}

export class PrepareBriefPackageUseCase implements PrepareBriefPackagePort {
  constructor(private readonly deps?: PrepareBriefPackageDependencies) {}

  /**
   * The shared build behind prepare and preview: validate the request,
   * author the prose, verify the ignored paths and compute the manifest and
   * its digest — everything up to and including step 4 of a prepare, with no
   * write. A rejection reason here is the same reason a prepare would give.
   */
  private async build(
    callerRequest: PrepareBriefPackageUseCaseRequest,
    deps: PrepareBriefPackageDependencies,
    forPreview = false,
  ): Promise<BuiltBriefPackage> {
    // CO28b: the caller's request is copied once, synchronously, before any
    // validation or outbound call. Every check and every later read (the
    // manifest, the digest, `BriefPackage.create`, the placement) uses this
    // private copy only, so a caller mutating its own arrays or objects
    // while authoring or ignored-path verification is awaited cannot change
    // what was validated. A request that cannot be copied (a throwing
    // getter, a function value) is refused by the callers' catch.
    const request: PrepareBriefPackageUseCaseRequest = structuredClone(callerRequest);
    // Unit GATE1: a conducted start freezes the CI-parity gate command set, so
    // the conducted gate runs every check CI's required `gate` job runs. The
    // augmentation runs on the private copy before any other validation, and
    // a refusal here is the prepare's own refusal reason.
    // The shell-test-runner opt-in comes from the stored project profile only, never from the request.
    const specOptions: AcceptanceSpecOptions = {
      shellTestRunner: await resolveShellTestRunner(deps.profileRead, request.projectId),
    };
    if (request.ciGateParity === true) {
      const parity = applyCiGateParity({
        acceptanceSpec: request.acceptanceSpec,
        ...(request.acceptanceChecks === undefined ? {} : { acceptanceChecks: request.acceptanceChecks }),
      }, undefined, specOptions);
      if (!parity.ok) {
        return {
          reason: parity.reason,
          ...(isAcceptanceSpecShellError(parity.reason) ? { reasonClass: 'acceptance-spec-shell' as const } : {}),
        };
      }
      const augmented: PrepareBriefPackageUseCaseRequest = {
        ...request,
        acceptanceSpec: parity.spec,
        ...(parity.acceptanceChecks === undefined ? {} : { acceptanceChecks: parity.acceptanceChecks }),
      };
      // The augmentation output is plain validated data; the later checks read
      // the augmented copy only.
      Object.assign(request, augmented);
    }
    const fieldsError = validateBriefFields(request, { requireBaseCommit: true });
    if (fieldsError !== null) {
      return { reason: fieldsError };
    }
    const frozenCheck = validateFrozenInputs(request);
    if (!frozenCheck.ok) {
      return { reason: frozenCheck.reason };
    }
    const pathsCheck = validatePathsAndSpec(request, specOptions);
    if ('reason' in pathsCheck) {
      return {
        reason: pathsCheck.reason,
        ...(pathsCheck.reasonClass !== undefined ? { reasonClass: pathsCheck.reasonClass } : {}),
      };
    }
    const placementCheck = validatePlacement(request, deps.worktreePath, forPreview);
    if ('reason' in placementCheck) {
      return { reason: placementCheck.reason };
    }
    const reviewerCheck = validateReviewerAndPlan(request);
    if ('reason' in reviewerCheck) {
      return { reason: reviewerCheck.reason };
    }

    let authored: Extract<AuthoredBriefResult, { readonly outcome: 'authored' }>;
    if (request.proseMarkdown !== undefined) {
      const proseError = proseMarkdownError(request.proseMarkdown);
      if (proseError !== null) {
        return { reason: proseError };
      }
      authored = {
        outcome: 'authored',
        brief: {
          proseMarkdown: request.proseMarkdown,
          provenance: 'hand-written-file',
        },
      };
    } else {
      const authoredResult = await deps.briefAuthoring.authorBrief({
        workOrderId: request.workOrderId,
        laneId: request.laneId,
        handWrittenBriefPath: request.handWrittenBriefPath ?? deps.handWrittenBriefPath ?? null,
      });
      if (authoredResult.outcome === 'unavailable') {
        return { reason: authoredResult.reason };
      }
      // Bounded like the caller's own text, before its header is read below.
      if (proseTooLarge(authoredResult.brief.proseMarkdown)) {
        return { reason: PROSE_TOO_LARGE };
      }
      authored = authoredResult;
    }

    const fixRounds = readBriefFixRounds(authored.brief.proseMarkdown);
    if (!fixRounds.ok) {
      return { reason: fixRounds.reason };
    }

    // Everything after this point (digest, placement, review) reads the prose with the instruction in it. A seat
    // that is still to be chosen decides for itself: only the authored prose is held to the limit here.
    const instructed = request.firstPassSeat === 'auto'
      ? { proseMarkdown: authored.brief.proseMarkdown, manifestFields: {} }
      : instructedProse(authored.brief.proseMarkdown, runnerToolOf(request), deps);
    if ('reason' in instructed) {
      return { reason: instructed.reason };
    }

    const attemptId = request.attemptId ?? deps.attemptId ?? `${request.workOrderId}-attempt-1`;

    const verified = await deps.artifactPort.verifyIgnoredPaths({
      worktreePath: placementCheck.worktreePath,
      candidatePaths: ['.lane/brief.md', '.lane/brief-manifest.json', ...request.expectedArtifacts],
      // KF-8: the verification runs on the worktree's recorded host, so a
      // worktree on an ssh host is checked against that host's ignore rules.
      ...(request.recordedHost !== undefined ? { recordedHost: request.recordedHost } : {}),
    });
    if (verified.outcome === 'not-ignored') {
      return {
        reason: forPreview
          ? 'an expected artifact path is not ignored'
          : `Paths not ignored: ${verified.offendingPaths.join(', ')}`,
      };
    }

    const decisions = request.contextDecisions ?? [];
    const selectedKnowledgeVersions = selectedKnowledgeVersionsOf(request);

    const manifestObject = frozenManifestOf(request, {
      attemptId,
      plan: reviewerCheck.plan,
      allowedPathPrefixes: pathsCheck.allowedPathPrefixes,
      acceptanceSpec: pathsCheck.acceptanceSpec,
      limits: frozenCheck.limits,
    });
    const manifestJson = JSON.stringify({ ...manifestObject, ...instructed.manifestFields }, null, 2);
    if (manifestTooLarge(manifestJson)) {
      return { reason: MANIFEST_TOO_LARGE };
    }

    const briefContent = instructed.proseMarkdown + '\n' + manifestJson;
    const briefDigest = deps.computeDigest
      ? deps.computeDigest(briefContent)
      : simpleDeterministicHexDigest(briefContent);

    // CO28b: the frozen package must pass domain validation before any
    // placement; a refusal here leaves the worktree untouched. The typed
    // limits were already validated before any outbound call, so a valid
    // package can never carry `null` limits.
    const pkg = BriefPackage.create({
      schemaVersion: BRIEF_PACKAGE_SCHEMA_VERSION,
      attemptId,
      briefDigest,
      prosePath: '.lane/brief.md',
      manifestPath: '.lane/brief-manifest.json',
      baseCommit: request.baseCommit,
      policyRevision: request.policyRevision,
      independentReviewer: request.independentReviewer,
      ownedPaths: request.ownedPaths,
      acceptanceSpec: pathsCheck.acceptanceSpec,
      limits: frozenCheck.limits,
      selectedContextVersions: selectedKnowledgeVersions,
      ownerDecisionReferences: request.ownerDecisionReferences,
      seatPlan: reviewerCheck.plan ?? null,
      prNotes:
        request.prNotes !== undefined
          ? {
              hardToUndo: request.prNotes.hardToUndo,
              assumptions: request.prNotes.assumptions,
              challengeThis: request.prNotes.challengeThis,
            }
          : null,
    });
    if (!pkg.success) {
      return { reason: 'Brief package failed domain validation' };
    }

    return {
      authored,
      fixRoundLimit: fixRounds.limit,
      attemptId,
      worktreePath: placementCheck.worktreePath,
      frozenProse: instructed.proseMarkdown,
      manifestJson,
      manifestObject,
      briefDigest,
      acceptanceSpec: pathsCheck.acceptanceSpec,
      plan: reviewerCheck.plan,
      decisions,
      selectedKnowledgeVersions,
      request,
    };
  }

  async prepareBriefPackage(
    request: PrepareBriefPackageUseCaseRequest,
  ): Promise<PrepareBriefPackageResult> {
    if (!this.deps) {
      throw new Error('Not implemented: PrepareBriefPackageUseCase');
    }
    // CO28b: a runtime request that is not a plain object (null, primitive,
    // array or hostile record) is refused, never thrown on. The plain-record
    // check itself can invoke a hostile Proxy's prototype trap, so it is
    // guarded as well as the ordinary shape check.
    try {
      if (!isPlainRecordObject(request)) {
        return { outcome: 'rejected', reason: 'Brief request must be a plain object' };
      }
    } catch {
      return { outcome: 'rejected', reason: 'Brief request could not be read safely' };
    }

    let built;
    try {
      built = await this.build(request, this.deps);
    } catch {
      return { outcome: 'rejected', reason: 'Brief request could not be read safely' };
    }
    if ('reason' in built) {
      return {
        outcome: 'rejected',
        reason: built.reason,
        ...(built.reasonClass !== undefined ? { reasonClass: built.reasonClass } : {}),
      };
    }

    // SR5a: `firstPassSeat: 'auto'` commits the first-pass seat and its
    // ticket before the brief is placed. Durability order: the seat-tickets
    // CAS write finishes before `placeFrozenBrief` writes the manifest, so a
    // crash between the two leaves a persisted ticket and no frozen brief,
    // and the next commit moves on instead of reusing the ticket. A commit
    // that is absent, exhausted or refused rejects the prepare and writes
    // nothing to the worktree.
    let manifestJson = built.manifestJson;
    let briefDigest = built.briefDigest;
    let frozenProse = built.frozenProse;
    if (built.request.firstPassSeat === 'auto') {
      const commitSeatSelection = this.deps.commitSeatSelection;
      if (commitSeatSelection === undefined) {
        return { outcome: 'rejected', reason: 'firstPassSeat auto requires a wired seat commit' };
      }
      // The line for the chosen seat's runner may take the prose over the limit: refused before the ticket is taken.
      const { proseMarkdown } = built.authored.brief;
      const deps = this.deps;
      let declinedReason: string | null = null;
      const committed = await commitSeatSelection.commitSeatSelection(
        {
          projectId: built.request.projectId,
          role: 'first-pass',
          ...(built.request.workOrderId !== undefined ? { workOrderId: built.request.workOrderId } : {}),
          ...(built.attemptId !== undefined ? { attemptId: built.attemptId } : {}),
          // The manifest freezes the request's seat plan, so the commit must
          // select from that same plan; with a custom --seatPlan the catalogue's
          // plan could name a different first-pass seat.
          ...(built.request.seatPlan !== undefined ? { seatPlan: built.request.seatPlan } : {}),
        },
        async (selected) => {
          const checked = instructedProse(proseMarkdown, parseSeatTool(selected.seat.tool) ?? 'opencode', deps);
          declinedReason = 'reason' in checked ? checked.reason : null;
          return declinedReason === null;
        },
      );
      // The port's runtime answer is untrusted: a null, non-object or array
      // reply is malformed and rejects the prepare; it is never read.
      if (typeof committed !== 'object' || committed === null || Array.isArray(committed)) {
        return { outcome: 'rejected', reason: 'seat commit returned a malformed answer' };
      }
      if (committed.outcome === 'refused' && committed.code === 'seat-declined' && declinedReason !== null) {
        return { outcome: 'rejected', reason: declinedReason };
      }
      if (committed.outcome === 'refused') {
        return {
          outcome: 'rejected',
          reason: 'seat commit refused (' + committed.code + '): ' + committed.reason,
        };
      }
      if (committed.outcome === 'exhausted') {
        return { outcome: 'rejected', reason: 'seat commit exhausted: ' + committed.reason };
      }
      // The port's runtime answer is untrusted: anything that is neither
      // `selected` (after `refused`/`exhausted` above) nor a recognisable
      // failure is malformed and rejects the prepare instead of being
      // dereferenced as a selected seat.
      if (committed.outcome !== 'selected') {
        return {
          outcome: 'rejected',
          reason:
            'seat commit returned an unrecognised outcome (' +
            String((committed as { outcome?: unknown }).outcome) +
            ')',
        };
      }
      // A `selected` answer must carry a whole seat: an object with a string
      // model, plus the index, ticket and count the record is built from.
      // SR5a: the numbers must be non-negative integers and the seat index
      // must sit inside the frozen plan's first-pass seats; anything else is
      // a malformed port answer and rejects the prepare.
      const answeredSeat: unknown = (committed as { seat?: unknown }).seat;
      const seatIndex: unknown = (committed as { seatIndex?: unknown }).seatIndex;
      const seatCount = built.plan?.getSeats('first-pass').length ?? 0;
      const isNonNegativeInteger = (value: unknown): value is number =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0;
      if (
        typeof answeredSeat !== 'object' ||
        answeredSeat === null ||
        Array.isArray(answeredSeat) ||
        typeof (answeredSeat as { model?: unknown }).model !== 'string' ||
        !isNonNegativeInteger(seatIndex) ||
        seatIndex >= seatCount ||
        !isNonNegativeInteger((committed as { ticket?: unknown }).ticket) ||
        !isNonNegativeInteger((committed as { availableCount?: unknown }).availableCount)
      ) {
        return { outcome: 'rejected', reason: 'seat commit returned a malformed selected answer: the seat must carry a model with a non-negative integer index inside the frozen plan, ticket and availableCount' };
      }
      // SR5a-r: an in-range index alone does not tie the answer to the
      // frozen plan — a port could return an in-range index whose seat the
      // plan never carries. The returned seat must be the plan entry at
      // `seatIndex`, field for field (seat id, model, tool, variant, agent,
      // as the plan entry carries them); anything else is a malformed port
      // answer and rejects the prepare before anything is frozen.
      const plannedSeat = built.plan?.getSeats('first-pass')[seatIndex];
      const samePlanSeat =
        plannedSeat !== undefined &&
        committed.seat.id === plannedSeat.id &&
        committed.seat.model === plannedSeat.model &&
        committed.seat.tool === plannedSeat.tool &&
        committed.seat.variant === plannedSeat.variant &&
        committed.seat.agent === plannedSeat.agent;
      if (!samePlanSeat) {
        return {
          outcome: 'rejected',
          reason:
            'seat commit returned a malformed selected answer: the seat must be the frozen plan entry at seatIndex ' +
            String(seatIndex),
        };
      }
      const seatTool = parseSeatTool(committed.seat.tool);
      if (seatTool === undefined) {
        return { outcome: 'rejected', reason: 'committed first-pass seat declares no runner tool' };
      }
      const instructed = instructedProse(built.authored.brief.proseMarkdown, seatTool, this.deps);
      if ('reason' in instructed) {
        return { outcome: 'rejected', reason: instructed.reason };
      }
      frozenProse = instructed.proseMarkdown;
      const committedAssignment = {
        model: committed.seat.model,
        variant: committed.seat.variant ?? 'default',
        fallbackModel: built.request.modelAssignment?.fallbackModel || committed.seat.model,
        seatTool,
        ...(committed.seat.agent !== undefined ? { agent: committed.seat.agent } : {}),
      };
      const seatSelection: AttemptSeatSelectionRecord = {
        ...seatSelectionRecord('first-pass', committed.seatIndex, committed.seat),
        ticket: committed.ticket,
        availableCount: committed.availableCount,
      };
      manifestJson = JSON.stringify(
        { ...built.manifestObject, ...instructed.manifestFields, modelAssignment: committedAssignment, seatSelection },
        null,
        2,
      );
      const compute = this.deps.computeDigest ?? simpleDeterministicHexDigest;
      briefDigest = compute(frozenProse + '\n' + manifestJson);
    }

    const placed = await this.deps.artifactPort.placeFrozenBrief({
      attemptId: built.attemptId,
      worktreePath: built.worktreePath,
      proseMarkdown: frozenProse,
      manifestJson,
      ...(built.request.recordedHost !== undefined ? { recordedHost: built.request.recordedHost } : {}),
    });
    if (placed.outcome === 'refused') {
      return { outcome: 'rejected', reason: placed.reason };
    }

    if (this.deps.briefKnowledge) {
      await this.deps.briefKnowledge.recordContextSelection({
        attemptId: built.attemptId,
        selections: built.decisions.map((decision) => ({
          proposalId: decision.proposalId,
          knowledgeEntryId: decision.knowledgeEntryId,
          version: decision.version,
          accepted: decision.accepted,
          decisionBecause: decision.decisionBecause,
        })),
      });
    }

    return {
      outcome: 'prepared',
      prepared: {
        attemptId: built.attemptId,
        briefDigest,
        prosePath: placed.prosePath,
        manifestPath: placed.manifestPath,
        selectedKnowledgeVersions: built.selectedKnowledgeVersions,
        ...(built.fixRoundLimit === undefined ? {} : { fixRoundLimit: built.fixRoundLimit }),
      },
    };
  }

  async previewBriefPackage(
    request: PrepareBriefPackageUseCaseRequest,
  ): Promise<PreviewBriefPackageResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: PrepareBriefPackageUseCase');
    }

    // CO28b: a runtime request that is not a plain object (null, primitive,
    // array or hostile record) is refused, never thrown on. The plain-record
    // check itself can invoke a hostile Proxy's prototype trap, so it is
    // guarded as well as the ordinary shape check.
    try {
      if (!isPlainRecordObject(request)) {
        return { outcome: 'rejected', reason: 'Brief request must be a plain object' };
      }
    } catch {
      return { outcome: 'rejected', reason: 'Brief request could not be read safely' };
    }

    // Preview rejections never echo artifact or offending paths: the preview
    // result must contain no path, so build maps path-bearing rejections to
    // fixed reasons when forPreview is set.
    let built;
    try {
      built = await this.build(request, this.deps, true);
    } catch {
      return { outcome: 'rejected', reason: 'Brief request could not be read safely' };
    }
    if ('reason' in built) {
      return {
        outcome: 'rejected',
        reason: redactRequestPaths(built.reason, request, this.deps),
        ...(built.reasonClass !== undefined ? { reasonClass: built.reasonClass } : {}),
      };
    }

    const compute = this.deps.computeDigest ?? simpleDeterministicHexDigest;
    const commands = built.acceptanceSpec.getCommands();
    const commandDigests = commands.map((command) => compute(JSON.stringify(command.argv)));
    const preview: BriefPackagePreview = {
      attemptId: built.attemptId,
      briefDigest: built.briefDigest,
      modelAssignment: {
        model: built.request.modelAssignment?.model ?? '',
        variant: built.request.modelAssignment?.variant ?? 'default',
        seatTool: built.request.modelAssignment?.seatTool ?? 'opencode',
      },
      seatPlan: built.plan?.toJSON() ?? null,
      acceptance: {
        commitRequired: built.acceptanceSpec.getCommitRequired(),
        diffCheck: built.acceptanceSpec.getDiffCheck(),
        commandCount: commands.length,
        commandDigests,
      },
      prNotesPresent: built.request.prNotes !== undefined,
      selectedKnowledgeVersions: built.selectedKnowledgeVersions,
    };
    return { outcome: 'previewed', preview };
  }

  async execute(input?: unknown): Promise<PrepareBriefPackageResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: PrepareBriefPackageUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a rejection.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: PrepareBriefPackageUseCase');
    }
    return this.prepareBriefPackage(input as PrepareBriefPackageUseCaseRequest);
  }
}
