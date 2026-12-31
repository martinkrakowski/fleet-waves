/**
 * Operator-coordination supplier composition (SPLIT-1): builds the coordination
 * stack and project-profile access from the shared root inputs; called by the
 * CLI composition root.
 */
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { newUlid } from '../ulid.js';

/** The SHA-256 hex digest a shadow import grant's request id is bound by. */
function computeSha256HexDigest(payload: string): string {
  return createHash('sha256').update(payload).digest('hex');
}

import {
  AcknowledgeOwnerAnswerUseCase,
  AnswerOwnerQuestionUseCase,
  AskOwnerQuestionUseCase,
  AttentionItemRepositoryAdapter,
  AttentionReadAdapter,
  CheckOwnerDecisionUseCase,
  ClearAttentionItemUseCase,
  CoordinationRequestRepositoryAdapter,
  DecisionTransportAdapter,
  ExpireOwnerQuestionsUseCase,
  InspectConfiguredCapabilitiesUseCase,
  InspectOutstandingCoordinationUseCase,
  InspectProjectProfileUseCase,
  InstallationReferenceAdapter,
  IssueMergeGrantUseCase,
  IssuePolicyForgeGrantUseCase,
  ListAttentionItemsUseCase,
  ListOwnerItemsUseCase,
  ListOwnerQuestionsUseCase,
  ListProjectProfilesUseCase,
  ObservationPublicationAdapter,
  OrchestratorRequestJournalAdapter,
  OrchestratorRequestRepositoryAdapter,
  OrchestratorSessionRepositoryAdapter,
  OwnerItemRepositoryAdapter,
  OwnerQuestionRepositoryAdapter,
  ProjectProfileRepositoryAdapter,
  PublishProjectObservationUseCase,
  ReadOwnerQuestionUseCase,
  ReadProjectAttentionUseCase,
  ReconcileOrchestratorRequestUseCase,
  RecordAttentionItemUseCase,
  RecordAuthorizationConsumptionUseCase,
  RecordOwnerItemUseCase,
  RecordProjectProbeUseCase,
  RecordRelayAcknowledgementUseCase,
  RegisterProjectProfileUseCase,
  RelayTransportAdapter,
  RequestScopedDecisionUseCase,
  ResolveActionAuthorizationUseCase,
  createProjectCapabilityGuard,
  ResolveOwnerItemUseCase,
  RetireProjectProfileUseCase,
  SendFleetRelayUseCase,
  SyncOneWayOwnerQuestionsUseCase,
  UpdateProjectProfileUseCase,
  hashOrchestratorRequestDigest,
  type AttentionClock,
  type AttemptFactsReadPort,
  type AttemptFactsRecord,
  type OwnerQuestionClock,
} from '@fleet/operator-coordination';
import {
  LaneRunJournalAdapter,
  type ExecutorForRecordedHostResult,
  executorForInstallationHost,
  ProjectProfileReadAdapter,
  ProjectProbeRecordAdapter,
} from '@fleet/work-execution';
import type { LaneRunJournalEntryRecord } from '@fleet/work-execution';

import type { FleetCliRuntimeOptions } from '../composition.js';

/**
 * CO24f: the attempt-facts reader the authorization resolve binds grants
 * against. The execution stack composes after the coordination stack, so the
 * composition root supplies this deferred reader and fills its delegate once
 * the attempt repository exists; until then every read reports absence, which
 * fails closed.
 */
export class DeferredAttemptFactsRead implements AttemptFactsReadPort {
  private delegate?: AttemptFactsReadPort;

  setDelegate(delegate: AttemptFactsReadPort): void {
    this.delegate = delegate;
  }

  findAttemptFactsById(attemptId: string): Promise<AttemptFactsRecord | null> {
    return this.delegate?.findAttemptFactsById(attemptId) ?? Promise.resolve(null);
  }
}

export interface ComposeCoordinationInput {
  readonly stateDir?: string;
  readonly ownerPublicKey?: string;
  /** KEY0b: a resolved pinned-key refusal the decision transport enforces. */
  readonly ownerKeyRefusal?: 'owner-key-env-mismatch' | 'owner-key-unpinned';
  readonly options?: FleetCliRuntimeOptions;
  /**
   * CO24f: the attempt-facts reader the authorization resolve binds grants
   * against. The execution stack composes after this one, so the composition
   * root supplies a deferred reader and fills its delegate once the attempt
   * repository exists; until then every read reports absence, which fails
   * closed.
   */
  readonly attemptFactsRead?: AttemptFactsReadPort;
}

export function composeCoordination(input: ComposeCoordinationInput) {
  const { stateDir, ownerPublicKey, ownerKeyRefusal, options } = input;

  // --- operator-coordination -------------------------------------------------

  const projectProfileRepository = new ProjectProfileRepositoryAdapter({ stateDir });
  // CO29a-ro2: the relaunch commands read profiles through a read-only
  // instance, so an unreadable profile store is never quarantined by a
  // read-only command; every other reader keeps the writable instance.
  const projectProfileReadOnlyRepository = new ProjectProfileRepositoryAdapter({
    stateDir,
    readOnly: true,
  });
  const coordinationRequestRepository = new CoordinationRequestRepositoryAdapter({ stateDir });
  // `coordination grants-status` reads through a read-only instance, so a damaged file is left as it
  // is. Without a state directory there is no store to list, and the command refuses.
  const coordinationRequestReadRepository =
    stateDir === undefined || stateDir.trim().length === 0
      ? undefined
      : new CoordinationRequestRepositoryAdapter({ stateDir, readOnly: true });
  // O9: the conductor's orchestrator session store; the no-op change signal is
  // correct (sessions are never announced to the change feed).
  const orchestratorSessionRepository = new OrchestratorSessionRepositoryAdapter({ stateDir });
  // Owner-recorded decision answers, one `<requestId>.json` per request. An
  // absent or grantless answer stays `awaiting-decision`; nothing is upgraded.
  const decisionTransport = new DecisionTransportAdapter({
    decisionsDir: stateDir === undefined ? undefined : join(stateDir, 'decisions'),
    ownerPublicKey,
    ...(ownerKeyRefusal !== undefined ? { ownerKeyRefusal } : {}),
  });
  const observationPublication = new ObservationPublicationAdapter({
    outboxDir: stateDir === undefined ? undefined : join(stateDir, 'observation-outbox'),
  });
  const relayTransport = new RelayTransportAdapter({
    outboxDir: stateDir === undefined ? undefined : join(stateDir, 'relay-outbox'),
  });
  // The Waves attention summary reader stays unconfigured; reads report
  // absence. Stored attention items are kept in attentionItemRepository,
  // persisted to `<stateDir>/attention-items.json` and in-memory without a
  // stateDir.
  const attentionRead = new AttentionReadAdapter();
  // Owner questions are their own aggregate beside the coordination requests,
  // persisted to `<stateDir>/owner-questions.json` and in-memory without a
  // stateDir. The clock is the composition root's alone: no request body ever
  // supplies the moment a question is asked, answered, expired or
  // acknowledged.
  const ownerQuestionRepository = new OwnerQuestionRepositoryAdapter({ stateDir });
  const ownerQuestionClock: OwnerQuestionClock = { nowIso: () => new Date().toISOString() };
  const ownerItemRepository = new OwnerItemRepositoryAdapter({ stateDir });
  const attentionItemRepository = new AttentionItemRepositoryAdapter({ stateDir });
  // `todo` reads through read-only instances, so a damaged file is left as it
  // is. Without a state directory the stores are in memory and are shared.
  const ownerItemReadRepository =
    stateDir === undefined ? ownerItemRepository : new OwnerItemRepositoryAdapter({ stateDir, readOnly: true });
  const ownerQuestionReadRepository =
    stateDir === undefined ? ownerQuestionRepository : new OwnerQuestionRepositoryAdapter({ stateDir, readOnly: true });
  const attentionClock: AttentionClock = { nowIso: () => new Date().toISOString() };

  // O2c: the orchestrator-request store and the shared run-journal delegate.
  // The journal is a second file-backed LaneRunJournalAdapter on the same
  // stateDir, sharing `run-journal.json` with the conductor's own adapter
  // under the existing lock; without a stateDir both stay in memory.
  // (The orchestrator session store itself is the O9 adapter declared above;
  // the merge of origin/main had declared it twice.)
  const orchestratorRequestRepository = new OrchestratorRequestRepositoryAdapter({ stateDir });
  const runJournal = new LaneRunJournalAdapter({ stateDir });
  const orchestratorRequestJournal = new OrchestratorRequestJournalAdapter({
    append: (entry) => runJournal.append(entry as unknown as LaneRunJournalEntryRecord),
    listForKey: (key) => runJournal.listForKey(key),
  });
  const reconcileOrchestratorRequest = new ReconcileOrchestratorRequestUseCase({
    requestRepo: orchestratorRequestRepository,
    sessionRepo: orchestratorSessionRepository,
    profileRepo: projectProfileRepository,
    journal: orchestratorRequestJournal,
    clock: { nowIso: () => new Date().toISOString() },
    hashDigest: hashOrchestratorRequestDigest,
    mintEntryId: newUlid,
  });

  // Installation name references for project profiles (P6a): a v2
  // installation enables host and gate-procedure name checks behind profile
  // registration and update; a v1 or absent installation passes no reference
  // port, which keeps the no-install behaviour (no name checks).
  const installationRefs =
    options?.installation?.schemaVersion === 2
      ? new InstallationReferenceAdapter({
          hostNames: Object.keys(options.installation.hosts ?? {}),
          procedureNames: Object.keys(options.installation.verification?.procedures ?? {}),
        })
      : undefined;

  const resolveActionAuthorization = new ResolveActionAuthorizationUseCase({
    requestRepo: coordinationRequestRepository,
    decisionTransport,
    ...(input.attemptFactsRead !== undefined ? { attemptFactsRead: input.attemptFactsRead } : {}),
    // The standing shadow import grant resolves head-free: its digest and
    // expiry are re-checked here with the root's own clock and digest.
    shadowImportClock: { nowIso: () => new Date().toISOString() },
    computeDigest: computeSha256HexDigest,
  });
  const capabilityGuard = createProjectCapabilityGuard({
    resolveActionAuthorization,
    computeDigest: computeSha256HexDigest,
  });
  const coordination = {
    projectProfileRepository,
    coordinationRequestRepository,
    coordinationRequestReadRepository,
    orchestratorSessionRepository,
    decisionTransport,
    observationPublication,
    relayTransport,
    attentionRead,
    registerProjectProfile: new RegisterProjectProfileUseCase({
      profileRepo: projectProfileRepository,
      ...(installationRefs !== undefined ? { installationRefs } : {}),
      capabilityGuard,
    }),
    updateProjectProfile: new UpdateProjectProfileUseCase({
      profileRepo: projectProfileRepository,
      ...(installationRefs !== undefined ? { installationRefs } : {}),
      capabilityGuard,
    }),
    retireProjectProfile: new RetireProjectProfileUseCase({ profileRepo: projectProfileRepository }),
    listProjectProfiles: new ListProjectProfilesUseCase({ profileRepo: projectProfileRepository }),
    listProjectProfilesReadOnly: new ListProjectProfilesUseCase({
      profileRepo: projectProfileReadOnlyRepository,
    }),
    inspectProjectProfile: new InspectProjectProfileUseCase({ profileRepo: projectProfileRepository }),
    recordProjectProbe: new RecordProjectProbeUseCase({ profileRepo: projectProfileRepository }),
    inspectConfiguredCapabilities: new InspectConfiguredCapabilitiesUseCase({
      profileRepo: projectProfileRepository,
    }),
    requestScopedDecision: new RequestScopedDecisionUseCase({
      requestRepo: coordinationRequestRepository,
      decisionTransport,
      // The shadow import grant's moment is the composition root's clock
      // alone: no request body ever supplies it.
      shadowImportClock: { nowIso: () => new Date().toISOString() },
      // The request id a shadow import grant is bound by carries this digest.
      computeDigest: computeSha256HexDigest,
    }),
    resolveActionAuthorization,
    // One-way doors are answered by the coordination request's own
    // authorization rule, through the application layer: the evidence context
    // never reads this repository directly.
    checkOwnerDecision: new CheckOwnerDecisionUseCase({
      requestRepo: coordinationRequestRepository,
      decisionTransport,
    }),
    recordAuthorizationConsumption: new RecordAuthorizationConsumptionUseCase({
      requestRepo: coordinationRequestRepository,
      decisionTransport,
      // RR1: the release grant's request id is verified against the digest of
      // its recorded coordinates at consumption, with the same digest the
      // request and resolve use cases are wired with.
      computeDigest: computeSha256HexDigest,
    }),
    publishProjectObservation: new PublishProjectObservationUseCase({
      publicationPort: observationPublication,
    }),
    readProjectAttention: new ReadProjectAttentionUseCase({ attentionPort: attentionRead }),
    sendFleetRelay: new SendFleetRelayUseCase({
      requestRepo: coordinationRequestRepository,
      relayTransport,
    }),
    recordRelayAcknowledgement: new RecordRelayAcknowledgementUseCase({
      requestRepo: coordinationRequestRepository,
    }),
    inspectOutstandingCoordination: new InspectOutstandingCoordinationUseCase({
      requestRepo: coordinationRequestRepository,
      publicationPort: observationPublication,
    }),
    // Owner questions: two-way questions are answered through the answer use
    // case with `answeredVia 'cli'`; one-way questions are settled only by the
    // signed owner decision their linked request carries, read through the
    // same decision transport that verifies forge-time approvals. An answer
    // unblocks; it grants nothing and writes no coordination request.
    ownerQuestionRepository,
    askOwnerQuestion: new AskOwnerQuestionUseCase({
      ownerQuestionRepo: ownerQuestionRepository,
      requestRepo: coordinationRequestRepository,
      clock: ownerQuestionClock,
    }),
    answerOwnerQuestion: new AnswerOwnerQuestionUseCase({
      ownerQuestionRepo: ownerQuestionRepository,
      clock: ownerQuestionClock,
    }),
    listOwnerQuestions: new ListOwnerQuestionsUseCase({
      ownerQuestionRepo: ownerQuestionRepository,
    }),
    readOwnerQuestion: new ReadOwnerQuestionUseCase({
      ownerQuestionRepo: ownerQuestionRepository,
    }),
    syncOneWayOwnerQuestions: new SyncOneWayOwnerQuestionsUseCase({
      ownerQuestionRepo: ownerQuestionRepository,
      requestRepo: coordinationRequestRepository,
      decisionTransport,
      clock: ownerQuestionClock,
    }),
    expireOwnerQuestions: new ExpireOwnerQuestionsUseCase({
      ownerQuestionRepo: ownerQuestionRepository,
      clock: ownerQuestionClock,
    }),
    acknowledgeOwnerAnswer: new AcknowledgeOwnerAnswerUseCase({
      ownerQuestionRepo: ownerQuestionRepository,
      clock: ownerQuestionClock,
    }),
    attentionItemRepository,
    recordAttentionItem: new RecordAttentionItemUseCase({
      itemRepo: attentionItemRepository,
      clock: attentionClock,
      ids: { newItemId: () => 'att-' + newUlid() },
    }),
    clearAttentionItem: new ClearAttentionItemUseCase({
      itemRepo: attentionItemRepository,
      clock: attentionClock,
    }),
    listAttentionItems: new ListAttentionItemsUseCase({
      itemRepo: attentionItemRepository,
    }),
    recordOwnerItem: new RecordOwnerItemUseCase({
      itemRepo: ownerItemRepository,
      clock: { nowIso: () => new Date().toISOString() },
      ids: { newItemId: () => 'oi-' + newUlid() },
    }),
    listOwnerItems: new ListOwnerItemsUseCase({ itemRepo: ownerItemRepository }),
    listOwnerItemsReadOnly: new ListOwnerItemsUseCase({ itemRepo: ownerItemReadRepository }),
    listOwnerQuestionsReadOnly: new ListOwnerQuestionsUseCase({ ownerQuestionRepo: ownerQuestionReadRepository }),
    resolveOwnerItem: new ResolveOwnerItemUseCase({
      itemRepo: ownerItemRepository,
      ownerQuestionRepo: ownerQuestionRepository,
      clock: { nowIso: () => new Date().toISOString() },
    }),
    orchestratorRequestRepository,
    reconcileOrchestratorRequest,
  };

  // AM5-3: the auto-merge policy-grant use case over the shared coordination
  // request store; the consumer adapters delegate to it through this root. The
  // clock and ids are the root's own, as for every composition here.
  const issuePolicyForgeGrantUseCase = new IssuePolicyForgeGrantUseCase({
    requestRepo: coordinationRequestRepository,
    clock: { nowIso: () => new Date().toISOString() },
    ids: { newRequestId: newUlid, newGrantId: newUlid },
  });

  // DT6b: the attempt-less merge-grant use case over the same shared
  // coordination request store; the merge-pass MergeGrantAdapter delegates to
  // it through this root. The clock and ids are the root's own, as for every
  // composition here.
  const issueMergeGrantUseCase = new IssueMergeGrantUseCase({
    requestRepo: coordinationRequestRepository,
    clock: { nowIso: () => new Date().toISOString() },
    ids: { newRequestId: newUlid, newGrantId: newUlid },
    profileRepo: projectProfileRepository,
  });

  // --- project profiles and probes (P6b) --------------------------------------
  // The execution context reads profiles and records probe receipts through
  // the operator-coordination use cases, bound here (same delegate pattern as
  // the other cross-context adapters).
  const profileRead = new ProjectProfileReadAdapter({
    inspect: (req) => coordination.inspectProjectProfile.execute(req),
  });
  const probeRecord = new ProjectProbeRecordAdapter({
    record: (req) => coordination.recordProjectProbe.execute(req),
  });
  // One executor per named installation host for the probe's read-only git
  // checks. A v2 installation names its hosts; a v1 or absent installation has
  // no host names, so every name is refused. The shared helper keeps the CLI
  // and API probe rules and reason strings identical.
  const executorForHostName = (name: string): ExecutorForRecordedHostResult =>
    executorForInstallationHost(
      options?.installation?.schemaVersion === 2 ? options.installation.hosts : undefined,
      name,
    );

  return {
    coordination,
    coordinationRequestRepository,
    issuePolicyForgeGrantUseCase,
    issueMergeGrantUseCase,
    profileRead,
    probeRecord,
    executorForHostName,
  };
}
