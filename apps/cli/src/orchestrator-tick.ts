/**
 * `fleet-v2 orchestrator tick` and `fleet-v2 orchestrator ticks`: one read-only
 * shadow tick and the read-only view of its journal.
 *
 * The command line is decoded once at this boundary through one `createCodec`
 * schema per command group. A malformed token, unknown argument, missing or
 * wrong-typed field, reserved key or array-like input is a typed refusal that
 * the command reports as a usage error (exit 2); it never throws for hostile
 * text and never echoes a hostile value. A usage error names the fixed reason
 * code of the refusal (`out-of-bounds`, `pattern-mismatch`, ...), so an
 * operator learns why the text was refused without the text ever being
 * written to the output. The tick stores are new read-only adapters on the
 * durable state directory; without one the answer is `unknown` (exit 1),
 * never an empty success.
 */

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { types } from 'node:util';

import {
  resolveConductorPolicy,
  type FleetInstallation,
  type ResolvedConductorOrchestratorTickPolicy,
} from '@fleet/installation';
import { createCodec, type RootCodecSchema } from '@fleet/shared';
import {
  AttemptRepositoryAdapter,
  ConductorHaltAdapter,
  ConductorPassTraceAdapter,
  FileOrchestratorTickJournalAdapter,
  FindingsLogJsonlAdapter,
  LanePlanRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  ReadOrchestratorTicksUseCase,
  ReleaseStoreAdapter,
  WorkOrderRepositoryAdapter,
  type OrchestratorSnapshotHost,
  type OrchestratorSnapshotInput,
  type RunOrchestratorTickResult,
} from '@fleet/work-execution';

import type { CliIo } from './index.js';
import { buildOrchestratorTick, readTickInput, type OrchestratorTickRuntime } from './orchestrator-tick-wiring.js';
import { laneRunnerCandidateHosts } from './conductor-wiring.js';
import { parseFlags, type OrchestratorCliOptions, type OrchestratorRuntimeLike } from './orchestrator.js';
import { newUlid } from './ulid.js';

const POLICY_KEY = 'policy.conductor.orchestratorTick';
const MAX_TICK_ID_LENGTH = 31;
const MAX_LIMIT_LENGTH = 3;
const MAX_TIME_LENGTH = 64;
const TICK_ID_PATTERN = '^tick-[0-9A-Z]{26}$';
const LIMIT_PATTERN = '^([1-9][0-9]?|100)$';
const ZONED_INSTANT_PATTERN =
  '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$';
const TICK_ID_SCHEMA = {
  kind: 'string',
  maxLength: MAX_TICK_ID_LENGTH,
  pattern: TICK_ID_PATTERN,
} as const;
const LIMIT_SCHEMA = {
  kind: 'string',
  maxLength: MAX_LIMIT_LENGTH,
  pattern: LIMIT_PATTERN,
} as const;
const JSON_SCHEMA = { optional: { kind: 'literal', value: true } } as const;

const TICK_ARGUMENTS_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    once: { kind: 'literal', value: true },
    mode: { optional: { kind: 'enum', values: ['shadow', 'act'] } },
    json: JSON_SCHEMA,
  },
} as const satisfies RootCodecSchema;

const TICKS_LIST_ARGUMENTS_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    since: {
      optional: {
        kind: 'string',
        maxLength: MAX_TIME_LENGTH,
        pattern: ZONED_INSTANT_PATTERN,
      },
    },
    limit: { optional: LIMIT_SCHEMA },
    json: JSON_SCHEMA,
  },
} as const satisfies RootCodecSchema;

const TICKS_SHOW_ARGUMENTS_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    operands: {
      kind: 'array',
      maxItems: 1,
      items: TICK_ID_SCHEMA,
    },
    json: JSON_SCHEMA,
  },
} as const satisfies RootCodecSchema;

const TICK_ARGUMENTS_CODEC = createCodec('cli.orchestrator.tick.arguments', TICK_ARGUMENTS_SCHEMA, {
  isProxy: types.isProxy,
});
const TICKS_LIST_ARGUMENTS_CODEC = createCodec(
  'cli.orchestrator.ticks.list.arguments',
  TICKS_LIST_ARGUMENTS_SCHEMA,
  { isProxy: types.isProxy },
);
const TICKS_SHOW_ARGUMENTS_CODEC = createCodec(
  'cli.orchestrator.ticks.show.arguments',
  TICKS_SHOW_ARGUMENTS_SCHEMA,
  { isProxy: types.isProxy },
);

type DecodedResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

interface TickArguments {
  readonly once: true;
  readonly mode?: 'shadow' | 'act';
  readonly json?: true;
}

interface TicksListArguments {
  readonly since?: string;
  readonly limit?: string;
  readonly json?: true;
}

interface TicksShowArguments {
  readonly tickId: string;
  readonly json?: true;
}

function printJson(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value)}\n`);
}

/** A usage error: the fixed reason code of the refusal, never the refused text. */
function usageError(io: CliIo, label: string, reason: string): number {
  io.stderr(`Invalid orchestrator ${label} arguments: ${reason}\n`);
  return 2;
}

function refused(io: CliIo, reason: string, policyKey?: string): number {
  printJson(io, {
    outcome: 'refused',
    reason,
    ...(policyKey === undefined ? {} : { policyKey }),
  });
  return 1;
}

function unknown(io: CliIo, reason: string): number {
  printJson(io, { outcome: 'unknown', reason });
  return 1;
}

/** Converts the closed flag-map into a plain record; boolean flags become `true`. */
function flagRecord(
  flags: Map<string, string[]>,
  booleans: readonly string[],
  skip: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [name, values] of flags) {
    if (skip.includes(name)) continue;
    out[name] = booleans.includes(name) ? true : values[0] ?? '';
  }
  return out;
}

function validTokenedInput(argv: readonly string[]): boolean {
  return Array.isArray(argv) && argv.every((token) => typeof token === 'string');
}

/**
 * Typed refusal for bad command text: non-array, non-string token, null,
 * wrong type or parse failure. Never throws a named error.
 */
function parseTickArguments(argv: readonly string[], io: CliIo): DecodedResult<TickArguments> | null {
  if (!validTokenedInput(argv)) return { ok: false, reason: 'wrong-type' };
  const flags = parseFlags(
    argv,
    { values: ['mode'], repeatable: [], booleans: ['once', 'json'] },
    io,
  );
  if (flags === null) return null;
  const decoded = TICK_ARGUMENTS_CODEC.decode(flagRecord(flags, ['once', 'json']));
  if (!decoded.ok) return { ok: false, reason: decoded.reason };
  return { ok: true, value: decoded.value as TickArguments };
}

function isValidZonedInstant(value: string): boolean {
  if (!Number.isFinite(Date.parse(value))) return false;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (match === null) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return (
    // The tick journal compares four-digit years from 1000 on.
    year! >= 1000 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    hour! <= 23 &&
    minute! <= 59 &&
    second! <= 59
  );
}

function parseTicksListArguments(argv: readonly string[], io: CliIo): DecodedResult<TicksListArguments> | null {
  if (!validTokenedInput(argv)) return { ok: false, reason: 'wrong-type' };
  const flags = parseFlags(
    argv,
    { values: ['since', 'limit'], repeatable: [], booleans: ['json'] },
    io,
  );
  if (flags === null) return null;
  const decoded = TICKS_LIST_ARGUMENTS_CODEC.decode(flagRecord(flags, ['json']));
  if (!decoded.ok) return { ok: false, reason: decoded.reason };
  const value = decoded.value as TicksListArguments;
  if (value.since !== undefined && !isValidZonedInstant(value.since)) {
    return { ok: false, reason: 'pattern-mismatch' };
  }
  return { ok: true, value };
}

function parseTicksShowArguments(argv: readonly string[], io: CliIo): DecodedResult<TicksShowArguments> | null {
  if (!validTokenedInput(argv)) return { ok: false, reason: 'wrong-type' };
  const flags = parseFlags(
    argv,
    { values: [], repeatable: [], booleans: ['json'], positionals: ['operands'] },
    io,
  );
  if (flags === null) return null;
  const operands = flags.get('operands') ?? [];
  const record = flagRecord(flags, ['json'], ['operands']);
  record['operands'] = operands;
  const decoded = TICKS_SHOW_ARGUMENTS_CODEC.decode(record);
  if (!decoded.ok) return { ok: false, reason: decoded.reason };
  const tickId = decoded.value.operands[0];
  if (typeof tickId !== 'string') return { ok: false, reason: 'wrong-type' };
  return { ok: true, value: { tickId, ...(decoded.value.json === true ? { json: true } : {}) } };
}

type StateDir =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'no-state-dir' | 'state-dir-missing' };

/** The durable state directory. A path that is no directory is refused: its empty stores would read as real ones. */
async function durableStateDirOf(options: OrchestratorCliOptions): Promise<StateDir> {
  const path = options.stateDir?.trim();
  if (path === undefined || path.length === 0) return { ok: false, reason: 'no-state-dir' };
  const isDirectory = await stat(path).then((found) => found.isDirectory(), () => false);
  return isDirectory ? { ok: true, path } : { ok: false, reason: 'state-dir-missing' };
}

function policyOf(installation: FleetInstallation | undefined): ResolvedConductorOrchestratorTickPolicy {
  return resolveConductorPolicy(installation?.policy).orchestratorTick;
}

function hostsOf(installation: FleetInstallation | undefined): readonly OrchestratorSnapshotHost[] | null {
  const candidates = laneRunnerCandidateHosts(installation);
  if (candidates === undefined || candidates.length === 0) return null;
  return candidates.map((candidate) => ({
    name: candidate.name,
    maxLanes: candidate.maxLanes ?? 1,
    gateSlots: null,
  }));
}

function tickRuntimeOf(
  runtime: OrchestratorRuntimeLike,
  installation: FleetInstallation | undefined,
  stateDir: string,
  hosts: readonly OrchestratorSnapshotHost[],
  nowIso: () => string,
): OrchestratorTickRuntime {
  const execution = runtime.execution;
  if (execution === undefined) throw new Error('execution ports missing');
  return {
    installation,
    stateDir,
    newUlid,
    nowIso,
    sha256: (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex'),
    executionJournal: execution.executionJournal,
    forgeRead: execution.forgeRead,
    executorForHostName: execution.executorForHostName,
    runRepo: new LaneRunRepositoryAdapter({ stateDir, readOnly: true }),
    runJournal: new LaneRunJournalAdapter({ stateDir, readOnly: true }),
    attemptRepo: new AttemptRepositoryAdapter({ stateDir, readOnly: true }),
    workOrders: new WorkOrderRepositoryAdapter({ stateDir, readOnly: true }),
    lanePlans: new LanePlanRepositoryAdapter({ stateDir, readOnly: true }),
    findingsLog: new FindingsLogJsonlAdapter({ stateDir }),
    halt: new ConductorHaltAdapter({ stateDir, readOnly: true }),
    passTrace: new ConductorPassTraceAdapter({ stateDir, readOnly: true }),
    releaseStore: new ReleaseStoreAdapter(),
    hosts,
  };
}

/** A tick that got an answer it could use, or needed none; any other outcome is a refused or unknown tick. */
const COMPLETED_OUTCOMES: ReadonlySet<RunOrchestratorTickResult['outcome']> = new Set([
  'proposed',
  'actions-applied',
  'no-op',
  'skipped-unchanged',
] as const);

function tickSummaryOf(result: RunOrchestratorTickResult): Record<string, unknown> {
  return {
    tickId: result.tickId,
    outcome: result.outcome,
    journal: result.journal,
    proposals: result.proposals,
    accepted: result.accepted,
    seatId: result.seatId,
    costUsd: result.costUsd,
  };
}

/** `fleet-v2 orchestrator tick --once [--mode shadow] [--json]`. */
export async function orchestratorTickCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: OrchestratorRuntimeLike | undefined,
  options: OrchestratorCliOptions = {},
): Promise<number> {
  const parsed = parseTickArguments(argv, io);
  if (parsed === null) return 2;
  if (!parsed.ok) return usageError(io, 'tick', parsed.reason);
  const args = parsed.value;
  if (args.mode === 'act') return refused(io, 'act-mode');
  const found = await durableStateDirOf(options);
  if (!found.ok) return unknown(io, found.reason);
  const stateDir = found.path;
  const installation = runtime?.installation;
  const policy = policyOf(installation);
  if (policy.effectiveMode === 'act') return refused(io, 'act-mode');
  if (policy.effectiveMode === 'off') return refused(io, 'policy-off', POLICY_KEY);
  const hosts = hostsOf(installation);
  if (hosts === null) return unknown(io, 'no-lane-hosts');
  if (runtime?.execution === undefined || typeof runtime.execution.executorForHostName !== 'function') {
    return unknown(io, 'store-unavailable');
  }
  const nowIso = options.now ?? (() => new Date().toISOString());
  const tickRuntime = tickRuntimeOf(runtime, installation, stateDir, hosts, nowIso);
  const build = options.buildOrchestratorTick ?? buildOrchestratorTick;
  const read = options.readTickInput ?? readTickInput;
  try {
    const built = await build(tickRuntime, { policy });
    if (built === undefined) return refused(io, 'policy-off', POLICY_KEY);
    if (built.useCase === null) return unknown(io, 'no-tick-seat');
    const input: OrchestratorSnapshotInput | undefined = await read(built);
    const result = await built.useCase.execute({ mode: 'shadow', input });
    printJson(io, tickSummaryOf(result));
    return COMPLETED_OUTCOMES.has(result.outcome) && result.journal !== 'failed' ? 0 : 1;
  } catch {
    return unknown(io, 'tick-failed');
  }
}

function journalOf(stateDir: string): FileOrchestratorTickJournalAdapter {
  return new FileOrchestratorTickJournalAdapter({ stateDir });
}

async function ticksListCommand(
  argv: readonly string[],
  io: CliIo,
  options: OrchestratorCliOptions,
): Promise<number> {
  const parsed = parseTicksListArguments(argv, io);
  if (parsed === null) return 2;
  if (!parsed.ok) return usageError(io, 'ticks list', parsed.reason);
  const args = parsed.value;
  const found = await durableStateDirOf(options);
  if (!found.ok) return unknown(io, found.reason);
  const stateDir = found.path;
  const journal = journalOf(stateDir);
  const readJournal =
    args.since === undefined
      ? journal
      : {
          listWithDiagnostics: (query: { since?: string; limit: number }) =>
            journal.listWithDiagnostics({ ...query, since: args.since }),
          getWithDiagnostics: (tickId: string) => journal.getWithDiagnostics(tickId),
        };
  const useCase = new ReadOrchestratorTicksUseCase({ journal: readJournal });
  const result = await useCase.execute(args.limit === undefined ? {} : { limit: args.limit });
  printJson(io, result);
  return result.outcome === 'ok' ? 0 : 1;
}

async function ticksShowCommand(
  argv: readonly string[],
  io: CliIo,
  options: OrchestratorCliOptions,
): Promise<number> {
  const parsed = parseTicksShowArguments(argv, io);
  if (parsed === null) return 2;
  if (!parsed.ok) return usageError(io, 'ticks show', parsed.reason);
  const found = await durableStateDirOf(options);
  if (!found.ok) return unknown(io, found.reason);
  const stateDir = found.path;
  const useCase = new ReadOrchestratorTicksUseCase({ journal: journalOf(stateDir) });
  const result = await useCase.execute({ id: parsed.value.tickId });
  printJson(io, result);
  return result.outcome === 'ok' ? 0 : 1;
}

/** `fleet-v2 orchestrator ticks <list|show> ...`. */
export async function orchestratorTicksCommand(
  argv: readonly string[],
  io: CliIo,
  _runtime: OrchestratorRuntimeLike | undefined,
  options: OrchestratorCliOptions = {},
): Promise<number> {
  if (!validTokenedInput(argv)) {
    return usageError(io, 'ticks', 'wrong-type');
  }
  const subcommand = argv[0];
  const rest = argv.slice(1);
  if (subcommand === 'list') return ticksListCommand(rest, io, options);
  if (subcommand === 'show') return ticksShowCommand(rest, io, options);
  return usageError(io, 'ticks', 'unknown-subcommand');
}
