// Fleet API runtime wiring: one call configures all four bounded contexts with
// in-process cross-context adapters. The composition root is the only place
// where supplier-side use cases are bound to consumer-side ports; the use
// cases themselves never import across contexts.
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";

import { ChangeFeed, type FileStamp } from "./changes/change-feed";
import { StateWriteWatcher } from "./changes/state-write-watcher";
import { SnapshotProjectionStore } from "./snapshots/snapshot-projection";

import { createGhRunner } from "./gh-runner";
import {
  persistAcceptedReceiptsToState,
  persistAuthorizationCoordinatesToState,
  readAcceptedReceiptsFromState,
  readAuthorizationCoordinatesFromState,
  type FleetAuthorizationCoordinate,
} from "./cross-process-state";

import {
  AttemptRepositoryAdapter,
  AttemptReviewLocator,
  attemptStoreStamp,
  ExecutorForHost,
  consumptionId,
  defaultOcmRunPath,
  forgeActionScope,
  laneClonePathFromProfile,
  observationEventKind,
  ProjectProfileReadAdapter,
  resolveRoleExecutors,
  WorkOrderRepositoryAdapter,
  type AttemptOwnerDecisionDelegate as WorkAttemptOwnerDecisionDelegate,
  type LaneClonePathOf,
  type OwnerDecisionDelegate as WorkOwnerDecisionDelegate,
} from "@fleet/work-execution";
import {
  assessmentIdForAttempt,
  createReviewTransportRouter,
  resolveApiReviewSettings,
  hasReviewerSeat,
  type IndependentReviewTransportResult,
  type OcmReviewTransportSpawn,
  type RunIndependentReviewRequest,
  selectReviewerSeat,
  apiReviewConfigProblemCodeOf,
  describeApiReviewConfigProblem,
} from "@fleet/evidence-and-acceptance";
import type {
  AttemptOwnerDecisionDelegate as EvidenceAttemptOwnerDecisionDelegate,
  OwnerDecisionDelegate as EvidenceOwnerDecisionDelegate,
} from "@fleet/evidence-and-acceptance";
import type {
  InspectAttemptUseCase,
  InspectWorkOrderUseCase,
} from "@fleet/work-execution/use-cases";

import { requireValidInstallationModel, type FleetInstallation, type LoadResult } from "@fleet/installation";

import { configureEvidenceUseCases, createConfiguredEvidenceUseCases } from "./evidence/composition";
import {
  configureKnowledgeComposition,
  createConfiguredKnowledgeComposition,
} from "./knowledge/composition";
import {
  configureOperatorComposition,
  createConfiguredOperatorComposition,
} from "./operator/composition";
import {
  configureWorkComposition,
  createConfiguredWorkComposition,
  resolveWorkRunnerSettings,
  type WorkCrossContextDelegates,
} from "./work/composition";
import { configureTelemetryReadComposition } from "./telemetry/composition";
import { configureSettingsComposition } from "./settings/composition";
import { AttemptDiffFactsAdapter, cloneForAttemptFromProfiles } from "@fleet/work-execution";
import type { AttemptDiffFactsPort } from "@fleet/evidence-and-acceptance";
import { readOwnerDecisionReferencesFromAttempt } from "@fleet/work-execution";
import { readAcceptanceForAttempt } from "@fleet/work-execution";

export {
  persistAcceptedReceiptsToState,
  persistAuthorizationCoordinatesToState,
  readAcceptedReceiptsFromState,
  readAuthorizationCoordinatesFromState,
  type FleetAuthorizationCoordinate,
};

export interface FleetApiRuntimeOptions {
  /** Shared persistence directory for every context's file-backed adapters. */
  readonly stateDir?: string;
  readonly installation?: FleetInstallation;
  /** The load result the start-up produced; the settings route summarises it. */
  readonly loadResult?: LoadResult;
  /** The runtime's own environment object; the owner key is resolved from it against the pinned installation key. */
  readonly env?: Record<string, string | undefined>;
  /** Spy transport for the review subprocess (tests only); production runs ocm-run. */
  readonly reviewSpawn?: OcmReviewTransportSpawn;
}

let runtimeConfigured = false;
let changeFeed: ChangeFeed | null = null;
let watcher: StateWriteWatcher | null = null;
let snapshotProjectionStore: SnapshotProjectionStore | null = null;

/**
 * Stores whose saves emit change signals; watched so a foreign (CLI) write
 * becomes a resync. journal.json and coordination-requests.json are written
 * without signals, so watching them would turn this process's own writes into
 * resyncs.
 *
 * The board's own sources are watched too: a foreign write to one of them
 * leaves the board stale, and only a resync tells the clients to read it
 * again. The API process never writes the declaration and brief-read stores
 * (it opens them read-only), and the pull-request link store is written
 * through the lane-plan store, which signals its saves.
 */
const WATCHED = [
  "work-orders.json",
  "attempts.json",
  "reservations.json",
  "project-profiles.json",
  "owner-questions.json",
  "owner-items.json",
  "orchestrators.json",
  "lane-plans.json",
  "merge-records.json",
  "forge-observations.json",
  "pull-request-links.json",
  "lane-declarations.json",
  "brief-reads.json",
];

async function statWatchedFile(
  file: string,
  attemptsPath: string,
  stateDir: string,
): Promise<FileStamp | null> {
  if (file === attemptsPath) {
    const stamp = await attemptStoreStamp(stateDir);
    if (stamp !== undefined) {
      return stamp;
    }
  }
  try {
    const stats = await fs.stat(file);
    return { mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino };
  } catch {
    return null;
  }
}

export function isFleetApiRuntimeConfigured(): boolean {
  return runtimeConfigured;
}

export function getChangeFeed(): ChangeFeed | null {
  return changeFeed;
}

export function getSnapshotProjectionStore(): SnapshotProjectionStore | null {
  return snapshotProjectionStore;
}

/**
 * The independent review transport for the installation's reviewer seat, or
 * undefined when the installation names no reviewer (requests then report
 * that no transport is configured). The locator reads the attempt record and
 * runs read-only git through the attempt's recorded host, like the work
 * context's own reads; a v2 installation's hosts are the only routing source.
 */
function buildReviewTransport(
  stateDir: string | undefined,
  installation: FleetInstallation | undefined,
  reviewSpawn: OcmReviewTransportSpawn | undefined,
  env: Record<string, string | undefined>,
  clonePathOf: LaneClonePathOf,
) {
  let model: ReturnType<typeof requireValidInstallationModel> | undefined;
  if (installation !== undefined) {
    model = requireValidInstallationModel(installation);
  }
  const seats = model?.seats ?? [];
  const chains = model?.chains;
  if (!hasReviewerSeat(seats, chains)) {
    return undefined;
  }
  const settings = resolveWorkRunnerSettings({ installation }, undefined, env);
  const executorForHost = new ExecutorForHost({
    hosts: installation?.hosts,
    legacyExecutor: resolveRoleExecutors(installation, {
      worktreeSshHost: settings.worktreeSshHost,
    }).worktree,
  });
  const attempts = new AttemptRepositoryAdapter({ stateDir });
  const locator = new AttemptReviewLocator({
    findAttempt: (id) => attempts.findAttemptById(id),
    clonePathOf,
    executorForHost,
    hosts: installation?.hosts,
    legacyRoute: {
      ...(settings.runnerRemotePort !== undefined ? { remotePort: settings.runnerRemotePort } : {}),
      ...(settings.runnerRemoteHost !== undefined ? { remoteHost: settings.runnerRemoteHost } : {}),
    },
  });
  const apiReview = resolveApiReviewSettings(env);
  const router = createReviewTransportRouter({
    seats,
    chains,
    locate: (attemptId) => locator.locate(attemptId),
    ocmRunBin: settings.ocmRunBin ?? defaultOcmRunPath(),
    ...(apiReview.apiBaseURL !== undefined ? { apiBaseURL: apiReview.apiBaseURL } : {}),
    ...(apiReview.apiSchemaEnforcement !== undefined
      ? { apiSchemaEnforcement: apiReview.apiSchemaEnforcement }
      : {}),
    ...(apiReview.problemCode !== undefined ? { apiConfigProblemCode: apiReview.problemCode } : {}),
    ...(reviewSpawn !== undefined ? { ocmSpawn: reviewSpawn } : {}),
  });
  // The locator and the transports can fail with messages that name the attempt's recorded host,
  // its worktree path or subprocess stderr. The repository is public, so only seat selection's
  // own refusal and the api transport's typed configuration refusal pass through, and
  // every other failure becomes one fixed, host-free reason.
  return async (
    request: RunIndependentReviewRequest,
  ): Promise<IndependentReviewTransportResult> => {
    // Seat selection reads only the installation's seats and chains, so its refusal is fixed,
    // host-free text and reaches the caller as it is.
    const selected = selectReviewerSeat(seats, chains, request.reviewerModel);
    if (!selected.ok) {
      throw new Error(selected.reason);
    }
    try {
      return await router(request);
    } catch (error) {
      const configProblemCode = apiReviewConfigProblemCodeOf(error);
      if (configProblemCode !== undefined) {
        // The ONE pass-through: not the error's message, but text regenerated
        // here from a closed set of codes. `describeApiReviewConfigProblem`
        // composes it from the two variable names and the allowed enforcement
        // values alone, so no host, path, seat id, URL or stderr can ride along
        // even though the thrown message names the seat.
        throw new Error(describeApiReviewConfigProblem(configProblemCode));
      }
      // Any other failure reaches an API caller as one fixed, host-free reason: locator and
      // subprocess errors can carry hosts, paths, stderr or tokens, and the repository is public.
      throw new Error("review transport unavailable");
    }
  };
}

export function configureFleetApiRuntime(options?: FleetApiRuntimeOptions | null): void {
  watcher?.stop();
  watcher = null;
  changeFeed = null;
  configureSettingsComposition(options?.loadResult ?? null);

  if (options === null) {
    runtimeConfigured = false;
    snapshotProjectionStore = null;
    configureWorkComposition(null);
    configureEvidenceUseCases(null);
    configureKnowledgeComposition(null);
    configureOperatorComposition(null);
    configureTelemetryReadComposition(null);
    return;
  }

  runtimeConfigured = true;
  snapshotProjectionStore = new SnapshotProjectionStore();

  const stateDir = options?.stateDir;
  const installation = options?.installation;

  if (stateDir !== undefined) {
    changeFeed = new ChangeFeed();
  }

  const operator = createConfiguredOperatorComposition({
    stateDir,
    installation,
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(changeFeed !== null ? { changeSignal: changeFeed } : {}),
  });
  const env = options?.env ?? process.env;
  const claimCheckRoot = env['FLEET_CLAIM_CHECK_ROOT'];
  const knowledge = createConfiguredKnowledgeComposition({
    stateDir,
    // The installation's v2 decisions block only (D3); v1 files never carry
    // one, so a v1 installation keeps today's deterministic retrieval.
    ...(installation?.decisions !== undefined
      ? { decisions: installation.decisions }
      : {}),
    ...(claimCheckRoot !== undefined ? { claimCheckRoot } : {}),
  });
  // The attempt lookup below is filled in once the work composition exists;
  // the evidence delegates only run at assessment time.
  const attemptLookup: { inspectAttempt?: InspectAttemptUseCase; attemptDiffFacts?: AttemptDiffFactsPort } = {};
  // The diff-facts read is bound once the work composition exists; until then it
  // answers not-configured, which acceptance reads as unknown, never as an empty diff.
  const attemptDiffFacts: AttemptDiffFactsPort = {
    readAttemptDiffFacts: async (request) =>
      attemptLookup.attemptDiffFacts !== undefined
        ? attemptLookup.attemptDiffFacts.readAttemptDiffFacts(request)
        : { outcome: "unavailable", reason: "not-configured" },
  };
  const ownerDecisionDelegate: EvidenceOwnerDecisionDelegate = {
    // The coordination request's own authorization rule decides; this
    // delegate calls the supplier's application port, never its repository.
    checkOwnerDecision: async (request) => {
      const result = await operator.checkOwnerDecision.checkOwnerDecision({
        requestId: request.requestId,
        candidateHeadSha: request.candidateHeadSha,
      });
      return result.outcome === "approved"
        ? { outcome: "approved", decisionId: result.requestId }
        : result;
    },
  };
  const attemptOwnerDecisionDelegate: EvidenceAttemptOwnerDecisionDelegate & WorkAttemptOwnerDecisionDelegate = {
    // The doors come from the attempt record dispatch wrote from the
    // frozen brief package, never from a request body or worktree file.
    readAttemptOwnerDecisionReferences: (request) => readOwnerDecisionReferencesFromAttempt(attemptLookup, request),
  };
  const reviewWorkOrders = new WorkOrderRepositoryAdapter({ stateDir, readOnly: true });
  const runReview = buildReviewTransport(
    stateDir,
    installation,
    options?.reviewSpawn,
    options?.env ?? process.env,
    laneClonePathFromProfile({
      findWorkOrderById: (id) => reviewWorkOrders.findWorkOrderById(id),
      profileRead: new ProjectProfileReadAdapter({ inspect: async (request) => operator.inspectProjectProfile.execute(request) }),
    }),
  );
  const evidence = createConfiguredEvidenceUseCases(
    {
      stateDir,
      installation,
      forgeGhRunner: createGhRunner(),
      ...(runReview !== undefined ? { runReview } : {}),
    },
    {
      ownerDecision: ownerDecisionDelegate,
      attemptOwnerDecision: attemptOwnerDecisionDelegate,
      attemptDiffFacts,
    },
  );

  // Authorization grants resolved in this process remember the attempt
  // coordinates the work-side consumption request does not carry. With a
  // shared stateDir they are persisted atomically on resolve and reloaded
  // on consumption, so a grant resolved by an earlier process stays scoped.
  const resolveCoordinates = new Map<string, FleetAuthorizationCoordinate>();

  // The notes-forwarding delegate resolves the note's project through the
  // work context's own lookup, captured as soon as the composition exists.
  const workLookup: { inspectWorkOrder?: InspectWorkOrderUseCase } = {};

  // Live registry of acceptance receipts per candidate head: the acceptance
  // delegate records entries and the merge gate consumes them, so a merge is
  // only ever authorized for a head whose acceptance receipt exists. With a
  // shared stateDir the registry is persisted atomically on every acceptance
  // and re-read before each lookup, so receipts recorded by earlier processes
  // (CLI runs, restarted API processes) survive this process boundary.
  const liveAcceptedReceiptByHead: Record<string, string> = {};
  const acceptedReceiptByHead: Record<string, string> =
    stateDir === undefined
      ? liveAcceptedReceiptByHead
      : new Proxy(liveAcceptedReceiptByHead, {
          get(target, property, receiver) {
            if (typeof property === "string") {
              return { ...readAcceptedReceiptsFromState(stateDir), ...target }[property];
            }
            return Reflect.get(target, property, receiver);
          },
        });

  // The work context re-checks forge-time doors through the same coordination
  // resolution the evidence context uses; the shapes differ per context, the
  // authority (the recorded request's own rule) does not.
  const workOwnerDecisionDelegate: WorkOwnerDecisionDelegate = {
    resolveOwnerDecision: async (request) => {
      const result = await operator.checkOwnerDecision.checkOwnerDecision({
        requestId: request.decisionReference,
        candidateHeadSha: request.candidateHeadSha,
      });
      return result.outcome === "approved"
        ? { outcome: "approved", decisionId: result.requestId }
        : result;
    },
  };

  const crossContext: WorkCrossContextDelegates = {
    ownerDecision: workOwnerDecisionDelegate,
    attemptOwnerDecision: attemptOwnerDecisionDelegate,
    acceptance: {
      // One acceptance assessment per attempt candidate head; the work-side
      // request's coordinates map onto the evidence context's exact-head keys.
      assess: async (request) => {
        // Always delegate to the use case: it re-checks the attempt's one-way
        // doors before its idempotent accepted path, so a stored acceptance
        // whose owner decision has been withdrawn still blocks here.
        const result = await evidence.assessHeadAcceptance.assessHeadAcceptance({
          assessmentId: assessmentIdForAttempt(request.attemptId),
          candidateHeadSha: request.candidateHeadSha,
          policyRevision: request.policyRevision,
        });
        switch (result.outcome) {
          case "accepted": {
            acceptedReceiptByHead[result.candidateHeadSha] = result.receiptId;
            if (stateDir !== undefined) {
              await persistAcceptedReceiptsToState(stateDir, {
                [result.candidateHeadSha]: result.receiptId,
              });
            }
            return {
              outcome: "accepted",
              receiptId: result.receiptId,
              assessedHeadSha: result.candidateHeadSha,
            };
          }
          case "blocked":
            return {
              outcome: "rejected",
              reason: result.blockers.join("; "),
              blockerDetails: result.blockerDetails.map((blocker) => ({
                kind: blocker.kind,
                text: blocker.text,
              })),
            };
          case "stale":
            return {
              outcome: "unknown",
              reason: result.reason,
              blockerDetails: [{ kind: "stale", text: result.reason }],
            };
          case "rejected":
            return {
              outcome: "unknown",
              reason: result.reason,
              blockerDetails: [{ kind: "other", text: result.reason }],
            };
        }
      },
    },
    briefKnowledge: {
      propose: async (request) => {
        const result = await knowledge.proposeBriefContext.proposeBriefContext({
          projectId: request.projectId,
          laneId: request.laneId,
          taskSummary: request.taskSummary,
        });
        if (result.outcome === "rejected") {
          return { outcome: "unavailable", reason: result.reason };
        }
        return {
          outcome: "proposed",
          proposals: result.proposals.map(
            ({ proposalId, knowledgeEntryId, version, proposedBecause }) => ({
              proposalId,
              knowledgeEntryId,
              version,
              proposedBecause,
            }),
          ),
        };
      },
      recordSelection: async (request) => {
        const result = await knowledge.recordContextSelection.recordContextSelection({
          attemptId: request.attemptId,
          selections: [...request.selections],
        });
        if (result.outcome === "recorded") {
          return { outcome: "recorded" };
        }
        return { outcome: "refused", reason: result.reason };
      },
      forwardNotes: async (request) => {
        const inspect = workLookup.inspectWorkOrder;
        if (!inspect) {
          return { outcome: "refused", reason: "Work context is not wired for notes forwarding" };
        }
        const inspection = await inspect.inspectWorkOrder({ workOrderId: request.workOrderId });
        if (inspection.outcome !== "found") {
          return { outcome: "refused", reason: `Work order not found: ${request.workOrderId}` };
        }
        const result = await knowledge.captureCompletedAttemptNotes.captureCompletedAttemptNotes({
          projectId: inspection.workOrder.projectId,
          attemptId: request.attemptId,
          workOrderId: request.workOrderId,
          headCommitSha: request.headCommit,
          notesMarkdown: request.notes,
        });
        if (result.outcome === "captured") {
          return { outcome: "forwarded" };
        }
        return { outcome: "refused", reason: result.reason };
      },
    },
    authorization: {
      resolveGrant: async (request) => {
        const result = await operator.resolveActionAuthorization.resolveActionAuthorization({
          projectId: request.projectId,
          actionScope: forgeActionScope(request.actionKind),
          expectedHeadSha: request.expectedHeadSha,
          // CO24e: the grant records the attempt it is resolved for, durably.
          attemptId: request.attemptId,
        });
        if (result.outcome === "blocked") {
          return { outcome: "blocked", reason: result.reason };
        }
        resolveCoordinates.set(result.grantId, {
          attemptId: request.attemptId,
          expectedHeadSha: request.expectedHeadSha,
        });
        if (stateDir !== undefined) {
          await persistAuthorizationCoordinatesToState(
            stateDir,
            new Map([
              [
                result.grantId,
                {
                  attemptId: request.attemptId,
                  expectedHeadSha: request.expectedHeadSha,
                },
              ],
            ]),
          );
        }
        return { outcome: "granted", authorizationGrantId: result.grantId };
      },
      // The work-side consume request carries only the grant and action ids;
      // the coordinates recorded at resolve time scope the consumption.
      consumeGrant: async (request) => {
        if (stateDir !== undefined) {
          // Reload the persisted coordinates so a restarted process honors
          // grants resolved before it started.
          for (const [grantId, coordinate] of readAuthorizationCoordinatesFromState(stateDir)) {
            if (!resolveCoordinates.has(grantId)) {
              resolveCoordinates.set(grantId, coordinate);
            }
          }
        }
        const coordinates = resolveCoordinates.get(request.authorizationGrantId);
        if (!coordinates) {
          return {
            outcome: "refused",
            reason: `No in-process authorization resolve recorded grant ${request.authorizationGrantId}`,
          };
        }
        // The grant is bound to the attempt resolved for it. A request that
        // names an attempt must name that one; a wrong-typed id is a mismatch
        // too. The caller's id is never preferred over the resolved one.
        if (request.attemptId !== undefined && request.attemptId !== coordinates.attemptId) {
          return { outcome: "refused", reason: "grant-attempt-mismatch" };
        }
        const result =
          await operator.recordAuthorizationConsumption.recordAuthorizationConsumption({
            consumptionId: consumptionId(request.actionId),
            grantId: request.authorizationGrantId,
            actionId: request.actionId,
            actionScope: forgeActionScope(request.actionKind),
            attemptId: coordinates.attemptId,
            expectedHeadSha: request.expectedHeadSha ?? coordinates.expectedHeadSha,
          });
        if (result.outcome === "consumed") {
          return { outcome: "consumed", actionId: request.actionId };
        }
        return { outcome: "refused", reason: result.reason };
      },
    },
    acceptanceEvidence: {
      readAcceptance: (request) => readAcceptanceForAttempt(evidence.inspectAcceptanceEvidence, request),
    },
    observation: {
      publish: async (request) => {
        const result = await operator.publishProjectObservation.publishProjectObservation({
          observationId: request.entry.id,
          projectId: request.projectId,
          eventKind: observationEventKind(request.entry.action, request.entry.status),
          sourceAttemptId: request.entry.attemptId,
          payloadSummary: request.entry.status,
        });
        if (result.outcome === "published") {
          return { outcome: "published" };
        }
        return { outcome: "delivery-gap", reason: result.reason };
      },
    },
    // The probe and the work-order guard read profiles and record receipts
    // through the operator context's inspect/record use cases. The board's
    // active list goes through the read-only list, never the writable store:
    // a list read would move a damaged profiles file otherwise.
    projectProfile: {
      inspect: async (request) => operator.inspectProjectProfile.execute(request),
      record: async (request) => operator.recordProjectProbe.execute(request),
      list: (request) => operator.listProjectProfilesReadOnly.listProjectProfiles(request),
    },
    // The owner to-do read model reads owner items and questions through the
    // operator context's read-only list use cases, never the repositories
    // directly and never the writable stores.
    ownerItemsRead: {
      listOwnerItems: (request) => operator.listOwnerItemsReadOnly.listOwnerItems(request),
      listOwnerQuestions: (request) =>
        operator.listOwnerQuestionsReadOnly.listOwnerQuestions(request),
    },
    acceptedReceiptByHead,
  };

  const work = createConfiguredWorkComposition(
    {
      stateDir,
      installation,
      ...(changeFeed !== null ? { changeSignal: changeFeed } : {}),
    },
    crossContext,
  );
  workLookup.inspectWorkOrder = work.inspectWorkOrder;
  attemptLookup.inspectAttempt = work.inspectAttempt;
  if (work.attemptExecutorFor !== undefined) {
    const executorFor = work.attemptExecutorFor;
    attemptLookup.attemptDiffFacts = new AttemptDiffFactsAdapter({
      inspectAttempt: work.inspectAttempt,
      cloneFor: (attempt) => cloneForAttemptFromProfiles(operator.listProjectProfiles, attempt),
      executorFor,
    });
  }

  if (stateDir !== undefined && changeFeed !== null) {
    // Each watched file key must match the stores' path.resolve form.
    const attemptsPath = resolve(join(stateDir, "attempts.json"));
    watcher = new StateWriteWatcher({
      feed: changeFeed,
      files: WATCHED.map((name) => resolve(join(stateDir, name))),
      stat: (file) => statWatchedFile(file, attemptsPath, stateDir),
    });
    watcher.start();
  }

  configureOperatorComposition(operator);
  configureKnowledgeComposition(knowledge);
  configureEvidenceUseCases(evidence);
  configureWorkComposition(work);
  configureTelemetryReadComposition({ stateDir, installation });
}
