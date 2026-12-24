/**
 * Evidence-and-acceptance supplier composition (SPLIT-1): builds the evidence
 * stack from the shared root inputs; called by the CLI composition root.
 */
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { types } from 'node:util';

import { GH_BINARY_CANDIDATES } from '../gh-binary.js';

import {
  type ApiReviewTelemetryEvent,
  AssessHeadAcceptanceUseCase,
  AttemptOwnerDecisionAdapter,
  createReviewTransportRouter,
  resolveApiReviewSettings,
  EvidenceArchiveAdapter,
  EvidenceAssessmentRepositoryAdapter,
  EvidenceSeatPolicyAdapter,
  ForgeEvidenceAdapter,
  hasReviewerSeat,
  IndependentReviewAdapter,
  InspectAcceptanceEvidenceUseCase,
  InspectHeadCiStateUseCase,
  readOwnDataProperty,
  OpenEvidenceAssessmentUseCase,
  OwnerDecisionAdapter,
  RecordFindingDispositionUseCase,
  RecordReviewSupersessionUseCase,
  RecordReviewReceiptUseCase,
  RecordVerificationReceiptUseCase,
  RequestIndependentReviewUseCase,
  RequestVerificationUseCase,
  VerificationExecutorAdapter,
} from '@fleet/evidence-and-acceptance';
import type { AttemptDiffFactsPort } from '@fleet/evidence-and-acceptance';
import type {
  AttemptReviewLocator,
  GhInvocationResult,
  InspectAttemptUseCase,
  resolveInstallationForgeMode,
  resolveRoleExecutors,
} from '@fleet/work-execution';
import {
  buildReviewSpendAttemptId,
  buildReviewSpendLedgerRow,
  defaultOcmRunPath,
  ForgeReadAdapter,
  noteLockWait,
  noteStateRead,
  noteStateWrite,
  SpendLedgerFileAdapter,
} from '@fleet/work-execution';
import type { FleetInstallationModel } from '@fleet/installation';

import type { FleetCliRuntime, FleetCliRuntimeOptions } from '../composition.js';
import { readOwnerDecisionReferencesFromAttempt } from '@fleet/work-execution';

export interface ComposeEvidenceInput {
  /** Filled by the composition root once telemetry is composed; absent leaves api review spans off. */
  readonly reviewTelemetryRef?: { onApiReviewTelemetry?: (event: ApiReviewTelemetryEvent) => unknown };
  readonly stateDir?: string;
  readonly roleExecutors: ReturnType<typeof resolveRoleExecutors>;
  readonly options?: FleetCliRuntimeOptions;
  readonly installationModel?: FleetInstallationModel;
  readonly ocmRunBin?: string;
  readonly forgeMode: ReturnType<typeof resolveInstallationForgeMode>;
  readonly coordination: FleetCliRuntime['coordination'];
  readonly runGhSubprocess: (
    args: readonly string[],
    candidates?: readonly string[],
    env?: Record<string, string>,
    timeoutMs?: number,
  ) => Promise<GhInvocationResult>;
}

export function composeEvidence(input: ComposeEvidenceInput) {
  const {
    stateDir,
    roleExecutors,
    options,
    installationModel,
    ocmRunBin,
    forgeMode,
    coordination,
    runGhSubprocess,
    reviewTelemetryRef,
  } = input;

  // --- evidence-and-acceptance ------------------------------------------------

  const evidenceAssessmentRepository = new EvidenceAssessmentRepositoryAdapter({
    stateDir,
    onSnapshotNearLimit: (bytes, maxBytes) => {
      process.stderr.write(`warning: assessments snapshot is ${bytes} of ${maxBytes} bytes; past the limit it is refused\n`);
    },
    // Outside a conductor pass each of these measures nothing.
    timing: {
      read: () => noteStateRead('assessments'),
      write: () => noteStateWrite('assessments'),
      lockWait: () => noteLockWait('assessments'),
    },
  });
  const evidenceArchive = new EvidenceArchiveAdapter({
    archiveDir: stateDir === undefined ? undefined : join(stateDir, 'evidence-archive'),
  });
  // The verification executor runs only allow-listed procedures, locally or
  // over the verifier role's ssh transport; with no installation (and so no
  // allow-list) executed checks report `unknown` until a receipt is recorded
  // by the operator.
  const verificationExecutor = new VerificationExecutorAdapter({
    executor: roleExecutors.verifier,
    allowListedCommands: options?.installation?.verification?.procedures,
  });
  // The reviewer seat comes from the installation's reviewer and
  // high-risk-reviewer chains; with none, requests report "No independent
  // review transport is configured". Independence (a different model family)
  // is enforced by the adapter and use case before any transport runs.
  // The locator needs the work context's attempt repository and recorded-host
  // executors, built below; it is filled in there, and review requests only
  // run after composition finishes.
  const reviewLocatorRef: { locator?: AttemptReviewLocator } = {};
  const reviewSeats = installationModel?.seats ?? [];
  const reviewChains = installationModel?.chains;
  let independentReview: IndependentReviewAdapter;
  if (hasReviewerSeat(reviewSeats, reviewChains)) {
    const apiReview = resolveApiReviewSettings(options?.env ?? process.env);
    // A review's token usage joins the same monthly ledger as the implementer's
    // rows; its attempt ids are review-scoped so they never collide with them,
    // and unique per call so each review call's usage is recorded. A failing
    // record never changes the review verdict.
    const reviewSpendLedger = new SpendLedgerFileAdapter(stateDir === undefined ? {} : { stateDir });
    independentReview = new IndependentReviewAdapter({
      runReview: createReviewTransportRouter({
        seats: reviewSeats,
        chains: reviewChains,
        locate: async (attemptId) => {
          const locator = reviewLocatorRef.locator;
          if (locator === undefined) {
            throw new Error('The work context is not wired for review location');
          }
          return locator.locate(attemptId);
        },
        ocmRunBin: ocmRunBin ?? defaultOcmRunPath(),
        // The api transport's endpoint and its declared schema enforcement.
        // Environmental like FLEET_OCM_RUN_BIN: it names the host-side key
        // proxy, not routing. Absent leaves an `api` seat refusing, which is
        // what it should do when nothing is configured.
        // The runtime's own env object, which tests inject; the sibling
        // resolveRunnerSettings call honours it the same way.
        // Mapped field by field so an operator typo surfaces in the CLI too.
        ...(apiReview.apiBaseURL !== undefined ? { apiBaseURL: apiReview.apiBaseURL } : {}),
        ...(apiReview.apiSchemaEnforcement !== undefined
          ? { apiSchemaEnforcement: apiReview.apiSchemaEnforcement }
          : {}),
        ...(apiReview.problemCode !== undefined ? { apiConfigProblemCode: apiReview.problemCode } : {}),
        ...(options?.reviewSpawn !== undefined ? { ocmSpawn: options.reviewSpawn } : {}),
        ...(options?.reviewApiGenerate !== undefined ? { apiGenerate: options.reviewApiGenerate } : {}),
        // Fire-and-forget by the transport; the optional call is a no-op until telemetry is composed.
        onApiReviewTelemetry: async (event) => {
          await reviewTelemetryRef?.onApiReviewTelemetry?.(event);
        },
        onApiUsage: async (event) => {
          try {
            const inspection = attemptLookup.inspectAttempt
              ? await attemptLookup.inspectAttempt.inspectAttempt({ attemptId: event.attemptId })
              : undefined;
            // A chain or brief pseudo attempt id is never found, so it falls back to the attempt id.
            const workOrderId =
              inspection?.outcome === 'found' ? inspection.attempt.workOrderId : event.attemptId;
            // Review-scoped AND unique per call: the api transport's default
            // nonce is derived from the candidate head, so repeated reviews of
            // the same attempt and head repeat it, and the ledger — which
            // deduplicates rows by attempt id — would drop every call after
            // the first. A fresh random token per invocation distinguishes
            // them; the shaper truncates the attempt id's head, never its
            // review suffix, so a full-length attempt id cannot collide.
            const reviewAttemptId = buildReviewSpendAttemptId(
              event.attemptId,
              event.nonce,
              randomBytes(12).toString('hex'),
            );
            const row = buildReviewSpendLedgerRow(
              {
                attemptId: reviewAttemptId,
                workOrderId,
                runId: null,
                seatId: event.seatId,
                tool: 'api',
                model: event.model,
                nowIso: event.recordedAtIso,
                tokensInput: event.inputTokens ?? null,
                tokensOutput: event.outputTokens ?? null,
              },
              types.isProxy,
            );
            if (row !== null) {
              await reviewSpendLedger.append(row);
            }
          } catch {
            // A failing spend record never fails the review.
          }
        },
      }),
    });
  } else {
    independentReview = new IndependentReviewAdapter();
  }
  // Free-seat flag (F5): a structural subset of the derived model; absent
  // installation or flag means allowed.
  const seatPolicy = new EvidenceSeatPolicyAdapter({
    useFreeSeats: installationModel?.policy?.useFreeSeats,
    seats: installationModel?.seats,
  });
  // Instantiated for the station that binds a live forge transport. With
  // forge mode `github` (D6) it is bound to AssessHeadAcceptanceUseCase with
  // the installation's owner/repo; with mode `none` acceptance is
  // receipt-only and records `forgeEvidence: 'not-configured'`; with no forge
  // section the CLI keeps today's receipt-only behaviour.
  const forgeSection =
    installationModel?.forge !== undefined && 'mode' in installationModel.forge
      ? installationModel.forge
      : undefined;
  const forgeGithubSection =
    forgeSection?.mode === 'github' ? forgeSection : undefined;
  // The argument-array gh runner shared with the forge action adapter (D6):
  // mode `github` hands it to the forge-evidence adapter so reads can
  // succeed; tests inject a stub transport through the runtime options.
  const ghBinaryCandidates = options?.ghBinaryCandidates ?? GH_BINARY_CANDIDATES;
  const forgeGhRunner =
    options?.forgeGhRunner ??
    ((args: readonly string[], timeoutMs?: number) =>
      runGhSubprocess(args, ghBinaryCandidates, undefined, timeoutMs));
  const forgeEvidence =
    forgeMode === 'github'
      ? new ForgeEvidenceAdapter({
          owner: forgeGithubSection?.owner,
          repo: forgeGithubSection?.repo,
          runGh: forgeGhRunner,
        })
      : new ForgeEvidenceAdapter();
  // AM4b-2: the read-only PR-state read (auto-merge A13, conductor reconcile)
  // shares the forge-evidence runner and the installation's owner/repo. Any
  // other mode leaves it unconfigured, so every read is `unavailable`.
  const forgeRead =
    forgeMode === 'github'
      ? new ForgeReadAdapter({
          owner: forgeGithubSection?.owner,
          repo: forgeGithubSection?.repo,
          runGh: forgeGhRunner,
        })
      : new ForgeReadAdapter();
  const ownerDecision = new OwnerDecisionAdapter({
    checkOwnerDecision: async (request) => {
      const result = await coordination.checkOwnerDecision.checkOwnerDecision({
        requestId: request.requestId,
        candidateHeadSha: request.candidateHeadSha,
      });
      return result.outcome === 'approved'
        ? { outcome: 'approved', decisionId: result.requestId }
        : result;
    },
  });
  // The doors an attempt must clear are read from its own record, which
  // dispatch wrote from the frozen brief package. The attempt lookup is
  // captured here and filled in once the work composition exists below.
  const attemptLookup: { inspectAttempt?: InspectAttemptUseCase; attemptDiffFacts?: AttemptDiffFactsPort } = {};
  // The diff-facts read is bound once the work composition exists (it needs the
  // attempt records and the lane-host executors); until then it answers
  // not-configured, which the assessment reads as unknown, never as an empty diff.
  const attemptDiffFacts: AttemptDiffFactsPort = {
    readAttemptDiffFacts: async (request) =>
      attemptLookup.attemptDiffFacts !== undefined
        ? attemptLookup.attemptDiffFacts.readAttemptDiffFacts(request)
        : { outcome: 'unavailable', reason: 'not-configured' },
  };
  const attemptOwnerDecision = new AttemptOwnerDecisionAdapter({
    readAttemptOwnerDecisionReferences: (request) => readOwnerDecisionReferencesFromAttempt(attemptLookup, request),
  });

  const evidence = {
    evidenceAssessmentRepository,
    evidenceArchive,
    verificationExecutor,
    independentReview,
    forgeEvidence,
    ownerDecision,
    attemptOwnerDecision,
    requestVerification: new RequestVerificationUseCase({
      repo: evidenceAssessmentRepository,
      executor: verificationExecutor,
      archive: evidenceArchive,
    }),
    requestIndependentReview: new RequestIndependentReviewUseCase({
      repo: evidenceAssessmentRepository,
      reviewer: independentReview,
      archive: evidenceArchive,
      seatPolicy,
    }),
    openEvidenceAssessment: new OpenEvidenceAssessmentUseCase({
      repo: evidenceAssessmentRepository,
    }),
    recordVerificationReceipt: new RecordVerificationReceiptUseCase({
      repo: evidenceAssessmentRepository,
    }),
    recordReviewReceipt: new RecordReviewReceiptUseCase({
      repo: evidenceAssessmentRepository,
      seatPolicy,
    }),
    recordFindingDisposition: new RecordFindingDispositionUseCase({
      repo: evidenceAssessmentRepository,
    }),
    recordReviewSupersession: new RecordReviewSupersessionUseCase({
      repo: evidenceAssessmentRepository,
    }),
    assessHeadAcceptance: new AssessHeadAcceptanceUseCase({
      repo: evidenceAssessmentRepository,
      // Forge mode `github` binds the forge-evidence port in this root too
      // (D6); mode `none` records receipt-only acceptance as not-configured.
      ...(forgeMode === 'github' ? { forgeEvidence } : {}),
      ...(forgeMode === 'none' ? { forgeMode: 'none' as const } : {}),
      ownerDecisionPort: ownerDecision,
      attemptOwnerDecisionPort: attemptOwnerDecision,
      attemptDiffFacts,
    }),
    inspectAcceptanceEvidence: new InspectAcceptanceEvidenceUseCase({
      repo: evidenceAssessmentRepository,
    }),
    // Forge mode `github` only, as for assessHeadAcceptance; otherwise every
    // head answers unknown / not-configured.
    inspectHeadCiState: new InspectHeadCiStateUseCase(
      forgeMode === 'github' ? { forgeEvidence, readOwnData: readOwnDataProperty } : { readOwnData: readOwnDataProperty },
    ),
  };

  return {
    evidence,
    reviewLocatorRef,
    attemptLookup,
    forgeRead,
    ghBinaryCandidates,
    forgeGithubSection,
    ownerDecision,
    attemptOwnerDecision,
  };
}
