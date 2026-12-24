/**
 * The checks of the workspace adapter's requests: pure functions over the
 * caller's values that run no command.
 */

import {
  type IsStrictDescendantRequest,
  type RemoveUntrackedFilesRequest,
  type RefreshFromMainRequest,
} from '../../application/ports/out/WorkspacePort.out-port.js';
import { LANE_DIFF_SECRET_PATTERNS, containsSecretShape } from '@fleet/shared';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import type {
  InspectWorktreeForRemovalRequest,
  PrepareLaneWorktreeRequest,
  RemoveLaneWorktreeRequest,
  RemoveWorktreeManifestCheck,
  RemoveWorktreeRequest,
} from '../../application/ports/out/WorkspacePort.out-port.js';
import { runnerHasHostName } from '../../domain/execution-records.js';
import { SEALED_MANIFEST_PATH_PATTERN } from '../../domain/artifact-manifest.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';

/**
 * The worktree-root check alone: returns a reason string when `worktreePath`
 * is not an absolute path that is not the filesystem root, and null when the
 * containment prefix is sound. Callers that never derive a file target from
 * the worktree (for example brief placement, which joins only fixed `.lane`
 * names) use this instead of the full resolution.
 */
export function worktreeRootRefusal(worktreePath: string): string | null {
  const trimmed = worktreePath.replace(/\/+$/, '');
  if (trimmed === '' || !worktreePath.startsWith('/')) {
    return 'worktree path must be an absolute path that is not the filesystem root';
  }
  return null;
}

/**
 * K7-5a: the branch a lane run's worktree is created on — 'fleet/' + runId,
 * where the run id is 'run-' + a 25-character ULID (Crockford alphabet,
 * first character 0–7).
 */
const LANE_RUN_BRANCH_PATTERN = /^fleet\/run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** K7-5a: the branch a lane run's worktree is created on, allowing -c1 or -c2 sibling candidates. */
const LANE_RUN_PREPARE_BRANCH_PATTERN = /^fleet\/run-[0-7][0-9A-HJKMNP-TV-Z]{25}(?:-c[1-2])?$/;

/** K7-5a: the work order's base commit, 40 lowercase hex. */
export const BASE_COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/**
 * K7-5a validation: whether `value` is an absolute, normalised path — no
 * `..` or `.` segments, no doubled or trailing slash, no NUL, not the
 * filesystem root. Fixed refusal reasons only; the path is never echoed.
 */
export function isAbsoluteNormalisedPath(value: string): boolean {
  if (typeof value !== 'string' || !value.startsWith('/') || value === '/' || value.includes('\0')) {
    return false;
  }
  if (value.includes('//') || value.endsWith('/')) {
    return false;
  }
  return value
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * K7-5a validation of one `prepareLaneWorktree` request, before any command
 * runs: both paths absolute and normalised, the worktree path outside the
 * clone, the branch a lane-run branch and the base a 40-hex commit.
 */
export function prepareLaneWorktreeRequestIsValid(request: PrepareLaneWorktreeRequest): boolean {
  const { clonePath, worktreePath, branch, baseCommit } = request;
  if (!isAbsoluteNormalisedPath(clonePath) || !isAbsoluteNormalisedPath(worktreePath)) {
    return false;
  }
  if (worktreePath === clonePath || worktreePath.startsWith(`${clonePath}/`)) {
    return false;
  }
  return LANE_RUN_PREPARE_BRANCH_PATTERN.test(branch) && BASE_COMMIT_PATTERN.test(baseCommit);
}

/**
 * EX-2a validation of one `removeLaneWorktree` request, before any command
 * runs: the recorded host is named, all three paths are absolute and
 * normalised, the worktree path sits directly under the worktree root, it is
 * neither equal to nor inside the clone, and the branch is a lane-run
 * branch.
 */
export function removeLaneWorktreeRequestIsValid(request: RemoveLaneWorktreeRequest): boolean {
  const { clonePath, worktreeRoot, worktreePath, branch, recordedHost } = request;
  if (!runnerHasHostName(recordedHost)) {
    return false;
  }
  if (
    !isAbsoluteNormalisedPath(clonePath) ||
    !isAbsoluteNormalisedPath(worktreeRoot) ||
    !isAbsoluteNormalisedPath(worktreePath)
  ) {
    return false;
  }
  if (!worktreePath.startsWith(`${worktreeRoot}/`)) {
    return false;
  }
  if (worktreePath === clonePath || worktreePath.startsWith(`${clonePath}/`)) {
    return false;
  }
  return LANE_RUN_BRANCH_PATTERN.test(branch);
}

/**
 * KW3' (conductor plan §3.10.3) path validation of one `removeWorktree`
 * request, before any command runs: all three paths are absolute and
 * normalised, the worktree path sits strictly under the worktree root, and it
 * is neither equal to nor inside the clone. A path problem is refused as
 * `path-refused`. This is the lexical pre-command check; containment against
 * the resolved physical paths is enforced again in `removeCheckedListedWorktree`
 * after the listed entry is found, so a symlink inside the root pointing at a
 * worktree outside it is still refused.
 */
export function removeWorktreePathRefusal(request: RemoveWorktreeRequest): boolean {
  const { repositoryRoot, worktreeRoot, worktreePath } = request;
  if (
    !isAbsoluteNormalisedPath(repositoryRoot) ||
    !isAbsoluteNormalisedPath(worktreeRoot) ||
    !isAbsoluteNormalisedPath(worktreePath)
  ) {
    return true;
  }
  if (!worktreePath.startsWith(`${worktreeRoot}/`)) {
    return true;
  }
  return worktreePath === repositoryRoot || worktreePath.startsWith(`${repositoryRoot}/`);
}

/**
 * KW3' (conductor plan §3.10.3) non-path validation of one `removeWorktree`
 * request: the recorded host is named, `expectedHead` is a real commit sha
 * (40 or 64 lowercase hex, not all zeros), `expectedBranch` is a non-empty
 * branch that is not `main`, and `expectedLastActivityIso` is either null (no
 * activity was readable under the caller's hold) or an ISO-8601 UTC instant with milliseconds (the form `toISOString` writes). Any
 * other malformed request is refused as `invalid-request`.
 */
/** True when `value` is exactly what `toISOString` writes, so no calendar date was normalised. */
function isCanonicalIsoInstant(value: string): boolean {
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

export function removeWorktreeRequestIsValid(request: RemoveWorktreeRequest): boolean {
  const { expectedHead, expectedBranch, expectedLastActivityIso, recordedHost, repositoryRoot, worktreeRoot, worktreePath } = request;
  if (!runnerHasHostName(recordedHost)) {
    return false;
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedHead) || /^0+$/.test(expectedHead)) {
    return false;
  }
  if (typeof expectedBranch !== 'string' || expectedBranch === '' || expectedBranch === 'main') {
    return false;
  }
  if (
    expectedLastActivityIso !== null &&
    (typeof expectedLastActivityIso !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(expectedLastActivityIso) ||
      !isCanonicalIsoInstant(expectedLastActivityIso))
  ) {
    return false;
  }
  // C2': every input is size-bounded before any command runs.
  if (
    typeof repositoryRoot !== 'string' ||
    repositoryRoot.length > 4096 ||
    typeof worktreeRoot !== 'string' ||
    worktreeRoot.length > 4096 ||
    typeof worktreePath !== 'string' ||
    worktreePath.length > 4096 ||
    expectedBranch.length > 256
  ) {
    return false;
  }
  return true;
}

/**
 * C2': a bounded, path-free approval reference: non-empty, at most 256
 * characters, no `/`, no `\`, no whitespace or control characters, and never
 * a secret-shaped string.
 */
function isValidApprovalReference(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !/[\s\p{C}]/u.test(value) &&
    !containsSecretShape(value) &&
    !LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(value))
  );
}

/**
 * C2': validation of the manifest coordinates one `removeWorktree` request is
 * gated on. `uncollected` is valid as-is; `sealed` must carry a
 * content-addressed manifest path whose embedded digest slice matches the
 * recorded digest; `force-unsealed` must carry a bounded attempt id and a
 * clean approval reference; anything else is `invalid-request`.
 */
export function removeWorktreeManifestIsValid(manifest: unknown): boolean {
  let snap: Partial<Record<keyof RemoveWorktreeManifestCheck, unknown>> & Record<string, unknown>;
  try {
    // Descriptor-safe snapshot: an accessor or a throwing getter reads as invalid.
    const read = snapshotPlainDataRecord(manifest);
    if (read === null) {
      return false;
    }
    snap = read;
  } catch {
    return false;
  }
  const attemptIdOk = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    !value.includes('/') && !value.includes('\0');
  if (snap.kind === 'uncollected') {
    return true;
  }
  if (snap.kind === 'sealed') {
    const match =
      typeof snap.manifestPath === 'string' ? SEALED_MANIFEST_PATH_PATTERN.exec(snap.manifestPath) : null;
    return (
      attemptIdOk(snap.attemptId) &&
      typeof snap.manifestPath === 'string' &&
      match !== null &&
      typeof snap.expectedManifestSha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(snap.expectedManifestSha256) &&
      match[1] === snap.expectedManifestSha256.slice(0, 16)
    );
  }
  if (snap.kind === 'force-unsealed') {
    return attemptIdOk(snap.attemptId) && isValidApprovalReference(snap.approvalReference);
  }
  return false;
}

/**
 * C2': a descriptor-safe snapshot of one `removeWorktree` request. A null, a
 * non-object or a request with a throwing getter reads as null; the caller
 * answers `invalid-request` and never throws.
 */
export function snapshotRemoveWorktreeRequest(request: unknown): RemoveWorktreeRequest | null {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(request);
  } catch {
    return null;
  }
  if (snap === null) {
    return null;
  }
  return snap as unknown as RemoveWorktreeRequest;
}

/**
 * SN1: a descriptor-safe snapshot of one `removeUntrackedFiles` request. A
 * null, a non-object or a request with a throwing getter reads as null; the
 * caller answers `invalid-request` and never throws. `recordedHost` must be
 * absent, null or a plain record.
 */
export function snapshotRemoveUntrackedRequest(request: unknown): RemoveUntrackedFilesRequest | null {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(request);
  } catch {
    return null;
  }
  if (snap === null) {
    return null;
  }
  const host = snap['recordedHost'];
  if (host !== undefined && host !== null && typeof host !== 'object') {
    return null;
  }
  const worktreePath = snap['worktreePath'];
  if (typeof worktreePath !== 'string' || worktreeRootRefusal(worktreePath) !== null) {
    return null;
  }
  return snap as unknown as RemoveUntrackedFilesRequest;
}

/**
 * SN2: a bound, typed git commit SHA: 40 or 64 lowercase hex, never all
 * zeros. Anything else cannot name a commit object.
 */
const COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_SHA_PATTERN.test(value) && !/^0+$/.test(value);
}

/** Sentinel: the recorded host block was not a plain, bounded data record. */
const INVALID_RECORDED_HOST = Symbol('invalid-recorded-host');

const RECORDED_HOST_STRING_KEYS = ['host', 'hostName', 'agent', 'model', 'variant'] as const;
const RECORDED_HOST_MAX_STRING = 512;
const RECORDED_HOST_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'remotePort',
  'useFreeSeats',
  ...RECORDED_HOST_STRING_KEYS,
]);

/** A bounded string or null (or undefined when `allowAbsent`). */
function isBoundedStringOrNull(value: unknown, allowAbsent: boolean): boolean {
  if (value === undefined) {
    return allowAbsent;
  }
  return value === null || (typeof value === 'string' && value.length <= RECORDED_HOST_MAX_STRING);
}

/** Whether the snapshot's non-string fields (`kind`, `remotePort`, `useFreeSeats`) are well formed. */
function hasValidRecordedHostScalars(snap: Record<string, unknown>): boolean {
  const port = snap['remotePort'];
  const portOk = port === undefined || port === null || (typeof port === 'number' && Number.isSafeInteger(port));
  const free = snap['useFreeSeats'];
  const freeOk = free === undefined || typeof free === 'boolean';
  return portOk && freeOk && (snap['kind'] === 'opencode' || snap['kind'] === 'agy');
}

/**
 * SN2: a data-only snapshot of the recorded host block before it reaches the
 * executor resolver. Absent and null pass through; anything else must be a
 * plain object whose own keys are enumerable data properties from the known
 * set (no getter ever runs, `snapshotPlainDataRecord`), with bounded string
 * fields. Cost: `O(K)` own keys plus `O(1)` field checks.
 */
function snapshotRecordedHost(value: unknown): AttemptRunnerRecord | null | undefined | typeof INVALID_RECORDED_HOST {
  if (value === undefined || value === null) {
    return value;
  }
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(value);
  } catch {
    return INVALID_RECORDED_HOST;
  }
  if (snap === null || Object.keys(snap).some((key) => !RECORDED_HOST_KEYS.has(key))) {
    return INVALID_RECORDED_HOST;
  }
  if (!hasValidRecordedHostScalars(snap)) {
    return INVALID_RECORDED_HOST;
  }
  if (!RECORDED_HOST_STRING_KEYS.every((key) => isBoundedStringOrNull(snap[key], true))) {
    return INVALID_RECORDED_HOST;
  }
  return { ...snap } as unknown as AttemptRunnerRecord;
}

/**
 * SN2: a descriptor-safe snapshot of one `isStrictDescendant` request. A
 * null, a non-object, a request with a throwing getter, a non-enumerable or
 * accessor key, or a prototype-polluting key reads as null; the caller
 * answers `invalid-request` and never throws. Cost: `O(K)` own-key count
 * plus `O(1)` field checks.
 */
export function snapshotStrictDescendantRequest(request: unknown): IsStrictDescendantRequest | null {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(request);
  } catch {
    return null;
  }
  if (snap === null) {
    return null;
  }
  if (!isBoundedAbsolutePath(snap['worktreePath'])) {
    return null;
  }
  if (!isCommitSha(snap['ancestorCommit']) || !isCommitSha(snap['descendantCommit'])) {
    return null;
  }
  const host = snapshotRecordedHost(snap['recordedHost']);
  if (host === INVALID_RECORDED_HOST) {
    return null;
  }
  snap['recordedHost'] = host;
  return snap as unknown as IsStrictDescendantRequest;
}

/**
 * A bounded, typed absolute path: a string of at most 4096 characters that is
 * absolute and normalised. Anything else is not a path.
 */
/** The protected roots of a bundle request: a bounded list of absolute paths, or null. */
export function readBundleProtectedRoots(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw) || raw.length > 256) {
    return null;
  }
  const roots: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'string' || !isBoundedAbsolutePath(item)) {
      return null;
    }
    roots.push(item);
  }
  return roots;
}

export function isBoundedAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && isAbsoluteNormalisedPath(value);
}

/**
 * C2': the validated request of one `inspectWorktreeForRemoval`. The request
 * is snapshotted without running any getter, so a null, a primitive or a
 * throwing getter reads as null (the caller answers `invalid-request`). The
 * ref is bounded and can never read as an option (`--upload-pack=...`).
 */
export function snapshotInspectRequest(request: unknown): InspectWorktreeForRemovalRequest | null {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(request);
  } catch {
    return null;
  }
  if (snap === null) {
    return null;
  }
  const { repositoryRoot, worktreePath, defaultRef } = snap;
  if (!isBoundedAbsolutePath(repositoryRoot) || !isBoundedAbsolutePath(worktreePath)) {
    return null;
  }
  if (
    typeof defaultRef !== 'string' ||
    defaultRef.length === 0 ||
    defaultRef.length > 256 ||
    defaultRef.startsWith('-') ||
    /\s/.test(defaultRef) ||
    defaultRef.includes('\0')
  ) {
    return null;
  }
  return snap as unknown as InspectWorktreeForRemovalRequest;
}

/**
 * BASE1b: a descriptor-safe snapshot of one `refreshFromMain` request. A null,
 * a non-object, a throwing getter, a relative or root worktree path, or a
 * commit that is not 40 lowercase hex reads as null; the caller answers
 * `invalid-request` before any command runs.
 */
export function snapshotRefreshFromMainRequest(request: unknown): RefreshFromMainRequest | null {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(request);
  } catch {
    return null;
  }
  if (snap === null) {
    return null;
  }
  const { worktreePath, oldBaseCommit, headCommit, recordedHost, refreshedHeadCommit } = snap;
  if (typeof worktreePath !== 'string' || !isBoundedAbsolutePath(worktreePath)) {
    return null;
  }
  if (typeof oldBaseCommit !== 'string' || !BASE_COMMIT_PATTERN.test(oldBaseCommit)) {
    return null;
  }
  if (headCommit !== undefined && (typeof headCommit !== 'string' || !BASE_COMMIT_PATTERN.test(headCommit))) {
    return null;
  }
  if (refreshedHeadCommit !== undefined && (typeof refreshedHeadCommit !== 'string' || !BASE_COMMIT_PATTERN.test(refreshedHeadCommit))) {
    return null;
  }
  if (recordedHost !== undefined && recordedHost !== null && typeof recordedHost !== 'object') {
    return null;
  }
  return snap as unknown as RefreshFromMainRequest;
}
