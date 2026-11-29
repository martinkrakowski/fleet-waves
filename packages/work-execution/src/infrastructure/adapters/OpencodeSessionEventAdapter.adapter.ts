// Adapter scaffold — implemented for lane L1.
/**
 * OpencodeSessionEventAdapter implements LaneSessionEventPort by running the
 * reviewed `ocm-run --usage <session-id>` subprocess (the same payload the
 * usage adapter reads) and mapping its two JSON lines to the L0
 * `LaneSessionEvent` domain contract: line 1 is the session body (the
 * status tail), line 2 the message list. The read is summary-first — the
 * default content policy is `summaries`, which never carries `text`; `full`
 * adds line-redacted text. Every string is screened against the shared
 * secret-pattern registry before it is emitted, and a matching value is
 * withheld by pattern name, never echoed. Every failure path is a typed
 * `unavailable` result; the adapter never throws and never guesses.
 */

import { types } from 'node:util';

import {
  LANE_DIFF_SECRET_PATTERNS,
  namedSecretPatterns,
  snapshotPlainData,
  type PlainDataLimits,
} from '@fleet/shared';

import type { AttemptRecord } from '../../domain/execution-records.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { CAPACITY_RELEASE_STATES } from '../../domain/value-objects/AttemptState.vo.js';
import {
  createLaneSessionGapEvent,
  formatLaneSessionCursor,
  parseLaneSessionCursor,
  parseLaneSessionEvent,
  type LaneSessionEvent,
  type LaneSessionEventSummary,
} from '../../domain/value-objects/LaneSessionEvent.vo.js';
import type {
  LaneSessionEventPort,
  ReadLaneSessionEventsRequest,
  ReadLaneSessionEventsResult,
} from '../../application/ports/out/LaneSessionEventPort.out-port.js';
import {
  RunnerSubprocessError,
  buildRunnerEnv,
  defaultOcmRunPath,
  runViaExecFile,
  type RunnerEnvOptions,
  type SubprocessResult,
} from './ExecutionRunnerAdapter.adapter.js';
import type { UsageRoute, UsageRouteRefusal } from './OpencodeApiUsageAdapter.adapter.js';

/** Default wall-clock budget for one event-tail read. */
const DEFAULT_TIMEOUT_MS = 20_000;

/** Default bounded page size; every effective value is clamped into 1..2000. */
const DEFAULT_MAX_EVENTS = 500;
const MIN_MAX_EVENTS = 1;
const MAX_MAX_EVENTS = 2000;

/** Session ids are `ses_` followed by id characters only. */
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_]+$/;

/** Snapshot bounds for the request's attempt record and the parsed payload. */
const READ_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 6,
  maxKeys: 64,
  maxArrayLength: 4096,
  maxNodes: 262_144,
  maxStringLength: 65_536,
});

/** Bounds the domain reader accepts for one summary string or one text. */
const SUMMARY_TEXT_LIMIT = 512;
const EVENT_TEXT_LIMIT = 65_536;
// Built at runtime so the source carries no control-character literal (which
// `no-control-regex` refuses); the helper's job is unchanged.
const CONTROL_CHAR_PATTERN = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
);
const WITHHELD_FIELD = (name: string): string => `[withheld: secret-shaped (${name})]`;
const WITHHELD_LINE = (name: string): string => `[line withheld: secret-shaped (${name})]`;

/** The first matching secret-pattern name for one string, or null. */
function secretShapeOf(text: string): string | null {
  for (const pattern of LANE_DIFF_SECRET_PATTERNS) {
    if (pattern.regex.test(text)) {
      return pattern.name;
    }
  }
  for (const pattern of namedSecretPatterns()) {
    if (pattern.regex.test(text)) {
      return pattern.name;
    }
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function nonNegativeNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The `model.id`/`modelID` of a parsed record, else `model`, else null. */
function modelOf(record: Record<string, unknown>): string | null {
  const modelID = stringOrNull(record.modelID);
  if (modelID !== null) {
    return modelID;
  }
  const model = record.model;
  if (isPlainRecord(model) && typeof model.id === 'string') {
    return model.id;
  }
  return stringOrNull(model);
}

/** ISO timestamps are finite only inside ±100 million days from epoch. */
const MAX_ISO_MS = 8_640_000_000_000_000;

export interface OpencodeSessionEventAdapterOptions {
  /**
   * Resolves the ocm-run route for the attempt's recorded session. A route
   * that cannot be built refuses, which the adapter reports as
   * `unavailable` without running anything.
   */
  readonly routeForAttempt: (attempt: AttemptRecord) => UsageRoute | UsageRouteRefusal;
  /**
   * The installation's live-tail content policy, passed in as a plain value
   * so this package keeps no dependency on `@fleet/installation`; the
   * default is `summaries`.
   */
  readonly liveTailContent?: 'summaries' | 'full';
  /** Path of the ocm-run binary; the bundled `bin/ocm-run` when omitted. */
  readonly ocmRunBin?: string;
  /** Deterministic subprocess execution for unit tests. */
  readonly run?: typeof runViaExecFile;
  /** Wall-clock budget for the read; defaults to 20 000 ms. */
  readonly timeoutMs?: number;
  /** The bounded page size; defaults to 500 and is clamped into 1..2000. */
  readonly maxEvents?: number;
  /** Clock for event timestamps; defaults to the system clock. */
  readonly now?: () => Date;
}

/** One own data property of a caller-supplied object; a Proxy or accessor throws. */
function ownData(source: object, key: string): unknown {
  if (types.isProxy(source)) {
    throw new TypeError('options are not plain data');
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) {
    return undefined;
  }
  if (!('value' in descriptor)) {
    throw new TypeError('options are not plain data');
  }
  return descriptor.value;
}

/**
 * The adapter's options, copied once at construction through own data
 * properties only, so a later read can run no getter or Proxy trap.
 */
interface ResolvedOptions {
  readonly routeForAttempt: OpencodeSessionEventAdapterOptions['routeForAttempt'];
  readonly liveTailContent: unknown;
  readonly ocmRunBin: unknown;
  readonly run: unknown;
  readonly timeoutMs: unknown;
  readonly maxEvents: unknown;
  readonly now: unknown;
}

function resolveOptions(options: OpencodeSessionEventAdapterOptions): ResolvedOptions | null {
  try {
    const routeForAttempt = ownData(options, 'routeForAttempt');
    if (typeof routeForAttempt !== 'function') {
      return null;
    }
    return Object.freeze({
      routeForAttempt: routeForAttempt as ResolvedOptions['routeForAttempt'],
      liveTailContent: ownData(options, 'liveTailContent'),
      ocmRunBin: ownData(options, 'ocmRunBin'),
      run: ownData(options, 'run'),
      timeoutMs: ownData(options, 'timeoutMs'),
      maxEvents: ownData(options, 'maxEvents'),
      now: ownData(options, 'now'),
    });
  } catch {
    return null;
  }
}

/** A route refusal's reason, bounded and screened; never echoed raw. */
function routeRefusalReason(reason: unknown): string {
  if (typeof reason !== 'string' || reason === '') {
    return 'route refused';
  }
  if (secretShapeOf(reason) !== null || CONTROL_CHAR_PATTERN.test(reason)) {
    return 'route refused';
  }
  return reason.length > SUMMARY_TEXT_LIMIT ? reason.slice(0, SUMMARY_TEXT_LIMIT) : reason;
}

export class OpencodeSessionEventAdapter implements LaneSessionEventPort {
  private readonly options: ResolvedOptions | null;

  constructor(options: OpencodeSessionEventAdapterOptions) {
    this.options = resolveOptions(options);
  }

  async readEvents(request: ReadLaneSessionEventsRequest): Promise<ReadLaneSessionEventsResult> {
    // The request, its attempt and this adapter's options all arrive from
    // outside this object; nothing they carry is trusted. Every read is
    // guarded below, and anything that still escapes (a throwing callback,
    // a revoked Proxy, a detector that itself throws) degrades to
    // `unavailable: malformed` instead of leaving this method.
    try {
      return await this.readGuarded(request);
    } catch {
      return this.unavailable('malformed');
    }
  }

  private async readGuarded(request: ReadLaneSessionEventsRequest): Promise<ReadLaneSessionEventsResult> {
    const options = this.options;
    if (options === null) {
      return this.unavailable('malformed');
    }
    // Snapshot the whole request first so no field read — `attempt`,
    // `after`, `contentPolicy`, `maxEvents` — can run a getter or a Proxy
    // trap. The snapshot is a frozen plain-data copy, so indexing it runs
    // no accessor.
    const requestSnapshot = snapshotPlainData(request, types.isProxy, READ_LIMITS);
    if (!requestSnapshot.ok || !isPlainRecord(requestSnapshot.value)) {
      return this.unavailable('malformed');
    }
    const requestRecord = requestSnapshot.value;
    const attemptSnapshot = snapshotPlainData(requestRecord.attempt, types.isProxy, READ_LIMITS);
    if (!attemptSnapshot.ok || !isPlainRecord(attemptSnapshot.value)) {
      return this.unavailable('malformed');
    }
    const attemptRecord = attemptSnapshot.value;
    const attemptId = stringOrNull(attemptRecord.id);
    if (attemptId === null) {
      return this.unavailable('malformed');
    }
    const source = { attemptId, kind: 'runner' as const };

    // Guarded reads, each refusing before anything runs.
    const runner = isPlainRecord(attemptRecord.runner) ? attemptRecord.runner : null;
    const runnerKind = runner === null ? undefined : runner.kind;
    if (runnerKind !== undefined && runnerKind !== 'opencode') {
      return this.unavailable('unsupported runner kind');
    }
    const sessionId = stringOrNull(attemptRecord.sessionId);
    if (sessionId === null) {
      return this.unavailable('no session id');
    }
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return this.unavailable('invalid session id');
    }
    // The route callback is caller-supplied and may itself throw; the
    // refusal path is the same typed result, never an escape.
    let route: UsageRoute;
    try {
      const routeSnapshot = snapshotPlainData(
        options.routeForAttempt(request.attempt),
        types.isProxy,
        READ_LIMITS,
      );
      if (!routeSnapshot.ok || !isPlainRecord(routeSnapshot.value)) {
        return this.unavailable('malformed');
      }
      const routeRecord = routeSnapshot.value;
      if (routeRecord.ok !== true) {
        return this.unavailable(routeRefusalReason(routeRecord.reason));
      }
      const remotePort = routeRecord.remotePort;
      const sshHost = routeRecord.sshHost;
      const authFile = routeRecord.authFile;
      const validPort =
        typeof remotePort === 'number' && Number.isSafeInteger(remotePort) && remotePort >= 1 && remotePort <= 65_535;
      const validText = (value: unknown): boolean =>
        value === null ||
        (typeof value === 'string' && value !== '' && value.length <= 1024 && !CONTROL_CHAR_PATTERN.test(value));
      if (
        !validPort ||
        !validText(sshHost) ||
        !validText(authFile) ||
        (routeRecord.transport !== 'local' && routeRecord.transport !== 'ssh')
      ) {
        return this.unavailable('malformed');
      }
      route = routeRecord as unknown as UsageRoute;
    } catch {
      return this.unavailable('malformed');
    }
    const afterSeq = this.afterSeqOf(requestRecord.after);
    if (afterSeq === null) {
      return this.unavailable('invalid cursor');
    }
    const contentPolicy = this.contentPolicyOf(requestRecord.contentPolicy);
    if (contentPolicy === null) {
      return this.unavailable('malformed');
    }
    const maxEvents = this.maxEventsOf(requestRecord.maxEvents);
    if (maxEvents === null) {
      return this.unavailable('malformed');
    }

    const overrides: Record<string, string> = {
      OCM_REMOTE_PORT: String(route.remotePort),
    };
    if (route.sshHost !== null) {
      overrides.OCM_HOST = route.sshHost;
    }
    if (route.authFile !== null) {
      overrides.OPENCODE_AUTH_FILE = route.authFile;
    }
    const envOptions: RunnerEnvOptions = { transport: route.transport };
    const env = buildRunnerEnv(overrides, envOptions) as Readonly<Record<string, string>>;

    let result: SubprocessResult;
    try {
      const runFn = (options.run ?? runViaExecFile) as typeof runViaExecFile;
      const ocmRunBin = options.ocmRunBin ?? defaultOcmRunPath();
      if (typeof runFn !== 'function' || typeof ocmRunBin !== 'string') {
        return this.unavailable('malformed');
      }
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      if (typeof timeoutMs !== 'number') {
        return this.unavailable('malformed');
      }
      result = await runFn(
        ocmRunBin,
        ['--usage', sessionId],
        env,
        envOptions,
        { timeoutMs },
      );
    } catch (error) {
      // A subprocess killed by its timeout is reported as timeout; any other
      // throw (a spawn failure, for example) is an executor error.
      if (error instanceof RunnerSubprocessError) {
        return this.unavailable('timeout');
      }
      return this.unavailable('executor error');
    }

    // ocm-run reserves exit 1 of --usage for an unknown session, but its
    // shared preamble exits 1 too, so the session's absence is read from
    // ocm-run's own message, never from the code alone.
    if (result.exitCode === 1 && /\bno session \S+ on the server\b/.test(result.stderr)) {
      return this.unavailable('no-session');
    }
    if (result.exitCode !== 0 || result.stdout.trim() === '') {
      return this.unavailable(this.reasonFor(result));
    }

    const lines = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length < 2) {
      return this.unavailable('unparseable');
    }
    let sessionLine: unknown;
    let messageLine: unknown;
    try {
      sessionLine = JSON.parse(lines[0]);
      messageLine = JSON.parse(lines[1]);
    } catch {
      return this.unavailable('unparseable');
    }
    const sessionParsed = isPlainRecord(sessionLine) && isPlainRecord(sessionLine.data)
      ? sessionLine.data
      : null;
    if (sessionParsed === null) {
      return this.unavailable('unparseable');
    }
    if (!isPlainRecord(messageLine) || !Array.isArray(messageLine.data)) {
      return this.unavailable('malformed message list');
    }

    // Both parsed payloads are hostile; snapshot them before any field read.
    const sessionSnapshot = snapshotPlainData(sessionParsed, types.isProxy, READ_LIMITS);
    const listSnapshot = snapshotPlainData(messageLine, types.isProxy, READ_LIMITS);
    if (!sessionSnapshot.ok || !listSnapshot.ok) {
      return this.unavailable('malformed');
    }
    const session = isPlainRecord(sessionSnapshot.value) ? sessionSnapshot.value : null;
    const entries = isPlainRecord(listSnapshot.value) ? listSnapshot.value.data : null;
    if (session === null || !Array.isArray(entries)) {
      return this.unavailable('malformed');
    }

    const events = this.mapEvents(
      source,
      entries,
      session,
      attemptRecord,
      contentPolicy,
      afterSeq,
      maxEvents,
    );
    if (events === null) {
      return this.unavailable('malformed');
    }
    return { outcome: 'read', events: events.events, cursor: events.cursor };
  }

  /**
   * Maps the parsed payload to a bounded, numbered event page, or null when
   * a built event is invalid. Events are numbered from the resume cursor
   * onwards; a cursor past the tail (the server kept less history than the
   * reader had seen) and a tail longer than the page are both reported as
   * one `gap` event, never a silent skip.
   */
  private mapEvents(
    source: { readonly attemptId: string; readonly kind: 'runner' },
    entries: readonly unknown[],
    session: Record<string, unknown>,
    attemptRecord: Record<string, unknown>,
    contentPolicy: 'summaries' | 'full',
    afterSeq: number,
    maxEvents: number,
  ): { events: readonly LaneSessionEvent[]; cursor: string | null } | null {
    const sessionModel = modelOf(session);
    const nowIso = this.now().toISOString();
    // The attempt's own state is a terminal signal too: an ended attempt
    // with no receipt and an active-looking session still emits a status.
    const ended =
      (typeof attemptRecord.state === 'string'
        && (CAPACITY_RELEASE_STATES as readonly string[]).includes(attemptRecord.state))
      || (attemptRecord.completionReceipt !== undefined && attemptRecord.completionReceipt !== null)
      || this.sessionIdle(session);

    const mapped: LaneSessionEvent[] = [];
    for (const entry of entries) {
      if (!isPlainRecord(entry)) {
        return null;
      }
      const ok = this.entryEvents(source, entry, sessionModel, contentPolicy, this.atOf(entry, nowIso), mapped);
      if (!ok) {
        return null;
      }
    }
    if (ended) {
      const summary: LaneSessionEventSummary = sessionModel === null ? {} : { model: sessionModel };
      const built = this.buildEvent(source, 'status', nowIso, summary, {}, 'summaries');
      if (built === null) {
        return null;
      }
      mapped.push(built);
    }

    // Resume: the server returns the whole history on every read, so events
    // at or before the cursor were already delivered — they are filtered,
    // never re-numbered over. A cursor past the tail means the history
    // shrank: one reported `gap` event, not a silent re-send of old events.
    const pastTail = afterSeq > mapped.length;
    const pending = pastTail ? [] : mapped.slice(afterSeq);
    const numbered: LaneSessionEvent[] = [];
    let seq = afterSeq;
    const slots = maxEvents;
    if (pastTail) {
      const gap = this.gapEvent(source, mapped.length, afterSeq - mapped.length, nowIso);
      if (gap === null) {
        return null;
      }
      numbered.push(gap);
      seq = gap.seq;
    }

    const truncated = pending.length > slots;
    const keptCount = truncated ? Math.max(0, slots - 1) : pending.length;
    for (const item of pending.slice(0, keptCount)) {
      const built = this.renumbered(source, item, seq + 1, nowIso);
      if (built === null) {
        return null;
      }
      numbered.push(built);
      seq += 1;
    }
    if (truncated && slots >= 1) {
      // Overflow: the excluded remainder is reported as one gap event inside
      // the bounded page, so memory never grows with the tail.
      const gap = this.gapEvent(source, seq, pending.length - keptCount, nowIso);
      if (gap === null) {
        return null;
      }
      numbered.push(gap);
      seq = gap.seq;
    }
    if (numbered.length === 0) {
      return { events: Object.freeze([]), cursor: null };
    }
    const formatted = formatLaneSessionCursor(source, seq, types.isProxy);
    if (!formatted.ok) {
      return null;
    }
    return { events: Object.freeze(numbered), cursor: formatted.cursor };
  }

  /**
   * Maps one parsed message entry — the flat shape or the nested session
   * structure with an `info` header and a `parts` list — onto zero or more
   * events appended to `out`. False when the entry is malformed.
   */
  private entryEvents(
    source: { readonly attemptId: string; readonly kind: 'runner' },
    entry: Record<string, unknown>,
    sessionModel: string | null,
    contentPolicy: 'summaries' | 'full',
    at: string,
    out: LaneSessionEvent[],
  ): boolean {
    const info = isPlainRecord(entry.info) ? entry.info : null;
    const model = (info === null ? null : modelOf(info)) ?? stringOrNull(entry.model) ?? sessionModel;
    if (!Array.isArray(entry.parts)) {
      const built = this.flatEvent(source, entry, model, contentPolicy, at);
      if (built === null) {
        return false;
      }
      out.push(built);
      return true;
    }
    for (const part of entry.parts) {
      if (!isPlainRecord(part)) {
        return false;
      }
      const built = this.flatEvent(source, part, model, contentPolicy, at);
      if (built === null) {
        return false;
      }
      out.push(built);
    }
    return true;
  }

  /** Maps one flat entry (or one nested part) to a validated event. */
  private flatEvent(
    source: { readonly attemptId: string; readonly kind: 'runner' },
    entry: Record<string, unknown>,
    model: string | null,
    contentPolicy: 'summaries' | 'full',
    at: string,
  ): LaneSessionEvent | null {
    const type = stringOrNull(entry.type);
    let kind: LaneSessionEvent['kind'];
    let summary: LaneSessionEventSummary = {};
    if (type === 'tool' || type === 'tool_result' || type === 'tool-result') {
      kind = type === 'tool' ? 'tool-call' : 'tool-result';
      summary = this.summaryFields(entry, model);
    } else if (type === 'assistant' || type === 'user' || type === 'text' || type === 'step') {
      kind = 'message';
      summary = this.summaryFields(entry, model);
    } else {
      kind = 'status';
    }
    return this.buildEvent(source, kind, at, summary, entry, contentPolicy);
  }

  /** Bounded summary fields of one entry; cleaning happens in buildEvent. */
  private summaryFields(
    entry: Record<string, unknown>,
    model: string | null,
  ): LaneSessionEventSummary {
    const summary: Record<string, unknown> = {};
    const tool = stringOrNull(entry.tool);
    const path = stringOrNull(entry.path);
    const resolvedModel = stringOrNull(entry.model) ?? model;
    if (tool !== null) {
      summary.tool = tool;
    }
    if (path !== null) {
      summary.path = path;
    }
    if (resolvedModel !== null) {
      summary.model = resolvedModel;
    }
    const tokens = isPlainRecord(entry.tokens) ? entry.tokens : {};
    const bytes = nonNegativeNumberOrNull(entry.bytes) ?? nonNegativeNumberOrNull(tokens.output);
    if (bytes !== null) {
      summary.bytes = bytes;
    }
    const exit = typeof entry.exit === 'number' && Number.isSafeInteger(entry.exit) ? entry.exit : null;
    if (exit !== null) {
      summary.exit = exit;
    }
    const elapsedMs = nonNegativeNumberOrNull(entry.elapsedMs);
    if (elapsedMs !== null) {
      summary.elapsedMs = elapsedMs;
    }
    return summary;
  }

  private gapEvent(
    source: { readonly attemptId: string; readonly kind: 'runner' },
    afterSeq: number,
    missing: number,
    at: string,
  ): LaneSessionEvent | null {
    const read = createLaneSessionGapEvent({ source, afterSeq, missing, at }, types.isProxy);
    return read.ok ? read.event : null;
  }

  /** Builds and validates one event, applying the content policy. */
  private buildEvent(
    source: { readonly attemptId: string; readonly kind: 'runner' },
    kind: LaneSessionEvent['kind'],
    at: string,
    summary: LaneSessionEventSummary,
    entry: Record<string, unknown>,
    contentPolicy: 'summaries' | 'full',
  ): LaneSessionEvent | null {
    const cleanedSummary: Record<string, unknown> = {};
    let redacted = false;
    for (const [key, value] of Object.entries(summary)) {
      if (typeof value === 'string') {
        const withheld = this.withheldSummary(value);
        if (withheld === null) {
          redacted = true;
          continue;
        }
        if (withheld !== '') {
          cleanedSummary[key] = withheld;
          redacted = true;
        } else {
          cleanedSummary[key] = value;
        }
        continue;
      }
      cleanedSummary[key] = value;
    }
    let text: string | undefined;
    if (contentPolicy === 'full' && kind !== 'gap') {
      const rawText = stringOrNull(entry.text);
      if (rawText !== null) {
        const redactedText = this.redactText(rawText);
        if (redactedText === null) {
          redacted = true;
        } else {
          text = redactedText.text;
          redacted = redacted || redactedText.redacted;
        }
      }
    }
    const read = parseLaneSessionEvent(
      {
        schemaVersion: 1,
        source,
        seq: 0,
        at,
        kind,
        summary: cleanedSummary,
        redaction: redacted ? 'redacted' : 'none',
        ...(text === undefined ? {} : { text }),
      },
      types.isProxy,
    );
    return read.ok ? read.event : null;
  }

  /** Re-numbers one validated event onto the running sequence. */
  private renumbered(
    source: { readonly attemptId: string; readonly kind: 'runner' },
    event: LaneSessionEvent,
    seq: number,
    nowIso: string,
  ): LaneSessionEvent | null {
    const read = parseLaneSessionEvent(
      {
        schemaVersion: 1,
        source,
        seq,
        at: isCanonicalIso(event.at) ? event.at : nowIso,
        kind: event.kind,
        summary: event.summary,
        redaction: event.redaction,
        ...(event.text === undefined ? {} : { text: event.text }),
      },
      types.isProxy,
    );
    return read.ok ? read.event : null;
  }

  /**
   * One bounded summary string: the withheld placeholder by pattern name
   * when a secret shape matched, '' when the value is clean, and null when
   * the value must be dropped entirely (over-length or control characters).
   */
  private withheldSummary(value: string): string | null {
    if (value.length > SUMMARY_TEXT_LIMIT || CONTROL_CHAR_PATTERN.test(value)) {
      return null;
    }
    const pattern = secretShapeOf(value);
    return pattern === null ? '' : WITHHELD_FIELD(pattern);
  }

  /** Line-by-line redaction of one full-mode text. Null when text is dropped. */
  private redactText(text: string): { text: string; redacted: boolean } | null {
    if (text.length > EVENT_TEXT_LIMIT || text.includes('\u0000')) {
      return null;
    }
    let redacted = false;
    const lines = text.split('\n').map((line) => {
      const pattern = secretShapeOf(line);
      if (pattern === null) {
        return line;
      }
      redacted = true;
      return WITHHELD_LINE(pattern);
    });
    return { text: lines.join('\n'), redacted };
  }

  private atOf(entry: Record<string, unknown>, nowIso: string): string {
    const time = isPlainRecord(entry.time) ? entry.time : {};
    const created = typeof time.created === 'number'
      && Number.isFinite(time.created)
      && Math.abs(time.created) <= MAX_ISO_MS
      ? time.created
      : null;
    if (created !== null) {
      // Finite but out-of-range numbers (a JSON `1e100`, for example) are
      // excluded above: `toISOString` would throw a RangeError on them.
      const iso = new Date(created).toISOString();
      if (isCanonicalIso(iso)) {
        return iso;
      }
    }
    return nowIso;
  }

  private sessionIdle(session: Record<string, unknown>): boolean {
    const time = isPlainRecord(session.time) ? session.time : {};
    const idle = typeof time.idle === 'number' && Number.isFinite(time.idle) ? time.idle : 0;
    return idle > 0;
  }

  /** The parsed `after` cursor's seq, or null when it is malformed. */
  private afterSeqOf(after: unknown): number | null {
    if (after === null || after === undefined) {
      return 0;
    }
    const parsed = parseLaneSessionCursor(after);
    if (!parsed.ok || parsed.kind !== 'runner') {
      return null;
    }
    return parsed.seq;
  }

  private contentPolicyOf(value: unknown): 'summaries' | 'full' | null {
    const effective = (value === undefined ? this.options?.liveTailContent : value) ?? 'summaries';
    return effective === 'summaries' || effective === 'full' ? effective : null;
  }

  private maxEventsOf(value: unknown): number | null {
    const effective = (value === undefined ? this.options?.maxEvents : value) ?? DEFAULT_MAX_EVENTS;
    if (typeof effective !== 'number' || !Number.isSafeInteger(effective)) {
      return null;
    }
    return Math.min(Math.max(effective, MIN_MAX_EVENTS), MAX_MAX_EVENTS);
  }

  private reasonFor(result: SubprocessResult): string {
    const firstLine = result.stderr.split('\n').map((line) => line.trim()).find((line) => line !== '');
    if (firstLine === undefined) {
      return `exit ${result.exitCode}`;
    }
    // stderr is untrusted: a secret-shaped line is withheld by pattern name
    // and never echoed, and every line is bounded.
    const pattern = secretShapeOf(firstLine);
    if (pattern !== null) {
      return `exit ${result.exitCode}: ${WITHHELD_FIELD(pattern)}`;
    }
    if (CONTROL_CHAR_PATTERN.test(firstLine)) {
      return `exit ${result.exitCode}`;
    }
    const bounded = firstLine.length > SUMMARY_TEXT_LIMIT ? firstLine.slice(0, SUMMARY_TEXT_LIMIT) : firstLine;
    return `exit ${result.exitCode}: ${bounded}`;
  }

  private unavailable(reason: string): ReadLaneSessionEventsResult {
    return {
      outcome: 'unavailable',
      reason,
      events: Object.freeze([]) as readonly LaneSessionEvent[],
      cursor: null,
    };
  }

  private now(): Date {
    return (typeof this.options?.now === 'function' ? (this.options.now as () => Date) : () => new Date())();
  }
}
