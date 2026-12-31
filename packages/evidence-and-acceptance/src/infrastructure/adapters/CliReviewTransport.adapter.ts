/**
 * Single-turn CLI review transport (grok, agy).
 *
 * Runs on the machine running fleet-v2, so the change under review is
 * embedded in the prompt and wrapped as untrusted, never read from disk.
 * The argv is fixed (its source is named below); read-only is proven
 * structurally: the fixed plan-mode argv writes nothing, the scratch working
 * directory is empty and stays empty, and the worktree head and status are
 * unchanged before and after. A plain-text CLI gives no tool-event stream, so
 * there is no other read-only signal. The prompt is capped because Linux caps
 * one argv element at 128 KiB; the grok transport carries it in a prompt file
 * (`--prompt-file`) beside an empty `cwd`, the agy transport as one element.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  ReviewTransportDiagnostic,
  RunIndependentReviewRequest,
} from '../../application/ports/out/IndependentReviewPort.out-port.js';
import { chunkLongLines, longLineNoteFor } from '../../domain/review-input.js';
import { reservedScopeWithoutExtracts } from '../../domain/review-reserved-scope.js';
import { kindInstructionSections } from './review-prompt-builder.js';
import { readReviewDiff, resolveReviewBase } from './ReviewBaseGuard.js';
import { UNTRUSTED_INPUT_RULE, wrapUntrusted } from '../../domain/untrusted-input.js';
import { boundedFixDiff } from '../../domain/review-rereview.js';
import type { IndependentReviewTransportResult } from './IndependentReviewAdapter.adapter.js';
import {
  DEFAULT_REVIEW_TIMEOUT_MS,
  MAX_RAW_OUTPUT_LENGTH,
  MAX_TRANSPORT_STDERR_BYTES,
  parseReviewReply,
  parseReviewReplyStrict,
  REVIEW_REPLY_CONTRACT,
  ReviewTransportError,
  requireKindPromptPlan,
  reviewKnownFalsePositives,
  unreadableMetadata,
} from './OcmReviewTransport.adapter.js';
import type { KindPromptPlan } from './OcmReviewTransport.adapter.js';
import type { ReviewLocation } from './ReviewTransportRouter.js';
import { runSpawnOutcome } from './spawn-run.js';
import type { SpawnRunOutcome, SpawnRunOptions } from './spawn-run.js';

/**
 * Follows the orchestrator's own grok review invocation (the tooling shape in
 * packages/tooling/src/grok.ts still uses `-p {prompt}` and is untouched):
 * `grok --prompt-file <file> -m <model> --permission-mode plan
 * --disable-web-search --output-format json` from inside an empty folder next
 * to the prompt file. Plan mode neither writes nor runs commands, and
 * `--disable-web-search` removes web search and web fetch. The evidence
 * context may not import @fleet/tooling; change both in the same PR.
 */
export const GROK_REVIEW_ARGV_TEMPLATE: readonly string[] = [
  'grok',
  '--prompt-file',
  '{promptFile}',
  '-m',
  '{model}',
  '--permission-mode',
  'plan',
  '--disable-web-search',
  '--output-format',
  'json',
];

/**
 * Deliberately differs from AGY_TOOL.invocation.argvTemplate in
 * packages/tooling/src/agy.ts (which keeps `--mode accept-edits` for
 * implementers). A reviewer runs in agy's plan mode, pinned, mirroring grok's
 * `--permission-mode plan`; the change under review is embedded in the prompt,
 * so an edit-accepting mode is not needed. `--output-format json` wraps the
 * reply; `readAgyReviewReply` below unwraps it. The evidence context may not
 * import @fleet/tooling.
 */
export const AGY_REVIEW_ARGV_TEMPLATE: readonly string[] = [
  'agy',
  '--print',
  '{prompt}',
  '--model',
  '{model}',
  '--output-format',
  'json',
  '--mode',
  'plan',
];

/**
 * Headless agy auto-denies shell commands and then returns an EMPTY response,
 * so an agy review prompt starts with this preamble, before the untrusted
 * block. An empty response is a failed review, never a clean verdict.
 */
export const AGY_NO_SHELL_PREAMBLE = 'Read files only with your file-reading tool; run no shell command.';

/** Seat tools with a single-turn CLI review transport, by seat `tool`. */
export const CLI_REVIEW_ARGV_TEMPLATES: Readonly<Record<string, readonly string[]>> = {
  agy: AGY_REVIEW_ARGV_TEMPLATE,
  grok: GROK_REVIEW_ARGV_TEMPLATE,
};

/** Host variables a CLI reviewer may inherit: its own sign-in lives under HOME. No API-key variable. */
export const CLI_REVIEWER_ENV_ALLOWLIST: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR'];

/** Linux caps one argv element at 128 KiB; the cap covers both the agy argv element and the grok prompt file. */
export const MAX_CLI_PROMPT_BYTES = 120_000;

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/;

/**
 * Check one agy template element. Returns whether the following element is the
 * value of a value-taking flag and whether this element pins plan mode.
 */
function assertAgyFlagElement(
  element: string,
  nextElement: string | undefined,
): { skipNext: boolean; isPlanMode: boolean } {
  if (element.startsWith('--mode=')) {
    throw new Error('review argv template must not grant an edit mode');
  }
  if (element === '--mode') {
    if (nextElement !== 'plan') {
      throw new Error('review argv template must not grant an edit mode');
    }
    return { skipNext: false, isPlanMode: true };
  }
  if (['--print', '--model', '--output-format'].includes(element)) {
    // A value-taking flag must be followed by its value, never by another flag it would swallow.
    if (nextElement === undefined || nextElement.startsWith('-')) {
      throw new Error(`review argv template flag ${element} has no value`);
    }
    return { skipNext: true, isPlanMode: false };
  }
  if (element.startsWith('-')) {
    throw new Error(`review argv template carries a flag the agy review does not use: ${element}`);
  }
  return { skipNext: false, isPlanMode: false };
}

/** Plan mode must be pinned, never left to agy's undocumented default: exactly one `--mode plan` pair. */
function validateAgyReviewTemplate(template: readonly string[]): void {
  let planModes = 0;
  for (let i = 0; i < template.length; i += 1) {
    const { skipNext, isPlanMode } = assertAgyFlagElement(template[i], template[i + 1]);
    if (isPlanMode) {
      planModes += 1;
    }
    if (skipNext) {
      i += 1;
    }
  }
  if (planModes !== 1) {
    throw new Error('review argv template must pin --mode plan exactly once');
  }
}

function countTemplatePlaceholders(template: readonly string[]): {
  modelSeen: number;
  promptSeen: number;
  promptFileSeen: number;
} {
  let modelSeen = 0;
  let promptSeen = 0;
  let promptFileSeen = 0;
  for (const element of template) {
    if (element === '{model}') {
      modelSeen += 1;
    } else if (element === '{prompt}') {
      promptSeen += 1;
    } else if (element === '{promptFile}') {
      promptFileSeen += 1;
    }
  }
  return { modelSeen, promptSeen, promptFileSeen };
}

function validateTemplatePlaceholders(template: readonly string[], promptFile: string | undefined): void {
  const { modelSeen, promptSeen, promptFileSeen } = countTemplatePlaceholders(template);
  if (modelSeen !== 1) {
    throw new Error('review argv template must hold {model} exactly once');
  }
  if (promptSeen + promptFileSeen !== 1) {
    throw new Error('review argv template must hold exactly one of {prompt} or {promptFile}');
  }
  if (promptFileSeen === 1 && promptFile === undefined) {
    throw new Error('review argv template needs {promptFile}, but no prompt file was provided');
  }
}

function replaceTemplateElement(
  element: string,
  model: string,
  prompt: string,
  promptFile: string | undefined,
): string {
  if (element === '{model}') {
    return model;
  }
  if (element === '{prompt}') {
    return prompt;
  }
  if (element === '{promptFile}') {
    return promptFile as string;
  }
  if (element.includes('{')) {
    throw new Error(`unsupported placeholder in review argv template: ${element}`);
  }
  return element;
}

export function substituteReviewArgv(
  template: readonly string[],
  model: string,
  prompt: string,
  promptFile?: string,
): string[] {
  if (!MODEL_PATTERN.test(model)) {
    throw new Error(`invalid reviewer model: "${model}"`);
  }
  if (template.includes('--dangerously-skip-permissions') || template.includes('--yolo')) {
    throw new Error('review argv template must not carry --dangerously-skip-permissions or --yolo');
  }
  if (template[0] === 'agy') {
    validateAgyReviewTemplate(template);
  }
  validateTemplatePlaceholders(template, promptFile);

  return template.map((element) => replaceTemplateElement(element, model, prompt, promptFile));
}

/** The fixed reason the CLI transport refuses a kind that needs the repository rather than a diff. */
export const CLI_NO_REPOSITORY_REASON =
  'this review kind needs a reviewer that can read the repository; a single-turn CLI reviewer cannot';

/**
 * The plan of a conductor kind for the CLI transport. An unknown kind is
 * refused, and so is a kind without a diff (brief-verify): the CLI reviewer
 * sees only an embedded diff, never the repository.
 */
function cliKindPromptPlan(kind: unknown): KindPromptPlan {
  const plan = requireKindPromptPlan(kind);
  if (!plan.diff) {
    throw new ReviewTransportError(CLI_NO_REPOSITORY_REASON, 'transport-failed');
  }
  return plan;
}

export function buildEmbeddedReviewPrompt(
  request: RunIndependentReviewRequest,
  diff: string,
  nonce: string,
  fixDiff: string | null = null,
  withScopeRule = true,
): string {
  // Every lane-written text in this prompt goes through `wrapUntrusted`.
  const chunkedDiff = chunkLongLines(diff);
  const wrappedDiff = wrapUntrusted({ label: 'diff', text: chunkedDiff, nonce });
  const lineNote = longLineNoteFor(diff, chunkedDiff);
  const diffSection = `Diff:\n${wrappedDiff}` + (lineNote === '' ? '' : `\n${lineNote}`);
  const wrappedDiffSummarySection = () => {
    if (typeof request.diffSummary === 'string' && request.diffSummary.trim() !== '') {
      const wrappedSummary = wrapUntrusted({
        label: 'diff summary',
        text: request.diffSummary.trim(),
        nonce,
      });
      return `Diff summary:\n${wrappedSummary}`;
    }
    return null;
  };

  // A manual review (no kind) receives byte-for-byte the pre-kind prompt.
  if (request.kind === undefined) {
    const header = `Independent read-only code review for attempt "${request.attemptId}" at candidate head "${request.candidateHeadSha}".`;
    const scope =
      'You have no access to the repository. The complete change under review is embedded below as a unified diff. Do not try to read, edit, create or run anything.';

    const sections: string[] = [header, scope, UNTRUSTED_INPUT_RULE, diffSection];

    const summarySection = wrappedDiffSummarySection();
    if (summarySection !== null) {
      sections.push(summarySection);
    }

    sections.push(REVIEW_REPLY_CONTRACT);

    return sections.join('\n\n');
  }

  const header = `Independent read-only ${request.kind} review for attempt "${request.attemptId}" at candidate head "${request.candidateHeadSha}".`;
  const plan = cliKindPromptPlan(request.kind);
  const scope =
    'You have no access to the repository. The complete change under review is embedded below as a unified diff. Do not try to read, edit, create or run anything.';
  const sections: string[] = [header, scope, UNTRUSTED_INPUT_RULE, reviewKnownFalsePositives(plan.brief), diffSection];

  const summarySection = wrappedDiffSummarySection();
  if (summarySection !== null) {
    sections.push(summarySection);
  }

  sections.push(...kindInstructionSections(request, nonce, plan, fixDiff, withScopeRule));

  sections.push(REVIEW_REPLY_CONTRACT);

  return sections.join('\n\n');
}

export type CliReviewSpawn = (
  file: string,
  args: readonly string[],
  options: SpawnRunOptions,
) => Promise<SpawnRunOutcome>;

export interface CliReviewTransportOptions {
  readonly argvTemplate: readonly string[];
  readonly model: string;
  readonly location: ReviewLocation;
  readonly timeoutMs?: number;            // default DEFAULT_REVIEW_TIMEOUT_MS
  readonly maxPromptBytes?: number;       // default MAX_CLI_PROMPT_BYTES
  readonly spawn?: CliReviewSpawn;        // test seam
  readonly makeNonce?: () => string;      // test seam; default randomBytes(16).toString('hex')
  readonly makeScratchDir?: () => Promise<string>; // test seam; default mkdtemp(join(tmpdir(), 'fleet-review-'))
}

function defaultNonce(): string {
  return randomBytes(16).toString('hex');
}

async function defaultMakeScratchDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'fleet-review-'));
}

function cliReviewerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CLI_REVIEWER_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

interface JsonReplyWrapper {
  readonly [field: string]: unknown;
}

/**
 * Both CLI reviewers run with `--output-format json`, so stdout is a wrapper
 * object; the reply text lives in a documented field (`response` for agy,
 * `text` for grok). Unparsable JSON, a non-object, a missing field or an
 * EMPTY value is the same failed-review outcome the empty-answer path
 * returns, never a clean verdict.
 */
function readJsonReplyField(stdout: string, field: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('reviewer CLI returned an empty response');
  }
  // `JSON.parse` also yields null, numbers and arrays: only an object with a
  // non-blank string field is a reply.
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('reviewer CLI returned an empty response');
  }
  const value = (parsed as JsonReplyWrapper)[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('reviewer CLI returned an empty response');
  }
  return value;
}

/** agy's reply text lives in the `response` field (AGY_TOOL's recorded output shape). */
function readAgyReviewReply(stdout: string): string {
  return readJsonReplyField(stdout, 'response');
}

/** grok's reply text lives in the `text` field (`--output-format json`). */
function readGrokReviewReply(stdout: string): string {
  return readJsonReplyField(stdout, 'text');
}

/**
 * Steps 1, 1b, 2, 3 and 4: the reviewer model, the kind, and the location reads
 * that must all succeed before a scratch dir exists or anything is spawned.
 */
async function validateRequestAndReadLocation(
  options: CliReviewTransportOptions,
  request: RunIndependentReviewRequest,
): Promise<{ before: string; statusBefore: string; diff: string }> {
  // 1. Verify reviewer model matches options.model
  if (request.reviewerModel !== options.model) {
    throw new Error(
      `reviewer model mismatch: request specified "${request.reviewerModel}" but transport configured for "${options.model}"`,
    );
  }

  // 1b. An unknown kind, or a kind this transport cannot serve (brief-verify
  // needs the repository), is refused before any read, scratch dir or spawn.
  if (request.kind !== undefined) {
    cliKindPromptPlan(request.kind);
  }

  // 2. Verify head before review
  const before = await options.location.readHead();
  if (before !== request.candidateHeadSha) {
    throw new Error(
      `head mismatch before review: expected ${request.candidateHeadSha}, found ${String(before)}`,
    );
  }

  // 3. Read the worktree status before review
  const statusBefore = await options.location.readStatus();
  if (statusBefore === null) {
    throw new Error('cannot read the worktree status before review');
  }

  // 4. Read the diff under review
  const base = await resolveReviewBase(options.location, request.candidateHeadSha);
  if (base === null) {
    throw new ReviewTransportError('The workspace base is not the run\'s recorded base', 'review-base-mismatch');
  }
  const diff = await readReviewDiff(() => options.location.readDiff(base, request.candidateHeadSha));

  return { before, statusBefore, diff };
}

/** Step 5: build the embedded prompt and enforce the size cap. */
function buildAndValidateCliPrompt(
  options: CliReviewTransportOptions,
  request: RunIndependentReviewRequest,
  diff: string,
  fixDiff: string | null = null,
): { prompt: string; isAgy: boolean; isGrok: boolean } {
  const nonce = (options.makeNonce ?? defaultNonce)();
  // The tool is the template's program, so a copied template is still agy or grok.
  const isAgy = options.argvTemplate[0] === 'agy';
  const isGrok = options.argvTemplate[0] === 'grok';
  const maxPromptBytes = options.maxPromptBytes ?? MAX_CLI_PROMPT_BYTES;
  const promptWith = (fix: string | null, from: RunIndependentReviewRequest = request, withScopeRule = true): string => {
    const basePrompt = buildEmbeddedReviewPrompt(from, diff, nonce, fix, withScopeRule);
    // Headless agy auto-denies shell commands and then answers empty, so its
    // prompt starts with the no-shell preamble; the grok prompt is unchanged.
    return isAgy ? `${AGY_NO_SHELL_PREAMBLE}\n\n${basePrompt}` : basePrompt;
  };
  const overCap = (text: string): boolean => Buffer.byteLength(text, 'utf8') > maxPromptBytes;
  // The fix diff, the reserved scope and the left-out-work rule are extra context: they never push a prompt over the cap.
  let prompt = promptWith(fixDiff);
  if (fixDiff !== null && overCap(prompt)) {
    prompt = promptWith(null);
  }
  // The optional extracts go first, so a tier 2 review keeps its questions.
  const scopeWithoutExtracts = reservedScopeWithoutExtracts(request.reservedScope);
  if (request.reservedScope !== undefined && overCap(prompt)) {
    prompt = promptWith(null, { ...request, reservedScope: scopeWithoutExtracts });
  }
  // The questions go only when the prompt is still over the cap with no extract left.
  if (scopeWithoutExtracts !== undefined && overCap(prompt)) {
    prompt = promptWith(null, { ...request, reservedScope: undefined });
  }
  if (request.kind === 'brief-check' && overCap(prompt)) {
    prompt = promptWith(null, request, false);
  }
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes > maxPromptBytes) {
    const bytesText = String(bytes);
    const maxText = String(maxPromptBytes);
    throw new ReviewTransportError(
      `diff too large for a single-turn CLI review: ${bytesText} bytes exceeds ${maxText}`,
      'review-input-unreadable',
    );
  }
  return { prompt, isAgy, isGrok };
}

/**
 * The grok transport places the prompt in `<scratch>/prompt.md` (mode 0600)
 * and reviews from the empty `<scratch>/empty` folder beside it, as the
 * orchestrator does; the agy transport keeps the prompt as one argv element
 * and its `cwd` is the scratch dir itself.
 */
async function prepareScratchLayout(
  scratch: string,
  prompt: string,
  usesPromptFile: boolean,
): Promise<{ cwd: string; promptFile: string | undefined }> {
  const promptFile = usesPromptFile ? join(scratch, 'prompt.md') : undefined;
  const cwd = usesPromptFile ? join(scratch, 'empty') : scratch;
  if (promptFile !== undefined) {
    await writeFile(promptFile, prompt, { mode: 0o600 });
    await mkdir(cwd);
  }
  return { cwd, promptFile };
}

/**
 * Both CLI reviewers run with `--output-format json`: unwrap the wrapper and
 * take the reply text from the documented field (`response` for agy, `text`
 * for grok).
 */
function unwrapCliStdout(stdout: string, isAgy: boolean, isGrok: boolean): string {
  if (isAgy) {
    return readAgyReviewReply(stdout);
  }
  if (isGrok) {
    return readGrokReviewReply(stdout);
  }
  return stdout;
}

const SIGNAL_NAME_PATTERN = /^SIG[A-Z0-9]{1,12}$/;
const SPAWN_ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,32}$/;
const TIMEOUT_ERROR_PATTERN = /timed?\s*out|timeout/i;

interface CliSpawnOutcomeSnapshot {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string | null;
  readonly stderr: string | null;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly timedOut: boolean;
}

/** Read one outcome field without letting a hostile getter escape. */
function safeOutcomeRead<T>(read: () => T): T | null {
  try {
    const value = read();
    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

/** Snapshot the spawn outcome so every later read uses the same safe value. */
function snapshotSpawnOutcome(outcome: SpawnRunOutcome): CliSpawnOutcomeSnapshot {
  const exitCode = safeOutcomeRead(() => outcome.exitCode);
  const signal = safeOutcomeRead(() => outcome.signal);
  const stdout = safeOutcomeRead(() => outcome.stdout);
  const stderr = safeOutcomeRead(() => outcome.stderr);
  const error = safeOutcomeRead(() => outcome.error);
  const errorCode = safeOutcomeRead(() => outcome.errorCode);
  return {
    exitCode: typeof exitCode === 'number' && Number.isFinite(exitCode) ? exitCode : null,
    signal: typeof signal === 'string' ? signal : null,
    stdout: typeof stdout === 'string' ? stdout : null,
    stderr: typeof stderr === 'string' ? stderr : null,
    error: typeof error === 'string' ? error : null,
    errorCode: typeof errorCode === 'string' ? errorCode : null,
    timedOut: typeof error === 'string' && TIMEOUT_ERROR_PATTERN.test(error),
  };
}

/** Cap stderr at the transport boundary without trusting its UTF-8 bytes. */
function capTransportStderr(stderr: string): string {
  try {
    if (Buffer.byteLength(stderr, 'utf8') <= MAX_TRANSPORT_STDERR_BYTES) {
      return stderr;
    }
    return Buffer.from(stderr, 'utf8').subarray(0, MAX_TRANSPORT_STDERR_BYTES).toString('utf8');
  } catch {
    return stderr.slice(0, MAX_TRANSPORT_STDERR_BYTES);
  }
}

/** The bounded stderr, or a fixed token made only from closed metadata. */
function diagnosticStderr(snapshot: CliSpawnOutcomeSnapshot): string | null {
  if (snapshot.stderr === null) {
    return null;
  }
  if (snapshot.stderr !== '') {
    return capTransportStderr(snapshot.stderr);
  }
  if (snapshot.signal !== null && SIGNAL_NAME_PATTERN.test(snapshot.signal)) {
    return `signal:${snapshot.signal}`;
  }
  if (snapshot.errorCode !== null && SPAWN_ERROR_CODE_PATTERN.test(snapshot.errorCode)) {
    return `spawn-error:${snapshot.errorCode}`;
  }
  return null;
}

/** The bounded transport diagnostic of one CLI spawn outcome. */
function cliTransportDiagnostic(snapshot: CliSpawnOutcomeSnapshot): ReviewTransportDiagnostic {
  const stdoutEmpty = snapshot.stdout === null ? null : snapshot.stdout.trim() === '';
  return {
    exitCode: snapshot.exitCode,
    timedOut: snapshot.timedOut,
    stderr: diagnosticStderr(snapshot),
    stdoutEmpty,
  };
}

/** The bound on the tail window of a quota stderr scan, in characters. */
const MAX_QUOTA_STDERR_SCAN_CHARS = 16_384;
/**
 * A bounded linear-time scan of stderr for an exhausted reviewer quota or a
 * prefixed HTTP 429 status. Bare numbers are never matched: line numbers, pids
 * and byte counts are not quota failures.
 */
const QUOTA_EXHAUSTED_STDERR_PATTERNS: readonly RegExp[] = [
  /(?:http|status|code|error)"?[=: ]+429\b/i,
  /http\/\d(?:\.\d)?"?[=: ]+429\b/i,
  /\bresource[_ -]exhausted\b/i,
  /\binsufficient[_ -]?quota\b/i,
  /\bquota[_ -]?(?:exceeded|exhausted|limit)\b/i,
  /\brate[_ -]?limit(?:ed|[_ -](?:exceeded|error|reached))?\b/i,
  /\b(?:out of quota|too many requests|usage exceeded)\b/i,
];

function namesExhaustedQuota(text: string): boolean {
  return QUOTA_EXHAUSTED_STDERR_PATTERNS.some((pattern) => pattern.test(text));
}

/** Match quota text only in the head and tail windows of a bounded stderr. */
function isQuotaExhaustedStderr(stderr: string | null): boolean {
  if (stderr === null || stderr === '') {
    return false;
  }
  if (stderr.length <= MAX_QUOTA_STDERR_SCAN_CHARS) {
    return namesExhaustedQuota(stderr);
  }
  return (
    namesExhaustedQuota(stderr.slice(0, MAX_TRANSPORT_STDERR_BYTES)) ||
    namesExhaustedQuota(stderr.slice(-MAX_QUOTA_STDERR_SCAN_CHARS))
  );
}

/** A timeout always wins over an exhausted quota; stdout is never inspected. */
function classifyCliFailureCode(
  snapshot: CliSpawnOutcomeSnapshot,
): 'timeout' | 'quota-exhausted' | 'transport' {
  if (snapshot.timedOut === true) {
    return 'timeout';
  }
  if (isQuotaExhaustedStderr(snapshot.stderr)) {
    return 'quota-exhausted';
  }
  return 'transport';
}

/**
 * The failure message of a failed CLI review: metadata only. The stderr and
 * the spawn error text never travel here — a failed CLI may put a path or a
 * secret in either — and this message becomes the unavailable reason of the
 * review (RV4). The bounded diagnostic carries the stderr instead, and the
 * downstream screen scrubs it before it is archived.
 */
function cliFailureMessage(
  snapshot: CliSpawnOutcomeSnapshot,
  failureCode: 'timeout' | 'quota-exhausted' | 'transport',
): string {
  const code = String(snapshot.exitCode);
  if (failureCode === 'timeout') {
    return `reviewer CLI failed with exit code ${code} after a timeout`;
  }
  if (failureCode === 'quota-exhausted') {
    return `reviewer CLI failed with exit code ${code}: quota exhausted`;
  }
  return `reviewer CLI failed with exit code ${code}`;
}

/** Steps 7 and 8: a failed command, an empty answer or a one-line manual answer is a failed review, never a pass. */
function parseAndValidateOutcomeText(
  outcome: SpawnRunOutcome,
  isAgy: boolean,
  isGrok: boolean,
  kind: RunIndependentReviewRequest['kind'],
): string {
  const snapshot = snapshotSpawnOutcome(outcome);
  // A non-zero exit is a failed review; a timeout wins, then an exhausted
  // quota on stderr, and anything else is a `transport` failure.
  if (snapshot.exitCode !== 0) {
    const failureCode = classifyCliFailureCode(snapshot);
    throw new ReviewTransportError(
      cliFailureMessage(snapshot, failureCode),
      failureCode,
      cliTransportDiagnostic(snapshot),
    );
  }

  const text = unwrapCliStdout(snapshot.stdout ?? '', isAgy, isGrok);
  const nonBlankLines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (nonBlankLines.length === 0) {
    throw new Error('reviewer CLI returned an empty response');
  }
  // A manual review (no kind) keeps the one-line guard: single-line prose is
  // the failed review the guard exists for. A conductor reply (a kind) always
  // reaches the structured parser (RV5), so one-line free text resolves to
  // `unknown` / `unparseable-verdict` there.
  if (kind === undefined && nonBlankLines.length < 2) {
    throw new Error('reviewer CLI returned a one-line response');
  }
  return text;
}

/** Steps 9 and 10: read-only is proven structurally by the head and status after the review. */
async function verifyReadOnlyState(
  location: ReviewLocation,
  candidateHeadSha: string,
  before: string,
  statusBefore: string,
  scratchUntouched: boolean,
): Promise<boolean> {
  // 9. Verify head and status after the review
  const after = await location.readHead();
  const statusAfter = await location.readStatus();

  // 10. Read-only is proven structurally
  return (
    scratchUntouched &&
    before === candidateHeadSha &&
    after === candidateHeadSha &&
    statusAfter !== null &&
    statusAfter === statusBefore
  );
}

/** Steps 11 and 12: parse the verdict and findings and build the completed review result. */
function buildCompletedReviewResult(
  text: string,
  kind: RunIndependentReviewRequest['kind'],
  readOnlyVerified: boolean,
): IndependentReviewTransportResult {
  // 11. Parse the verdict and findings from the plain-text stdout
  // A conductor request (a kind) is validated strictly; a manual request keeps today's parse.
  const parsed =
    kind !== undefined ? parseReviewReplyStrict(text, text) : parseReviewReply(text, text);
  const rawOutput = text.length > MAX_RAW_OUTPUT_LENGTH ? text.slice(-MAX_RAW_OUTPUT_LENGTH) : text;

  // 12. Return the completed review
  return {
    rawOutput,
    readOnlyVerified,
    result: parsed.result,
    findings: parsed.findings,
    completedAtIso: new Date().toISOString(),
    ...(parsed.unknownReason !== undefined ? { unknownReason: parsed.unknownReason } : {}),
    ...unreadableMetadata(text, parsed.result, parsed.unknownReason),
  };
}

export function createCliReviewTransport(
  options: CliReviewTransportOptions,
): (request: RunIndependentReviewRequest) => Promise<IndependentReviewTransportResult> {
  return async (request: RunIndependentReviewRequest): Promise<IndependentReviewTransportResult> => {
    const { before, statusBefore, diff } = await validateRequestAndReadLocation(options, request);
    let fixDiff: string | null = null;
    if (request.reReview !== undefined && request.kind === 'code-review') {
      try {
        fixDiff = boundedFixDiff(await options.location.readDiff(request.reReview.fixBaseSha, request.candidateHeadSha));
      } catch {
        fixDiff = null;
      }
    }
    const { prompt, isAgy, isGrok } = buildAndValidateCliPrompt(options, request, diff, fixDiff);

    // 6. Prepare the scratch layout, then substitute the fixed argv template.
    const scratch = await (options.makeScratchDir ?? defaultMakeScratchDir)();
    const timeoutMs = options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;
    const usesPromptFile = options.argvTemplate.includes('{promptFile}');
    try {
      const { cwd, promptFile } = await prepareScratchLayout(scratch, prompt, usesPromptFile);
      const argv = substituteReviewArgv(options.argvTemplate, options.model, prompt, promptFile);

      const outcome = await (options.spawn ?? runSpawnOutcome)(argv[0], argv.slice(1), {
        cwd,
        env: cliReviewerEnv(),
        timeoutMs,
      });

      const leftovers = await readdir(cwd);
      const scratchUntouched = leftovers.length === 0;

      const text = parseAndValidateOutcomeText(outcome, isAgy, isGrok, request.kind);
      const readOnlyVerified = await verifyReadOnlyState(
        options.location,
        request.candidateHeadSha,
        before,
        statusBefore,
        scratchUntouched,
      );

      return buildCompletedReviewResult(text, request.kind, readOnlyVerified);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
}
