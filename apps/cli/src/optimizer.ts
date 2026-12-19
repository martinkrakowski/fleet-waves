/**
 * `fleet-v2 optimizer plan [--json]`: one suggest-only optimizer plan over the
 * selected state directory. The command reads runs, briefs, installation
 * capacity and repository history, and writes only the optimizer's own plan
 * files. It takes no conductor lock, composes no runtime and applies no
 * proposal.
 *
 * Exit codes: 0 when a plan was produced, 1 when the plan was refused, and 2
 * for a usage error. Refusals carry a fixed reason code only.
 */

import { basename, join } from 'node:path';
import { types } from 'node:util';

import { loadInstallation } from '@fleet/installation';
import {
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  LocalExecutor,
  OptimizerPlanFileAdapter,
  PlanWorkUnitsUseCase,
  WorkUnitFactsAdapter,
  type OptimizerPlan,
  type OptimizerPlanPort,
  type PlanWorkUnitsRequest,
  type PlanWorkUnitsResult,
  type WorkUnitFactsHost,
  type WorkUnitFactsPort,
} from '@fleet/work-execution';

import type { CliIo } from './index.js';

export const OPTIMIZER_HELP = `Usage: fleet-v2 optimizer plan [--json] (state: --state-dir <dir> or FLEET_STATE_DIR)
  optimizer plan [--json]  build one suggest-only plan; writes only <state>/optimizer/plan-<ts>.json and plan-latest.md
Exit codes: 0 planned, 1 refused, 2 usage error. The command applies nothing.`;

/**
 * The seams of the optimizer command. Production composes the read-only facts
 * adapter with the optimizer's own plan store. Tests may replace the plan,
 * either port or the source locations without starting a runtime.
 */
export interface OptimizerCliOptions {
  /** The selected state directory. A missing directory is refused. */
  readonly stateDir?: string;
  /** The clock used for the plan's generation instant. */
  readonly now?: () => string;
  /** Replaces the complete plan operation (tests only). */
  readonly plan?: (request: PlanWorkUnitsRequest) => Promise<PlanWorkUnitsResult>;
  /** Replaces the work-unit facts source (tests only). */
  readonly facts?: WorkUnitFactsPort;
  /** Replaces the optimizer plan store (tests only). */
  readonly plans?: OptimizerPlanPort;
  /** Replaces the proxy detector used by the pure domain functions. */
  readonly isProxy?: (value: unknown) => boolean;
  /** Unit ids to plan first, in order. */
  readonly criticalPath?: readonly string[];
  /** Hot files the unlock proposals may name. */
  readonly hotFiles?: PlanWorkUnitsRequest['hotFiles'];
  /** The orchestrator's briefs directory (defaults to `<repository>/briefs`). */
  readonly briefsDirectory?: string;
  /** The repository root used for the fixed first-parent history read. */
  readonly repositoryDirectory?: string;
  /** The repository name recorded with the units. */
  readonly repository?: string;
  /** The installation capacity source (defaults to the loaded installation). */
  readonly hosts?: () => Promise<readonly WorkUnitFactsHost[]>;
}

const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];

/** True for the optimizer group's help positions and nothing else. Never throws. */
export function optimizerHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return false;
    const first: unknown = argv[0];
    if (typeof first !== 'string') return false;
    if (HELP_TOKENS.includes(first) && argv.length === 1) return true;
    return (
      first === 'plan' &&
      argv.length === 2 &&
      (argv[1] === '--help' || argv[1] === '-h')
    );
  } catch {
    return false;
  }
}

function usage(io: CliIo): number {
  io.stderr(`Invalid optimizer arguments\n${OPTIMIZER_HELP}\n`);
  return 2;
}

/** The production composition: one facts read, one plan write, no runtime. */
function composePlan(
  stateDir: string,
  options: OptimizerCliOptions,
): (request: PlanWorkUnitsRequest) => Promise<PlanWorkUnitsResult> {
  const repositoryDirectory = options.repositoryDirectory ?? process.cwd();
  const facts =
    options.facts ??
    new WorkUnitFactsAdapter({
      briefsDirectory: options.briefsDirectory ?? join(repositoryDirectory, 'briefs'),
      repositoryDirectory,
      repository: options.repository ?? basename(repositoryDirectory),
      laneRuns: new LaneRunRepositoryAdapter({ stateDir, readOnly: true }),
      runJournal: new LaneRunJournalAdapter({ stateDir, readOnly: true }),
      hosts: { readHosts: options.hosts ?? readInstallationHosts },
      // The plan shape records aggregate capacity only. With no comparable
      // host snapshot, the adapter's documented empty previous capacity is
      // used rather than presenting the current capacity as unchanged.
      previousCapacity: { hosts: [] },
      commandExecutor: new LocalExecutor(),
    });
  const plans = options.plans ?? new OptimizerPlanFileAdapter({ stateDir });
  const useCase = new PlanWorkUnitsUseCase({
    facts,
    plans,
    isProxy: options.isProxy ?? ((value) => types.isProxy(value)),
  });
  return (request) => useCase.planWorkUnits(request);
}

/** The lane hosts and their lane budgets from the loaded installation. */
async function readInstallationHosts(): Promise<readonly WorkUnitFactsHost[]> {
  const loaded = loadInstallation();
  if (loaded.status === 'invalid') {
    throw new Error('installation could not be loaded');
  }
  const hosts: WorkUnitFactsHost[] = [];
  for (const [name, host] of Object.entries(loaded.model.hosts)) {
    if (!host.roles.includes('lane-runner') || host.runner === undefined || host.runner.optional === true) {
      continue;
    }
    if (host.runner.availability === 'draining' || host.runner.availability === 'absent') {
      continue;
    }
    hosts.push({
      name,
      eligible: true,
      maxLanes: Math.max(0, host.runner.maxLanes ?? 1),
    });
  }
  return hosts;
}

/** The short, fixed-field summary of one plan. */
function formatSummary(plan: OptimizerPlan): string {
  const unitsPerWave = plan.waves.map((wave) => wave.unitIds.length).join(',');
  const unlockProposals = plan.unlockAmendments.length + plan.unlockBatches.length;
  return [
    'optimizer plan',
    `waves=${plan.waves.length}`,
    `units-per-wave=${unitsPerWave}`,
    `conflicts=${plan.conflicts.length}`,
    `unlock-proposals=${unlockProposals}`,
    `stale-findings=${plan.stale.length}`,
    `lint-findings=${plan.briefLint.length}`,
    `assumed-free-slots=${plan.assumedCapacity.freeSlots}`,
  ].join(' ');
}

/**
 * `fleet-v2 optimizer plan [--json]`. The state directory is required, but the
 * command never creates a runtime and never takes the conductor driver lock.
 */
export async function optimizerCommand(
  argv: readonly string[],
  io: CliIo,
  options: OptimizerCliOptions = {},
): Promise<number> {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return usage(io);
    if (optimizerHelpRequested(argv)) {
      io.stdout(`${OPTIMIZER_HELP}\n`);
      return 0;
    }
    if (
      argv[0] !== 'plan' ||
      argv.length > 2 ||
      (argv.length === 2 && argv[1] !== '--json')
    ) {
      return usage(io);
    }

    const stateDir = options.stateDir;
    if (typeof stateDir !== 'string' || stateDir.trim().length === 0) {
      io.stderr('optimizer: no state directory\n');
      return 1;
    }

    const nowIso = (options.now ?? (() => new Date().toISOString()))();
    const request: PlanWorkUnitsRequest = {
      nowIso,
      criticalPath: options.criticalPath ?? [],
      hotFiles: options.hotFiles ?? [],
    };
    const plan = options.plan ?? composePlan(stateDir, options);
    const result = await plan(request);
    if (!result.ok) {
      io.stderr(`${result.reason}\n`);
      return 1;
    }

    if (argv.length === 2) {
      io.stdout(`${JSON.stringify(result.plan)}\n`);
    } else {
      io.stdout(`${formatSummary(result.plan)}\n`);
    }
    return 0;
  } catch {
    io.stderr('facts-unavailable\n');
    return 1;
  }
}
