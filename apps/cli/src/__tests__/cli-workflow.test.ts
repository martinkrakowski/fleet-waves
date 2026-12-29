/**
 * End-to-end CLI workflow tests across all four bounded contexts.
 *
 * The suite drives `runCli` against a single composed runtime with a real
 * stateDir, real git worktrees and the real subprocess adapters. The two
 * reviewed subprocess boundaries (`ocm-run` and `gh`) are exercised through
 * stub scripts placed on PATH, so dispatch, reconciliation, collection and the
 * forge action run through the genuine adapter plumbing without touching live
 * hosts or credentials.
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  assessmentIdForAttempt,
  createFleetCliRuntime,
  type FleetCliRuntime,
} from '../composition.js';
import {
  composeDaemonRuntimeFromInstallation,
  runCli,
  type CliIo,
} from '../index.js';
import { loadInstallation } from '@fleet/installation';
import type { CoordinationRequestRecord } from '@fleet/operator-coordination';

/** Canonical decision bytes, written out here so the test pins the signed format independently. */
function canonicalDecisionBytes(fields: {
  requestId: string;
  projectId: string;
  actionScope: string;
  expectedHeadSha: string | null;
  decisionRevision: string | null;
  grantId: string | null;
  state: string;
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      requestId: fields.requestId,
      projectId: fields.projectId,
      actionScope: fields.actionScope,
      expectedHeadSha: fields.expectedHeadSha ?? null,
      decisionRevision: fields.decisionRevision ?? null,
      grantId: fields.grantId ?? null,
      state: fields.state,
    }),
    'utf8',
  );
}


const PROJECT_ID = 'proj-cli-1';
const WORK_ORDER_ID = 'wo-1';
const LANE_ID = 'lane-cli-1';
const ATTEMPT_ID = 'attempt-1';
const POLICY_REVISION = 'policy-1';
const SESSION_ID = 'ses_cli_workflow_1';
const RUNNER_PORT = 4166;

/**
 * WB5b2: a merge's pull request is verified on the forge before the grant. This
 * workflow composes no forge, so the use case's reader is a stub that shows
 * the pull request open on the lane's branch at the head (the same deps hook
 * the composition tests use for the receipt map).
 */
function wireOpenPullRequestRead(
  rt: FleetCliRuntime,
  headRef: string,
  headSha: string,
): void {
  const deps = (rt.execution.executeAuthorizedForgeAction as unknown as {
    deps?: { forgeRead?: unknown; forgePort: { boundRepository?: unknown } };
  }).deps;
  if (deps === undefined) {
    throw new Error('the forge use case carries no deps');
  }
  // No installation binds a repository here; the work order's is org/repo.
  deps.forgePort.boundRepository = () => ({ owner: 'org', repo: 'repo' });
  deps.forgeRead = {
    readPullRequest: async (request: { ref: { kind: string; number?: number } }) => ({
      outcome: 'found',
      pullRequest: {
        number: request.ref.number ?? 0,
        state: 'open',
        mergeState: 'clean',
        headSha,
        headRef,
        baseRef: 'main',
        isCrossRepository: false,
        headRepositoryOwner: 'org',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    }),
  };
}

/** One CLI invocation: exit code, raw stdout text and captured stderr. */
interface Invocation {
  readonly code: number;
  readonly text: string;
  readonly stderr: string;
}

function jsonOf<T>(invocation: Invocation): T {
  return JSON.parse(invocation.text) as T;
}

describe('Fleet CLI workflow', { timeout: 60_000 }, () => {
  let runtime: FleetCliRuntime;
  let suiteDir: string;
  let binDir: string;
  let stateDir: string;
  let laneRepoDir: string;
  let briefRepoDir: string;
  let briefFilePath: string;
  let laneHead: string;
  let entryId: string;
  let briefDigest: string;
  let acceptanceReceiptId: string;
  let originalPath: string | undefined;
  let originalOcmRunBin: string | undefined;
  let testOwnerPublicKey: string;
  let testOwnerPrivateKey: KeyObject;
  let originalOcmRemotePort: string | undefined;
  let originalOcmWaitConfirm: string | undefined;
  let originalInstallationFileSetting: string | undefined;

  function signDecisionForWorkflow(fields: {
    requestId: string;
    projectId: string;
    actionScope: string;
    expectedHeadSha: string | null;
    decisionRevision: string | null;
    grantId: string | null;
    state: string;
  }): string {
    return sign(null, canonicalDecisionBytes(fields), testOwnerPrivateKey).toString('base64');
  }

  /**
   * The owner flow for a `project:capabilities` grant through the CLI itself:
   * `capabilities-grant` derives the coordinates, `request-decision` records
   * the request and the owner's key signs the answer. Returns the grant id.
   */
  async function grantWorkflowCapabilities(
    run: (argv: readonly string[]) => Promise<Invocation>,
    decisionsStateDir: string,
    projectId: string,
    runnerCapabilities: Record<string, boolean | string>,
  ): Promise<string> {
    const derived = await run([
      'coordination',
      'capabilities-grant',
      '--json',
      JSON.stringify({ projectId, runnerCapabilities, baseRevision: 'create', policyRevision: POLICY_REVISION }),
    ]);
    expect(derived.code).toBe(0);
    const grant = jsonOf<{ requestId: string; grantId: string; proposalDigest: string; createdAtIso: string }>(derived);
    const requested = await run([
      'coordination',
      'request-decision',
      '--json',
      JSON.stringify({
        requestId: grant.requestId,
        projectId,
        kind: 'action-decision',
        actionScope: 'project:capabilities',
        expectedHeadSha: null,
        proposalDigest: grant.proposalDigest,
        policyRevision: POLICY_REVISION,
        nowIso: grant.createdAtIso,
      }),
    ]);
    expect(requested.code, requested.stderr).toBe(0);
    const fields = {
      requestId: grant.requestId,
      projectId,
      actionScope: 'project:capabilities',
      expectedHeadSha: null,
      decisionRevision: 'dec-capabilities-r1',
      grantId: grant.grantId,
      state: 'approved',
    };
    mkdirSync(path.join(decisionsStateDir, 'decisions'), { recursive: true });
    writeFileSync(
      path.join(decisionsStateDir, 'decisions', `${grant.requestId}.json`),
      `${JSON.stringify({ ...fields, signature: signDecisionForWorkflow(fields) }, null, 2)}\n`,
    );
    return grant.grantId;
  }

  beforeEach(() => {
    // KEY0b: FLEET_OWNER_PUBLIC_KEY is never an authority, so the suite no
    // longer plants it; every runtime composes from its pinned key.
    originalOcmRemotePort = process.env.OCM_REMOTE_PORT;
    process.env.OCM_REMOTE_PORT = String(RUNNER_PORT);
    // The stub runner reports a settled session; the adapter's confirming second read need not wait 5 s.
    originalOcmWaitConfirm = process.env.OCM_WAIT_CONFIRM;
    process.env.OCM_WAIT_CONFIRM = '1';
  });

  afterEach(() => {
    if (originalOcmRemotePort !== undefined) {
      process.env.OCM_REMOTE_PORT = originalOcmRemotePort;
    } else {
      delete process.env.OCM_REMOTE_PORT;
    }
    if (originalOcmWaitConfirm !== undefined) {
      process.env.OCM_WAIT_CONFIRM = originalOcmWaitConfirm;
    } else {
      delete process.env.OCM_WAIT_CONFIRM;
    }
  });

  const cli = async (argv: readonly string[]): Promise<Invocation> => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      stdout: (text) => {
        out.push(text);
      },
      stderr: (text) => {
        err.push(text);
      },
    };
    const code = await runCli([...argv], io, runtime);
    return { code, text: out.join(''), stderr: err.join('') };
  };

  const jsonArg = (payload: unknown): string => JSON.stringify(payload);

  function initGitRepo(dir: string, gitignore: readonly string[]): string {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['-C', dir, 'init', '-q']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'fleet@example.invalid']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Fleet CLI Test']);
    execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false']);
    writeFileSync(path.join(dir, 'README.md'), '# demo package\n');
    if (gitignore.length > 0) {
      writeFileSync(path.join(dir, '.gitignore'), `${gitignore.join('\n')}\n`);
    }
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  }

  beforeAll(() => {
    // The suite runs without an installation file, whatever the shell has set.
    originalInstallationFileSetting = process.env.FLEET_INSTALLATION_FILE;
    delete process.env.FLEET_INSTALLATION_FILE;
    suiteDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-workflow-'));
    binDir = path.join(suiteDir, 'bin');
    stateDir = path.join(suiteDir, 'state');
    laneRepoDir = path.join(suiteDir, 'lane-repo');
    briefRepoDir = path.join(suiteDir, 'brief-repo');
    briefFilePath = path.join(suiteDir, 'handwritten-brief.md');
    mkdirSync(binDir);
    mkdirSync(stateDir);

    // Stub for the reviewed `ocm-run` runner subprocess: a detached start
    // reports a session id, --status reports an authoritative ended receipt,
    // --usage a session with nothing left to do, and --abort confirms termination.
    writeFileSync(
      path.join(binDir, 'ocm-run'),
      [
        '#!/bin/sh',
        `if [ "$1" = "--usage" ]; then printf '{"data":{"id":"%s"}}\\n{"data":[]}\\n' "$2"; exit 0; fi`,
        'for arg in "$@"; do',
        '  if [ "$arg" = "--status" ]; then',
        `    printf '%s\\n' '{"active":false,"endedAtIso":"2026-10-15T08:30:00.000Z","exitStatus":0,"artifactsCollected":true,"port":${RUNNER_PORT}}'`,
        '    exit 0',
        '  fi',
        '  if [ "$arg" = "--abort" ]; then',
        '    exit 0',
        '  fi',
        'done',
        `printf '%s\\n' '{"sessionID":"${SESSION_ID}"}'`,
        'exit 0',
        '',
      ].join('\n'),
    );
    // Stub for the reviewed `gh` subprocess behind the forge adapter.
    writeFileSync(
      path.join(binDir, 'gh'),
      [
        '#!/bin/sh',
        `printf '%s\\n' 'https://github.com/org/repo/pull/123'`,
        'exit 0',
        '',
      ].join('\n'),
    );
    chmodSync(path.join(binDir, 'ocm-run'), 0o755);
    chmodSync(path.join(binDir, 'gh'), 0o755);
    originalPath = process.env.PATH;
    originalOcmRunBin = process.env.FLEET_OCM_RUN_BIN;
    process.env.FLEET_OCM_RUN_BIN = path.join(binDir, 'ocm-run');
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;

    // The lane worktree must match the base commit with no untracked files
    // and no earlier-attempt residue when dispatch inspects it; the frozen
    // brief package lives in its gitignored `.lane/` directory and is an
    // active brief file for the dispatch that reads it.
    laneHead = initGitRepo(laneRepoDir, ['.lane/', 'docs/demo-summary.md']);
    // The brief worktree ignores the frozen-brief targets and the expected
    // artifact path, which prepare-brief-package proves before placement.
    initGitRepo(briefRepoDir, ['.lane/', 'docs/demo-summary.md']);

    writeFileSync(
      briefFilePath,
      [
        '# Work order wo-1',
        '',
        'Run yarn lint and yarn build for the demo package, then summarize',
        'the result in docs/demo-summary.md.',
        '',
      ].join('\n'),
    );

    // Owner-recorded decision answers, read by the decision transport when a
    // scoped decision is requested. Only an approved answer with a recorded
    // grant authorizes anything.
    const { publicKey: pubKeyObj, privateKey: privKeyObj } = generateKeyPairSync('ed25519');
    testOwnerPublicKey = pubKeyObj.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
    testOwnerPrivateKey = privKeyObj;

    const decisionsDir = path.join(stateDir, 'decisions');
    mkdirSync(decisionsDir);
    const dec1Signature = signDecisionForWorkflow({
      requestId: 'dec-1',
      projectId: PROJECT_ID,
      actionScope: 'forge:merge-pr',
      expectedHeadSha: laneHead,
      decisionRevision: 'dec-1-r1',
      grantId: 'grant-1',
      state: 'approved',
    });
    writeFileSync(
      path.join(decisionsDir, 'dec-1.json'),
      `${JSON.stringify({ state: 'approved', decisionRevision: 'dec-1-r1', grantId: 'grant-1', signature: dec1Signature }, null, 2)}\n`,
    );
    const dec2Signature = signDecisionForWorkflow({
      requestId: 'dec-2',
      projectId: PROJECT_ID,
      actionScope: 'forge:push-and-open-pr',
      expectedHeadSha: laneHead,
      decisionRevision: 'dec-2-r1',
      grantId: 'grant-2',
      state: 'approved',
    });
    writeFileSync(
      path.join(decisionsDir, 'dec-2.json'),
      `${JSON.stringify({ state: 'approved', decisionRevision: 'dec-2-r1', grantId: 'grant-2', signature: dec2Signature }, null, 2)}\n`,
    );

    // The gh stub resolves from its absolute path through the runtime option
    // (S4036): the reviewed gh subprocess is never resolved through PATH.
    runtime = createFleetCliRuntime({
      stateDir,
      ocmRunBin: path.join(binDir, 'ocm-run'),
      ownerPublicKey: testOwnerPublicKey,
      runnerRemotePort: RUNNER_PORT,
      ghBinaryCandidates: [path.join(binDir, 'gh')],
    });
  });

  afterAll(() => {
    if (originalPath !== undefined) {
      process.env.PATH = originalPath;
    }
    if (originalOcmRunBin !== undefined) {
      process.env.FLEET_OCM_RUN_BIN = originalOcmRunBin;
    } else {
      delete process.env.FLEET_OCM_RUN_BIN;
    }
    if (originalInstallationFileSetting !== undefined) {
      process.env.FLEET_INSTALLATION_FILE = originalInstallationFileSetting;
    } else {
      delete process.env.FLEET_INSTALLATION_FILE;
    }
    rmSync(suiteDir, { recursive: true, force: true });
  });

  it('walks the full four-context workflow from profile to merge', async () => {
    // --- operator-coordination: register the project profile ----------------
    const profile = await cli([
      'coordination',
      'register-profile',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        capabilityGrantId: await grantWorkflowCapabilities(cli, stateDir, PROJECT_ID, {
          'scoped-worktree': true,
          networkEgressRestricted: true,
        }),
        displayName: 'CLI Workflow Project',
        repository: 'github.com/org/repo',
        designatedDispatcherHost: 'host-1',
        policyRevision: POLICY_REVISION,
        maxConcurrentLanes: 2,
        runnerCapabilities: { 'scoped-worktree': true, networkEgressRestricted: true },
      }),
    ]);
    expect(profile.code).toBe(0);
    expect(jsonOf(profile)).toMatchObject({
      outcome: 'registered',
      profile: { projectId: PROJECT_ID, policyRevision: POLICY_REVISION, revision: 0 },
    });

    // --- work-execution: register the work order (flags path) --------------
    const workOrder = await cli([
      'work-order',
      'register',
      '--work-order-id',
      WORK_ORDER_ID,
      '--project-id',
      PROJECT_ID,
      '--task-id',
      'task-1',
      '--lane-id',
      LANE_ID,
      '--repository',
      'github.com/org/repo',
      '--base-commit',
      laneHead,
      '--owned-paths',
      'packages/demo/src',
      '--policy-revision',
      POLICY_REVISION,
    ]);
    expect(workOrder.code).toBe(0);
    expect(jsonOf(workOrder)).toMatchObject({
      outcome: 'registered',
      workOrder: { id: WORK_ORDER_ID, state: 'approved', baseCommit: laneHead },
    });

    // --- brief-knowledge: capture, check and promote a keeper lesson --------
    const capture = await cli([
      'knowledge',
      'capture-notes',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        attemptId: 'attempt-seed-1',
        workOrderId: WORK_ORDER_ID,
        headCommitSha: laneHead,
        notesMarkdown: [
          '- Run yarn lint before yarn build in the demo package',
          '- The demo package build must run with node 22',
          '',
        ].join('\n'),
        pathPrefixes: ['packages/demo'],
      }),
    ]);
    expect(capture.code).toBe(0);
    const captured = jsonOf<{
      outcome: string;
      notesStatus: string;
      candidateEntries: { id: string; claimText: string; disposition: string }[];
    }>(capture);
    expect(captured).toMatchObject({ outcome: 'captured', notesStatus: 'present' });
    expect(captured.candidateEntries).toHaveLength(2);
    entryId = captured.candidateEntries[0].id;
    expect(captured.candidateEntries[0]).toMatchObject({
      claimText: 'Run yarn lint before yarn build in the demo package',
      disposition: 'candidate',
    });

    const check = await cli([
      'knowledge',
      'check-claim',
      '--json',
      jsonArg({
        checkId: 'check-1',
        entryId,
        checkerId: 'checker-1',
        procedureName: 'confirm-path-exists',
        targetPath: briefFilePath,
      }),
    ]);
    expect(check.code).toBe(0);
    expect(jsonOf(check)).toMatchObject({
      outcome: 'checked',
      entry: { id: entryId, verification: 'supported' },
      check: { verification: 'supported' },
    });

    const decide = await cli([
      'knowledge',
      'decide',
      '--json',
      jsonArg({
        entryId,
        disposition: 'accepted',
        checkerId: 'checker-1',
        reason: 'Verified against the repository layout',
      }),
    ]);
    expect(decide.code).toBe(0);
    expect(jsonOf(decide)).toMatchObject({
      outcome: 'decided',
      entry: { id: entryId, disposition: 'accepted' },
    });

    const proposals = await cli([
      'knowledge',
      'propose-context',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        laneId: LANE_ID,
        taskSummary: 'Run yarn lint before yarn build in the demo package',
      }),
    ]);
    expect(proposals.code).toBe(0);
    const proposed = jsonOf<{
      outcome: string;
      proposals: { proposalId: string; knowledgeEntryId: string; version: string }[];
    }>(proposals);
    expect(proposed.outcome).toBe('proposed');
    expect(proposed.proposals.length).toBeGreaterThan(0);
    expect(proposed.proposals[0].knowledgeEntryId).toBe(entryId);
    const proposalId = proposed.proposals[0].proposalId;

    // --- work-execution: freeze the brief package ---------------------------
    const brief = await cli([
      'brief',
      'prepare',
      '--json',
      jsonArg({
        workOrderId: WORK_ORDER_ID,
        projectId: PROJECT_ID,
        taskId: 'task-1',
        laneId: LANE_ID,
        repository: 'github.com/org/repo',
        baseCommit: laneHead,
        policyRevision: POLICY_REVISION,
        modelAssignment: {
          model: 'nvidia/z-ai/glm-5.3',
          variant: 'default',
          fallbackModel: 'openrouter/z-ai/glm-5.3-flash',
        },
        seatTool: 'opencode',
        independentReviewer: 'openrouter/anthropic/claude-sonnet-4.5',
        ownedPaths: ['packages/demo/src'],
        permissions: ['edit'],
        acceptanceChecks: ['yarn build'],
        acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
        allowedPathPrefixes: ['packages/demo/src'],
        stepLimit: 50,
        timeLimitSeconds: 900,
        resourceBounds: { cpu: '2' },
        expectedArtifacts: ['docs/demo-summary.md'],
        ownerDecisionReferences: [],
        contextDecisions: [
          {
            proposalId,
            knowledgeEntryId: entryId,
            version: '1.0.0',
            proposedBecause: 'lexical match on the lane task',
            accepted: true,
            decisionBecause: 'Matches this lane task exactly',
          },
        ],
        attemptId: ATTEMPT_ID,
        worktreePath: laneRepoDir,
        handWrittenBriefPath: briefFilePath,
      }),
    ]);
    expect(brief.code).toBe(0);
    const prepared = jsonOf<{
      outcome: string;
      prepared: {
        attemptId: string;
        briefDigest: string;
        prosePath: string;
        manifestPath: string;
        selectedKnowledgeVersions: { knowledgeEntryId: string; version: string }[];
      };
    }>(brief);
    expect(prepared.outcome).toBe('prepared');
    expect(prepared.prepared.attemptId).toBe(ATTEMPT_ID);
    expect(prepared.prepared.selectedKnowledgeVersions).toEqual([
      { knowledgeEntryId: entryId, version: '1.0.0' },
    ]);
    briefDigest = prepared.prepared.briefDigest;
    expect(prepared.prepared.prosePath).toBe(path.join(laneRepoDir, '.lane', 'brief.md'));

    // --- work-execution: reserve capacity and dispatch ----------------------
    const reserve = await cli([
      'capacity',
      'reserve',
      '--json',
      jsonArg({
        reservationId: 'res-1',
        attemptId: ATTEMPT_ID,
        workOrderId: WORK_ORDER_ID,
        hostId: 'host-1',
        worktreePath: laneRepoDir,
        maxSlots: 2,
        seatTool: 'opencode',
      }),
    ]);
    expect(reserve.code).toBe(0);
    expect(jsonOf(reserve)).toMatchObject({
      outcome: 'reserved',
      reservation: { attemptId: ATTEMPT_ID, hostId: 'host-1', held: true },
    });

    const dispatch = await cli([
      'attempt',
      'dispatch',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        workOrderId: WORK_ORDER_ID,
        worktreePath: laneRepoDir,
        briefPackagePath: prepared.prepared.prosePath,
        briefDigest,
        baseCommit: laneHead,
        stepLimit: 50,
        timeLimitSeconds: 900,
        expectedArtifacts: ['docs/demo-summary.md'],
      }),
    ]);
    expect(dispatch.code).toBe(0);
    expect(jsonOf(dispatch)).toMatchObject({
      outcome: 'started',
      sessionId: SESSION_ID,
      attempt: {
        id: ATTEMPT_ID,
        state: 'running',
        briefDigest,
        runner: { model: 'nvidia/z-ai/glm-5.3' },
      },
    });

    const reconcile = await cli([
      'attempt',
      'reconcile',
      '--json',
      jsonArg({ attemptId: ATTEMPT_ID }),
    ]);
    expect(reconcile.code).toBe(0);
    expect(jsonOf(reconcile)).toMatchObject({
      outcome: 'ended',
      attempt: { id: ATTEMPT_ID, state: 'ended' },
      receipt: { attemptId: ATTEMPT_ID, sessionId: SESSION_ID, exitStatus: 0 },
    });

    const collect = await cli([
      'attempt',
      'collect',
      '--json',
      jsonArg({ attemptId: ATTEMPT_ID }),
    ]);
    expect(collect.code).toBe(0);
    expect(jsonOf(collect)).toMatchObject({
      outcome: 'collected',
      artifacts: { headCommit: laneHead, commitsSinceBase: [], notes: 'missing' },
    });

    // --- evidence-and-acceptance: verification, review, assessment ----------
    const requestVerification = await cli([
      'evidence',
      'request-verification',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        candidateHeadSha: laneHead,
        policyRevision: POLICY_REVISION,
        hostId: 'verify-host-1',
        requiredChecks: ['yarn build'],
      }),
    ]);
    expect(requestVerification.code).toBe(0);
    // No verification host is allow-listed, so the executed check honestly
    // reports `unknown` and the assessment stays blocked until a receipt is
    // recorded.
    expect(jsonOf(requestVerification)).toMatchObject({
      outcome: 'completed',
      assessment: {
        id: assessmentIdForAttempt(ATTEMPT_ID),
        candidateHeadSha: laneHead,
        requiredChecks: ['yarn build'],
        state: 'blocked',
      },
      receipts: [{ procedureName: 'yarn build', result: 'unknown' }],
    });

    const recordVerification = await cli([
      'evidence',
      'record-verification',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        receipt: {
          id: 'vr-1',
          assessmentId: assessmentIdForAttempt(ATTEMPT_ID),
          projectId: PROJECT_ID,
          attemptId: ATTEMPT_ID,
          candidateHeadSha: laneHead,
          hostId: 'verify-host-1',
          procedureName: 'yarn build',
          result: 'pass',
          exitCode: 0,
          evidenceRef: 'evidence://verify-host-1/yarn-build',
          policyRevision: POLICY_REVISION,
          completedAtIso: '2026-10-15T08:40:00.000Z',
        },
      }),
    ]);
    expect(recordVerification.code).toBe(0);
    expect(jsonOf(recordVerification)).toMatchObject({
      outcome: 'recorded',
      assessment: { id: assessmentIdForAttempt(ATTEMPT_ID), state: 'pending', blockers: [] },
    });

    const recordReview = await cli([
      'evidence',
      'record-review',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        receipt: {
          id: 'rr-1',
          assessmentId: assessmentIdForAttempt(ATTEMPT_ID),
          projectId: PROJECT_ID,
          attemptId: ATTEMPT_ID,
          candidateHeadSha: laneHead,
          reviewerModel: 'openrouter/anthropic/claude-sonnet-4.5',
          readOnlyVerified: true,
          result: 'pass',
          // One anchored nit: a zero-finding pass needs a readable diff (attempt diff facts).
          findings: [
            {
              findingId: 'f-nit-684',
              severity: 'nit',
              summary: 'a small remark',
              filePath: 'docs/a.md',
              line: 1,
              state: 'unresolved',
              dispositionReason: null,
              dispositionEvidenceRef: null,
            },
          ],
          evidenceRef: 'evidence://independent-review/rr-1',
          policyRevision: POLICY_REVISION,
          completedAtIso: '2026-10-15T08:45:00.000Z',
        },
      }),
    ]);
    expect(recordReview.code).toBe(0);
    expect(jsonOf(recordReview)).toMatchObject({
      outcome: 'recorded',
      assessment: {
        id: assessmentIdForAttempt(ATTEMPT_ID),
        reviewReceipts: [{ id: 'rr-1', result: 'pass' }],
      },
    });

    const assess = await cli([
      'evidence',
      'assess',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        candidateHeadSha: laneHead,
        policyRevision: POLICY_REVISION,
      }),
    ]);
    expect(assess.code).toBe(0);
    const assessed = jsonOf<{ outcome: string; receiptId: string; candidateHeadSha: string }>(
      assess,
    );
    expect(assessed).toMatchObject({ outcome: 'accepted', candidateHeadSha: laneHead });
    acceptanceReceiptId = assessed.receiptId;

    // --- work-execution: accept the collected head --------------------------
    const accept = await cli([
      'attempt',
      'accept',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        reviewerModel: 'openrouter/anthropic/claude-sonnet-4.5',
      }),
    ]);
    expect(accept.code).toBe(0);
    expect(jsonOf(accept)).toEqual({
      outcome: 'accepted',
      candidateHeadSha: laneHead,
      receiptId: acceptanceReceiptId,
    });

    const inspectedEvidence = await cli([
      'evidence',
      'inspect',
      '--candidate-head-sha',
      laneHead,
    ]);
    expect(inspectedEvidence.code).toBe(0);
    expect(jsonOf(inspectedEvidence)).toMatchObject({
      outcome: 'found',
      assessment: { acceptanceReceiptId: acceptanceReceiptId, state: 'accepted' },
    });

    const inspected = await cli(['work-order', 'inspect', `--work-order-id=${WORK_ORDER_ID}`]);
    expect(inspected.code).toBe(0);
    expect(jsonOf(inspected)).toMatchObject({
      outcome: 'found',
      workOrder: { id: WORK_ORDER_ID, state: 'ready-to-merge' },
      attempts: [expect.objectContaining({ id: ATTEMPT_ID, state: 'collected', outcome: 'no-commit' })],
    });

    // --- operator-coordination: authorize the merge, then execute it --------
    const decision = await cli([
      'coordination',
      'request-decision',
      '--json',
      jsonArg({
        requestId: 'dec-1',
        projectId: PROJECT_ID,
        kind: 'action-decision',
        actionScope: 'forge:merge-pr',
        expectedHeadSha: laneHead,
        proposalDigest: `merge ${ATTEMPT_ID} at ${laneHead}`,
        policyRevision: POLICY_REVISION,
        attemptId: ATTEMPT_ID,
      }),
    ]);
    expect(decision.code).toBe(0);
    // The owner-recorded approved answer carries the grant that authorizes
    // exactly this action scope and expected head.
    expect(jsonOf(decision)).toMatchObject({
      outcome: 'requested',
      request: { id: 'dec-1', state: 'approved', grantId: 'grant-1', expectedHeadSha: laneHead },
    });

    // WB5b2: a merge number no typed journal entry confirms must be verified on
    // the forge, and this workflow has no forge read. The pull request was opened
    // by an earlier fleet action, so its typed completed entry names number 7.
    await runtime.execution.executionJournal.appendJournalEntry({
      id: 'forge:forge-action-0:completed:1',
      attemptId: ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      action: 'forge',
      status: 'completed',
      baseCommit: laneHead,
      recordedAtIso: '2026-10-15T09:00:00Z',
      sessionId: null,
      detail: null,
      pullRequest: { repository: 'org/repo', number: 7 },
    });
    wireOpenPullRequestRead(runtime, `feat/${LANE_ID}`, laneHead);

    const forge = await cli([
      'forge',
      'execute',
      '--json',
      jsonArg({
        actionId: 'forge-action-1',
        attemptId: ATTEMPT_ID,
        workOrderId: WORK_ORDER_ID,
        kind: 'merge-pr',
        pullRequestNumber: 7,
        expectedHeadSha: laneHead,
        authorizationGrantId: 'grant-1',
      }),
    ]);
    expect(forge.code).toBe(0);
    expect(jsonOf(forge)).toEqual({ outcome: 'executed', headSha: laneHead });

    const merged = await cli(['work-order', 'inspect', '--work-order-id', WORK_ORDER_ID]);
    expect(merged.code).toBe(0);
    expect(jsonOf(merged)).toMatchObject({
      outcome: 'found',
      workOrder: { id: WORK_ORDER_ID, state: 'merged' },
    });
  });

  it('exposes the coordination surface', async () => {
    const relay = await cli([
      'coordination',
      'send-relay',
      '--json',
      jsonArg({
        requestId: 'relay-1',
        projectId: PROJECT_ID,
        recipientId: 'fleet-owner',
        summary: 'lane update',
        policyRevision: POLICY_REVISION,
      }),
    ]);
    expect(relay.code).toBe(0);
    expect(jsonOf(relay)).toMatchObject({
      outcome: 'delivered',
      request: { id: 'relay-1', kind: 'relay', deliveryStatus: 'delivered' },
    });

    const ack = await cli([
      'coordination',
      'ack-relay',
      '--json',
      jsonArg({
        acknowledgementId: 'ack-1',
        requestId: 'relay-1',
        recipientId: 'fleet-owner',
        responseSummary: 'seen',
        provenance: 'operator-channel',
      }),
    ]);
    expect(ack.code).toBe(0);
    expect(jsonOf(ack)).toMatchObject({
      outcome: 'acknowledged',
      acknowledgement: { acknowledgementId: 'ack-1' },
    });

    const observation = await cli([
      'coordination',
      'publish-observation',
      '--json',
      jsonArg({
        observationId: 'obs-1',
        projectId: PROJECT_ID,
        eventKind: 'note',
        sourceAttemptId: ATTEMPT_ID,
        payloadSummary: 'attempt collected',
      }),
    ]);
    expect(observation.code).toBe(0);
    expect(jsonOf(observation)).toEqual({ outcome: 'published', observationId: 'obs-1' });

    // No attention reader is configured, so the read reports absence instead
    // of inventing a healthy summary; that is a non-zero exit.
    const attention = await cli(['coordination', 'attention', '--project-id', PROJECT_ID]);
    expect(attention.code).toBe(1);
    expect(jsonOf(attention)).toMatchObject({
      outcome: 'unavailable',
      reason: expect.stringContaining('no attention summary is readable'),
    });

    const capabilities = await cli([
      'coordination',
      'capabilities',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        requiredCapabilities: ['scoped-worktree', 'networkEgressRestricted'],
      }),
    ]);
    expect(capabilities.code).toBe(0);
    expect(jsonOf(capabilities)).toMatchObject({
      outcome: 'inspected',
      profile: { projectId: PROJECT_ID },
      missingRequirements: [],
      explicitUnknowns: [],
    });

    const outstanding = await cli([
      'coordination',
      'outstanding',
      '--json',
      jsonArg({ projectId: PROJECT_ID }),
    ]);
    expect(outstanding.code).toBe(0);
    expect(jsonOf(outstanding)).toEqual({
      undecidedProposals: [],
      unknownActions: [],
      undeliveredObservations: [],
      unacknowledgedRelays: [],
    });
  });

  it('authorizes, consumes and blocks scoped action decisions', async () => {
    const decision = await cli([
      'coordination',
      'request-decision',
      '--json',
      jsonArg({
        requestId: 'dec-2',
        projectId: PROJECT_ID,
        kind: 'action-decision',
        actionScope: 'forge:push-and-open-pr',
        expectedHeadSha: laneHead,
        proposalDigest: `open a pull request for ${ATTEMPT_ID}`,
        policyRevision: POLICY_REVISION,
        attemptId: ATTEMPT_ID,
      }),
    ]);
    expect(decision.code).toBe(0);
    expect(jsonOf(decision)).toMatchObject({
      outcome: 'requested',
      request: { id: 'dec-2', grantId: 'grant-2' },
    });

    const resolved = await cli([
      'coordination',
      'resolve-auth',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        actionScope: 'forge:push-and-open-pr',
        expectedHeadSha: laneHead,
        attemptId: ATTEMPT_ID,
      }),
    ]);
    expect(resolved.code).toBe(0);
    expect(jsonOf(resolved)).toMatchObject({
      outcome: 'authorized',
      grantId: 'grant-2',
      expectedHeadSha: laneHead,
    });

    const consumed = await cli([
      'coordination',
      'consume-auth',
      '--json',
      jsonArg({
        consumptionId: 'consumption-direct-1',
        grantId: 'grant-2',
        actionId: 'action-direct-1',
        actionKind: 'push-and-open-pr',
        attemptId: ATTEMPT_ID,
        expectedHeadSha: laneHead,
      }),
    ]);
    expect(consumed.code).toBe(0);
    expect(jsonOf(consumed)).toMatchObject({
      outcome: 'consumed',
      consumption: { actionId: 'action-direct-1', attemptId: ATTEMPT_ID },
    });

    // A consumed grant never authorizes a second action.
    const blocked = await cli([
      'coordination',
      'resolve-auth',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        actionScope: 'forge:push-and-open-pr',
        expectedHeadSha: laneHead,
        attemptId: ATTEMPT_ID,
      }),
    ]);
    expect(blocked.code).toBe(1);
    expect(jsonOf(blocked)).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringContaining('no recorded decision authorizes'),
    });
  });

  it('manages the knowledge lifecycle beyond the workflow', async () => {
    const selection = await cli([
      'knowledge',
      'select-context',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        selections: [
          {
            proposalId: 'bkp-manual-1',
            knowledgeEntryId: entryId,
            version: '1.0.0',
            accepted: true,
            decisionBecause: 'reused for the fix round',
          },
        ],
      }),
    ]);
    expect(selection.code).toBe(0);
    expect(jsonOf(selection)).toEqual({ outcome: 'recorded', recordedCount: 1 });

    const reuse = await cli([
      'knowledge',
      'record-reuse',
      '--json',
      jsonArg({
        reuseId: 'reuse-1',
        entryId,
        attemptId: ATTEMPT_ID,
        outcome: 'included',
        evidenceRef: 'brief manifest',
      }),
    ]);
    expect(reuse.code).toBe(0);
    expect(jsonOf(reuse)).toMatchObject({
      outcome: 'recorded',
      reuse: { id: 'reuse-1', outcome: 'included' },
      entry: { id: entryId },
    });

    const published = await cli(['knowledge', 'publish', '--entry-id', entryId]);
    expect(published.code).toBe(0);
    expect(jsonOf(published)).toMatchObject({
      outcome: 'published',
      entry: { id: entryId },
      externalRef: expect.stringContaining('keepers-shelf.json'),
    });

    // A second captured lesson supersedes the first after its own check and
    // deliberate acceptance.
    const capture = await cli([
      'knowledge',
      'capture-notes',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        attemptId: 'attempt-seed-2',
        workOrderId: WORK_ORDER_ID,
        headCommitSha: laneHead,
        notesMarkdown: '- Run yarn lint and yarn build together with node 22 in the demo package\n',
        pathPrefixes: ['packages/demo'],
      }),
    ]);
    expect(capture.code).toBe(0);
    const captured = jsonOf<{ candidateEntries: { id: string }[] }>(capture);
    const newerEntryId = captured.candidateEntries[0].id;

    const check = await cli([
      'knowledge',
      'check-claim',
      '--json',
      jsonArg({
        checkId: 'check-2',
        entryId: newerEntryId,
        checkerId: 'checker-1',
        procedureName: 'confirm-path-exists',
        targetPath: briefFilePath,
      }),
    ]);
    expect(check.code).toBe(0);
    expect(jsonOf(check)).toMatchObject({ outcome: 'checked', entry: { verification: 'supported' } });

    const decide = await cli([
      'knowledge',
      'decide',
      '--json',
      jsonArg({
        entryId: newerEntryId,
        disposition: 'accepted',
        checkerId: 'checker-1',
        reason: 'Corrected lesson verified against the build pipeline',
      }),
    ]);
    expect(decide.code).toBe(0);
    expect(jsonOf(decide)).toMatchObject({ outcome: 'decided', entry: { disposition: 'accepted' } });

    const superseded = await cli([
      'knowledge',
      'supersede',
      '--json',
      jsonArg({
        olderEntryId: entryId,
        newerEntryId,
        checkerId: 'checker-1',
        reason: 'The newer lesson records the node version requirement',
      }),
    ]);
    expect(superseded.code).toBe(0);
    expect(jsonOf(superseded)).toMatchObject({
      outcome: 'superseded',
      olderEntry: { id: entryId, disposition: 'superseded', supersededById: newerEntryId },
      newerEntry: { id: newerEntryId },
    });
  });

  it('prepares fix rounds, refuses unavailable evidence and stops attempts', async () => {
    const fix = await cli([
      'attempt',
      'fix',
      '--json',
      jsonArg({
        fixAttemptId: `${ATTEMPT_ID}-fix-1`,
        workOrderId: WORK_ORDER_ID,
        priorAttemptId: ATTEMPT_ID,
        worktreePath: laneRepoDir,
        baseCommit: laneHead,
        numberedFixes: ['1. Re-run yarn build'],
      }),
    ]);
    expect(fix.code).toBe(0);
    expect(jsonOf(fix)).toMatchObject({
      outcome: 'prepared',
      attempt: {
        id: `${ATTEMPT_ID}-fix-1`,
        kind: 'fix',
        fixNumber: 1,
        priorAttemptId: ATTEMPT_ID,
        state: 'intent-recorded',
      },
    });

    // No independent review transport is configured, so the request is
    // rejected rather than fabricated as evidence.
    const review = await cli([
      'evidence',
      'request-review',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        candidateHeadSha: laneHead,
        policyRevision: POLICY_REVISION,
        implementerModel: 'nvidia/z-ai/glm-5.3',
        reviewerModel: 'openrouter/anthropic/claude-sonnet-4.5',
      }),
    ]);
    expect(review.code).toBe(1);
    expect(jsonOf(review)).toMatchObject({
      outcome: 'rejected',
      reason: expect.stringContaining("in terminal state 'accepted'"),
    });

    // No finding was raised for this assessment, so there is nothing to
    // dispose; the command reports that instead of inventing a resolution.
    const disposition = await cli([
      'evidence',
      'disposition',
      '--json',
      jsonArg({
        attemptId: ATTEMPT_ID,
        disposition: {
          id: 'fd-1',
          assessmentId: assessmentIdForAttempt(ATTEMPT_ID),
          findingId: 'finding-1',
          candidateHeadSha: laneHead,
          state: 'fixed',
          reason: 'addressed',
          evidenceRef: 'evidence://fd-1',
          recordedBy: 'checker-1',
          recordedAtIso: '2026-10-15T09:00:00.000Z',
        },
      }),
    ]);
    expect(disposition.code).toBe(1);
    expect(jsonOf(disposition)).toMatchObject({
      outcome: 'rejected',
      reason: expect.stringContaining("No finding 'finding-1' was raised"),
    });

    // Attempt attempt-1 is already in terminal state 'collected', so stopping
    // it is refused rather than regressing its state to cancelled.
    const stop = await cli(['attempt', 'stop', '--json', jsonArg({ attemptId: ATTEMPT_ID })]);
    expect(stop.code).toBe(1);
    expect(jsonOf(stop)).toMatchObject({
      outcome: 'refused',
      reason: expect.stringContaining("terminal state 'collected' and cannot be stopped"),
    });
  });

  it('reports help, usage errors and refusal exit codes', async () => {
    const help = await cli(['--help']);
    expect(help.code).toBe(0);
    expect(help.text).toContain('work-order register|inspect');
    expect(help.text).toContain('coordination register-profile|capabilities-grant|capabilities|request-decision');

    const helpWord = await cli(['help']);
    expect(helpWord.code).toBe(0);
    expect(helpWord.text).toBe(help.text);

    const none = await cli([]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('Usage');

    const unknownCommand = await cli(['warp-drive']);
    expect(unknownCommand.code).toBe(2);
    expect(unknownCommand.stderr).toContain("Unknown command: warp-drive");

    const missingSubcommand = await cli(['work-order']);
    expect(missingSubcommand.code).toBe(2);
    expect(missingSubcommand.stderr).toContain('Subcommands:');

    // Usage errors list subcommands in UTF-16 code-unit order (the same order
    // as the default sort(), which keeps mixed-case names stable).
    const subcommandsLine = missingSubcommand.stderr
      .split('\n')
      .find((line) => line.startsWith('Subcommands: '));
    expect(subcommandsLine).toBeDefined();
    const listedSubcommands = subcommandsLine!.slice('Subcommands: '.length).split(', ');
    const codeUnitSorted = [...listedSubcommands].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    expect(listedSubcommands).toEqual(codeUnitSorted);

    const unknownSubcommand = await cli(['work-order', 'frobnicate']);
    expect(unknownSubcommand.code).toBe(2);
    expect(unknownSubcommand.stderr).toContain('Unknown work-order subcommand: frobnicate');

    const badJson = await cli(['work-order', 'register', '--json', '{oops']);
    expect(badJson.code).toBe(2);
    expect(badJson.stderr).toContain('--json payload is not valid JSON');

    const nonObjectJson = await cli(['work-order', 'register', '--json', '[1,2]']);
    expect(nonObjectJson.code).toBe(2);
    expect(nonObjectJson.stderr).toContain('--json payload must be a JSON object');

    const badKind = await cli([
      'forge',
      'execute',
      '--json',
      jsonArg({ attemptId: ATTEMPT_ID, kind: 'delete-everything', authorizationGrantId: 'g' }),
    ]);
    expect(badKind.code).toBe(2);
    expect(badKind.stderr).toContain("forge kind must be 'push-and-open-pr' or 'merge-pr'");

    // A malformed pullRequestNumber is a usage error, never dropped.
    for (const bad of ['8junk', 0, -1, 7.5]) {
      const badNumber = await cli([
        'forge',
        'execute',
        '--json',
        jsonArg({
          attemptId: ATTEMPT_ID,
          kind: 'merge-pr',
          pullRequestNumber: bad,
          authorizationGrantId: 'g',
        }),
      ]);
      expect(badNumber.code).toBe(2);
      expect(badNumber.stderr).toContain('forge pullRequestNumber must be a positive integer');
    }

    // H8: the seat tool is required and never defaulted; missing or
    // undeclared is a usage error (exit 2) on both request commands.
    const missingReserveSeat = await cli([
      'capacity',
      'reserve',
      '--json',
      jsonArg({
        reservationId: 'res-seat',
        attemptId: 'attempt-seat',
        workOrderId: WORK_ORDER_ID,
        hostId: 'host-1',
        worktreePath: '/lanes/attempt-seat',
        maxSlots: 1,
      }),
    ]);
    expect(missingReserveSeat.code).toBe(2);
    expect(missingReserveSeat.stderr).toContain('capacity reserve requires --seatTool');

    const badReserveSeat = await cli([
      'capacity',
      'reserve',
      '--json',
      jsonArg({
        reservationId: 'res-seat',
        attemptId: 'attempt-seat',
        workOrderId: WORK_ORDER_ID,
        hostId: 'host-1',
        worktreePath: '/lanes/attempt-seat',
        maxSlots: 1,
        seatTool: 'claude',
      }),
    ]);
    expect(badReserveSeat.code).toBe(2);
    expect(badReserveSeat.stderr).toContain('capacity reserve requires --seatTool');

    const missingBriefSeat = await cli([
      'brief',
      'prepare',
      '--json',
      jsonArg({ workOrderId: WORK_ORDER_ID, laneId: LANE_ID, baseCommit: 'abc', ownedPaths: ['p'] }),
    ]);
    expect(missingBriefSeat.code).toBe(2);
    expect(missingBriefSeat.stderr).toContain('brief prepare requires --seatTool');

    const badBriefSeat = await cli([
      'brief',
      'prepare',
      '--json',
      jsonArg({
        workOrderId: WORK_ORDER_ID,
        laneId: LANE_ID,
        baseCommit: 'abc',
        ownedPaths: ['p'],
        seatTool: 'OpenCode',
      }),
    ]);
    expect(badBriefSeat.code).toBe(2);
    expect(badBriefSeat.stderr).toContain('brief prepare requires --seatTool');

    // A duplicate identity is refused by the work order use case and exits 1.
    const duplicate = await cli([
      'work-order',
      'register',
      '--json',
      jsonArg({
        workOrderId: WORK_ORDER_ID,
        projectId: PROJECT_ID,
        taskId: 'task-1',
        laneId: LANE_ID,
        repository: 'github.com/org/repo',
        baseCommit: laneHead,
        ownedPaths: ['packages/demo/src'],
        policyRevision: POLICY_REVISION,
      }),
    ]);
    expect(duplicate.code).toBe(1);
    expect(jsonOf(duplicate)).toMatchObject({
      outcome: 'rejected',
      reason: expect.stringContaining('already registered'),
    });

    // An invalid capacity request is refused with its reason.
    const refusedReserve = await cli([
      'capacity',
      'reserve',
      '--json',
      jsonArg({
        reservationId: 'res-x',
        attemptId: 'attempt-x',
        workOrderId: WORK_ORDER_ID,
        hostId: 'host-1',
        worktreePath: laneRepoDir,
        maxSlots: 0,
        seatTool: 'opencode',
      }),
    ]);
    expect(refusedReserve.code).toBe(1);
    expect(jsonOf(refusedReserve)).toMatchObject({
      outcome: 'refused',
      reason: 'maxSlots must be a positive number',
    });

    // Missing evidence identity is reported as not-found, never as a pass.
    const notFoundEvidence = await cli(['evidence', 'inspect', '--json', '{}']);
    expect(notFoundEvidence.code).toBe(1);
    expect(jsonOf(notFoundEvidence)).toEqual({ outcome: 'not-found', query: '' });
  });

  it('refuses an evidence assess that carries owner decision references', async () => {
    // Owner decisions are read from the attempt record; a caller may not name
    // the one-way doors it is being judged against.
    const withReferences = await cli([
      'evidence',
      'assess',
      '--json',
      jsonArg({
        assessmentId: 'assessment-1',
        candidateHeadSha: laneHead,
        policyRevision: POLICY_REVISION,
        ownerDecisionReferences: ['door-chosen-by-caller'],
      }),
    ]);
    expect(withReferences.code).toBe(2);
    expect(withReferences.stderr).toContain("'--ownerDecisionReferences' is forbidden");

    const withFlag = await cli([
      'evidence',
      'assess',
      '--ownerDecisionReferences',
      'door-chosen-by-caller',
      '--json',
      jsonArg({
        assessmentId: 'assessment-1',
        candidateHeadSha: laneHead,
        policyRevision: POLICY_REVISION,
      }),
    ]);
    expect(withFlag.code).toBe(2);
    expect(withFlag.stderr).toContain("'--ownerDecisionReferences' is forbidden");
  });

  it('refuses a record-verification whose assessmentId does not match the attempt', async () => {
    // The assessment id is derived from the attempt; a mismatching override
    // is a usage error at the boundary, never a silently accepted filing.
    const mismatch = await cli([
      'evidence',
      'record-verification',
      '--json',
      jsonArg({
        attemptId: 'attempt-1',
        assessmentId: 'assessment-other',
        receipt: {
          id: 'vr-1',
          assessmentId: 'assessment-other',
          projectId: 'proj',
          attemptId: 'attempt-1',
          candidateHeadSha: laneHead,
          hostId: 'host-1',
          procedureName: 'gate',
          result: 'pass',
          exitCode: 0,
          evidenceRef: 'ev-1',
          policyRevision: POLICY_REVISION,
          completedAtIso: '2026-10-24T08:00:00.000Z',
        },
      }),
    ]);
    expect(mismatch.code).toBe(2);
    expect(mismatch.stderr).toContain('does not match attempt');
  });

  it('derives the assessment id from the receipt attempt when the top-level attemptId is omitted', async () => {
    // Without a top-level attemptId the receipt names the attempt; a bare
    // legacy id must not be written to by leaving the top-level field out.
    const bare = await cli([
      'evidence',
      'record-verification',
      '--json',
      jsonArg({
        assessmentId: 'attempt-1',
        receipt: {
          id: 'vr-2',
          assessmentId: 'attempt-1',
          projectId: 'proj',
          attemptId: 'attempt-1',
          candidateHeadSha: laneHead,
          hostId: 'host-1',
          procedureName: 'gate',
          result: 'pass',
          exitCode: 0,
          evidenceRef: 'ev-2',
          policyRevision: POLICY_REVISION,
          completedAtIso: '2026-10-24T08:00:00.000Z',
        },
      }),
    ]);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain('does not match attempt attempt-1');
  });

  it('completes the merge across separate runCli processes on one state dir', async () => {
    // Cutover pilot: every invocation below passes a brand-new FleetCliRuntime
    // composed solely from `multiProcStateDir` on disk. Receipts and
    // coordinates recorded by an earlier invocation must be reloaded from
    // `<stateDir>/accepted-receipts.json` and
    // `<stateDir>/authorization-coordinates.json` for the final merge to pass.
    const multiProcStateDir = path.join(suiteDir, 'mp-state');
    const multiProcLaneRepo = path.join(suiteDir, 'mp-lane-repo');
    const multiProcBriefRepo = path.join(suiteDir, 'mp-brief-repo');
    const multiProcBriefFile = path.join(suiteDir, 'mp-handwritten-brief.md');
    const mpWorkOrderId = 'wo-mp-1';
    const mpAttemptId = 'attempt-mp-1';
    mkdirSync(multiProcStateDir);
    const mpLaneHead = initGitRepo(multiProcLaneRepo, ['.lane/', 'docs/demo-summary.md']);
    initGitRepo(multiProcBriefRepo, ['.lane/', 'docs/demo-summary.md']);
    writeFileSync(
      multiProcBriefFile,
      [
        '# Work order wo-mp-1',
        '',
        'Run yarn lint and yarn build for the demo package, then summarize',
        'the result in docs/demo-summary.md.',
        '',
      ].join('\n'),
    );
    // Owner-recorded approved answer read by the decision transport of every
    // fresh runtime against this state dir.
    const mpDecisionsDir = path.join(multiProcStateDir, 'decisions');
    mkdirSync(mpDecisionsDir);
    const decMp1Signature = signDecisionForWorkflow({
      requestId: 'dec-mp-1',
      projectId: PROJECT_ID,
      actionScope: 'forge:merge-pr',
      expectedHeadSha: mpLaneHead,
      decisionRevision: 'dec-mp-1-r1',
      grantId: 'grant-mp-1',
      state: 'approved',
    });
    writeFileSync(
      path.join(mpDecisionsDir, 'dec-mp-1.json'),
      `${JSON.stringify({ state: 'approved', decisionRevision: 'dec-mp-1-r1', grantId: 'grant-mp-1', signature: decMp1Signature }, null, 2)}\n`,
    );

    const mpCli = async (
      argv: readonly string[],
      prepare?: (rt: FleetCliRuntime) => void,
    ): Promise<Invocation> => {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = {
        stdout: (text) => {
          out.push(text);
        },
        stderr: (text) => {
          err.push(text);
        },
      };
      // Every invocation passes a brand-new runtime composed solely from
      // `multiProcStateDir` (plus the gh stub's fixed location, S4036), so
      // the in-memory maps start empty exactly as in separate processes.
      // Receipts and coordinates recorded by an earlier invocation must be
      // reloaded from `<stateDir>/accepted-receipts.json` and
      // `<stateDir>/authorization-coordinates.json` for the final merge to
      // pass.
      const mpRuntime = createFleetCliRuntime({
        stateDir: multiProcStateDir,
        ownerPublicKey: testOwnerPublicKey,
        ghBinaryCandidates: [path.join(binDir, 'gh')],
      });
      prepare?.(mpRuntime);
      const code = await runCli(['--state-dir', multiProcStateDir, ...argv], io, mpRuntime);
      return { code, text: out.join(''), stderr: err.join('') };
    };

    // --- process: operator-coordination profile -----------------------------
    const profile = await mpCli([
      'coordination',
      'register-profile',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        capabilityGrantId: await grantWorkflowCapabilities(mpCli, multiProcStateDir, PROJECT_ID, {
          'scoped-worktree': true,
          networkEgressRestricted: true,
        }),
        displayName: 'Multi-Process Project',
        repository: 'github.com/org/repo',
        designatedDispatcherHost: 'host-1',
        policyRevision: POLICY_REVISION,
        maxConcurrentLanes: 2,
        runnerCapabilities: { 'scoped-worktree': true, networkEgressRestricted: true },
      }),
    ]);
    expect(profile.code).toBe(0);
    expect(jsonOf(profile)).toMatchObject({ outcome: 'registered' });

    // --- process: work-execution work order ---------------------------------
    const workOrder = await mpCli([
      'work-order',
      'register',
      '--json',
      jsonArg({
        workOrderId: mpWorkOrderId,
        projectId: PROJECT_ID,
        taskId: 'task-mp-1',
        laneId: 'lane-mp-1',
        repository: 'github.com/org/repo',
        baseCommit: mpLaneHead,
        ownedPaths: ['packages/demo/src'],
        policyRevision: POLICY_REVISION,
      }),
    ]);
    expect(workOrder.code).toBe(0);
    expect(jsonOf(workOrder)).toMatchObject({
      outcome: 'registered',
      workOrder: { id: mpWorkOrderId, state: 'approved', baseCommit: mpLaneHead },
    });

    // --- process: brief-knowledge keeper lifecycle ---------------------------
    const capture = await mpCli([
      'knowledge',
      'capture-notes',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        attemptId: 'attempt-mp-seed-1',
        workOrderId: mpWorkOrderId,
        headCommitSha: mpLaneHead,
        notesMarkdown: '- Run yarn lint before yarn build in the demo package\n',
        pathPrefixes: ['packages/demo'],
      }),
    ]);
    expect(capture.code).toBe(0);
    const captured = jsonOf<{ candidateEntries: { id: string }[] }>(capture);
    const mpEntryId = captured.candidateEntries[0].id;

    const check = await mpCli([
      'knowledge',
      'check-claim',
      '--json',
      jsonArg({
        checkId: 'check-mp-1',
        entryId: mpEntryId,
        checkerId: 'checker-1',
        procedureName: 'confirm-path-exists',
        targetPath: multiProcBriefFile,
      }),
    ]);
    expect(check.code).toBe(0);
    expect(jsonOf(check)).toMatchObject({ outcome: 'checked', entry: { verification: 'supported' } });

    const decide = await mpCli([
      'knowledge',
      'decide',
      '--json',
      jsonArg({
        entryId: mpEntryId,
        disposition: 'accepted',
        checkerId: 'checker-1',
        reason: 'Verified against the repository layout',
      }),
    ]);
    expect(decide.code).toBe(0);
    expect(jsonOf(decide)).toMatchObject({ outcome: 'decided', entry: { disposition: 'accepted' } });

    const proposals = await mpCli([
      'knowledge',
      'propose-context',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        laneId: 'lane-mp-1',
        taskSummary: 'Run yarn lint before yarn build in the demo package',
      }),
    ]);
    expect(proposals.code).toBe(0);
    const proposed = jsonOf<{
      outcome: string;
      proposals: { proposalId: string; knowledgeEntryId: string; version: string }[];
    }>(proposals);
    expect(proposed.outcome).toBe('proposed');
    expect(proposed.proposals[0].knowledgeEntryId).toBe(mpEntryId);
    const mpProposalId = proposed.proposals[0].proposalId;

    // --- process: brief prepare ----------------------------------------------
    const brief = await mpCli([
      'brief',
      'prepare',
      '--json',
      jsonArg({
        workOrderId: mpWorkOrderId,
        projectId: PROJECT_ID,
        taskId: 'task-mp-1',
        laneId: 'lane-mp-1',
        repository: 'github.com/org/repo',
        baseCommit: mpLaneHead,
        policyRevision: POLICY_REVISION,
        modelAssignment: {
          model: 'nvidia/z-ai/glm-5.3',
          variant: 'default',
          fallbackModel: 'openrouter/z-ai/glm-5.3-flash',
        },
        seatTool: 'opencode',
        independentReviewer: 'openrouter/anthropic/claude-sonnet-4.5',
        ownedPaths: ['packages/demo/src'],
        permissions: ['edit'],
        acceptanceChecks: ['yarn build'],
        acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
        allowedPathPrefixes: ['packages/demo/src'],
        stepLimit: 50,
        timeLimitSeconds: 900,
        resourceBounds: { cpu: '2' },
        expectedArtifacts: ['docs/demo-summary.md'],
        ownerDecisionReferences: [],
        contextDecisions: [
          {
            proposalId: mpProposalId,
            knowledgeEntryId: mpEntryId,
            version: '1.0.0',
            proposedBecause: 'lexical match on the lane task',
            accepted: true,
            decisionBecause: 'Matches this lane task exactly',
          },
        ],
        attemptId: mpAttemptId,
        worktreePath: multiProcLaneRepo,
        handWrittenBriefPath: multiProcBriefFile,
      }),
    ]);
    expect(brief.code).toBe(0);
    const prepared = jsonOf<{
      outcome: string;
      prepared: { attemptId: string; briefDigest: string; prosePath: string };
    }>(brief);
    expect(prepared.outcome).toBe('prepared');
    expect(prepared.prepared.attemptId).toBe(mpAttemptId);

    // --- process: capacity + attempt lifecycle -------------------------------
    const reserve = await mpCli([
      'capacity',
      'reserve',
      '--json',
      jsonArg({
        reservationId: 'res-mp-1',
        attemptId: mpAttemptId,
        workOrderId: mpWorkOrderId,
        hostId: 'host-1',
        worktreePath: multiProcLaneRepo,
        maxSlots: 2,
        seatTool: 'opencode',
      }),
    ]);
    expect(reserve.code).toBe(0);
    expect(jsonOf(reserve)).toMatchObject({ outcome: 'reserved' });

    const dispatch = await mpCli([
      'attempt',
      'dispatch',
      '--json',
      jsonArg({
        attemptId: mpAttemptId,
        workOrderId: mpWorkOrderId,
        worktreePath: multiProcLaneRepo,
        briefPackagePath: prepared.prepared.prosePath,
        briefDigest: prepared.prepared.briefDigest,
        baseCommit: mpLaneHead,
        stepLimit: 50,
        timeLimitSeconds: 900,
        expectedArtifacts: ['docs/demo-summary.md'],
      }),
    ]);
    expect(dispatch.code).toBe(0);
    expect(jsonOf(dispatch)).toMatchObject({
      outcome: 'started',
      sessionId: SESSION_ID,
      attempt: {
        id: mpAttemptId,
        state: 'running',
        runner: { model: 'nvidia/z-ai/glm-5.3' },
      },
    });

    const reconcile = await mpCli([
      'attempt',
      'reconcile',
      '--json',
      jsonArg({ attemptId: mpAttemptId }),
    ]);
    expect(reconcile.code).toBe(0);
    expect(jsonOf(reconcile)).toMatchObject({
      outcome: 'ended',
      attempt: { id: mpAttemptId, state: 'ended' },
    });

    const collect = await mpCli([
      'attempt',
      'collect',
      '--json',
      jsonArg({ attemptId: mpAttemptId }),
    ]);
    expect(collect.code).toBe(0);
    expect(jsonOf(collect)).toMatchObject({
      outcome: 'collected',
      artifacts: { headCommit: mpLaneHead },
    });

    // --- process: evidence chain ---------------------------------------------
    const requestVerification = await mpCli([
      'evidence',
      'request-verification',
      '--json',
      jsonArg({
        attemptId: mpAttemptId,
        projectId: PROJECT_ID,
        candidateHeadSha: mpLaneHead,
        policyRevision: POLICY_REVISION,
        hostId: 'verify-host-1',
        requiredChecks: ['yarn build'],
      }),
    ]);
    expect(requestVerification.code).toBe(0);
    expect(jsonOf(requestVerification)).toMatchObject({
      outcome: 'completed',
      assessment: { state: 'blocked' },
    });

    const recordVerification = await mpCli([
      'evidence',
      'record-verification',
      '--json',
      jsonArg({
        attemptId: mpAttemptId,
        receipt: {
          id: 'vr-mp-1',
          assessmentId: assessmentIdForAttempt(mpAttemptId),
          projectId: PROJECT_ID,
          attemptId: mpAttemptId,
          candidateHeadSha: mpLaneHead,
          hostId: 'verify-host-1',
          procedureName: 'yarn build',
          result: 'pass',
          exitCode: 0,
          evidenceRef: 'evidence://verify-host-1/yarn-build',
          policyRevision: POLICY_REVISION,
          completedAtIso: '2026-10-15T10:40:00.000Z',
        },
      }),
    ]);
    expect(recordVerification.code).toBe(0);
    expect(jsonOf(recordVerification)).toMatchObject({
      outcome: 'recorded',
      assessment: { state: 'pending', blockers: [] },
    });

    const recordReview = await mpCli([
      'evidence',
      'record-review',
      '--json',
      jsonArg({
        attemptId: mpAttemptId,
        receipt: {
          id: 'rr-mp-1',
          assessmentId: assessmentIdForAttempt(mpAttemptId),
          projectId: PROJECT_ID,
          attemptId: mpAttemptId,
          candidateHeadSha: mpLaneHead,
          reviewerModel: 'openrouter/anthropic/claude-sonnet-4.5',
          readOnlyVerified: true,
          result: 'pass',
          // One anchored nit: a zero-finding pass needs a readable diff (attempt diff facts).
          findings: [
            {
              findingId: 'f-nit-1827',
              severity: 'nit',
              summary: 'a small remark',
              filePath: 'docs/a.md',
              line: 1,
              state: 'unresolved',
              dispositionReason: null,
              dispositionEvidenceRef: null,
            },
          ],
          evidenceRef: 'evidence://independent-review/rr-mp-1',
          policyRevision: POLICY_REVISION,
          completedAtIso: '2026-10-15T10:45:00.000Z',
        },
      }),
    ]);
    expect(recordReview.code).toBe(0);
    expect(jsonOf(recordReview)).toMatchObject({ outcome: 'recorded' });

    const assess = await mpCli([
      'evidence',
      'assess',
      '--json',
      jsonArg({
        attemptId: mpAttemptId,
        candidateHeadSha: mpLaneHead,
        policyRevision: POLICY_REVISION,
      }),
    ]);
    expect(assess.code).toBe(0);
    expect(jsonOf(assess)).toMatchObject({ outcome: 'accepted', candidateHeadSha: mpLaneHead });

    // --- process: accept writes the cross-process receipt registry -----------
    const accept = await mpCli([
      'attempt',
      'accept',
      '--json',
      jsonArg({
        attemptId: mpAttemptId,
        reviewerModel: 'openrouter/anthropic/claude-sonnet-4.5',
      }),
    ]);
    expect(accept.code).toBe(0);
    const accepted = jsonOf<{ outcome: string; candidateHeadSha: string; receiptId: string }>(
      accept,
    );
    expect(accepted).toMatchObject({ outcome: 'accepted', candidateHeadSha: mpLaneHead });
    const mpReceiptId = accepted.receiptId;

    // The accept process persisted the receipt registry for later processes.
    const receiptsPath = path.join(multiProcStateDir, 'accepted-receipts.json');
    expect(existsSync(receiptsPath)).toBe(true);
    const persistedReceipts = JSON.parse(readFileSync(receiptsPath, 'utf8')) as Record<
      string,
      string
    >;
    expect(persistedReceipts[mpLaneHead]).toBe(mpReceiptId);

    // --- process: coordination decision and authorization ---------------------
    const decision = await mpCli([
      'coordination',
      'request-decision',
      '--json',
      jsonArg({
        requestId: 'dec-mp-1',
        projectId: PROJECT_ID,
        kind: 'action-decision',
        actionScope: 'forge:merge-pr',
        expectedHeadSha: mpLaneHead,
        proposalDigest: `merge ${mpAttemptId} at ${mpLaneHead}`,
        policyRevision: POLICY_REVISION,
        attemptId: mpAttemptId,
      }),
    ]);
    expect(decision.code).toBe(0);
    expect(jsonOf(decision)).toMatchObject({
      outcome: 'requested',
      request: { id: 'dec-mp-1', state: 'approved', grantId: 'grant-mp-1' },
    });

    const resolved = await mpCli([
      'coordination',
      'resolve-auth',
      '--json',
      jsonArg({
        projectId: PROJECT_ID,
        actionScope: 'forge:merge-pr',
        expectedHeadSha: mpLaneHead,
        attemptId: mpAttemptId,
      }),
    ]);
    expect(resolved.code).toBe(0);
    expect(jsonOf(resolved)).toMatchObject({
      outcome: 'authorized',
      grantId: 'grant-mp-1',
      expectedHeadSha: mpLaneHead,
    });

    // Coordinates an earlier resolve process durably recorded for this grant:
    // the forge process below must reload them from disk because its fresh
    // runtime starts with empty in-memory maps.
    const coordinatesPath = path.join(multiProcStateDir, 'authorization-coordinates.json');
    writeFileSync(
      coordinatesPath,
      `${JSON.stringify(
        { 'grant-mp-1': { attemptId: mpAttemptId, expectedHeadSha: mpLaneHead } },
        null,
        2,
      )}\n`,
    );

    // --- process: forge the merge against reloaded state ----------------------
    // WB5b2: the typed completed entry of the earlier fleet action names the
    // pull request, so the merge needs no forge read (this workflow has none).
    await createFleetCliRuntime({ stateDir: multiProcStateDir }).execution.executionJournal.appendJournalEntry({
      id: 'forge:forge-mp-action-0:completed:1',
      attemptId: mpAttemptId,
      workOrderId: mpWorkOrderId,
      action: 'forge',
      status: 'completed',
      baseCommit: mpLaneHead,
      recordedAtIso: '2026-10-15T09:00:00Z',
      sessionId: null,
      detail: null,
      pullRequest: { repository: 'org/repo', number: 7 },
    });
    const forge = await mpCli([
      'forge',
      'execute',
      '--json',
      jsonArg({
        actionId: 'forge-mp-action-1',
        attemptId: mpAttemptId,
        workOrderId: mpWorkOrderId,
        kind: 'merge-pr',
        pullRequestNumber: 7,
        expectedHeadSha: mpLaneHead,
        authorizationGrantId: 'grant-mp-1',
      }),
    ], (rt) => wireOpenPullRequestRead(rt, 'feat/lane-mp-1', mpLaneHead));
    expect(forge.code).toBe(0);
    expect(jsonOf(forge)).toEqual({ outcome: 'executed', headSha: mpLaneHead });

    const merged = await mpCli(['work-order', 'inspect', '--work-order-id', mpWorkOrderId]);
    expect(merged.code).toBe(0);
    expect(jsonOf(merged)).toMatchObject({
      outcome: 'found',
      workOrder: { id: mpWorkOrderId, state: 'merged' },
    });

    // The reloaded coordinates survived the forge process untouched.
    const persistedCoordinates = JSON.parse(readFileSync(coordinatesPath, 'utf8')) as Record<
      string,
      { attemptId: string; expectedHeadSha: string }
    >;
    expect(persistedCoordinates['grant-mp-1']).toEqual({
      attemptId: mpAttemptId,
      expectedHeadSha: mpLaneHead,
    });
  });

  it('falls back to FLEET_STATE_DIR and rejects invalid --state-dir values', async () => {
    const envStateDir = path.join(suiteDir, 'env-state');
    const flagStateDir = path.join(suiteDir, 'flag-state');
    mkdirSync(envStateDir);
    mkdirSync(flagStateDir);

    const bareCli = async (argv: readonly string[]): Promise<Invocation> => {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = {
        stdout: (text) => {
          out.push(text);
        },
        stderr: (text) => {
          err.push(text);
        },
      };
      // No --state-dir token and no injected runtime: the environment decides.
      const code = await runCli([...argv], io);
      return { code, text: out.join(''), stderr: err.join('') };
    };

    const originalFleetStateDir = process.env.FLEET_STATE_DIR;
    process.env.FLEET_STATE_DIR = envStateDir;
    try {
      // With FLEET_STATE_DIR set, a command without --state-dir and without an
      // injected runtime composes its runtime from the environment directory.
      const registered = await bareCli([
        'coordination',
        'register-profile',
        '--json',
        jsonArg({
          projectId: 'proj-env-1',
          displayName: 'Env State Project',
          repository: 'github.com/org/repo',
          designatedDispatcherHost: 'host-1',
          policyRevision: POLICY_REVISION,
          maxConcurrentLanes: 1,
          runnerCapabilities: {},
        }),
      ]);
      expect(registered.code).toBe(0);
      expect(jsonOf(registered)).toMatchObject({ outcome: 'registered' });

      // A profile that carries a capability is registered by a runtime that pins
      // the owner key, under a signed grant, in the same state directory; the
      // environment-composed runtime then reads the stored capability back.
      const pinnedRuntime = createFleetCliRuntime({ stateDir: envStateDir, ownerPublicKey: testOwnerPublicKey });
      const pinnedCli = async (argv: readonly string[]): Promise<Invocation> => {
        const out: string[] = [];
        const err: string[] = [];
        const io: CliIo = { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
        const code = await runCli([...argv], io, pinnedRuntime);
        return { code, text: out.join(''), stderr: err.join('') };
      };
      const grantedCapabilities = { 'scoped-worktree': true };
      const grantId = await grantWorkflowCapabilities(pinnedCli, envStateDir, 'proj-env-cap', grantedCapabilities);
      const grantedRegistration = await pinnedCli([
        'coordination',
        'register-profile',
        '--json',
        jsonArg({
          projectId: 'proj-env-cap',
          displayName: 'Env Capability Project',
          repository: 'github.com/org/repo',
          designatedDispatcherHost: 'host-1',
          policyRevision: POLICY_REVISION,
          maxConcurrentLanes: 1,
          runnerCapabilities: grantedCapabilities,
          capabilityGrantId: grantId,
        }),
      ]);
      expect(grantedRegistration.code, grantedRegistration.stderr).toBe(0);
      const capabilityRead = await bareCli([
        'coordination',
        'capabilities',
        '--json',
        jsonArg({ projectId: 'proj-env-cap', requiredCapabilities: ['scoped-worktree'] }),
      ]);
      expect(capabilityRead.code).toBe(0);
      expect(jsonOf(capabilityRead)).toMatchObject({ outcome: 'inspected', missingRequirements: [] });

      // A second fresh runtime reads the profile back from the same directory.
      const inspected = await bareCli([
        'coordination',
        'capabilities',
        '--json',
        jsonArg({ projectId: 'proj-env-1', requiredCapabilities: [] }),
      ]);
      expect(inspected.code).toBe(0);
      expect(jsonOf(inspected)).toMatchObject({
        outcome: 'inspected',
        profile: { projectId: 'proj-env-1' },
      });

      // An explicit --state-dir wins over the environment fallback and never
      // leaks into group dispatch or the command payload.
      const flagged = await bareCli([
        '--state-dir',
        flagStateDir,
        'coordination',
        'register-profile',
        '--json',
        jsonArg({
          projectId: 'proj-flag-1',
          displayName: 'Flag State Project',
          repository: 'github.com/org/repo',
          designatedDispatcherHost: 'host-1',
          policyRevision: POLICY_REVISION,
          maxConcurrentLanes: 1,
          runnerCapabilities: {},
        }),
      ]);
      expect(flagged.code).toBe(0);
      expect(jsonOf(flagged)).toMatchObject({ outcome: 'registered' });

      // The flagged profile never landed in the environment directory.
      const envDirMiss = await bareCli([
        'coordination',
        'capabilities',
        '--json',
        jsonArg({ projectId: 'proj-flag-1' }),
      ]);
      expect(envDirMiss.code).toBe(1);
      expect(jsonOf(envDirMiss)).toMatchObject({ outcome: 'not-found' });

      // --state-dir in a later position is stripped before subcommand parsing.
      const midPosition = await bareCli([
        'coordination',
        'capabilities',
        '--state-dir',
        flagStateDir,
        '--json',
        jsonArg({ projectId: 'proj-flag-1' }),
      ]);
      expect(midPosition.code).toBe(0);
      expect(jsonOf(midPosition)).toMatchObject({ outcome: 'inspected' });
    } finally {
      if (originalFleetStateDir === undefined) {
        delete process.env.FLEET_STATE_DIR;
      } else {
        process.env.FLEET_STATE_DIR = originalFleetStateDir;
      }
    }

    // Invalid --state-dir values are usage errors with exit code 2.
    const missingValue = await bareCli(['forge', 'execute', '--state-dir']);
    expect(missingValue.code).toBe(2);
    expect(missingValue.stderr).toContain('Invalid --state-dir value');

    const emptyValue = await bareCli(['work-order', 'inspect', '--state-dir', '']);
    expect(emptyValue.code).toBe(2);
    expect(emptyValue.stderr).toContain('Invalid --state-dir value');

    const flagLikeValue = await bareCli([
      'work-order',
      'inspect',
      '--state-dir',
      '--work-order-id',
      'wo-1',
    ]);
    expect(flagLikeValue.code).toBe(2);
    expect(flagLikeValue.stderr).toContain('Invalid --state-dir value');

    const nulByteValue = await bareCli(['--state-dir=bad\0path']);
    expect(nulByteValue.code).toBe(2);
    expect(nulByteValue.stderr).toContain('Invalid --state-dir value');

    const emptyInlineValue = await bareCli(['--state-dir=']);
    expect(emptyInlineValue.code).toBe(2);
    expect(emptyInlineValue.stderr).toContain('Invalid --state-dir value');
  });
});

/**
 * KEY0b fix round: the daemon branch composes its runtime from the
 * installation load result and never reads FLEET_OWNER_PUBLIC_KEY as an
 * authority. The env variable here carries the public key of the ONE keypair
 * whose private half signed the approval, while the PINNED installation key
 * is a DIFFERENT keypair, so the approval would verify only if the env
 * variable were still trusted.
 *
 * Driving the refusal through a daemon subcommand is impractical: `pause`,
 * `resume` and `status` never resolve an action authorization, and `tick`
 * needs a known merge policy with configured repositories and jobs before it
 * would reach one, so the refusal reason cannot be observed there. The tests
 * instead drive `runCli` without an injected runtime, so runCli itself
 * performs the composition the daemon branch performs for a valid load
 * result (index.ts ~880: `installation: loadResult.installation`), with the
 * pinned key read from the trusted installation file and never from the
 * environment.
 */
describe('the daemon composition reads the pinned key only from the installation (KEY0b)', () => {
  function daemonKeyPair(): { publicKeyBase64: string; privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'] } {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
      publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64'),
      privateKey,
    };
  }

  const envPair = daemonKeyPair();
  const pinnedPair = daemonKeyPair();

  const HEAD = 'b'.repeat(40);
  const PROJECT = 'proj-daemon-key0b';
  const SCOPE = 'forge:push-and-open-pr';
  const ATTEMPT = 'attempt-daemon-1';

  const jsonArg = (payload: unknown): string => JSON.stringify(payload);

  function decisionFields(grantId: string): Parameters<typeof canonicalDecisionBytes>[0] {
    return {
      requestId: 'req-daemon-key0b',
      projectId: PROJECT,
      actionScope: SCOPE,
      expectedHeadSha: HEAD,
      decisionRevision: 'dec-1',
      grantId,
      state: 'approved',
    };
  }

  it('an approval signed with the env keypair refuses as owner-key-env-mismatch when FLEET_OWNER_PUBLIC_KEY differs from the pinned key, and nothing executes', async () => {
    const daemonDir = mkdtempSync(path.join(tmpdir(), 'fleet-daemon-key0b-'));
    const stateDir = path.join(daemonDir, 'state');
    mkdirSync(path.join(stateDir, 'decisions'), { recursive: true });

    // A trusted installation file (0600 in a plain temporary directory, no
    // git checkout) pinning a DIFFERENT key than the env variable carries.
    const installationFile = path.join(daemonDir, 'fleet.json');
    writeFileSync(
      installationFile,
      `${JSON.stringify({ schemaVersion: 1, owner: { publicKey: pinnedPair.publicKeyBase64 } })}\n`,
      { mode: 0o600 },
    );

    const originalInstallationFile = process.env.FLEET_INSTALLATION_FILE;
    const originalOwnerKey = process.env.FLEET_OWNER_PUBLIC_KEY;
    process.env.FLEET_INSTALLATION_FILE = installationFile;
    process.env.FLEET_OWNER_PUBLIC_KEY = envPair.publicKeyBase64;
    try {
      // Seed an awaiting request with file-backed stores, the way the daemon
      // reads them.
      const seeder = createFleetCliRuntime({ stateDir });
      const record: CoordinationRequestRecord = {
        id: 'req-daemon-key0b',
        projectId: PROJECT,
        kind: 'action-decision',
        state: 'awaiting-decision',
        actionScope: SCOPE,
        expectedHeadSha: HEAD,
        proposalDigest: 'prop-1',
        policyRevision: 'pol-1',
        decisionRevision: null,
        grantId: null,
        consumptions: [],
        acknowledgements: [],
        deliveryStatus: 'pending',
        deliveryGapReason: null,
        revision: 1,
        createdAtIso: '2026-11-18T10:00:00.000Z',
        updatedAtIso: '2026-11-18T10:00:00.000Z',
      };
      await seeder.coordination.coordinationRequestRepository.saveRequest(record);

      // An approval signed with the private half of the env keypair: under
      // the old behaviour the env variable made this verify and authorize.
      const signature = sign(null, canonicalDecisionBytes(decisionFields('grant-daemon-1')), envPair.privateKey)
        .toString('base64');
      writeFileSync(
        path.join(stateDir, 'decisions', 'req-daemon-key0b.json'),
        `${JSON.stringify({ ...decisionFields('grant-daemon-1'), signature })}\n`,
      );

      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        [
          '--state-dir',
          stateDir,
          'coordination',
          'resolve-auth',
          '--json',
          jsonArg({
            projectId: PROJECT,
            actionScope: SCOPE,
            expectedHeadSha: HEAD,
            attemptId: ATTEMPT,
          }),
        ],
        { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
      );
      // The env keypair signed the approval and the env variable carries its
      // public key, yet the pinned key differs: the resolve stays blocked.
      expect(code).toBe(1);
      expect(jsonOf({ code, text: out.join(''), stderr: err.join('') })).toEqual({
        outcome: 'blocked',
        reason: 'owner-key-env-mismatch',
      });

      // Nothing executed: the record is untouched and no grant was issued.
      const after = await seeder.coordination.coordinationRequestRepository.findRequestByGrantId('grant-daemon-1');
      expect(after).toBeNull();
      const stillAwaiting = await seeder.coordination.coordinationRequestRepository.listRequests(PROJECT);
      expect(stillAwaiting).toHaveLength(1);
      expect(stillAwaiting[0]?.state).toBe('awaiting-decision');
      expect(stillAwaiting[0]?.grantId).toBeNull();
      expect(stillAwaiting[0]?.consumptions).toHaveLength(0);
    } finally {
      if (originalInstallationFile !== undefined) {
        process.env.FLEET_INSTALLATION_FILE = originalInstallationFile;
      } else {
        delete process.env.FLEET_INSTALLATION_FILE;
      }
      if (originalOwnerKey !== undefined) {
        process.env.FLEET_OWNER_PUBLIC_KEY = originalOwnerKey;
      } else {
        delete process.env.FLEET_OWNER_PUBLIC_KEY;
      }
      rmSync(daemonDir, { recursive: true, force: true });
    }
  });

  it('the mirror case: an approval signed with the PINNED keypair authorizes through the same composition', async () => {
    const daemonDir = mkdtempSync(path.join(tmpdir(), 'fleet-daemon-key0b-'));
    const stateDir = path.join(daemonDir, 'state');
    mkdirSync(path.join(stateDir, 'decisions'), { recursive: true });

    const installationFile = path.join(daemonDir, 'fleet.json');
    writeFileSync(
      installationFile,
      `${JSON.stringify({ schemaVersion: 1, owner: { publicKey: pinnedPair.publicKeyBase64 } })}\n`,
      { mode: 0o600 },
    );

    const originalInstallationFile = process.env.FLEET_INSTALLATION_FILE;
    const originalOwnerKey = process.env.FLEET_OWNER_PUBLIC_KEY;
    process.env.FLEET_INSTALLATION_FILE = installationFile;
    delete process.env.FLEET_OWNER_PUBLIC_KEY;
    try {
      const seeder = createFleetCliRuntime({ stateDir });
      const record: CoordinationRequestRecord = {
        id: 'req-daemon-key0b',
        projectId: PROJECT,
        kind: 'action-decision',
        state: 'awaiting-decision',
        actionScope: SCOPE,
        expectedHeadSha: HEAD,
        proposalDigest: 'prop-1',
        policyRevision: 'pol-1',
        decisionRevision: null,
        grantId: null,
        consumptions: [],
        acknowledgements: [],
        deliveryStatus: 'pending',
        deliveryGapReason: null,
        revision: 1,
        createdAtIso: '2026-11-18T10:00:00.000Z',
        updatedAtIso: '2026-11-18T10:00:00.000Z',
      };
      await seeder.coordination.coordinationRequestRepository.saveRequest(record);

      // The attempt the resolve binds the grant to (CO24f): it must exist,
      // belong to the project and be collected at the requested head.
      await seeder.execution.workOrderRepository.saveWorkOrder({
        id: 'wo-daemon-1',
        projectId: PROJECT,
        taskId: 'task-daemon-1',
        laneId: 'lane-daemon-1',
        repository: 'github.com/org/repo',
        state: 'approved',
        revision: 1,
        baseCommit: '0'.repeat(40),
        ownedPaths: ['src/'],
        policyRevision: 'pol-1',
        prerequisiteWorkOrderIds: [],
        createdAtIso: '2026-11-18T09:00:00.000Z',
        updatedAtIso: '2026-11-18T09:00:00.000Z',
      });
      await seeder.execution.attemptRepository.saveAttempt({
        id: ATTEMPT,
        workOrderId: 'wo-daemon-1',
        kind: 'initial',
        fixNumber: 0,
        priorAttemptId: null,
        state: 'collected',
        outcome: 'done',
        baseCommit: '0'.repeat(40),
        worktreePath: '/tmp/worktree-daemon',
        briefDigest: 'digest-1',
        briefPackagePath: null,
        sessionId: null,
        completionReceipt: null,
        artifacts: {
          headCommit: HEAD,
          commitsSinceBase: [HEAD],
          collectedArtifactPaths: ['/tmp/patch.diff'],
          notes: 'present',
        },
        createdAtIso: '2026-11-18T09:30:00.000Z',
        updatedAtIso: '2026-11-18T09:30:00.000Z',
      });

      // The same awaiting request, approved with the PINNED keypair.
      const signature = sign(null, canonicalDecisionBytes(decisionFields('grant-daemon-2')), pinnedPair.privateKey)
        .toString('base64');
      writeFileSync(
        path.join(stateDir, 'decisions', 'req-daemon-key0b.json'),
        `${JSON.stringify({ ...decisionFields('grant-daemon-2'), signature })}\n`,
      );

      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        [
          '--state-dir',
          stateDir,
          'coordination',
          'resolve-auth',
          '--json',
          jsonArg({
            projectId: PROJECT,
            actionScope: SCOPE,
            expectedHeadSha: HEAD,
            attemptId: ATTEMPT,
          }),
        ],
        { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
      );
      expect(code).toBe(0);
      expect(jsonOf({ code, text: out.join(''), stderr: err.join('') })).toMatchObject({
        outcome: 'authorized',
        grantId: 'grant-daemon-2',
      });
    } finally {
      if (originalInstallationFile !== undefined) {
        process.env.FLEET_INSTALLATION_FILE = originalInstallationFile;
      } else {
        delete process.env.FLEET_INSTALLATION_FILE;
      }
      if (originalOwnerKey !== undefined) {
        process.env.FLEET_OWNER_PUBLIC_KEY = originalOwnerKey;
      } else {
        delete process.env.FLEET_OWNER_PUBLIC_KEY;
      }
      rmSync(daemonDir, { recursive: true, force: true });
    }
  });

  /**
   * KEY0b fix round 3: drives the daemon branch's composition
   * (index.ts ~879-893) for the three load results the brief names, with
   * FLEET_OWNER_PUBLIC_KEY set to a REAL key and an approval signed with that
   * env key's matching private key. In every case the load result must stop
   * the env key from ever becoming the pinned key, so the resolve refuses as
   * `owner-key-unpinned`, the env-signed approval is never verified, and
   * nothing executes. The `prepare` callback writes the installation file and
   * composes the runtime exactly as the daemon branch composes it for that
   * load result.
   */
  async function daemonBranchUnpinnedCase(
    grantId: string,
    prepare: (daemonDir: string, stateDir: string) => Promise<FleetCliRuntime>,
  ): Promise<void> {
    const daemonDir = mkdtempSync(path.join(tmpdir(), 'fleet-daemon-key0b-'));
    const stateDir = path.join(daemonDir, 'state');
    mkdirSync(path.join(stateDir, 'decisions'), { recursive: true });

    const originalInstallationFile = process.env.FLEET_INSTALLATION_FILE;
    const originalOwnerKey = process.env.FLEET_OWNER_PUBLIC_KEY;
    process.env.FLEET_OWNER_PUBLIC_KEY = envPair.publicKeyBase64;
    try {
      // Seed an awaiting request, the way the daemon would find one.
      const seeder = createFleetCliRuntime({ stateDir });
      const record: CoordinationRequestRecord = {
        id: 'req-daemon-key0b',
        projectId: PROJECT,
        kind: 'action-decision',
        state: 'awaiting-decision',
        actionScope: SCOPE,
        expectedHeadSha: HEAD,
        proposalDigest: 'prop-1',
        policyRevision: 'pol-1',
        decisionRevision: null,
        grantId: null,
        consumptions: [],
        acknowledgements: [],
        deliveryStatus: 'pending',
        deliveryGapReason: null,
        revision: 1,
        createdAtIso: '2026-11-18T10:00:00.000Z',
        updatedAtIso: '2026-11-18T10:00:00.000Z',
      };
      await seeder.coordination.coordinationRequestRepository.saveRequest(record);

      // An approval signed with the private half of the env keypair: under the
      // old behaviour the env variable made this verify and authorize.
      const signature = sign(null, canonicalDecisionBytes(decisionFields(grantId)), envPair.privateKey)
        .toString('base64');
      writeFileSync(
        path.join(stateDir, 'decisions', 'req-daemon-key0b.json'),
        `${JSON.stringify({ ...decisionFields(grantId), signature })}\n`,
      );

      const daemonRuntime = await prepare(daemonDir, stateDir);
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        [
          '--state-dir',
          stateDir,
          'coordination',
          'resolve-auth',
          '--json',
          jsonArg({
            projectId: PROJECT,
            actionScope: SCOPE,
            expectedHeadSha: HEAD,
            attemptId: ATTEMPT,
          }),
        ],
        { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
        daemonRuntime,
      );
      // The env variable carries a real key and it signed the approval, yet
      // the env key is NEVER an authority: the resolve stays blocked as
      // unpinned.
      expect(code).toBe(1);
      expect(jsonOf({ code, text: out.join(''), stderr: err.join('') })).toEqual({
        outcome: 'blocked',
        reason: 'owner-key-unpinned',
      });

      // Nothing executed: no grant was issued and the record is untouched.
      const after = await seeder.coordination.coordinationRequestRepository.findRequestByGrantId(grantId);
      expect(after).toBeNull();
      const stillAwaiting = await seeder.coordination.coordinationRequestRepository.listRequests(PROJECT);
      expect(stillAwaiting).toHaveLength(1);
      expect(stillAwaiting[0]?.state).toBe('awaiting-decision');
      expect(stillAwaiting[0]?.grantId).toBeNull();
      expect(stillAwaiting[0]?.consumptions).toHaveLength(0);
    } finally {
      if (originalInstallationFile !== undefined) {
        process.env.FLEET_INSTALLATION_FILE = originalInstallationFile;
      } else {
        delete process.env.FLEET_INSTALLATION_FILE;
      }
      if (originalOwnerKey !== undefined) {
        process.env.FLEET_OWNER_PUBLIC_KEY = originalOwnerKey;
      } else {
        delete process.env.FLEET_OWNER_PUBLIC_KEY;
      }
      rmSync(daemonDir, { recursive: true, force: true });
    }
  }

  it('an invalid installation load result composes without a pinned key: the env-signed approval refuses as owner-key-unpinned and nothing executes', async () => {
    await daemonBranchUnpinnedCase('grant-daemon-a', async (daemonDir, stateDir) => {
      // (a) loadInstallation() returns `invalid`: malformed JSON.
      const installationFile = path.join(daemonDir, 'fleet.json');
      writeFileSync(installationFile, '{ not json\n', { mode: 0o600 });
      process.env.FLEET_INSTALLATION_FILE = installationFile;
      const loadResult = loadInstallation();
      expect(loadResult.status).toBe('invalid');
      // The daemon branch's own load-and-compose step performs the load
      // itself: `composeDaemonRuntimeFromInstallation` (called by index.ts
      // ~880) reads the real installation file, sees the invalid load result,
      // and composes WITHOUT an installation, so no pinned key exists at all.
      return composeDaemonRuntimeFromInstallation(stateDir, () => {});
    });
  });

  it('an untrusted installation load result composes without a pinned key: the env-signed approval refuses as owner-key-unpinned and nothing executes', async () => {
    await daemonBranchUnpinnedCase('grant-daemon-b', async (daemonDir, stateDir) => {
      // (b) loadInstallation() returns `invalid` with
      // `owner-key-installation-untrusted`: a group-writable installation file
      // carrying an owner section.
      const installationFile = path.join(daemonDir, 'fleet.json');
      writeFileSync(
        installationFile,
        `${JSON.stringify({ schemaVersion: 1, owner: { publicKey: envPair.publicKeyBase64 } })}\n`,
      );
      chmodSync(installationFile, 0o664);
      process.env.FLEET_INSTALLATION_FILE = installationFile;
      const loadResult = loadInstallation();
      expect(loadResult.status).toBe('invalid');
      expect(
        loadResult.status === 'invalid' ? loadResult.errors.join(' ') : '',
      ).toContain('owner-key-installation-untrusted');
      // index.ts ~880: an untrusted load result is still `invalid`, so the
      // daemon branch's own load-and-compose step composes WITHOUT an
      // installation and the untrusted file's owner key is never parsed as
      // the pinned key.
      return composeDaemonRuntimeFromInstallation(stateDir, () => {});
    });
  });

  it('a valid installation with NO owner section composes with no pinned key: the env-signed approval refuses as owner-key-unpinned and nothing executes', async () => {
    await daemonBranchUnpinnedCase('grant-daemon-c', async (daemonDir, stateDir) => {
      // (c) a valid installation file that carries NO owner section: the env
      // variable is set, but there is no pinned key to compare it against.
      const installationFile = path.join(daemonDir, 'fleet.json');
      writeFileSync(installationFile, `${JSON.stringify({ schemaVersion: 1 })}\n`, { mode: 0o600 });
      process.env.FLEET_INSTALLATION_FILE = installationFile;
      const loadResult = loadInstallation();
      expect(loadResult.status === 'invalid' ? loadResult.errors : []).toEqual([]);
      if (loadResult.status === 'invalid') {
        throw new Error('the no-owner installation file must load');
      }
      // index.ts ~887: a valid load result composes WITH the installation,
      // whose owner section (and therefore pinned key) is absent; the daemon
      // branch's own load-and-compose step performs that load itself.
      return composeDaemonRuntimeFromInstallation(stateDir, () => {});
    });
  });
});
