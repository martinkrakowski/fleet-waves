// The CLI composition binds the read-only attempt diff facts read into the
// acceptance assessment: a zero-finding review pass is judged against the diff,
// and a diff that cannot be read blocks it (never an empty diff).
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EvidenceAssessmentRecord } from '@fleet/evidence-and-acceptance';
import { AttemptDiffFactsAdapter, type AttemptRecord } from '@fleet/work-execution';
import { assessmentIdForAttempt, createFleetCliRuntime } from '../composition.js';

/**
 * A collected attempt whose frozen brief named the given one-way doors, so
 * acceptance resolves exactly those door references.
 */
function collectedAttempt(
  attemptId: string,
  headSha: string,
  ownerDecisionReferences: readonly string[] = [],
): AttemptRecord {
  return {
    id: attemptId,
    workOrderId: `wo-${attemptId}`,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    state: 'collected',
    outcome: 'done',
    baseCommit: 'base-sha',
    worktreePath: '/tmp/worktree',
    briefDigest: 'digest-1',
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: {
      headCommit: headSha,
      commitsSinceBase: [headSha],
      collectedArtifactPaths: [],
      notes: 'present',
    },
    ownerDecisionReferences: [...ownerDecisionReferences],
    createdAtIso: '2026-10-15T09:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };
}

/**
 * A pending evidence assessment with the given head, a completed typecheck
 * verification receipt, and optionally a passing independent review.
 */
function pendingAssessment(
  attemptId: string,
  headSha: string,
  options: { withReview?: boolean } = {},
): EvidenceAssessmentRecord {
  const id = assessmentIdForAttempt(attemptId);
  const withReview = options.withReview !== false;
  return {
    id,
    projectId: 'project-1',
    attemptId,
    candidateHeadSha: headSha,
    policyRevision: 'policy-v1',
    implementerModel: 'openrouter/openai/gpt-4o',
    state: 'pending',
    revision: 1,
    requiredChecks: ['typecheck'],
    verificationReceipts: [
      {
        id: `vr-${attemptId}`,
        assessmentId: id,
        projectId: 'project-1',
        attemptId,
        candidateHeadSha: headSha,
        hostId: 'host-1',
        procedureName: 'typecheck',
        result: 'pass',
        exitCode: 0,
        evidenceRef: `seed@${headSha}`,
        policyRevision: 'policy-v1',
        completedAtIso: '2026-10-15T08:00:00.000Z',
      },
    ],
    reviewReceipts: withReview
      ? [
          {
            id: `rr-${attemptId}`,
            assessmentId: id,
            projectId: 'project-1',
            attemptId,
            candidateHeadSha: headSha,
            reviewerModel: 'openrouter/anthropic/claude-3.5-sonnet',
            implementerModel: 'openrouter/openai/gpt-4o',
            readOnlyVerified: true,
            result: 'pass',
            findings: [],
            evidenceRef: `review-seed@${headSha}`,
            policyRevision: 'policy-v1',
            completedAtIso: '2026-10-15T09:00:00.000Z',
          },
        ]
      : [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };
}


describe('Fleet CLI attempt diff facts binding', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-cli-diff-facts-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  async function assess(attemptId: string, headSha: string, withMinor: boolean) {
    const runtime = createFleetCliRuntime({ stateDir: tempDir });
    const pending = pendingAssessment(attemptId, headSha);
    const record: EvidenceAssessmentRecord = withMinor
      ? {
          ...pending,
          reviewReceipts: pending.reviewReceipts.map((receipt) => ({
            ...receipt,
            findings: [
              {
                findingId: `${receipt.id}:f-1`,
                severity: 'nit',
                summary: 'a small remark',
                filePath: 'docs/a.md',
                line: 1,
                state: 'unresolved',
                dispositionReason: null,
                dispositionEvidenceRef: null,
              },
            ],
          })),
        }
      : pending;
    await runtime.evidence.evidenceAssessmentRepository.saveAssessment(record);
    await runtime.execution.attemptRepository.saveAttempt(collectedAttempt(attemptId, headSha));
    return runtime.execution.acceptanceAssessment.assessHeadAcceptance({
      attemptId,
      workOrderId: `wo-${attemptId}`,
      candidateHeadSha: headSha,
      policyRevision: 'policy-v1',
    });
  }

  it('blocks a zero-finding review pass whose diff cannot be read', async () => {
    const result = await assess('attempt-zero', 'head-sha-zero', false);
    expect(result.outcome).toBe('rejected');
  });

  it('does not read the diff for a review that carries a finding', async () => {
    const spy = vi.spyOn(AttemptDiffFactsAdapter.prototype, 'readAttemptDiffFacts');
    try {
      const result = await assess('attempt-nit', 'head-sha-nit', true);
      expect(result.outcome).not.toBe('rejected');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('accepts a zero-finding pass whose diff is small and readable from the project clone', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
        cwd,
        encoding: 'utf8',
      }).trim();
    const clone = path.join(tempDir, 'clone');
    await fs.mkdir(clone);
    git(clone, 'init', '-q', '-b', 'main');
    await fs.writeFile(path.join(clone, 'README.md'), 'base\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'base');
    const base = git(clone, 'rev-parse', 'HEAD');
    await fs.mkdir(path.join(clone, 'docs'));
    await fs.writeFile(path.join(clone, 'docs', 'a.md'), 'x\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'head');
    const head = git(clone, 'rev-parse', 'HEAD');
    const worktreeRoot = path.join(tempDir, 'worktrees');

    const runtime = createFleetCliRuntime({ stateDir: path.join(tempDir, 'state') });
    await runtime.coordination.projectProfileRepository.saveProfile({
      projectId: 'project-1',
      displayName: 'Project',
      repository: 'https://github.com/example/repo',
      designatedDispatcherHost: 'here',
      policyRevision: 'policy-v1',
      maxConcurrentLanes: 1,
      runnerCapabilities: {},
      revision: 0,
      updatedAtIso: '2026-10-31T00:00:00Z',
      status: 'active',
      defaultBranch: null,
      clones: { here: { path: clone, worktreeRoot } },
      gateProcedures: [],
      defaultAllowedPathPrefixes: [],
      lastProbe: null,
    });
    await runtime.evidence.evidenceAssessmentRepository.saveAssessment(pendingAssessment('attempt-ok', head));
    await runtime.execution.attemptRepository.saveAttempt({
      ...collectedAttempt('attempt-ok', head),
      baseCommit: base,
      worktreePath: path.join(worktreeRoot, 'attempt-ok'),
    });
    const result = await runtime.execution.acceptanceAssessment.assessHeadAcceptance({
      attemptId: 'attempt-ok',
      workOrderId: 'wo-attempt-ok',
      candidateHeadSha: head,
      policyRevision: 'policy-v1',
    });
    expect(result.outcome).toBe('accepted');
  });
});
