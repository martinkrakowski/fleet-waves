import { afterEach, describe, expect, it, vi } from "vitest";

import type { AttemptArtifactAdapterOptions, AttemptRecord, LaneClonePathOf, WorkspaceAdapterOptions } from "@fleet/work-execution";

const built = vi.hoisted(() => [] as unknown[]);
const locators = vi.hoisted(() => [] as unknown[]);
const workspaces = vi.hoisted(() => [] as unknown[]);

vi.mock("@fleet/work-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fleet/work-execution")>();
  class Recorded extends actual.AttemptArtifactAdapter {
    constructor(...args: ConstructorParameters<typeof actual.AttemptArtifactAdapter>) {
      super(...args);
      built.push(args[0]);
    }
  }
  class RecordedLocator extends actual.AttemptReviewLocator {
    constructor(...args: ConstructorParameters<typeof actual.AttemptReviewLocator>) {
      super(...args);
      locators.push(args[0]);
    }
  }
  class RecordedWorkspace extends actual.WorkspaceAdapter {
    constructor(...args: ConstructorParameters<typeof actual.WorkspaceAdapter>) {
      super(...args);
      workspaces.push(args[0]);
    }
  }
  return { ...actual, AttemptArtifactAdapter: Recorded, AttemptReviewLocator: RecordedLocator, WorkspaceAdapter: RecordedWorkspace };
});

import type { FleetInstallation } from "@fleet/installation";
import { InspectProjectProfileUseCase } from "@fleet/operator-coordination";
import { AttemptRepositoryAdapter, WorkOrderRepositoryAdapter } from "@fleet/work-execution";

import { configureFleetApiRuntime } from "../runtime";
import { createConfiguredWorkComposition } from "../work/composition";

afterEach(() => {
  configureFleetApiRuntime(null);
  vi.restoreAllMocks();
  built.length = 0;
  locators.length = 0;
  workspaces.length = 0;
});

const attempt = { id: "att-1", workOrderId: "wo-1", runner: { hostName: "lane-host" } } as unknown as AttemptRecord;
const found = {
  outcome: "found",
  profile: {
    projectId: "p-1",
    repository: "https://example.invalid/project.git",
    defaultBranch: "main",
    status: "active",
    gateProcedures: [],
    revision: 0,
    clones: { "lane-host": { path: "/srv/clone", worktreeRoot: "/srv/lanes" } },
  },
};
const INSTALLATION: FleetInstallation = {
  schemaVersion: 2,
  hosts: {
    "lane-host": {
      transport: "local",
      worktreeRoot: "/srv/lanes",
      tmpDir: "/srv/lanes/.tmp",
      roles: ["orchestrator", "lane-runner", "verifier"],
      runner: {
        kind: "opencode",
        port: 46000,
        capabilities: {
          networkEgressRestricted: false, cpuAndMemoryLimited: false, processTreeTermination: false, filesystemScope: "inherited-directory",
        },
        maxLanes: 1,
      },
    },
  },
  tools: ["opencode"],
  seats: [
    { id: "implementer", tool: "opencode", model: "example-provider/one", agent: "example-agent", roles: ["implementer"], costClass: "plan-quota" },
    { id: "reviewer", tool: "opencode", model: "example-provider/two", agent: "example-agent", roles: ["reviewer"], costClass: "paid" },
  ],
  chains: { implementer: [{ seatId: "implementer" }], reviewer: [{ seatId: "reviewer" }] },
  shelf: { provider: "local" },
  forge: { mode: "none" },
};

describe("the review locator of the API runtime", () => {
  it("gets the clone that the project profile names for the recorded host", async () => {
    const order = vi.spyOn(WorkOrderRepositoryAdapter.prototype, "findWorkOrderById").mockResolvedValue({ projectId: "p-1" } as never);
    const inspect = vi.spyOn(InspectProjectProfileUseCase.prototype, "execute").mockResolvedValue(found as never);
    configureFleetApiRuntime({ installation: INSTALLATION, env: {} });
    const [first] = locators as Array<{ readonly clonePathOf?: LaneClonePathOf }>;
    expect(await first!.clonePathOf!(attempt)).toBe("/srv/clone");
    expect(order).toHaveBeenCalledWith("wo-1");
    expect(inspect).toHaveBeenCalledWith({ projectId: "p-1" });
    expect(await first!.clonePathOf!({ ...attempt, runner: { hostName: "other" } } as never)).toBeNull();
  });
});

describe("the artifact reads of the API composition", () => {
  it("get the attempt records and the clone that the project profile names for the recorded host", async () => {
    const byFolder = vi.spyOn(AttemptRepositoryAdapter.prototype, "listAttemptsByWorktreePath").mockResolvedValue([attempt]);
    vi.spyOn(WorkOrderRepositoryAdapter.prototype, "findWorkOrderById").mockResolvedValue({ projectId: "p-1" } as never);
    const inspect = vi.fn(async () => found);
    createConfiguredWorkComposition(undefined, { projectProfile: { inspect } } as never);
    expect(built).toHaveLength(1);
    const source = (built[0] as AttemptArtifactAdapterOptions).receivedCommits!;
    expect(await source.listAttemptsByWorktreePath("/srv/lanes/one")).toEqual([attempt]);
    expect(byFolder).toHaveBeenCalledWith("/srv/lanes/one");
    expect(await source.clonePathOf(attempt)).toBe("/srv/clone");
    expect(inspect).toHaveBeenCalledWith({ projectId: "p-1" });
  });
});

describe("the workspace of the API composition", () => {
  it("gets the attempt records, which say what a lane folder is", async () => {
    vi.spyOn(AttemptRepositoryAdapter.prototype, "listAttemptsByWorktreePath").mockResolvedValue([attempt]);
    createConfiguredWorkComposition(undefined, {} as never);
    expect(workspaces).toHaveLength(1);
    expect(await (workspaces[0] as WorkspaceAdapterOptions).laneRecords!.listAttemptsByWorktreePath("/srv/lanes/one")).toEqual([attempt]);
  });
});
