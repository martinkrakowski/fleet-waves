import { createHash, randomBytes } from 'node:crypto';

import { BRIEF_INPUT_RULE, INPUT_BOUNDARY_RULE, UNTRUSTED_INPUT_RULE, wrapUntrusted } from '../../domain/untrusted-input.js';
import { boundedFixDiff, renderReReviewSection } from '../../domain/review-rereview.js';
import { reservedScopeSections } from '../../domain/review-reserved-scope.js';
import { chunkLongLines, longLineNoteFor } from '../../domain/review-input.js';
import { resolveReviewBase } from './ReviewBaseGuard.js';
import type { FindingSeverity, ReviewFindingRecord, ReviewKind, ReviewUnknownReason } from '../../domain/evidence-records.js';
import { isWholeValuePlaceholder } from '../../domain/placeholder-evidence.js';
import {
  MAX_REVIEW_REPLY_LENGTH,
  MAX_STRUCTURED_FINDINGS,
  MAX_FINDING_SUMMARY_LENGTH,
  containsReviewSecretShape,
  classifyUnreadableReviewAnswer,
  extractSingleTrailingJsonFence,
  extractUnclosedTrailingJsonBody,
  isSafeRelativeFilePath,
  scanUntrustedEchoBlocks,
  validateReviewAnswerObject,
} from '../../domain/review-answer-schema.js';
import type { UnreadableReviewAnswerLabel } from '../../domain/review-answer-schema.js';
import { checkJsonDuplicateKeys } from '../../domain/json-duplicate-keys.js';
import { parseReviewStreamGrammar, MAX_REVIEW_STREAM_LENGTH } from '../../domain/review-stream-grammar.js';
import type { EvidenceResultValue } from '../../domain/value-objects/EvidenceResult.vo.js';
import type { ReviewTransportDiagnostic, ReviewUnavailableCode, RunIndependentReviewRequest } from '../../application/ports/out/IndependentReviewPort.out-port.js';
import type { IndependentReviewTransportResult } from './IndependentReviewAdapter.adapter.js';
import type { ReviewRunnerRoute } from './ReviewTransportRouter.js';
import { runSpawnOutcome, DEFAULT_MAX_BUFFER_BYTES } from './spawn-run.js';

/**
 * A typed transport failure (KF-14a): the code is one fixed `ReviewUnavailableCode`,
 * never transport or forge text. Every refusal of the opencode review transport throws
 * `ReviewTransportError`; the router throws it for seat and tool refusals, and
 * `IndependentReviewAdapter` maps any other throw to `transport-failed`.
 */
/**
 * True when `error` carries a timeout shape: an `AbortError` name, an
 * `ETIMEDOUT` code, or a timeout phrase in its message. A throwing getter is
 * a non-timeout, never a crash. Defined beside the transport error it
 * classifies and re-exported here for the adapter's callers.
 */
export function isTimeoutError(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null || Array.isArray(error)) {
      return false;
    }
    const candidate = error as { readonly name?: unknown; readonly code?: unknown; readonly message?: unknown };
    if (candidate.name === 'AbortError' || candidate.code === 'ETIMEDOUT') {
      return true;
    }
    return typeof candidate.message === 'string' && /timed?\s*out|timeout/i.test(candidate.message);
  } catch {
    return false;
  }
}

/**
 * Spawn errnos that are permanent OS failures: the same command cannot
 * succeed on a retry. Classified `transport-failed` — journalled downstream
 * as `review-no-receipt` and counted against the review retry budget (never
 * described as non-retryable).
 */
const PERMANENT_SPAWN_ERRNOS: ReadonlySet<string> = new Set([
  'E2BIG',
  'ENOENT',
  'EACCES',
  'ENOEXEC',
]);

/**
 * Classify a thrown spawn error. A timeout shape is `timeout`; a permanent
 * spawn errno is `transport-failed` (journalled downstream as
 * `review-no-receipt` and counted against the review retry budget); anything
 * else is `transport`. Hostile shapes (null, primitives, arrays, non-string
 * codes, throwing getters) read as `transport` without ever throwing.
 */
export function classifySpawnErrorCode(error: unknown): 'timeout' | 'transport-failed' | 'transport' {
  try {
    if (isTimeoutError(error)) {
      return 'timeout';
    }
    if (typeof error !== 'object' || error === null || Array.isArray(error)) {
      return 'transport';
    }
    const code = safeRead(() => (error as { readonly code?: unknown }).code);
    if (typeof code === 'string' && PERMANENT_SPAWN_ERRNOS.has(code)) {
      return 'transport-failed';
    }
    return 'transport';
  } catch {
    return 'transport';
  }
}

export class ReviewTransportError extends Error {
  readonly code: ReviewUnavailableCode;
  /** The bounded transport diagnostic (RV4); absent when the failure carried none. */
  readonly diagnostic?: ReviewTransportDiagnostic;

  constructor(message: string, code: ReviewUnavailableCode, diagnostic?: ReviewTransportDiagnostic) {
    super(message);
    this.name = 'ReviewTransportError';
    this.code = code;
    if (diagnostic !== undefined) {
      this.diagnostic = diagnostic;
    }
  }
}

/** The bound on stderr that leaves the transport (RV4): 2048 bytes. */
export const MAX_TRANSPORT_STDERR_BYTES = 2048;

/** A data read that never throws: a throwing getter reads as `null`. */
function safeRead<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** Cap a string at `maxBytes` UTF-8 bytes without throwing. */
function capUtf8Bytes(text: string, maxBytes: number): string {
  try {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return text;
    }
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  } catch {
    return text.slice(0, maxBytes);
  }
}

/** The bounded diagnostic of a spawn result; a throwing getter reads as null. */
function spawnDiagnosticOf(result: OcmReviewTransportSpawnResult): ReviewTransportDiagnostic {
  const exitCode = safeRead(() => result.exitCode);
  const timedOut = safeRead(() => result.timedOut === true) === true;
  const stderr = safeRead(() => result.stderr);
  const stdout = safeRead(() => result.stdout);
  // A missing or non-string field reads as null (RV4 round 1): the spawn
  // result shape is not trusted, so only a real string is capped or trimmed.
  return {
    exitCode: exitCode ?? null,
    timedOut,
    stderr: typeof stderr === 'string' ? capUtf8Bytes(stderr, MAX_TRANSPORT_STDERR_BYTES) : null,
    stdoutEmpty: typeof stdout === 'string' ? stdout.trim() === '' : null,
  };
}

/**
 * The diagnostic of a failure that carried no spawn result (a spawn that
 * threw, or a refusal before any spawn): no exit code, the timeout shape, the
 * error class name (never the message), and no stdout reading. Never throws.
 */
export function transportFailureDiagnostic(error: unknown): ReviewTransportDiagnostic {
  // The thrown message is never copied: it may carry a secret or a path, and
  // this package has no screen. Only the error class name travels.
  const name = safeRead(() => {
    const named = (error as { readonly name?: unknown } | null)?.name;
    return typeof named === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(named) ? named : 'Error';
  });
  return {
    exitCode: null,
    timedOut: isTimeoutError(error),
    stderr: capUtf8Bytes(`${name ?? 'Error'}: spawn threw`, MAX_TRANSPORT_STDERR_BYTES),
    stdoutEmpty: null,
  };
}

/** The timed-out classification of a spawn result, read without throwing. */
function spawnTimedOut(result: OcmReviewTransportSpawnResult): boolean {
  if (safeRead(() => result.timedOut === true) === true) {
    return true;
  }
  const exitCode = safeRead(() => result.exitCode);
  const stderr = safeRead(() => result.stderr);
  if (exitCode === null && typeof stderr === 'string') {
    return /timed?\s*out|timeout/i.test(stderr);
  }
  return false;
}

export interface OcmReviewTransportSpawnResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set only when the spawn ended because its wall-clock budget ran out. */
  readonly timedOut?: boolean;
  /** The OS errno of a spawn failure (for example `ENOENT`); absent otherwise. */
  readonly errorCode?: string;
}

export type OcmReviewTransportSpawn = (
  file: string,
  args: readonly string[],
  env: Record<string, string>,
  options?: { readonly timeoutMs: number },
) => Promise<OcmReviewTransportSpawnResult>;

export interface OcmReviewTransportOptions {
  readonly ocmRunBin: string;
  readonly remotePort: number;
  readonly remoteHost?: string;
  readonly agent: string; /* 'reviewer' */
  readonly model: string;
  readonly variant?: string;
  /** Absent means 'legacy' (today's behaviour). */
  readonly hostMode?: 'legacy' | 'installation';
  /** Orchestrator-side auth file for ocm-run, installation mode only. */
  readonly authFile?: string;
  /**
   * The resolved review route (KF-14a). A `none` route refuses before any
   * work with the route's code (absent → `route-unresolved`).
   */
  readonly route?: ReviewRunnerRoute;
  /** Wall-clock budget of one review run. */
  readonly timeoutMs?: number;
  readonly resolveReviewDir: (
    request: RunIndependentReviewRequest,
  ) => Promise<string | null> | string | null;
  readonly readHead: (dir: string) => Promise<string | null> | string | null;
  readonly spawn?: OcmReviewTransportSpawn;
  /** Test seam: overrides the per-prompt nonce; production uses defaultNonce(). */
  readonly makeNonce?: () => string;
  /**
   * The base commit the candidate diff is read against. When set together
   * with `readDiff`, a kind review prompt embeds the base..head diff. A
   * `headIsBase` kind (brief-verify) additionally requires it: without a
   * known base commit that review is refused.
   */
  readonly baseCommit?: string;
  /** Read-only diff read through the review location; paired with `baseCommit`. */
  readonly readDiff?: (fromSha: string, toSha: string) => Promise<string | null> | string | null;
  /**
   * CRI C6: whether the reviewer's workspace is based on `baseCommit` (the run's
   * recorded base) at the candidate head. `false` or `null` is a stale base: the
   * review is refused (`review-base-mismatch`) after one `reprepare`, never sent.
   * Absent: the base is not checked.
   */
  readonly verifyBase?: (baseCommit: string, headSha: string) => Promise<boolean | null> | boolean | null;
  /** Re-prepares the workspace after a base mismatch; returns the run's recorded base sha, or null. */
  readonly reprepare?: (headSha: string) => Promise<string | null> | string | null;
}

/** Allowed tools for read-only review proof. Any other tool voids read-only verification. */
export const READ_ONLY_REVIEW_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'grep',
  'glob',
  'list',
]);

/**
 * The shell commands the lane server's `reviewer` agent may already run. This
 * allow-list is a defence-in-depth filter of what a reviewer may run, **never**
 * a read-only proof: even a command accepted here voids the review's
 * read-only verification, because the review prompt forbids every shell call.
 */
export const READ_ONLY_REVIEW_SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'git',
  'grep',
  'rg',
  'sed',
  'cat',
  'ls',
  'wc',
]);

/** First words that may smuggle a value or spawn anything: never a command word. */
const FORBIDDEN_FIRST_WORDS: ReadonlySet<string> = new Set([
  'env',
  'xargs',
  'find',
  'sh',
  'bash',
  'yarn',
  'node',
  'tee',
]);

/**
 * Characters that make a command non-read-only or unparsable without shell
 * quoting. `~` is not here because a ref word may carry `HEAD~<digits>`; no
 * other word may contain or start with it.
 */
const FORBIDDEN_COMMAND_CHARACTERS: ReadonlySet<string> = new Set([
  ';',
  '&',
  '|',
  '>',
  '<',
  '`',
  '$',
  '(',
  ')',
  '{',
  '}',
  '\\',
  '*',
  '?',
  '[',
]);

/** The kind prompt's statement that the embedded diff is the whole change. */
export const KIND_PROMPT_DIFF_COMPLETE =
  'The embedded diff above is the complete change between the base and the candidate head.';

/** The kind prompt's tools sentence: read-only tools only, never a shell command. */
export const KIND_PROMPT_TOOLS_ONLY =
  'Inspect the candidate head only with the read-only tools (read, grep, glob, list). ' +
  'Do not run any shell command: a bash or shell call voids this review whatever the command.';

/** Longest shell command accepted as read-only proof. */
export const MAX_REVIEW_COMMAND_LENGTH = 1000;

/** Longest `-e` pattern accepted for grep/rg. */
const MAX_REVIEW_PATTERN_LENGTH = 200;

/** Relative path word: no `/`-root, no flag, no `..`, no hidden segment but `.lane/…`. */
const PATH_WORD_PATTERN = /^[A-Za-z0-9._/-]+$/;
const ALLOWED_HIDDEN_SEGMENTS: ReadonlySet<string> = new Set(['.lane']);

/**
 * Pattern word: no leading `-`, no quotes, no shell metacharacters. `=` is
 * refused everywhere so `FOO=bar …` prefixes and `--flag=value` never pass.
 */
const PATTERN_WORD_PATTERN = /^[A-Za-z0-9._/@:%#,+^~-]+$/;

/**
 * Ref word: a sha, `HEAD`, `HEAD~<digits>` or a `<ref>..<ref>` / `<ref>...<ref>`
 * range built only from those atoms. A ref atom carries no `/` and no `.`
 * outside the range dots, so a path operand can never pass as a ref: every
 * other operand must satisfy `isPathWord`.
 */
const REF_ATOM = '(?:HEAD(?:~[0-9]+)?|[0-9a-f]{7,40})';
const REF_WORD_PATTERN = new RegExp(`^(?:${REF_ATOM}|${REF_ATOM}\\.{2,3}${REF_ATOM})$`);

function isPathWord(word: string): boolean {
  if (!PATH_WORD_PATTERN.test(word)) {
    return false;
  }
  if (word.startsWith('/') || word.startsWith('-')) {
    return false;
  }
  if (word.includes('..') || word === '.') {
    return false;
  }
  for (const segment of word.split('/')) {
    if (segment.startsWith('.') && !ALLOWED_HIDDEN_SEGMENTS.has(segment)) {
      return false;
    }
  }
  return true;
}

function isPatternWord(word: string): boolean {
  return word.length > 0 && PATTERN_WORD_PATTERN.test(word);
}

function isRefWord(word: string): boolean {
  return REF_WORD_PATTERN.test(word);
}

const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set(['diff', 'log', 'show', 'status']);
const GIT_PLAIN_FLAGS: ReadonlySet<string> = new Set([
  '--stat',
  '--name-only',
  '--name-status',
  '--oneline',
  '-p',
  '-n',
  '--no-color',
  '--no-pager',
]);
const GIT_NUMERIC_FLAG_PATTERN = /^-U[0-9]+$|^-([0-9]+)$/;

/** A plain or numeric git flag accepted as read-only. */
function isReadOnlyGitFlag(word: string): boolean {
  return GIT_PLAIN_FLAGS.has(word) || GIT_NUMERIC_FLAG_PATTERN.test(word);
}

/**
 * One operand of a read-only git command before `--`: a flag word, a ref
 * (except for `status`, which takes no refs), or a path word.
 */
function isReadOnlyGitArg(subcommand: string, word: string): boolean {
  if (word.startsWith('-')) {
    return isReadOnlyGitFlag(word);
  }
  if (subcommand !== 'status' && isRefWord(word)) {
    return true;
  }
  return isPathWord(word);
}

function isReadOnlyGitCommand(words: readonly string[]): boolean {
  const subcommand = words[0];
  if (subcommand === undefined || !GIT_READ_SUBCOMMANDS.has(subcommand)) {
    return false;
  }
  const rest = words.slice(1);
  const dashIndex = rest.indexOf('--');
  // Everything after the first `--` is a path operand; a second `--` there is
  // not a path word and fails, exactly as the linear scan did.
  if (dashIndex >= 0) {
    return (
      rest.slice(0, dashIndex).every((word) => isReadOnlyGitArg(subcommand, word)) &&
      rest.slice(dashIndex + 1).every((word) => isPathWord(word))
    );
  }
  return rest.every((word) => isReadOnlyGitArg(subcommand, word));
}

const GREP_PLAIN_FLAGS: ReadonlySet<string> = new Set(['-n', '-i', '-l', '-c', '-w', '-F', '--no-color', '-r']);

/** A value that may follow `-e` / `-g`: bounded and a pattern word. */
function isValidGrepPatternValue(value: string | undefined): boolean {
  return value !== undefined && value.length <= MAX_REVIEW_PATTERN_LENGTH && isPatternWord(value);
}

/**
 * Consume one flag word of a grep/rg command (only reached before the pattern
 * was seen). Returns the next index and whether the flag supplied the pattern
 * (`-e` does; `-g` is a ripgrep glob, the pattern follows), or `null` when the
 * flag is refused: `-f`/`--file` make the next word a pattern FILE (read from
 * anywhere), and any unrecognised flag is refused outright.
 */
function consumeGrepFlag(
  words: readonly string[],
  index: number,
  word: string,
  isRipgrep: boolean,
): { readonly nextIndex: number; readonly setsPattern: boolean } | null {
  if (word.includes('f') || word === '--file') {
    return null;
  }
  if (GREP_PLAIN_FLAGS.has(word) || /^-[nilcwFr]+$/.test(word)) {
    return { nextIndex: index + 1, setsPattern: false };
  }
  if (word === '-e' || (isRipgrep && word === '-g')) {
    if (!isValidGrepPatternValue(words[index + 1])) {
      return null;
    }
    // `-e` supplies the pattern: every later positional is a FILE and must
    // satisfy the path grammar (`-g` is a ripgrep glob, the pattern follows).
    return { nextIndex: index + 2, setsPattern: word === '-e' };
  }
  if (/^-[ABC]$/.test(word)) {
    const value = words[index + 1];
    if (value === undefined || !/^[0-9]+$/.test(value)) {
      return null;
    }
    return { nextIndex: index + 2, setsPattern: false };
  }
  return null;
}

function isReadOnlyGrepCommand(words: readonly string[], isRipgrep: boolean): boolean {
  let patternSeen = false;
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (word === undefined) {
      return false;
    }
    // Once the pattern was supplied, every remaining word (a flag included) is
    // a FILE and must satisfy the path grammar.
    if (patternSeen) {
      return words.slice(index).every((w) => w !== undefined && isPathWord(w));
    }
    if (word.startsWith('-')) {
      const flag = consumeGrepFlag(words, index, word, isRipgrep);
      if (flag === null) {
        return false;
      }
      if (flag.setsPattern) {
        patternSeen = true;
      }
      index = flag.nextIndex;
      continue;
    }
    if (!isPatternWord(word)) {
      return false;
    }
    patternSeen = true;
    index += 1;
  }
  return patternSeen;
}

const SED_SCRIPT_PATTERN = /^'[0-9]+(?:,[0-9]+)?p'$/;
const LS_FLAGS: ReadonlySet<string> = new Set(['-l', '-a', '-la', '-1']);
const WC_FLAGS: ReadonlySet<string> = new Set(['-l', '-c', '-w']);

function isReadOnlyListCommand(command: string, words: readonly string[]): boolean {
  const flags: ReadonlySet<string> | null =
    command === 'ls' ? LS_FLAGS : command === 'wc' ? WC_FLAGS : null;
  const paths: string[] = [];
  for (const word of words) {
    if (flags !== null && paths.length === 0 && word.startsWith('-')) {
      if (!flags.has(word)) {
        return false;
      }
      continue;
    }
    if (!isPathWord(word)) {
      return false;
    }
    paths.push(word);
  }
  return paths.length > 0;
}

/**
 * True only for a shell command the lane server's `reviewer` agent may run:
 * `git diff|log|show|status`, `grep`, `rg`, `sed -n`, `cat`, `ls` and `wc` in
 * the strict shapes above. Pure and fail-closed: anything unparsable,
 * over-long, carrying a shell metacharacter, an assignment, an unknown flag
 * or an unsafe path is refused. This is a defence-in-depth filter of what a
 * reviewer may run, never a read-only proof: even a command accepted here
 * voids the review's read-only verification.
 */
export function isReadOnlyReviewCommand(command: unknown): boolean {
  if (typeof command !== 'string') {
    return false;
  }
  if (command.length === 0 || command.length > MAX_REVIEW_COMMAND_LENGTH) {
    return false;
  }
  for (const character of command) {
    if (character === '\n' || character === '\t' || character === '\0') {
      return false;
    }
    if (FORBIDDEN_COMMAND_CHARACTERS.has(character)) {
      return false;
    }
  }
  if (command !== command.trim() || command.includes('  ')) {
    return false;
  }
  const words = command.split(' ');
  if (words.some((word) => word === '' || word.includes('='))) {
    return false;
  }
  const first = words[0];
  if (first === undefined || FORBIDDEN_FIRST_WORDS.has(first) || !READ_ONLY_REVIEW_SHELL_COMMANDS.has(first)) {
    return false;
  }
  const rest = words.slice(1);
  switch (first) {
    case 'git':
      return isReadOnlyGitCommand(rest);
    case 'grep':
      return isReadOnlyGrepCommand(rest, false);
    case 'rg':
      return isReadOnlyGrepCommand(rest, true);
    case 'sed':
      return (
        rest.length === 3 &&
        rest[0] === '-n' &&
        rest[1] !== undefined &&
        SED_SCRIPT_PATTERN.test(rest[1]) &&
        rest[2] !== undefined &&
        isPathWord(rest[2])
      );
    case 'cat':
    case 'ls':
    case 'wc':
      return isReadOnlyListCommand(first, rest);
    default:
      return false;
  }
}

/** Recognised event types for review runner stream. Any unrecognised event voids read-only. */
export const RECOGNISED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'step_start',
  'step-start',
  'step_finish',
  'step-finish',
  'text',
  'tool',
  'tool_use',
  'tool_call',
]);

/** Allowed part types for review runner stream parts. Any other part.type voids read-only. */
export const ALLOWED_PART_TYPES: ReadonlySet<string> = new Set([
  'text',
  'tool',
  'step-start',
  'step_start',
  'step-finish',
  'step_finish',
]);

/** Process environment variables that a reviewer subprocess may inherit. */
export const REVIEWER_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SSH_AUTH_SOCK',
];

const FINDING_PATTERN = /^FINDING: ([A-Za-z][\w-]*) (\S+?)(?::(\d+))? (.+)$/i;

/**
 * RV3: reviewer severity words that are not the four declared ones but mean
 * one of them. Anything else is not guessed at: a finding with an unrecognised
 * severity makes the whole reply unparseable (never silently dropped).
 */
const SEVERITY_SYNONYMS: Readonly<Record<string, FindingSeverity>> = {
  blocker: 'blocker',
  major: 'major',
  minor: 'minor',
  nit: 'nit',
  critical: 'blocker',
  severe: 'blocker',
  high: 'major',
  medium: 'major',
  low: 'minor',
  info: 'nit',
  trivial: 'nit',
};

function normalizeSeverity(word: string): FindingSeverity | null {
  const key = word.toLowerCase();
  return Object.prototype.hasOwnProperty.call(SEVERITY_SYNONYMS, key) ? (SEVERITY_SYNONYMS[key] as FindingSeverity) : null;
}

const FILE_REFERENCE = /[\w./-]+\.\w+:\d+/;
const LIST_OR_NUMBER_MARKER = /^(?:[-*+•>]\s+|\d+[.)]\s+)/;
const SEVERITY_TOKEN_SKELETONS: ReadonlySet<string> = new Set([
  'blocker', 'critical', 'major', 'high', 'severe', 'medium', 'minor', 'low', 'nit', 'info', 'trivial',
]);
/** Cyrillic and Greek letters that render like ASCII ones, folded before a severity-word check. */
const LOOKALIKES: Readonly<Record<string, string>> = {
  'а': 'a', 'с': 'c', 'е': 'e', 'о': 'o', 'р': 'p', 'х': 'x', 'у': 'y', 'і': 'i', 'ј': 'j', 'к': 'k', 'м': 'm', 'н': 'h', 'т': 't', 'ѕ': 's', 'ԁ': 'd', 'ɡ': 'g', 'ӏ': 'l', 'ᴎ': 'n',
  'α': 'a', 'ε': 'e', 'ι': 'i', 'ο': 'o', 'ρ': 'p', 'ν': 'v', 'κ': 'k', 'τ': 't', 'η': 'n', 'μ': 'm', 'β': 'b', 'χ': 'x', 'υ': 'u',
};

/** Every markdown emphasis or code character anywhere in the line is removed, whitespace collapsed, then trimmed. */
function normaliseFindingLine(line: string): string {
  return line.replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();
}

/** True when `token` (punctuation trimmed) is a severity word, spelled with ASCII or look-alike letters. */
function isSeverityToken(token: string): boolean {
  const bare = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const folded = [...bare.toLowerCase()].map((ch) => LOOKALIKES[ch] ?? ch).join('');
  return SEVERITY_TOKEN_SKELETONS.has(folded) || folded === 'sev' || folded === 'severity';
}

/**
 * RV3 (Luna rounds 2-3): true when a line that no finding pattern fully parsed
 * still looks like a finding, so the whole reply is refused rather than the
 * line skipped. The line is normalised first (markdown characters removed
 * everywhere, so `maj**or**` is `major`). It is finding-shaped only when it
 * starts with `FINDING`, or with a list or number marker followed by a
 * severity word as the first word, or (no marker) carries a `path:line`
 * reference after a leading severity word. A `path:line` reference alone never
 * makes prose finding-shaped.
 */
function looksLikeUnparsedFinding(trimmedLine: string): boolean {
  // Every shape check runs on the normalised line. A bare `*` bullet is the
  // one marker normalisation would erase, so it is read first.
  const normalised = normaliseFindingLine(trimmedLine);
  const starBullet = /^\*\s+/.exec(trimmedLine);
  const marker = starBullet ?? LIST_OR_NUMBER_MARKER.exec(normalised);
  const body = marker === null ? normalised : normaliseFindingLine(starBullet !== null ? trimmedLine.slice(marker[0].length) : normalised.slice(marker[0].length));
  if (/^FINDING\b/i.test(body) || /^FINDING\b/i.test(normalised)) {
    return true;
  }
  const firstWord = body.split(' ')[0] ?? '';
  if (isSeverityToken(firstWord)) {
    return marker !== null || FILE_REFERENCE.test(trimmedLine);
  }
  // The numbered shape: `N. path:line - severity. summary`.
  const afterTarget = /^\S+ [-–—] (\S+)/.exec(body);
  return marker !== null && afterTarget !== null && isSeverityToken(afterTarget[1] ?? '');
}

/** The findings parsed from a reply, and whether any finding line carried an unrecognised severity. */
interface ParsedFindingLines {
  readonly findings: ReviewFindingRecord[];
  readonly invalid: boolean;
}
export const MAX_RAW_OUTPUT_LENGTH = 20000;

/** Default wall-clock budget for one review run when the caller gives no timeout. */
export const DEFAULT_REVIEW_TIMEOUT_MS = 30 * 60 * 1000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractTextPart(record: Record<string, unknown>): string | null {
  if (record.type !== 'text') {
    return null;
  }
  const part = isPlainRecord(record.part) ? record.part : null;
  if (part !== null) {
    if (part.type !== undefined && part.type !== 'text') {
      return null;
    }
    if (typeof part.text === 'string') {
      return part.text;
    }
  }
  if (typeof record.text === 'string') {
    return record.text;
  }
  return null;
}

function isStepStart(record: Record<string, unknown>): boolean {
  if (record.type === 'step_start' || record.type === 'step-start') {
    return true;
  }
  const part = isPlainRecord(record.part) ? record.part : null;
  if (part !== null && (part.type === 'step_start' || part.type === 'step-start')) {
    return true;
  }
  return false;
}

function isStepFinish(record: Record<string, unknown>): boolean {
  if (record.type === 'step_finish' || record.type === 'step-finish') {
    return true;
  }
  const part = isPlainRecord(record.part) ? record.part : null;
  if (part !== null && (part.type === 'step_finish' || part.type === 'step-finish')) {
    return true;
  }
  return false;
}

function isToolEvent(record: Record<string, unknown>): boolean {
  if (record.type === 'tool' || record.type === 'tool_use' || record.type === 'tool_call') {
    return true;
  }
  const part = isPlainRecord(record.part) ? record.part : null;
  if (part !== null) {
    if (part.type === 'tool' || part.type === 'tool_use' || part.type === 'tool_call') {
      return true;
    }
    if (part.tool !== undefined) {
      return true;
    }
  }
  return false;
}

/** A non-blank tool name from a `tool` field (a string or `{ name }`), else null. */
function toolNameOf(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') {
    return value.trim();
  }
  if (isPlainRecord(value) && typeof value.name === 'string' && value.name.trim() !== '') {
    return value.name.trim();
  }
  return null;
}

/**
 * The tool name an event carries, read from EVERY placement (`part.tool`,
 * `part.name`, `record.tool`, `record.name`); null when none holds one or
 * when the placements disagree, so a `read` in one field cannot hide a
 * `bash` in another (KF-14e Luna pass).
 */
function extractToolName(record: Record<string, unknown>): string | null {
  const part = isPlainRecord(record.part) ? record.part : null;
  const names: string[] = [];
  for (const candidate of [part?.tool, part?.name, record.tool, record.name]) {
    const name = toolNameOf(candidate);
    if (name !== null) {
      names.push(name);
    }
  }
  if (names.length === 0) {
    return null;
  }
  return names.every((name) => name === names[0]) ? names[0] : null;
}

// Lane-written text is a prompt-injection surface: any future embedded
// lane-written text (a full diff, file contents) must go through
// `wrapUntrusted` with a per-prompt nonce, never pasted in directly.
// The 200 characters asked for stay below the parser's `MAX_FINDING_SUMMARY_LENGTH`
// on purpose: a reviewer that runs over a little is still read.
// The contract travels in a prompt with a hard byte cap, next to the diff it
// describes: every word here is paid for by the diff that may be embedded
// beside it, so a rule never repeats what the line above it already says.
export const REVIEW_REPLY_CONTRACT: string =
  'When your review is complete, end your reply with exactly ONE fenced ```json block:\n\n' +
  '```json\n' +
  '{"verdict":"PASS"|"FAIL","findings":[{"severity":"blocker"|"major"|"minor"|"nit","file":"<repo-relative path>","line":<positive int or null>,"summary":"<= 200 chars"}]}\n' +
  '```\n\n' +
  'Reply-contract rules:\n' +
  '- Place this single ```json block at the very end of the reply, with no text after the closing fence and no other ```json block.\n' +
  '- Close it with three backticks on their own line.\n' +
  '- Use "findings":[] when there are no findings (at most 100).\n' +
  '- A "FAIL" verdict must list at least one finding of severity "blocker" or "major": write the reason for the failure as such a finding, on the file it concerns, with "line": null when no single line fits. Findings written only in prose do not count.\n' +
  '- Include exact keys only: "verdict" and "findings", and "severity", "file", "line", "summary" on each finding.\n' +
  '- "file" must be a safe repo-relative path (no leading "/", "-", "~", or "..").\n' +
  '- "line" must be a positive integer or null.\n' +
  '- "summary" must be one non-empty sentence, at most 200 characters, and free of secrets.\n' +
  '- Do not emit free-text VERDICT: or FINDING: lines: the outcome is read only from the ```json block.';

/**
 * What a review whose prompt carries no brief is told about the brief. It is
 * the only trusted text of such a prompt that may name the brief at all.
 */
export const BRIEF_NOT_JUDGED_NOTE: string =
  'This review carries no brief. Whether the change does what its brief asks, or more than it asks, is judged by the separate brief-check review: ' +
  'do not report that here. This excuses no real defect in the change: report one as usual.';

/**
 * Failure-mode checklist of the review kinds that judge the change itself
 * (§3.3). Only a prompt that carries the brief asks about the brief; without
 * it the reviewer gets `BRIEF_NOT_JUDGED_NOTE` and is held to the claims it can see.
 */
export function reviewChecklist(carriesBrief: boolean): string {
  const items = [
    ...(carriesBrief ? ['the change does what the brief asks, nothing more (scope drift);'] : []),
    'claimed checks really pass, or are not claimed' +
      (carriesBrief ? ';' : ' (judge the claims you can see; a claim you were not shown is not a finding);'),
    'imports, APIs and files that do not exist;',
    'state cleared on every exit path;',
    'permissive defaults and fail-open branches;',
    'the architecture rules: the domain is pure, ports live in application, I/O lives in infrastructure;',
    'each finding names a concrete failure scenario.',
  ];
  return [
    ...(carriesBrief ? [] : [BRIEF_NOT_JUDGED_NOTE]),
    'Check every item below and report each item that fails as a finding:',
    ...items.map((item, index) => `(${'abcdefg'.charAt(index)}) ${item}`),
  ].join('\n');
}

/** The question a brief-check review answers, and how it reads the input-boundary line of the brief. */
export const BRIEF_CHECK_QUESTION: string =
  'Does the change satisfy every work-order item of the brief? Report each item the change does not satisfy as a finding.\n\n' +
  INPUT_BOUNDARY_RULE;

/** The checklist of a pre-dispatch brief verification (CO18): the brief is checked against the code, no change exists yet. */
export const BRIEF_VERIFY_CHECKLIST: string = [
  'This is a pre-dispatch verification of the brief itself: no change exists yet, and the candidate head is the base commit the brief was written against.',
  'Check every item below against the repository at the candidate head and report each item that fails as a finding:',
  '(a) the contracts, ports and use-case types the brief names match the code at the base commit;',
  '(b) the keys, request ids, digests and store shapes the brief specifies are deterministic;',
  '(c) the brief keeps the domain pure and makes every refusal fail closed;',
  '(d) every file, symbol, line range and gate command the brief cites exists at the base commit as stated;',
  '(e) the exports and the production composition the brief describes leave no integration gap;',
  '(f) each finding names a concrete defect of the brief, and its "file" is the repository file the brief cites wrongly or would change.',
].join('\n');

/**
 * Known false positives every conductor review prompt (a request with `kind`)
 * carries (RVP1). Trusted, constant text: never interpolated from a request,
 * never placed inside an untrusted block. The CLI and api transports call this
 * one function, so the three transports cannot drift. Without a brief the
 * reviewer cannot know who owns the generated barrel, so that rule does not ask.
 */
export function reviewKnownFalsePositives(carriesBrief: boolean): string {
  return [
    'Known false positive (a fixed reviewer rule, not part of the change under review):',
    'In JavaScript, `$` without the `m` flag matches only at the very end of the input. It does not match before a final newline: /^a$/.test("a\\n") is false. (Python and PCRE differ; with the `m` flag `$` does match before a newline.)',
    'So never report that an exact end-anchored literal pattern, such as /^a$/ or /^foo$/, accepts a trailing newline merely for lacking the `m` flag: that one claim is false. Do report a pattern whose own quantifier or character class consumes the newline before `$`, such as /^[^/]+$/.test("name\\n") or /^[\\s\\S]+$/.test("a\\n") (both true without `m`): state the exact input string and the flags that prove it.',
    carriesBrief
      ? 'A generated barrel (`src/domain/index.ts`) outside the owned files of the brief is wired by the orchestrator: never report a missing re-export there. Report an edit to it only if the brief did not own it.'
      : 'A generated barrel (`src/domain/index.ts`) may be wired by the orchestrator: never report a missing re-export there, nor the mere fact that the change edits it. Do report a defect inside such an edit.',
  ].join('\n');
}

/** The fixed reason a kind with no prompt plan is refused; it never carries the kind value. */
export const UNSUPPORTED_REVIEW_KIND_REASON = 'unsupported review kind';

/**
 * The fixed reason a brief-verify review whose candidate head is not the
 * brief's base commit is refused; it carries no request text.
 */
export const BRIEF_VERIFY_HEAD_BASE_MISMATCH_REASON =
  'a pre-dispatch brief verification requires the candidate head to be the base commit the brief was written against';

/**
 * The fixed reason a brief-verify review with no known base commit is refused;
 * it carries no request text. Without a base commit the head/base comparison
 * cannot run, so the prompt's claim that the candidate head is the brief's
 * base cannot be verified and the review can never pass.
 */
export const BRIEF_VERIFY_BASE_UNKNOWN_REASON =
  'a pre-dispatch brief verification requires a known base commit';

/**
 * What one review kind's prompt needs: the brief, the base..head diff, and its
 * instruction text. `brief` also selects the wording of the checklist and of the
 * known false positives, so no prompt asks about a brief it does not carry.
 */
export interface KindPromptPlan {
  readonly brief: boolean;
  readonly diff: boolean;
  /**
   * Whether the kind's review checks the repository at the candidate head, so
   * the head must be the base commit the brief was written against; a
   * different head, or an unknown base commit, is refused before any read or
   * spawn.
   */
  readonly headIsBase: boolean;
  readonly instructions: string;
}

/** The plan of a kind that judges the change itself: its checklist follows its brief flag. */
function changeReviewPlan(brief: boolean): KindPromptPlan {
  return { brief, diff: true, headIsBase: false, instructions: reviewChecklist(brief) };
}

// `Record<ReviewKind, ...>`: adding a kind to REVIEW_KINDS fails the build here until it gets its own plan.
const KIND_PROMPT_PLANS: Readonly<Record<ReviewKind, KindPromptPlan>> = {
  'brief-check': { brief: true, diff: true, headIsBase: false, instructions: BRIEF_CHECK_QUESTION },
  'brief-verify': { brief: true, diff: false, headIsBase: true, instructions: BRIEF_VERIFY_CHECKLIST },
  'code-review': changeReviewPlan(false),
  'pre-merge': changeReviewPlan(false),
};

/** The plan of a kind, or `null` for anything that is not one of the four kinds (own keys only). */
export function kindPromptPlanOf(kind: unknown): KindPromptPlan | null {
  if (typeof kind !== 'string' || !Object.hasOwn(KIND_PROMPT_PLANS, kind)) {
    return null;
  }
  return KIND_PROMPT_PLANS[kind as ReviewKind];
}

/** The plan of a kind, or the typed refusal: an unknown kind never gets another kind's prompt. */
export function requireKindPromptPlan(kind: unknown): KindPromptPlan {
  const plan = kindPromptPlanOf(kind);
  if (plan === null) {
    throw new ReviewTransportError(UNSUPPORTED_REVIEW_KIND_REASON, 'transport-failed');
  }
  return plan;
}

/** Byte cap for the diff embedded in a kind review prompt. */
export const MAX_OCM_EMBEDDED_DIFF_BYTES = 119_000;

/** The fixed reason a review is refused because the diff under review could not be read. */
export const DIFF_UNAVAILABLE_REASON = 'diff-unavailable';
/** The fixed reason a review is refused because the diff under review exceeded the embedding limit. */
export const DIFF_TRUNCATED_REASON = 'diff-truncated';

/**
 * Byte cap for the whole review prompt (instructions + brief + diff) before it
 * travels as a single `argv` element to `ocm-run` / `opencode run`. Linux caps
 * one argv element at 131,072 bytes; this leaves headroom below that limit.
 */
export const MAX_OCM_PROMPT_BYTES = 125_000;

/** The fixed reason a review is refused because the built prompt exceeded the single-argument limit. */
export const PROMPT_TOO_LARGE_REASON = 'prompt-too-large';

export type DiffEmbedding =
  | { readonly kind: 'embedded'; readonly diff: string }
  | { readonly kind: 'refused'; readonly reason: string };

/**
 * Pure classification of a read diff before a review is sent. A throw, a
 * null, a non-string or a blank read means the change could not be seen; a
 * diff over the embedding cap means the review would judge only part of the
 * change. Either way the review is refused (`unknown`), never sent.
 */
export function classifyDiffForEmbedding(diff: string | null): DiffEmbedding {
  if (typeof diff !== 'string' || diff.trim() === '') {
    return { kind: 'refused', reason: DIFF_UNAVAILABLE_REASON };
  }
  if (Buffer.byteLength(diff, 'utf8') > MAX_OCM_EMBEDDED_DIFF_BYTES) {
    return { kind: 'refused', reason: DIFF_TRUNCATED_REASON };
  }
  return { kind: 'embedded', diff };
}

export function buildReviewPrompt(
  request: RunIndependentReviewRequest,
  nonce: string,
  embeddedDiff?: string | null,
  diffUnavailable?: boolean,
  fixDiff: string | null = null,
): string {
  if (request.kind === undefined) {
    return buildManualReviewPrompt(request, nonce);
  }
  return buildKindReviewPrompt(request, nonce, embeddedDiff, diffUnavailable, fixDiff);
}

/** The prompt a manual review (no kind) receives; byte-for-byte the pre-kind text. */
function buildManualReviewPrompt(request: RunIndependentReviewRequest, nonce: string): string {
  const sections: string[] = [
    `Independent read-only code review for attempt "${request.attemptId}" at candidate head "${request.candidateHeadSha}".`,
    'This review session is strictly read-only. Do not edit, create, delete, or modify any files.',
    UNTRUSTED_INPUT_RULE,
  ];

  if (typeof request.diffSummary === 'string' && request.diffSummary.trim() !== '') {
    const wrappedDiffSummary = wrapUntrusted({
      label: 'diff summary',
      text: request.diffSummary.trim(),
      nonce,
    });
    sections.push(`Diff summary:\n${wrappedDiffSummary}`);
  }

  sections.push('Inspect the code changes and candidate head using read-only tools (read, grep, glob, list).\n' + REVIEW_REPLY_CONTRACT);

  return sections.join('\n\n');
}

/** The brief block of a kind that carries the brief; a missing or blank brief is refused. */
export function briefInstructions(request: RunIndependentReviewRequest, nonce: string, instructions: string): string {
  if (typeof request.briefText !== 'string' || request.briefText.trim() === '') {
    throw new ReviewTransportError(`a ${request.kind} review requires the brief text`, 'transport-failed');
  }
  const wrappedBrief = wrapUntrusted({ label: 'brief', text: request.briefText, nonce });
  return `${BRIEF_INPUT_RULE}\n\nBrief:\n${wrappedBrief}\n\n${instructions}`;
}

/**
 * The prompt a conductor review (a request with `kind`) receives: the header
 * names the kind, the instructions come from the kind's plan, and a kind with
 * no plan is refused. `brief-check` and `brief-verify` carry the frozen brief
 * wrapped as untrusted; `brief-verify` never carries a diff, even when a
 * caller offers one — the worktree sits at the base commit, so there is no
 * change to embed.
 */
function buildKindReviewPrompt(
  request: RunIndependentReviewRequest,
  nonce: string,
  embeddedDiff?: string | null,
  diffUnavailable?: boolean,
  fixDiff: string | null = null,
): string {
  const plan = requireKindPromptPlan(request.kind);
  const sections: string[] = [
    `Independent read-only ${request.kind} review for attempt "${request.attemptId}" at candidate head "${request.candidateHeadSha}".`,
    'This review session is strictly read-only. Do not edit, create, delete, or modify any files.',
    UNTRUSTED_INPUT_RULE,
    reviewKnownFalsePositives(plan.brief),
  ];

  if (typeof request.diffSummary === 'string' && request.diffSummary.trim() !== '') {
    const wrappedDiffSummary = wrapUntrusted({
      label: 'diff summary',
      text: request.diffSummary.trim(),
      nonce,
    });
    sections.push(`Diff summary:\n${wrappedDiffSummary}`);
  }

  sections.push(plan.brief ? briefInstructions(request, nonce, plan.instructions) : plan.instructions);
  if (request.kind === 'code-review' && request.reReview !== undefined) {
    sections.push(renderReReviewSection({ reReview: request.reReview, nonce, headSha: request.candidateHeadSha, fixDiff }));
  }
  sections.push(...reservedScopeSections(request, nonce));
  const offeredDiff = plan.diff ? embeddedDiff : null;

  let diffEmbedded = false;
  if (typeof offeredDiff === 'string' && offeredDiff.trim() !== '') {
    if (Buffer.byteLength(offeredDiff, 'utf8') > MAX_OCM_EMBEDDED_DIFF_BYTES) {
      sections.push('The diff was too large to embed; the read-only tools still work against the candidate head.');
    } else {
      const wrappedDiff = wrapUntrusted({
        label: 'diff',
        text: chunkLongLines(offeredDiff),
        nonce,
      });
      const lineNote = longLineNoteFor(offeredDiff, chunkLongLines(offeredDiff));
      sections.push(`Diff:\n${wrappedDiff}` + (lineNote === '' ? '' : `\n${lineNote}`));
      diffEmbedded = true;
    }
  } else if (plan.diff && diffUnavailable === true) {
    sections.push('The diff was not available; the read-only tools still work against the candidate head.');
  }

  // KF-14f: the prompt never invites the shell. A reviewer that ran one anyway
  // voided its proof on any flag outside the grammar (the first forge-github
  // run parked twice on `not-read-only`); the grammar stays as the safety net.
  sections.push(
    (diffEmbedded ? KIND_PROMPT_DIFF_COMPLETE + ' ' : '') +
      KIND_PROMPT_TOOLS_ONLY + '\n' + REVIEW_REPLY_CONTRACT,
  );

  return sections.join('\n\n');
}

export interface ParsedReviewReply {
  readonly result: EvidenceResultValue;
  readonly findings: ReviewFindingRecord[];
  /** Fixed cause code when `result === 'unknown'`; absent otherwise. */
  readonly unknownReason?: ReviewUnknownReason;
}

/** Bound on how many findings one reply may contribute. */
export const MAX_PARSED_FINDINGS = 1000;
/** Bound on one finding line; a longer line is skipped, never parsed. */
export const MAX_FINDING_LINE_LENGTH = 8192;

/**
 * Every line of `text` that is not inside an echoed `<<<UNTRUSTED ...>>>`
 * block (open marker to its matching close, or to EOF when it never closes)
 * or inside a fenced diff block. Linear over the line count; the scan never
 * backtracks.
 */
export function stripUntrustedEchoBlocks(text: string): string {
  return scanUntrustedEchoBlocks(text).stripped;
}

/**
 * One numbered finding line (`N. \`path:line\` — **severity**. summary` and
 * its documented variants: em/en/ASCII dash, bolded or plain severity, `. `,
 * `: ` or whitespace before the summary, chained extra backticked paths joined
 * by `, `, `, and ` or ` and `). Null when the line carries no numbered
 * finding. Linear: no nested quantifiers, no backtracking.
 */
function parseNumberedFindingLine(trimmedLine: string): {
  readonly firstTarget: string;
  readonly extraTargets: string;
  readonly severity: FindingSeverity | null;
  readonly summaryText: string;
} | null {
  const prefixMatch = /^(\d+)\.\s+(.*)$/.exec(trimmedLine);
  if (prefixMatch === null) {
    return null;
  }
  const remainder = prefixMatch[2] ?? '';
  if (!remainder.startsWith('`')) {
    return null;
  }
  const firstMatch = /^`([^`\s]+)`/.exec(remainder);
  if (firstMatch === null) {
    return null;
  }
  const firstTarget = firstMatch[1] ?? '';
  let index = firstMatch[0].length;
  let extraTargets = '';
  for (;;) {
    const chainMatch = /^(?:\s*,\s*|\s*,\s+and\s+|\s+and\s+)`([^`\s]+)`/.exec(remainder.slice(index));
    if (chainMatch === null) {
      break;
    }
    extraTargets += chainMatch[0];
    index += chainMatch[0].length;
  }
  const tail = remainder.slice(index);
  const tailMatch = /^\s+(?:—|–|-)\s+(?:\*\*([A-Za-z][\w-]*)\*\*|(blocker|major|minor|nit|critical|high))(?:\.\s+|:\s+|\s+)(.+)$/i.exec(tail);
  if (tailMatch === null) {
    return null;
  }
  return {
    firstTarget,
    extraTargets: extraTargets.trim(),
    severity: normalizeSeverity(tailMatch[1] ?? tailMatch[2] ?? ''),
    summaryText: tailMatch[3] ?? '',
  };
}

/** The target `path[:line]` (a `-` is no file; a line range keeps its first number), split into filePath and line. */
function targetOf(firstTarget: string): { readonly filePath: string | null; readonly line: number | null } {
  const match = /^(.+?)(?::(\d+)(?:[-–]\d+)?)?$/.exec(firstTarget);
  const rawPath = match?.[1] ?? '';
  const filePath = rawPath === '-' ? null : rawPath;
  const rawLine = match?.[2];
  const parsedLine = rawLine === undefined ? null : Number.parseInt(rawLine, 10);
  const line =
    parsedLine !== null && Number.isSafeInteger(parsedLine) && parsedLine >= 1 ? parsedLine : null;
  return { filePath, line };
}

/** One parsed finding, numbered in order of appearance. */
function buildFindingRecord(
  findingIndex: number,
  severity: FindingSeverity,
  summary: string,
  filePath: string | null,
  line: number | null,
): ReviewFindingRecord {
  return {
    findingId: `review-${findingIndex + 1}`,
    severity,
    summary,
    filePath,
    line,
    state: 'unresolved',
    dispositionReason: null,
    dispositionEvidenceRef: null,
  };
}

/**
 * One finding line of a reply: a `FINDING:` line, a numbered finding line, or
 * a non-finding line (`finding: null`). `invalid` marks a line that carries a
 * finding the parser cannot fully read (an unrecognised severity, or a line
 * that merely looks like a finding), which refuses the whole reply.
 */
function parseSingleFindingLine(
  trimmedLine: string,
  nextIndex: number,
): { readonly finding: ReviewFindingRecord | null; readonly invalid: boolean } {
  const findingMatch = FINDING_PATTERN.exec(trimmedLine);
  if (findingMatch !== null) {
    const findingSeverity = normalizeSeverity(findingMatch[1]);
    if (findingSeverity === null) {
      return { finding: null, invalid: true };
    }
    return {
      finding: buildFindingRecord(
        nextIndex,
        findingSeverity,
        findingMatch[4].trim(),
        findingMatch[2] === '-' ? null : findingMatch[2],
        findingMatch[3] === undefined ? null : Number.parseInt(findingMatch[3], 10),
      ),
      invalid: false,
    };
  }
  const numbered = parseNumberedFindingLine(trimmedLine);
  if (numbered !== null) {
    if (numbered.severity === null) {
      return { finding: null, invalid: true };
    }
    const { filePath, line } = targetOf(numbered.firstTarget);
    const summary =
      numbered.extraTargets === ''
        ? numbered.summaryText.trim()
        : `${numbered.extraTargets} — ${numbered.summaryText.trim()}`;
    return {
      finding: buildFindingRecord(nextIndex, numbered.severity, summary, filePath, line),
      invalid: false,
    };
  }
  return { finding: null, invalid: looksLikeUnparsedFinding(trimmedLine) };
}

/** Every finding line of `text`, numbered in order. */
function parseFindingLines(text: string): ParsedFindingLines {
  const findings: ReviewFindingRecord[] = [];
  let invalid = false;
  // Echoed untrusted blocks (a repeated diff or brief) and fenced diff blocks
  // are data the reviewer was handed, never its findings: they are stripped
  // before any line is parsed.
  const stripped = stripUntrustedEchoBlocks(text);
  for (const rawLine of stripped.split(/\r?\n/)) {
    if (findings.length >= MAX_PARSED_FINDINGS) {
      break;
    }
    // A pathological single line stays bounded: overlong lines are skipped.
    if (rawLine.length > MAX_FINDING_LINE_LENGTH) {
      continue;
    }
    const parsed = parseSingleFindingLine(rawLine.trim(), findings.length);
    if (parsed.finding !== null) {
      findings.push(parsed.finding);
    }
    if (parsed.invalid) {
      invalid = true;
    }
  }
  return { findings, invalid };
}

/**
 * The verdict on the last non-empty line of the whole joined answer, or null
 * when that line carries none. The argument is always the whole answer (every
 * text part joined in order), never a single part or a pre-extracted verdict
 * snippet.
 *
 * Removed with RV5 (F153): free-text `VERDICT:` matching is gone. The outcome
 * is read only from a single schema-valid trailing ```json block, so both
 * parsers below delegate to one structured parse.
 */

/** Bounded diagnostic findings of a free-text-only reply (RV5): each entry is screened, capped, and renumbered. */
function boundedFallbackFindings(parsed: ParsedFindingLines): ReviewFindingRecord[] {
  const findings: ReviewFindingRecord[] = [];
  for (const finding of parsed.findings) {
    if (findings.length >= MAX_STRUCTURED_FINDINGS) {
      break;
    }
    const summary = finding.summary;
    if (summary.length > MAX_FINDING_SUMMARY_LENGTH) {
      continue;
    }
    if (isWholeValuePlaceholder(summary) || containsReviewSecretShape(summary)) {
      continue;
    }
    if (finding.filePath !== null && !isSafeRelativeFilePath(finding.filePath)) {
      continue;
    }
    findings.push({ ...finding, findingId: `review-${findings.length + 1}` });
  }
  return findings;
}

/**
 * CB35: metadata only of an answer that could not be read: its length and a sha256 of its text,
 * set only for an `unparseable-verdict-*` result. No text of the answer is ever kept, so nothing
 * a model or a brief echo said can reach a stored record. The reason code itself is the parser's
 * own closed `unknownReason`.
 */
export function unreadableMetadata(
  text: string,
  result: string,
  unknownReason: string | undefined,
): { unreadableLength?: number; unreadableSha256?: string } {
  if (result !== 'unknown' || typeof unknownReason !== 'string' || !unknownReason.startsWith('unparseable-verdict') || typeof text !== 'string' || text.length === 0) {
    return {};
  }
  return { unreadableLength: text.length, unreadableSha256: createHash('sha256').update(text, 'utf8').digest('hex') };
}

/** The outcome of one json answer body, or `null` when it is not a valid answer. */
function readAnswerJson(jsonText: string): ParsedReviewReply | null {
  // RV2: `JSON.parse` silently keeps the last value of a duplicate key, so
  // the exact `jsonText` handed to `JSON.parse` is first scanned for
  // duplicate object keys at any depth; a duplicate is a malformed answer.
  const duplicateKeyCheck = checkJsonDuplicateKeys(jsonText);
  if (!duplicateKeyCheck.ok) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const validated = validateReviewAnswerObject(parsed);
  if (!validated.ok) {
    return null;
  }
  const findings: ReviewFindingRecord[] = validated.value.findings.map(
    (entry, index): ReviewFindingRecord => ({
      findingId: `review-${index + 1}`,
      severity: entry.severity,
      summary: entry.summary.trim(),
      filePath: entry.file,
      line: entry.line,
      state: 'unresolved',
      dispositionReason: null,
      dispositionEvidenceRef: null,
    }),
  );
  // Severities decide first, then the verdict: a blocker or major fails even
  // on a PASS verdict; minors/nits ride a pass even on a FAIL verdict; a
  // FAIL with zero findings stays unknown.
  if (findings.some((finding) => finding.severity === 'blocker' || finding.severity === 'major')) {
    return { result: 'fail', findings };
  }
  if (findings.length > 0) {
    return { result: 'pass', findings };
  }
  if (validated.value.verdict === 'PASS') {
    return { result: 'pass', findings: [] };
  }
  return { result: 'unknown', findings: [], unknownReason: 'no-findings-on-fail' };
}

/**
 * The one shared structured parser (RV5, F153): the outcome comes only from a
 * single schema-valid trailing ```json block outside every echoed untrusted
 * / diff block. Blank replies are `empty`; free text, several json blocks,
 * schema violations, oversized replies and malformed json all refuse to
 * `unparseable-verdict` — free text never parses to `pass` or `fail`, it only
 * contributes bounded diagnostic findings onto the `unknown` result. The
 * second parameter (`_ignoredVerdictText`) has no effect on the parse; it is
 * kept only so existing callers compile.
 */
function parseStructuredReviewReply(text: string, _ignoredVerdictText?: string): ParsedReviewReply {
  // CB7: every non-empty refusal carries a per-label cause token
  // (`unparseable-verdict-<label>`); the label is computed by the pure
  // classifier from the same reply text and is a fixed token, never review
  // text. The plain `empty` and `no-findings-on-fail` codes are unchanged.
  const unparseable = (label: UnreadableReviewAnswerLabel): ParsedReviewReply => ({
    result: 'unknown',
    findings: [],
    unknownReason: `unparseable-verdict-${label}` as ReviewUnknownReason,
  });
  if (
    typeof text !== 'string' ||
    (_ignoredVerdictText !== undefined && typeof _ignoredVerdictText !== 'string') ||
    text.length > MAX_REVIEW_REPLY_LENGTH
  ) {
    return unparseable(classifyUnreadableReviewAnswer(text));
  }
  if (text.trim() === '') {
    return { result: 'unknown', findings: [], unknownReason: 'empty' };
  }
  // RV2: an echoed untrusted block (the reviewer repeating the diff or brief)
  // is data, so any ```json block inside it is stripped before fence extraction
  // and therefore ignored. An unclosed block anywhere is a malformed answer.
  const scanned = scanUntrustedEchoBlocks(text);
  if (scanned.unclosed) {
    return unparseable(classifyUnreadableReviewAnswer(text));
  }
  const fence = extractSingleTrailingJsonFence(scanned.stripped);
  if (fence.kind === 'none') {
    // Free text with zero json blocks: keep the parsed finding lines only as
    // bounded, screened diagnostics on an `unknown` result. Free text never
    // yields `pass` or `fail`.
    return {
      result: 'unknown',
      findings: boundedFallbackFindings(parseFindingLines(scanned.stripped)),
      unknownReason: `unparseable-verdict-${classifyUnreadableReviewAnswer(text)}` as ReviewUnknownReason,
    };
  }
  if (fence.kind === 'invalid') {
    // A damaged closing fence may block, never pass: only a complete answer
    // whose own severities make it a `fail` is used, all else stays unread.
    const body = extractUnclosedTrailingJsonBody(scanned.stripped);
    const answer = body === null ? null : readAnswerJson(body);
    return answer?.result === 'fail' ? answer : unparseable(classifyUnreadableReviewAnswer(text));
  }
  return readAnswerJson(fence.jsonText) ?? unparseable(classifyUnreadableReviewAnswer(text));
}

/**
 * Findings and outcome both come from `text`, the whole answer (every text
 * part joined in order): one structured parse for every answer shape (RV5).
 * The second parameter (`_ignoredVerdictText`) has no effect on the parse; it
 * is kept only so existing callers compile.
 */
export function parseReviewReply(text: string, _ignoredVerdictText?: string): ParsedReviewReply {
  return parseStructuredReviewReply(text, _ignoredVerdictText);
}

/**
 * Strict parsing for conductor replies (a request with `kind`). Since RV5
 * (F153) this is the same structured parse as `parseReviewReply`: the outcome
 * comes only from a single schema-valid trailing ```json block. The second
 * parameter (`_ignoredVerdictText`) has no effect; it is kept only so
 * existing callers compile.
 */
export function parseReviewReplyStrict(text: string, _ignoredVerdictText?: string): ParsedReviewReply {
  return parseStructuredReviewReply(text, _ignoredVerdictText);
}

export function buildReviewerEnv(
  options: Pick<
    OcmReviewTransportOptions,
    'remotePort' | 'remoteHost' | 'hostMode' | 'authFile'
  >,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of REVIEWER_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.OCM_REMOTE_PORT = String(options.remotePort);
  if (options.hostMode === 'installation') {
    // An empty OCM_HOST means a local host is dialled directly. Never read
    // process.env.OCM_HOST in installation mode.
    env.OCM_HOST = options.remoteHost ?? '';
    if (typeof options.authFile === 'string' && options.authFile.trim() !== '') {
      env.OPENCODE_AUTH_FILE = options.authFile.trim();
    }
  } else {
    const host = options.remoteHost ?? (process.env.OCM_HOST?.trim() || undefined);
    if (host !== undefined && host !== '') {
      env.OCM_HOST = host;
    }
  }
  return env;
}

function defaultNonce(): string {
  return randomBytes(16).toString('hex');
}

/**
 * The default review spawn: runs `bin/ocm-run` through `runSpawnOutcome`
 * under the review budget, the review output cap, and a 15 s kill grace.
 * The grace is the time `bin/ocm-run`'s TERM trap needs to abort the
 * server-side session (two HTTP round trips: `ocm_stop`/`ocm_abort`)
 * before the process tree is SIGKILLed; a shorter grace would leave the
 * reviewer session running and the worktree busy (exit 75) for a retry.
 * Limit: with an unresponsive server ocm-run's trap can need more than 15 s (one 8 s curl per call),
 * so SIGKILL may still land before the abort; a hung server cannot be aborted anyway.
 */
export const REVIEW_KILL_GRACE_MS = 15 * 1000;

export async function defaultSpawn(
  file: string,
  args: readonly string[],
  env: Record<string, string>,
  options?: { readonly timeoutMs: number },
  runner: typeof runSpawnOutcome = runSpawnOutcome,
): Promise<OcmReviewTransportSpawnResult> {
  const outcome = await runner(file, args, {
    env,
    timeoutMs: options?.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
    maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
    killGraceMs: REVIEW_KILL_GRACE_MS,
  });
  const timedOut = outcome.error !== undefined && /timed?\s*out|timeout/i.test(outcome.error);
  return {
    exitCode: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr !== '' ? outcome.stderr : outcome.error ?? '',
    ...(timedOut ? { timedOut: true } : {}),
    ...(outcome.errorCode !== undefined ? { errorCode: outcome.errorCode } : {}),
  };
}

/**
 * RV5 (Fable, F157 hand fix): a stream-format answer is accepted only after the
 * stream finished. Without a `step_finish` event the run was cut short, and no
 * verdict is read from it, PASS or otherwise: the answer is `unknown`
 * (`stream-incomplete`). Plain-text answers from other transports never come
 * through here; they are parsed directly by parseReviewReplyStrict. Every
 * step emits its own finish, so the test is that the LAST step started also
 * finished: an earlier step's finish does not cover a step cut short.
 */
function isStreamCutBeforeFinish(hasStepFinish: boolean, lastStepOpen: boolean): boolean {
  return !hasStepFinish || lastStepOpen;
}

/** The fixed raw output of a stream the grammar refused (RVG2). */
export const STREAM_GRAMMAR_REASON = 'stream-grammar';

/**
 * RVG2: the result of a reviewer stream no verdict is read from. The fixed
 * reason travels as the raw output; the result is always `unknown`.
 */
function refusedStreamResult(
  reason: 'stream-incomplete' | typeof STREAM_GRAMMAR_REASON,
  readOnlyVerified: boolean,
): IndependentReviewTransportResult {
  return {
    rawOutput: reason,
    readOnlyVerified,
    result: 'unknown',
    findings: [],
    completedAtIso: new Date().toISOString(),
  };
}

/**
 * Steps 0–2: the request/configuration refusals. A `none` route, a kind with
 * no prompt plan, a `headIsBase` kind whose head is not the base commit (or
 * whose base commit is unknown), a reviewer-model mismatch, and an option
 * that would travel as a leading `-` argv element are all refused before any
 * read or spawn. Returns the kind plan (`undefined` for a manual review,
 * which keeps the manual prompt).
 */
function validateTransportRequest(
  options: OcmReviewTransportOptions,
  request: RunIndependentReviewRequest,
): KindPromptPlan | undefined {
  // 0. A `none` route refuses before any work (KF-14a): the route's code is
  // the fixed reason; an absent code (an older locator) is route-unresolved.
  if (options.route !== undefined && options.route.kind === 'none') {
    throw new ReviewTransportError(options.route.reason, options.route.code ?? 'route-unresolved');
  }

  // 0b. A kind with no prompt plan is refused before any read or spawn; a
  // manual review (no kind) has no plan and keeps the manual prompt.
  const kindPlan = request.kind === undefined ? undefined : requireKindPromptPlan(request.kind);

  // 0c. A plan whose review checks the repository at the candidate head
  // (no change exists yet) requires that head to be the base commit the
  // brief was written against. A different head is refused before any read
  // or spawn, so a review of a head the brief does not describe can never
  // pass. Without a known base commit there is nothing to compare against,
  // so the review is refused too: an unverifiable claim is never a pass.
  if (kindPlan !== undefined && kindPlan.headIsBase) {
    if (options.baseCommit === undefined) {
      throw new ReviewTransportError(BRIEF_VERIFY_BASE_UNKNOWN_REASON, 'transport-failed');
    }
    if (request.candidateHeadSha !== options.baseCommit) {
      throw new ReviewTransportError(BRIEF_VERIFY_HEAD_BASE_MISMATCH_REASON, 'transport-failed');
    }
  }

  // 1. Verify reviewer model matches options.model
  if (request.reviewerModel !== options.model) {
    throw new ReviewTransportError(
      `reviewer model mismatch: request specified "${request.reviewerModel}" but transport configured for "${options.model}"`,
      'transport-failed',
    );
  }

  // 2. Reject options starting with '-'
  rejectLeadingDashOption(options.model, 'model');
  rejectLeadingDashOption(options.agent, 'agent');
  rejectLeadingDashOption(options.variant, 'variant');

  return kindPlan;
}

/** An option that would travel as a leading `-` argv element is refused. */
function rejectLeadingDashOption(value: string | undefined, label: string): void {
  if (value === undefined) {
    return;
  }
  if (value.startsWith('-') || value.trim().startsWith('-')) {
    throw new ReviewTransportError(`invalid ${label}: "${value}" starts with "-"`, 'transport-failed');
  }
}

/**
 * Step 3 (first half): resolve the review directory and refuse a null, a
 * non-string, an empty string, or a string that would travel as a leading
 * `-` argv element — all before any head read or spawn.
 */
async function resolveAndVerifyReviewDir(
  options: OcmReviewTransportOptions,
  request: RunIndependentReviewRequest,
): Promise<string> {
  const dir = await options.resolveReviewDir(request);
  if (dir === null || typeof dir !== 'string' || dir.trim() === '') {
    throw new ReviewTransportError(`failed to resolve review directory for attempt ${request.attemptId}`, 'transport-failed');
  }
  if (dir.startsWith('-') || dir.trim().startsWith('-')) {
    throw new ReviewTransportError(`invalid review directory: "${dir}" starts with "-"`, 'transport-failed');
  }
  return dir;
}

/**
 * Step 3 (second half): the one pre-review head read. A head that is not the
 * candidate head is refused before the idle wait or the review, so a review
 * of a worktree the request does not describe never runs.
 */
async function readHeadBeforeReview(
  options: OcmReviewTransportOptions,
  request: RunIndependentReviewRequest,
  dir: string,
): Promise<string | null> {
  const before = await options.readHead(dir);
  if (before !== request.candidateHeadSha) {
    throw new ReviewTransportError(
      `head mismatch before review: expected ${request.candidateHeadSha}, found ${String(before)} in ${dir}`,
      'transport-failed',
    );
  }
  return before;
}

/**
 * The failure code of a non-zero spawn exit. `timedOut` is read (through
 * `spawnTimedOut`) BEFORE the `errorCode` getter is touched, so a stateful
 * getter cannot change the failure classification; a permanent spawn errno
 * is `transport-failed`, anything else `transport`.
 */
function classifySpawnFailureCode(
  errorCode: unknown,
  timedOut: boolean,
): 'timeout' | 'transport-failed' | 'transport' {
  if (timedOut) {
    return 'timeout';
  }
  return typeof errorCode === 'string' && PERMANENT_SPAWN_ERRNOS.has(errorCode)
    ? 'transport-failed'
    : 'transport';
}

/**
 * Step 4 (RV4): before the review, prove the worktree is idle with
 * `ocm-run --wait --dir <dir>` under the review budget. `--wait` exits 0
 * when idle (two reads) and 75 when a session still runs past
 * `OCM_WAIT_MAX`; a cut-short wait (a timeout) writes no review intent, so
 * the next pass can dispatch. Exit 75 or `timedOut` is `seat-busy`; any
 * other non-zero exit, an unreadable exit code or a thrown spawn classifies
 * as `timeout`, `transport-failed` (a permanent spawn errno) or `transport`.
 * None of these spawn the review.
 */
async function runWaitForIdleSeat(
  options: OcmReviewTransportOptions,
  dir: string,
  reviewEnv: Record<string, string>,
  timeoutMs: number,
): Promise<void> {
  const waitSpawnFn = options.spawn ?? defaultSpawn;
  let waitResult: OcmReviewTransportSpawnResult;
  try {
    waitResult = await waitSpawnFn(options.ocmRunBin, ['--wait', '--dir', dir], {
      ...reviewEnv,
      OCM_WAIT_MAX: String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    }, { timeoutMs });
  } catch (error) {
    // RV4: a thrown spawn classifies as `timeout`, `transport-failed` (a
    // permanent spawn errno) or `transport`. Its message is never passed
    // through — it may carry a secret or a path — and a typed
    // ReviewTransportError thrown by the spawn is classified like any other
    // throw, never rethrown with its own code or message.
    throw new ReviewTransportError(
      'reviewer process failed',
      classifySpawnErrorCode(error),
      transportFailureDiagnostic(error),
    );
  }
  const waitExitCode = safeRead(() => waitResult.exitCode);
  if (waitExitCode === 75 || safeRead(() => waitResult.timedOut === true) === true) {
    throw new ReviewTransportError('review seat busy', 'seat-busy', spawnDiagnosticOf(waitResult));
  }
  if (waitExitCode !== 0) {
    // The timeout state is read before the errorCode getter is touched.
    const waitTimedOut = spawnTimedOut(waitResult);
    const waitErrorCode = safeRead(() => waitResult.errorCode);
    throw new ReviewTransportError(
      `reviewer process failed with exit code ${String(waitExitCode)}`,
      classifySpawnFailureCode(waitErrorCode, waitTimedOut),
      spawnDiagnosticOf(waitResult),
    );
  }
}

/**
 * The shared refusal outcome of a review that is not sent: one further head
 * read after the decision, then `unknown` with the fixed reason as the raw
 * output. Read-only verification holds only when both head reads saw the
 * candidate head.
 */
async function unknownRefusalAfterHeadRead(
  options: OcmReviewTransportOptions,
  dir: string,
  request: RunIndependentReviewRequest,
  before: string | null,
  rawOutput: string,
): Promise<IndependentReviewTransportResult> {
  const after = await options.readHead(dir);
  return {
    rawOutput,
    readOnlyVerified: before === request.candidateHeadSha && after === request.candidateHeadSha,
    result: 'unknown',
    findings: [],
    completedAtIso: new Date().toISOString(),
  };
}

/**
 * Step 5: the embedded diff of a kind review, read after the pre-review head
 * read so the reviewer does not need a shell to see the change. A manual
 * review (no kind) and a `brief-verify` review embed no diff: the worktree
 * sits at the base commit, so there is no change to embed. A missing diff
 * source, a thrown or blank read, or a diff over the embedding cap refuses
 * the review (`unknown`) with one further head read.
 */
async function resolveEmbeddedDiff(
  options: OcmReviewTransportOptions,
  request: RunIndependentReviewRequest,
  kindPlan: KindPromptPlan | undefined,
  dir: string,
  before: string | null,
): Promise<
  | { readonly ok: true; readonly embeddedDiff: string | null }
  | { readonly ok: false; readonly refusal: IndependentReviewTransportResult }
> {
  if (kindPlan === undefined || !kindPlan.diff) {
    return { ok: true, embeddedDiff: null };
  }
  // F68: a kind review with no diff source is refused exactly like an
  // unreadable diff: a review that cannot see the change can still answer
  // PASS, so the transport refuses before the prompt and the spawn.
  if (options.baseCommit === undefined || options.readDiff === undefined) {
    return {
      ok: false,
      refusal: await unknownRefusalAfterHeadRead(options, dir, request, before, DIFF_UNAVAILABLE_REASON),
    };
  }
  // CRI C6: the diff is computed against the run's recorded base, or not at all. The mismatch is
  // thrown typed so the journal names it; it never becomes a review verdict.
  const base = await resolveReviewBase(
    {
      baseCommit: options.baseCommit,
      ...(options.verifyBase !== undefined ? { verifyBase: options.verifyBase } : {}),
      ...(options.reprepare !== undefined ? { reprepare: options.reprepare } : {}),
    },
    request.candidateHeadSha,
  );
  if (base === null) {
    throw new ReviewTransportError('The workspace base is not the run\'s recorded base', 'review-base-mismatch');
  }
  // A thrown read is a missing diff: classify the read result uniformly.
  let read: string | null = null;
  try {
    read = await options.readDiff(base, request.candidateHeadSha);
  } catch {
    read = null;
  }
  const embedding = classifyDiffForEmbedding(read);
  if (embedding.kind === 'refused') {
    // F68: a review that cannot see the change is never a pass. The
    // transport refuses here instead of sending a review that could pass
    // without the diff. `unknown` is the outcome the callers treat as
    // not-accepted, and the fixed reason travels as the raw output.
    return {
      ok: false,
      refusal: await unknownRefusalAfterHeadRead(options, dir, request, before, embedding.reason),
    };
  }
  return { ok: true, embeddedDiff: embedding.diff };
}


/** Step 5: the review spawn argv; the prompt travels as one final element. */
function buildReviewArgv(options: OcmReviewTransportOptions, dir: string, prompt: string): string[] {
  return [
    '--dir',
    dir,
    '--agent',
    options.agent,
    '-m',
    options.model,
    ...(options.variant ? ['--variant', options.variant] : []),
    '--format',
    'json',
    prompt,
  ];
}

/**
 * Step 6: spawn the runner process. A thrown spawn classifies like any other
 * throw (`timeout`, `transport-failed` for a permanent spawn errno, else
 * `transport`); a typed ReviewTransportError thrown by the spawn does not
 * travel as-is — its message could expose a secret or a path, and its code
 * would bypass the thrown-spawn classification; the fixed message travels
 * instead. Exit 75 that is not a timeout means the worktree is busy too;
 * any other non-zero or null exit code throws with the classified code.
 */
async function runReviewSpawn(
  options: OcmReviewTransportOptions,
  argv: readonly string[],
  reviewEnv: Record<string, string>,
  timeoutMs: number,
): Promise<OcmReviewTransportSpawnResult> {
  const spawnFn = options.spawn ?? defaultSpawn;
  let spawnResult: OcmReviewTransportSpawnResult;
  try {
    spawnResult = await spawnFn(options.ocmRunBin, argv, reviewEnv, {
      timeoutMs,
    });
  } catch (error) {
    throw new ReviewTransportError(
      'reviewer process failed',
      classifySpawnErrorCode(error),
      transportFailureDiagnostic(error),
    );
  }
  const spawnExitCode = safeRead(() => spawnResult.exitCode);
  if (spawnExitCode === 0) {
    return spawnResult;
  }
  // The timeout state is read before the errorCode getter is touched.
  const timedOut = spawnTimedOut(spawnResult);
  const diagnostic = spawnDiagnosticOf(spawnResult);
  if (spawnExitCode === 75 && !timedOut) {
    // RV4: an exit 75 from the review spawn that is not a timeout means the
    // worktree is busy too. The fixed message carries no stderr and no path.
    throw new ReviewTransportError('review seat busy', 'seat-busy', diagnostic);
  }
  const spawnErrorCode = safeRead(() => spawnResult.errorCode);
  throw new ReviewTransportError(
    `reviewer process failed with exit code ${String(spawnExitCode)}`,
    classifySpawnFailureCode(spawnErrorCode, timedOut),
    diagnostic,
  );
}

/** The read-only proof accumulated over the stdout stream (step 7). */
interface StreamInspectState {
  readOnlyVoided: boolean;
  hasInvalidJsonStreamLine: boolean;
  hasStepStart: boolean;
  hasStepFinish: boolean;
  lastStepOpen: boolean;
  toolNames: string[];
}

/**
 * The record-shape checks of one stream event: an unrecognised `type`, a
 * non-record `part`, or a `part.type` outside the allow-list voids the
 * read-only proof.
 */
function recordShapeVoided(parsed: Record<string, unknown>): boolean {
  if (typeof parsed.type !== 'string' || !RECOGNISED_EVENT_TYPES.has(parsed.type)) {
    return true;
  }
  if (parsed.part !== undefined) {
    if (!isPlainRecord(parsed.part)) {
      return true;
    }
    if (
      parsed.part.type !== undefined &&
      (typeof parsed.part.type !== 'string' || !ALLOWED_PART_TYPES.has(parsed.part.type))
    ) {
      return true;
    }
  }
  return false;
}

/** The tool event of one stream record: an unreadable or non-read-only tool voids the proof. */
function inspectToolEvent(parsed: Record<string, unknown>, state: StreamInspectState): void {
  const toolName = extractToolName(parsed);
  if (toolName === null) {
    state.readOnlyVoided = true;
    return;
  }
  state.toolNames.push(toolName);
  // F68: the prompt voids any shell call whatever the command, so no
  // command is read: the four read-only tools keep the proof and every
  // other tool (bash and shell included, `git status` included, an
  // unreadable command included) voids it.
  if (!READ_ONLY_REVIEW_TOOLS.has(toolName)) {
    state.readOnlyVoided = true;
  }
}

/**
 * Step 7 for one stdout line. Every non-blank line is scanned for duplicate
 * keys and invalid JSON at the stream length cap before `JSON.parse` sees it
 * (RV2b); a refused line is a `stream-grammar` refusal, not an
 * `unparseable-verdict`. Exactly one `JSON.parse` call; the parse loop never
 * throws.
 */
function inspectStreamEvent(line: string, state: StreamInspectState): void {
  const trimmed = line.trim();
  if (trimmed === '') {
    return;
  }
  const lineCheck = checkJsonDuplicateKeys(trimmed, MAX_REVIEW_STREAM_LENGTH);
  if (!lineCheck.ok) {
    state.readOnlyVoided = true;
    state.hasInvalidJsonStreamLine = true;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    state.readOnlyVoided = true;
    return;
  }
  if (!isPlainRecord(parsed)) {
    state.readOnlyVoided = true;
    return;
  }

  if (recordShapeVoided(parsed)) {
    state.readOnlyVoided = true;
  }

  if (isStepStart(parsed)) {
    state.hasStepStart = true;
    state.lastStepOpen = true;
  }

  if (isStepFinish(parsed)) {
    state.hasStepFinish = true;
    state.lastStepOpen = false;
  }

  if (isToolEvent(parsed)) {
    inspectToolEvent(parsed, state);
  }
}

/** Step 7 over the whole stdout stream: the read-only proof of the review. */
function inspectReviewStream(streamText: string): StreamInspectState {
  const state: StreamInspectState = {
    readOnlyVoided: false,
    hasInvalidJsonStreamLine: false,
    hasStepStart: false,
    hasStepFinish: false,
    lastStepOpen: false,
    toolNames: [],
  };
  for (const rawLine of streamText.split(/\r?\n/)) {
    inspectStreamEvent(rawLine, state);
  }
  return state;
}

/**
 * Step 8: read-only verification holds when the stream kept the proof and
 * both head reads (before and after the review) saw the candidate head.
 */
function readOnlyVerifiedOf(
  state: StreamInspectState,
  before: string | null,
  after: string | null,
  request: RunIndependentReviewRequest,
): boolean {
  return (
    !state.readOnlyVoided &&
    state.hasStepStart &&
    before === request.candidateHeadSha &&
    after === request.candidateHeadSha
  );
}

/**
 * Step 9: the verdict, findings, and raw output of a stream the read-only
 * proof kept. A stream cut before its `step_finish`, a stream line the
 * duplicate-key scan refused (RV2b), or a stream the strict grammar rejects
 * (RVG2) is `unknown` with the fixed reason — never a pass or a fail.
 */
function buildReviewOutcome(
  request: RunIndependentReviewRequest,
  streamText: string,
  state: StreamInspectState,
  readOnlyVerified: boolean,
): IndependentReviewTransportResult {
  if (isStreamCutBeforeFinish(state.hasStepFinish, state.lastStepOpen)) {
    return refusedStreamResult('stream-incomplete', readOnlyVerified);
  }
  // RV2b: a stream line the duplicate-key scan refused (duplicate key,
  // invalid escape, raw control character, or a line over the stream cap)
  // is a stream-grammar refusal, never an `unparseable-verdict`.
  if (state.hasInvalidJsonStreamLine) {
    return refusedStreamResult(STREAM_GRAMMAR_REASON, readOnlyVerified);
  }
  // RVG2: the verdict text is read only from a stream the strict grammar accepts.
  const grammar = parseReviewStreamGrammar(streamText);
  if (!grammar.ok) {
    return refusedStreamResult(STREAM_GRAMMAR_REASON, readOnlyVerified);
  }
  // The grammar joins every text event of the stream with a newline.
  const finalText = grammar.verdictText;
  // A conductor request (a kind) is validated strictly; a manual request keeps today's parse.
  const { result, findings, unknownReason } =
    request.kind !== undefined
      ? parseReviewReplyStrict(finalText)
      : parseReviewReply(finalText);

  const rawOutput =
    finalText.length > MAX_RAW_OUTPUT_LENGTH ? finalText.slice(-MAX_RAW_OUTPUT_LENGTH) : finalText;

  return {
    rawOutput,
    readOnlyVerified,
    result,
    findings,
    completedAtIso: new Date().toISOString(),
    ...(unknownReason !== undefined ? { unknownReason } : {}),
    ...unreadableMetadata(finalText, result, unknownReason),
  };
}

export function createOcmReviewTransport(
  options: OcmReviewTransportOptions,
): (request: RunIndependentReviewRequest) => Promise<IndependentReviewTransportResult> {
  return async (request: RunIndependentReviewRequest): Promise<IndependentReviewTransportResult> => {
    // 0–2. Route, kind plan, head-is-base, model, and option-shape refusals.
    const kindPlan = validateTransportRequest(options, request);

    // 3. Resolve the review directory and verify the head before review.
    const dir = await resolveAndVerifyReviewDir(options, request);
    const before = await readHeadBeforeReview(options, request, dir);

    // 4. RV4: before the review, prove the worktree is idle with
    // `ocm-run --wait --dir <dir>` under the review budget. Exit 75 or
    // `timedOut` is `seat-busy`; any other non-zero exit, an unreadable exit
    // code or a thrown spawn is classified by the helper. None of these
    // spawn the review.
    const timeoutMs = options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;
    const reviewEnv = buildReviewerEnv(options);
    await runWaitForIdleSeat(options, dir, reviewEnv, timeoutMs);

    // 5. Build argv and sanitized environment. A kind review embeds the
    // base..head diff read after the pre-review head read, so the reviewer
    // does not need a shell to see the change. A `brief-verify` review has no
    // diff: the worktree sits at the base commit, so there is no change to embed.
    const nonce = (options.makeNonce ?? defaultNonce)();
    const diffOutcome = await resolveEmbeddedDiff(options, request, kindPlan, dir, before);
    if (!diffOutcome.ok) {
      return diffOutcome.refusal;
    }
    let fixDiff: string | null = null;
    if (request.reReview !== undefined && request.kind === 'code-review' && options.readDiff !== undefined) {
      try {
        fixDiff = boundedFixDiff(await options.readDiff(request.reReview.fixBaseSha, request.candidateHeadSha));
      } catch {
        fixDiff = null;
      }
    }
    let prompt = buildReviewPrompt(request, nonce, diffOutcome.embeddedDiff, undefined, fixDiff);
    // The fix diff and the reserved scope are extra context: they never push a prompt over the cap.
    if (fixDiff !== null && Buffer.byteLength(prompt, 'utf8') > MAX_OCM_PROMPT_BYTES) {
      prompt = buildReviewPrompt(request, nonce, diffOutcome.embeddedDiff);
    }
    if (request.reservedScope !== undefined && Buffer.byteLength(prompt, 'utf8') > MAX_OCM_PROMPT_BYTES) {
      prompt = buildReviewPrompt({ ...request, reservedScope: undefined }, nonce, diffOutcome.embeddedDiff);
    }
    // The prompt travels as one argv element; Linux caps a single argument at
    // 131,072 bytes, and a larger prompt makes the spawn report E2BIG as a
    // child `error` event — classified as `transport-failed`, which is
    // journalled downstream as `review-no-receipt` and counts against the
    // review retry budget. An oversize prompt is refused here instead: no
    // process is spawned, nothing throws, and the review refuses cleanly (the
    // caller should split the lane, not retry).
    if (Buffer.byteLength(prompt, 'utf8') > MAX_OCM_PROMPT_BYTES) {
      return unknownRefusalAfterHeadRead(options, dir, request, before, PROMPT_TOO_LARGE_REASON);
    }
    const argv = buildReviewArgv(options, dir, prompt);
    // 6. Spawn runner process; non-zero or null exit throws
    const spawnResult = await runReviewSpawn(options, argv, reviewEnv, timeoutMs);

    // 7. Read stdout JSON lines for tool parts and step markers (the read-only proof)
    // A missing or non-string stdout reads as empty; the parse loop never throws.
    const spawnStdout = safeRead(() => spawnResult.stdout);
    const streamText = typeof spawnStdout === 'string' ? spawnStdout : '';
    const state = inspectReviewStream(streamText);

    // 8. Verify head after review and compute readOnlyVerified
    const after = await options.readHead(dir);
    const readOnlyVerified = readOnlyVerifiedOf(state, before, after, request);

    // 9. Parse verdict, findings, and rawOutput
    return buildReviewOutcome(request, streamText, state, readOnlyVerified);
  };
}
