/**
 * The read-only settings summary of the shared onboarding flow (plan unit U7,
 * first part), pure half: turn one installation load result into the value
 * `GET /v1/settings` will answer. Nothing here touches a filesystem, a
 * subprocess, the network or the clock.
 *
 * The summary is an explicit allow-list: every field is copied by name from
 * the load result, so a field added to the installation later stays out until
 * it is named here. Credential file paths are copied; credential values and
 * the owner public key are not, and a telemetry salt is reduced to a flag.
 * `withoutSettingsLocations` gives the view without ssh aliases and paths.
 */

import {
  AGY_SECURITY_TEXT,
  AGY_SECURITY_TEXT_VERSION,
} from '@fleet/installation';

import type {
  CostClass,
  DeclaredFilesystemScope,
  FleetInstallation,
  FleetInstallationModel,
  HostModel,
  HostRole,
  HostRunnerModel,
  HostTransport,
  LoadResult,
  RunnerCapabilitySource,
  SeatHealth,
  SeatModel,
  SeatRole,
} from '@fleet/installation';

import { summariseAutoMerge } from '../policy/auto-merge.js';
import type { AutoMergeSummary } from '../policy/auto-merge.js';
import { summariseFreeTier } from '../seats/free-tier.js';
import type { FreeTierSummary } from '../seats/free-tier.js';

/** The one error an unrecognised load status is reported as. */
export const SETTINGS_UNKNOWN_STATUS_ERROR =
  'settings: the installation load result has an unknown status';

/** Where one credential file lives: the installation section and the path it names. */
export interface SettingsCredentialPath {
  readonly section: string;
  readonly path: string;
}

/** The agy-specific part of a runner summary. */
export interface SettingsAgySummary {
  readonly mode: 'edit-only' | 'full';
  /** True when the runner is in `full` mode. */
  readonly full: boolean;
  /** True when a stored acknowledgement names another security text version. */
  readonly acknowledgementStale: boolean;
}

/** One runner as the read-only settings view shows it. */
export interface SettingsRunnerSummary {
  readonly kind: 'opencode' | 'agy';
  readonly capabilitySource: RunnerCapabilitySource;
  readonly filesystemScope: DeclaredFilesystemScope | 'unknown';
  readonly networkEgressRestricted: boolean | null;
  readonly cpuAndMemoryLimited: boolean | null;
  readonly processTreeTermination: boolean | null;
  /** agy runners only. */
  readonly agy?: SettingsAgySummary;
}

/** One host and, when it has one, its runner. */
export interface SettingsHostSummary {
  readonly name: string;
  readonly transport: HostTransport;
  readonly sshAlias?: string;
  readonly worktreeRoot?: string;
  readonly roles: readonly HostRole[];
  readonly runner?: SettingsRunnerSummary;
}

/** One seat, with only its non-secret fields. */
export interface SettingsSeatSummary {
  readonly id: string;
  readonly tool: string;
  readonly model: string;
  readonly variant?: string;
  readonly agent?: string;
  readonly roles: readonly SeatRole[];
  readonly costClass?: CostClass;
  readonly health?: SeatHealth;
  readonly state?: 'active' | 'inactive';
  readonly reason?: string;
  readonly until?: string;
}

/** The versioned security text shown with the settings. */
export interface SettingsSecurityText {
  readonly version: string;
  readonly text: string;
}

/**
 * The read-only summary answer of `GET /v1/settings`. `freeTier`, `autoMerge`
 * and the host, seat and tool lists are filled only for a loaded file; an
 * absent file still carries an environment-derived model, and none of it
 * appears here. `file`, `credentials` and each host's `sshAlias` and
 * `worktreeRoot` are absent from the view without locations.
 */
export interface SettingsSummary {
  readonly status: 'loaded' | 'absent' | 'invalid';
  readonly file?: string;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly hosts: readonly SettingsHostSummary[];
  readonly seats: readonly SettingsSeatSummary[];
  readonly tools: readonly string[];
  readonly freeTier?: FreeTierSummary;
  readonly autoMerge?: AutoMergeSummary;
  /** True when a telemetry salt is set; the salt itself is never copied. */
  readonly telemetrySaltSet: boolean;
  readonly security: SettingsSecurityText;
  readonly credentials?: readonly SettingsCredentialPath[];
}

function securityText(): SettingsSecurityText {
  return { version: AGY_SECURITY_TEXT_VERSION, text: AGY_SECURITY_TEXT };
}

function emptySummary(status: 'absent' | 'invalid'): SettingsSummary {
  return {
    status,
    errors: [],
    warnings: [],
    hosts: [],
    seats: [],
    tools: [],
    telemetrySaltSet: false,
    security: securityText(),
    credentials: [],
  };
}

function summariseRunner(runner: HostRunnerModel): SettingsRunnerSummary {
  const summary: SettingsRunnerSummary = {
    kind: runner.kind,
    capabilitySource: runner.capabilities.source,
    filesystemScope: runner.capabilities.filesystemScope,
    networkEgressRestricted: runner.capabilities.networkEgressRestricted,
    cpuAndMemoryLimited: runner.capabilities.cpuAndMemoryLimited,
    processTreeTermination: runner.capabilities.processTreeTermination,
  };
  if (runner.kind !== 'agy') {
    return summary;
  }
  const acknowledgement = runner.agyAcknowledgement;
  return {
    ...summary,
    agy: {
      mode: runner.agyMode,
      full: runner.agyMode === 'full',
      acknowledgementStale:
        acknowledgement !== undefined &&
        acknowledgement.textVersion !== AGY_SECURITY_TEXT_VERSION,
    },
  };
}

function summariseHost(name: string, host: HostModel): SettingsHostSummary {
  return {
    name,
    transport: host.transport,
    sshAlias: host.sshAlias,
    worktreeRoot: host.worktreeRoot,
    roles: [...host.roles],
    runner: host.runner === undefined ? undefined : summariseRunner(host.runner),
  };
}

function summariseSeat(seat: SeatModel): SettingsSeatSummary {
  return {
    id: seat.id,
    tool: seat.tool,
    model: seat.model,
    variant: seat.variant,
    agent: seat.agent,
    roles: [...seat.roles],
    costClass: seat.costClass,
    health: seat.health,
    state: seat.state,
    reason: seat.reason,
    until: seat.until,
  };
}

function collectCredentialPaths(
  installation: FleetInstallation,
  model: FleetInstallationModel,
): SettingsCredentialPath[] {
  const credentials: SettingsCredentialPath[] = [];
  const waves = installation.waves;
  if (waves !== undefined) {
    credentials.push({ section: 'waves.tokenFile', path: waves.tokenFile });
    if (waves.caFile !== undefined) {
      credentials.push({ section: 'waves.caFile', path: waves.caFile });
    }
  }
  const shelf = installation.shelf;
  if (shelf !== undefined && 'keyFile' in shelf) {
    credentials.push({ section: 'shelf.keyFile', path: shelf.keyFile });
  }
  const decisions = installation.decisions;
  if (decisions !== undefined && decisions.provider === 'jev') {
    credentials.push({ section: 'decisions.keyFile', path: decisions.keyFile });
  }
  for (const [name, host] of Object.entries(model.hosts)) {
    const authFile = host.runner?.authFile;
    if (authFile !== undefined) {
      credentials.push({
        section: `hosts.${name}.runner.authFile`,
        path: authFile,
      });
    }
  }
  return credentials;
}

function summariseLoaded(
  loadResult: Extract<LoadResult, { status: 'loaded' }>,
): SettingsSummary {
  const { installation, model } = loadResult;
  return {
    status: 'loaded',
    file: loadResult.file,
    errors: [],
    warnings: [...loadResult.warnings],
    hosts: Object.entries(model.hosts).map(([name, host]) =>
      summariseHost(name, host),
    ),
    seats: (model.seats ?? []).map(summariseSeat),
    tools: [...(model.tools ?? [])],
    freeTier: summariseFreeTier(installation),
    autoMerge: summariseAutoMerge(installation),
    telemetrySaltSet: installation.policy?.telemetry?.salt !== undefined,
    security: securityText(),
    credentials: collectCredentialPaths(installation, model),
  };
}

function summariseAbsent(
  loadResult: Extract<LoadResult, { status: 'absent' }>,
): SettingsSummary {
  return {
    ...emptySummary('absent'),
    warnings: [...loadResult.warnings],
  };
}

function summariseInvalid(
  loadResult: Extract<LoadResult, { status: 'invalid' }>,
): SettingsSummary {
  return {
    ...emptySummary('invalid'),
    file: loadResult.file,
    errors: [...loadResult.errors],
  };
}

/**
 * Build the read-only settings summary from one load result: the loaded file,
 * an absent one (empty lists, even though its model came from the
 * environment) or an invalid one (the loader's errors, no contents). A status
 * that is none of the three is reported as invalid with one fixed error.
 */
export function buildSettingsSummary(loadResult: LoadResult): SettingsSummary {
  switch (loadResult.status) {
    case 'loaded':
      return summariseLoaded(loadResult);
    case 'absent':
      return summariseAbsent(loadResult);
    case 'invalid':
      return summariseInvalid(loadResult);
    default:
      return {
        ...emptySummary('invalid'),
        errors: [SETTINGS_UNKNOWN_STATUS_ERROR],
      };
  }
}

/**
 * The same summary without what says where things are: the installation file,
 * the credential file paths, each host's ssh alias and worktree root, and the
 * loader's errors, which name the file.
 */
export function withoutSettingsLocations(
  summary: SettingsSummary,
): SettingsSummary {
  // An undefined member is left out of the JSON answer.
  return {
    ...summary,
    file: undefined,
    credentials: undefined,
    errors: [],
    hosts: summary.hosts.map((host) => ({
      ...host,
      sshAlias: undefined,
      worktreeRoot: undefined,
    })),
  };
}
