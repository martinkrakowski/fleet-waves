import type { WorkOrderBriefList } from "./brief-wire";

export {
  type WorkOrderFixture,
  type ProposalFixture,
  type FrozenPackageFixture,
  type BriefFixture,
  BRIEF_FIXTURE as FIXTURE,
} from "../../fixtures/station-fixture";

/**
 * Test-only wire fixture for the strict envelope mapper
 * (`map-brief.test.ts`), citing
 * `docs/planning/2026-10-27_web-ui-interactivity-plan.md`. It is never
 * rendered by the page: the page reads `loadBriefData`, which is
 * not-configured until W6-w wires `GET /v1/work-orders`.
 */
export const WORK_ORDER_BRIEF_LIST_FIXTURE: WorkOrderBriefList = {
  entries: [
    {
      workOrder: {
        id: "wo-0144",
        projectId: "proj-fleet",
        taskId: "task-144",
        laneId: "lane-3",
        state: "ready",
        revision: 2,
        baseCommit: "0f4c1aa2",
        baseBranch: "main",
        policyRevision: "pol-7",
        risk: "standard",
        ownedPaths: ["apps/web/src/app/brief"],
        prerequisiteWorkOrderIds: [],
        pullRequestTitle: "Brief v2",
        createdAtIso: "2026-10-27T09:00:00.000Z",
        updatedAtIso: "2026-10-27T10:00:00.000Z",
      },
      latestAttempt: {
        id: "at-0301",
        workOrderId: "wo-0144",
        kind: "initial",
        fixNumber: 0,
        state: "completed",
        outcome: "completed",
        baseCommit: "0f4c1aa2",
        briefDigest: "digest-of-the-frozen-brief",
        ownerDecisionReferences: ["dec-19"],
        createdAtIso: "2026-10-27T09:30:00.000Z",
        updatedAtIso: "2026-10-27T09:59:00.000Z",
      },
      briefMarkdown: "# wo-0144 · lane-3\n\nThe sample brief body.\n",
    },
    {
      workOrder: {
        id: "wo-0145",
        projectId: "proj-fleet",
        taskId: "task-145",
        laneId: "lane-4",
        state: "planned",
        revision: 0,
        baseCommit: "1ab2c3d4",
        policyRevision: "pol-7",
        ownedPaths: ["packages/work-execution/src"],
        prerequisiteWorkOrderIds: ["wo-0144"],
        createdAtIso: "2026-10-27T09:05:00.000Z",
        updatedAtIso: "2026-10-27T09:05:00.000Z",
      },
      latestAttempt: null,
      briefMarkdown: null,
    },
  ],
};
