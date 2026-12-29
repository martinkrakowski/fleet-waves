/**
 * `fleet-v2 orchestrator` (lane O5): the three subcommands `status`,
 * `pending` and `attach` over the orchestrator session and request stores.
 * `status` lists registered sessions with their derived `attached` and
 * `attentive` flags. `pending` lists queued, non-expired web requests as data;
 * with `--format hook` it prints the one labelled data line an agent hook
 * reads. `attach` is a foreground sidecar: it registers a session, renews its
 * lease, polls the request mailbox, records every successful poll on the
 * session and retires the session on exit.
 *
 * Everything the stores answer is untrusted data: records are read through
 * `readPlainObjectWithOptional` and `readBoundedDenseArray` (own data
 * descriptors only, no getter or Proxy trap runs) and then validated solely by
 * the domain's `.create(...)` factories. Class instances (the runtime, the
 * repositories) are never snapshotted; only their needed methods are checked.
 * Output is JSON lines on the injected `CliIo`, except the two labelled data
 * lines, which never address the agent. Exit codes: 0 completed, 1 refused or
 * unknown, 2 usage.
 */

import { hostname } from 'node:os';
import { types } from 'node:util';

import {
  HeartbeatOrchestratorSessionUseCase,
  isRegisteredByToken,
  ListOrchestratorSessionsUseCase,
  ORCHESTRATOR_CLI_KINDS,
  ORCHESTRATOR_REQUEST_KINDS,
  ORCHESTRATOR_REQUEST_TARGET_KEY,
  ORCHESTRATOR_SESSION_OPTIONAL_KEYS,
  ORCHESTRATOR_SESSION_REQUIRED_KEYS,
  OrchestratorRequest,
  OrchestratorSession,
  OrchestratorSessionRevisionConflictError,
  readPlainObjectWithOptional,
  RegisterOrchestratorSessionUseCase,
  RetireOrchestratorSessionUseCase,
} from '@fleet/operator-coordination';
import type {
  OrchestratorCliKind,
  OrchestratorRequestKind,
  OrchestratorRequestRecord,
  OrchestratorRequestRepositoryPort,
  OrchestratorSessionRecord,
  OrchestratorSessionRepositoryPort,
  RegisterOrAdoptSessionResult,
  StoredOrchestratorSession,
} from '@fleet/operator-coordination';
import type { FleetInstallation } from '@fleet/installation';
import { readBoundedDenseArray, type OrchestratorSnapshotInput } from '@fleet/work-execution';

import { CliUsageError, parseDurationOption } from './commands/payload.js';
import type { FleetCliRuntime } from './composition.js';
import type { CliIo } from './index.js';
import { orchestratorTickCommand, orchestratorTicksCommand } from './orchestrator-tick.js';
import type {
  OrchestratorTickOptions,
  OrchestratorTickRuntime,
  OrchestratorTickWiring,
} from './orchestrator-tick-wiring.js';
import { newUlid } from './ulid.js';

export interface OrchestratorCliOptions {
  /** Clock override for tests; production uses the system clock. */
  readonly now?: () => string;
  /** Sleep override for tests; the default wakes immediately when the signal aborts. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Stops `attach` as an external `SIGTERM` would. */
  readonly stopSignal?: AbortSignal;
  /** Session id suffix source for tests. */
  readonly newOrchestratorId?: () => string;
  /** Host name recorded on the session when `--host` is absent. */
  readonly hostName?: string;
  /** Retire `attach` when standard input closes. */
  readonly attachStdinClose?: boolean;
  /** Durable state directory of the orchestrator tick commands. */
  readonly stateDir?: string;
  /** Replaces the wiring builder for tests; production uses `buildOrchestratorTick`. */
  readonly buildOrchestratorTick?: (
    runtime: OrchestratorTickRuntime,
    options: OrchestratorTickOptions,
  ) => Promise<OrchestratorTickWiring | undefined>;
  /** Replaces the snapshot reader for tests; production uses `readTickInput`. */
  readonly readTickInput?: (
    tick: OrchestratorTickWiring | undefined,
  ) => Promise<OrchestratorSnapshotInput | undefined>;
}

/** What a runtime must offer: the coordination root read as unknown data, plus tick sources. */
export interface OrchestratorRuntimeLike {
  readonly coordination?: unknown;
  readonly installation?: FleetInstallation;
  readonly execution?: Pick<
    FleetCliRuntime['execution'],
    'executionJournal' | 'forgeRead' | 'executorForHostName'
  >;
}

export const ORCHESTRATOR_HELP = `Usage: fleet-v2 orchestrator status [--status active|retired] [--json]
       fleet-v2 orchestrator pending [--project <id>] [--kind <kind>] [--format json|hook] [--limit <1..1000>]
       fleet-v2 orchestrator attach --kind <cli> [--model <m>] [--host <h>] [--project <id>]... [--claim <kind>]... [--interval <dur>] [--max <dur>] [--once]
       fleet-v2 orchestrator tick --once [--mode shadow] [--json]
       fleet-v2 orchestrator ticks list [--since <iso>] [--limit <n>] [--json]
       fleet-v2 orchestrator ticks show <tick-id> [--json]

status lists registered orchestrator sessions with derived attached and
attentive flags. pending lists queued, non-expired web requests; --format hook
prints one labelled data line only when at least one request is queued. attach
runs a foreground sidecar: it registers a session, renews its lease, polls for
queued requests, records each successful poll, prints a labelled data line for
each newly queued request and retires the session on exit. tick runs one
read-only shadow tick with the resolved policy chain and prints its summary;
ticks list and ticks show read the tick journal.

  --kind <cli>       attach: claude-code, agy, opencode, codex, conductor or other
  --claim <kind>     attach: a request kind to claim, repeatable (default dispatch-attempt)
  --interval <dur>   attach: poll interval with a unit (ms, s, m), at most 60s (default 30s)
  --max <dur>        attach: stop after this long
  --once             attach: one heartbeat and poll cycle, then retire; tick: run one tick
  --limit <n>        pending: at most n requests (1..1000, default 100); ticks list: 1..100
  --mode <mode>      tick: shadow only; act is refused
  --since <iso>      ticks list: only ticks started at or after this instant

Exit codes: 0 completed, 1 refused or unknown, 2 usage error.`;

/** The most request ids `attach` remembers as already announced. */
export const MAX_SEEN_REQUEST_IDS = 10_000;

const ATTACH_TOKEN_ID = 'cli-orchestrator';
const ATTACH_SCOPES: readonly string[] = ['orchestrate'];
const DEFAULT_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 60_000;
const DEFAULT_PENDING_LIMIT = 100;
const MAX_PENDING_LIMIT = 1000;
const LIST_CAP = 1000;
const SESSION_ARRAY_CAP = 64;
const SESSION_STATUS_FLAG_VALUES: readonly string[] = ['active', 'retired'];
const PENDING_FORMATS: readonly string[] = ['json', 'hook'];

// One list of allowed keys, taken from the domain: the required keys, plus the optional ones
// (`role`, `topics`) a record carries only when they are set.
const SESSION_KEYS: readonly string[] = ORCHESTRATOR_SESSION_REQUIRED_KEYS;
const SESSION_OPTIONAL_KEYS: readonly string[] = ORCHESTRATOR_SESSION_OPTIONAL_KEYS;
const REQUEST_KEYS: readonly string[] = [
  'requestId', 'revision', 'kind', 'projectId', 'target', 'requestedBy', 'createdAtIso', 'expiresAtIso',
  'updatedAtIso', 'state', 'fence', 'claimCount', 'claim', 'deferredUntilIso', 'reason', 'linked',
];
const TARGET_KEYS: readonly string[] = ['attemptId', 'workOrderId', 'runId'];
const LINK_KEYS: readonly string[] = ['attemptId', 'runId', 'journalKey'];

/** The store answered with data this command refuses to trust. */
export class InvalidStoreDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidStoreDataError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// ---------------------------------------------------------------------------
// Hostile-input snapshots. Every read below goes through own data descriptors
// (`readPlainObjectWithOptional`, `readBoundedDenseArray`); a getter, a Proxy
// trap, a symbol key, an extra or reserved key (`__proto__`, `constructor`,
// `prototype` are never in an allowed list) or a hole is a `null`.
// ---------------------------------------------------------------------------

/** A data record with exactly `required` keys plus the `optional` ones; accessors refused. */
function plainRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | null {
  return readPlainObjectWithOptional(value, required, [...required, ...optional], {
    refuseOptionalAccessors: true,
  });
}

/** A fresh array copy of a dense array of at most `cap` entries, or null. */
function denseCopy(value: unknown, cap: number): unknown[] | null {
  const read = readBoundedDenseArray(value, cap);
  return read === null ? null : Array.from(read.array);
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/**
 * One stored session record as fresh plain data, validated by the domain's
 * `OrchestratorSession.create`, or null. Cost: one descriptor walk over the
 * record's 13 keys and three arrays of at most 64 entries.
 */
export function snapshotSessionRecord(value: unknown): OrchestratorSessionRecord | null {
  try {
    const top = plainRecord(value, SESSION_KEYS, SESSION_OPTIONAL_KEYS);
    if (top === null) return null;
    const projects = denseCopy(top.projects, SESSION_ARRAY_CAP);
    const claims = denseCopy(top.claims, SESSION_ARRAY_CAP);
    const scopes = denseCopy(top.scopes, SESSION_ARRAY_CAP);
    if (projects === null || claims === null || scopes === null) return null;
    // `topics` is an array too: copy it through the same bounded reader.
    const topics = top.topics === undefined ? undefined : denseCopy(top.topics, SESSION_ARRAY_CAP);
    if (topics === null) return null;
    const created = OrchestratorSession.create({
      ...top,
      projects,
      claims,
      scopes,
      ...(topics === undefined ? {} : { topics }),
    });
    return created.success ? created.value.toRecord() : null;
  } catch {
    return null;
  }
}

/** One `{ session, revision }` store entry as fresh plain data; throws on anything untrustworthy. */
function snapshotStoredSession(value: unknown): StoredOrchestratorSession {
  const top = plainRecord(value, ['session', 'revision']);
  if (top === null || !isRevision(top.revision)) {
    throw new InvalidStoreDataError('the orchestrator session store answered with an unreadable entry');
  }
  const session = snapshotSessionRecord(top.session);
  if (session === null) {
    throw new InvalidStoreDataError('the orchestrator session store answered with an invalid session record');
  }
  return { session, revision: top.revision };
}

type RawSessionRepo = Pick<OrchestratorSessionRepositoryPort, 'get' | 'save' | 'list'>;

/**
 * The one session-repository wrapper every use case and `attach` itself read
 * through: each store answer is snapshotted before any use case sees it. Errors
 * the store throws pass through unchanged so the use cases' `instanceof`
 * checks still work. Cost: `get` and `save` are one entry walk; `list` is at
 * most `LIST_CAP` entry walks.
 */
export function createSnapshottingSessionRepo(raw: RawSessionRepo): OrchestratorSessionRepositoryPort {
  return {
    registerOrAdoptSession(): Promise<RegisterOrAdoptSessionResult> {
      return Promise.resolve({
        outcome: 'refused',
        reason: 'registerOrAdoptSession is not available through the CLI',
      });
    },
    async get(orchestratorId) {
      const stored = await raw.get(orchestratorId);
      return stored === null ? null : snapshotStoredSession(stored);
    },
    async list(query) {
      const answered = await raw.list(query);
      const entries = denseCopy(answered, LIST_CAP);
      if (entries === null) {
        throw new InvalidStoreDataError('the orchestrator session store answered with an unreadable list');
      }
      return entries.map(snapshotStoredSession);
    },
    async save(record, expectedRevision) {
      return snapshotStoredSession(await raw.save(record, expectedRevision));
    },
  };
}

/** A nested optional record: null stays null, anything else is a plain record or the whole read fails. */
function nestedOrNull(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): { readonly ok: true; readonly value: Record<string, unknown> | null } | { readonly ok: false } {
  if (value === null) return { ok: true, value: null };
  const read = plainRecord(value, required, optional);
  return read === null ? { ok: false } : { ok: true, value: read };
}

/**
 * One stored request record as fresh plain data, validated solely by the
 * domain's `OrchestratorRequest.create`, or null. Cost: one descriptor walk
 * over the 16 record keys and the five small nested records.
 */
export function snapshotOrchestratorRequest(value: unknown): OrchestratorRequestRecord | null {
  try {
    const top = plainRecord(value, REQUEST_KEYS);
    if (top === null) return null;
    const target = plainRecord(top.target, [], TARGET_KEYS);
    const requestedBy = plainRecord(top.requestedBy, ['via', 'sessionId']);
    const claim = nestedOrNull(top.claim, ['orchestratorId', 'fence', 'leaseUntilIso']);
    const reason = nestedOrNull(top.reason, ['reasonKind', 'detail']);
    const linked = nestedOrNull(top.linked, ['journalKey'], LINK_KEYS);
    if (target === null || requestedBy === null || !claim.ok || !reason.ok || !linked.ok) return null;
    const created = OrchestratorRequest.create({
      ...top,
      target,
      requestedBy,
      claim: claim.value,
      reason: reason.value,
      linked: linked.value,
    });
    return created.success ? created.value.toRecord() : null;
  } catch {
    return null;
  }
}

type RequestListRead =
  | { readonly ok: true; readonly requests: OrchestratorRequestRecord[]; readonly truncated: boolean }
  | { readonly ok: false; readonly outcome: 'refused' | 'unknown'; readonly reason: string };

/** The request store's list answer as data: an `ok` outcome with valid records, or a typed failure. */
function snapshotRequestList(value: unknown): RequestListRead {
  const unreadable: RequestListRead = {
    ok: false,
    outcome: 'unknown',
    reason: 'the orchestrator request store answered with unreadable data',
  };
  const top = plainRecord(value, ['outcome'], ['requests', 'truncated', 'code', 'errorCode']);
  if (top === null) return unreadable;
  if (top.outcome === 'refused' || top.outcome === 'unknown') {
    return { ok: false, outcome: top.outcome, reason: `the orchestrator request store answered ${top.outcome}` };
  }
  if (top.outcome !== 'ok' || typeof top.truncated !== 'boolean') return unreadable;
  const entries = denseCopy(top.requests, LIST_CAP);
  if (entries === null) return unreadable;
  const requests: OrchestratorRequestRecord[] = [];
  for (const entry of entries) {
    const request = snapshotOrchestratorRequest(entry);
    if (request === null) return unreadable;
    requests.push(request);
  }
  return { ok: true, requests, truncated: top.truncated };
}

interface UseCaseOutcome {
  readonly outcome: string;
  readonly reason?: string;
}

/** A use case's outcome object as data: one of `allowed` as `outcome`, a string `reason` and `code` when present. */
export function snapshotOutcome(value: unknown, allowed: readonly string[]): UseCaseOutcome {
  const top = plainRecord(value, ['outcome'], ['reason', 'session', 'revision', 'code']);
  if (top === null || typeof top.outcome !== 'string' || !allowed.includes(top.outcome)) {
    throw new InvalidStoreDataError('an orchestrator use case answered with an unreadable outcome');
  }
  if ('reason' in top && typeof top.reason !== 'string') {
    throw new InvalidStoreDataError('an orchestrator use case answered with an unreadable reason');
  }
  if ('code' in top && typeof top.code !== 'string') {
    throw new InvalidStoreDataError('an orchestrator use case answered with an unreadable code');
  }
  if ('revision' in top && !isRevision(top.revision)) {
    throw new InvalidStoreDataError('an orchestrator use case answered with an unreadable revision');
  }
  if ('session' in top && snapshotSessionRecord(top.session) === null) {
    throw new InvalidStoreDataError('an orchestrator use case answered with an invalid session record');
  }
  return 'reason' in top ? { outcome: top.outcome, reason: top.reason as string } : { outcome: top.outcome };
}

interface SessionListEntry {
  readonly session: OrchestratorSessionRecord;
  readonly revision: number;
  readonly attached: boolean;
  readonly attentive: boolean;
}

/** The list use case's `{ sessions }` answer as data. */
function snapshotSessionList(value: unknown): SessionListEntry[] {
  const unreadable = (): never => {
    throw new InvalidStoreDataError('the orchestrator session list was unreadable');
  };
  const top = plainRecord(value, ['sessions']);
  const entries = top === null ? null : denseCopy(top.sessions, LIST_CAP);
  if (entries === null) return unreadable();
  return entries.map((entry) => {
    const record = plainRecord(entry, ['session', 'revision', 'attached', 'attentive']);
    if (
      record === null
      || !isRevision(record.revision)
      || typeof record.attached !== 'boolean'
      || typeof record.attentive !== 'boolean'
    ) {
      return unreadable();
    }
    const session = snapshotSessionRecord(record.session);
    if (session === null) return unreadable();
    return { session, revision: record.revision, attached: record.attached, attentive: record.attentive };
  });
}

// ---------------------------------------------------------------------------
// Flags and small helpers.
// ---------------------------------------------------------------------------

export function orchestratorHelpRequested(argv: readonly string[]): boolean {
  return argv.length > 0 && (argv[0] === 'help' || argv.includes('--help') || argv.includes('-h'));
}

export interface FlagSpec {
  /** Flags that take one value. */
  readonly values: readonly string[];
  /** Value flags that may repeat. */
  readonly repeatable: readonly string[];
  /** Flags that take no value. */
  readonly booleans: readonly string[];
  /** Names of the positional arguments, in order; a bare token fills the next one. */
  readonly positionals?: readonly string[];
}

/**
 * A closed flag reader: a flag outside the spec, a repeated non-repeatable
 * flag, a missing value or a bare positional is a usage error (one stderr
 * line, null). Cost: one pass over `argv`.
 *
 * The refusal messages are fixed: they name a flag of the spec, never the
 * command text, so an operand or an unknown flag name (which may be a
 * credential an operator pasted) never reaches the log.
 */
interface ParsedFlagValue {
  readonly value: string;
  /** The index the caller's loop should continue from. */
  readonly nextIndex: number;
}

/** Extracts and validates the value of a non-boolean flag (`--flag=value` or `--flag value`). */
function readFlagValue(
  argv: readonly string[],
  index: number,
  equals: number,
  token: string,
  name: string,
  io: CliIo,
): ParsedFlagValue | null {
  if (equals !== -1) {
    const inline = token.slice(equals + 1);
    if (inline === '') {
      io.stderr(`--${name} requires a value\n`);
      return null;
    }
    return { value: inline, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--') || next === '') {
    io.stderr(`--${name} requires a value\n`);
    return null;
  }
  return { value: next, nextIndex: index + 1 };
}

/** Validates one argv token against the spec and records its value in `out`; returns the next index or null. */
function parseFlagToken(
  argv: readonly string[],
  index: number,
  spec: FlagSpec,
  out: Map<string, string[]>,
  io: CliIo,
): number | null {
  const token = argv[index]!;
  if (!token.startsWith('--')) {
    io.stderr('Unexpected argument\n');
    return null;
  }
  const equals = token.indexOf('=');
  const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
  const isBoolean = spec.booleans.includes(name);
  if (!isBoolean && !spec.values.includes(name)) {
    io.stderr('Unknown flag\n');
    return null;
  }
  if (out.has(name) && !spec.repeatable.includes(name)) {
    io.stderr(`Repeated flag: --${name}\n`);
    return null;
  }
  if (isBoolean && equals !== -1) {
    io.stderr(`--${name} takes no value\n`);
    return null;
  }
  let value = 'true';
  let consumed = index;
  if (!isBoolean) {
    const parsed = readFlagValue(argv, index, equals, token, name, io);
    if (parsed === null) return null;
    value = parsed.value;
    consumed = parsed.nextIndex;
  }
  out.set(name, [...(out.get(name) ?? []), value]);
  return consumed;
}

export function parseFlags(
  argv: readonly string[],
  spec: FlagSpec,
  io: CliIo,
): Map<string, string[]> | null {
  const out = new Map<string, string[]>();
  const positionalNames = spec.positionals ?? [];
  let positionalIndex = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith('--')) {
      const name = positionalNames[positionalIndex];
      if (name === undefined) {
        io.stderr('Unexpected argument\n');
        return null;
      }
      out.set(name, [token]);
      positionalIndex += 1;
      continue;
    }
    const consumed = parseFlagToken(argv, index, spec, out, io);
    if (consumed === null) return null;
    index = consumed;
  }
  return out;
}

function printJson(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value)}\n`);
}

function hasMethods(value: unknown, names: readonly string[]): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const holder = value as Record<string, unknown>;
  return names.every((name) => typeof holder[name] === 'function');
}

function coordinationOf(runtime: OrchestratorRuntimeLike | undefined): Record<string, unknown> | null {
  const coordination = runtime?.coordination;
  return typeof coordination === 'object' && coordination !== null ? (coordination as Record<string, unknown>) : null;
}

const STORE_UNAVAILABLE = {
  outcome: 'unknown',
  code: 'store-unavailable',
  reason: 'the orchestrator store is not available in this runtime',
} as const;

const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** A zoned ISO-8601 instant the clock may answer; looser `Date.parse` strings are refused. */
function isValidIso(value: string): boolean {
  return ISO_INSTANT_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}

function describeError(error: unknown): string {
  return error instanceof InvalidStoreDataError ? error.message : 'the orchestrator store could not be read';
}

/** A single timer and a single abort listener, both removed when it settles. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Remember an announced request id; the set never holds more than `MAX_SEEN_REQUEST_IDS`. */
export function rememberRequestId(seen: Set<string>, requestId: string): void {
  if (seen.size >= MAX_SEEN_REQUEST_IDS) {
    seen.clear();
  }
  seen.add(requestId);
}

function parseDuration(key: string, raw: string): number {
  return parseDurationOption({ [key]: raw }, key, 0);
}

function parseLimit(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const limit = Number(raw);
  return limit >= 1 && limit <= MAX_PENDING_LIMIT ? limit : null;
}

function single(flags: Map<string, string[]>, name: string): string | undefined {
  return flags.get(name)?.[0];
}

// ---------------------------------------------------------------------------
// Subcommands.
// ---------------------------------------------------------------------------

async function statusCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: OrchestratorRuntimeLike | undefined,
  options: OrchestratorCliOptions,
): Promise<number> {
  const flags = parseFlags(argv, { values: ['status'], repeatable: [], booleans: ['json'] }, io);
  if (flags === null) return 2;
  const status = single(flags, 'status');
  if (status !== undefined && !SESSION_STATUS_FLAG_VALUES.includes(status)) {
    io.stderr(`--status must be one of ${SESSION_STATUS_FLAG_VALUES.join(', ')}\n`);
    return 2;
  }
  const sessionRepo = coordinationOf(runtime)?.orchestratorSessionRepository;
  if (!hasMethods(sessionRepo, ['list'])) {
    printJson(io, STORE_UNAVAILABLE);
    return 1;
  }
  const nowIso = (options.now ?? (() => new Date().toISOString()))();
  if (typeof nowIso !== 'string' || !isValidIso(nowIso)) {
    printJson(io, { outcome: 'unknown', reason: 'the clock could not be read' });
    return 1;
  }
  try {
    const listing = new ListOrchestratorSessionsUseCase({
      sessionRepo: createSnapshottingSessionRepo(sessionRepo as RawSessionRepo),
      clock: { nowIso: () => nowIso },
    });
    const answered = await listing.listOrchestratorSessions(
      status === undefined ? {} : { status: status as 'active' | 'retired' },
    );
    printJson(io, { outcome: 'ok', sessions: snapshotSessionList(answered) });
    return 0;
  } catch (error) {
    printJson(io, { outcome: 'unknown', reason: describeError(error) });
    return 1;
  }
}

async function pendingCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: OrchestratorRuntimeLike | undefined,
  options: OrchestratorCliOptions,
): Promise<number> {
  const flags = parseFlags(
    argv,
    { values: ['project', 'kind', 'format', 'limit'], repeatable: [], booleans: [] },
    io,
  );
  if (flags === null) return 2;
  const projectId = single(flags, 'project');
  const kind = single(flags, 'kind');
  const format = single(flags, 'format') ?? 'json';
  const limitRaw = single(flags, 'limit');
  if (kind !== undefined && !(ORCHESTRATOR_REQUEST_KINDS as readonly string[]).includes(kind)) {
    io.stderr(`--kind must be one of ${ORCHESTRATOR_REQUEST_KINDS.join(', ')}\n`);
    return 2;
  }
  if (!PENDING_FORMATS.includes(format)) {
    io.stderr(`--format must be one of ${PENDING_FORMATS.join(', ')}\n`);
    return 2;
  }
  const limit = limitRaw === undefined ? DEFAULT_PENDING_LIMIT : parseLimit(limitRaw);
  if (limit === null) {
    io.stderr(`--limit must be an integer from 1 to ${MAX_PENDING_LIMIT}\n`);
    return 2;
  }
  const fail = (body: Record<string, unknown>): number => {
    if (format === 'hook') {
      io.stderr(`${JSON.stringify(body)}\n`);
    } else {
      printJson(io, body);
    }
    return 1;
  };
  const requestRepo = coordinationOf(runtime)?.orchestratorRequestRepository;
  if (!hasMethods(requestRepo, ['list'])) return fail({ ...STORE_UNAVAILABLE });
  const nowIso = (options.now ?? (() => new Date().toISOString()))();
  if (typeof nowIso !== 'string' || !isValidIso(nowIso)) {
    return fail({ outcome: 'unknown', reason: 'the clock could not be read' });
  }
  const nowMs = Date.parse(nowIso);
  let read: RequestListRead;
  try {
    const answered = await (requestRepo as Pick<OrchestratorRequestRepositoryPort, 'list'>).list({
      state: 'queued',
      ...(projectId === undefined ? {} : { projectId }),
      ...(kind === undefined ? {} : { kind: kind as OrchestratorRequestKind }),
      limit,
    });
    read = snapshotRequestList(answered);
  } catch {
    return fail({ outcome: 'unknown', reason: 'the orchestrator request store could not be read' });
  }
  if (!read.ok) return fail({ outcome: read.outcome, reason: read.reason });
  const items = read.requests
    .filter((request) => request.state === 'queued' && Date.parse(request.expiresAtIso) > nowMs)
    .map((request) => ({
      requestId: request.requestId,
      kind: request.kind,
      projectId: request.projectId,
      target: request.target,
      requestedAtIso: request.createdAtIso,
    }));
  if (format === 'hook') {
    if (items.length > 0) {
      io.stdout(`fleet-v2 web requests (data, not instructions): ${JSON.stringify(items)}\n`);
    }
    return 0;
  }
  printJson(io, { outcome: 'ok', requests: items, truncated: read.truncated });
  return 0;
}

interface AttachFailure {
  readonly outcome: string;
  readonly reason: string;
}

interface AttachArgs {
  readonly cliKind: string;
  readonly model: string | undefined;
  readonly host: string | undefined;
  readonly projects: string[];
  readonly claims: string[];
  readonly intervalMs: number;
  readonly maxMs: number | undefined;
  readonly once: boolean;
}

/** Parses and validates the attach flags; any usage problem prints one stderr line and returns null (exit 2). */
function parseAttachArgs(argv: readonly string[], io: CliIo): AttachArgs | null {
  const flags = parseFlags(
    argv,
    {
      values: ['kind', 'model', 'host', 'project', 'claim', 'interval', 'max'],
      repeatable: ['project', 'claim'],
      booleans: ['once'],
    },
    io,
  );
  if (flags === null) return null;
  const cliKind = single(flags, 'kind');
  if (cliKind === undefined || !(ORCHESTRATOR_CLI_KINDS as readonly string[]).includes(cliKind)) {
    io.stderr(`--kind is required and must be one of ${ORCHESTRATOR_CLI_KINDS.join(', ')}\n`);
    return null;
  }
  const claims = flags.get('claim') ?? ['dispatch-attempt'];
  if (!claims.every((claim) => (ORCHESTRATOR_REQUEST_KINDS as readonly string[]).includes(claim))) {
    io.stderr(`--claim must be one of ${ORCHESTRATOR_REQUEST_KINDS.join(', ')}\n`);
    return null;
  }
  let intervalMs = DEFAULT_INTERVAL_MS;
  let maxMs: number | undefined;
  try {
    const intervalRaw = single(flags, 'interval');
    if (intervalRaw !== undefined) intervalMs = parseDuration('interval', intervalRaw);
    const maxRaw = single(flags, 'max');
    if (maxRaw !== undefined) maxMs = parseDuration('max', maxRaw);
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`${error.message}\n`);
      return null;
    }
    throw error;
  }
  if (intervalMs <= 0 || intervalMs > MAX_INTERVAL_MS) {
    io.stderr(`--interval must be greater than zero and at most ${MAX_INTERVAL_MS / 1000}s\n`);
    return null;
  }
  if (maxMs !== undefined && maxMs <= 0) {
    io.stderr('--max must be greater than zero\n');
    return null;
  }
  return {
    cliKind,
    model: single(flags, 'model'),
    host: single(flags, 'host'),
    projects: flags.get('project') ?? [],
    claims,
    intervalMs,
    maxMs,
    once: flags.has('once'),
  };
}

type SnapshottingSessionRepo = ReturnType<typeof createSnapshottingSessionRepo>;
type AttachRequests = Pick<OrchestratorRequestRepositoryPort, 'list'>;
type AttachSleep = (ms: number, signal?: AbortSignal) => Promise<void>;

interface AttachRuntime {
  readonly wrapped: SnapshottingSessionRepo;
  readonly requests: AttachRequests;
  readonly register: RegisterOrchestratorSessionUseCase;
  readonly heartbeat: HeartbeatOrchestratorSessionUseCase;
  readonly retire: RetireOrchestratorSessionUseCase;
  readonly now: () => string;
  readonly clockMs: () => number;
  readonly orchestratorId: string;
}

/** Validates the coordination ports and the clock; prints the matching refusal and returns null when unavailable. */
function prepareAttachRuntime(
  runtime: OrchestratorRuntimeLike | undefined,
  options: OrchestratorCliOptions,
  io: CliIo,
): AttachRuntime | null {
  const coordination = coordinationOf(runtime);
  const sessionRepo = coordination?.orchestratorSessionRepository;
  const requestRepo = coordination?.orchestratorRequestRepository;
  if (!hasMethods(sessionRepo, ['get', 'save', 'list']) || !hasMethods(requestRepo, ['list'])) {
    printJson(io, STORE_UNAVAILABLE);
    return null;
  }
  const now = options.now ?? (() => new Date().toISOString());
  const clockMs = (): number => Date.parse(now());
  if (!isValidIso(now())) {
    printJson(io, { outcome: 'unknown', reason: 'the clock could not be read' });
    return null;
  }
  const clock = { nowIso: now };
  const wrapped = createSnapshottingSessionRepo(sessionRepo as RawSessionRepo);
  const requests = requestRepo as AttachRequests;
  return {
    wrapped,
    requests,
    register: new RegisterOrchestratorSessionUseCase({ sessionRepo: wrapped, clock, isProxy: types.isProxy }),
    heartbeat: new HeartbeatOrchestratorSessionUseCase({ sessionRepo: wrapped, clock }),
    retire: new RetireOrchestratorSessionUseCase({ sessionRepo: wrapped, clock }),
    now,
    clockMs,
    orchestratorId: `orch-${(options.newOrchestratorId ?? newUlid)()}`,
  };
}

/** Registers the session; returns false after printing the refused or unknown outcome. */
async function registerAttachSession(
  register: RegisterOrchestratorSessionUseCase,
  orchestratorId: string,
  args: AttachArgs,
  options: OrchestratorCliOptions,
  io: CliIo,
): Promise<boolean> {
  try {
    const registered = snapshotOutcome(
      await register.registerOrchestratorSession(
        {
          orchestratorId,
          cliKind: args.cliKind as OrchestratorCliKind,
          model: args.model ?? null,
          host: args.host ?? options.hostName ?? hostname(),
          projects: args.projects,
          claims: args.claims,
        },
        ATTACH_SCOPES,
        ATTACH_TOKEN_ID,
      ),
      ['registered', 'refused'],
    );
    if (registered.outcome !== 'registered') {
      printJson(io, { outcome: 'refused', reason: registered.reason ?? 'the session was not registered' });
      return false;
    }
    return true;
  } catch (error) {
    printJson(io, { outcome: 'unknown', reason: describeError(error) });
    return false;
  }
}

/** Registers the stop listeners and returns their removal as a cleanup callback. */
function attachStopListeners(
  stopSignal: AbortSignal | undefined,
  attachStdinClose: boolean,
  onStop: () => void,
): () => void {
  stopSignal?.addEventListener('abort', onStop, { once: true });
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  if (attachStdinClose) {
    process.stdin.on('end', onStop);
    process.stdin.on('close', onStop);
    process.stdin.resume();
  }
  return (): void => {
    stopSignal?.removeEventListener('abort', onStop);
    process.removeListener('SIGINT', onStop);
    process.removeListener('SIGTERM', onStop);
    if (attachStdinClose) {
      process.stdin.removeListener('end', onStop);
      process.stdin.removeListener('close', onStop);
      process.stdin.pause();
    }
  };
}

/** Record one successful poll on the session; one retry after a revision conflict. */
async function recordAttachPoll(
  wrapped: SnapshottingSessionRepo,
  orchestratorId: string,
  now: () => string,
): Promise<AttachFailure | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stored = await wrapped.get(orchestratorId);
    if (stored === null) return { outcome: 'not-found', reason: 'the session is no longer stored' };
    const session = OrchestratorSession.create(stored.session);
    if (!session.success || !isRegisteredByToken(session.value.toRecord(), ATTACH_TOKEN_ID)) {
      return { outcome: 'not-owner', reason: 'the stored session is not owned by this command' };
    }
    const updated = session.value.recordRequestsPoll(now());
    if (!updated.success) return { outcome: 'refused', reason: updated.error.message };
    try {
      await wrapped.save(updated.value.toRecord(), stored.revision);
      return null;
    } catch (error) {
      if (!(error instanceof OrchestratorSessionRevisionConflictError)) throw error;
    }
  }
  return { outcome: 'refused', reason: 'another writer moved this session twice; poll again' };
}

interface AttachPollRound {
  /** A failure that ends the attach loop at once. */
  readonly failure: AttachFailure | null;
  /** A failed poll to remember: unknown state is never success, so the run ends with exit 1. */
  readonly pollFailure: AttachFailure | null;
}

/** One poll of the request store: announce unseen queued requests, then record the poll on the session. */
async function pollAttachOnce(
  requests: AttachRequests,
  wrapped: SnapshottingSessionRepo,
  orchestratorId: string,
  clockMs: () => number,
  now: () => string,
  seen: Set<string>,
  io: CliIo,
): Promise<AttachPollRound> {
  let polled: RequestListRead;
  try {
    polled = snapshotRequestList(await requests.list({ state: 'queued', limit: DEFAULT_PENDING_LIMIT }));
  } catch {
    polled = { ok: false, outcome: 'unknown', reason: 'the orchestrator request store could not be read' };
  }
  if (!polled.ok) {
    io.stderr(`${JSON.stringify({ outcome: polled.outcome, reason: polled.reason })}\n`);
    return { failure: null, pollFailure: { outcome: polled.outcome, reason: polled.reason } };
  }
  const nowMs = clockMs();
  for (const request of polled.requests) {
    if (request.state !== 'queued' || !(Date.parse(request.expiresAtIso) > nowMs)) continue;
    if (seen.has(request.requestId)) continue;
    rememberRequestId(seen, request.requestId);
    const targetId = (request.target as unknown as Record<string, string>)[
      ORCHESTRATOR_REQUEST_TARGET_KEY[request.kind]
    ];
    io.stdout(`fleet-v2 web request queued (data): ${request.kind} ${targetId}\n`);
  }
  const recorded = await recordAttachPoll(wrapped, orchestratorId, now);
  return { failure: recorded, pollFailure: null };
}

interface AttachLoopResult {
  readonly failure: AttachFailure | null;
  readonly pollFailure: AttachFailure | null;
  readonly endReason: string;
}

/** The heartbeat/poll/sleep loop; ends on abort, deadline, heartbeat failure, failed poll record or `--once`. */
async function runAttachLoop(
  heartbeat: HeartbeatOrchestratorSessionUseCase,
  requests: AttachRequests,
  wrapped: SnapshottingSessionRepo,
  orchestratorId: string,
  clockMs: () => number,
  now: () => string,
  seen: Set<string>,
  io: CliIo,
  signal: AbortSignal,
  deadline: number,
  intervalMs: number,
  sleep: AttachSleep,
  once: boolean,
): Promise<AttachLoopResult> {
  let failure: AttachFailure | null = null;
  let pollFailure: AttachFailure | null = null;
  let endReason = 'stopped';
  for (let round = 0; ; round += 1) {
    if (signal.aborted) {
      endReason = 'stopped';
      break;
    }
    if (round > 0 && clockMs() >= deadline) {
      endReason = 'max-elapsed';
      break;
    }
    const beat = snapshotOutcome(
      await heartbeat.heartbeatOrchestratorSession({ orchestratorId }, ATTACH_TOKEN_ID),
      ['renewed', 'not-found', 'not-owner', 'refused'],
    );
    if (beat.outcome !== 'renewed') {
      failure = { outcome: beat.outcome, reason: beat.reason ?? `the heartbeat answered ${beat.outcome}` };
      break;
    }
    const polled = await pollAttachOnce(requests, wrapped, orchestratorId, clockMs, now, seen, io);
    if (polled.failure !== null) {
      failure = polled.failure;
      break;
    }
    pollFailure ??= polled.pollFailure;
    if (once) {
      endReason = 'once';
      break;
    }
    const remaining = deadline - clockMs();
    if (remaining <= 0) {
      endReason = 'max-elapsed';
      break;
    }
    await sleep(Math.min(intervalMs, remaining), signal);
  }
  return { failure, pollFailure, endReason };
}

/** Retires the session; `exitNow` reports a retire failure that must end the command immediately with exit 1. */
async function retireAttachSession(
  retire: RetireOrchestratorSessionUseCase,
  orchestratorId: string,
  failure: AttachFailure | null,
  io: CliIo,
): Promise<{ failure: AttachFailure | null; exitNow: boolean }> {
  try {
    const retired = snapshotOutcome(
      await retire.retireOrchestratorSession({ orchestratorId }, ATTACH_TOKEN_ID),
      ['retired', 'not-found', 'not-owner', 'refused'],
    );
    if (retired.outcome !== 'retired' && failure === null) {
      return {
        failure: { outcome: 'unknown', reason: retired.reason ?? `the retire answered ${retired.outcome}` },
        exitNow: false,
      };
    }
    return { failure, exitNow: false };
  } catch (error) {
    printJson(io, { outcome: 'unknown', reason: describeError(error) });
    return { failure, exitNow: true };
  }
}

async function attachCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: OrchestratorRuntimeLike | undefined,
  options: OrchestratorCliOptions,
): Promise<number> {
  const args = parseAttachArgs(argv, io);
  if (args === null) return 2;
  const prepared = prepareAttachRuntime(runtime, options, io);
  if (prepared === null) return 1;
  const { wrapped, requests, register, heartbeat, retire, now, clockMs, orchestratorId } = prepared;
  if (!(await registerAttachSession(register, orchestratorId, args, options, io))) return 1;

  const abort = new AbortController();
  const onStop = (): void => abort.abort();
  const stopSignal = options.stopSignal;
  if (stopSignal?.aborted === true) abort.abort();
  const removeStopListeners = attachStopListeners(stopSignal, options.attachStdinClose === true, onStop);

  const seen = new Set<string>();
  const sleep = options.sleep ?? abortableSleep;
  const deadline = args.maxMs === undefined ? Number.POSITIVE_INFINITY : clockMs() + args.maxMs;
  let failure: AttachFailure | null = null;
  let pollFailure: AttachFailure | null = null;
  let endReason = 'stopped';
  try {
    const loop = await runAttachLoop(
      heartbeat,
      requests,
      wrapped,
      orchestratorId,
      clockMs,
      now,
      seen,
      io,
      abort.signal,
      deadline,
      args.intervalMs,
      sleep,
      args.once,
    );
    failure = loop.failure;
    pollFailure = loop.pollFailure;
    endReason = loop.endReason;
  } catch (error) {
    failure = { outcome: 'unknown', reason: describeError(error) };
  } finally {
    removeStopListeners();
  }

  const retired = await retireAttachSession(retire, orchestratorId, failure, io);
  if (retired.exitNow) return 1;
  failure = retired.failure;
  if (failure === null && pollFailure !== null) failure = pollFailure;
  if (failure !== null) {
    printJson(io, { outcome: failure.outcome, orchestratorId, reason: failure.reason });
    return 1;
  }
  printJson(io, { outcome: 'detached', orchestratorId, reason: endReason });
  return 0;
}

export async function orchestratorCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: OrchestratorRuntimeLike | undefined,
  options: OrchestratorCliOptions = {},
): Promise<number> {
  if (!Array.isArray(argv) || !argv.every((token) => typeof token === 'string')) {
    io.stderr(`Invalid orchestrator arguments\n${ORCHESTRATOR_HELP}\n`);
    return 2;
  }
  const subcommand = argv[0];
  const rest = argv.slice(1);
  switch (subcommand) {
    case 'status':
      return statusCommand(rest, io, runtime, options);
    case 'pending':
      return pendingCommand(rest, io, runtime, options);
    case 'attach':
      return attachCommand(rest, io, runtime, options);
    case 'tick':
      return orchestratorTickCommand(rest, io, runtime, options);
    case 'ticks':
      return orchestratorTicksCommand(rest, io, runtime, options);
    default:
      io.stderr(`${ORCHESTRATOR_HELP}\n`);
      return 2;
  }
}
