/**
 * The derived v2 model (plan section 1). Pure: no filesystem, environment or
 * clock access. The loader maps a file of either version onto this model and
 * derives every runner capability `source`; a file can never choose it (D4).
 */

import { copyDecisions } from './decision-consumers.js';
import type {
  ChainStep,
  ChainsSection,
  DerivedRunnerCapabilities,
  FleetInstallation,
  FleetInstallationModel,
  ForgeSection,
  ForgeSectionV2,
  HostModel,
  HostRole,
  HostRunnerModel,
  HostRunnerSection,
  HostSection,
  MutableHostModel,
  ReviewerTool,
  SeatModel,
  SeatSection,
} from './types.js';

import {
  DEFAULT_RUNNER_AVAILABILITY,
  DEFAULT_RUNNER_RANK,
} from './types.js';
import type { RunnerAvailability } from './types.js';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The review tools the review transport router dispatches (D1A). */
const REVIEWER_TOOLS: readonly ReviewerTool[] = ['opencode', 'api', 'grok', 'agy', 'claude'];

/**
 * Warning recorded in the load result when a v1 file still carries the
 * `shelf.baseUrl`/`keyFile` transport (D1): the fields are accepted and
 * ignored, and nothing consumes them today. The warning names no values.
 */
export const V1_SHELF_IGNORED_WARNING =
  'shelf: v1 shelf fields are accepted and ignored (D1); nothing consumes them today';

export interface ModelOutcome {
  readonly model: FleetInstallationModel;
  readonly warnings: string[];
  /** Derivation-time errors, present only when the chain filtering finds one. */
  readonly errors?: string[];
}

/** Capabilities a v1 or env-only runner asserts today, before D4 declarations. */
const LEGACY_ASSERTED_CAPABILITIES: DerivedRunnerCapabilities = {
  source: 'legacy-asserted',
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
};

/** Capabilities of a v2 runner that carries no declaration block. */
const UNDECLARED_CAPABILITIES: DerivedRunnerCapabilities = {
  source: 'undeclared',
  filesystemScope: 'unknown',
  networkEgressRestricted: null,
  cpuAndMemoryLimited: null,
  processTreeTermination: null,
};

/** Roles a v2 chain may carry, in the order they appear in the file. */
const CHAIN_ROLES = ['implementer', 'fix', 'reviewer', 'high-risk-reviewer'] as const;

/**
 * Map an installation of either file version onto the v2 model and derive
 * every runner capability `source` (D4): `declared` for a v2 runner with a
 * capabilities block, `undeclared` for one without, `legacy-asserted` only
 * for the v1 and env-only mapping. A v1 `shelf` section is ignored with a
 * warning naming D1 and never reaches the model.
 */
export function deriveInstallationModel(installation: FleetInstallation): ModelOutcome {
  return installation.schemaVersion === 2
    ? deriveModelFromV2(installation)
    : deriveModelFromV1(installation);
}

/** Copy a parsed v2 file onto the model, deriving each runner's source. */
function deriveModelFromV2(installation: FleetInstallation): ModelOutcome {
  const hosts: Record<string, HostModel> = Object.create(null);
  const fileHosts: Readonly<Record<string, HostSection>> = installation.hosts ?? {};
  for (const name of Object.keys(fileHosts)) {
    const host = fileHosts[name];
    hosts[name] = {
      transport: host.transport,
      ...(host.sshAlias !== undefined ? { sshAlias: host.sshAlias } : {}),
      ...(host.container !== undefined ? { container: host.container } : {}),
      ...(host.roleAliases !== undefined ? { roleAliases: host.roleAliases } : {}),
      worktreeRoot: host.worktreeRoot,
      ...(host.tmpDir !== undefined ? { tmpDir: host.tmpDir } : {}),
      roles: host.roles,
      ...(host.ciRunnerSlots !== undefined ? { ciRunnerSlots: [...host.ciRunnerSlots] } : {}),
      ...(host.runner !== undefined ? { runner: deriveHostRunner(host.runner) } : {}),
      ...(host.hostd !== undefined ? { hostd: host.hostd } : {}),
    };
  }
  const v2Shelf = installation.shelf !== undefined && 'provider' in installation.shelf
    ? installation.shelf
    : undefined;
  // With the flag off, drop free seats from every chain in the derived model
  // (the file is never changed); a role whose non-empty chain becomes empty
  // is a derivation error that fails the load (F6).
  const dropFreeSeats = installation.policy?.useFreeSeats === false;
  let chains = installation.chains;
  const errors: string[] = [];
  if (dropFreeSeats && installation.chains !== undefined) {
    const seatsById = new Map<string, SeatSection>(
      (installation.seats ?? []).map((seat) => [seat.id, seat]),
    );
    const derivedChains: Mutable<ChainsSection> = {};
    for (const role of CHAIN_ROLES) {
      const steps = installation.chains[role];
      if (steps === undefined) {
        continue;
      }
      const kept = steps.filter((step) => {
        const seat = seatsById.get(step.seatId);
        return seat === undefined || seat.costClass !== 'free';
      });
      if (steps.length > 0 && kept.length === 0) {
        errors.push(
          `chains.${role}: every seat is free and policy.useFreeSeats is false; add a paid or plan-quota seat`,
        );
      }
      if (kept.length > 0) {
        derivedChains[role] = kept;
      }
    }
    chains = derivedChains;
  }
  return {
    model: {
      schemaVersion: 2,
      hosts,
      ...(installation.tools !== undefined ? { tools: [...installation.tools] } : {}),
      ...(installation.seats !== undefined ? { seats: installation.seats.map(copySeat) } : {}),
      ...(chains !== undefined ? { chains } : {}),
      ...(installation.policy !== undefined ? { policy: installation.policy } : {}),
      ...(v2Shelf !== undefined ? { shelf: v2Shelf } : {}),
      ...(installation.forge !== undefined ? { forge: v2ForgeOf(installation.forge) } : {}),
      ...(installation.verification !== undefined
        ? { verification: { procedures: installation.verification.procedures } }
        : {}),
      ...(installation.waves !== undefined ? { waves: installation.waves } : {}),
      ...(installation.decisions !== undefined
        ? { decisions: copyDecisions(installation.decisions) }
        : {}),
      ...(installation.daemon !== undefined ? { daemon: installation.daemon } : {}),
      ...(installation.owner !== undefined
        ? { owner: { publicKey: installation.owner.publicKey } }
        : {}),
      ...(installation.stateDir !== undefined ? { stateDir: installation.stateDir } : {}),
    },
    warnings: [],
    ...(errors.length > 0 ? { errors } : {}),
  };
}



function deriveHostRunner(runner: NonNullable<HostSection['runner']>): HostRunnerModel {
  const capabilities: DerivedRunnerCapabilities =
    runner.capabilities === undefined
      ? UNDECLARED_CAPABILITIES
      : { source: 'declared', ...runner.capabilities };
  const common = {
    port: runner.port,
    ...(runner.tunnelOffset !== undefined ? { tunnelOffset: runner.tunnelOffset } : {}),
    ...(runner.authFile !== undefined ? { authFile: runner.authFile } : {}),
    capabilities,
    ...(runner.maxLanes !== undefined ? { maxLanes: runner.maxLanes } : {}),
    ...(runner.gateSlot !== undefined ? { gateSlot: runner.gateSlot } : {}),
    ...(runner.optional !== undefined ? { optional: runner.optional } : {}),
    ...(runner.rank !== undefined ? { rank: runner.rank } : {}),
    ...(runner.availability !== undefined
      ? { availability: runner.availability }
      : {}),
  };
  if (runner.kind === 'agy') {
    return {
      kind: 'agy',
      ...common,
      agyMode: runner.agyMode,
      ...(runner.agyAcknowledgement !== undefined
        ? { agyAcknowledgement: runner.agyAcknowledgement }
        : {}),
      ...(runner.guard !== undefined ? { guard: runner.guard } : {}),
      ...(runner.worktreeHost !== undefined ? { worktreeHost: runner.worktreeHost } : {}),
    };
  }
  return {
    kind: 'opencode',
    ...common,
    ...(runner.projects !== undefined ? { projects: runner.projects } : {}),
  };
}

/**
 * The scheduling rank a runner dispatches at (AB-TP3A): the declared rank,
 * or the documented default when the section or the field is absent.
 */
export function resolveRunnerRank(
  runner: HostRunnerSection | HostRunnerModel | undefined,
): number {
  return runner?.rank ?? DEFAULT_RUNNER_RANK;
}

/**
 * The declared availability of a runner (AB-TP3A): the declared value, or
 * the documented default when the section or the field is absent.
 */
export function resolveRunnerAvailability(
  runner: HostRunnerSection | HostRunnerModel | undefined,
): RunnerAvailability {
  return runner?.availability ?? DEFAULT_RUNNER_AVAILABILITY;
}

function copySeat(seat: SeatSection): SeatModel {
  return {
    id: seat.id,
    tool: seat.tool,
    model: seat.model,
    ...(seat.variant !== undefined ? { variant: seat.variant } : {}),
    ...(seat.agent !== undefined ? { agent: seat.agent } : {}),
    roles: seat.roles,
    costClass: seat.costClass,
    ...(seat.health !== undefined ? { health: seat.health } : {}),
    ...(seat.state !== undefined ? { state: seat.state } : {}),
    ...(seat.reason !== undefined ? { reason: seat.reason } : {}),
    ...(seat.until !== undefined ? { until: seat.until } : {}),
    ...(seat.reviewApiModel !== undefined
      ? { reviewApiModel: seat.reviewApiModel }
      : {}),
    ...(seat.contextTokens !== undefined ? { contextTokens: seat.contextTokens } : {}),
    ...(seat.dailyRequestBudget !== undefined ? { dailyRequestBudget: seat.dailyRequestBudget } : {}),
  };
}

/**
 * Map every v1 section onto the v2 model (plan section 1): the runner and its
 * fallback chain become one host's runner and the implementer chain, the
 * reviewer becomes the reviewer chain, the worktree and verification ssh
 * hosts become ssh hosts, and verification, forge (mode `github`) and waves
 * carry over. A runner mapped from v1 or the environment asserts today's
 * capabilities as `legacy-asserted`.
 */
function deriveModelFromV1(installation: FleetInstallation): ModelOutcome {
  const warnings: string[] = [];
  if (installation.shelf !== undefined) {
    warnings.push(V1_SHELF_IGNORED_WARNING);
  }

  const hosts: Record<string, MutableHostModel> = Object.create(null);
  const runner = installation.runner;
  const laneAlias = installation.worktree?.sshHost ?? runner?.host;
  const laneRunner: HostRunnerModel | undefined =
    runner === undefined
      ? undefined
      : {
          kind: 'opencode',
          ...(runner.remotePort !== undefined ? { port: runner.remotePort } : {}),
          capabilities: LEGACY_ASSERTED_CAPABILITIES,
        };
  const laneRoles: HostRole[] = ['lane-runner'];
  if (laneAlias !== undefined) {
    hosts[laneAlias] = {
      transport: 'ssh',
      sshAlias: laneAlias,
      roles: laneRoles,
      ...(laneRunner !== undefined ? { runner: laneRunner } : {}),
    };
  } else if (laneRunner !== undefined) {
    hosts['local'] = {
      transport: 'local',
      roles: laneRoles,
      runner: laneRunner,
    };
  }
  const verification = installation.verification;
  const verifierAlias = verification !== undefined && 'sshHost' in verification
    ? verification.sshHost
    : undefined;
  if (verifierAlias !== undefined) {
    const existing = hosts[verifierAlias];
    if (existing !== undefined) {
      existing.roles = [...existing.roles, 'verifier'];
    } else {
      hosts[verifierAlias] = {
        transport: 'ssh',
        sshAlias: verifierAlias,
        roles: ['verifier'],
      };
    }
  }

  const seats: SeatModel[] = [];
  const implementerSteps: ChainStep[] = [];
  const errors: string[] = [];
  const reviewer = installation.reviewer;
  const reviewerSeat: SeatModel | undefined = deriveReviewerSeat(reviewer, errors);
  const implementerSeat: SeatModel | undefined =
    runner?.model === undefined
      ? undefined
      : {
          id: 'implementer',
          tool: 'opencode',
          model: runner.model,
          ...(runner.variant !== undefined ? { variant: runner.variant } : {}),
          ...(runner.agent !== undefined ? { agent: runner.agent } : {}),
          roles: ['implementer'],
        };
  if (implementerSeat !== undefined) {
    seats.push(implementerSeat);
    implementerSteps.push({ seatId: implementerSeat.id });
    const fallbacks = runner?.fallbackChain ?? [];
    for (let index = 0; index < fallbacks.length; index += 1) {
      const fallback = fallbacks[index];
      if (fallback.model === undefined) {
        continue;
      }
      const seat: SeatModel = {
        id: `implementer-fallback-${index + 1}`,
        tool: 'opencode',
        model: fallback.model,
        ...(fallback.variant !== undefined ? { variant: fallback.variant } : {}),
        ...(fallback.agent !== undefined ? { agent: fallback.agent } : {}),
        roles: ['implementer'],
      };
      seats.push(seat);
      implementerSteps.push({ seatId: seat.id });
    }
  }
  if (reviewerSeat !== undefined) {
    seats.push(reviewerSeat);
  }

  const tools: string[] = [];
  for (const seat of seats) {
    if (!tools.includes(seat.tool)) {
      tools.push(seat.tool);
    }
  }

  const forge = installation.forge;
  const model: FleetInstallationModel = {
    schemaVersion: 2,
    hosts,
    ...(tools.length > 0 ? { tools } : {}),
    ...(seats.length > 0 ? { seats } : {}),
    ...(
      implementerSteps.length > 0 || reviewerSeat !== undefined
        ? {
            chains: {
              ...(implementerSteps.length > 0 ? { implementer: implementerSteps } : {}),
              ...(reviewerSeat !== undefined
                ? { reviewer: [{ seatId: reviewerSeat.id }] }
                : {}),
            },
          }
        : {}
    ),
    ...(forge !== undefined ? { forge: v2ForgeOf(forge) } : {}),
    ...(verification !== undefined ? { verification: { procedures: verification.procedures } } : {}),
    ...(installation.waves !== undefined ? { waves: installation.waves } : {}),
    ...(installation.owner !== undefined ? { owner: { publicKey: installation.owner.publicKey } } : {}),
  };
  return { model, warnings, ...(errors.length > 0 ? { errors } : {}) };
}

/**
 * The reviewer seat derived from a v1 `reviewer` section. The `tool` own
 * property is inspected through its descriptor so a throwing getter is never
 * invoked; absent `tool` defaults to `opencode` for backward compatibility.
 * Any invalid `tool` records a derivation error and omits the seat.
 */
function deriveReviewerSeat(
  reviewer: FleetInstallation['reviewer'],
  errors: string[],
): SeatModel | undefined {
  if (reviewer === undefined) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(reviewer, 'tool');
  if (descriptor !== undefined && ('get' in descriptor || 'set' in descriptor)) {
    errors.push('reviewer.tool: must be a plain data property');
    return undefined;
  }
  if (
    descriptor !== undefined &&
    descriptor.value !== undefined &&
    (typeof descriptor.value !== 'string' ||
      !REVIEWER_TOOLS.includes(descriptor.value as ReviewerTool))
  ) {
    errors.push('reviewer.tool: must be a known review tool');
    return undefined;
  }
  if (reviewer.model === undefined) {
    return undefined;
  }
  const tool: ReviewerTool =
    descriptor?.value === undefined ? 'opencode' : (descriptor.value as ReviewerTool);
  return {
    id: 'reviewer',
    tool,
    model: reviewer.model,
    ...(reviewer.variant !== undefined ? { variant: reviewer.variant } : {}),
    ...(reviewer.agent !== undefined ? { agent: reviewer.agent } : {}),
    roles: ['reviewer'],
  };
}

/** The v2 form of a forge section: v1 owner/repository becomes mode `github` (D6). */
function v2ForgeOf(forge: ForgeSection | ForgeSectionV2): ForgeSectionV2 {
  if ('mode' in forge) {
    return forge;
  }
  return { mode: 'github', owner: forge.owner, repo: forge.repo };
}
