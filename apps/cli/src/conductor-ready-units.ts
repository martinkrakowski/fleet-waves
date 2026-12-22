/**
 * `fleet-v2 conductor ready-units`: which briefs can be dispatched now, and why not the others.
 * Read-only: it dispatches, writes and fixes nothing, never fetches and never runs brief-lint.
 */

import { parseArgs } from 'node:util';

import {
  ListReadyUnitsUseCase,
  LocalExecutor,
  ReadyUnitSourceAdapter,
  type ListReadyUnitsRequest,
  type ListReadyUnitsResult,
  type ReadyUnit,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const DEFAULT_PROJECT_ID = 'fleet-v2';
const DEFAULT_REF = 'origin/main';
/** The forge port lists at most 500 merged pull requests; a longer window is refused there as partial. */
const DEFAULT_MERGED_DAYS = 8;
const DAY_MS = 86_400_000;

interface Flags {
  readonly request: Omit<ListReadyUnitsRequest, 'mergedSinceIso'>;
  readonly mergedDays: number;
  readonly min: number;
  readonly json: boolean;
  readonly all: boolean;
}

function numberFlag(value: string | undefined, pattern: RegExp): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!pattern.test(value)) {
    throw new Error('not a number');
  }
  return Number(value);
}

function parseFlags(argv: readonly string[]): Flags | null {
  try {
    const { values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        briefs: { type: 'string' },
        checkout: { type: 'string' },
        ref: { type: 'string', default: DEFAULT_REF },
        project: { type: 'string', default: DEFAULT_PROJECT_ID },
        lint: { type: 'string' },
        'budget-usd': { type: 'string' },
        'merged-days': { type: 'string' },
        min: { type: 'string' },
        json: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
      },
    });
    const paths = [values.briefs, values.checkout, values.lint].filter((value) => value !== undefined);
    if (values.briefs === undefined || values.checkout === undefined || paths.some((value) => !value.startsWith('/'))) {
      return null;
    }
    const unitBudgetUsd = numberFlag(values['budget-usd'], /^\d{1,4}(?:\.\d{1,2})?$/);
    return {
      request: {
        briefsDirectory: values.briefs,
        checkout: values.checkout,
        ref: values.ref,
        projectId: values.project,
        ...(values.lint === undefined ? {} : { lintFile: values.lint }),
        ...(unitBudgetUsd === undefined ? {} : { unitBudgetUsd }),
      },
      mergedDays: numberFlag(values['merged-days'], /^[1-9]\d{0,2}$/) ?? DEFAULT_MERGED_DAYS,
      min: numberFlag(values.min, /^\d{1,4}$/) ?? 0,
      json: values.json,
      all: values.all,
    };
  } catch {
    return null;
  }
}

function table(result: Extract<ListReadyUnitsResult, { outcome: 'listed' }>, units: readonly ReadyUnit[]): string {
  const width = Math.max(4, ...units.map((unit) => unit.unitId.length));
  const rows = units.map((unit) =>
    [unit.unitId.padEnd(width), `T${unit.tier ?? '?'}`, String(unit.unblocks).padStart(3), unit.reason.padEnd(21), unit.detail]
      .join('  ')
      .trimEnd(),
  );
  const counts = Object.entries(result.counts).filter(([, count]) => count > 0).map(([reason, count]) => `${count} ${reason}`);
  return [...rows, '', counts.join(', '), ...result.unread.map((source) => `not read: ${source}`), ''].join('\n');
}

export async function readyUnitsCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const flags = parseFlags(argv);
  if (flags === null) {
    io.stderr(`Invalid conductor ready-units arguments\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const { attemptRepository, forgeRead, workOrderRepository } = runtime.execution;
  const nowMs = options.now === undefined ? Date.now() : Date.parse(options.now());
  const result = await new ListReadyUnitsUseCase({
    source: new ReadyUnitSourceAdapter({ commandExecutor: new LocalExecutor() }),
    workOrderRepo: workOrderRepository,
    attemptRepo: attemptRepository,
    forgeRead,
  }).listReadyUnits({ ...flags.request, mergedSinceIso: new Date(nowMs - flags.mergedDays * DAY_MS).toISOString() });
  if (result.outcome !== 'listed') {
    io.stdout(`${JSON.stringify(result)}\n`);
    return 1;
  }
  // The merged units are more than half of the folder, so they are only counted unless asked for.
  const units = flags.all ? result.units : result.units.filter((unit) => unit.reason !== 'merged');
  io.stdout(flags.json ? `${JSON.stringify({ ...result, units })}\n` : table(result, units));
  if (result.counts.ready < flags.min) {
    io.stderr(`below ${flags.min} ready units: ${result.counts.ready} ready, ${result.counts.unknown} unknown\n`);
    return 1;
  }
  return 0;
}
