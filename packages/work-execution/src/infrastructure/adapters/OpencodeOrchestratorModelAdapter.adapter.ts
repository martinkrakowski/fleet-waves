// Adapter scaffold — implemented for lane OT-MODEL-OPENCODE.
/**
 * OpencodeOrchestratorModelAdapter asks one opencode seat through the
 * reviewed `bin/ocm-run` script. The snapshot is written to the lane host's
 * scratch worktree by an injected host-side writer; only a constant pointer
 * to `.lane/snapshot.md` reaches argv or the runner environment.
 *
 * The adapter admits one allow-listed agent name. Before every call it asks
 * the server (through the injected `readAgents`) for the agent's effective
 * permissions and refuses unless they deny everything except `read`; an empty
 * agent list from a cold server is asked again, as the shadow tick does. It
 * then verifies every tool event in the returned stream. The owner's
 * installation of the agent definition remains the precondition for running an
 * opencode orchestrator seat.
 */

import * as path from 'node:path';

import { isSafeSshHost } from '@fleet/shared';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  OrchestratorModelPort,
  OrchestratorModelResult,
  OrchestratorModelUnavailableReason,
} from '../../application/ports/out/OrchestratorModelPort.out-port.js';
import { buildRunnerEnv, defaultOcmRunPath } from './ExecutionRunnerAdapter.adapter.js';
import {
  callBudgetMs,
  leaseScratchDirectory,
  runWithinDeadline,
  scratchDirectoryRefusal,
  type ScratchLease,
} from './OrchestratorModelDeadline.helper.js';

/** The only opencode agent names an orchestrator tick may ask. */
export const ORCHESTRATOR_OPENCODE_AGENTS = ['orchestrator-tick'] as const;

/** The sole file the fixed prompt names. */
export const ORCHESTRATOR_OPENCODE_SNAPSHOT_PATH = '.lane/snapshot.md';

/** The fixed pointer placed on argv; it carries no snapshot or seat content. */
export const ORCHESTRATOR_OPENCODE_PROMPT =
  'Read only .lane/snapshot.md and follow the instructions at its top.';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:#@-]{0,127}$/;
const COMMAND_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const QUOTA_PATTERN = /(?:^|\D)(?:402|429)(?:\D|$)/;
/**
 * A quota condition on a failed run's stderr: an HTTP status named as one (`status 429`, `HTTP/1.1 402`,
 * `code: 429`, `error 429`) or its standard reason phrase. A bare number is never one: `took 429 ms` or a port
 * named 4290 says nothing about the provider.
 */
const STDERR_QUOTA_STATUS =
  /\b(?:status(?: code)?|http(?:\/\d(?:\.\d)?)?|code|error)\b[ :=#"']{0,4}(?:402|429)\b|\b(?:402 payment required|429 too many requests)\b/i;
const TOOL_EVENT_TYPES = new Set(['tool', 'tool_use', 'tool_call', 'tool-call', 'execute']);
const TEXT_EVENT_TYPES = new Set(['text']);
const QUOTA_STATUS_KEYS = new Set(['status', 'statusCode', 'status_code', 'httpStatus', 'code']);
const INPUT_TOKEN_KEYS = ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'input'];
const OUTPUT_TOKEN_KEYS = ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'output'];
const COST_KEYS = ['costUsd', 'cost_usd', 'cost'];
/** ssh's own failure exit: the lane host was never reached or the connection broke. */
const SSH_FAILURE_EXIT = 255;
const AGENT_LIST_RETRIES = 3;
const AGENT_LIST_RETRY_SLEEP_MS = 3_000;
const MAX_AGENT_LIST_ROWS = 1_000;
const MAX_PERMISSION_RULES = 10_000;
/** Actions probed against the effective permission rules; the first one not denied refuses the agent. */
const PERMISSION_PROBES = [
  '*', 'execute', 'shell', 'bash', 'edit', 'write', 'webfetch', 'websearch', 'subagent', 'task', 'browser',
  'external_directory', 'zz-unknown-action',
] as const;
/** The answer text, in total, one tick may return. */
const MAX_ANSWER_BYTES = 1024 * 1024;
/** Event lines one run may hold. */
const MAX_EVENT_LINES = 100_000;


/** The lane-runner host fields used to address an orchestrator tick. */
export interface OpencodeOrchestratorHost {
  readonly transport: 'local' | 'ssh';
  /** Required for an ssh host and ignored for a local host. */
  readonly sshAlias?: string;
  /** The opencode server port on the lane host. */
  readonly remotePort?: number | null;
  /** The orchestrator-side auth file `ocm-run` sources. */
  readonly authFile?: string | null;
  /** Accepted for shape compatibility with ExecutionRunnerHost; not used here. */
  readonly hostName?: string;
}

/** Writes the combined prompt and snapshot into the lane host's scratch worktree. */
export type OpencodeSnapshotWriter = (scratchDir: string, content: string) => Promise<void>;

/**
 * Reads the server's agent list for the scratch directory (`GET /api/agent` with the directory header) and returns
 * the decoded JSON body. A throw means the list could not be read. The adapter holds no credential: the reader is
 * the host-side wiring's.
 */
export type OpencodeAgentListReader = (scratchDir: string) => Promise<unknown>;

export interface OpencodeOrchestratorModelAdapterOptions {
  readonly seatId: string;
  readonly model: string;
  /** Must be one of ORCHESTRATOR_OPENCODE_AGENTS. */
  readonly agent: string;
  /** Absolute path of the scratch worktree on the lane host. */
  readonly scratchDir: string;
  readonly host: OpencodeOrchestratorHost;
  readonly executor: CommandExecutorPort;
  readonly writeSnapshot: OpencodeSnapshotWriter;
  readonly timeoutMs: number;
  /** Asked before every call; see {@link OpencodeAgentListReader}. */
  readonly readAgents: OpencodeAgentListReader;
  /** Waits between the repeated asks of an empty list; defaults to a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

interface ResolvedHost {
  readonly transport: 'local' | 'ssh';
  readonly sshAlias: string;
  readonly remotePort: number;
  readonly authFile?: string;
}

interface ResolvedOptions {
  readonly seatId: string;
  readonly model: string;
  readonly agent: (typeof ORCHESTRATOR_OPENCODE_AGENTS)[number];
  readonly scratchDir: string;
  readonly expectedSnapshotPath: string;
  readonly host: ResolvedHost;
  readonly executor: CommandExecutorPort;
  readonly writeSnapshot: OpencodeSnapshotWriter;
  readonly timeoutMs: number;
  readonly ocmRunBin: string;
  readonly readAgents: OpencodeAgentListReader;
  readonly sleep: (ms: number) => Promise<void>;
}

/** One usage field summed over the steps of a run; unknown as soon as one step lacks it. */
interface UsageSum {
  total: number;
  missing: boolean;
}

interface StreamState {
  readonly texts: string[];
  /** The number of events that carried usage: each is one step. */
  usageSteps: number;
  readonly inputSum: UsageSum;
  readonly outputSum: UsageSum;
  readonly costSum: UsageSum;
  quota: boolean;
  unsafeTool: boolean;
}

type StreamParse =
  | { readonly kind: 'parsed'; readonly state: StreamState }
  | { readonly kind: 'malformed' };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} is required`);
  }
  return value.trim();
}

function validatedAgent(value: unknown): (typeof ORCHESTRATOR_OPENCODE_AGENTS)[number] {
  if (typeof value !== 'string') {
    throw new Error('agent is required');
  }
  const allowed = ORCHESTRATOR_OPENCODE_AGENTS.find((candidate) => candidate === value);
  if (allowed === undefined) {
    throw new Error('agent is not an allowed orchestrator opencode agent');
  }
  return allowed;
}

function validatedModel(value: unknown): string {
  if (typeof value !== 'string' || !MODEL_PATTERN.test(value)) {
    throw new Error('model is not a safe model value');
  }
  return value;
}

function validatedScratchDir(value: unknown): string {
  // Exactly its own normalised absolute form: one directory, one spelling, one lease. Never repaired.
  const refusal = scratchDirectoryRefusal(value);
  if (refusal !== null) {
    throw new Error(`scratchDir: ${refusal}`);
  }
  return value as string;
}

function validatedTransport(value: unknown): 'local' | 'ssh' {
  if (value !== 'local' && value !== 'ssh') {
    throw new Error('host transport is invalid');
  }
  return value;
}

function validatedRemotePort(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 65_535
  ) {
    throw new Error('host remotePort is required');
  }
  return value;
}

function validatedSshAlias(value: unknown, transport: 'local' | 'ssh'): string {
  const sshAlias = typeof value === 'string' ? value.trim() : '';
  if (transport === 'ssh' && (sshAlias === '' || !isSafeSshHost(sshAlias))) {
    throw new Error('host sshAlias is required');
  }
  return sshAlias;
}

function validatedAuthFile(value: unknown): string | undefined {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new Error('host authFile is invalid');
  }
  const authFile = typeof value === 'string' ? value.trim() : '';
  return authFile === '' ? undefined : authFile;
}

function validatedHost(value: unknown): ResolvedHost {
  if (!isPlainRecord(value)) {
    throw new Error('host is required');
  }
  const transport = validatedTransport(value['transport']);
  const remotePort = validatedRemotePort(value['remotePort']);
  const sshAlias = validatedSshAlias(value['sshAlias'], transport);
  const authFile = validatedAuthFile(value['authFile']);
  return {
    transport,
    sshAlias,
    remotePort,
    ...(authFile === undefined ? {} : { authFile }),
  };
}

function validatedTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('timeoutMs is required');
  }
  return value;
}

function resolveOptions(options: OpencodeOrchestratorModelAdapterOptions): ResolvedOptions {
  if (!isPlainRecord(options)) {
    throw new Error('adapter options are required');
  }
  const seatId = requiredText(options.seatId, 'seatId');
  const model = validatedModel(options.model);
  const agent = validatedAgent(options.agent);
  const scratchDir = validatedScratchDir(options.scratchDir);
  const host = validatedHost(options.host);
  const executor = options.executor;
  const writeSnapshot = options.writeSnapshot;
  const timeoutMs = validatedTimeout(options.timeoutMs);
  if (!isPlainRecord(executor) || typeof executor.run !== 'function') {
    throw new Error('executor is required');
  }
  if (typeof writeSnapshot !== 'function') {
    throw new Error('writeSnapshot is required');
  }
  if (typeof options.readAgents !== 'function') {
    throw new Error('readAgents is required');
  }
  return {
    seatId,
    model,
    agent,
    scratchDir,
    expectedSnapshotPath: path.join(scratchDir, ORCHESTRATOR_OPENCODE_SNAPSHOT_PATH),
    host,
    executor,
    writeSnapshot,
    timeoutMs,
    ocmRunBin: defaultOcmRunPath(),
    readAgents: options.readAgents,
    sleep: typeof options.sleep === 'function' ? options.sleep : realSleep,
  };
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: 'allow' | 'deny' | 'ask';
}

/** The server's own matcher: `*` is any run, `?` any one character, the whole string, slashes normalised. */
function permissionMatch(value: string, pattern: string): boolean {
  const escaped = pattern
    .replaceAll('\\', '/')
    .replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`)
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  return new RegExp(`^(?:${escaped})$`, 's').test(value.replaceAll('\\', '/'));
}

function permissionRuleOf(value: unknown): PermissionRule | null {
  if (!isPlainRecord(value)) return null;
  const { action, resource, effect } = value;
  if (typeof action !== 'string' || typeof resource !== 'string') return null;
  if (effect !== 'allow' && effect !== 'deny' && effect !== 'ask') return null;
  return { action, resource, effect };
}

function permissionRulesOf(value: unknown): readonly PermissionRule[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PERMISSION_RULES) return null;
  const rules: PermissionRule[] = [];
  for (const entry of value) {
    const rule = permissionRuleOf(entry);
    if (rule === null) return null;
    rules.push(rule);
  }
  return rules;
}

function isBroadDeny(rule: PermissionRule): boolean {
  return rule.action === '*' && rule.resource === '*' && rule.effect === 'deny';
}

/** The structural rule: a broad deny exists and, after the last one, every rule that is not a deny is on `read`. */
function structurallyReadOnly(rules: readonly PermissionRule[]): boolean {
  const lastBroad = rules.map(isBroadDeny).lastIndexOf(true);
  if (lastBroad < 0) return false;
  return rules.slice(lastBroad + 1).every((rule) => rule.effect === 'deny' || rule.action === 'read');
}

function probeIsDenied(rules: readonly PermissionRule[], probe: string): boolean {
  const hits: number[] = [];
  rules.forEach((rule, index) => {
    if (permissionMatch(probe, rule.action)) hits.push(index);
  });
  const covering = hits.filter((index) => permissionMatch('*', rules[index]?.resource ?? ''));
  const last = covering[covering.length - 1];
  if (last === undefined || rules[last]?.effect !== 'deny') return false;
  return !hits.some((index) => index > last && rules[index]?.effect !== 'deny');
}

/** True when the effective permissions deny everything except `read`: the last matching rule wins, no match asks. */
export function permissionsAreReadOnly(value: unknown): boolean {
  const rules = permissionRulesOf(value);
  if (rules === null || !structurallyReadOnly(rules)) return false;
  return PERMISSION_PROBES.every((probe) => probeIsDenied(rules, probe));
}

/** The agent rows of a `GET /api/agent` body: a bare list or `{ data: [...] }`; `null` when it is neither. */
function agentRowsOf(body: unknown): readonly unknown[] | null {
  const rows = isPlainRecord(body) ? body['data'] : body;
  return Array.isArray(rows) && rows.length <= MAX_AGENT_LIST_ROWS ? rows : null;
}

type AgentCheck = 'read-only' | 'not-listed' | 'not-read-only' | 'unreadable';

function judgeAgent(body: unknown, agent: string): AgentCheck {
  const rows = agentRowsOf(body);
  if (rows === null) return 'unreadable';
  const mine = rows.filter((row) => isPlainRecord(row) && row['id'] === agent);
  const row = mine[0];
  if (!isPlainRecord(row)) return 'not-listed';
  return permissionsAreReadOnly(row['permissions']) ? 'read-only' : 'not-read-only';
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function firstNumber(record: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = numberOrNull(record[key]);
    if (value !== null) return value;
  }
  return null;
}

/** The first usage number any container of one event carries for the given keys. */
function firstContainerNumber(containers: readonly unknown[], keys: readonly string[]): number | null {
  for (const container of containers) {
    if (!isPlainRecord(container)) continue;
    const value = firstNumber(container, keys);
    if (value !== null) return value;
  }
  return null;
}

function addToSum(sum: UsageSum, value: number | null): void {
  if (value === null) {
    sum.missing = true;
    return;
  }
  sum.total += value;
}

/** Whether the event closes a step: its usage, even an empty one, is that step's. */
function isStepFinish(record: Record<string, unknown>): boolean {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  const types = [record['type'], part?.['type']];
  return types.includes('step_finish') || types.includes('step-finish');
}

/**
 * One event's usage is one step: its containers describe the same step, so each field is read once per event,
 * and the steps are summed. Every finished step counts, with or without usage; a step that lacks a field
 * makes that field unknown for the whole run.
 */
function readEventUsage(record: Record<string, unknown>, state: StreamState): void {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  const containers: unknown[] = [
    record['usage'],
    record['tokens'],
    part?.['usage'],
    part?.['tokens'],
    record,
    part,
  ];
  const input = firstContainerNumber(containers, INPUT_TOKEN_KEYS);
  const output = firstContainerNumber(containers, OUTPUT_TOKEN_KEYS);
  const cost = firstContainerNumber(containers, COST_KEYS);
  if (input === null && output === null && cost === null && !isStepFinish(record)) return;
  state.usageSteps += 1;
  addToSum(state.inputSum, input);
  addToSum(state.outputSum, output);
  addToSum(state.costSum, cost);
}

function summedUsage(sum: UsageSum, steps: number): number | null {
  return steps === 0 || sum.missing ? null : sum.total;
}

function textValues(record: Record<string, unknown>): readonly string[] {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  const values: string[] = [];
  if (typeof record['text'] === 'string') values.push(record['text']);
  if (part !== null && typeof part['text'] === 'string') values.push(part['text']);
  return values;
}

function isTextEvent(record: Record<string, unknown>): boolean {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  const type = typeof record['type'] === 'string' ? record['type'] : '';
  const partType = typeof part?.['type'] === 'string' ? part['type'] : '';
  return TEXT_EVENT_TYPES.has(type) || TEXT_EVENT_TYPES.has(partType);
}

function addEventText(record: Record<string, unknown>, state: StreamState): boolean {
  if (!isTextEvent(record)) return true;
  const values = textValues(record);
  if (values.length === 0 || new Set(values).size !== 1) return false;
  state.texts.push(values[0] ?? '');
  return true;
}

function toolName(value: unknown): string | null {
  if (typeof value === 'string') return value.trim();
  if (isPlainRecord(value) && typeof value['name'] === 'string') return value['name'].trim();
  return null;
}

function toolNames(record: Record<string, unknown>): readonly string[] {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  const names: string[] = [];
  for (const value of [part?.['tool'], part?.['name'], record['tool'], record['name']]) {
    const name = toolName(value);
    if (name !== null && name !== '') names.push(name);
  }
  return names;
}

function isToolEvent(record: Record<string, unknown>): boolean {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  const type = typeof record['type'] === 'string' ? record['type'] : '';
  const partType = typeof part?.['type'] === 'string' ? part['type'] : '';
  return (
    TOOL_EVENT_TYPES.has(type) ||
    TOOL_EVENT_TYPES.has(partType) ||
    part?.['tool'] !== undefined ||
    record['tool'] !== undefined
  );
}

function pathValues(record: Record<string, unknown>): readonly string[] {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  const state = isPlainRecord(part?.['state']) ? part['state'] : null;
  const recordState = isPlainRecord(record['state']) ? record['state'] : null;
  const inputs: unknown[] = [
    state?.['input'],
    part?.['input'],
    part?.['arguments'],
    recordState?.['input'],
    record['input'],
    record['arguments'],
  ];
  const paths: string[] = [];
  for (const input of inputs) {
    if (!isPlainRecord(input)) continue;
    for (const key of ['filePath', 'path']) {
      const value = input[key];
      if (typeof value === 'string' && value !== '') paths.push(value);
    }
  }
  return paths;
}

function isExecuteEvent(record: Record<string, unknown>): boolean {
  const part = isPlainRecord(record['part']) ? record['part'] : null;
  return record['type'] === 'execute' || part?.['type'] === 'execute';
}

function toolEventIsAllowed(record: Record<string, unknown>, expectedSnapshotPath: string): boolean {
  if (isExecuteEvent(record)) return false;
  const names = toolNames(record);
  if (names.length === 0 || new Set(names).size !== 1 || names[0] !== 'read') return false;
  const paths = pathValues(record);
  if (paths.length === 0 || new Set(paths).size !== 1) return false;
  const pathValue = paths[0];
  return pathValue === ORCHESTRATOR_OPENCODE_SNAPSHOT_PATH || pathValue === expectedSnapshotPath;
}

function isQuotaCode(value: unknown): boolean {
  if (value === 402 || value === 429) return true;
  return value === '402' || value === '429';
}

function quotaStatusEntry(key: string, value: unknown): boolean {
  if (QUOTA_STATUS_KEYS.has(key) && isQuotaCode(value)) return true;
  const isMessage = key === 'error' || key === 'message' || key === 'name';
  return isMessage && typeof value === 'string' && QUOTA_PATTERN.test(value);
}

function containsQuotaStatus(value: unknown): boolean {
  const pending: unknown[] = [value];
  let examined = 0;
  while (pending.length > 0 && examined < 10_000) {
    const current = pending.pop();
    examined += 1;
    if (Array.isArray(current)) {
      pending.push(...current);
      continue;
    }
    if (!isPlainRecord(current)) continue;
    for (const [key, child] of Object.entries(current)) {
      if (quotaStatusEntry(key, child)) return true;
      if (isPlainRecord(child) || Array.isArray(child)) pending.push(child);
    }
  }
  return false;
}

function applyEvent(record: Record<string, unknown>, state: StreamState, expectedSnapshotPath: string): boolean {
  if (containsQuotaStatus(record)) state.quota = true;
  readEventUsage(record, state);
  if (!addEventText(record, state)) return false;
  if (isToolEvent(record) && !toolEventIsAllowed(record, expectedSnapshotPath)) state.unsafeTool = true;
  return true;
}

function parseEventStream(stdout: string, expectedSnapshotPath: string): StreamParse {
  const state: StreamState = {
    texts: [],
    usageSteps: 0,
    inputSum: { total: 0, missing: false },
    outputSum: { total: 0, missing: false },
    costSum: { total: 0, missing: false },
    quota: false,
    unsafeTool: false,
  };
  const rawLines = stdout.split(/\r?\n/);
  if (rawLines.length > MAX_EVENT_LINES) return { kind: 'malformed' };
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (line === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { kind: 'malformed' };
    }
    if (!isPlainRecord(parsed) || !applyEvent(parsed, state, expectedSnapshotPath)) {
      return { kind: 'malformed' };
    }
  }
  return { kind: 'parsed', state };
}

function unavailable(
  seatId: string,
  reason: OrchestratorModelUnavailableReason,
): OrchestratorModelResult {
  return { kind: 'unavailable', seatId, reason };
}

export class OpencodeOrchestratorModelAdapter implements OrchestratorModelPort {
  readonly seatId: string;
  private readonly options: ResolvedOptions;
  /** The hold of the call in flight; at most one call per scratch directory runs, so there is one. */
  private lease: ScratchLease | null = null;

  constructor(options: OpencodeOrchestratorModelAdapterOptions) {
    this.options = resolveOptions(options);
    this.seatId = this.options.seatId;
  }

  async ask(request: {
    tickId: string;
    prompt: string;
    snapshotText: string;
    timeoutMs: number;
  }): Promise<OrchestratorModelResult> {
    // Held until the call has answered AND every step it started has settled: a late writer or run must
    // never overlap a second call in the same scratch directory. Refused at once, nothing started.
    const lease = leaseScratchDirectory(`opencode:${this.options.host.transport === 'ssh' ? this.options.host.sshAlias : 'local'}`, this.options.scratchDir);
    if (lease === null) {
      return unavailable(this.seatId, 'transport');
    }
    this.lease = lease;
    try {
      return await this.askGuarded(request);
    } catch {
      // An unexpected failure before a result is a transport failure, as on the agy port.
      return unavailable(this.seatId, 'transport');
    } finally {
      lease.finish();
    }
  }

  private async askGuarded(request: {
    tickId: string;
    prompt: string;
    snapshotText: string;
    timeoutMs: number;
  }): Promise<OrchestratorModelResult> {
    if (typeof request.prompt !== 'string' || typeof request.snapshotText !== 'string') {
      return unavailable(this.seatId, 'refused');
    }
    // One deadline for the whole call: the agent-list reads, their retry waits and the run share it.
    const budget = callBudgetMs(request.timeoutMs, this.options.timeoutMs);
    if (budget === null) {
      // A bound that is present but cannot be kept: a timeout at once, nothing started.
      return unavailable(this.seatId, 'timeout');
    }
    const deadline = Date.now() + budget;
    const refusal = await this.agentRefusal(deadline);
    if (refusal !== null) return refusal;
    const written = await this.writeWithinDeadline(request, deadline);
    if (written !== null) return written;
    const startedAt = Date.now();
    let result: CommandRunResult;
    try {
      const ran = await runWithinDeadline(
        deadline,
        () => this.options.executor.run(this.argv(), this.runOptions(deadline - Date.now())),
        this.lease,
      );
      // An executor that ignores its own timeout is still bound by the deadline.
      result =
        ran.kind === 'done'
          ? ran.value
          : { exitCode: null, signal: null, stdout: '', stderr: '', errorCode: 'timeout' };
    } catch {
      // An executor that throws never ran the command.
      return unavailable(this.seatId, 'transport');
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    return this.classifyResult(result, durationMs);
  }

  /**
   * Before every call: the server must list the agent and its effective permissions must deny everything except
   * `read`. An empty list from a cold server is asked again (up to 3 more times); a list that cannot be read is
   * `transport`, anything else is `refused`. Nothing is written or run when this refuses.
   */
  private async agentRefusal(deadline: number): Promise<OrchestratorModelResult | null> {
    for (let attempt = 0; ; attempt += 1) {
      const read = await this.readAgentList(deadline);
      if (read.kind === 'failed') return unavailable(this.seatId, read.reason);
      const body = read.body;
      const rows = agentRowsOf(body);
      if (rows !== null && rows.length === 0 && attempt < AGENT_LIST_RETRIES) {
        if (deadline - Date.now() <= AGENT_LIST_RETRY_SLEEP_MS) return unavailable(this.seatId, 'timeout');
        const slept = await runWithinDeadline(deadline, () => this.options.sleep(AGENT_LIST_RETRY_SLEEP_MS), this.lease);
        if (slept.kind === 'expired') return unavailable(this.seatId, 'timeout');
        continue;
      }
      return judgeAgent(body, this.options.agent) === 'read-only' ? null : unavailable(this.seatId, 'refused');
    }
  }

  /** One bounded read of the agent list: it may not take longer than what is left of the call's deadline. */
  private async readAgentList(deadline: number): Promise<
    { readonly kind: 'read'; readonly body: unknown } | { readonly kind: 'failed'; readonly reason: 'timeout' | 'transport' }
  > {
    try {
      const read = await runWithinDeadline(deadline, () => this.options.readAgents(this.options.scratchDir), this.lease);
      return read.kind === 'expired' ? { kind: 'failed', reason: 'timeout' } : { kind: 'read', body: read.value };
    } catch {
      return { kind: 'failed', reason: 'transport' };
    }
  }

  private argv(): readonly string[] {
    return [
      this.options.ocmRunBin,
      '--dir',
      this.options.scratchDir,
      '--agent',
      this.options.agent,
      '-m',
      this.options.model,
      '--format',
      'json',
      ORCHESTRATOR_OPENCODE_PROMPT,
    ];
  }

  /** Write the snapshot inside the call's deadline; null when it is written, else the unavailable result. */
  private async writeWithinDeadline(
    request: { readonly prompt: string; readonly snapshotText: string },
    deadline: number,
  ): Promise<OrchestratorModelResult | null> {
    try {
      const written = await runWithinDeadline(
        deadline,
        () => this.options.writeSnapshot(this.options.scratchDir, `${request.prompt}\n\n${request.snapshotText}`),
        this.lease,
      );
      return written.kind === 'expired' ? unavailable(this.seatId, 'timeout') : null;
    } catch {
      return unavailable(this.seatId, 'transport');
    }
  }

  /** The run's options; the timeout is what is left of the call's deadline. */
  private runOptions(remainingMs: number): CommandRunOptions {
    const overrides: Record<string, string> = {
      OCM_HOST: this.options.host.transport === 'ssh' ? this.options.host.sshAlias : '',
      OCM_REMOTE_PORT: String(this.options.host.remotePort),
    };
    if (this.options.host.authFile !== undefined) {
      overrides['OPENCODE_AUTH_FILE'] = this.options.host.authFile;
    }
    const env = buildRunnerEnv(overrides, { transport: this.options.host.transport }) as Readonly<
      Record<string, string>
    >;
    return {
      env,
      timeoutMs: Math.max(1, Math.floor(remainingMs)),
      maxBufferBytes: COMMAND_MAX_BUFFER_BYTES,
    };
  }

  private classifyResult(result: CommandRunResult, durationMs: number): OrchestratorModelResult {
    if (result.exitCode === null) {
      if (result.errorCode === 'timeout') return unavailable(this.seatId, 'timeout');
      return this.classifyNoExitCode(result, durationMs);
    }
    if (result.exitCode === 75 || result.exitCode === SSH_FAILURE_EXIT) return unavailable(this.seatId, 'transport');
    // A quota status on stderr counts only on a failed run: a clean exit with such text is not a quota failure.
    if (result.exitCode !== 0 && STDERR_QUOTA_STATUS.test(result.stderr)) {
      return unavailable(this.seatId, 'quota');
    }
    const parsed =
      result.stdout.trim() === ''
        ? null
        : parseEventStream(result.stdout, this.options.expectedSnapshotPath);
    return this.classifyParsedResult(result.exitCode, parsed, durationMs);
  }

  private classifyNoExitCode(result: CommandRunResult, durationMs: number): OrchestratorModelResult {
    if (result.errorCode === 'spawn-error') return unavailable(this.seatId, 'transport');
    if (STDERR_QUOTA_STATUS.test(result.stderr)) return unavailable(this.seatId, 'quota');
    // No exit status and no typed cause (and not an output overflow): the transport broke.
    if (result.errorCode !== 'max-buffer') return unavailable(this.seatId, 'transport');
    const parsed =
      result.stdout.trim() === ''
        ? null
        : parseEventStream(result.stdout, this.options.expectedSnapshotPath);
    return this.classifyParsedResult(-1, parsed, durationMs);
  }

  private classifyParsedResult(
    exitCode: number,
    parsed: StreamParse | null,
    durationMs: number,
  ): OrchestratorModelResult {
    if (parsed?.kind === 'parsed' && parsed.state.unsafeTool) {
      return unavailable(this.seatId, 'refused');
    }
    if (parsed?.kind === 'parsed' && parsed.state.quota) {
      return unavailable(this.seatId, 'quota');
    }
    if (exitCode !== 0) return unavailable(this.seatId, 'refused');
    if (parsed === null) return unavailable(this.seatId, 'empty');
    if (parsed.kind === 'malformed') return unavailable(this.seatId, 'refused');
    const state = parsed.state;
    const text = state.texts.join('\n');
    if (text.trim() === '') return unavailable(this.seatId, 'empty');
    if (Buffer.byteLength(text, 'utf8') > MAX_ANSWER_BYTES) return unavailable(this.seatId, 'refused');
    return {
      kind: 'answered',
      seatId: this.seatId,
      text,
      usage: {
        inputTokens: summedUsage(state.inputSum, state.usageSteps),
        outputTokens: summedUsage(state.outputSum, state.usageSteps),
        costUsd: summedUsage(state.costSum, state.usageSteps),
        durationMs,
      },
    };
  }
}
