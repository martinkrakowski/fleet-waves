/**
 * Local copy of the read-only work-order / brief wire shapes, from
 * `packages/work-execution/src/domain/execution-records.ts` (`WorkOrderRecord`
 * and `AttemptRecord`). `apps/web` may not import `@fleet/work-execution`;
 * this file is the only place these shapes live in the web app. Every field is
 * readonly, and every host, transport, port and path field is deliberately not
 * carried (`briefPackagePath`, `worktreePath`, runner hosts).
 */

export type WorkOrderBriefRisk = "standard" | "high";

export interface WorkOrderBriefItem {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly laneId: string;
  readonly state: string;
  readonly revision: number;
  readonly baseCommit: string;
  /** Optional only for records stored before CB1; absent reads as `main`. */
  readonly baseBranch?: string;
  readonly policyRevision: string;
  /** Optional only for records stored before AM2; absent reads as `high`. */
  readonly risk?: WorkOrderBriefRisk;
  readonly ownedPaths: readonly string[];
  readonly prerequisiteWorkOrderIds: readonly string[];
  readonly pullRequestTitle?: string;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface AttemptBriefSummary {
  readonly id: string;
  readonly workOrderId: string;
  readonly kind: "initial" | "fix";
  readonly fixNumber: number;
  readonly state: string;
  readonly outcome: string | null;
  readonly baseCommit: string;
  /** `null` when no frozen brief digest is recorded; it is never invented. */
  readonly briefDigest: string | null;
  /** `null` when the field was not recorded on this attempt (unknown). */
  readonly ownerDecisionReferences: readonly string[] | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface WorkOrderBriefEntry {
  readonly workOrder: WorkOrderBriefItem;
  readonly latestAttempt: AttemptBriefSummary | null;
  readonly briefMarkdown: string | null;
}

export interface WorkOrderBriefList {
  readonly entries: readonly WorkOrderBriefEntry[];
}
