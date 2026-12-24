/**
 * Starts the API of one build as a child process for one test, talks to it over loopback, and leaves no credential
 * behind. The child and `fetch` are injected. Every refusal is a typed result; nothing here throws a named error.
 * A reason names a fixed code, never the token or the text of an answer.
 */

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { types } from 'node:util';

import { snapshotPlainData } from '@fleet/shared';

export const MAX_CANARY_ANSWER_BYTES = 1024 * 1024;
const API_ENTRY = join('apps', 'api', '.output', 'server', 'index.mjs');
const LOGIN_CODE_FILE = 'web-login-code.json';
const TOKEN_FILE = 'api-token';
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

export interface CanaryTiming {
  readonly readyMs: number;
  readonly pollMs: number;
  readonly callMs: number;
  readonly probeMs: number;
  readonly stopGraceMs: number;
}

const DEFAULT_TIMING: CanaryTiming = {
  readyMs: 60_000,
  pollMs: 250,
  callMs: 10_000,
  probeMs: 180_000,
  stopGraceMs: 10_000,
};

export interface CanaryChildSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/** The started child: its process id and a promise that resolves, never rejects, when it has ended. */
export interface CanaryChild {
  readonly pid: number | undefined;
  readonly exited: Promise<void>;
}

export interface CanaryResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
}

export type CanaryFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: 'manual';
    readonly signal: AbortSignal;
  },
) => Promise<CanaryResponse>;

export interface CanaryApiDeps {
  readonly start: (spec: CanaryChildSpec) => CanaryChild;
  readonly fetch: CanaryFetch;
  /** Sends a signal to one process id. Default: `process.kill`. */
  readonly signal?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  /** A free loopback port. Default: ask the system for one. */
  readonly freePort?: () => Promise<number>;
  readonly timing?: Partial<CanaryTiming>;
}

export type CanaryCleanup = 'done' | 'incomplete';

export type CanaryCallResult<T> =
  | { readonly ok: true; readonly value: T | null }
  | { readonly ok: false; readonly reason: 'refused' | 'error' | 'unreadable' | 'timeout' };

export interface CanaryProbeCheck {
  readonly name: string;
  readonly host: string;
  readonly result: string;
}
export interface CanaryRunView {
  readonly runId: string;
  readonly state: string;
  readonly round: number;
  readonly parked: { readonly reason: string } | null;
  readonly latestAttemptId: string | null;
}
export interface CanaryAttemptView {
  readonly state: string;
  readonly sessionId: string | null;
  readonly headCommit: string | null;
  readonly commitsSinceBase: readonly string[];
  readonly costUsd: number | null;
}
export interface CanaryEvidenceView {
  readonly candidateHeadSha: string;
  readonly verificationReceipts: readonly {
    readonly procedureName: string;
    readonly result: string;
    readonly candidateHeadSha: string;
  }[];
  readonly reviewReceipts: readonly {
    readonly kind: string;
    readonly result: string;
    readonly candidateHeadSha: string;
  }[];
}

export interface CanaryApi {
  registerProject(project: { readonly projectId: string }): Promise<CanaryCallResult<{ readonly outcome: 'registered' }>>;
  probeProject(projectId: string): Promise<CanaryCallResult<{ readonly checks: readonly CanaryProbeCheck[] }>>;
  registerWorkOrder(workOrder: { readonly workOrderId: string }): Promise<CanaryCallResult<{ readonly workOrderId: string }>>;
  readRun(runId: string): Promise<CanaryCallResult<CanaryRunView>>;
  readAttempt(attemptId: string): Promise<CanaryCallResult<CanaryAttemptView>>;
  readEvidence(headSha: string): Promise<CanaryCallResult<CanaryEvidenceView>>;
  /** Ends the child by its process id and removes the two files. A second call returns the first answer. */
  close(): Promise<CanaryCleanup>;
}

export type OpenCanaryApiResult =
  | { readonly ok: true; readonly api: CanaryApi }
  | {
      readonly ok: false;
      readonly reason: 'build-incomplete' | 'not-ready';
      readonly cleanup: CanaryCleanup;
      /** The step that could not be finished when `cleanup` is `incomplete`. */
      readonly step: string | null;
    };

// ---------------------------------------------------------------------------------------------------------------
// Decoding of one answer

type Rec = Readonly<Record<string, unknown>>;

function asRec(value: unknown): Rec | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Rec) : null;
}

function field(record: Rec, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function textField(record: Rec, key: string): string | null {
  const value = field(record, key);
  return typeof value === 'string' ? value : null;
}

/** A string, or `null` when the key is present with `null`; `undefined` when absent or of another type. */
function nullableText(record: Rec, key: string): string | null | undefined {
  const value = field(record, key);
  return value === null || typeof value === 'string' ? value : undefined;
}

function hasReservedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasReservedKey);
  const record = asRec(value);
  if (record === null) return false;
  return Object.keys(record).some((key) => RESERVED_KEYS.includes(key) || hasReservedKey(record[key]));
}

interface Envelope {
  readonly code: string;
  readonly result: Rec | null;
}

function decodeText(text: string): Envelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const snapshot = snapshotPlainData(parsed, types.isProxy);
  if (!snapshot.ok || hasReservedKey(snapshot.value)) return null;
  const record = asRec(snapshot.value);
  if (record === null || textField(record, 'operationId') === null) return null;
  const code = textField(record, 'code');
  const rawResult = field(record, 'result');
  if (code === null || rawResult === undefined) return null;
  const result = rawResult === null ? null : asRec(rawResult);
  if (rawResult !== null && result === null) return null;
  return { code, result };
}

/** Reads at most `limit` bytes; `null` when the answer is larger. Stops reading at the limit. */
async function readBounded(response: CanaryResponse, limit: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(part.value);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

function pickArray<T>(value: unknown, pickItem: (item: Rec) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const raw of value as unknown[]) {
    const record = asRec(raw);
    const item = record === null ? null : pickItem(record);
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

function pickProbe(result: Rec): { readonly checks: readonly CanaryProbeCheck[] } | null {
  const report = asRec(field(result, 'report'));
  if (report === null) return null;
  const checks = pickArray(field(report, 'checks'), (item) => {
    const name = textField(item, 'name');
    const host = textField(item, 'host');
    const outcome = textField(item, 'result');
    return name === null || host === null || outcome === null ? null : { name, host, result: outcome };
  });
  return checks === null ? null : { checks };
}

function pickRun(result: Rec): CanaryRunView | null {
  const run = asRec(field(result, 'run'));
  if (run === null) return null;
  const runId = textField(run, 'runId');
  const state = textField(run, 'state');
  const round = field(run, 'round');
  const latestAttemptId = nullableText(run, 'latestAttemptId');
  const rawParked = field(run, 'parked');
  const parked = rawParked === null ? null : asRec(rawParked);
  const reason = parked === null ? null : textField(parked, 'reason');
  const parkedBad = rawParked === undefined || (rawParked !== null && reason === null);
  if (runId === null || state === null || typeof round !== 'number' || latestAttemptId === undefined || parkedBad) {
    return null;
  }
  return { runId, state, round, parked: reason === null ? null : { reason }, latestAttemptId };
}

function pickAttempt(result: Rec): CanaryAttemptView | null {
  const attempt = asRec(field(result, 'attempt'));
  const artifacts = attempt === null ? null : asRec(field(attempt, 'artifacts'));
  const usage = attempt === null ? null : asRec(field(attempt, 'usage'));
  if (attempt === null || artifacts === null || usage === null) return null;
  const state = textField(attempt, 'state');
  const sessionId = nullableText(attempt, 'sessionId');
  const headCommit = nullableText(artifacts, 'headCommit');
  const commits = field(artifacts, 'commitsSinceBase');
  const costUsd = field(usage, 'costUsd');
  const costOk = costUsd === null || typeof costUsd === 'number';
  const commitsOk = Array.isArray(commits) && (commits as unknown[]).every((c) => typeof c === 'string');
  if (state === null || sessionId === undefined || headCommit === undefined || !costOk || !commitsOk) return null;
  return { state, sessionId, headCommit, commitsSinceBase: commits as string[], costUsd: costUsd as number | null };
}

function pickEvidence(result: Rec): CanaryEvidenceView | null {
  const assessment = asRec(field(result, 'assessment'));
  if (assessment === null) return null;
  const candidateHeadSha = textField(assessment, 'candidateHeadSha');
  if (candidateHeadSha === null) return null;
  const verificationReceipts = pickArray(field(assessment, 'verificationReceipts'), (item) => {
    const procedureName = textField(item, 'procedureName');
    const outcome = textField(item, 'result');
    const head = textField(item, 'candidateHeadSha');
    return procedureName === null || outcome === null || head === null
      ? null
      : { procedureName, result: outcome, candidateHeadSha: head };
  });
  const reviewReceipts = pickArray(field(assessment, 'reviewReceipts'), (item) => {
    const kindValue = field(item, 'kind');
    const kind = kindValue === undefined ? 'code-review' : typeof kindValue === 'string' ? kindValue : null;
    const outcome = textField(item, 'result');
    const head = textField(item, 'candidateHeadSha');
    return kind === null || outcome === null || head === null ? null : { kind, result: outcome, candidateHeadSha: head };
  });
  if (verificationReceipts === null || reviewReceipts === null) return null;
  return { candidateHeadSha, verificationReceipts, reviewReceipts };
}

// ---------------------------------------------------------------------------------------------------------------
// One call

interface CallContext {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch: CanaryFetch;
}

interface CallSpec<T> {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
  readonly timeoutMs: number;
  readonly outcome: string;
  readonly allowNotFound: boolean;
  readonly pick: (result: Rec) => T | null;
}

type FailureReason = 'refused' | 'error' | 'unreadable' | 'timeout';
type Exchange = { readonly ok: true; readonly status: number; readonly envelope: Envelope } | { readonly ok: false; readonly reason: FailureReason };

function statusFailure(status: number): FailureReason {
  return status >= 500 ? 'error' : 'refused';
}

async function exchange(ctx: CallContext, spec: CallSpec<unknown>): Promise<Exchange> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs);
  try {
    const headers: Record<string, string> = { authorization: `Bearer ${ctx.token}`, accept: 'application/json' };
    if (spec.body !== undefined) headers['content-type'] = 'application/json';
    const response = await ctx.fetch(`${ctx.baseUrl}${spec.path}`, {
      method: spec.method,
      headers,
      ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status !== 200 && response.status !== 404) return { ok: false, reason: statusFailure(response.status) };
    const text = await readBounded(response, MAX_CANARY_ANSWER_BYTES);
    const envelope = text === null ? null : decodeText(text);
    return envelope === null ? { ok: false, reason: 'unreadable' } : { ok: true, status: response.status, envelope };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'error' };
  } finally {
    clearTimeout(timer);
  }
}

function interpret<T>(spec: CallSpec<T>, status: number, envelope: Envelope): CanaryCallResult<T> {
  if (status === 404) {
    return spec.allowNotFound && envelope.code === 'NOT_FOUND' ? { ok: true, value: null } : { ok: false, reason: 'refused' };
  }
  if (envelope.code !== 'OK') return { ok: false, reason: 'refused' };
  const result = envelope.result;
  const outcome = result === null ? null : textField(result, 'outcome');
  if (result === null || outcome === null) return { ok: false, reason: 'unreadable' };
  if (outcome === 'not-found' && spec.allowNotFound) return { ok: true, value: null };
  if (outcome !== spec.outcome) return { ok: false, reason: 'refused' };
  const value = spec.pick(result);
  return value === null ? { ok: false, reason: 'unreadable' } : { ok: true, value };
}

async function call<T>(ctx: CallContext, spec: CallSpec<T>): Promise<CanaryCallResult<T>> {
  const answer = await exchange(ctx, spec);
  return answer.ok ? interpret(spec, answer.status, answer.envelope) : { ok: false, reason: answer.reason };
}

function refusedCall(): Promise<{ readonly ok: false; readonly reason: 'refused' }> {
  return Promise.resolve({ ok: false, reason: 'refused' });
}

function buildApi(ctx: CallContext, timing: CanaryTiming, close: () => Promise<CanaryCleanup>): CanaryApi {
  const read = <T>(path: string, outcome: string, pick: (result: Rec) => T | null): Promise<CanaryCallResult<T>> =>
    call(ctx, { method: 'GET', path, timeoutMs: timing.callMs, outcome, allowNotFound: true, pick });
  return {
    registerProject: (project) =>
      ID_PATTERN.test(project.projectId)
        ? call(ctx, {
            method: 'POST',
            path: '/v1/projects',
            body: project,
            timeoutMs: timing.callMs,
            outcome: 'registered',
            allowNotFound: false,
            pick: () => ({ outcome: 'registered' as const }),
          })
        : refusedCall(),
    probeProject: (projectId) =>
      ID_PATTERN.test(projectId)
        ? call(ctx, {
            method: 'POST',
            path: `/v1/projects/${projectId}/probe`,
            body: {},
            timeoutMs: timing.probeMs,
            outcome: 'probed',
            allowNotFound: true,
            pick: pickProbe,
          })
        : refusedCall(),
    registerWorkOrder: (workOrder) =>
      ID_PATTERN.test(workOrder.workOrderId)
        ? call(ctx, {
            method: 'POST',
            path: '/v1/work-orders',
            body: workOrder,
            timeoutMs: timing.callMs,
            outcome: 'registered',
            allowNotFound: false,
            pick: (result) => {
              const order = asRec(field(result, 'workOrder'));
              return order !== null && textField(order, 'id') === workOrder.workOrderId
                ? { workOrderId: workOrder.workOrderId }
                : null;
            },
          })
        : refusedCall(),
    readRun: (runId) => (ID_PATTERN.test(runId) ? read(`/v1/runs/${runId}`, 'listed', pickRun) : refusedCall()),
    readAttempt: (attemptId) =>
      ID_PATTERN.test(attemptId) ? read(`/v1/attempts/${attemptId}`, 'found', pickAttempt) : refusedCall(),
    readEvidence: (headSha) =>
      HEAD_PATTERN.test(headSha) ? read(`/v1/heads/${headSha}/evidence`, 'found', pickEvidence) : refusedCall(),
    close,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Start, ready check and removal

function defaultSignal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  process.kill(pid, signal);
}

function defaultFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Removes one file; the name of the step when it is still there afterwards. */
function removeFile(path: string, step: string): string | null {
  try {
    rmSync(path, { force: true });
  } catch {
    // The check below decides.
  }
  try {
    lstatSync(path);
    return step;
  } catch {
    return null;
  }
}

interface Session {
  readonly deps: CanaryApiDeps;
  readonly timing: CanaryTiming;
  readonly tokenPath: string;
  readonly loginCodePath: string;
  child: CanaryChild | null;
  ended: boolean;
}

function removeSecrets(session: Session): string | null {
  return removeFile(session.tokenPath, 'token-file') ?? removeFile(session.loginCodePath, 'login-code-file');
}

/** SIGTERM, a grace period, SIGKILL. True when the child has ended. */
async function endChild(session: Session): Promise<boolean> {
  const { child } = session;
  if (child === null || session.ended) return true;
  const { pid } = child;
  if (pid === undefined) return false;
  const send = session.deps.signal ?? defaultSignal;
  const waitEnd = async (ms: number): Promise<boolean> => {
    await Promise.race([child.exited, sleep(ms)]);
    return session.ended;
  };
  for (const [signal, ms] of [['SIGTERM', session.timing.stopGraceMs], ['SIGKILL', session.timing.stopGraceMs]] as const) {
    try {
      send(pid, signal);
    } catch {
      // The process may be gone already; the wait below shows it.
    }
    if (await waitEnd(ms)) return true;
  }
  return false;
}

async function finish(session: Session): Promise<{ readonly cleanup: CanaryCleanup; readonly step: string | null }> {
  const stopped = await endChild(session);
  const removed = removeSecrets(session);
  const step = removed ?? (stopped ? null : 'child');
  return { cleanup: step === null ? 'done' : 'incomplete', step };
}

async function probeOnce(session: Session, baseUrl: string, token: string, signal: AbortSignal): Promise<boolean> {
  const send = async (path: string, headers: Record<string, string>): Promise<boolean> => {
    const response = await session.deps.fetch(`${baseUrl}${path}`, { method: 'GET', headers, redirect: 'manual', signal });
    await response.body?.cancel().catch(() => undefined);
    return response.status === 200;
  };
  return (await send('/health', {})) && (await send('/v1/projects', { authorization: `Bearer ${token}` }));
}

async function waitReady(session: Session, baseUrl: string, token: string): Promise<boolean> {
  const deadline = Date.now() + session.timing.readyMs;
  while (!session.ended && Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(session.timing.callMs, Math.max(1, deadline - Date.now())));
    try {
      if (await probeOnce(session, baseUrl, token, controller.signal)) return !session.ended;
    } catch {
      // Not up yet.
    } finally {
      clearTimeout(timer);
    }
    await sleep(session.timing.pollMs);
  }
  return false;
}

export interface OpenCanaryApiInput {
  readonly build: string;
  readonly runDir: string;
  readonly installationFile: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly deps: CanaryApiDeps;
}

function isPrivateDir(path: string): boolean {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && (stats.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function childEnv(input: OpenCanaryApiInput, paths: { state: string; token: string; gh: string }, port: number) {
  const pick = (name: string): Record<string, string> => {
    const value = input.baseEnv[name];
    return typeof value === 'string' ? { [name]: value } : {};
  };
  return {
    ...pick('PATH'),
    ...pick('HOME'),
    ...pick('TMPDIR'),
    HOST: '127.0.0.1',
    NITRO_HOST: '127.0.0.1',
    PORT: String(port),
    FLEET_STATE_DIR: paths.state,
    FLEET_INSTALLATION_FILE: input.installationFile,
    FLEET_API_TOKEN_FILE: paths.token,
    GH_CONFIG_DIR: paths.gh,
  };
}

function failed(
  reason: 'build-incomplete' | 'not-ready',
  outcome: { readonly cleanup: CanaryCleanup; readonly step: string | null },
): OpenCanaryApiResult {
  return { ok: false, reason, ...outcome };
}

/** Starts the API of `build` for one test. The token and the login code are on disk only until the API is ready. */
export async function openCanaryApi(input: OpenCanaryApiInput): Promise<OpenCanaryApiResult> {
  const { deps, runDir } = input;
  const timing: CanaryTiming = { ...DEFAULT_TIMING, ...deps.timing };
  const entry = join(input.build, API_ENTRY);
  const none = { cleanup: 'done', step: null } as const;
  if (!isFile(entry)) return failed('build-incomplete', none);
  if (!isPrivateDir(runDir)) return failed('not-ready', none);
  const paths = { state: join(runDir, 'state'), token: join(runDir, TOKEN_FILE), gh: join(runDir, 'gh-config') };
  const session: Session = {
    deps,
    timing,
    tokenPath: paths.token,
    loginCodePath: join(paths.state, LOGIN_CODE_FILE),
    child: null,
    ended: false,
  };
  const token = randomBytes(32).toString('base64url');
  try {
    mkdirSync(paths.state, { mode: 0o700 });
    mkdirSync(paths.gh, { mode: 0o700 });
    writeFileSync(paths.token, token, { flag: 'wx', mode: 0o600 });
    const port = await (deps.freePort ?? defaultFreePort)();
    const child = deps.start({
      command: process.execPath,
      args: [entry],
      env: childEnv(input, paths, port),
      cwd: input.build,
    });
    session.child = child;
    void child.exited.then(() => {
      session.ended = true;
    });
    const ready = await waitReady(session, `http://127.0.0.1:${String(port)}`, token);
    if (!ready) return failed('not-ready', await finish(session));
    const left = removeSecrets(session);
    if (left !== null) return failed('not-ready', await finish(session));
    return { ok: true, api: buildApi({ baseUrl: `http://127.0.0.1:${String(port)}`, token, fetch: deps.fetch }, timing, closeOnce(session)) };
  } catch {
    return failed('not-ready', await finish(session));
  }
}

function closeOnce(session: Session): () => Promise<CanaryCleanup> {
  let first: Promise<CanaryCleanup> | null = null;
  return () => {
    first ??= finish(session).then((outcome) => outcome.cleanup);
    return first;
  };
}
