// @generated adapter — implemented for step 4 (fail-closed forge evidence).
/**
 * ForgeEvidenceAdapter implements ForgeEvidencePort. It resolves the
 * candidate head to exactly one open pull request of the configured
 * owner/repo, then reads that pull request's CI buckets and unresolved
 * review threads through `gh`. Anything it cannot read fails closed: the CI
 * state is `unknown` and the thread count is `null`, never a pass and never
 * a zero.
 */

import { types } from 'node:util';

import type { OwnDataRead } from '../../application/ports/in/InspectHeadCiStatePort.in-port.js';
import type { EvidenceResultValue } from '../../domain/value-objects/EvidenceResult.vo.js';
import {
  UNREADABLE_REQUIRED_CONTEXTS,
  type AttestationCiRule,
  type ForgeCheckStatus,
  type ForgeEvidencePort,
  type ReadForgeCheckStatusRequest,
  type RequiredContextsStatus,
} from '../../application/ports/out/ForgeEvidencePort.out-port.js';

export interface GhCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr?: string;
}

export interface ForgeEvidenceOptions {
  /** Repository owner that owns the candidate head's pull request. */
  readonly owner?: string;
  /** Repository name that owns the candidate head's pull request. */
  readonly repo?: string;
  /** Test/seam transport for `gh pr checks` and `gh api`. */
  readonly runGh?: (args: readonly string[]) => Promise<GhCommandResult>;
  /** Static per-head status, used when no forge transport is configured. */
  readonly statuses?: Readonly<Record<string, ForgeCheckStatus>>;
}

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;
const OWNER_OR_REPO_PATTERN = /^[A-Za-z0-9_.-]+$/;
const UNRESOLVED_THREADS_QUERY =
  'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){totalCount nodes{isResolved}}}}}';

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

const MAX_REQUIRED_CONTEXTS = 16;
const MAX_CONTEXT_LENGTH = 64;
const MAX_NON_REQUIRED_REPORTED = 64;
const MAX_MUST_PASS_APPS = 16;
const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/;
/** A forge answer larger than this is never parsed. */
const MAX_FORGE_ANSWER_BYTES = 1024 * 1024;
/** The check run statuses of a run that has not ended. */
const RUNNING_RUN_STATUSES: ReadonlySet<string> = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
/** A rule that names one of these as a check or an app is refused. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

type RequiredContexts =
  | { readonly status: 'known'; readonly contexts: ReadonlySet<string> }
  | { readonly status: Exclude<RequiredContextsStatus, 'known'>; readonly contexts: null };

/** One own property read for what it is, never running a getter or a Proxy trap (the use case's `ReadOwnData`). */
export function readOwnDataProperty(source: object, key: string): OwnDataRead {
  if (types.isProxy(source)) {
    return { kind: 'accessor' };
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) {
    return { kind: 'absent' };
  }
  return 'value' in descriptor ? { kind: 'data', value: descriptor.value } : { kind: 'accessor' };
}

function dataValue(source: object, key: string): { readonly ok: boolean; readonly value?: unknown } {
  const read = readOwnDataProperty(source, key);
  return read.kind === 'data' ? { ok: true, value: read.value } : { ok: false };
}

function validContextName(value: unknown, seen: ReadonlySet<string>): value is string {
  return (
    typeof value === 'string' &&
    value.trim() === value &&
    value !== '' &&
    value.length <= MAX_CONTEXT_LENGTH &&
    !seen.has(value)
  );
}

/** Mirrors the merge policy's reader: empty or malformed is refused, never "nothing required". */
function validateRequiredContexts(raw: unknown): RequiredContexts {
  if (raw === undefined) {
    return { status: 'absent', contexts: null };
  }
  if (raw === UNREADABLE_REQUIRED_CONTEXTS) {
    return { status: 'unreadable', contexts: null };
  }
  try {
    if (!Array.isArray(raw) || types.isProxy(raw) || raw.length > MAX_REQUIRED_CONTEXTS) {
      return { status: 'malformed', contexts: null };
    }
    if (raw.length === 0) {
      return { status: 'empty', contexts: null };
    }
    const names = new Set<string>();
    for (let index = 0; index < raw.length; index += 1) {
      const entry = dataValue(raw, String(index));
      if (!entry.ok || !validContextName(entry.value, names)) {
        return { status: 'malformed', contexts: null };
      }
      names.add(entry.value);
    }
    return { status: 'known', contexts: names };
  } catch {
    return { status: 'unreadable', contexts: null };
  }
}

interface CiClassification {
  readonly ciState: EvidenceResultValue;
  readonly nonRequiredFailingChecks?: readonly string[];
  readonly requiredContextsStatus?: RequiredContextsStatus;
}

type CheckVerdict = 'ok' | 'pending' | 'failing' | 'unknown';

function verdictOfBucket(bucket: unknown): CheckVerdict {
  if (bucket === 'pass' || bucket === 'skipping') {
    return 'ok';
  }
  if (bucket === 'pending') {
    return 'pending';
  }
  return bucket === 'fail' || bucket === 'cancel' ? 'failing' : 'unknown';
}

/** One `gh pr checks` entry: its name (null when missing or blank) and bucket; null for anything not a plain object. */
function readCheckEntry(entry: unknown): { readonly name: string | null; readonly bucket: unknown } | null {
  if (entry === null || typeof entry !== 'object' || types.isProxy(entry)) {
    return null;
  }
  const rawName = dataValue(entry, 'name').value;
  return {
    name: typeof rawName === 'string' && rawName.trim() !== '' ? rawName : null,
    bucket: dataValue(entry, 'bucket').value,
  };
}

function classification(
  ciState: EvidenceResultValue,
  nonRequired: readonly string[],
  status: RequiredContextsStatus,
): CiClassification {
  return {
    ciState,
    ...(nonRequired.length === 0 ? {} : { nonRequiredFailingChecks: Object.freeze([...nonRequired]) }),
    requiredContextsStatus: status,
  };
}

interface CheckTally {
  readonly observed: Set<string>;
  readonly nonRequired: string[];
  pending: boolean;
  failed: boolean;
  unknown: boolean;
}

function tallyCheck(tally: CheckTally, raw: unknown, requiredSet: ReadonlySet<string> | null): void {
  const entry = readCheckEntry(raw);
  if (entry === null) {
    tally.unknown = true;
    return;
  }
  if (entry.name !== null) {
    tally.observed.add(entry.name);
  }
  const verdict = verdictOfBucket(entry.bucket);
  const blocking = requiredSet === null || entry.name === null || requiredSet.has(entry.name);
  if (verdict === 'failing' && blocking) {
    tally.failed = true;
  } else if (verdict === 'failing') {
    noteNonRequired(tally.nonRequired, entry.name);
  } else if (verdict === 'pending') {
    tally.pending = true;
  } else if (verdict === 'unknown') {
    tally.unknown = true;
  }
}

function noteNonRequired(names: string[], name: string | null): void {
  if (name !== null && !names.includes(name) && names.length < MAX_NON_REQUIRED_REPORTED) {
    names.push(name.slice(0, MAX_CONTEXT_LENGTH));
  }
}

/**
 * `gh pr checks --json name,bucket` buckets to the evidence enum; an empty check list is `unknown` because
 * no checks is not a pass. Unless the required names are `known`, every failing check blocks (fail closed).
 * Precedence is deliberate and conservative: a blocking failure answers `fail` even when another check
 * carries an unrecognised bucket (which alone answers `unknown`); `unknown` outranks `pending` and `pass`;
 * a required check missing from the list is `unknown`.
 */
function ciStateFromBuckets(parsed: unknown, required: RequiredContexts): CiClassification {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ciState: 'unknown' };
  }
  const requiredSet = required.contexts;
  const tally: CheckTally = { observed: new Set(), nonRequired: [], pending: false, failed: false, unknown: false };
  for (const raw of parsed) {
    tallyCheck(tally, raw, requiredSet);
  }
  if (tally.failed) {
    return classification('fail', tally.nonRequired, required.status);
  }
  const missingRequired = requiredSet !== null && [...requiredSet].some((name) => !tally.observed.has(name));
  if (tally.unknown || missingRequired) {
    return classification('unknown', tally.nonRequired, required.status);
  }
  return classification(tally.pending ? 'pending' : 'pass', tally.nonRequired, required.status);
}

/** The value of one own data property of a plain object; anything else (an accessor included) is not ok. */
function plainField(source: unknown, key: string): { readonly ok: boolean; readonly value?: unknown } {
  if (source === null || typeof source !== 'object' || Array.isArray(source) || types.isProxy(source)) {
    return { ok: false };
  }
  const read = readOwnDataProperty(source, key);
  if (read.kind === 'accessor') {
    return { ok: false };
  }
  return { ok: true, value: read.kind === 'data' ? read.value : undefined };
}

/** A validated copy of the status to ignore; null for anything unusable. */
function readIgnoredStatus(
  raw: unknown,
  mustPass: ReadonlySet<string>,
): NonNullable<AttestationCiRule['ignorePendingStatus']> | null {
  const context = plainField(raw, 'context').value;
  const posterLogin = plainField(raw, 'posterLogin').value;
  return validContextName(context, mustPass) && typeof posterLogin === 'string' && posterLogin !== ''
    ? { context, posterLogin }
    : null;
}

type NamedApps = NonNullable<AttestationCiRule['mustPassApps']>;

/** A validated copy of one app-named check; null for anything unusable, a name in `seen` included. */
function readNamedApp(
  raw: unknown,
  mustPass: ReadonlySet<string>,
  seen: ReadonlySet<string>,
): NamedApps[number] | null {
  const context = plainField(raw, 'context').value;
  const appSlug = plainField(raw, 'appSlug').value;
  if (typeof context !== 'string' || !mustPass.has(context) || seen.has(context)) {
    return null;
  }
  if (typeof appSlug !== 'string' || !APP_SLUG_PATTERN.test(appSlug)) {
    return null;
  }
  return RESERVED_NAMES.has(context) || RESERVED_NAMES.has(appSlug) ? null : { context, appSlug };
}

/**
 * A validated copy of the app-named checks, undefined when the field is absent and null when it is present
 * but unusable. An empty list is unusable: a rule that means to name an app and names none is not loosened.
 * May throw on a revoked Proxy; the caller reads that as unusable.
 */
function readMustPassApps(raw: unknown, mustPass: ReadonlySet<string>): NamedApps | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || types.isProxy(raw) || raw.length === 0 || raw.length > MAX_MUST_PASS_APPS) {
    return null;
  }
  const entries: NamedApps[number][] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const entry = readNamedApp(dataValue(raw, String(index)).value, mustPass, seen);
    if (entry === null) {
      return null;
    }
    seen.add(entry.context);
    entries.push(entry);
  }
  return entries;
}

/**
 * The request's attestation rule, read once into a plain copy: undefined when the request has none, null
 * when it has one that cannot be read or is malformed. Never throws and never runs a getter.
 */
function readAttestationRule(request: unknown): AttestationCiRule | null | undefined {
  try {
    const field = plainField(request, 'attestation');
    if (!field.ok) {
      return null;
    }
    if (field.value === undefined) {
      return undefined;
    }
    const names = validateRequiredContexts(plainField(field.value, 'mustPass').value);
    const ignored = plainField(field.value, 'ignorePendingStatus');
    const apps = plainField(field.value, 'mustPassApps');
    if (names.status !== 'known' || !ignored.ok || !apps.ok) {
      return null;
    }
    const mustPass = [...names.contexts];
    const mustPassApps = readMustPassApps(apps.value, names.contexts);
    if (mustPassApps === null) {
      return null;
    }
    if (ignored.value === undefined) {
      return { mustPass, ...(mustPassApps === undefined ? {} : { mustPassApps }) };
    }
    const ignorePendingStatus = readIgnoredStatus(ignored.value, names.contexts);
    if (ignorePendingStatus === null) {
      return null;
    }
    return {
      mustPass,
      ignorePendingStatus,
      ...(mustPassApps === undefined ? {} : { mustPassApps }),
    };
  } catch {
    return null;
  }
}

/** A green or running answer is `unknown` unless every `mustPass` check is listed and passed. */
function requirePassed(classified: CiClassification, parsed: unknown, mustPass: readonly string[]): CiClassification {
  if (classified.ciState !== 'pass' && classified.ciState !== 'pending') {
    return classified;
  }
  const entries = Array.isArray(parsed) ? parsed.map(readCheckEntry) : [];
  const passed = mustPass.every((name) => {
    const named = entries.filter((entry) => entry?.name === name);
    return named.length > 0 && named.every((entry) => entry?.bucket === 'pass');
  });
  return passed ? classified : { ...classified, ciState: 'unknown' };
}

/** One named field of a parsed forge answer, read only when it is an own data property. */
function answerField(source: unknown, key: string): { readonly ok: boolean; readonly value?: unknown } {
  return source === null || typeof source !== 'object' || Array.isArray(source)
    ? { ok: false }
    : dataValue(source, key);
}

/** What the forge shows for the app-named checks: all passed, one still runs, or anything else. */
type AppProof = 'passed' | 'running' | 'unproven';

/** One check run of the asked name: only a run of this app at this head counts, and only a success passes. */
function proofOfRun(run: unknown, { context, appSlug }: NamedApps[number], headSha: string): AppProof {
  const isAskedRun =
    answerField(run, 'name').value === context &&
    answerField(run, 'head_sha').value === headSha &&
    answerField(answerField(run, 'app').value, 'slug').value === appSlug;
  if (!isAskedRun) {
    return 'unproven';
  }
  const status = answerField(run, 'status').value;
  const conclusion = answerField(run, 'conclusion').value;
  if (status === 'completed') {
    return conclusion === 'success' ? 'passed' : 'unproven';
  }
  return typeof status === 'string' && RUNNING_RUN_STATUSES.has(status) && conclusion === null
    ? 'running'
    : 'unproven';
}

/** All proofs as one: a single unproven one outranks a running one, which outranks a passed one. */
function weakestProof(proofs: readonly AppProof[]): AppProof {
  if (proofs.length === 0 || proofs.includes('unproven')) {
    return 'unproven';
  }
  return proofs.includes('running') ? 'running' : 'passed';
}

/** The proof of one complete check-runs answer; an empty, truncated or malformed one is unproven. */
function proofOfRuns(payload: unknown, named: NamedApps[number], headSha: string): AppProof {
  const runs = answerField(payload, 'check_runs').value;
  if (!Array.isArray(runs) || answerField(payload, 'total_count').value !== runs.length) {
    return 'unproven';
  }
  return weakestProof(runs.map((run) => proofOfRun(run, named, headSha)));
}

/** Whether every statuses entry is well formed and none carries one of the app-named check names. */
function statusesHoldNoNamedContext(payload: unknown, contexts: ReadonlySet<string>): boolean {
  if (!Array.isArray(payload) || payload.length >= 100) {
    return false;
  }
  return payload.every((entry) => {
    const context = answerField(entry, 'context');
    return context.ok && typeof context.value === 'string' && !contexts.has(context.value);
  });
}

/** The parsed JSON of one read-only forge answer, or null when the call was refused, oversized or unparsable. */
async function readForgeAnswer(
  runGh: NonNullable<ForgeEvidenceOptions['runGh']>,
  path: string,
): Promise<unknown> {
  const answer = await runGh(['api', path]);
  if (answer.exitCode !== 0 || Buffer.byteLength(answer.stdout, 'utf8') > MAX_FORGE_ANSWER_BYTES) {
    return null;
  }
  return parseJson(answer.stdout);
}

/**
 * The forge proof for app-named checks: every run of every asked name is the named app's, and no commit
 * status carries the name. Any doubt is `unproven`; `running` needs the same proof with a run not ended yet.
 */
async function proveAppChecks(
  runGh: NonNullable<ForgeEvidenceOptions['runGh']>,
  commitPath: string,
  headSha: string,
  apps: NamedApps,
): Promise<AppProof> {
  const proofs: AppProof[] = [];
  for (const named of apps) {
    const runs = await readForgeAnswer(
      runGh,
      `${commitPath}/check-runs?check_name=${encodeURIComponent(named.context)}&filter=latest&per_page=100`,
    );
    const proof = proofOfRuns(runs, named, headSha);
    if (proof === 'unproven') {
      return proof;
    }
    proofs.push(proof);
  }
  const statuses = await readForgeAnswer(runGh, `${commitPath}/statuses?per_page=100`);
  return statusesHoldNoNamedContext(statuses, new Set(apps.map((entry) => entry.context)))
    ? weakestProof(proofs)
    : 'unproven';
}

/** The answer after the app proof: it only ever narrows, a pass to a wait and either of them to `unknown`. */
function narrowedBy(proof: AppProof, classified: CiClassification): CiClassification {
  if (proof === 'passed') {
    return classified;
  }
  return { ...classified, ciState: proof === 'running' ? 'pending' : 'unknown' };
}

/** True only when the payload shows no check run at all under the asked name. */
function hasNoCheckRun(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && (payload as { total_count?: unknown }).total_count === 0;
}

/** The newest commit status of this context (the API lists newest first) is pending and by this login. */
function isOwnPendingStatus(payload: unknown, context: string, posterLogin: string): boolean {
  if (!Array.isArray(payload)) {
    return false;
  }
  const latest = payload.find((item) => (item as { context?: unknown } | null)?.context === context) as
    | { state?: unknown; creator?: { login?: unknown } | null }
    | undefined;
  return latest?.state === 'pending' && latest.creator?.login === posterLogin;
}

/**
 * The single open pull request whose head is exactly this sha, as an integer
 * PR number. Zero matches, several matches and anything unreadable are null.
 */
function openPullRequestNumberForHead(payload: unknown, sha: string): number | null {
  if (!Array.isArray(payload)) {
    return null;
  }
  const matching = payload.filter((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      return false;
    }
    const record = entry as { state?: unknown; head?: { sha?: unknown } };
    return record.state === 'open' && record.head?.sha === sha;
  });
  if (matching.length !== 1) {
    return null;
  }
  const number = (matching[0] as { number?: unknown }).number;
  return typeof number === 'number' && Number.isInteger(number) ? number : null;
}

/**
 * The head of the pull request with this number in the same payload shape as
 * the open-pull lookup. Unlike that lookup, it does not require the head to
 * equal the requested sha, so a moved head is observed rather than treated as
 * no match. Anything unreadable is null.
 */
function pullHeadForNumber(payload: unknown, number: number): string | null {
  if (!Array.isArray(payload)) {
    return null;
  }
  const entry = payload.find((item) => {
    if (typeof item !== 'object' || item === null) {
      return false;
    }
    return (item as { number?: unknown }).number === number;
  });
  if (typeof entry !== 'object' || entry === null) {
    return null;
  }
  const sha = (entry as { head?: { sha?: unknown } }).head?.sha;
  return typeof sha === 'string' && HEAD_SHA_PATTERN.test(sha) ? sha : null;
}

/** Unresolved review threads from the GraphQL payload; unreadable is null. */
function unresolvedThreadCountFrom(payload: unknown): number | null {
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const data = (payload as { data?: { repository?: unknown } }).data;
  const repository = data?.repository;
  const pullRequest = (repository as { pullRequest?: unknown } | undefined)?.pullRequest;
  const reviewThreads = (pullRequest as { reviewThreads?: unknown } | undefined)?.reviewThreads;
  const totalCount = (reviewThreads as { totalCount?: unknown } | undefined)?.totalCount;
  const nodes = (reviewThreads as { nodes?: unknown } | undefined)?.nodes;
  if (typeof totalCount !== 'number' || !Array.isArray(nodes)) {
    return null;
  }
  // More threads than one page holds was never completely read.
  if (totalCount > 100) {
    return null;
  }
  return nodes.filter((node) => (node as { isResolved?: unknown }).isResolved !== true).length;
}

export class ForgeEvidenceAdapter implements ForgeEvidencePort {
  constructor(private readonly options: ForgeEvidenceOptions = {}) {}

  /** The checks' answer, narrowed by the attestation rule when the caller gave one. */
  private async classifyChecks(
    runGh: NonNullable<ForgeEvidenceOptions['runGh']>,
    commitPath: string,
    headSha: string,
    parsed: unknown,
    required: RequiredContexts,
    rule: AttestationCiRule | null | undefined,
  ): Promise<CiClassification> {
    if (rule === undefined) {
      return ciStateFromBuckets(parsed, required);
    }
    if (rule === null) {
      return { ciState: 'unknown' };
    }
    const counted = await this.withoutOwnPendingStatus(runGh, commitPath, parsed, rule.ignorePendingStatus);
    const classified = requirePassed(ciStateFromBuckets(counted, required), counted, rule.mustPass);
    if (
      rule.mustPassApps === undefined ||
      (classified.ciState !== 'pass' && classified.ciState !== 'pending')
    ) {
      return classified;
    }
    return narrowedBy(await proveAppChecks(runGh, commitPath, headSha, rule.mustPassApps), classified);
  }

  /**
   * The check list without the ignored status, only when that entry is proven to be a pending commit
   * status from the named poster; any doubt returns the list unchanged, so the entry stays pending.
   */
  private async withoutOwnPendingStatus(
    runGh: NonNullable<ForgeEvidenceOptions['runGh']>,
    commitPath: string,
    parsed: unknown,
    ignore: AttestationCiRule['ignorePendingStatus'],
  ): Promise<unknown> {
    if (ignore === undefined || !Array.isArray(parsed)) {
      return parsed;
    }
    const named = parsed.filter((raw) => readCheckEntry(raw)?.name === ignore.context);
    if (named.length !== 1 || readCheckEntry(named[0])?.bucket !== 'pending') {
      return parsed;
    }
    const runs = await runGh(['api', `${commitPath}/check-runs?check_name=${encodeURIComponent(ignore.context)}&filter=all`]);
    if (runs.exitCode !== 0 || !hasNoCheckRun(parseJson(runs.stdout))) {
      return parsed;
    }
    const statuses = await runGh(['api', `${commitPath}/statuses?per_page=100`]);
    if (statuses.exitCode !== 0 || !isOwnPendingStatus(parseJson(statuses.stdout), ignore.context, ignore.posterLogin)) {
      return parsed;
    }
    return parsed.filter((raw) => raw !== named[0]);
  }

  /**
   * Read-only forge inspection. The adapter never opens, merges or mutates a
   * pull request, and an unreadable forge state is `unknown` with a `null`
   * thread count rather than a pass.
   */
  async readForgeCheckStatus(request: ReadForgeCheckStatusRequest): Promise<ForgeCheckStatus> {
    const candidateHeadSha = request.candidateHeadSha;
    const attestation = readAttestationRule(request);
    let requiredContexts: RequiredContexts;
    try {
      const read = readOwnDataProperty(request, 'requiredContexts');
      requiredContexts = validateRequiredContexts(
        read.kind === 'data' ? read.value : read.kind === 'accessor' ? UNREADABLE_REQUIRED_CONTEXTS : undefined,
      );
    } catch {
      requiredContexts = { status: 'unreadable', contexts: null };
    }
    const unreadable = (): ForgeCheckStatus => ({
      candidateHeadSha,
      ciState: 'unknown',
      unresolvedThreadCount: null,
      observedHeadSha: null,
    });

    if (!HEAD_SHA_PATTERN.test(candidateHeadSha)) {
      return unreadable();
    }

    const staticStatus = this.options.statuses?.[candidateHeadSha];
    if (staticStatus !== undefined) {
      if (attestation === null) {
        return unreadable();
      }
      // A static status names no app, so its pass is no proof; a static wait or failure passes nothing.
      if (attestation?.mustPassApps === undefined || staticStatus.ciState !== 'pass') {
        return staticStatus;
      }
    }

    const runGh = this.options.runGh;
    if (runGh === undefined) {
      return unreadable();
    }

    const { owner, repo } = this.options;
    if (
      owner === undefined ||
      repo === undefined ||
      !OWNER_OR_REPO_PATTERN.test(owner) ||
      !OWNER_OR_REPO_PATTERN.test(repo)
    ) {
      return unreadable();
    }

    try {
      // Step A: the head must resolve to exactly one open pull request.
      const pulls = await runGh([
        'api',
        `repos/${owner}/${repo}/commits/${candidateHeadSha}/pulls`,
      ]);
      if (pulls.exitCode !== 0) {
        return unreadable();
      }
      const pullRequestNumber = openPullRequestNumberForHead(
        parseJson(pulls.stdout),
        candidateHeadSha,
      );
      if (pullRequestNumber === null) {
        return unreadable();
      }

      // Step B: CI buckets for that pull request; gh exits 8 while checks run.
      const checks = await runGh([
        'pr',
        'checks',
        String(pullRequestNumber),
        '-R',
        `${owner}/${repo}`,
        '--json',
        'name,bucket',
      ]);
      const classified: CiClassification =
        checks.exitCode === 0 || checks.exitCode === 8
          ? await this.classifyChecks(runGh, `repos/${owner}/${repo}/commits/${candidateHeadSha}`, candidateHeadSha, parseJson(checks.stdout), requiredContexts, attestation)
          : { ciState: 'unknown' };
      const { ciState } = classified;

      // Step B': re-read the PR's head with the same lookup used to find it.
      // A head that moved between this read and the checks read is observed as
      // different, so the CI state is never assumed to belong to the requested
      // head. An unreadable re-read is null, failing closed.
      const pullsAfterChecks = await runGh([
        'api',
        `repos/${owner}/${repo}/commits/${candidateHeadSha}/pulls`,
      ]);
      const observedHeadSha =
        pullsAfterChecks.exitCode === 0
          ? pullHeadForNumber(parseJson(pullsAfterChecks.stdout), pullRequestNumber)
          : null;

      // Step C: unresolved review threads on that pull request.
      const threads = await runGh([
        'api',
        'graphql',
        '-f',
        `query=${UNRESOLVED_THREADS_QUERY}`,
        '-F',
        `owner=${owner}`,
        '-F',
        `repo=${repo}`,
        '-F',
        `number=${pullRequestNumber}`,
      ]);
      const unresolvedThreadCount =
        threads.exitCode === 0 ? unresolvedThreadCountFrom(parseJson(threads.stdout)) : null;

      return {
        candidateHeadSha,
        ciState,
        unresolvedThreadCount,
        observedHeadSha,
        ...(classified.nonRequiredFailingChecks === undefined
          ? {}
          : { nonRequiredFailingChecks: classified.nonRequiredFailingChecks }),
        ...(classified.requiredContextsStatus === undefined
          ? {}
          : { requiredContextsStatus: classified.requiredContextsStatus }),
      };
    } catch {
      // A rejecting transport is an unreadable forge, never a thrown error.
      return unreadable();
    }
  }
}
