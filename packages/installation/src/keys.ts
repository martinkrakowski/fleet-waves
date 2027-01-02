/**
 * The canonical per-block allowed-key lists for every v1/v2 installation
 * section, in the exact serialization order `write.ts` emits. One module owns
 * each list; readers (`parse.ts` and the policy readers) and writers
 * (`write.ts`, `decision-consumers.ts`) import the same frozen arrays, so a
 * property added to a `types.ts` block interface without being added to its
 * key list fails `tsc`, and a key a writer omits can never pass the round-trip
 * suite.
 */

import type {
  AgyAcknowledgement,
  AgyGuardSection,
  AgyHostRunnerSection,
  AnswerFileDecisionsSection,
  AutoMergePolicy,
  BoardPolicySection,
  ChainStep,
  ChainsSection,
  ClaimTriageSettings,
  ConductorOrchestratorTickCaps,
  ConductorOrchestratorTickPolicy,
  ConductorOrchestratorTickScratch,
  ConductorOrchestratorTickScratchEntry,
  ConductorPolicy,
  ConductorReviewFixRoundsPolicy,
  ConductorWorkOrdersPolicy,
  ConductorWatchLogsPolicy,
  ConductorAutoStartPolicy,
  ConductorReaperArchivePolicy,
  ConductorReaperDiskPolicy,
  ConductorReaperPolicy,
  CiRunnerSlotSection,
  ConductorReaperRepairKind,
  ConductorReaperWorktreePolicy,
  ConsumerSettings,
  DaemonSection,
  DaemonShadowSection,
  DecisionConsumers,
  FallbackSeat,
  DispatchPolicy,
  UnitSizePolicy,
  UnitSizeTierPolicy,
  FleetInstallationV1,
  FleetInstallationV2,
  ForbiddenRouteRule,
  ForgeSection,
  GateSlotSection,
  GitShelfSection,
  GithubForgeSection,
  HostRole,
  HostdSection,
  HostSection,
  JevDecisionsSection,
  LiveTailPolicy,
  LocalShelfSection,
  MergeDaemonSection,
  MergePolicySection,
  MergeRepositoryPolicy,
  MergeRuleMode,
  MergeRuleName,
  MergeVetoConsumerSettings,
  MergeVetoPolicy,
  NoDecisionsSection,
  NoForgeSection,
  OpencodeHostRunnerSection,
  OwnerSection,
  PolicySection,
  ProviderBudget,
  ProcedureCoverage,
  ReviewerSection,
  RunnerCapabilityDeclaration,
  RunnerSection,
  SeatSection,
  SeatsPolicy,
  SentinelInvariantsPolicy,
  SentinelPolicy,
  ShelfSection,
  TelemetryPolicy,
  VerificationProcedure,
  VerificationProceduresSection,
  VerificationSection,
  WavesSection,
  WorktreeSection,
} from './types.js';

type AssertAllKeys<Block, Keys extends readonly (keyof Block)[]> =
  Exclude<keyof Block, Keys[number]> extends never ? Keys : never;

function freezeKeys<Block>() {
  return <const Keys extends readonly (keyof Block)[]>(
    keys: AssertAllKeys<Block, Keys>,
  ): Readonly<Keys> => Object.freeze(keys);
}

// ---------------------------------------------------------------------------
// v1 file blocks
// ---------------------------------------------------------------------------

export const V1_ROOT_KEYS: readonly string[] = freezeKeys<FleetInstallationV1>()([
  'schemaVersion',
  'runner',
  'worktree',
  'verification',
  'forge',
  'reviewer',
  'waves',
  'shelf',
  'owner',
]);

export const RUNNER_KEYS: readonly string[] = freezeKeys<RunnerSection>()([
  'agent',
  'model',
  'variant',
  'remotePort',
  'host',
  'ocmRunBin',
  'fallbackChain',
]);

export const WORKTREE_KEYS: readonly string[] = freezeKeys<WorktreeSection>()(['sshHost']);

export const VERIFICATION_KEYS: readonly string[] = freezeKeys<VerificationSection>()([
  'sshHost',
  'procedures',
]);

export const FORGE_KEYS: readonly string[] = freezeKeys<ForgeSection>()(['owner', 'repo']);

export const SEAT_KEYS: readonly string[] = freezeKeys<FallbackSeat>()([
  'agent',
  'model',
  'variant',
]);

export const REVIEWER_KEYS: readonly string[] = freezeKeys<ReviewerSection>()([
  'agent',
  'model',
  'variant',
  'tool',
]);

export const SHELF_KEYS: readonly string[] = freezeKeys<ShelfSection>()(['baseUrl', 'keyFile']);

export const WAVES_KEYS: readonly string[] = freezeKeys<WavesSection>()([
  'baseUrl',
  'tokenFile',
  'caFile',
  'ownerPublicKey',
]);

/** `owner` keys in the writer's stable order. */
export const OWNER_KEYS: readonly string[] = freezeKeys<OwnerSection>()(['publicKey']);

// ---------------------------------------------------------------------------
// v2 root and non-policy blocks
// ---------------------------------------------------------------------------

export const V2_ROOT_KEYS: readonly string[] = freezeKeys<FleetInstallationV2>()([
  'schemaVersion',
  'hosts',
  'tools',
  'seats',
  'chains',
  'policy',
  'shelf',
  'forge',
  'verification',
  'waves',
  'decisions',
  'daemon',
  'owner',
  'stateDir',
]);

/** `hosts.<name>` keys in the writer's stable order (byte-identical host JSON). */
export const HOST_KEYS: readonly string[] = freezeKeys<HostSection>()([
  'transport',
  'sshAlias',
  'worktreeRoot',
  'tmpDir',
  'container',
  'roleAliases',
  'roles',
  'ciRunnerSlots',
  'runner',
  'hostd',
]);

/** `hosts.<name>.hostd` keys in the writer's stable order. */
export const HOSTD_KEYS: readonly string[] = freezeKeys<HostdSection>()(['mode', 'sshAlias']);

/** One `hosts.<name>.ciRunnerSlots` entry's keys in the writer's order (OG-28a). */
export const CI_RUNNER_SLOT_KEYS: readonly string[] = freezeKeys<CiRunnerSlotSection>()([
  'name',
  'unit',
]);

/** The host roles in canonical order. */
export const HOST_ROLES: readonly HostRole[] = Object.freeze([
  'orchestrator',
  'lane-runner',
  'verifier',
]);

export const HOST_RUNNER_KEYS: readonly string[] = freezeKeys<OpencodeHostRunnerSection>()([
  'kind',
  'port',
  'tunnelOffset',
  'authFile',
  'capabilities',
  'maxLanes',
  'gateSlot',
  'optional',
  'rank',
  'availability',
  'projects',
]);

/** The agy-only runner fields; unknown keys on an opencode runner (D7). */
export const AGY_ONLY_RUNNER_KEYS: readonly [
  'agyMode',
  'agyAcknowledgement',
  'guard',
  'worktreeHost',
] = Object.freeze(['agyMode', 'agyAcknowledgement', 'guard', 'worktreeHost']);

export const AGY_HOST_RUNNER_KEYS: readonly string[] = freezeKeys<AgyHostRunnerSection>()([
  'kind',
  'port',
  'tunnelOffset',
  'authFile',
  'capabilities',
  'maxLanes',
  'gateSlot',
  'optional',
  'rank',
  'availability',
  'agyMode',
  'agyAcknowledgement',
  'guard',
  'worktreeHost',
]);

export const AGY_GUARD_KEYS: readonly string[] = freezeKeys<AgyGuardSection>()([
  'sshAlias',
  'command',
  'settleSeconds',
]);

export const AGY_ACKNOWLEDGEMENT_KEYS: readonly string[] = freezeKeys<AgyAcknowledgement>()([
  'textVersion',
  'acceptedAt',
]);

export const CAPABILITY_KEYS: readonly string[] = freezeKeys<RunnerCapabilityDeclaration>()([
  'networkEgressRestricted',
  'cpuAndMemoryLimited',
  'processTreeTermination',
  'filesystemScope',
]);

export const GATE_SLOT_KEYS: readonly string[] = freezeKeys<GateSlotSection>()([
  'path',
  'slots',
  'cacheRoot',
]);

export const V2_SEAT_KEYS: readonly string[] = freezeKeys<SeatSection>()([
  'id',
  'tool',
  'model',
  'variant',
  'agent',
  'roles',
  'costClass',
  'health',
  'state',
  'reason',
  'until',
  'reviewApiModel',
  'contextTokens',
  'dailyRequestBudget',
]);

export const CHAIN_KEYS = freezeKeys<ChainsSection>()([
  'implementer',
  'fix',
  'reviewer',
  'high-risk-reviewer',
]);

export const CHAIN_STEP_KEYS: readonly string[] = freezeKeys<ChainStep>()([
  'seatId',
  'triggers',
  'state',
  'priority',
  'weight',
  'reason',
  'until',
]);

export const LOCAL_SHELF_KEYS: readonly string[] = freezeKeys<LocalShelfSection>()(['provider']);

export const GIT_SHELF_KEYS: readonly string[] = freezeKeys<GitShelfSection>()([
  'provider',
  'repoDir',
  'branch',
  'pathPrefix',
]);

export const NO_FORGE_KEYS: readonly string[] = freezeKeys<NoForgeSection>()(['mode']);

export const GITHUB_FORGE_KEYS: readonly string[] = freezeKeys<GithubForgeSection>()([
  'mode',
  'owner',
  'repo',
]);

export const V2_VERIFICATION_KEYS: readonly string[] =
  freezeKeys<VerificationProceduresSection>()(['procedures']);

export const PROCEDURE_KEYS: readonly string[] = freezeKeys<VerificationProcedure>()([
  'command',
  'args',
  'coverage',
]);

export const PROCEDURE_COVERAGE_KEYS: readonly string[] = freezeKeys<ProcedureCoverage>()([
  'reader',
  'unitKind',
  'minUnits',
]);

export const NO_DECISIONS_KEYS: readonly string[] = freezeKeys<NoDecisionsSection>()(['provider']);

export const JEV_DECISIONS_KEYS: readonly string[] = freezeKeys<JevDecisionsSection>()([
  'provider',
  'model',
  'keyFile',
  'minConfidence',
  'monthlyBudgetUsd',
  'assumedCostPerCallUsd',
  'acknowledgeProseLeavesHost',
  'disabledProjects',
  'consumers',
]);

export const ANSWER_FILE_DECISIONS_KEYS: readonly string[] =
  freezeKeys<AnswerFileDecisionsSection>()(['provider', 'answerFile', 'consumers']);

export const DECISION_CONSUMERS_KEYS = freezeKeys<DecisionConsumers>()([
  'knowledge-ranking',
  'claim-triage',
  'merge-veto',
]);

export const KNOWLEDGE_RANKING_CONSUMER_KEYS: readonly string[] =
  freezeKeys<ConsumerSettings>()(['minConfidence', 'monthlyBudgetUsd']);

export const CLAIM_TRIAGE_CONSUMER_KEYS: readonly string[] =
  freezeKeys<ClaimTriageSettings>()([
    'minConfidence',
    'monthlyBudgetUsd',
    'acknowledgeCandidateClaimsLeaveHost',
  ]);

export const MERGE_VETO_CONSUMER_KEYS: readonly string[] =
  freezeKeys<MergeVetoConsumerSettings>()([
    'monthlyBudgetUsd',
    'acknowledgePullRequestTitleAndPathsLeaveHost',
  ]);

export const DAEMON_KEYS: readonly string[] = freezeKeys<DaemonSection>()([
  'nodePath',
  'cliPath',
  'stateDir',
  'unitDir',
  'installationFile',
  'shadow',
]);

/** The optional `daemon.shadow` block (OD7a1). */
export const DAEMON_SHADOW_KEYS: readonly string[] =
  freezeKeys<DaemonShadowSection>()(['legacyStateDir', 'grantId', 'proofPeriod']);

// ---------------------------------------------------------------------------
// v2 `policy` and sub-blocks
// ---------------------------------------------------------------------------

export const POLICY_KEYS: readonly string[] = freezeKeys<PolicySection>()([
  'forbiddenRoutes',
  'providerBudgets',
  'perLaneCostCeiling',
  'useFreeSeats',
  'notifications',
  'liveTail',
  'autoMerge',
  'conductor',
  'board',
  'telemetry',
  'seats',
  'sentinel',
  'merge',
  'daemon',
  'unitSize',
  'dispatch',
  'alerts',
]);

export const FORBIDDEN_ROUTE_KEYS: readonly string[] = freezeKeys<ForbiddenRouteRule>()([
  'tool',
  'modelPattern',
]);

/** One `policy.providerBudgets` entry (CL2). */
export const PROVIDER_BUDGET_KEYS: readonly string[] = freezeKeys<ProviderBudget>()([
  'provider',
  'monthlyUsd',
]);

export const LIVE_TAIL_KEYS: readonly string[] = freezeKeys<LiveTailPolicy>()(['content']);

export const AUTO_MERGE_KEYS: readonly string[] = freezeKeys<AutoMergePolicy>()([
  'enabled',
  'allowHighRisk',
  'onBlocked',
]);

export const CONDUCTOR_KEYS: readonly string[] = freezeKeys<ConductorPolicy>()([
  'enabled',
  'stopGraceMinutes',
  'phantomRunGraceMinutes',
  'fixNoProgressCapMinutes',
  'reviewSeatUnavailableWindowMinutes',
  'codeReviewBesideBriefCheck',
  'convergingReviews',
  'testsOnlyFixRound',
  'premergeMode',
  'ciFixRounds',
  'slowSuites',
  'reviewFixRounds',
  'maxSeatParks',
  'waitAttentionHours',
  'maxDiffLines',
  'maxDiffFiles',
  'gateSequence',
  'attestAllowOldQualityFindings',
  'detachedReviews',
  'reviewQueueCap',
  'ciRerunFailedOnce',
  'salvageResume',
  'mergeOwnerItems',
  'laneRepository',
  'orchestratorTick',
  'reaper',
  'workOrders',
  'watchLogs',
  'autoStart',
]);

export const CONDUCTOR_ORCHESTRATOR_TICK_KEYS: readonly string[] =
  freezeKeys<ConductorOrchestratorTickPolicy>()([
    'mode',
    'actEnabled',
    'everyPasses',
    'chain',
    'caps',
    'timeoutMinutes',
    'keepDays',
    'scratch',
    'operatorDir',
  ]);

export const CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS: readonly string[] =
  freezeKeys<ConductorOrchestratorTickCaps>()([
    'dispatch',
    'stop',
    'resume',
    'close',
    'ack',
    'escalate',
  ]);

export const CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS: readonly string[] =
  freezeKeys<ConductorOrchestratorTickScratch>()(['opencode', 'agy']);

export const CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS: readonly string[] =
  freezeKeys<ConductorOrchestratorTickScratchEntry>()(['host', 'cloneDir']);

export const CONDUCTOR_REVIEW_FIX_ROUNDS_KEYS: readonly string[] = freezeKeys<ConductorReviewFixRoundsPolicy>()([
  'tier1',
  'tier2',
]);

export const CONDUCTOR_WORK_ORDERS_KEYS: readonly string[] = freezeKeys<ConductorWorkOrdersPolicy>()([
  'approvedTtlMinutes',
]);

export const CONDUCTOR_WATCH_LOGS_KEYS: readonly string[] = freezeKeys<ConductorWatchLogsPolicy>()([
  'enabled',
]);

export const CONDUCTOR_AUTO_START_KEYS: readonly string[] = freezeKeys<ConductorAutoStartPolicy>()([
  'enabled',
  'maxPerPass',
  'staleAfterDays',
]);

export const CONDUCTOR_REAPER_KEYS: readonly string[] = freezeKeys<ConductorReaperPolicy>()([
  'enabled',
  'intervalMinutes',
  'graceMinutes',
  'staleStopMinutes',
  'repairs',
  'worktrees',
  'disk',
  'archive',
]);

/** Repair kinds in canonical order; the first four are record-only (D14); `merged-worktree`,
 * `park-release` and `orphan-session` are destructive (D17). `orphan-session` stays last. */
export const CONDUCTOR_REAPER_REPAIR_KINDS: readonly ConductorReaperRepairKind[] =
  Object.freeze([
    'dead-attempt',
    'leaked-slot',
    'stale-stop',
    'stale-attention',
    'merged-worktree',
    'park-release',
    'orphan-session',
  ]);

export const CONDUCTOR_REAPER_WORKTREE_KEYS: readonly string[] =
  freezeKeys<ConductorReaperWorktreePolicy>()([
    'retentionHours',
    'maxRemovalsPerPass',
    'passBudgetSeconds',
    'gateJobRetentionDays',
    'extraRoots',
  ]);

export const CONDUCTOR_REAPER_EXTRA_ROOT_KEYS: readonly string[] = ['path', 'repository', 'forge'];
export const CONDUCTOR_REAPER_EXTRA_ROOT_FORGE_KEYS: readonly string[] = ['owner', 'repo'];

export const CONDUCTOR_REAPER_ARCHIVE_KEYS: readonly string[] =
  freezeKeys<ConductorReaperArchivePolicy>()([
    'destination',
    'retentionDays',
    'excludeProjects',
    'lanes',
    'laneParkedMinutes',
  ]);

export const CONDUCTOR_REAPER_DISK_KEYS: readonly string[] =
  freezeKeys<ConductorReaperDiskPolicy>()(['minFreePercent', 'clearFreePercent']);

export const BOARD_KEYS: readonly string[] = freezeKeys<BoardPolicySection>()([
  'forgeStaleMinutes',
  'declarationTtlMinutes',
  'doneWindowDays',
  'forgeSyncMinutes',
  'stallMultiplier',
]);

export const TELEMETRY_POLICY_KEYS: readonly string[] = freezeKeys<TelemetryPolicy>()([
  'enabled',
  'projectName',
  'route',
  'sampleRatio',
  'sendCost',
  'includeDryRun',
  'projectAliases',
  'salt',
]);

export const SEATS_POLICY_KEYS: readonly string[] = freezeKeys<SeatsPolicy>()([
  'rotate',
  'cooldownMinutes',
  'observationCooldownMinutes',
  'restRefusedSeats',
  'skipUnhealthySeatKeys',
  'restAccountLimitedSeats',
]);

export const SENTINEL_POLICY_KEYS: readonly string[] = freezeKeys<SentinelPolicy>()(['invariants']);

export const SENTINEL_INVARIANTS_KEYS: readonly string[] = freezeKeys<SentinelInvariantsPolicy>()([
  'gatingStallMinutes',
  'gatingStallMinCount',
  'worktreeMargin',
  'minFreeDiskGiB',
  'creditMinUsd',
  'seatErrorRateMax',
  'driverRestartWindow',
  'driverLeaseLapseMinutes',
  'seatMinSample',
  'missingJobGraceMinutes',
  'slowPassP50Seconds',
  'slowPassMaxSeconds',
  'slowPassWindow',
  'blindAfterRuns',
  'doctorUnchangedDebounceMinutes',
]);

export const MERGE_KEYS: readonly string[] = freezeKeys<MergePolicySection>()(['repos']);

export const MERGE_REPO_KEYS: readonly string[] = freezeKeys<MergeRepositoryPolicy>()([
  'projectId',
  'shadow',
  'unattended',
  'requiredContexts',
  'requiredContextApps',
  'updateBranch',
  'macosProcedure',
  'maxAttempts',
  'premergePosterLogin',
  'landAdoption',
  'mergeRules',
  'checksGraceMinutes',
  'veto',
  'prepare',
]);

export const MERGE_RULE_NAMES: readonly MergeRuleName[] = Object.freeze([
  'identity', 'size', 'description', 'docs', 'base-overlap', 'checks',
] as const);

export const MERGE_RULE_MODES: readonly MergeRuleMode[] = Object.freeze(['off', 'shadow', 'enforce'] as const);

export const MERGE_VETO_KEYS: readonly string[] = freezeKeys<MergeVetoPolicy>()([
  'mode',
  'holdConfidence',
]);

export const POLICY_DAEMON_KEYS: readonly string[] = freezeKeys<MergeDaemonSection>()([
  'intervalSeconds',
  'budgetSeconds',
  'settleSeconds',
  'chainRefresh',
  'stallAfterMinutes',
  'autoResumeMax',
  'settleMergeQueue',
]);

/** The optional `policy.dispatch` block. */
export const DISPATCH_POLICY_KEYS: readonly string[] = freezeKeys<DispatchPolicy>()(['holdOnRedBase']);

/** The optional `policy.unitSize` block. */
export const UNIT_SIZE_KEYS: readonly string[] = freezeKeys<UnitSizePolicy>()(['tier1', 'tier2']);
export const UNIT_SIZE_TIER_KEYS: readonly string[] = freezeKeys<UnitSizeTierPolicy>()(['maxOwnedFiles', 'maxChangedLines']);
