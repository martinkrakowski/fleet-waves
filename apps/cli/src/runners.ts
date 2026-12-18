/**
 * `fleet-v2 runners list [--json]` and `fleet-v2 runners doctor [--json]`:
 * `list` shows the registered pull runners next to the age of their last
 * authenticated pull, read from `GET /v1/runners`; `doctor` runs the runner
 * registry health checks and prints one line per check. Both are read-only:
 * they write nothing, take no driver lock, open no connection to a runner
 * host, and every failure is a fixed reason code, never a path, URL, token or
 * raw error message. Anything short of a complete answer is `unknown` or
 * `refused` and exits 1.
 */

import { Buffer } from 'node:buffer';
import { types } from 'node:util';

import {
  checkRunnerRegistry,
  readRunnerRegistryFile,
  type DoctorLine,
  type RunnerDoctorProbes,
  type RunnerRegistryEntry,
  type RunnerRegistryResult,
} from '@fleet/onboarding';

import { formatDoctorLine, type CliIo } from './index.js';

export const RUNNERS_HELP = `Usage: fleet-v2 runners list [--json] | fleet-v2 runners doctor [--json]
  runners list [--json]     list the registered runners with the age of their last pull (read-only)
  runners doctor [--json]   run the runner registry health checks, one line per check (read-only)
Environment: FLEET_RUNNER_REGISTRY_PATH (absolute registry file), FLEET_API_URL (http or https base URL).
Exit codes: 0 every check passed, 1 refused, unknown or failed check, 2 usage error. The credential-mode
check is never probed here, stays UNKNOWN and is excluded from the verdict.`;

export const RUNNERS_FETCH_TIMEOUT_MS = 5000;
export const RUNNERS_MAX_RESPONSE_BYTES = 262_144;
const MAX_HEARTBEAT_ENTRIES = 256;
const MAX_TIMER_MS = 2_147_483_647;
const RUNNER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];

export type RunnerHeartbeat = { readonly runnerId: string; readonly ageMs: number };

export type RunnerHeartbeatFailure = 'unreachable' | 'http-error' | 'invalid-response';

export type RunnerHeartbeatResult =
  | { readonly ok: true; readonly heartbeats: readonly RunnerHeartbeat[] }
  | { readonly ok: false; readonly reason: RunnerHeartbeatFailure };

export interface RunnersFetchResponse {
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  readonly body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<unknown> } } | null;
  text(): Promise<string>;
}

export type RunnersFetch = (
  url: string,
  init: { readonly method: 'GET'; readonly headers: Record<string, string>; readonly signal: AbortSignal; readonly redirect: 'error' },
) => Promise<RunnersFetchResponse>;

export interface RunnersCliOptions {
  /** Replaces `process.env` (tests only). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Replaces `globalThis.fetch` (tests only). */
  readonly fetchImpl?: RunnersFetch;
  /** Request budget in milliseconds; default 5000. */
  readonly timeoutMs?: number;
  /** In-memory bearer token supplied by the host's wiring; never read from the environment or disk. */
  readonly token?: string;
}

export interface RunnerHeartbeatDeps {
  readonly fetchImpl?: RunnersFetch;
  readonly timeoutMs?: number;
  readonly token?: string;
}

/** True when argv asks for help; never throws. */
export function runnersHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return false;
    const first: unknown = argv[0];
    if (typeof first !== 'string') return false;
    if (HELP_TOKENS.includes(first)) return true;
    if (first === 'list' || first === 'doctor') {
      return argv.length === 2 && (argv[1] === '--help' || argv[1] === '-h');
    }
    return false;
  } catch {
    return false;
  }
}

function ownData(record: object, key: string): { readonly present: boolean; readonly value?: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return { present: false };
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false };
  }
}

function isPlainRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !types.isProxy(value);
}

/** Parses the decoded `GET /v1/runners` envelope without invoking a getter or a proxy trap. Never throws. */
export function parseRunnerHeartbeatEnvelope(raw: unknown): RunnerHeartbeatResult {
  const invalid: RunnerHeartbeatResult = { ok: false, reason: 'invalid-response' };
  try {
    if (!isPlainRecord(raw)) return invalid;
    const code = ownData(raw, 'code');
    if (!code.present || code.value !== 'OK') return invalid;
    const result = ownData(raw, 'result');
    if (!result.present) return invalid;
    const list = result.value;
    if (!Array.isArray(list) || types.isProxy(list)) return invalid;
    const length = ownData(list, 'length');
    if (!length.present || typeof length.value !== 'number' || !Number.isSafeInteger(length.value)) return invalid;
    if (length.value < 0 || length.value > MAX_HEARTBEAT_ENTRIES) return invalid;
    const heartbeats: RunnerHeartbeat[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < length.value; index += 1) {
      const slot = ownData(list, String(index));
      if (!slot.present || !isPlainRecord(slot.value)) return invalid;
      const runnerId = ownData(slot.value, 'runnerId');
      const ageMs = ownData(slot.value, 'ageMs');
      if (!runnerId.present || typeof runnerId.value !== 'string' || !RUNNER_ID_PATTERN.test(runnerId.value)) return invalid;
      if (!ageMs.present || typeof ageMs.value !== 'number' || !Number.isFinite(ageMs.value) || ageMs.value < 0) return invalid;
      if (seen.has(runnerId.value)) return invalid;
      seen.add(runnerId.value);
      heartbeats.push({ runnerId: runnerId.value, ageMs: ageMs.value });
    }
    return { ok: true, heartbeats };
  } catch {
    return invalid;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (host === 'localhost' || host === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return m !== null && m.slice(1).every((octet) => Number(octet) <= 255);
}

export type ApiUrlCheck =
  | { readonly ok: true; readonly endpoint: string }
  | { readonly ok: false; readonly reason: 'api-url-missing' | 'api-url-invalid' };

/** Validates `FLEET_API_URL` and returns the runners endpoint. A bearer token never travels over non-loopback http. */
export function resolveRunnersEndpoint(raw: string | undefined, hasToken: boolean): ApiUrlCheck {
  if (typeof raw !== 'string' || raw.trim().length === 0) return { ok: false, reason: 'api-url-missing' };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'api-url-invalid' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'api-url-invalid' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'api-url-invalid' };
  if (url.protocol === 'http:' && hasToken && !isLoopbackHost(url.hostname)) {
    return { ok: false, reason: 'api-url-invalid' };
  }
  return { ok: true, endpoint: `${url.origin}${url.pathname.replace(/\/+$/, '')}/v1/runners` };
}

async function readBounded(response: RunnersFetchResponse): Promise<string | 'too-large'> {
  const declared = response.headers?.get('content-length') ?? null;
  if (declared !== null && Number(declared) > RUNNERS_MAX_RESPONSE_BYTES) return 'too-large';
  const body = response.body;
  if (body === undefined || body === null) {
    const text = await response.text();
    if (typeof text !== 'string') throw new TypeError('body');
    return Buffer.byteLength(text, 'utf8') > RUNNERS_MAX_RESPONSE_BYTES ? 'too-large' : text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > RUNNERS_MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return 'too-large';
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Fetches `GET /v1/runners` under a time and byte bound. Never throws and never carries a raw error. */
export async function fetchRunnerHeartbeats(baseUrl: string, deps: RunnerHeartbeatDeps = {}): Promise<RunnerHeartbeatResult> {
  const timeoutMs = deps.timeoutMs ?? RUNNERS_FETCH_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { ok: false, reason: 'unreachable' };
  }
  const token = typeof deps.token === 'string' && deps.token.length > 0 ? deps.token : undefined;
  const endpoint = resolveRunnersEndpoint(baseUrl, token !== undefined);
  if (!endpoint.ok) return { ok: false, reason: 'unreachable' };
  const fetchImpl: RunnersFetch | undefined = deps.fetchImpl ?? (globalThis.fetch as unknown as RunnersFetch | undefined);
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'unreachable' };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, Math.min(timeoutMs, MAX_TIMER_MS));
  });
  aborted.catch(() => undefined);
  try {
    let response: RunnersFetchResponse;
    try {
      response = await Promise.race([
        fetchImpl(endpoint.endpoint, {
          method: 'GET',
          headers: { accept: 'application/json', ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
          signal: controller.signal,
          redirect: 'error',
        }),
        aborted,
      ]);
    } catch {
      return { ok: false, reason: 'unreachable' };
    }
    if (typeof response !== 'object' || response === null) return { ok: false, reason: 'invalid-response' };
    const status = response.status;
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 299) {
      return { ok: false, reason: 'http-error' };
    }
    let text: string | 'too-large';
    try {
      text = await Promise.race([readBounded(response), aborted]);
    } catch {
      return { ok: false, reason: 'unreachable' };
    }
    if (text === 'too-large') return { ok: false, reason: 'invalid-response' };
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'invalid-response' };
    }
    return parseRunnerHeartbeatEnvelope(decoded);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

type ListOutcome = 'ok' | 'unknown' | 'refused';

interface ListedRunner {
  readonly runnerId: string;
  readonly host: string;
  readonly leaseScope: string;
  readonly maxHeartbeatAgeMs: number;
  readonly heartbeatAgeMs: number | null;
}

interface ListReport {
  readonly outcome: ListOutcome;
  readonly reason?: string;
  readonly runners: readonly ListedRunner[];
}

function listed(entries: readonly RunnerRegistryEntry[], ages: ReadonlyMap<string, number>): ListedRunner[] {
  return entries.map((entry) => ({
    runnerId: entry.runnerId,
    host: entry.host,
    leaseScope: entry.leaseScope,
    maxHeartbeatAgeMs: entry.maxHeartbeatAgeMs,
    heartbeatAgeMs: ages.get(entry.runnerId) ?? null,
  }));
}

function render(report: ListReport, json: boolean): string {
  if (json) return `${JSON.stringify(report, null, 2)}\n`;
  const lines = [`outcome: ${report.outcome}${report.reason === undefined ? '' : ` (${report.reason})`}`];
  for (const runner of report.runners) {
    const age = runner.heartbeatAgeMs === null ? 'unknown' : `${Math.round(runner.heartbeatAgeMs)}ms`;
    lines.push(`${runner.runnerId} host=${runner.host} scope=${runner.leaseScope} heartbeat=${age}`);
  }
  return `${lines.join('\n')}\n`;
}

function usage(io: CliIo): number {
  io.stderr(`Invalid runners arguments\n${RUNNERS_HELP}\n`);
  return 2;
}

async function buildReport(options: RunnersCliOptions): Promise<ListReport> {
  const env = options.env ?? process.env;
  const registryPath = env.FLEET_RUNNER_REGISTRY_PATH;
  if (typeof registryPath !== 'string' || registryPath.trim().length === 0) {
    return { outcome: 'refused', reason: 'registry-path-missing', runners: [] };
  }
  const registry = await readRunnerRegistryFile(registryPath);
  if (!registry.ok) return { outcome: 'refused', reason: registry.reason, runners: [] };
  const entries = registry.registry.runners;
  const unknown = (reason: string): ListReport => ({ outcome: 'unknown', reason, runners: listed(entries, new Map()) });

  const token = typeof options.token === 'string' && options.token.length > 0 ? options.token : undefined;
  const endpoint = resolveRunnersEndpoint(env.FLEET_API_URL, token !== undefined);
  if (!endpoint.ok) return unknown(endpoint.reason);
  const apiUrl = (env.FLEET_API_URL as string).trim();
  const fetched = await fetchRunnerHeartbeats(apiUrl, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(token === undefined ? {} : { token }),
  });
  if (!fetched.ok) return unknown(fetched.reason);
  const ages = new Map(fetched.heartbeats.map((heartbeat) => [heartbeat.runnerId, heartbeat.ageMs] as const));
  const runners = listed(entries, ages);
  if (runners.some((runner) => runner.heartbeatAgeMs === null)) {
    return { outcome: 'unknown', reason: 'incomplete-heartbeats', runners };
  }
  return { outcome: 'ok', runners };
}

interface DoctorReport {
  readonly lines: readonly DoctorLine[];
  readonly exitCode: 0 | 1;
}

const FALLBACK_CREDENTIAL_SUBJECT = 'runner';

/**
 * A credential path never leaves this command: the subject of every
 * `credential` line is replaced by the owning runner's id, or the fixed text
 * `runner` when no registry entry matches.
 */
function credentialSubjectReplaced(doctorLine: DoctorLine, entries: readonly RunnerRegistryEntry[]): DoctorLine {
  if (doctorLine.scope !== 'credential') return doctorLine;
  const owner = entries.find((entry) => entry.credentialFile === doctorLine.subject);
  return { ...doctorLine, subject: owner === undefined ? FALLBACK_CREDENTIAL_SUBJECT : owner.runnerId };
}

// The credential file lives on a runner host this read-only command never
// contacts, so the probe always rejects and the line stays UNKNOWN.
const rejectFileMode = async (): Promise<never> => {
  throw new Error('credential file mode is not probed by a read-only command');
};

function doctorExit(lines: readonly DoctorLine[]): 0 | 1 {
  return lines.every((doctorLine) => doctorLine.scope === 'credential' || doctorLine.status === 'PASS') ? 0 : 1;
}

async function buildDoctorReport(options: RunnersCliOptions): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const registryPath = env.FLEET_RUNNER_REGISTRY_PATH;
  let registryResult: RunnerRegistryResult = { ok: false, reason: 'missing' };
  let entries: readonly RunnerRegistryEntry[] = [];
  if (typeof registryPath === 'string' && registryPath.trim().length > 0) {
    const registry = await readRunnerRegistryFile(registryPath);
    if (registry.ok) {
      registryResult = { ok: true, registry: registry.registry };
      entries = registry.registry.runners;
    } else {
      registryResult = { ok: false, reason: registry.reason };
    }
  }

  // One fetch, one clock reading taken after it; when it fails, or
  // FLEET_API_URL is missing or invalid, no heartbeat probe is offered and
  // every heartbeat line is UNKNOWN.
  let heartbeatMs: RunnerDoctorProbes['runnerHeartbeatMs'] | undefined;
  let doctorOptions: { readonly nowMs: () => number } | undefined;
  if (registryResult.ok) {
    const token = typeof options.token === 'string' && options.token.length > 0 ? options.token : undefined;
    const endpoint = resolveRunnersEndpoint(env.FLEET_API_URL, token !== undefined);
    if (endpoint.ok) {
      const fetched = await fetchRunnerHeartbeats((env.FLEET_API_URL as string).trim(), {
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(token === undefined ? {} : { token }),
      });
      if (fetched.ok) {
        const nowMs = Date.now();
        const ages = new Map(fetched.heartbeats.map((heartbeat) => [heartbeat.runnerId, heartbeat.ageMs] as const));
        heartbeatMs = async (runnerId) => {
          const age = ages.get(runnerId);
          return age === undefined ? undefined : nowMs - age;
        };
        doctorOptions = { nowMs: () => nowMs };
      }
    }
  }

  const probes: RunnerDoctorProbes = {
    fileMode: rejectFileMode,
    ...(heartbeatMs === undefined ? {} : { runnerHeartbeatMs: heartbeatMs }),
  };
  const lines = (await checkRunnerRegistry(registryResult, probes, doctorOptions)).map((doctorLine) =>
    credentialSubjectReplaced(doctorLine, entries),
  );
  return { lines, exitCode: doctorExit(lines) };
}

function renderDoctor(lines: readonly DoctorLine[], json: boolean): string {
  return `${lines.map((doctorLine) => (json ? JSON.stringify(doctorLine) : formatDoctorLine(doctorLine))).join('\n')}\n`;
}

export async function runnersCommand(
  argv: readonly string[],
  io: CliIo,
  options: RunnersCliOptions = {},
): Promise<number> {
  if (runnersHelpRequested(argv)) {
    io.stdout(`${RUNNERS_HELP}\n`);
    return 0;
  }
  if (argv[0] !== 'list' && argv[0] !== 'doctor') return usage(io);
  const flags = argv.slice(1);
  if (flags.length > 1 || (flags.length === 1 && flags[0] !== '--json')) return usage(io);
  const json = flags.length === 1;
  if (argv[0] === 'doctor') {
    const report = await buildDoctorReport(options);
    io.stdout(renderDoctor(report.lines, json));
    return report.exitCode;
  }
  const report = await buildReport(options);
  io.stdout(render(report, json));
  return report.outcome === 'ok' ? 0 : 1;
}
