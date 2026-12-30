import { afterEach, describe, expect, it, vi } from "vitest";

import type { AttemptArtifactAdapterOptions, AttemptRecord } from "@fleet/work-execution";

const built = vi.hoisted(() => [] as unknown[]);

vi.mock("@fleet/work-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fleet/work-execution")>();
  class Recorded extends actual.AttemptArtifactAdapter {
    constructor(...args: ConstructorParameters<typeof actual.AttemptArtifactAdapter>) {
      super(...args);
      built.push(args[0]);
    }
  }
  return { ...actual, AttemptArtifactAdapter: Recorded };
});

import { AttemptRepositoryAdapter, WorkOrderRepositoryAdapter } from "@fleet/work-execution";

import { createConfiguredWorkComposition } from "../work/composition";

afterEach(() => vi.restoreAllMocks());

describe("the artifact reads of the API composition", () => {
  it("get the attempt records and the clone that the project profile names for the recorded host", async () => {
    const attempt = { id: "att-1", workOrderId: "wo-1", runner: { hostName: "lane-host" } } as unknown as AttemptRecord;
    const byFolder = vi.spyOn(AttemptRepositoryAdapter.prototype, "listAttemptsByWorktreePath").mockResolvedValue([attempt]);
    vi.spyOn(WorkOrderRepositoryAdapter.prototype, "findWorkOrderById").mockResolvedValue({ projectId: "p-1" } as never);
    const inspect = vi.fn(async () => ({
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
    }));
    createConfiguredWorkComposition(undefined, { projectProfile: { inspect } } as never);
    expect(built).toHaveLength(1);
    const source = (built[0] as AttemptArtifactAdapterOptions).receivedCommits!;
    expect(await source.listAttemptsByWorktreePath("/srv/lanes/one")).toEqual([attempt]);
    expect(byFolder).toHaveBeenCalledWith("/srv/lanes/one");
    expect(await source.clonePathOf(attempt)).toBe("/srv/clone");
    expect(inspect).toHaveBeenCalledWith({ projectId: "p-1" });
  });
});
