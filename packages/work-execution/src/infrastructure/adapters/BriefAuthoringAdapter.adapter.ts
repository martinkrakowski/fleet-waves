// @generated adapter scaffold — implemented for migration step 2 (hand-written file or orchestrator prose).
/**
 * BriefAuthoringAdapter implements BriefAuthoringPort. It reads a hand-written
 * brief file when one is provided, falls back to orchestrator prose registered
 * per work order, and reports absence explicitly. No provider inference and no
 * synthesis happen here.
 *
 * Lane CO17 adds `authorBriefSession`: one read-only seat session per brief, an
 * argv array through the executor (never a shell) in a checkout pinned at the
 * base commit. Only `<stem>.intent.json`, `.prompt.md` and `.answer.md` are
 * written (plus a short-lived `.intent.json.lock`), inside the briefs directory. The intent also records a
 * hash of the request (prompt, model, variant, agent, base commit); a repeat returns the recorded answer only
 * when that hash matches, otherwise the old answer is removed and the seat runs again. A seat that ends without
 * a usable answer releases its claim so the next seat runs at once; a timeout whose process may still be running
 * keeps its claim until its claim window lapses. A secret-shaped seat answer is returned but never recorded.
 *
 * The intent also names its claim (a random id) and that claim's own window. A stem's files are judged and
 * changed only under its lock, and a session writes or removes them only while the intent still has its id.
 * Results carry codes only: never a path, the answer or a secret.
 *
 * A single retry session uses the `__retry` stem, is admitted only after the
 * first answer is recorded, and its answer is deleted by a first attempt
 * BEFORE that attempt checks the checkout or runs the seat.
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';

import type {
  AuthoredBriefRequest,
  AuthoredBriefResult,
  BriefAuthoringPort,
  BriefAuthorSessionRequest,
  BriefAuthorSessionResult,
  BriefAuthorSessionUnavailable,
} from '../../application/ports/out/BriefAuthoringPort.out-port.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { BRIEF_PACKAGE_MAX_PROSE_BYTES } from '../../domain/value-objects/BriefPackage.vo.js';
import { withFileLock } from './file-store.js';

export interface BriefAuthoringAdapterOptions {
  /** Reviewed orchestrator prose keyed by work order id. */
  readonly defaultProseByWorkOrder?: Readonly<Record<string, string>>;
  /** Reviewed seat argv template; contains `{promptFile}` exactly once. */
  readonly seatCommand?: readonly string[];
  /** Seat session budget in ms. Default 900 000, hard cap 3 600 000. */
  readonly timeoutMs?: number;
  /** Largest accepted answer in bytes. Default 262 144. */
  readonly maxAnswerBytes?: number;
  /** The command transport for the pinned-commit check and the seat run. */
  readonly executor?: CommandExecutorPort;
}

const DEFAULT_TIMEOUT_MS = 900_000;
const MAX_TIMEOUT_MS = 3_600_000;
const DEFAULT_MAX_ANSWER_BYTES = 262_144;
/** Room for the seat's stderr inside the executor's stdout+stderr cap. */
const STDERR_HEADROOM_BYTES = 65_536;
/** Slack added to the session timeout when judging an intent claim stale. */
const INTENT_CLAIM_SLACK_MS = 60_000;
const GIT_TIMEOUT_MS = 30_000;
/** The intent record is five short fields; anything larger is not one. */
const MAX_INTENT_BYTES = 4_096;
const PROVENANCE_PATTERN = /^[0-9a-f]{64}$/;
const CLAIM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INTENT_KEYS = ['claimId', 'provenance', 'sessionKey', 'startedAt', 'windowMs'] as const;
/** Intents written without a claim id and window: never replayed, held for the longest window. */
const OLDER_INTENT_KEYS = [['sessionKey', 'startedAt'], ['provenance', 'sessionKey', 'startedAt']] as const;
const MAX_CLAIM_WINDOW_MS = MAX_TIMEOUT_MS + INTENT_CLAIM_SLACK_MS;
/** Mirrors the fact pack's prompt cap. */
const MAX_PROMPT_BYTES = 300_000;
const MAX_STEM_LENGTH = 120;
const RETRY_STEM_SUFFIX = '__retry';
const UNREADABLE_ANSWER = 'recorded brief answer is unreadable';
/** The ids go into file names as written, so anything else is refused, never rewritten. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** A session request is a flat record; the longest string it may hold is the prompt. */
const REQUEST_LIMITS = { maxDepth: 1, maxKeys: 16, maxStringLength: MAX_PROMPT_BYTES } as const;
const REQUIRED_REQUEST_KEYS = [
  'sessionKey', 'workOrderId', 'laneId', 'baseCommit', 'checkoutPath', 'briefsDir', 'prompt', 'model',
] as const;
const REQUEST_KEYS: ReadonlySet<string> = new Set<keyof BriefAuthorSessionRequest>([
  ...REQUIRED_REQUEST_KEYS, 'retry', 'variant', 'agent', 'timeoutMs',
]);
const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;
const PLACEHOLDER_PATTERN = /\{([^{}]*)\}/g;
const ALLOWED_PLACEHOLDERS: ReadonlySet<string> = new Set([
  'promptFile', 'model', 'variant', 'agent', 'workOrderId', 'laneId', 'baseCommit',
]);

/** Hardened read-only git prefix: no network, no hooks, no lazy fetch, no replace refs. */
const GIT_ARGV_PREFIX = [
  'env', 'GIT_NO_LAZY_FETCH=1', 'GIT_ALLOW_PROTOCOL=none', 'GIT_TERMINAL_PROMPT=0',
  'GIT_NO_REPLACE_OBJECTS=1', 'GIT_GRAFT_FILE=/nonexistent/fleet-v2-brief-author-no-grafts',
  'git', '--no-replace-objects',
  '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.allow=never', '-C',
] as const;

const unavailable = (reason: BriefAuthorSessionUnavailable): BriefAuthorSessionResult =>
  ({ outcome: 'unavailable', reason });

/** The result for a replayable record: its text, or the over-limit refusal. */
function replayResult(recorded: RecordedAnswer): BriefAuthorSessionResult {
  return recorded.kind === 'text'
    ? { outcome: 'answered', answer: recorded.text }
    : unavailable('session-output-too-large');
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Substitute placeholders into the template; null when the template or a value is unsafe. */
function renderSeatArgv(
  template: readonly string[],
  values: Readonly<Record<string, string | undefined>>,
): string[] | null {
  if (!Array.isArray(template) || template.length === 0 || template.some((part) => typeof part !== 'string')
    || template[0].includes('{')) {
    return null;
  }
  let promptFileCount = 0;
  const argv: string[] = [];
  for (const part of template) {
    let invalid = false;
    const rendered = part.replace(PLACEHOLDER_PATTERN, (_match: string, name: string) => {
      const value = values[name];
      if (!ALLOWED_PLACEHOLDERS.has(name) || value === undefined || value.length === 0
        || hasControlCharacter(value) || value.startsWith('-')) {
        invalid = true;
        return '';
      }
      if (name === 'promptFile') {
        promptFileCount += 1;
      }
      return value;
    });
    if (invalid || rendered.includes('{') || rendered.includes('}')) {
      return null;
    }
    argv.push(rendered);
  }
  return promptFileCount === 1 ? argv : null;
}

function resolveTimeout(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(requested, MAX_TIMEOUT_MS);
}

function isAbsentOr(value: unknown, type: 'string' | 'number'): boolean {
  return value === undefined || typeof value === type;
}

/**
 * The one read of the live request: a frozen plain copy with known keys and
 * primitive types only, or null. Nothing afterwards looks at the original.
 */
function readSessionRequest(live: unknown): BriefAuthorSessionRequest | null {
  const snapshot = snapshotPlainData(live, types.isProxy, REQUEST_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null) {
    return null;
  }
  const copy = snapshot.value as Readonly<Record<string, unknown>>;
  const valid = Object.keys(copy).every((key) => REQUEST_KEYS.has(key))
    && REQUIRED_REQUEST_KEYS.every((key) => isNonEmpty(copy[key]))
    && isAbsentOr(copy.variant, 'string')
    && isAbsentOr(copy.agent, 'string')
    && isAbsentOr(copy.timeoutMs, 'number');
  return valid ? (copy as unknown as BriefAuthorSessionRequest) : null;
}

/**
 * The file stem for a valid request, or null; the key must match the ids and commit.
 * Each id is prefixed with its length, so two id pairs never give the same stem.
 */
function sessionStem(request: BriefAuthorSessionRequest): string | null {
  const { sessionKey, workOrderId, laneId, baseCommit, checkoutPath, briefsDir, prompt } = request;
  const canonical = `brief-author/${workOrderId}/${laneId}@${baseCommit.slice(0, 12)}`;
  const retry = request.retry;
  const keyMatches = retry === undefined
    ? sessionKey === canonical
    : retry === true && sessionKey === `${canonical}/retry`;
  if (![workOrderId, laneId].every((id) => ID_PATTERN.test(id))
    || !COMMIT_PATTERN.test(baseCommit)
    || ![checkoutPath, briefsDir].every((directory) => path.isAbsolute(directory))
    || Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES
    || !keyMatches) {
    return null;
  }
  const stem = `brief-author__${workOrderId.length}-${workOrderId}__${laneId.length}-${laneId}@${baseCommit.slice(0, 12)}`;
  return stem.length > MAX_STEM_LENGTH ? null : stem;
}

/** True when the path is a symlink; a link may point outside the briefs directory. */
async function isSymbolicLink(filePath: string): Promise<boolean> {
  return fs.lstat(filePath).then((stat) => stat.isSymbolicLink(), () => false);
}

/** True only when the first attempt's answer is recorded as a regular file (never follow a link). */
async function firstAnswerRecorded(briefsDir: string, baseStem: string): Promise<boolean> {
  const stat = await fs.lstat(path.join(briefsDir, `${baseStem}.answer.md`)).catch(() => null);
  return stat !== null && stat.isFile();
}

/**
 * Delete a recorded retry answer under the retry stem's lock; true on success,
 * false when it rejects. Without `recursive`, fs.rm removes a file or a symlink
 * entry, never a link's target, and rejects on a directory — unknown is never
 * success.
 */
async function clearRetryAnswer(briefsDir: string, baseStem: string): Promise<boolean> {
  const retryBase = path.join(briefsDir, `${baseStem}${RETRY_STEM_SUFFIX}`);
  return withFileLock(`${retryBase}.intent.json.lock`, () => fs.rm(`${retryBase}.answer.md`, { force: true }))
    .then(() => true, () => false);
}

/**
 * Read a regular file without following a symlink at the final component. The
 * open itself refuses a link (O_NOFOLLOW), so a link planted between an earlier
 * lstat and this read cannot redirect the read outside the briefs directory.
 */
async function readFileNoFollow(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/** Create or truncate a file for writing; the open refuses a symlink at the final component (O_NOFOLLOW). */
async function writeFileNoFollow(filePath: string, data: string): Promise<void> {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW;
  const handle = await fs.open(filePath, flags, 0o600);
  try {
    await handle.writeFile(data, 'utf8');
  } finally {
    await handle.close();
  }
}

/**
 * True when any existing component of the absolute path is a symlink, or the
 * path cannot be inspected safely. Each component is inspected with lstat from
 * the root down and never followed; the first missing component ends the walk
 * because nothing below it exists yet. A parent-directory (dot-dot) segment is refused: the kernel
 * would resolve it through a link while path.join resolves it lexically.
 */
async function pathCrossesSymbolicLink(absolutePath: string): Promise<boolean> {
  const segments = absolutePath.split(path.sep).filter((segment) => segment.length > 0);
  if (segments.includes('..')) {
    return true;
  }
  let current = path.parse(absolutePath).root;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        return true;
      }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }
  return false;
}

/**
 * Open a regular file without following a link and read at most `maxBytes`
 * plus one byte, so an oversize file is noticed without being read whole.
 * Rejects for anything that is not a regular file.
 */
async function readBounded(filePath: string, maxBytes: number): Promise<{ readonly text: string; readonly oversize: boolean }> {
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error('not a regular file');
    }
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length; length += read) {
      read = (await handle.read(bytes, length, bytes.length - length, null)).bytesRead;
    }
    return { text: bytes.toString('utf8', 0, Math.min(length, maxBytes)), oversize: length > maxBytes };
  } finally {
    await handle.close();
  }
}

type RecordedAnswer =
  | { readonly kind: 'none' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'text'; readonly text: string };

/**
 * The recorded answer: none, over the answer limit, or its text. A symlinked
 * answer file is refused like any other unreadable answer: it may point
 * outside the briefs directory.
 */
async function readRecordedAnswer(answerPath: string, maxAnswerBytes: number): Promise<RecordedAnswer> {
  const stat = await fs.lstat(answerPath).catch(() => null);
  if (stat === null) {
    return { kind: 'none' };
  }
  if (stat.isSymbolicLink()) {
    throw new Error(UNREADABLE_ANSWER);
  }
  let read: { readonly text: string; readonly oversize: boolean };
  try {
    read = await readBounded(answerPath, maxAnswerBytes);
  } catch {
    throw new Error(UNREADABLE_ANSWER);
  }
  if (read.oversize) {
    return { kind: 'too-large' };
  }
  if (read.text.trim().length === 0) {
    throw new Error(UNREADABLE_ANSWER);
  }
  return { kind: 'text', text: read.text };
}

/**
 * Write the answer under another name in the same directory, read it back and
 * rename it into place, so no other call can read half of it. A failed record
 * leaves nothing behind.
 */
async function recordAnswer(answerPath: string, answer: string): Promise<boolean> {
  if (await isSymbolicLink(answerPath)) {
    return false;
  }
  const temporary = path.join(path.dirname(answerPath), `.${randomUUID()}.${path.basename(answerPath)}`);
  const recorded = await writeFileNoFollow(temporary, answer)
    .then(() => readFileNoFollow(temporary))
    .then((text) => text === answer, () => false)
    .then(async (matches) => matches && await fs.rename(temporary, answerPath).then(() => true, () => false));
  if (!recorded) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    await fs.rm(answerPath, { force: true }).catch(() => undefined);
  }
  return recorded;
}

/** The hash of everything about the request that decides the answer; never the prompt itself. */
function requestProvenance(request: BriefAuthorSessionRequest): string {
  const parts = [request.prompt, request.model, request.variant ?? null, request.agent ?? null, request.baseCommit];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

interface IntentRecord {
  readonly sessionKey: string;
  readonly startedAt: string;
  /** Null in an intent of an older format, which therefore matches no request. */
  readonly provenance: string | null;
  /** Null in an intent of an older format, which therefore belongs to no running session here. */
  readonly claimId: string | null;
  /** How long after `startedAt` this claim holds. */
  readonly windowMs: number;
}

function hasExactKeys(record: object, expected: readonly string[]): boolean {
  return Object.keys(record).length === expected.length && expected.every((key) => Object.hasOwn(record, key));
}

/** The JSON object in the text, or null. */
function parseObject(text: string): Readonly<Record<string, unknown>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
    ? null
    : (parsed as Readonly<Record<string, unknown>>);
}

function isMatch(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function isClaimWindow(value: unknown): value is number {
  return typeof value === 'number' && value >= INTENT_CLAIM_SLACK_MS && value <= MAX_CLAIM_WINDOW_MS;
}

/** The intent when its text is exactly the fields of the current or an older format; otherwise null. */
function parseIntent(text: string): IntentRecord | null {
  const record = parseObject(text);
  if (record === null) {
    return null;
  }
  const { sessionKey, startedAt, provenance, claimId, windowMs } = record;
  if (typeof sessionKey !== 'string' || typeof startedAt !== 'string') {
    return null;
  }
  if (hasExactKeys(record, INTENT_KEYS)) {
    return isMatch(provenance, PROVENANCE_PATTERN) && isMatch(claimId, CLAIM_ID_PATTERN) && isClaimWindow(windowMs)
      ? { sessionKey, startedAt, provenance, claimId, windowMs }
      : null;
  }
  const older = OLDER_INTENT_KEYS.some((keys) => hasExactKeys(record, keys))
    && (provenance === undefined || isMatch(provenance, PROVENANCE_PATTERN));
  return older ? { sessionKey, startedAt, provenance: null, claimId: null, windowMs: MAX_CLAIM_WINDOW_MS } : null;
}

/**
 * The intent file's record, or null when it is missing, not a regular file,
 * oversize, unreadable or not exactly the expected shape. The path is inspected
 * with lstat first and opened without following a link: a planted link never
 * redirects the read outside the briefs directory.
 */
async function readIntent(intentPath: string): Promise<IntentRecord | null> {
  const stat = await fs.lstat(intentPath).catch(() => null);
  if (stat === null || !stat.isFile()) {
    return null;
  }
  const read = await readBounded(intentPath, MAX_INTENT_BYTES).catch(() => null);
  return read === null || read.oversize ? null : parseIntent(read.text);
}

/**
 * True when the intent records this key and its start is less than its own claim
 * window away from now, in either direction: a small step back of the clock does
 * not end a running session's claim, and no start time holds a claim for longer
 * than two windows.
 */
function intentIsLive(intent: IntentRecord | null, sessionKey: string): boolean {
  if (intent === null || intent.sessionKey !== sessionKey) {
    return false;
  }
  const startedAt = Date.parse(intent.startedAt);
  return Number.isFinite(startedAt) && Math.abs(Date.now() - startedAt) < intent.windowMs;
}

/** A recorded answer is this request's own only when its intent names this key and provenance and it screens clean. */
function replayable(
  answer: RecordedAnswer,
  intent: IntentRecord | null,
  sessionKey: string,
  provenance: string,
): boolean {
  return answer.kind !== 'none' && intent !== null && intent.sessionKey === sessionKey && intent.provenance === provenance
    && (answer.kind !== 'text' || !containsSecretShape(answer.text));
}

/** What the files of a stem already settle for a request. */
type Settled =
  | { readonly kind: 'replay'; readonly answer: RecordedAnswer }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unreadable' };

type Recorded = Settled | { readonly kind: 'open' };
type Claim = Settled | { readonly kind: 'claimed'; readonly claimId: string };

/** The result of a settled request; an unreadable recorded answer rejects. */
function settledResult(settled: Settled): BriefAuthorSessionResult {
  if (settled.kind === 'unreadable') {
    throw new Error(UNREADABLE_ANSWER);
  }
  return settled.kind === 'replay' ? replayResult(settled.answer) : unavailable('session-failed');
}

interface RequestScope {
  readonly briefsDir: string;
  readonly base: string;
  readonly sessionKey: string;
  readonly provenance: string;
  readonly maxAnswerBytes: number;
}

interface ClaimInput extends RequestScope {
  readonly windowMs: number;
  /** Set for a first attempt: the stem whose stale retry answer goes with the claim. */
  readonly retryOf: string | null;
}

/**
 * The recorded outcome of this request, both files read under the stem's lock so
 * that no claim comes between the two reads. A briefs directory that is not there
 * holds nothing, and is not created here.
 */
async function recordedOutcome(scope: RequestScope): Promise<Recorded> {
  const { briefsDir, base, sessionKey, provenance, maxAnswerBytes } = scope;
  if (!(await fs.stat(briefsDir).then((stat) => stat.isDirectory(), () => false))) {
    return { kind: 'open' };
  }
  const intentPath = `${base}.intent.json`;
  return withFileLock(`${intentPath}.lock`, async (): Promise<Recorded> => {
    const answer = await readRecordedAnswer(`${base}.answer.md`, maxAnswerBytes).catch(() => null);
    if (answer === null) {
      return { kind: 'unreadable' };
    }
    const intent = answer.kind === 'none' ? null : await readIntent(intentPath);
    return replayable(answer, intent, sessionKey, provenance) ? { kind: 'replay', answer } : { kind: 'open' };
  }).catch((): Recorded => ({ kind: 'refused' }));
}

/**
 * Claim the session. The whole check-and-set runs under the store's exclusive
 * file lock, so concurrent calls can never both take a claim and both run the
 * seat. In order: a recorded answer that is this request's own is replayed; a
 * live intent with no answer is another call's session and refuses; an answer
 * that is not this request's is removed BEFORE the new intent is written (an
 * old answer beside a new intent would be replayed as this request's answer),
 * and a failed removal refuses and leaves the old intent. A stale, foreign or
 * planted intent is replaced; unlink removes only the directory entry, never a
 * linked target. A first attempt then removes any stale retry answer, so it can
 * never sit beside a new first answer, not even after a crash; a removal that
 * fails refuses.
 */
async function claimIntent(input: ClaimInput): Promise<Claim> {
  const { briefsDir, base, sessionKey, provenance, windowMs, maxAnswerBytes, retryOf } = input;
  const intentPath = `${base}.intent.json`;
  const answerPath = `${base}.answer.md`;
  return withFileLock(`${intentPath}.lock`, async (): Promise<Claim> => {
    await fs.mkdir(briefsDir, { recursive: true });
    const answer = await readRecordedAnswer(answerPath, maxAnswerBytes).catch(() => null);
    if (answer === null) {
      return { kind: 'unreadable' };
    }
    const existing = await readIntent(intentPath);
    if (replayable(answer, existing, sessionKey, provenance)) {
      return { kind: 'replay', answer };
    }
    if (answer.kind === 'none' && intentIsLive(existing, sessionKey)) {
      return { kind: 'refused' };
    }
    if (answer.kind !== 'none' && !(await fs.rm(answerPath).then(() => true, () => false))) {
      return { kind: 'refused' };
    }
    const claimId = randomUUID();
    const intent = `${JSON.stringify({ sessionKey, startedAt: new Date().toISOString(), provenance, claimId, windowMs })}\n`;
    try {
      await fs.rm(intentPath, { force: true });
      await fs.writeFile(intentPath, intent, { encoding: 'utf8', flag: 'wx' });
    } catch {
      return { kind: 'refused' };
    }
    const cleared = retryOf === null || await clearRetryAnswer(briefsDir, retryOf);
    return cleared ? { kind: 'claimed', claimId } : { kind: 'refused' };
  }).catch((): Claim => ({ kind: 'refused' }));
}

/**
 * Run `work` under the stem's lock while the intent there still has this claim
 * id. False when the claim is another's or gone, or when the work did not succeed.
 */
async function whileClaimed(base: string, claimId: string, work: () => Promise<boolean>): Promise<boolean> {
  const intentPath = `${base}.intent.json`;
  return withFileLock(`${intentPath}.lock`, async () => (await readIntent(intentPath))?.claimId === claimId && work())
    .catch(() => false);
}

/** Remove the prompt and intent of a session that records nothing; a failed removal is left as it is. */
async function discardSession(base: string): Promise<boolean> {
  await Promise.all([`${base}.prompt.md`, `${base}.intent.json`]
    .map((file) => fs.rm(file, { force: true }).catch(() => undefined)));
  return true;
}

interface SeatSession {
  readonly request: BriefAuthorSessionRequest;
  readonly base: string;
  readonly claimId: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxAnswerBytes: number;
}

/** Write the prompt file; false when it is a symlink or the write fails. */
async function promptWritten(promptPath: string, prompt: string): Promise<boolean> {
  return !(await isSymbolicLink(promptPath))
    && (await writeFileNoFollow(promptPath, prompt).then(() => true, () => false));
}

type SeatRun = Awaited<ReturnType<CommandExecutorPort['run']>>;

/** The refusal code for a seat run that did not produce a usable answer, or null. */
function classifySeatRun(run: SeatRun | null, maxAnswerBytes: number): BriefAuthorSessionUnavailable | null {
  if (run === null) return 'session-failed';
  if (run.error !== undefined) {
    if (run.errorCode === 'timeout' || run.errorCode === 'max-buffer') return 'session-timeout';
    return /timeout|maxBufferBytes/.test(run.error) ? 'session-timeout' : 'session-failed';
  }
  if (run.exitCode !== 0) return 'session-failed';
  if (run.stdout.trim().length === 0) return 'session-empty';
  return Buffer.byteLength(run.stdout, 'utf8') > maxAnswerBytes ? 'session-output-too-large' : null;
}

/** Opened once and read to one byte past the limit; `null` for anything but a regular file within it. */
async function readBriefFile(briefPath: string): Promise<string | null> {
  const handle = await fs.open(briefPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) {
      return null;
    }
    const bytes = Buffer.alloc(BRIEF_PACKAGE_MAX_PROSE_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length; length += read) {
      read = (await handle.read(bytes, length, bytes.length - length, null)).bytesRead;
    }
    return length > BRIEF_PACKAGE_MAX_PROSE_BYTES ? null : bytes.toString('utf8', 0, length);
  } finally {
    await handle.close();
  }
}

export class BriefAuthoringAdapter implements BriefAuthoringPort {
  constructor(private readonly options?: BriefAuthoringAdapterOptions) {}

  async authorBrief(request: AuthoredBriefRequest): Promise<AuthoredBriefResult> {
    if (request.handWrittenBriefPath !== null) {
      let content: string;
      try {
        const read = await readBriefFile(request.handWrittenBriefPath);
        if (read === null) {
          return {
            outcome: 'unavailable',
            reason: `Hand-written brief file must be a regular file of at most 64 KiB: ${request.handWrittenBriefPath}`,
          };
        }
        content = read;
      } catch {
        return {
          outcome: 'unavailable',
          reason: `Hand-written brief file is missing or unreadable: ${request.handWrittenBriefPath}`,
        };
      }
      if (content.trim() === '') {
        return {
          outcome: 'unavailable',
          reason: `Hand-written brief file is empty: ${request.handWrittenBriefPath}`,
        };
      }
      return {
        outcome: 'authored',
        brief: { proseMarkdown: content, provenance: 'hand-written-file' },
      };
    }

    const orchestratorProse = this.options?.defaultProseByWorkOrder?.[request.workOrderId];
    if (orchestratorProse !== undefined && orchestratorProse.trim() !== '') {
      return {
        outcome: 'authored',
        brief: { proseMarkdown: orchestratorProse, provenance: 'orchestrator' },
      };
    }

    return {
      outcome: 'unavailable',
      reason: 'No hand-written brief path or orchestrator brief provided',
    };
  }

  /**
   * A recorded answer that cannot be read back rejects: the use case reports
   * that as an unknown outcome, never as an empty brief.
   */
  async authorBriefSession(live: BriefAuthorSessionRequest): Promise<BriefAuthorSessionResult> {
    const request = readSessionRequest(live);
    const baseStem = request === null ? null : sessionStem(request);
    // A symlink anywhere along briefsDir (the leaf or any parent) redirects every
    // read and write outside the intended directory; refuse before touching the
    // filesystem through the link.
    if (request === null || baseStem === null || await pathCrossesSymbolicLink(request.briefsDir)) {
      return unavailable('session-command-invalid');
    }
    const retry = request.retry === true;
    // A retry belongs to ONE first answer: without a recorded first answer the
    // retry is refused first (and a recorded retry answer is never replayed).
    if (retry && !(await firstAnswerRecorded(request.briefsDir, baseStem))) {
      return unavailable('session-command-invalid');
    }
    const base = path.join(request.briefsDir, retry ? `${baseStem}${RETRY_STEM_SUFFIX}` : baseStem);
    const maxAnswerBytes = this.options?.maxAnswerBytes ?? DEFAULT_MAX_ANSWER_BYTES;
    const provenance = requestProvenance(request);
    // Recorded outcome first: a completed session of THIS request replays
    // without any seat configuration, executor or checkout check.
    const scope = { briefsDir: request.briefsDir, base, sessionKey: request.sessionKey, provenance, maxAnswerBytes };
    const recorded = await recordedOutcome(scope);
    if (recorded.kind !== 'open') {
      return settledResult(recorded);
    }
    const { seatCommand, executor } = this.options ?? {};
    if (seatCommand === undefined || executor === undefined) {
      return unavailable('seat-command-not-configured');
    }
    const argv = renderSeatArgv(seatCommand, {
      promptFile: `${base}.prompt.md`, model: request.model, variant: request.variant, agent: request.agent,
      workOrderId: request.workOrderId, laneId: request.laneId, baseCommit: request.baseCommit,
    });
    if (argv === null) return unavailable('session-command-invalid');
    const timeoutMs = resolveTimeout(request.timeoutMs ?? this.options?.timeoutMs);
    // The exclusive intent claim is what grants the seat run: a concurrent
    // call sees a fresh claim for the same key and refuses instead of also
    // running the seat.
    const claim = await claimIntent({
      ...scope, windowMs: timeoutMs + INTENT_CLAIM_SLACK_MS, retryOf: retry ? null : baseStem,
    });
    if (claim.kind !== 'claimed') {
      return settledResult(claim);
    }
    const pinned = await this.checkPinnedCheckout(executor, request);
    if (pinned !== null) {
      await this.releaseClaim(base, claim.claimId);
      return unavailable(pinned);
    }
    return this.runSeat(executor, { request, base, claimId: claim.claimId, argv, timeoutMs, maxAnswerBytes });
  }

  /** Remove the prompt and intent of this call's own claim; a failed release never changes the caller's reason. */
  private async releaseClaim(base: string, claimId: string): Promise<void> {
    await whileClaimed(base, claimId, () => discardSession(base));
  }

  /** Write the prompt, run the seat, validate its output and record the answer. */
  private async runSeat(executor: CommandExecutorPort, session: SeatSession): Promise<BriefAuthorSessionResult> {
    const { request, base, claimId, argv, timeoutMs, maxAnswerBytes } = session;
    if (!(await whileClaimed(base, claimId, () => promptWritten(`${base}.prompt.md`, request.prompt)))) {
      return unavailable('session-failed');
    }
    const run = await executor.run(argv, {
      cwd: request.checkoutPath,
      timeoutMs,
      maxBufferBytes: maxAnswerBytes + STDERR_HEADROOM_BYTES,
    }).catch(() => null);
    const refusal = classifySeatRun(run, maxAnswerBytes);
    if (refusal !== null || run === null) {
      // A timed-out or output-overrunning run whose command may still be alive holds its claim
      // until the window lapses; the same refusal with the command ended releases it.
      const keepClaim = run !== null && run.commandEnded !== true
        && (run.errorCode === 'timeout' || run.errorCode === 'max-buffer'
          || (run.errorCode === undefined && refusal === 'session-timeout'));
      if (!keepClaim) {
        await this.releaseClaim(base, claimId);
      }
      return unavailable(refusal ?? 'session-failed');
    }
    // A secret-shaped answer is handed back for the caller to refuse, never
    // recorded; the prompt and intent go too, so the next call runs the seat.
    // Either way the files are touched only while the claim is still this one.
    const done = await whileClaimed(base, claimId, () => containsSecretShape(run.stdout)
      ? discardSession(base)
      : recordAnswer(`${base}.answer.md`, run.stdout));
    return done ? { outcome: 'answered', answer: run.stdout } : unavailable('session-failed');
  }

  /** One read-only git call: null when the checkout exists and is at the base commit. */
  private async checkPinnedCheckout(
    executor: CommandExecutorPort,
    request: BriefAuthorSessionRequest,
  ): Promise<'checkout-unavailable' | 'checkout-not-pinned' | null> {
    const stat = await fs.stat(request.checkoutPath).catch(() => null);
    if (stat === null || !stat.isDirectory()) {
      return 'checkout-unavailable';
    }
    const head = await executor.run(
      [...GIT_ARGV_PREFIX, request.checkoutPath, 'rev-parse', 'HEAD'],
      { cwd: request.checkoutPath, timeoutMs: GIT_TIMEOUT_MS },
    ).catch(() => null);
    if (head === null || head.error !== undefined || head.exitCode !== 0
      || head.stdout.trim() !== request.baseCommit) {
      return 'checkout-not-pinned';
    }
    return null;
  }
}
