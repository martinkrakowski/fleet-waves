/**
 * Typed shapes of `installation/fleet.json`, schema versions 1 and 2.
 *
 * The file holds host references and paths to credential files; it never holds
 * credential values. In the merged result produced by `loadInstallation` the
 * v1 `runner` fields are all optional because environment overrides may
 * create a partial runner section; `parseInstallation` still requires `agent`
 * and `model` whenever a v1 file carries a `runner` section. The one exception
 * is `policy.telemetry.salt`, an installation secret that is never printed,
 * logged or sent (telemetry plan §3.2).
 */

/** One seat in the runner fallback chain. */
export interface FallbackSeat {
  readonly agent: string;
  readonly model: string;
  readonly variant?: string;
}

/** The `runner` section. */
export interface RunnerSection {
  readonly agent?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly remotePort?: number;
  readonly host?: string;
  readonly ocmRunBin?: string;
  readonly fallbackChain?: readonly FallbackSeat[];
}

/** The `worktree` section. */
export interface WorktreeSection {
  readonly sshHost: string;
}

/** A coverage reader the verification adapter implements (plan 2026-10-26 §3.1). */
export type CoverageReaderName = 'vitest-summary' | 'hexagen-lint-json' | 'eslint-json';
export type CoverageUnitKind = 'tests' | 'files' | 'checks';

/** What a procedure must cover; absent keeps the exit-0 rule. Changing it needs a new policy revision. */
export interface ProcedureCoverage {
  readonly reader: CoverageReaderName;
  readonly unitKind: CoverageUnitKind;
  readonly minUnits: number;
}

/** One named verification procedure. */
export interface VerificationProcedure {
  readonly command: string;
  readonly args?: readonly string[];
  readonly coverage?: ProcedureCoverage;
}

/** The `verification` section. */
export interface VerificationSection {
  readonly sshHost?: string;
  readonly procedures: Readonly<Record<string, VerificationProcedure>>;
}

/** The `forge` section. */
export interface ForgeSection {
  readonly owner: string;
  readonly repo: string;
}

/** The review tools the review transport router dispatches (D1A). */
export type ReviewerTool = 'opencode' | 'api' | 'grok' | 'agy' | 'claude';

/** The `reviewer` section. */
export interface ReviewerSection {
  readonly agent: string;
  readonly model: string;
  readonly variant?: string;
  readonly tool?: ReviewerTool;
}

/** The `waves` section. */
export interface WavesSection {
  readonly baseUrl: string;
  readonly tokenFile: string;
  readonly caFile?: string;
  readonly ownerPublicKey?: string;
}

/**
 * The `owner` section: the pinned Ed25519 public key of the installation
 * owner. `publicKey` is the canonical base64 of exactly 32 raw key bytes
 * (see `parseOwnerPublicKey`); a raw Ed25519 seed is also 32 bytes, so the
 * secret screen cannot distinguish a seed from a public key.
 */
export interface OwnerSection {
  readonly publicKey: string;
}

/** The `shelf` section. */
export interface ShelfSection {
  readonly baseUrl: string;
  readonly keyFile: string;
}

/**
 * The v1 file shape, unchanged in meaning. `FleetInstallationV2` files map
 * onto the same v2 model through `deriveInstallationModel`.
 */
export interface FleetInstallationV1 {
  readonly schemaVersion: 1;
  readonly runner?: RunnerSection;
  readonly worktree?: WorktreeSection;
  readonly verification?: VerificationSection;
  readonly forge?: ForgeSection;
  readonly reviewer?: ReviewerSection;
  readonly waves?: WavesSection;
  readonly shelf?: ShelfSection;
  readonly owner?: OwnerSection;
}

// ---------------------------------------------------------------------------
// Schema v2 file shape
// ---------------------------------------------------------------------------

/** Roles one host may hold (plan section 1). */
export type HostRole = 'orchestrator' | 'lane-runner' | 'verifier';

/** How the installation reaches a host. */
export type HostTransport = 'local' | 'ssh';

/** Roles one seat may hold (plan section 3). */
export type SeatRole = 'implementer' | 'reviewer' | 'high-risk-reviewer';

/** Triggers that move a chain on to its next seat. */
export type ChainTrigger = '429' | '402' | 'timeout' | 'quota' | 'no-commit';

/** Cost class of a seat. */
export type CostClass = 'free' | 'plan-quota' | 'paid';

/** Operator-declared seat health (S1). Absent means healthy; an unhealthy seat is skipped by seat selection. */
export type SeatHealth = 'healthy' | 'unhealthy';

/** The chain keys: the three seat roles plus `fix`, the second-pass implementer chain (S1). */
export type ChainRole = SeatRole | 'fix';

/** Filesystem scope a v2 file may declare. `unknown` is derived only. */
export type DeclaredFilesystemScope = 'scoped-worktree' | 'inherited-directory';

/** How a runner capability declaration reached the derived model. Never a file field. */
export type RunnerCapabilitySource = 'declared' | 'undeclared' | 'legacy-asserted';

/**
 * A v2 runner capability declaration. There is no `source` field: a file
 * carrying one is refused, and the loader derives the source instead (D4).
 */
export interface RunnerCapabilityDeclaration {
  readonly networkEgressRestricted: boolean;
  readonly cpuAndMemoryLimited: boolean;
  readonly processTreeTermination: boolean;
  readonly filesystemScope: DeclaredFilesystemScope;
}

/**
 * The security-text acknowledgement a `full` agy runner must carry (D7).
 * `acceptedAt` is an ISO 8601 timestamp.
 */
export interface AgyAcknowledgement {
  readonly textVersion: string;
  readonly acceptedAt: string;
}

/**
 * The host-wide gate-slot throttle for conducted acceptance commands (KF-30b).
 * `path` is the absolute path of the trusted, host-installed `gate-slot`
 * wrapper the conducted gate prefixes every acceptance command with. `slots`
 * must equal the host-wide budget the hand-run gate uses; the code does not
 * enforce the equality, the operator declares it. A congestion `unknown`
 * verdict parks the run `ambiguous` at the gate (fail closed, visible to the
 * owner); automatic wait-and-retry is a separate unit (KF-30c).
 */
export interface GateSlotSection {
  readonly path: string;
  readonly slots: number;
  /**
   * The absolute folder on that host meant for the task caches of the
   * worktrees. Absent means no cache folder is declared. No command uses the
   * setting yet.
   */
  readonly cacheRoot?: string;
}

/**
 * The pinned-hash guard of an agy runner host: the ssh alias of the host that
 * runs the guard and the one single-line command (`<path> --check-hashes`)
 * it runs there. Exit 0 is clean, 75 busy, 255 or no exit unavailable, any
 * other exit changed. Neither value ever reaches a subprocess environment.
 */
export interface AgyGuardSection {
  readonly sshAlias: string;
  readonly command: string;
  /** Seconds to wait after a run before the post-check; absent means 0. */
  readonly settleSeconds?: number;
}

/**
 * The declared availability of a runner (AB-TP3A): `available` takes
 * dispatch, `draining` finishes in-flight work, `absent` is expected down.
 */
export type RunnerAvailability = 'available' | 'draining' | 'absent';

/** Documented runner rank and availability defaults and bounds (AB-TP3A). */
export const DEFAULT_RUNNER_RANK = 100;
export const MAX_RUNNER_RANK = 1000;
export const DEFAULT_RUNNER_AVAILABILITY: RunnerAvailability = 'available';
export const RUNNER_AVAILABILITY_VALUES: readonly RunnerAvailability[] = [
  'available',
  'draining',
  'absent',
];

/** The fields a host runner carries regardless of its kind. */
interface HostRunnerCommon {
  readonly port: number;
  /**
   * Scheduling rank among comparable runners; lower dispatches first.
   * Absent means `DEFAULT_RUNNER_RANK`.
   */
  readonly rank?: number;
  /** Declared availability; absent means `DEFAULT_RUNNER_AVAILABILITY`. */
  readonly availability?: RunnerAvailability;
  /**
   * The offset the bundled runner program adds to `port` when it dials the
   * server over an ssh tunnel. The frozen `bin/ocm-run` dials `port + 1`, so
   * the loader only accepts the offset that program implements; absent means 1.
   */
  readonly tunnelOffset?: number;
  readonly authFile?: string;
  readonly capabilities?: RunnerCapabilityDeclaration;
  readonly maxLanes?: number;
  readonly gateSlot?: GateSlotSection;
  /** When true the runner may be absent without blocking; absent means `false` (required). */
  readonly optional?: boolean;
}

/** The `runner` block of a v2 host (D7): the kind selects the extra fields. */
export interface OpencodeHostRunnerSection extends HostRunnerCommon {
  readonly kind: 'opencode';
  /**
   * The project ids this runner's server can see (CB2b). A host that declares
   * none serves only the platform project; a conducted run of any other
   * project starts only on a host that names it here (and has a clone entry in
   * the project profile). Opencode runners only; an agy runner refuses it.
   */
  readonly projects?: readonly string[];
}

/** An agy runner declares its mode (D7); `full` also needs the acknowledgement. */
export interface AgyHostRunnerSection extends HostRunnerCommon {
  readonly kind: 'agy';
  readonly agyMode: 'edit-only' | 'full';
  readonly agyAcknowledgement?: AgyAcknowledgement;
  readonly guard?: AgyGuardSection;
  /**
   * The lane host that holds the worktrees of this runner's runs: their git,
   * file, gate and review work runs there. Needs `guard`.
   */
  readonly worktreeHost?: string;
}

export type HostRunnerSection = OpencodeHostRunnerSection | AgyHostRunnerSection;

/** One systemd CI runner slot declared on a v2 host (OG-28a). */
export interface CiRunnerSlotSection {
  readonly name: string;
  readonly unit: string;
}

/** Whether a host's typed verbs go through its host agent: `off` keeps plain ssh. */
export type HostdMode = 'off' | 'shadow' | 'on';

/** The optional host agent setting of one ssh host. */
export interface HostdSection {
  readonly mode: HostdMode;
  /** Optional ssh destination used only for the host agent session. */
  readonly sshAlias?: string;
}

/** One named v2 host (plan section 1). */
export interface HostSection {
  readonly transport: HostTransport;
  readonly sshAlias?: string;
  /** Optional lowercase container name the host's runner runs in. */
  readonly container?: string;
  /**
   * Per-role ssh alias overrides: `roleAliases[role]` wins over `sshAlias`
   * for that role. Only roles the host holds may appear, and only on an ssh
   * host.
   */
  readonly roleAliases?: Readonly<Partial<Record<HostRole, string>>>;
  readonly worktreeRoot: string;
  readonly tmpDir?: string;
  readonly roles: readonly HostRole[];
  /** Optional systemd CI runner slots the host declares (OG-28a). */
  readonly ciRunnerSlots?: readonly CiRunnerSlotSection[];
  readonly runner?: HostRunnerSection;
  readonly hostd?: HostdSection;
}

/** One v2 seat (plan section 3). */
export interface SeatSection {
  readonly id: string;
  readonly tool: string;
  readonly model: string;
  readonly variant?: string;
  readonly agent?: string;
  readonly roles: readonly SeatRole[];
  readonly costClass: CostClass;
  readonly health?: SeatHealth;
  /** `inactive` turns the seat off in every chain, with `reason` and `until` as on a chain step. */
  readonly state?: 'active' | 'inactive';
  readonly reason?: string;
  readonly until?: string;
  /** Optional bare provider wire model id used only by the `api` review transport. */
  readonly reviewApiModel?: string;
  /** The model's context window in tokens, for the unit size recommendation; it limits nothing. */
  readonly contextTokens?: number;
  /** The number of model requests the seat may serve in one UTC day; absent means no budget. */
  readonly dailyRequestBudget?: number;
}

/**
 * A seat's state in one chain: `active` (the default), `inactive` (skipped, still defined) or `trial` (leads a
 * small share of runs and is never a fallback).
 */
export type SeatState = 'active' | 'inactive' | 'trial';

/** Why and how long a seat is inactive. Both only with `state: inactive`; a past `until` reads as active. */
export interface SeatPause {
  readonly reason?: string;
  readonly until?: string;
}

/** One ordered step of a role's chain. */
export interface ChainStep extends SeatPause {
  /** Absent means `active`. */
  readonly state?: SeatState;
  /** Lower goes first; absent means the step's position in the chain. */
  readonly priority?: number;
  /** Share among steps of equal priority (absent: 1); for a trial step, the percent of runs it leads (absent: 10). */
  readonly weight?: number;
  readonly seatId: string;
  readonly triggers?: readonly ChainTrigger[];
}

/** The v2 `chains` section: one ordered seat list per role. */
export interface ChainsSection {
  readonly implementer?: readonly ChainStep[];
  readonly reviewer?: readonly ChainStep[];
  readonly 'high-risk-reviewer'?: readonly ChainStep[];
  /**
   * The second-pass / fix implementer chain (S1). Its seats hold the
   * `implementer` role. Absent: fix rounds use the implementer chain.
   */
  readonly fix?: readonly ChainStep[];
}

/** One forbidden route rule of the policy shape. */
export interface ForbiddenRouteRule {
  readonly tool: string;
  readonly modelPattern: string;
}

/** How much of a lane's live session the tail may show (plan §3.7, D10). */
export type LiveTailContent = 'summaries' | 'full';

/**
 * The v2 `policy.liveTail` section. `summaries`: step index, tool name, path,
 * byte counts, elapsed time, exit codes, model and seat, runner status lines.
 * `full`: an installation opt-in to stream lane output through, never persisted.
 */
export interface LiveTailPolicy {
  readonly content: LiveTailContent;
}

/** What auto-merge does when acceptance is blocked by anything but a first-look ci-pending (plan A1, §4). */
export type AutoMergeOnBlocked = 'ask-owner' | 'hold';

/**
 * The v2 `policy.autoMerge` section (auto-merge plan A1). Off unless `enabled`; a
 * high-risk lane is excluded unless `allowHighRisk`. A present block names all three
 * fields. It grants nothing by itself: grants are issued per merge (AM3a, AM4a).
 */
export interface AutoMergePolicy {
  readonly enabled: boolean;
  readonly allowHighRisk: boolean;
  readonly onBlocked: AutoMergeOnBlocked;
}

/**
 * Reaper finding kinds that have a repair (conductor plan §3.9.2, D14, §3.10.4). The first four
 * are record-only; `merged-worktree` removes a merged worktree, `park-release` releases the worktree of
 * a long-parked run (archived, pushed, saved and removed, GCPARK1d) and `orphan-session` aborts a
 * session — all destructive and opt-in (D17, D14). `driverless-run` and `orphan-worktree` are
 * report-only and have no repair (D15: no worktree removal).
 */
export type ConductorReaperRepairKind =
  | 'dead-attempt'
  | 'leaked-slot'
  | 'stale-stop'
  | 'stale-attention'
  | 'merged-worktree'
  | 'park-release'
  | 'orphan-session';

/** Per-kind repair opt-ins as written in the file; an absent kind is off. */
export type ConductorReaperRepairs = Readonly<Partial<Record<ConductorReaperRepairKind, boolean>>>;

/** The v2 `policy.conductor.reaper.worktrees` block as written (§3.10.4); absent fields default. */
export interface ConductorReaperWorktreePolicy {
  readonly retentionHours?: number;
  readonly maxRemovalsPerPass?: number;
  readonly passBudgetSeconds?: number;
  /** Days a finished detached gate job directory is kept on its host before the sweep may remove it. */
  readonly gateJobRetentionDays?: number;
  /**
   * Opt-in extra cleanup roots (default: none). Each names a directory of git worktrees that belong to one
   * repository clone; the worktree sweep may remove an entry there only when every guard holds.
   */
  readonly extraRoots?: readonly ConductorReaperExtraRoot[];
}

/** One `policy.conductor.reaper.worktrees.extraRoots` entry as written. */
export interface ConductorReaperExtraRoot {
  /** Absolute directory holding the worktrees; never `/`. Also never the home directory or a host's `worktreeRoot` (checked at sweep time). */
  readonly path: string;
  /** Absolute path of the repository clone those worktrees are registered in. */
  readonly repository: string;
  /** The forge repository whose pull requests are read for merged or closed branches; absent: ancestry only. */
  readonly forge?: { readonly owner: string; readonly repo: string };
}

/** The v2 `policy.conductor.reaper.disk` block as written (§3.10.4, §3.10.6); absent fields default. */
export interface ConductorReaperDiskPolicy {
  readonly minFreePercent?: number;
  readonly clearFreePercent?: number;
}

/**
 * The v2 `policy.conductor.reaper.archive` block as written: the nightly off-disk
 * bundle of each project's `refs/archive/*`. `destination` is an absolute directory
 * (a `<project>` token is replaced by the project id); with none the bundle is off.
 */
export interface ConductorReaperArchivePolicy {
  readonly destination?: string;
  readonly retentionDays?: number;
  /** Project ids (as the bundle names them) left out of the nightly bundle; default none. */
  readonly excludeProjects?: readonly string[];
  /**
   * Opt-in lane archive: the absolute folder, on each lane's own host, a parked or stopped lane's full state is saved
   * and proven in before its worktree is released. Absent: no lane archive. Never `/`, and never a host's
   * `worktreeRoot`, an extra root or its clone, nor a folder inside or around one.
   */
  readonly lanes?: string;
  /** How long a run must be parked before it is archived and released (minutes, default 120); needs `lanes`. */
  readonly laneParkedMinutes?: number;
}

/** The v2 `policy.conductor.reaper` section as written; only `enabled` is required. */
export interface ConductorReaperPolicy {
  readonly enabled: boolean;
  readonly intervalMinutes?: number;
  readonly graceMinutes?: number;
  readonly staleStopMinutes?: number;
  readonly repairs?: ConductorReaperRepairs;
  readonly worktrees?: ConductorReaperWorktreePolicy;
  readonly disk?: ConductorReaperDiskPolicy;
  readonly archive?: ConductorReaperArchivePolicy;
}

/**
 * The v2 `policy.conductor` section as written (conductor plan §3.7, §3.9). Off unless
 * `enabled`; only `enabled` is required. It grants nothing by itself: forge actions still
 * need a policy grant (AM3a), merges also `policy.autoMerge`.
 */
/** How the conductor handles Tier 2 `premerge` status once an independent pre-merge review passes (CO21). */
export type ConductorPremergeMode = 'human-gate' | 'auto-attest';

export type ConductorSlowSuites = 'local' | 'ci';

/** What a new lane works in: a worktree of the project's clone, or a git repository of its own. */
export type ConductorLaneRepository = 'worktree' | 'own';

/** The configured orchestrator-tick mode. Act is additionally gated by `actEnabled`. */
export type ConductorOrchestratorTickMode = 'off' | 'shadow' | 'act';

/** The runner tools that may own an orchestrator-tick scratch checkout. */
export type ConductorOrchestratorTickTool = 'opencode' | 'agy';

/** The per-tick action caps as written; every absent cap takes its default. */
export interface ConductorOrchestratorTickCaps {
  readonly dispatch?: number;
  readonly stop?: number;
  readonly resume?: number;
  readonly close?: number;
  readonly ack?: number;
  readonly escalate?: number;
}

/** One runner host and the public-repository checkout used for tick scratch work. */
export interface ConductorOrchestratorTickScratchEntry {
  readonly host: string;
  readonly cloneDir: string;
}

/** The per-tool scratch hosts as written. */
export interface ConductorOrchestratorTickScratch {
  readonly opencode?: ConductorOrchestratorTickScratchEntry;
  readonly agy?: ConductorOrchestratorTickScratchEntry;
}

/** The v2 `policy.conductor.orchestratorTick` block as written; every field is optional. */
export interface ConductorOrchestratorTickPolicy {
  readonly mode?: ConductorOrchestratorTickMode;
  readonly actEnabled?: boolean;
  readonly everyPasses?: number;
  readonly chain?: readonly string[];
  readonly caps?: ConductorOrchestratorTickCaps;
  readonly timeoutMinutes?: number;
  readonly keepDays?: number;
  readonly scratch?: ConductorOrchestratorTickScratch;
  /** Absolute normalised directory holding operator-owned tick facts; absent means none. */
  readonly operatorDir?: string;
}

/**
 * The v2 `policy.conductor` section as written (conductor plan §3.7, §3.9). Off unless
 * `enabled`; only `enabled` is required. It grants nothing by itself: forge actions still
 * need a policy grant (AM3a), merges also `policy.autoMerge`.
 */
export interface ConductorPolicy {
  readonly enabled: boolean;
  readonly stopGraceMinutes?: number;
  /** PF2: minutes an active run may record no worktree before it parks `no-worktree`; default 15. */
  readonly phantomRunGraceMinutes?: number;
  /** CB42: minutes a running fix attempt may record no new commit before it is ended as `seat-no-progress`; default 25. */
  readonly fixNoProgressCapMinutes?: number;
  /** CB43: minutes of continuous reviewer busy/transport results before a run parks `review-seat-unavailable`; default 120. */
  readonly reviewSeatUnavailableWindowMinutes?: number;
  /** Whether a head's code review runs in the same step as its brief check, whatever the brief check says; default false. */
  readonly codeReviewBesideBriefCheck?: boolean;
  /**
   * Whether a review after a fix round may keep some new findings on earlier lines as follow-ups; default false.
   * No review uses it yet. Remove the key before rolling back to a build that does not know it: that
   * build refuses the whole installation as invalid because of the unknown key.
   */
  readonly convergingReviews?: boolean;
  /**
   * One more fix round when only tests are criticised after the last one; default false.
   * Remove the key before going back to a build that does not know it, because that build
   * refuses the whole installation file.
   */
  readonly testsOnlyFixRound?: boolean;
  readonly premergeMode?: ConductorPremergeMode;
  /**
   * CB41: how many CI-fix rounds a run gets when its required CI fails only on non-test quality
   * checks after its review rounds are spent; 0..2, default 1, independent of the review rounds.
   */
  readonly ciFixRounds?: number;
  /**
   * Where a conducted run's slow test suites run: `local` (default) on the lane host before its pull request is
   * opened, `ci` in the pull request's `gate`, opened as soon as the reviews and the fast gate pass.
   */
  readonly slowSuites?: ConductorSlowSuites;
  /** Fix rounds a run may take after a failed gate, review or CI, by tier; a line in the brief overrides it for one work order. */
  readonly reviewFixRounds?: ConductorReviewFixRoundsPolicy;
  /** After this many seat-unavailable parks (review or second review) a run escalates instead of re-parking quietly; 1..20, default 3. */
  readonly maxSeatParks?: number;
  /** Hours an approved work order may wait without a run before one attention item is raised (it is not released); 1..168, default 24. */
  readonly waitAttentionHours?: number;
  /** How many changed lines a run's diff may carry; 100..20000, default 1500. */
  readonly maxDiffLines?: number;
  /** How many changed files a run's diff may carry; 1..200, default 30. */
  readonly maxDiffFiles?: number;
  /** Whether an ordered gate list runs on its host as one sequence, each command still with its own result; default false. */
  readonly gateSequence?: boolean;
  /** Whether a sign-off may pass a failed quality check whose findings are all on lines the change did not touch, and carry to a head with one; default false. */
  readonly attestAllowOldQualityFindings?: boolean;
  /**
   * Whether a review runs as a detached job that a later pass accepts from its receipt; default false.
   * Remove the key before rolling back to a build that does not know it: that build refuses the whole
   * installation as invalid because of the unknown key. `release rollback` does not check this.
   * Turning it on changes the conductor revision. Runs already started keep the revision recorded at their
   * start; approved, unconsumed conductor grants of the old revision are then cancelled by the operator
   * (`CancelPolicyGrantsUseCase`), and the next grant is issued under the new one.
   */
  readonly detachedReviews?: boolean;
  /**
   * Whether the conductor caps new starts while too many reviews are unfinished; default false.
   * Nothing reads it yet. Remove the key before rolling back to a build that does not know it: that
   * build refuses the whole installation as invalid because of the unknown key.
   */
  readonly reviewQueueCap?: boolean;
  /**
   * Whether the live conductor may rerun the failed CI jobs of a run once; default false.
   * Wired into `AdvanceLaneRunUseCase` and read in `watching-ci` (turning it on changes the conductor
   * revision). Remove the key before rolling back to a build that does not know it: that build refuses
   * the whole installation as invalid because of the unknown key.
   */
  readonly ciRerunFailedOnce?: boolean;
  /**
   * Whether an ended run whose work was kept may be started again from that work; default false.
   * Nothing reads it yet. Remove the key before rolling back to a build that does not know it: that
   * build refuses the whole installation as invalid because of the unknown key.
   */
  readonly salvageResume?: boolean;
  /**
   * Whether a run that parks for the owner to merge opens a merge item on the board; default false.
   * Turn it on only where `forge sync --if-due` is scheduled: nothing else closes the items. Remove the key
   * before rolling back to a build that does not know it: that build refuses the whole installation as
   * invalid because of the unknown key.
   */
  readonly mergeOwnerItems?: boolean;
  /**
   * What a new lane works in: `worktree` (default) is a worktree of the project's clone, with `own` each lane gets
   * its own git repository. `own` is not built yet: every new start is refused while it is set. Remove the key
   * before rolling back to a build that does not know it: that build refuses the whole installation as invalid
   * because of the unknown key.
   */
  readonly laneRepository?: ConductorLaneRepository;
  readonly orchestratorTick?: ConductorOrchestratorTickPolicy;
  readonly reaper?: ConductorReaperPolicy;
  /** C2: how the conductor treats approved work orders that never get a run. */
  readonly workOrders?: ConductorWorkOrdersPolicy;
  /**
   * Whether the conductor keeps the watch logs of its runs; default off. Nothing acts on it yet; the
   * conductor revision names the block only while it is on. Remove the key before rolling back to a
   * build that does not know it: that build refuses the whole installation as invalid because of the
   * unknown key.
   */
  readonly watchLogs?: ConductorWatchLogsPolicy;
  /**
   * Whether the conductor starts approved work by itself, and within which limits; default off.
   * Nothing acts on it yet; the conductor revision names the block only while it is on. Remove the
   * key before rolling back to a build that does not know it: that build refuses the whole
   * installation as invalid because of the unknown key.
   */
  readonly autoStart?: ConductorAutoStartPolicy;
}

/** The v2 `policy.conductor.reviewFixRounds` block as written; absent fields default. */
export interface ConductorReviewFixRoundsPolicy {
  /** 1 or 2, default 2. */
  readonly tier1?: number;
  /** 1 or 2, default 2. */
  readonly tier2?: number;
}

/** The effective `policy.conductor.reviewFixRounds` block: every field present. */
export interface ResolvedConductorReviewFixRoundsPolicy {
  readonly tier1: number;
  readonly tier2: number;
}

/** The v2 `policy.conductor.workOrders` block as written (C2); absent fields default. */
export interface ConductorWorkOrdersPolicy {
  /** Minutes an approved work order may wait without a run before the conductor releases it; 5..10080, default 120. */
  readonly approvedTtlMinutes?: number;
}

/** The effective `policy.conductor.workOrders` block: every field present. */
export interface ResolvedConductorWorkOrdersPolicy {
  readonly approvedTtlMinutes: number;
}

/** The v2 `policy.conductor.watchLogs` block as written; absent fields default. */
export interface ConductorWatchLogsPolicy {
  /** Whether the conductor keeps the watch logs of its runs; default false. */
  readonly enabled?: boolean;
}

/** The effective `policy.conductor.watchLogs` block: every field present. */
export interface ResolvedConductorWatchLogsPolicy {
  readonly enabled: boolean;
}

/**
 * The v2 `policy.conductor.autoStart` block as written; `enabled` is required, absent numbers default.
 */
export interface ConductorAutoStartPolicy {
  readonly enabled: boolean;
  readonly maxPerPass?: number;
  readonly staleAfterDays?: number;
}

/** The effective `policy.conductor.autoStart` block: every field present. */
export interface ResolvedConductorAutoStartPolicy {
  readonly enabled: boolean;
  readonly maxPerPass: number;
  readonly staleAfterDays: number;
}

/** Where an exported span went (telemetry plan §3.9): recorded in each `exported@<route>` disposition. */
export type TelemetryRoute = 'collector' | 'phoenix';

/**
 * The v2 `policy.telemetry` section as written (telemetry plan §3.9). Off unless `enabled`; only `enabled`
 * is required, and `salt` is required when `enabled` is true. `salt` is never printed, logged or sent.
 */
export interface TelemetryPolicy {
  readonly enabled: boolean;
  readonly projectName?: string;
  readonly route?: TelemetryRoute;
  readonly sampleRatio?: number;
  readonly sendCost?: boolean;
  readonly includeDryRun?: boolean;
  /** Project id → alias sent as `fleet.project`; a project without one is sent as its salted digest. */
  readonly projectAliases?: Readonly<Record<string, string>>;
  /** 64–256 lowercase hex characters: the one installation salt for digests and ids (D4, D14). */
  readonly salt?: string;
}

/** The effective telemetry policy: every field present (`resolveTelemetryPolicy`). */
export interface ResolvedTelemetryPolicy {
  readonly enabled: boolean;
  readonly projectName: string;
  readonly route: TelemetryRoute;
  readonly sampleRatio: number;
  readonly sendCost: boolean;
  readonly includeDryRun: boolean;
  readonly projectAliases: Readonly<Record<string, string>>;
  /** Null when the file has none; telemetry then refuses to start. */
  readonly salt: string | null;
}

/** The effective `policy.conductor.reaper.worktrees` block: every field present (§3.10.4). */
export interface ResolvedConductorReaperWorktreePolicy {
  readonly retentionHours: number;
  readonly maxRemovalsPerPass: number;
  readonly passBudgetSeconds: number;
  readonly gateJobRetentionDays: number;
  /** Absent when no extra root is configured. */
  readonly extraRoots?: readonly ConductorReaperExtraRoot[];
}

/** The effective `policy.conductor.reaper.disk` block: every field present (§3.10.4). */
export interface ResolvedConductorReaperDiskPolicy {
  readonly minFreePercent: number;
  readonly clearFreePercent: number;
}

/** The effective `policy.conductor.reaper.archive` block; a null destination means the nightly bundle is off. */
export interface ResolvedConductorReaperArchivePolicy {
  readonly destination: string | null;
  readonly retentionDays: number;
  readonly excludeProjects: readonly string[];
  /** Present only when the lane archive is switched on. */
  readonly lanes?: { readonly root: string; readonly parkedMinutes: number };
}

/** The effective reaper policy: every field present. */
export interface ResolvedConductorReaperPolicy {
  readonly enabled: boolean;
  readonly intervalMinutes: number;
  readonly graceMinutes: number;
  readonly staleStopMinutes: number;
  readonly repairs: Readonly<Record<ConductorReaperRepairKind, boolean>>;
  readonly worktrees: ResolvedConductorReaperWorktreePolicy;
  readonly disk: ResolvedConductorReaperDiskPolicy;
  readonly archive: ResolvedConductorReaperArchivePolicy;
}

/** The effective per-tick action caps: every field present. */
export interface ResolvedConductorOrchestratorTickCaps {
  readonly dispatch: number;
  readonly stop: number;
  readonly resume: number;
  readonly close: number;
  readonly ack: number;
  readonly escalate: number;
}

/** The effective orchestrator-tick policy: every field present. */
export interface ResolvedConductorOrchestratorTickPolicy {
  readonly mode: ConductorOrchestratorTickMode;
  readonly actEnabled: boolean;
  readonly effectiveMode: ConductorOrchestratorTickMode;
  readonly everyPasses: number;
  readonly chain: readonly string[];
  readonly caps: ResolvedConductorOrchestratorTickCaps;
  readonly timeoutMinutes: number;
  readonly keepDays: number;
  readonly scratch: Readonly<Partial<Record<ConductorOrchestratorTickTool, ConductorOrchestratorTickScratchEntry>>>;
  /** Null when no operator-owned tick directory is configured. */
  readonly operatorDir: string | null;
}

/** The effective conductor policy: every field present (`resolveConductorPolicy`). */
export interface ResolvedConductorPolicy {
  readonly enabled: boolean;
  readonly stopGraceMinutes: number;
  readonly phantomRunGraceMinutes: number;
  readonly fixNoProgressCapMinutes: number;
  readonly reviewSeatUnavailableWindowMinutes: number;
  /** Whether a head's code review runs in the same step as its brief check (default false). */
  readonly codeReviewBesideBriefCheck: boolean;
  /** Whether a review after a fix round may keep some new findings on earlier lines as follow-ups (default false); not used yet. */
  readonly convergingReviews: boolean;
  /**
   * One more fix round when only tests are criticised after the last one (default false).
   * There only while it is on: absent means off, and off and absent hash identically.
   */
  readonly testsOnlyFixRound?: true;
  readonly premergeMode: ConductorPremergeMode;
  /** CB41: the CI-fix round budget (0..2, default 1). */
  readonly ciFixRounds: number;
  /** Where the slow test suites run (default `local`). */
  readonly slowSuites: ConductorSlowSuites;
  /** Fix rounds by tier (1..2 each, default 2). */
  readonly reviewFixRounds: ResolvedConductorReviewFixRoundsPolicy;
  /** The seat-unavailable park cap (1..20, default 3). */
  readonly maxSeatParks: number;
  /** Hours before a waiting approved work order raises an attention item (1..168, default 24). */
  readonly waitAttentionHours: number;
  /** How many changed lines a run's diff may carry (100..20000, default 1500). */
  readonly maxDiffLines: number;
  /** How many changed files a run's diff may carry (1..200, default 30). */
  readonly maxDiffFiles: number;
  /** Whether an ordered gate list runs on its host as one sequence (default false). */
  readonly gateSequence: boolean;
  /** Whether a sign-off may pass a failed quality check whose findings are all on untouched lines (default false); not read yet. */
  readonly attestAllowOldQualityFindings: boolean;
  /** Whether a review runs as a detached job that a later pass accepts from its receipt (default false). */
  readonly detachedReviews: boolean;
  /** Whether new starts are capped while too many reviews are unfinished (default false); not read yet. */
  readonly reviewQueueCap: boolean;
  /** Whether the live conductor may rerun the failed CI jobs of a run once (default false). */
  readonly ciRerunFailedOnce: boolean;
  /** Whether an ended run may be started again from its kept work (default false); not read yet. */
  readonly salvageResume: boolean;
  /** Whether a run parked for the owner to merge opens a merge item (default false). */
  readonly mergeOwnerItems: boolean;
  /** What a new lane works in (default `worktree`); `own` refuses every new start until it is built. */
  readonly laneRepository: ConductorLaneRepository;
  readonly orchestratorTick: ResolvedConductorOrchestratorTickPolicy;
  readonly reaper: ResolvedConductorReaperPolicy;
  readonly workOrders: ResolvedConductorWorkOrdersPolicy;
  /**
   * Whether the conductor keeps the watch logs of its runs (default off); not read yet. Absent
   * means off: the block is one of the data fields of the policy only while it is on, so a copy of a
   * policy with the switch off does not have it. Read it as `policy.watchLogs?.enabled === true`.
   */
  readonly watchLogs?: ResolvedConductorWatchLogsPolicy;
  /** Whether new starts open automatically for approved work orders (default off); not read yet. */
  readonly autoStart: ResolvedConductorAutoStartPolicy;
}

/** A seat role whose starting seat may rotate across a project's lanes (MCP tooling plan §3.5.2, D4). */
export type SeatRotationRole = 'first-pass' | 'fix' | 'review' | 'pre-merge';

/**
 * The v2 `policy.seats` section as written (MCP tooling plan §3.5.2). Every field is optional. `rotate` lists
 * the roles whose starting seat rotates across lanes (absent or empty: fixed order); `cooldownMinutes` is how
 * long a model refused in one lane is skipped by every lane (D5; 0 turns it off); `observationCooldownMinutes`
 * is the same for seat observations, off unless above 0 (D7). Nothing here is written into a seat's `health`.
 */
export interface SeatsPolicy {
  readonly rotate?: readonly SeatRotationRole[];
  readonly cooldownMinutes?: number;
  readonly observationCooldownMinutes?: number;
  /**
   * `true`: conducted runs also rest a seat that refused a start or hit a limit for `cooldownMinutes`,
   * unless that would leave a role with no seat. Absent or false: conducted runs do not rest seats.
   */
  readonly restRefusedSeats?: boolean;
  /**
   * Reserved switch for the separate runtime seat-health key rule: `true` asks a later seat-selection
   * consumer to skip seats whose runtime health key is unhealthy; absent or false leaves that rule off.
   *
   * This is not the `seats[].health` filter: an operator-declared unhealthy seat remains ineligible.
   * No consumer reads this field yet; this change only parses and resolves it.
   */
  readonly skipUnhealthySeatKeys?: boolean;
  /**
   * every free seat of a provider rests while two different free models of that provider rest after a rate limit; it needs `restRefusedSeats`.
   */
  readonly restAccountLimitedSeats?: boolean;
}

/** The effective seat policy: every field present (`resolveSeatsPolicy`). */
export interface ResolvedSeatsPolicy {
  readonly rotate: readonly SeatRotationRole[];
  readonly cooldownMinutes: number;
  readonly observationCooldownMinutes: number;
  readonly restRefusedSeats: boolean;
  readonly skipUnhealthySeatKeys: boolean;
  readonly restAccountLimitedSeats: boolean;
}

/**
 * The v2 `policy.sentinel.invariants` block as written. Every field is optional; absent means the default
 * (`resolveSentinelPolicy`). `minFreeDiskGiB` maps absolute root paths to a minimum free GiB.
 */
export interface SentinelInvariantsPolicy {
  readonly gatingStallMinutes?: number;
  readonly gatingStallMinCount?: number;
  readonly worktreeMargin?: number;
  readonly minFreeDiskGiB?: Readonly<Record<string, number>>;
  readonly creditMinUsd?: number;
  readonly seatErrorRateMax?: number;
  /** The restart-count window in minutes. */
  readonly driverRestartWindow?: number;
  /** Minutes a driver-lease lapse may last before INV7 fails (default 15). */
  readonly driverLeaseLapseMinutes?: number;
  /** Minimum samples before a seat's error rate can fail INV5 (default 10). */
  readonly seatMinSample?: number;
  /** Minutes of gating before a missing job counts as stalled in INV1 (default 2). */
  readonly missingJobGraceMinutes?: number;
  /** INV11: the median pass duration in seconds above which the check fails (default 120). */
  readonly slowPassP50Seconds?: number;
  /** INV11: any single pass longer than this many seconds fails the check (default 900). */
  readonly slowPassMaxSeconds?: number;
  /** INV11: how many of the most recent passes the check reads (default 10). */
  readonly slowPassWindow?: number;
  /** Consecutive sentinel runs one check may stay `unknown` before it is reported as blind (default 6). */
  readonly blindAfterRuns?: number;
  /** Minutes the Lane Doctor stays quiet about a check whose evidence digest is unchanged (default 360, 30 to 1440). */
  readonly doctorUnchangedDebounceMinutes?: number;
}

/** The effective invariant thresholds: every field present. */
export interface ResolvedSentinelInvariantsPolicy {
  readonly gatingStallMinutes: number;
  readonly gatingStallMinCount: number;
  readonly worktreeMargin: number;
  readonly minFreeDiskGiB: Readonly<Record<string, number>>;
  readonly creditMinUsd: number;
  readonly seatErrorRateMax: number;
  readonly driverRestartWindow: number;
  readonly driverLeaseLapseMinutes: number;
  readonly seatMinSample: number;
  readonly missingJobGraceMinutes: number;
  readonly slowPassP50Seconds: number;
  readonly slowPassMaxSeconds: number;
  readonly slowPassWindow: number;
  readonly blindAfterRuns: number;
  readonly doctorUnchangedDebounceMinutes: number;
}

/** The v2 `policy.sentinel` section as written. */
export interface SentinelPolicy {
  readonly invariants?: SentinelInvariantsPolicy;
}

/** The effective sentinel policy (`resolveSentinelPolicy`). */
export interface ResolvedSentinelPolicy {
  readonly invariants: ResolvedSentinelInvariantsPolicy;
}

/** The v2 `policy.alerts` section as written. Every field is optional. */
export interface AlertsPolicy {
  readonly enabled?: boolean;
  readonly runsStoppedWaitMinutes?: number;
  readonly signoffWaitMinutes?: number;
  readonly signoffOverdueMinutes?: number;
  readonly conductorQuietMinutes?: number;
  readonly trainQuietMinutes?: number;
  readonly agyQuietMinutes?: number;
  readonly joinWindowMinutes?: number;
  readonly reminderMinutes?: number;
  readonly solvedClearMinutes?: number;
  readonly maxMessagesPerHour?: number;
  readonly quietHoursStart?: number;
  readonly quietHoursEnd?: number;
  readonly morningLineHour?: number;
  readonly timeZone?: string;
  readonly clearEndedAttentionItems?: boolean;
  readonly suppressExpiredWorkOrderItems?: boolean;
}

/** The effective alerts policy (`resolveAlertsPolicy`). */
export interface ResolvedAlertsPolicy {
  readonly enabled: boolean;
  readonly runsStoppedWaitMinutes: number;
  readonly signoffWaitMinutes: number;
  readonly signoffOverdueMinutes: number;
  readonly conductorQuietMinutes: number;
  readonly trainQuietMinutes: number;
  readonly agyQuietMinutes: number;
  readonly joinWindowMinutes: number;
  readonly reminderMinutes: number;
  readonly solvedClearMinutes: number;
  readonly maxMessagesPerHour: number;
  readonly quietHoursStart: number;
  readonly quietHoursEnd: number;
  readonly morningLineHour: number;
  readonly timeZone: string;
  readonly clearEndedAttentionItems: boolean;
  readonly suppressExpiredWorkOrderItems: boolean;
}

/**
 * The v2 `policy.board` section (WB6p). Every field optional; absent or
 * malformed anywhere is the whole default (work-board plan D3, D6, §3.4).
 *
 * An older release refuses a file that contains `stallMultiplier`. Remove
 * that key from the file before returning to that release.
 */
export interface BoardPolicySection {
  readonly forgeStaleMinutes?: number;
  readonly declarationTtlMinutes?: number;
  readonly doneWindowDays?: number;
  readonly forgeSyncMinutes?: number;
  readonly stallMultiplier?: number;
}

export type MergeVetoMode = 'off' | 'shadow' | 'live';

/** F223B-B2: the per-repository landing-adoption switch; absent reads as `off`. */
export type MergeLandAdoptionMode = 'off' | 'shadow' | 'live';

/** The rules of the merge pass that a repository can switch. */
export type MergeRuleName = 'identity' | 'size' | 'description' | 'docs' | 'base-overlap' | 'checks';

/** `off`: not evaluated. `shadow`: recorded only. `enforce`: applied. */
export type MergeRuleMode = 'off' | 'shadow' | 'enforce';

/**
 * The mode per rule; a rule left out is off. An older build refuses the whole
 * installation file for this unknown key, and `MergePolicyAdapter` must know it
 * too, so no file holds it before every host runs a build that knows it in both.
 */
export type MergeRulesPolicy = Readonly<Partial<Record<MergeRuleName, MergeRuleMode>>>;

/** The `veto` block of a `policy.merge.repos` entry. Every field optional. */
export interface MergeVetoPolicy {
  readonly mode?: MergeVetoMode;
  readonly holdConfidence?: number;
}

/** One `policy.merge.repos["<owner>/<repo>"]` entry as written; `projectId` is required. */
export interface MergeRepositoryPolicy {
  readonly projectId?: string;
  readonly shadow?: boolean;
  readonly unattended?: boolean;
  readonly requiredContexts?: readonly string[];
  /**
   * The GitHub app that must have run each named required check. A check left
   * out of the map is still required and is matched by its name only, so name
   * every check that must be pinned to an app.
   *
   * This key is absent by default: when it is not written it is omitted, never
   * `null`, and the resolved entry and `mergePolicyRevision` stay unchanged.
   *
   * A build without this unit refuses the whole installation file as an unknown
   * key, so no file may hold it until every host that reads that file runs a
   * build with this unit; remove it before a rollback to an older build. A
   * build with this unit but without CIAPP-2b resolves the key, but
   * `MergePolicyAdapter` refuses the extra key and the whole merge policy reads
   * as unknown. Write it only after CIAPP-2b is released too. This unit writes
   * it into no live or example file.
   */
  readonly requiredContextApps?: Readonly<Record<string, string>>;
  readonly updateBranch?: boolean;
  readonly macosProcedure?: string;
  readonly maxAttempts?: number;
  /**
   * EV1a: the GitHub login that posts `premerge` commit statuses. 1-39
   * characters of `A-Z`, `a-z`, `0-9` or `-`, with no leading or trailing
   * hyphen; validated on parse.
   */
  readonly premergePosterLogin?: string;
  /** F223B-B2: `off | shadow | live`; absent means off, any other value is refused on parse. */
  readonly landAdoption?: MergeLandAdoptionMode;
  /** Absent means that every rule is off. */
  readonly mergeRules?: MergeRulesPolicy;
  readonly checksGraceMinutes?: number;
  readonly veto?: MergeVetoPolicy;
  /**
   * CO22: the per-project worktree prepare argv (install and build steps run
   * as one executable with arguments, never a shell string). Validated on
   * parse; an argv that fails validation is never passed through.
   */
  readonly prepare?: readonly string[];
}

/** The v2 `policy.merge` section as written; read it through `resolveMergePolicy`. */
export interface MergePolicySection {
  readonly repos?: Readonly<Record<string, MergeRepositoryPolicy>>;
}

/** The v2 `policy.daemon` section as written; read it through `resolveMergePolicy`. */
export interface MergeDaemonSection {
  readonly intervalSeconds?: number;
  readonly budgetSeconds?: number;
  readonly settleSeconds?: number;
  /**
   * Chain refresh mode as written. The parser accepts `shadow` and `off` without a warning, and
   * each resolves to itself. Any other value, `live` included, loads with a
   * `chain-refresh-mode-invalid` warning and resolves to `invalid`. Every value is kept verbatim
   * so a write round-trips the operator's own text.
   */
  readonly chainRefresh?: 'shadow' | 'off' | 'live' | (string & {});
  /**
   * PT1a: minutes a run may sit parked before the conductor raises its stall attention; 1..1440,
   * default 30. As written: a value outside that range or not an integer loads with a
   * `stall-after-minutes-invalid` warning, is kept verbatim for a round trip and resolves to 30.
   */
  readonly stallAfterMinutes?: number | (string & {}) | boolean | null;
  /**
   * PT1b1: how many `resume@web` intents the conductor may write per pass for auto-resuming
   * `transport-busy` parks; 0..32, default 2. As written: a value outside that range or not an
   * integer loads with an `auto-resume-max-invalid` warning, is kept verbatim for a round trip
   * and resolves fail-closed to `0` (never auto-resume); only an absent key resolves to the
   * default 2.
   */
  readonly autoResumeMax?: number | (string & {}) | boolean | null;
  /**
   * Merge queue settle mode as written. The parser accepts `off` and `live` without a warning
   * and warns on any other value. The raw value is kept verbatim so a write round-trips the
   * operator's own text; only an exact `live` resolves to an active settle mode.
   */
  readonly settleMergeQueue?: 'off' | 'live' | (string & {});
}

/** A merge repository policy with every default applied (`resolveMergePolicy`). */
export interface ResolvedMergeRepositoryPolicy {
  readonly owner: string;
  readonly repo: string;
  /** `<owner>/<repo>`. */
  readonly repositoryKey: string;
  readonly projectId: string;
  readonly shadow: boolean;
  readonly unattended: boolean;
  readonly requiredContexts: readonly string[];
  /**
   * The app required for each named check, present only when the written entry
   * carries `requiredContextApps`. A check left out is still required and is
   * matched by its name only, so name every check that must be pinned to an
   * app.
   *
   * This field is absent-preserving: when the written entry omits the key it
   * is omitted here, never `null`, and the resolved entry and
   * `mergePolicyRevision` stay unchanged.
   *
   * A build without this unit refuses the whole installation file as an unknown
   * key, so no file may hold it until every host that reads that file runs a
   * build with this unit; remove it before a rollback to an older build. A
   * build with this unit but without CIAPP-2b resolves the key, but
   * `MergePolicyAdapter` refuses the extra key and the whole merge policy reads
   * as unknown. Write it only after CIAPP-2b is released too. This unit writes
   * it into no live or example file.
   */
  readonly requiredContextApps?: Readonly<Record<string, string>>;
  readonly updateBranch: boolean;
  /** Null means none. */
  readonly macosProcedure: string | null;
  readonly maxAttempts: number;
  /**
   * EV1a: present only when the written entry carries a `premergePosterLogin`,
   * so resolved-entry snapshots and `canonicalMergePolicyJson` digests for
   * installations that omit the key stay unchanged. It is absent-preserving
   * like `prepare` and never appears as `null`.
   */
  readonly premergePosterLogin?: string;
  /** F223B-B2: present only when the written entry carries the key; excluded from the policy revision digest. */
  readonly landAdoption?: MergeLandAdoptionMode;
  /** Absent means that every rule is off. */
  readonly mergeRules?: MergeRulesPolicy;
  readonly checksGraceMinutes: number;
  readonly veto: { readonly mode: MergeVetoMode; readonly holdConfidence: number };
  /**
   * CO22: present only when the written entry carries a `prepare` argv, so
   * resolved-entry snapshots and `canonicalMergePolicyJson` digests for
   * installations that omit `prepare` stay unchanged.
   */
  readonly prepare?: readonly string[];
}

/** The daemon tick settings with every default applied (`resolveMergePolicy`). */
export interface ResolvedMergeDaemonPolicy {
  readonly intervalSeconds: number;
  readonly budgetSeconds: number;
  readonly settleSeconds: number;
  /**
   * The effective chain-refresh mode: `shadow` when written `shadow` or absent,
   * `off` when written `off`, `invalid` when written `live` or anything unknown.
   * Never `live`.
   */
  readonly chainRefresh: 'shadow' | 'off' | 'invalid';
  /** PT1a: the stall threshold in minutes with the default (30) applied. */
  readonly stallAfterMinutes: number;
  /** PT1b1: the auto-resume budget with the default (2) applied. */
  readonly autoResumeMax: number;
  /** Present only when the written settle mode is exactly `live`; absent otherwise. */
  readonly settleMergeQueue?: 'live';
}

/** The result of `resolveMergePolicy`: the normalized sections at their revision, or a refusal code. */
export type MergePolicyRead =
  | {
      readonly outcome: 'resolved';
      readonly policyRevision: string;
      readonly repositories: readonly ResolvedMergeRepositoryPolicy[];
      readonly daemon: ResolvedMergeDaemonPolicy;
    }
  | { readonly outcome: 'invalid'; readonly reason: string };

/** The refusal codes the merge-policy readers return (ids, never values). */
export type MergePolicyInvalidReason =
  | 'policy-merge-invalid'
  | 'policy-daemon-invalid'
  | 'policy-too-large'
  | 'policy-secret-shape'
  | 'policy-unreadable';

/** Why `readProjectPrepareArgv` refused (CO22). */
export type ProjectPrepareArgvInvalidReason =
  | MergePolicyInvalidReason
  | 'project-id-invalid'
  | 'project-id-ambiguous';

/**
 * CO22: the per-project prepare argv read (`readProjectPrepareArgv`). On the
 * resolved variant, `repositoryKey` is `null` when no repository names the
 * project, and `argv` is `null` when the matched repository carries no
 * `prepare`. Never throws; an unvalidated argv is never passed through.
 */
export type ProjectPrepareArgvRead =
  | {
      readonly outcome: 'resolved';
      readonly projectId: string;
      readonly repositoryKey: string | null;
      readonly argv: readonly string[] | null;
      readonly policyRevision: string;
    }
  | {
      readonly outcome: 'invalid';
      readonly reason: ProjectPrepareArgvInvalidReason;
    };

/**
 * The v2 `policy` section: shape only. The rules are enforced by the loader
 * itself through `validateSeatPolicy` (lane O5) on every v2 file.
 */
/** One provider's monthly spend cap (CL2). `monthlyUsd` is a positive number. */
export interface ProviderBudget {
  readonly provider: string;
  readonly monthlyUsd: number;
}

export interface PolicySection {
  readonly forbiddenRoutes?: readonly ForbiddenRouteRule[];
  /** Absent means no cap anywhere; read it through `providerBudgets`. */
  readonly providerBudgets?: readonly ProviderBudget[];
  readonly perLaneCostCeiling?: number;
  /** Absent means true: free-tier seats are used. */
  readonly useFreeSeats?: boolean;
  /**
   * Absent means on for a single-machine profile (at least one configured
   * host and every host `transport: 'local'`) and off otherwise; read it
   * through `resolveNotificationsEnabled`.
   */
  readonly notifications?: boolean;
  /** Absent means `{ content: 'summaries' }`; read it through `resolveLiveTailContent`. */
  readonly liveTail?: LiveTailPolicy;
  /** Absent means off (`DEFAULT_AUTO_MERGE_POLICY`); read it through `resolveAutoMergePolicy`. */
  readonly autoMerge?: AutoMergePolicy;
  /** Absent means off (`DEFAULT_CONDUCTOR_POLICY`); read it through `resolveConductorPolicy`. */
  readonly conductor?: ConductorPolicy;
  /** Absent means the plan defaults (`DEFAULT_BOARD_POLICY`); read it through `resolveBoardPolicy`. */
  readonly board?: BoardPolicySection;
  /** Absent means off (`DEFAULT_TELEMETRY_POLICY`); read it through `resolveTelemetryPolicy`. */
  readonly telemetry?: TelemetryPolicy;
  /** Absent means no rotation, 60-minute cooling, observations off (`DEFAULT_SEATS_POLICY`); read it through `resolveSeatsPolicy`. */
  readonly seats?: SeatsPolicy;
  /** Absent means the invariant defaults (`DEFAULT_SENTINEL_POLICY`); read it through `resolveSentinelPolicy`. */
  readonly sentinel?: SentinelPolicy;
  /** Absent means no merge repository is configured; read it through `resolveMergePolicy`. */
  readonly merge?: MergePolicySection;
  /** Absent means the D-DT9 defaults 60 / 45 / 20; read it through `resolveMergePolicy`. */
  readonly daemon?: MergeDaemonSection;
  /** How large one work unit should be, by tier; an absent field keeps the shipped default. */
  readonly unitSize?: UnitSizePolicy;
  readonly dispatch?: DispatchPolicy;
  /**
   * Absent means off (`DEFAULT_ALERTS_POLICY`); read it through `resolveAlertsPolicy`.
   * Nothing sends an alert yet. Remove the key before rolling back to a build that does not know
   * it: that build refuses the whole installation as invalid because of the unknown key.
   */
  readonly alerts?: AlertsPolicy;
}

/** The optional `policy.dispatch` block as written. */
export interface DispatchPolicy {
  /** No new lane starts while a required check of its base branch is red. Absent means off. */
  readonly holdOnRedBase?: boolean;
}

/** One tier's work unit size budget as written. */
export interface UnitSizeTierPolicy {
  /** Owned files, 1 to 15. */
  readonly maxOwnedFiles?: number;
  /** Changed lines, added and removed, 50 to 5000. */
  readonly maxChangedLines?: number;
}

/** The optional `policy.unitSize` block as written. */
export interface UnitSizePolicy {
  readonly tier1?: UnitSizeTierPolicy;
  readonly tier2?: UnitSizeTierPolicy;
}

/** The v2 `shelf` section with the local provider (D1, default). */
export interface LocalShelfSection {
  readonly provider: 'local';
}

/** The v2 `shelf` section with the git provider (D1). */
export interface GitShelfSection {
  readonly provider: 'git';
  readonly repoDir: string;
  readonly branch: string;
  readonly pathPrefix: string;
}

/** The v2 `shelf` section (D1). */
export type ShelfSectionV2 = LocalShelfSection | GitShelfSection;

/** The v2 `forge` section with mode `github` (D6). */
export interface GithubForgeSection {
  readonly mode: 'github';
  readonly owner: string;
  readonly repo: string;
}

/** The v2 `forge` section with mode `none` (D6). */
export interface NoForgeSection {
  readonly mode: 'none';
}

/** The v2 `forge` section (D6). */
export type ForgeSectionV2 = GithubForgeSection | NoForgeSection;

/** The v2 `verification` section: procedures only; ssh hosts live in `hosts`. */
export interface VerificationProceduresSection {
  readonly procedures: Readonly<Record<string, VerificationProcedure>>;
}

/** The v2 `decisions` block with the `none` provider (D3). */
export interface NoDecisionsSection {
  readonly provider: 'none';
}

/**
 * Per-consumer decision settings (K3, plan section 2). Every field is
 * optional: an absent `minConfidence` falls back to the block's, and an
 * absent `monthlyBudgetUsd` means the consumer has no sub-budget clause
 * (only the block total applies).
 */
export interface ConsumerSettings {
  readonly minConfidence?: number;
  readonly monthlyBudgetUsd?: number;
}

/**
 * Settings of the `claim-triage` consumer (K3, plan section 2): a
 * `ConsumerSettings` plus the acknowledgement that unreviewed candidate
 * claims may leave the host. It is required whenever the `claim-triage`
 * entry is present.
 */
export interface ClaimTriageSettings extends ConsumerSettings {
  readonly acknowledgeCandidateClaimsLeaveHost: true;
}

/**
 * Settings of the `merge-veto` consumer (OG16c1). Present only when the
 * operator declares it: a monthly budget of its own and the acknowledgement
 * that a pull request's title and changed paths leave the host. An absent
 * entry means the merge veto is not configured; nothing defaults it on.
 */
export interface MergeVetoConsumerSettings {
  readonly monthlyBudgetUsd: number;
  readonly acknowledgePullRequestTitleAndPathsLeaveHost: true;
}

/** The per-consumer settings map of a `decisions` block (K3). */
export interface DecisionConsumers {
  readonly 'knowledge-ranking'?: ConsumerSettings;
  readonly 'claim-triage'?: ClaimTriageSettings;
  readonly 'merge-veto'?: MergeVetoConsumerSettings;
}

/** The v2 `decisions` block with the Jev provider (D3). */
export interface JevDecisionsSection {
  readonly provider: 'jev';
  readonly model: string;
  readonly keyFile: string;
  readonly minConfidence: number;
  readonly monthlyBudgetUsd: number;
  readonly assumedCostPerCallUsd: number;
  readonly acknowledgeProseLeavesHost: true;
  readonly disabledProjects?: readonly string[];
  readonly consumers?: DecisionConsumers;
}

/** The v2 `decisions` block with the answer-file provider (D3). */
export interface AnswerFileDecisionsSection {
  readonly provider: 'answer-file';
  readonly answerFile: string;
  readonly consumers?: DecisionConsumers;
}

/** The v2 `decisions` block (D3). */
export type DecisionsSectionV2 =
  | NoDecisionsSection
  | JevDecisionsSection
  | AnswerFileDecisionsSection;

/** The modes of `daemon.shadow.proofPeriod`. */
export const DAEMON_PROOF_PERIOD_MODES = ['off', 'record', 'require'] as const;
export type DaemonProofPeriodMode = (typeof DAEMON_PROOF_PERIOD_MODES)[number];

/**
 * The optional v2 `daemon.shadow` section (OD7a1): the shadow intake's legacy
 * state directory plus the non-secret grant handle. `legacyStateDir` is
 * required; `grantId` is a non-secret handle validated as secret-screened and
 * is read at run time by `merge import --scheduled`, never baked into a unit.
 */
export interface DaemonShadowSection {
  readonly legacyStateDir: string;
  readonly grantId?: string;
  /**
   * `record` stores the counts of a day, `require` also lets the switch ask for
   * the proof period, absent is off.
   */
  readonly proofPeriod?: DaemonProofPeriodMode;
}

/** The optional v2 `daemon` section: paths for the user-scope scheduler units. */
export interface DaemonSection {
  readonly nodePath: string;
  readonly cliPath: string;
  readonly stateDir: string;
  readonly unitDir: string;
  readonly installationFile: string;
  readonly shadow?: DaemonShadowSection;
}

/** The v2 file shape (plan section 1). */
export interface FleetInstallationV2 {
  readonly schemaVersion: 2;
  readonly hosts: Readonly<Record<string, HostSection>>;
  /**
   * Required (D6): a v2 file always declares a forge mode, `{ mode: 'github',
   * owner, repo }` or `{ mode: 'none' }`. Only the v1 file and the env-only
   * setup may run without a forge section.
   */
  readonly tools?: readonly string[];
  readonly seats?: readonly SeatSection[];
  readonly chains?: ChainsSection;
  readonly policy?: PolicySection;
  readonly shelf?: ShelfSectionV2;
  readonly forge: ForgeSectionV2;
  readonly verification?: VerificationProceduresSection;
  readonly waves?: WavesSection;
  readonly decisions?: DecisionsSectionV2;
  readonly daemon?: DaemonSection;
  readonly owner?: OwnerSection;
  /**
   * The absolute installation state directory; absent means the file does not
   * name one; distinct from `daemon.stateDir`; not a default.
   */
  readonly stateDir?: string;
}

// ---------------------------------------------------------------------------
// Derived v2 model
// ---------------------------------------------------------------------------

/**
 * Runner capabilities as the loader derives them. `null` booleans mean the
 * declaration does not say; `filesystemScope: "unknown"` means the runner is
 * undeclared and dispatch must refuse it (D4).
 */
export interface DerivedRunnerCapabilities {
  readonly source: RunnerCapabilitySource;
  readonly filesystemScope: DeclaredFilesystemScope | 'unknown';
  readonly networkEgressRestricted: boolean | null;
  readonly cpuAndMemoryLimited: boolean | null;
  readonly processTreeTermination: boolean | null;
}

/** An opencode runner of the model; capabilities are always derived. */
export interface OpencodeHostRunnerModel {
  readonly kind: 'opencode';
  readonly port?: number;
  /** Copied only when present; absent means `DEFAULT_RUNNER_RANK`. */
  readonly rank?: number;
  /** Copied only when present; absent means `DEFAULT_RUNNER_AVAILABILITY`. */
  readonly availability?: RunnerAvailability;
  /** Copied only when present (CB2b); see `HostRunnerCommon.projects`. */
  readonly projects?: readonly string[];
  readonly tunnelOffset?: number;
  readonly authFile?: string;
  readonly capabilities: DerivedRunnerCapabilities;
  readonly maxLanes?: number;
  readonly gateSlot?: GateSlotSection;
  /** Absent means `false` (required). */
  readonly optional?: boolean;
}

/** An agy runner of the model; the mode decides the agy argv (D7). */
export interface AgyHostRunnerModel {
  readonly kind: 'agy';
  readonly port?: number;
  /** Copied only when present; absent means `DEFAULT_RUNNER_RANK`. */
  readonly rank?: number;
  /** Copied only when present; absent means `DEFAULT_RUNNER_AVAILABILITY`. */
  readonly availability?: RunnerAvailability;
  readonly tunnelOffset?: number;
  readonly authFile?: string;
  readonly capabilities: DerivedRunnerCapabilities;
  readonly maxLanes?: number;
  readonly gateSlot?: GateSlotSection;
  /** Absent means `false` (required). */
  readonly optional?: boolean;
  readonly agyMode: 'edit-only' | 'full';
  readonly agyAcknowledgement?: AgyAcknowledgement;
  readonly guard?: AgyGuardSection;
  readonly worktreeHost?: string;
}

/** The `runner` block of a model host; capabilities are always derived. */
export type HostRunnerModel = OpencodeHostRunnerModel | AgyHostRunnerModel;

/**
 * One host of the derived model. `worktreeRoot` is absent for hosts mapped
 * from v1, which carries no such path.
 */
export interface HostModel {
  readonly transport: HostTransport;
  readonly sshAlias?: string;
  readonly container?: string;
  readonly roleAliases?: Readonly<Partial<Record<HostRole, string>>>;
  readonly worktreeRoot?: string;
  readonly tmpDir?: string;
  readonly roles: readonly HostRole[];
  /** Optional systemd CI runner slots carried over from a v2 host (OG-28b). */
  readonly ciRunnerSlots?: readonly CiRunnerSlotSection[];
  readonly runner?: HostRunnerModel;
  readonly hostd?: HostdSection;
}

/** A host model with writable properties, used while the mapping builds one. */
export type MutableHostModel = { -readonly [K in keyof HostModel]: HostModel[K] };

/**
 * One seat of the derived model. `costClass` is absent for seats mapped from
 * v1, which carries no cost information.
 */
export interface SeatModel {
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
  /** Optional bare provider wire model id used only by the `api` review transport. */
  readonly reviewApiModel?: string;
  /** The model's context window in tokens, for the unit size recommendation; it limits nothing. */
  readonly contextTokens?: number;
  /** The number of model requests the seat may serve in one UTC day; absent means no budget. */
  readonly dailyRequestBudget?: number;
}

/**
 * The v2 model the loader derives from a file of either version: every v1
 * section maps onto it, and every runner capability `source` is derived (D4).
 */
export interface FleetInstallationModel {
  readonly schemaVersion: 2;
  readonly hosts: Readonly<Record<string, HostModel>>;
  readonly tools?: readonly string[];
  readonly seats?: readonly SeatModel[];
  readonly chains?: ChainsSection;
  readonly policy?: PolicySection;
  readonly shelf?: ShelfSectionV2;
  readonly forge?: ForgeSectionV2;
  readonly verification?: VerificationProceduresSection;
  readonly waves?: WavesSection;
  readonly decisions?: DecisionsSectionV2;
  readonly daemon?: DaemonSection;
  readonly owner?: OwnerSection;
  /** v2 only; copied when present; never defaulted. */
  readonly stateDir?: string;
}

// ---------------------------------------------------------------------------
// Union of both file versions
// ---------------------------------------------------------------------------

/**
 * A parsed installation file, `schemaVersion` 1 or 2.
 *
 * The v1 sections appear only in a v1 file and the v2 sections only in a v2
 * file; `parseInstallation` enforces the split and never returns a mix. The
 * type stays one flat interface, not a discriminated union, because existing
 * consumers read the v1 sections regardless of version; `verification`,
 * `forge` and `shelf` differ per version and are unions here. The precise
 * per-version shapes are `FleetInstallationV1` and `FleetInstallationV2`.
 */
export interface FleetInstallation {
  readonly schemaVersion: 1 | 2;
  /** v1: the lane runner seat and its fallback chain. Never set in v2. */
  readonly runner?: RunnerSection;
  /** v1: the host holding the git worktrees. Never set in v2. */
  readonly worktree?: WorktreeSection;
  /** v1: procedures and verification host. v2: procedures only. */
  readonly verification?: VerificationSection | VerificationProceduresSection;
  /** v1: GitHub owner and repository. v2: a forge mode (D6), required in v2. */
  readonly forge?: ForgeSection | ForgeSectionV2;
  /** v1: the reviewer seat. Never set in v2. */
  readonly reviewer?: ReviewerSection;
  readonly waves?: WavesSection;
  /** v1: removed snippet transport (D1), accepted and ignored. v2: local or git. */
  readonly shelf?: ShelfSection | ShelfSectionV2;
  /** v2: named hosts with transports, roles and runners. Never set in v1. */
  readonly hosts?: Readonly<Record<string, HostSection>>;
  /** v2: enabled tool ids. Never set in v1. */
  readonly tools?: readonly string[];
  /** v2: seats. Never set in v1. */
  readonly seats?: readonly SeatSection[];
  /** v2: per-role seat chains. Never set in v1. */
  readonly chains?: ChainsSection;
  /** v2: policy shape; rules arrive through the loader's `validatePolicy` hook. Never set in v1. */
  readonly policy?: PolicySection;
  /** v2: decision provider configuration (D3). Never set in v1. */
  readonly decisions?: DecisionsSectionV2;
  /** v2: the daemon tick's user-scope scheduler unit paths. Never set in v1. */
  readonly daemon?: DaemonSection;
  readonly owner?: OwnerSection;
  /** v2 only; copied when present; never defaulted. */
  readonly stateDir?: string;
}
