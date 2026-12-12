/**
 * `fleet-v2 conductor land compare --legacy-state-dir <path>`: compares the
 * landing path's shadow carry decisions with the shell train's recorded
 * premerge-carry decisions and prints one JSON report of ids, codes and
 * counts. Read-only: no flag writes, enqueues or enables anything. Exit 0 only
 * when a report was produced, no unsafe disagreement exists and the exit bar is
 * met; 1 otherwise (including every report built on evidence-derived rows,
 * which cannot meet the bar, and every unavailable input); 2 usage.
 */

import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';
import { CompareLandShadowUseCase, LandAdoptionListAdapter, type CompareLandShadowResult } from '@fleet/work-execution';
import type { LandShadowLandingRowsPort } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import { createEvidenceLandingRows } from './conductor-land-rows.js';
import { landRepositoryDigest } from './conductor-land-ports.js';
import { forgeRepositoryOf } from './conductor-premerge-carry.js';
import type { CliIo } from './index.js';

const COMPARE_USAGE = `Usage: fleet-v2 conductor land compare --legacy-state-dir <path>
  Read-only comparison of the landing path's shadow carry decisions with the shell train's. Prints a
  JSON report; exit 0 only when the exit bar is met with no unsafe disagreement, 1 otherwise
  (including every report built on evidence-derived rows), 2 usage.`;
const DEADLINE_MS = 120_000;

export interface LandCompareDeps {
  readonly landingRows?: LandShadowLandingRowsPort;
  readonly legacy?: { readonly readLegacyTrainEvents?: FleetCliRuntime['execution']['legacyTrainState']['readLegacyTrainEvents'] };
  readonly isProxy?: IsProxy;
}

function usageError(io: CliIo, message: string): null {
  io.stderr(`${message}\n${COMPARE_USAGE}\n${CONDUCTOR_HELP}\n`);
  return null;
}

/** The `--legacy-state-dir` value, or a usage error. */
export function readLandCompareFlags(argv: readonly string[], io: CliIo): { readonly legacyStateDir: string } | null {
  let dir: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    if (name !== '--legacy-state-dir') {
      return usageError(
        io,
        token.startsWith('--') ? 'conductor land compare: unknown or unsupported flag' : 'conductor land compare takes no positional arguments',
      );
    }
    let value = eq === -1 ? undefined : token.slice(eq + 1);
    if (value === undefined) {
      index += 1;
      value = argv[index];
    }
    if (value === undefined || value === '' || value.startsWith('--') || value.includes('\0')) {
      return usageError(io, 'conductor land compare: --legacy-state-dir requires a path');
    }
    if (dir !== undefined) return usageError(io, 'conductor land compare: --legacy-state-dir given more than once');
    dir = value;
  }
  return dir === undefined ? usageError(io, 'conductor land compare requires --legacy-state-dir <path>') : { legacyStateDir: dir };
}

function exitFor(result: CompareLandShadowResult): number {
  return result.outcome === 'report' && result.report.unsafe === 0 && result.report.barEvidence.meetsBar ? 0 : 1;
}

/** `fleet-v2 conductor land compare`. */
export async function landCompareCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  deps: LandCompareDeps = {},
): Promise<number> {
  const flags = readLandCompareFlags(argv, io);
  if (flags === null) return 2;
  if (options.stateDir === undefined) {
    io.stderr(`conductor land compare needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${COMPARE_USAGE}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const emit = (value: Record<string, unknown>, code: number): number => {
    io.stdout(`${JSON.stringify(value)}\n`);
    return code;
  };
  const repository = forgeRepositoryOf(runtime.installation);
  if (repository === undefined) return emit({ outcome: 'unavailable', reason: 'repository-unknown' }, 1);
  const isProxy: IsProxy = deps.isProxy ?? ((value) => types.isProxy(value));
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const adoptions = new LandAdoptionListAdapter({ stateDir: options.stateDir, isProxy });
  const legacy = deps.legacy ?? runtime.execution.legacyTrainState;
  const useCase = new CompareLandShadowUseCase({
    landingRows: deps.landingRows ?? createEvidenceLandingRows(runtime, options.stateDir, adoptions, { isProxy, now: () => nowIso }),
    legacy: legacy.readLegacyTrainEvents === undefined ? {} : { readLegacyTrainEvents: legacy.readLegacyTrainEvents.bind(legacy) },
    isProxy,
  });
  let result: CompareLandShadowResult;
  try {
    result = await useCase.compare({
      repositoryDigest: landRepositoryDigest(repository),
      legacyStateDir: flags.legacyStateDir,
      nowIso,
      deadlineIso: new Date(Date.parse(nowIso) + DEADLINE_MS).toISOString(),
    });
  } catch {
    return emit({ outcome: 'unavailable', reason: 'comparison-invalid' }, 1);
  }
  if (result.outcome !== 'report') return emit({ outcome: 'unavailable', reason: result.reason }, 1);
  return emit({ outcome: 'report', rowsSource: result.rowsSource, ...result.report }, exitFor(result));
}
