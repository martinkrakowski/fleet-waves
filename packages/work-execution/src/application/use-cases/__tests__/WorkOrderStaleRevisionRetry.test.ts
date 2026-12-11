import { describe, expect, it } from "vitest";
import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  WorkOrderRecord,
} from "../../../domain/execution-records.js";
import {
  decideMergeRecord,
  type MergeRecordRecord,
} from "../../../domain/entities/MergeRecord.js";
import type { ActionAuthorizationPort } from "../../ports/out/ActionAuthorizationPort.out-port.js";
import type { AttemptRepositoryPort } from "../../ports/out/AttemptRepositoryPort.out-port.js";
import type { ExecutionJournalPort } from "../../ports/out/ExecutionJournalPort.out-port.js";
import type { ForgeActionPort } from "../../ports/out/ForgeActionPort.out-port.js";
import type { LanePlanRepositoryPort } from "../../ports/out/LanePlanRepositoryPort.out-port.js";
import type { MergeRecordRepositoryPort } from "../../ports/out/MergeRecordRepositoryPort.out-port.js";
import {
  StaleWorkOrderRevisionError,
  type WorkOrderRepositoryPort,
} from "../../ports/out/WorkOrderRepositoryPort.out-port.js";
import { WorkOrderRepositoryAdapter } from "../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js";
import { ExecuteAuthorizedForgeActionUseCase } from "../ExecuteAuthorizedForgeActionUseCase.use-case.js";

const HEAD = "1111111111111111111111111111111111111111";
const CONFLICT = {
  outcome: "refused",
  reason: "work-order-save-conflict",
  forgeAmbiguous: true,
};

function workOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: "wo-001",
    projectId: "proj-001",
    taskId: "task-001",
    laneId: "lane-auth",
    repository: "github.com/org/repo",
    state: "approved",
    revision: 1,
    baseCommit: "base-000",
    ownedPaths: ["src/"],
    policyRevision: "pol-1",
    prerequisiteWorkOrderIds: [],
    createdAtIso: "2026-10-15T09:00:00Z",
    updatedAtIso: "2026-10-15T10:35:00Z",
    ...overrides,
  };
}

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
    collectedArtifactPaths: ["/tmp/patch.diff"],
    notes: "present",
  },
  createdAtIso: "2026-10-15T10:00:00Z",
  updatedAtIso: "2026-10-15T10:30:00Z",
};

const stale = (revision = 2) =>
  new StaleWorkOrderRevisionError("wo-001", revision, revision);

interface Script {
  /** Answers to the reads after the initial load, in order. */
  readonly reads?: readonly (WorkOrderRecord | null | Error)[];
  /** Errors thrown by successive saves; `undefined` or past the end succeeds. */
  readonly saves?: readonly (Error | undefined)[];
  readonly failAmbiguousAppend?: boolean;
  readonly failLanePlan?: boolean;
  /** Replaces the scripted work-order store. */
  readonly store?: WorkOrderRepositoryPort;
}

function harness(script: Script) {
  const saved: WorkOrderRecord[] = [];
  const entries: ActionJournalEntryRecord[] = [];
  const reads = [workOrder(), ...(script.reads ?? [])];
  let readCount = 0;

  const workOrderRepo: WorkOrderRepositoryPort = {
    async findWorkOrderById() {
      const next = reads[readCount];
      readCount += 1;
      if (next === undefined) throw new Error("unscripted read");
      if (next instanceof Error) throw next;
      return next;
    },
    async saveWorkOrder(record) {
      const failure = script.saves?.[saved.length];
      saved.push(record);
      if (failure !== undefined) throw failure;
    },
    async listWorkOrdersByProject() {
      return [];
    },
  };
  const attemptRepo: AttemptRepositoryPort = {
    async findAttemptById() {
      return attempt;
    },
    async saveAttempt() {},
    async listAttemptsByWorkOrder() {
      return [attempt];
    },
    async listAllAttempts() {
      return [attempt];
    },
  };
  const journal: ExecutionJournalPort = {
    async appendJournalEntry(entry) {
      if (script.failAmbiguousAppend && entry.status === "ambiguous") {
        entries.push(entry);
        throw new Error("journal unavailable");
      }
      entries.push(entry);
    },
    async listJournalEntriesForAttempt() {
      return entries;
    },
    async saveCapacityReservation() {},
    async listActiveReservations() {
      return [];
    },
    async releaseCapacityReservation() {
      return false;
    },
    async reserveCapacityAtomically(request) {
      return {
        outcome: "reserved" as const,
        reservation: { ...request.record!, slotIndex: 0 },
      };
    },
  };
  const records = new Map<string, MergeRecordRecord>();
  const mergeRecordRepo: MergeRecordRepositoryPort = {
    async saveMergeRecord(record) {
      const decision = decideMergeRecord(null, record);
      if (!decision.success) return { outcome: "refused", code: "invalid" };
      records.set(record.repository, decision.record);
      return { outcome: "created", record: decision.record };
    },
    async findMergeRecord() {
      return null;
    },
    async listMergeRecords() {
      return [...records.values()];
    },
  };
  const authorizationPort: ActionAuthorizationPort = {
    async resolveActionAuthorization() {
      return { outcome: "granted", authorizationGrantId: "grant-001" };
    },
    async consumeActionAuthorization(request) {
      return { outcome: "consumed", actionId: request.actionId };
    },
  };
  const forgePort: ForgeActionPort = {
    isConfigured: () => true,
    boundRepository: () => ({ owner: "org", repo: "repo" }),
    async performForgeAction(request) {
      return { outcome: "executed", headSha: request.expectedHeadSha };
    },
  };
  const failingLanePlanRepo = {
    async findPullRequestLink() {
      return null;
    },
    async listPullRequestLinks() {
      return [];
    },
    async savePullRequestLink() {
      throw new Error("lane plan unavailable");
    },
  } as unknown as LanePlanRepositoryPort;

  const useCase = new ExecuteAuthorizedForgeActionUseCase({
    attemptRepo,
    attemptOwnerDecisionPort: {
      async readAttemptOwnerDecisionReferences() {
        return { outcome: "recorded", ownerDecisionReferences: [] };
      },
    },
    workOrderRepo: script.store ?? workOrderRepo,
    journal,
    authorizationPort,
    forgePort,
    acceptedReceiptByHead: { [HEAD]: "receipt-001" },
    acceptanceEvidencePort: {
      async readAcceptance() {
        return {
          outcome: "found",
          assessment: {
            candidateHeadSha: HEAD,
            policyRevision: "pol-1",
            state: "accepted",
            acceptanceReceiptId: "receipt-001",
          },
        };
      },
    },
    mergeRecordRepo,
    forgeRead: {
      async readPullRequest() {
        return {
          outcome: "found",
          pullRequest: {
            number: 7,
            state: "open",
            mergeState: "clean",
            headSha: HEAD,
            headRef: "feat/lane-auth",
            isCrossRepository: false,
            headRepositoryOwner: "org",
            baseRef: "main",
            mergedAtIso: null,
            closedAtIso: null,
            mergeCommitSha: null,
          },
        };
      },
    },
    ...(script.failLanePlan ? { lanePlanRepo: failingLanePlanRepo } : {}),
  });

  return {
    saved,
    entries,
    readCount: () => readCount,
    run: () =>
      useCase.executeAuthorizedForgeAction({
        actionId: "act-1",
        attemptId: "att-001",
        workOrderId: "wo-001",
        kind: "merge-pr",
        pullRequestNumber: 7,
        expectedHeadSha: HEAD,
        authorizationGrantId: "grant-001",
      }),
  };
}

const ambiguousDetails = (entries: readonly ActionJournalEntryRecord[]) =>
  entries.filter((e) => e.status === "ambiguous").map((e) => e.detail);

describe("ExecuteAuthorizedForgeActionUseCase markMerged", () => {
  it("ExecuteAuthorizedForgeActionUseCase markMerged rethrows non-stale storage errors", async () => {
    const failure = new Error("disk full");
    const h = harness({ saves: [failure] });

    await expect(h.run()).rejects.toBe(failure);
    expect(h.saved).toHaveLength(1);
    expect(h.readCount()).toBe(1);
  });

  it("ExecuteAuthorizedForgeActionUseCase markMerged rethrows original error when findWorkOrderById throws", async () => {
    const failure = stale();
    const h = harness({ saves: [failure], reads: [new Error("unreadable")] });

    await expect(h.run()).rejects.toBe(failure);
    expect(h.saved).toHaveLength(1);
  });

  it("ExecuteAuthorizedForgeActionUseCase markMerged rethrows when re-read returns null", async () => {
    const failure = stale();
    const h = harness({ saves: [failure], reads: [null] });

    await expect(h.run()).rejects.toBe(failure);
    expect(h.saved).toHaveLength(1);
  });

  it("ExecuteAuthorizedForgeActionUseCase markMerged succeeds cleanly when concurrent writer already recorded merged", async () => {
    const h = harness({
      saves: [stale()],
      reads: [workOrder({ state: "merged", revision: 2 })],
    });

    await expect(h.run()).resolves.toEqual({ outcome: "executed", headSha: HEAD });
    expect(h.saved).toHaveLength(1);
    expect(ambiguousDetails(h.entries)).toEqual([]);
  });

  it("ExecuteAuthorizedForgeActionUseCase markMerged journals and returns work-order-save-conflict when work order is stopped", async () => {
    const h = harness({
      saves: [stale()],
      reads: [workOrder({ state: "stopped", revision: 2 })],
      failLanePlan: true,
    });

    await expect(h.run()).resolves.toEqual(CONFLICT);
    expect(h.saved).toHaveLength(1);
    expect(ambiguousDetails(h.entries)).toEqual(["work-order-save-conflict"]);
  });

  it("ExecuteAuthorizedForgeActionUseCase markMerged retries on stale revision and records merged", async () => {
    const h = harness({
      saves: [stale()],
      reads: [workOrder({ revision: 5, ownedPaths: ["lib/"] })],
    });

    await expect(h.run()).resolves.toEqual({ outcome: "executed", headSha: HEAD });
    expect(h.saved).toHaveLength(2);
    expect(h.saved[1]).toMatchObject({
      state: "merged",
      revision: 6,
      ownedPaths: ["lib/"],
    });
  });

  it("ExecuteAuthorizedForgeActionUseCase markMerged returns work-order-save-conflict after 2 retries (3 saveWorkOrder calls)", async () => {
    const h = harness({
      saves: [stale(2), stale(3), stale(4)],
      reads: [
        workOrder({ revision: 2 }),
        workOrder({ revision: 3 }),
        workOrder({ revision: 4 }),
      ],
      failAmbiguousAppend: true,
      failLanePlan: true,
    });

    await expect(h.run()).resolves.toEqual(CONFLICT);
    expect(h.saved.map((r) => r.revision)).toEqual([2, 3, 4]);
    expect(h.readCount()).toBe(4);
    expect(ambiguousDetails(h.entries)).toEqual(["work-order-save-conflict"]);
  });

  it("records merged over a concurrent save made through the work-order repository adapter", async () => {
    const adapter = new WorkOrderRepositoryAdapter();
    await adapter.saveWorkOrder(workOrder());
    let initialLoad = true;
    const h = harness({
      store: {
        async findWorkOrderById(id) {
          const found = await adapter.findWorkOrderById(id);
          if (initialLoad) {
            initialLoad = false;
            // Another writer saves after the use case has loaded the record.
            await adapter.saveWorkOrder(workOrder({ revision: 2 }));
          }
          return found;
        },
        saveWorkOrder: (record) => adapter.saveWorkOrder(record),
        listWorkOrdersByProject: (id) => adapter.listWorkOrdersByProject(id),
      },
    });

    await expect(h.run()).resolves.toEqual({ outcome: "executed", headSha: HEAD });
    await expect(adapter.findWorkOrderById("wo-001")).resolves.toMatchObject({
      state: "merged",
      revision: 3,
    });
  });

  it.each([
    ["is merged", workOrder({ state: "merged", revision: 5 }), "executed"],
    ["cannot be read", new Error("unreadable"), "refused"],
  ])(
    "answers from the read after the last retry when the record %s",
    async (_name, lastRead, outcome) => {
      const h = harness({
        saves: [stale(2), stale(3), stale(4)],
        reads: [
          workOrder({ revision: 2 }),
          workOrder({ revision: 3 }),
          lastRead,
        ],
      });

      expect((await h.run()).outcome).toBe(outcome);
      expect(h.saved).toHaveLength(3);
    },
  );
});
