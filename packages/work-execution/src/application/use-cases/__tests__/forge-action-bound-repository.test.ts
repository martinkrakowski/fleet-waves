import { describe, expect, it } from "vitest";
import {
  FORGE_ACTION_KINDS,
  type ForgeActionKind,
} from "../../../domain/coordination-keys.js";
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
const OWN_REPOSITORY = { owner: "org", repo: "repo" };
const OTHER_REPOSITORY = { owner: "other", repo: "repo" };
const WORK_ORDER_REPOSITORY = "github.com/org/repo";

type BoundAnswer =
  | { readonly owner: string; readonly repo: string }
  | "unbound"
  | "throws";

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
  readonly reads: ReadPullRequestRequest[];
}

function harness(options: {
  readonly bound?: BoundAnswer;
  readonly repository?: string;
  readonly checkRepositoryForEveryAction?: boolean;
} = {}): Harness {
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
    repository: options.repository ?? WORK_ORDER_REPOSITORY,
    state: "approved",
    revision: 1,
    baseCommit: "base-000",
    ownedPaths: ["src/"],
    policyRevision: "pol-1",
    prerequisiteWorkOrderIds: [],
    createdAtIso: "2026-10-15T09:00:00Z",
    updatedAtIso: "2026-10-15T10:35:00Z",
  };
  const bound = options.bound ?? OWN_REPOSITORY;
  const forgePort: ForgeActionPort = {
    isConfigured: () => true,
    boundRepository() {
      if (bound === "throws") {
        throw new Error("bound repository unavailable");
      }
      return bound === "unbound" ? undefined : bound;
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
            headRepositoryOwner: "org",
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
    checkRepositoryForEveryAction: options.checkRepositoryForEveryAction,
  };
  return {
    deps,
    useCase: new ExecuteAuthorizedForgeActionUseCase(deps),
    consumed,
    executed,
    journalEntries,
    reads,
  };
}

function expectUntouched(h: Harness): void {
  expect(h.consumed).toEqual([]);
  expect(h.journalEntries).toEqual([]);
  expect(h.executed).toEqual([]);
  expect(h.reads).toEqual([]);
}

describe("ExecuteAuthorizedForgeActionUseCase bound repository check", () => {
  it.each(FORGE_ACTION_KINDS)(
    "refuses %s with repository-mismatch when the option is on and the forge names another repository",
    async (kind) => {
      const h = harness({
        bound: OTHER_REPOSITORY,
        checkRepositoryForEveryAction: true,
      });
      expect(
        await h.useCase.executeAuthorizedForgeAction(makeRequest(kind)),
      ).toEqual({ outcome: "refused", reason: "repository-mismatch" });
      expectUntouched(h);
    },
  );

  it.each(FORGE_ACTION_KINDS)(
    "executes %s when the option is on and the repositories agree",
    async (kind) => {
      const h = harness({ checkRepositoryForEveryAction: true });
      expect(
        (await h.useCase.executeAuthorizedForgeAction(makeRequest(kind)))
          .outcome,
      ).toBe("executed");
      expect(h.consumed).toEqual([`act-${kind}`]);
      expect(h.executed).toHaveLength(1);
    },
  );

  it("refuses every action when the forge port names no repository", async () => {
    for (const bound of ["unbound", "throws"] as const) {
      for (const kind of FORGE_ACTION_KINDS) {
        const h = harness({
          bound,
          checkRepositoryForEveryAction: true,
        });
        expect(
          await h.useCase.executeAuthorizedForgeAction(makeRequest(kind)),
        ).toEqual({ outcome: "refused", reason: "repository-unbound" });
        expectUntouched(h);
      }
    }
  });

  it("refuses a push for a work order whose repository cannot be read", async () => {
    for (const repository of [
      "https://gitlab.com/org/repo.git",
      "https://github.com/org/repo/tree/main",
      "https://github.com/\u212Aorg/repo",
    ]) {
      const h = harness({
        repository,
        checkRepositoryForEveryAction: true,
      });
      expect(
        await h.useCase.executeAuthorizedForgeAction(
          makeRequest("push-and-open-pr"),
        ),
      ).toEqual({ outcome: "refused", reason: "repository-invalid" });
      expectUntouched(h);
    }

    const invalidBound = harness({
      bound: { owner: "\u212Aorg", repo: "repo" },
      checkRepositoryForEveryAction: true,
    });
    expect(
      await invalidBound.useCase.executeAuthorizedForgeAction(
        makeRequest("push-to-pr"),
      ),
    ).toEqual({ outcome: "refused", reason: "repository-invalid" });
    expectUntouched(invalidBound);
  });

  it("refuses a push for another repository before the grant is consumed", async () => {
    const h = harness({
      bound: OTHER_REPOSITORY,
      checkRepositoryForEveryAction: true,
    });
    expect(
      await h.useCase.executeAuthorizedForgeAction(
        makeRequest("push-and-open-pr"),
      ),
    ).toEqual({ outcome: "refused", reason: "repository-mismatch" });
    expectUntouched(h);
  });

  it("checks only the merge while the option is off", async () => {
    for (const kind of FORGE_ACTION_KINDS) {
      const h = harness({ bound: OTHER_REPOSITORY });
      const result = await h.useCase.executeAuthorizedForgeAction(
        makeRequest(kind),
      );
      if (kind === "merge-pr") {
        expect(result).toEqual({
          outcome: "refused",
          reason: "repository-mismatch",
        });
        expectUntouched(h);
      } else {
        expect(result.outcome).toBe("executed");
        expect(h.consumed).toEqual([`act-${kind}`]);
        expect(h.executed).toHaveLength(1);
      }
    }
  });

  it("treats only the literal true as enabling the check", async () => {
    for (const value of [undefined, false, 1, "true"]) {
      const h = harness({
        bound: OTHER_REPOSITORY,
        checkRepositoryForEveryAction: value as boolean | undefined,
      });
      expect(
        (await h.useCase.executeAuthorizedForgeAction(makeRequest("post-status")))
          .outcome,
      ).toBe("executed");
    }
  });
});
