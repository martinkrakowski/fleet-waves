// The forge action accepts a bound work order under the other repository name:
// the earlier and the current name of the declared pair are one repository for
// every canonical-key comparison.

import { describe, expect, it } from "vitest";
import type { ForgeActionKind } from "../../../domain/coordination-keys.js";
import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  WorkOrderRecord,
} from "../../../domain/execution-records.js";
import type { MergeRecordRecord } from "../../../domain/entities/MergeRecord.js";
import type { ExecuteAuthorizedForgeActionRequest } from "../../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js";
import type {
  ForgeActionPort,
  ForgeActionRequest,
} from "../../ports/out/ForgeActionPort.out-port.js";
import type {
  ReadPullRequestRequest,
  ReadPullRequestResult,
} from "../../ports/out/ForgeReadPort.out-port.js";
import {
  ExecuteAuthorizedForgeActionUseCase,
  type ExecuteAuthorizedForgeActionDependencies,
} from "../ExecuteAuthorizedForgeActionUseCase.use-case.js";

const HEAD = "1111111111111111111111111111111111111111";
const OWNER = "martinkrakowski";
const EARLIER_REPOSITORY = { owner: OWNER, repo: "fleet-v2" };
const CURRENT_REPOSITORY = { owner: OWNER, repo: "fleet-waves" };
const EARLIER_WORK_ORDER_REPOSITORY = `https://github.com/${OWNER}/fleet-v2.git`;
const CURRENT_WORK_ORDER_REPOSITORY = `github.com/${OWNER}/fleet-waves`;

function makeRequest(kind: ForgeActionKind): ExecuteAuthorizedForgeActionRequest {
  return {
    actionId: `act-${kind}`,
    attemptId: "att-001",
    workOrderId: "wo-001",
    kind,
    expectedHeadSha: HEAD,
    authorizationGrantId: "grant-001",
    ...(kind === "post-status"
      ? {
          branchName: "feat/lane-auth",
          status: {
            context: "premerge",
            state: "success",
            description: "ready",
          },
        }
      : { pullRequestNumber: 7 }),
  };
}

interface Harness {
  readonly deps: ExecuteAuthorizedForgeActionDependencies;
  readonly useCase: ExecuteAuthorizedForgeActionUseCase;
  readonly consumed: string[];
  readonly executed: ForgeActionRequest[];
  readonly journalEntries: ActionJournalEntryRecord[];
  readonly mergeRecords: MergeRecordRecord[];
  readonly reads: ReadPullRequestRequest[];
}

function harness(options: {
  readonly bound: { readonly owner: string; readonly repo: string };
  readonly repository: string;
}): Harness {
  const consumed: string[] = [];
  const executed: ForgeActionRequest[] = [];
  const journalEntries: ActionJournalEntryRecord[] = [];
  const reads: ReadPullRequestRequest[] = [];
  const savedRecords: MergeRecordRecord[] = [];

  const attempt: AttemptRecord = {
    id: "att-001",
    ownerDecisionReferences: [],
    workOrderId: "wo-001",
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    state: "collected",
    outcome: "done",
    baseCommit: "base-000",
    worktreePath: "/tmp/worktree",
    briefDigest: "sha256-brief",
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: {
      headCommit: HEAD,
      commitsSinceBase: [HEAD],
      collectedArtifactPaths: [],
      notes: "present",
    },
    createdAtIso: "2026-10-15T10:00:00Z",
    updatedAtIso: "2026-10-15T10:30:00Z",
  };
  const workOrder: WorkOrderRecord = {
    id: "wo-001",
    projectId: "proj-001",
    taskId: "task-001",
    laneId: "lane-auth",
    repository: options.repository,
    state: "approved",
    revision: 1,
    baseCommit: "base-000",
    ownedPaths: ["src/"],
    policyRevision: "pol-1",
    prerequisiteWorkOrderIds: [],
    createdAtIso: "2026-10-15T09:00:00Z",
    updatedAtIso: "2026-10-15T10:35:00Z",
  };
  const forgePort: ForgeActionPort = {
    isConfigured: () => true,
    boundRepository() {
      return options.bound;
    },
    async performForgeAction(request) {
      executed.push(request);
      return { outcome: "executed", headSha: request.expectedHeadSha };
    },
  };
  const deps: ExecuteAuthorizedForgeActionDependencies = {
    now: () => "2026-10-15T11:00:00Z",
    attemptRepo: {
      findAttemptById: async () => attempt,
      saveAttempt: async () => {},
      listAttemptsByWorkOrder: async () => [attempt],
      listAllAttempts: async () => [attempt],
    },
    workOrderRepo: {
      findWorkOrderById: async () => workOrder,
      saveWorkOrder: async () => {},
      listWorkOrdersByProject: async () => [workOrder],
    },
    journal: {
      appendJournalEntry: async (entry) => {
        journalEntries.push(entry);
      },
      listJournalEntriesForAttempt: async () => journalEntries,
      saveCapacityReservation: async () => {},
      listActiveReservations: async () => [],
      releaseCapacityReservation: async () => false,
      reserveCapacityAtomically: async () => ({ outcome: "no-capacity" }),
    },
    attemptOwnerDecisionPort: {
      readAttemptOwnerDecisionReferences: async () => ({
        outcome: "recorded",
        ownerDecisionReferences: [],
      }),
    },
    authorizationPort: {
      resolveActionAuthorization: async () => ({
        outcome: "granted",
        authorizationGrantId: "grant-001",
      }),
      consumeActionAuthorization: async (request) => {
        consumed.push(request.actionId);
        return { outcome: "consumed", actionId: request.actionId };
      },
    },
    forgePort,
    acceptanceEvidencePort: {
      readAcceptance: async () => ({
        outcome: "found",
        assessment: {
          candidateHeadSha: HEAD,
          policyRevision: "pol-1",
          state: "accepted",
          acceptanceReceiptId: "receipt-001",
        },
      }),
    },
    forgeRead: {
      readPullRequest: async (
        request: ReadPullRequestRequest,
      ): Promise<ReadPullRequestResult> => {
        reads.push(request);
        return {
          outcome: "found",
          pullRequest: {
            number: 7,
            state: "open",
            mergeState: "clean",
            headSha: HEAD,
            headRef: "feat/lane-auth",
            baseRef: "main",
            isCrossRepository: false,
            headRepositoryOwner: OWNER,
            mergedAtIso: null,
            closedAtIso: null,
            mergeCommitSha: null,
          },
        };
      },
    },
    mergeRecordRepo: {
      saveMergeRecord: async (record) => {
        savedRecords.push(record);
        return { outcome: "created", record };
      },
      findMergeRecord: async () => savedRecords[0] ?? null,
      listMergeRecords: async () => savedRecords,
    },
    checkRepositoryForEveryAction: true,
  };
  return {
    deps,
    useCase: new ExecuteAuthorizedForgeActionUseCase(deps),
    consumed,
    executed,
    journalEntries,
    mergeRecords: savedRecords,
    reads,
  };
}

function expectUntouched(h: Harness): void {
  expect(h.consumed).toEqual([]);
  expect(h.journalEntries).toEqual([]);
  expect(h.executed).toEqual([]);
  expect(h.reads).toEqual([]);
}

describe("ExecuteAuthorizedForgeActionUseCase repository names", () => {
  it("a forge action accepts a bound work order under the other name", async () => {
    const pairs: readonly [
      { readonly owner: string; readonly repo: string },
      string,
    ][] = [
      [EARLIER_REPOSITORY, CURRENT_WORK_ORDER_REPOSITORY],
      [CURRENT_REPOSITORY, EARLIER_WORK_ORDER_REPOSITORY],
    ];
    for (const [bound, repository] of pairs) {
      for (const kind of ["push-and-open-pr", "push-to-pr", "merge-pr", "post-status"] as const) {
        const h = harness({ bound, repository });
        expect(
          (await h.useCase.executeAuthorizedForgeAction(makeRequest(kind))).outcome,
        ).toBe("executed");
        expect(h.consumed).toEqual([`act-${kind}`]);
        expect(h.executed).toHaveLength(1);
      }
    }
  });

  it("a bound work order under the other name keeps its own name in the records", async () => {
    const cases: readonly {
      readonly bound: { readonly owner: string; readonly repo: string };
      readonly repository: string;
      readonly stored: string;
      readonly read: { readonly owner: string; readonly repo: string };
    }[] = [
      {
        bound: CURRENT_REPOSITORY,
        repository: EARLIER_WORK_ORDER_REPOSITORY,
        stored: `${OWNER}/fleet-v2`,
        read: EARLIER_REPOSITORY,
      },
      {
        bound: EARLIER_REPOSITORY,
        repository: CURRENT_WORK_ORDER_REPOSITORY,
        stored: `${OWNER}/fleet-waves`,
        read: CURRENT_REPOSITORY,
      },
    ];
    for (const { bound, repository, stored, read } of cases) {
      const h = harness({ bound, repository });
      expect(
        (
          await h.useCase.executeAuthorizedForgeAction(makeRequest("merge-pr"))
        ).outcome,
      ).toBe("executed");
      // The forge read, the completed journal entry and the merge record
      // carry the work order's own name, never the other name of the pair.
      expect(h.reads[0]?.repository).toEqual(read);
      expect(
        h.journalEntries.find((entry) => entry.status === "completed")
          ?.pullRequest,
      ).toEqual({ repository: stored, number: 7 });
      expect(h.mergeRecords[0]?.repository).toBe(stored);
    }
  });

  it("a look-alike owner stays a different repository", async () => {
    const h = harness({
      bound: { owner: "martinkrakowski2", repo: "fleet-waves" },
      repository: CURRENT_WORK_ORDER_REPOSITORY,
    });
    expect(
      await h.useCase.executeAuthorizedForgeAction(makeRequest("push-and-open-pr")),
    ).toEqual({ outcome: "refused", reason: "repository-mismatch" });
    expectUntouched(h);
  });
});
