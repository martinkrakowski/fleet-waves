// L9 (finding M17): the CLI and the API must address the same acceptance
// assessment for an attempt. The CLI writes under `assessment-<attemptId>`
// (assessmentIdForAttempt); the API's acceptance read and assess delegates
// must resolve that same assessment over the same state dir.
/**
 * Stores an accepted acceptance assessment under the shared prefixed id using
 * the evidence-and-acceptance adapters directly (the CLI's write path), then
 * builds the API runtime over the same temp state dir and proves both the
 * runtime's acceptance read delegate and its assess delegate find the same
 * assessment, not "Assessment not found".
 */

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { assessmentIdForAttempt } from "@fleet/evidence-and-acceptance";
import { ProjectProfileRepositoryAdapter } from "@fleet/operator-coordination";
import type { AcceptanceAssessmentPort } from "@fleet/work-execution";
import type { AcceptanceEvidencePort } from "@fleet/work-execution";

import { createConfiguredEvidenceUseCases } from "../evidence/composition";
import { configureFleetApiRuntime } from "../runtime";
import { workComposition } from "../work/composition";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const BASE_COMMIT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ATTEMPT_ID = "a1";
const PROJECT_ID = "proj-cross-root";
const POLICY_REVISION = "policy-1";
const IMPLEMENTER_MODEL = "seat/implementer";
const REVIEWER_MODEL = "openrouter/anthropic/claude-sonnet-4.5";

const createdDirs = new Set<string>();

afterAll(async () => {
  await Promise.all(
    [...createdDirs].map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fleet-assessment-id-cross-root-"));
  createdDirs.add(directory);
  return directory;
}

/** A minimal v2 installation: forge mode none, receipt-only acceptance. */
function makeInstallation() {
  return { schemaVersion: 2, forge: { mode: "none" } } as const;
}

/** The collected attempt whose recorded seat implemented HEAD_SHA. */
function makeAttempt(overrides: { head?: string; base?: string; worktreePath?: string } = {}) {
  const head = overrides.head ?? HEAD_SHA;
  return {
    id: ATTEMPT_ID,
    ownerDecisionReferences: [],
    workOrderId: "wo-1",
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: overrides.worktreePath ?? "/tmp/opencode/lanes/a1",
    baseCommit: overrides.base ?? BASE_COMMIT,
    state: "collected",
    outcome: "done",
    briefDigest: "digest-1",
    briefPackagePath: null,
    sessionId: "session-1",
    completionReceipt: null,
    artifacts: {
      headCommit: head,
      commitsSinceBase: [head],
      collectedArtifactPaths: [],
      notes: "present",
    },
    runner: {
      kind: "opencode",
      remotePort: 4166,
      host: null,
      agent: null,
      model: IMPLEMENTER_MODEL,
      variant: null,
    },
    createdAtIso: "2026-10-15T07:00:00.000Z",
    updatedAtIso: "2026-10-15T07:30:00.000Z",
  };
}

/**
 * Stores an accepted acceptance assessment under the given assessment id using
 * the evidence-and-acceptance adapters directly (the CLI's write path), with
 * no owner-decision doors recorded.
 */
async function storeAcceptedAssessment(
  stateDir: string,
  assessmentId: string,
  recordAttemptId: string = ATTEMPT_ID,
  options: { readonly zeroFindingReview?: boolean; readonly headSha?: string } = {},
) {
  const headSha = options.headSha ?? HEAD_SHA;
  const evidence = createConfiguredEvidenceUseCases(
    { stateDir, installation: makeInstallation() },
    {
      attemptOwnerDecision: {
        readAttemptOwnerDecisionReferences: async () => ({
          outcome: "recorded",
          ownerDecisionReferences: [],
        }),
      },
    },
  );

  const verified = await evidence.requestVerification.execute({
    assessmentId,
    projectId: PROJECT_ID,
    attemptId: recordAttemptId,
    candidateHeadSha: headSha,
    policyRevision: POLICY_REVISION,
    hostId: "host-1",
    implementerModel: IMPLEMENTER_MODEL,
    requiredChecks: ["typecheck"],
  });
  expect(verified.outcome).toBe("completed");

  const verificationReceipt = await evidence.recordVerificationReceipt.execute({
    assessmentId,
    receipt: {
      id: `vr-${assessmentId}-1`,
      assessmentId,
      projectId: PROJECT_ID,
      attemptId: recordAttemptId,
      candidateHeadSha: headSha,
      hostId: "host-1",
      procedureName: "typecheck",
      result: "pass",
      exitCode: 0,
      evidenceRef: `seed@${headSha}`,
      policyRevision: POLICY_REVISION,
      completedAtIso: "2026-10-15T08:00:00.000Z",
    },
  });
  expect(verificationReceipt.outcome).toBe("recorded");

  const reviewReceipt = await evidence.recordReviewReceipt.execute({
    assessmentId,
    receipt: {
      id: `rr-${assessmentId}-1`,
      assessmentId,
      projectId: PROJECT_ID,
      attemptId: recordAttemptId,
      candidateHeadSha: headSha,
      reviewerModel: REVIEWER_MODEL,
      implementerModel: IMPLEMENTER_MODEL,
      readOnlyVerified: true,
      result: "pass",
      // One anchored nit keeps the seeded pass off the zero-finding rule, which
      // needs a readable diff; the zero-finding case is its own test below.
      findings: options.zeroFindingReview === true
        ? []
        : [
            {
              findingId: `rr-${assessmentId}-1:f-1`,
              severity: "nit",
              summary: "a small remark",
              filePath: "docs/a.md",
              line: 1,
              state: "unresolved",
              dispositionReason: null,
              dispositionEvidenceRef: null,
            },
          ],
      evidenceRef: `review-seed@${headSha}`,
      policyRevision: POLICY_REVISION,
      completedAtIso: "2026-10-15T08:05:00.000Z",
    },
  });
  expect(reviewReceipt.outcome).toBe("recorded");

  if (options.zeroFindingReview === true) {
    // Stored but deliberately not assessed: the runtime's assess delegate is the
    // subject of that test, and nothing reads the return value.
    return undefined as never;
  }
  const stored = await evidence.assessHeadAcceptance.assessHeadAcceptance({
    assessmentId,
    candidateHeadSha: headSha,
    policyRevision: POLICY_REVISION,
  });
  expect(stored.outcome).toBe("accepted");
  expect(stored.outcome === "accepted" && stored.candidateHeadSha).toBe(headSha);
  return stored;
}

/** A relative-path -> contents snapshot of the state dir. */
async function stateDirSnapshot(stateDir: string): Promise<Map<string, string>> {
  const entries = await readdir(stateDir, { recursive: true, withFileTypes: true });
  const snapshot = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const absolute = join(entry.parentPath, entry.name);
    const entryPath = relative(stateDir, absolute);
    snapshot.set(entryPath, await readFile(absolute, "utf8"));
  }
  return snapshot;
}

describe("the API runtime reads the attempt diff facts", () => {
  it("an unreadable diff blocks a zero-finding review pass through the runtime's assess delegate", async () => {
    const stateDir = await makeTempDir();
    const assessmentId = assessmentIdForAttempt(ATTEMPT_ID);
    await storeAcceptedAssessment(stateDir, assessmentId, ATTEMPT_ID, { zeroFindingReview: true });
    await writeFile(join(stateDir, "attempts.json"), `${JSON.stringify([makeAttempt()], null, 2)}\n`, "utf8");

    configureFleetApiRuntime({ stateDir, installation: makeInstallation() });
    try {
      const work = workComposition();
      const acceptancePort = (work.requestAttemptAcceptance as unknown as {
        deps: { acceptancePort: AcceptanceAssessmentPort };
      }).deps.acceptancePort;
      const assessed = await acceptancePort.assessHeadAcceptance({
        attemptId: ATTEMPT_ID,
        workOrderId: "wo-1",
        candidateHeadSha: HEAD_SHA,
        policyRevision: POLICY_REVISION,
      });
      // No project clone is declared, so the diff is unreadable: never accepted.
      expect(assessed.outcome).toBe("rejected");
      expect(JSON.stringify(assessed)).toContain(
        "the candidate diff could not be read, so a review pass with no findings cannot be accepted",
      );
    } finally {
      configureFleetApiRuntime(null);
    }
  });

  it("a zero-finding pass with a readable small diff is accepted through the runtime (the adapter is bound and consulted)", async () => {
    const stateDir = await makeTempDir();
    const root = await makeTempDir();
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    const clone = join(root, "clone");
    await mkdir(clone);
    git(clone, "init", "-q", "-b", "main");
    await writeFile(join(clone, "README.md"), "base\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "base");
    const base = git(clone, "rev-parse", "HEAD");
    await mkdir(join(clone, "docs"));
    await writeFile(join(clone, "docs", "a.md"), "x\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "head");
    const head = git(clone, "rev-parse", "HEAD");
    const worktreeRoot = join(root, "worktrees");
    await new ProjectProfileRepositoryAdapter({ stateDir }).saveProfile({
      projectId: PROJECT_ID,
      displayName: "Project",
      repository: "https://github.com/example/repo",
      designatedDispatcherHost: "here",
      policyRevision: POLICY_REVISION,
      maxConcurrentLanes: 1,
      runnerCapabilities: {},
      revision: 0,
      updatedAtIso: "2026-10-31T00:00:00Z",
      status: "active",
      defaultBranch: null,
      clones: { here: { path: clone, worktreeRoot } },
      gateProcedures: [],
      defaultAllowedPathPrefixes: [],
      lastProbe: null,
    });
    const assessmentId = assessmentIdForAttempt(ATTEMPT_ID);
    await storeAcceptedAssessment(stateDir, assessmentId, ATTEMPT_ID, { zeroFindingReview: true, headSha: head });
    // The worktree path does not exist: the diff is read from the clone.
    await writeFile(
      join(stateDir, "attempts.json"),
      `${JSON.stringify([makeAttempt({ head, base, worktreePath: join(worktreeRoot, "a1") })], null, 2)}\n`,
      "utf8",
    );

    configureFleetApiRuntime({ stateDir, installation: makeInstallation() });
    try {
      const work = workComposition();
      const acceptancePort = (work.requestAttemptAcceptance as unknown as {
        deps: { acceptancePort: AcceptanceAssessmentPort };
      }).deps.acceptancePort;
      const assessed = await acceptancePort.assessHeadAcceptance({
        attemptId: ATTEMPT_ID,
        workOrderId: "wo-1",
        candidateHeadSha: head,
        policyRevision: POLICY_REVISION,
      });
      // Accepted only if the runtime bound the adapter and it read the clone.
      expect(assessed.outcome).toBe("accepted");
    } finally {
      configureFleetApiRuntime(null);
    }
  });
});

describe("assessment id cross-root (L9 M17)", () => {
  it("assessmentIdForAttempt prefixes the attempt id", () => {
    expect(assessmentIdForAttempt("a1")).toBe("assessment-a1");
  });

  it("the API runtime's acceptance read and assess delegates find a CLI-written assessment", async () => {
    const stateDir = await makeTempDir();
    const assessmentId = assessmentIdForAttempt(ATTEMPT_ID);

    // --- store the acceptance assessment as the CLI does ---
    // The evidence-and-acceptance adapters are used directly (the api package
    // cannot import the CLI); the owner-decision delegate records no doors so
    // the assessment can be carried all the way to acceptance.
    const stored = await storeAcceptedAssessment(stateDir, assessmentId);

    // The attempt exists in the work context so the runtime's owner-decision
    // door check can see its (empty) frozen doors.
    await writeFile(join(stateDir, "attempts.json"), `${JSON.stringify([makeAttempt()], null, 2)}\n`, "utf8");

    // --- the API runtime over the same state dir ---
    configureFleetApiRuntime({ stateDir });
    try {
      const work = workComposition();

      // The API's acceptance read delegate (the merge gate's read).
      const acceptanceEvidencePort = (work.executeAuthorizedForgeAction as unknown as {
        deps: { acceptanceEvidencePort: AcceptanceEvidencePort };
      }).deps.acceptanceEvidencePort;
      const read = await acceptanceEvidencePort.readAcceptance({
        attemptId: ATTEMPT_ID,
        candidateHeadSha: HEAD_SHA,
      });
      expect(read.outcome).toBe("found");
      if (read.outcome === "found") {
        expect(read.assessment.candidateHeadSha).toBe(HEAD_SHA);
        expect(read.assessment.policyRevision).toBe(POLICY_REVISION);
        expect(read.assessment.state).toBe("accepted");
        expect(read.assessment.acceptanceReceiptId).toBe(
          stored.outcome === "accepted" ? stored.receiptId : null,
        );
      }

      // The API's acceptance assess delegate (the acceptance station's assess).
      const acceptancePort = (work.requestAttemptAcceptance as unknown as {
        deps: { acceptancePort: AcceptanceAssessmentPort };
      }).deps.acceptancePort;
      const assessed = await acceptancePort.assessHeadAcceptance({
        attemptId: ATTEMPT_ID,
        workOrderId: "wo-1",
        candidateHeadSha: HEAD_SHA,
        policyRevision: POLICY_REVISION,
      });
      expect(assessed.outcome).toBe("accepted");
      if (assessed.outcome === "accepted") {
        expect(assessed.assessedHeadSha).toBe(HEAD_SHA);
        expect(assessed.receiptId).toBe(stored.outcome === "accepted" ? stored.receiptId : "");
      }
    } finally {
      configureFleetApiRuntime(null);
    }
  });

  it("a bare-id-only assessment is read but not assessable or written by the assess path", async () => {
    const stateDir = await makeTempDir();

    // The assessment exists ONLY under the bare attempt id (pre-L9 state).
    await storeAcceptedAssessment(stateDir, ATTEMPT_ID);

    // The attempt exists in the work context so the runtime's owner-decision
    // door check can see its (empty) frozen doors.
    await writeFile(join(stateDir, "attempts.json"), `${JSON.stringify([makeAttempt()], null, 2)}\n`, "utf8");

    configureFleetApiRuntime({ stateDir });
    try {
      const work = workComposition();

      const acceptanceEvidencePort = (work.executeAuthorizedForgeAction as unknown as {
        deps: { acceptanceEvidencePort: AcceptanceEvidencePort };
      }).deps.acceptanceEvidencePort;
      // The READ path keeps the legacy bare-id fallback, so it finds it.
      const read = await acceptanceEvidencePort.readAcceptance({
        attemptId: ATTEMPT_ID,
        candidateHeadSha: HEAD_SHA,
      });
      expect(read.outcome).toBe("found");
      if (read.outcome === "found") {
        expect(read.assessment.state).toBe("accepted");
      }

      // The assess path is a write path: no bare-id fallback.
      const acceptancePort = (work.requestAttemptAcceptance as unknown as {
        deps: { acceptancePort: AcceptanceAssessmentPort };
      }).deps.acceptancePort;

      const before = await stateDirSnapshot(stateDir);
      const assessed = await acceptancePort.assessHeadAcceptance({
        attemptId: ATTEMPT_ID,
        workOrderId: "wo-1",
        candidateHeadSha: HEAD_SHA,
        policyRevision: POLICY_REVISION,
      });
      expect(assessed.outcome).toBe("unknown");
      if (assessed.outcome === "unknown") {
        expect(assessed.reason).toBe("Assessment not found");
      }
      // Nothing was written under the bare id (nor anywhere else).
      const after = await stateDirSnapshot(stateDir);
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
      for (const [name, content] of before) {
        expect(after.get(name)).toBe(content);
      }
    } finally {
      configureFleetApiRuntime(null);
    }
  });

  it("a record stored under the bare id but naming another attempt is read as not-found", async () => {
    const stateDir = await makeTempDir();

    // The record lives under the bare attempt id (legacy state) but its
    // attemptId field names a DIFFERENT attempt: it is that attempt's
    // evidence, so this attempt's read must report not-found.
    await storeAcceptedAssessment(stateDir, ATTEMPT_ID, "another-attempt");

    await writeFile(join(stateDir, "attempts.json"), `${JSON.stringify([makeAttempt()], null, 2)}\n`, "utf8");

    configureFleetApiRuntime({ stateDir });
    try {
      const work = workComposition();

      const acceptanceEvidencePort = (work.executeAuthorizedForgeAction as unknown as {
        deps: { acceptanceEvidencePort: AcceptanceEvidencePort };
      }).deps.acceptanceEvidencePort;
      const read = await acceptanceEvidencePort.readAcceptance({
        attemptId: ATTEMPT_ID,
        candidateHeadSha: HEAD_SHA,
      });
      expect(read.outcome).toBe("not-found");
    } finally {
      configureFleetApiRuntime(null);
    }
  });
});
