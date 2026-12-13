// Api review telemetry wiring (APIRV3d): one allow-listed `review` span per api
// review call reaches the run-telemetry port, and no telemetry condition ever
// changes the review or the command's exit code.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiReviewGenerate, ApiReviewTelemetryEvent, EvidenceAssessmentRecord } from '@fleet/evidence-and-acceptance';
import type { FleetInstallation, ResolvedTelemetryPolicy } from '@fleet/installation';
import {
  RUN_TELEMETRY_ATTRIBUTES,
  type AttemptRecord,
  type RunTelemetryPort,
  type RunTelemetrySendResult,
  type TelemetrySpan,
} from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { composeTelemetry } from '../composition/telemetry.js';
import { runCli, type CliIo } from '../index.js';

const SALT = '0123456789abcdef'.repeat(4);
const ATTEMPT_ID = 'att-apirv3d';
const PROJECT_ID = 'proj-apirv3d';
const ASSESSMENT_ID = 'assessment-att-apirv3d';
const IMPLEMENTER_MODEL = 'example-provider/glm-5.3';
const REVIEWER_MODEL = 'example-vendor/review-1';
const CANARY_DIFF = 'CANARY-DIFF-TEXT';
const CANARY_URL = 'canary-proxy.invalid';
const CANARY_BRIEF = 'CANARY-BRIEF-TEXT';
const CANARY_FINDING = 'CANARY-FINDING-SUMMARY';

const EXPORTED = { state: 'exported', route: 'collector' } as const;

function exportedResult(spans: readonly TelemetrySpan[]): RunTelemetrySendResult {
  return { dispositions: spans.map((span) => ({ spanId: span.spanId, disposition: EXPORTED })), errorKind: null };
}

function policy(overrides: Partial<ResolvedTelemetryPolicy> = {}): ResolvedTelemetryPolicy {
  return {
    enabled: true,
    projectName: 'example-project',
    route: 'collector',
    sampleRatio: 1,
    sendCost: true,
    includeDryRun: true,
    projectAliases: {},
    salt: SALT,
    ...overrides,
  };
}

function event(overrides: Partial<ApiReviewTelemetryEvent> = {}): ApiReviewTelemetryEvent {
  return {
    model: 'example-vendor/review-1',
    attemptId: ATTEMPT_ID,
    kind: 'code-review',
    outcome: 'ok',
    result: 'pass',
    inputTokens: 10,
    outputTokens: 5,
    wallSeconds: 1.5,
    nowIso: '2026-12-12T10:00:00.000Z',
    ...overrides,
  };
}

function recordingPort(result?: RunTelemetrySendResult | (() => Promise<RunTelemetrySendResult>)) {
  const spans: TelemetrySpan[] = [];
  let calls = 0;
  const port: RunTelemetryPort = {
    send: async (batch) => {
      calls += 1;
      spans.push(...batch);
      if (result === undefined) {
        return exportedResult(batch);
      }
      return typeof result === 'function' ? result() : result;
    },
  };
  return { port, spans, calls: () => calls };
}

describe('recordApiReviewSpan', () => {
  it('sends one closed review span with only allow-listed attributes and reports sent', async () => {
    const { port, spans } = recordingPort();
    const { telemetry } = composeTelemetry({ policy: policy(), env: {}, telemetryPort: port });
    await expect(telemetry.recordApiReviewSpan(event())).resolves.toBe('sent');
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe('review');
    expect(span.attributes).toMatchObject({
      'fleet.seat.tool': 'api',
      'fleet.seat.billing': 'metered',
      'fleet.seat.model': 'example-vendor/review-1',
      'fleet.outcome': 'ok',
      'fleet.review.kind': 'code-review',
      'fleet.review.result': 'pass',
    });
    const allowed = Object.keys(RUN_TELEMETRY_ATTRIBUTES);
    expect(Object.keys(span.attributes).every((key) => allowed.includes(key))).toBe(true);
  });

  it('two calls for one event produce two distinct span ids', async () => {
    const { port, spans } = recordingPort();
    const { telemetry } = composeTelemetry({ policy: policy(), env: {}, telemetryPort: port });
    await telemetry.recordApiReviewSpan(event());
    await telemetry.recordApiReviewSpan(event());
    expect(spans).toHaveLength(2);
    expect(spans[0]!.spanId).not.toBe(spans[1]!.spanId);
  });

  it('skipped without a salt, with telemetry off, and sends nothing', async () => {
    for (const p of [policy({ salt: null }), policy({ enabled: false })]) {
      const { port, spans } = recordingPort();
      const { telemetry } = composeTelemetry({ policy: p, env: {}, telemetryPort: port });
      await expect(telemetry.recordApiReviewSpan(event())).resolves.toBe('skipped');
      expect(spans).toEqual([]);
    }
  });

  it('refused for an event the span builder rejects, failed for a port that reports a send error', async () => {
    const rejecting = recordingPort();
    const a = composeTelemetry({ policy: policy(), env: {}, telemetryPort: rejecting.port });
    await expect(a.telemetry.recordApiReviewSpan(event({ wallSeconds: -1 }))).resolves.toBe('refused');
    expect(rejecting.spans).toEqual([]);
    const erroring = recordingPort({ dispositions: [], errorKind: 'network' as never });
    const b = composeTelemetry({ policy: policy(), env: {}, telemetryPort: erroring.port });
    await expect(b.telemetry.recordApiReviewSpan(event())).resolves.toBe('failed');
  });

  it('a pending disposition is skipped and a rejected one is refused, never sent', async () => {
    const pending = recordingPort({ dispositions: [{ spanId: 'x', disposition: { state: 'pending' } }], errorKind: null });
    const a = composeTelemetry({ policy: policy(), env: {}, telemetryPort: pending.port });
    await expect(a.telemetry.recordApiReviewSpan(event())).resolves.toBe('skipped');
    const rejected = recordingPort({
      dispositions: [{ spanId: 'x', disposition: { state: 'rejected', reason: 'invalid' as never } }],
      errorKind: null,
    });
    const b = composeTelemetry({ policy: policy(), env: {}, telemetryPort: rejected.port });
    await expect(b.telemetry.recordApiReviewSpan(event())).resolves.toBe('refused');
    const empty = recordingPort({ dispositions: [], errorKind: null });
    const c = composeTelemetry({ policy: policy(), env: {}, telemetryPort: empty.port });
    await expect(c.telemetry.recordApiReviewSpan(event())).resolves.toBe('skipped');
  });

  it('failed when the port throws or rejects, with no error text', async () => {
    for (const send of [
      () => {
        throw new Error('CANARY-SEND-ERROR');
      },
      () => Promise.reject(new Error('CANARY-SEND-ERROR')),
    ]) {
      const { telemetry } = composeTelemetry({ policy: policy(), env: {}, telemetryPort: { send } as never });
      await expect(telemetry.recordApiReviewSpan(event())).resolves.toBe('failed');
    }
  });

  it('failed, not hung, when the port never answers', async () => {
    vi.useFakeTimers();
    try {
      const { port } = recordingPort(() => new Promise<RunTelemetrySendResult>(() => {}));
      const { telemetry } = composeTelemetry({ policy: policy(), env: {}, telemetryPort: port });
      const pending = telemetry.recordApiReviewSpan(event());
      await vi.advanceTimersByTimeAsync(2500);
      await expect(pending).resolves.toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('api review through the real runtime', () => {
  let stateDir: string;
  let repoDir: string;

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  const git = (args: string[]): string => String(execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' })).trim();

  function installation(): FleetInstallation {
    return {
      schemaVersion: 2,
      hosts: {
        'this-machine': {
          transport: 'local',
          worktreeRoot: repoDir,
          tmpDir: path.join(repoDir, '.tmp'),
          roles: ['orchestrator', 'lane-runner', 'verifier'],
          runner: {
            kind: 'opencode',
            port: 46000,
            capabilities: {
              networkEgressRestricted: false,
              cpuAndMemoryLimited: false,
              processTreeTermination: false,
              filesystemScope: 'inherited-directory',
            },
          },
        },
      },
      tools: ['opencode', 'api'],
      seats: [
        {
          id: 'implementer', tool: 'opencode', model: IMPLEMENTER_MODEL, agent: 'example-agent',
          roles: ['implementer'], costClass: 'plan-quota',
        },
        { id: 'reviewer', tool: 'api', model: REVIEWER_MODEL, roles: ['reviewer'], costClass: 'paid' },
      ],
      chains: { implementer: [{ seatId: 'implementer' }], reviewer: [{ seatId: 'reviewer' }] },
      forge: { mode: 'none' },
      policy: { telemetry: { enabled: true, salt: SALT } },
    } as unknown as FleetInstallation;
  }

  async function review(options: { telemetryPort?: RunTelemetryPort; generate?: ApiReviewGenerate } = {}) {
    repoDir = mkdtempSync(path.join(tmpdir(), 'fleet-apirv3d-repo-'));
    stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-apirv3d-state-'));
    git(['init', '-q']);
    git(['config', 'user.email', 'lane@example.invalid']);
    git(['config', 'user.name', 'lane']);
    writeFileSync(path.join(repoDir, 'a.txt'), 'one\n');
    git(['add', 'a.txt']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    writeFileSync(path.join(repoDir, 'a.txt'), `${CANARY_DIFF}\n`);
    git(['commit', '-q', '-am', 'change']);
    const head = git(['rev-parse', 'HEAD']);
    const runtime = createFleetCliRuntime({
      stateDir,
      installation: installation(),
      env: { FLEET_REVIEW_API_BASE_URL: `http://${CANARY_URL}:9/v1`, FLEET_REVIEW_API_SCHEMA: 'json-object' },
      reviewApiGenerate: options.generate ?? (async () => ({ object: { result: 'pass', findings: [] }, readOnly: true })),
      ...(options.telemetryPort !== undefined ? { telemetryPort: options.telemetryPort } : {}),
    });
    const attempt: AttemptRecord = {
      id: ATTEMPT_ID, workOrderId: 'wo-apirv3d', kind: 'initial', fixNumber: 0, priorAttemptId: null,
      worktreePath: repoDir, baseCommit: base, state: 'collected', outcome: 'done', briefDigest: 'digest',
      briefPackagePath: null, sessionId: 'session', completionReceipt: null,
      artifacts: { headCommit: head, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'missing' },
      runner: {
        kind: 'opencode', remotePort: 46000, host: null, hostName: 'this-machine', agent: 'example-agent',
        model: IMPLEMENTER_MODEL, variant: null,
      },
      createdAtIso: '2026-10-27T08:00:00.000Z', updatedAtIso: '2026-10-27T08:30:00.000Z',
    } as AttemptRecord;
    await runtime.execution.attemptRepository.saveAttempt(attempt);
    const assessment: EvidenceAssessmentRecord = {
      id: ASSESSMENT_ID, projectId: PROJECT_ID, attemptId: ATTEMPT_ID, candidateHeadSha: head,
      policyRevision: 'policy-1', implementerModel: IMPLEMENTER_MODEL, requiredChecks: [], state: 'pending',
      verificationReceipts: [], reviewReceipts: [], findingDispositions: [], acceptanceReceiptId: null,
      blockers: [], revision: 0, updatedAtIso: '2026-10-27T08:30:00.000Z',
    };
    await runtime.evidence.evidenceAssessmentRepository.saveAssessment(assessment);
    const out: string[] = [];
    const io: CliIo = { stdout: (t) => void out.push(t), stderr: () => {} };
    const code = await runCli(
      ['evidence', 'request-review', '--json', JSON.stringify({
        assessmentId: ASSESSMENT_ID, projectId: PROJECT_ID, attemptId: ATTEMPT_ID, candidateHeadSha: head,
        policyRevision: 'policy-1', reviewerModel: REVIEWER_MODEL, requestId: 'req-1', kind: 'code-review', briefText: CANARY_BRIEF,
      })],
      io,
      runtime,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const parsed = JSON.parse(out.join('')) as { outcome: string; receipt?: { result: string } };
    return { code, outcome: parsed.outcome, result: parsed.receipt?.result };
  }

  it('an api review sends exactly one review span and leaks neither the diff nor the endpoint', async () => {
    const { port, spans, calls } = recordingPort();
    const run = await review({
      telemetryPort: port,
      generate: async () => ({
        object: { result: 'fail', findings: [{ severity: 'major', summary: CANARY_FINDING, filePath: null, line: null }] },
        readOnly: true,
      }),
    });
    expect(run).toMatchObject({ code: 0, outcome: 'reviewed', result: 'fail' });
    expect(calls()).toBe(1);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).toMatchObject({ 'fleet.seat.tool': 'api', 'fleet.outcome': 'ok' });
    const text = JSON.stringify(spans[0]);
    expect(text).not.toContain(CANARY_DIFF);
    expect(text).not.toContain(CANARY_URL);
    expect(text).not.toContain(CANARY_BRIEF);
    expect(text).not.toContain(CANARY_FINDING);
  });

  it('a sender that throws or never answers leaves the review and the exit code unchanged', async () => {
    const baseline = await review({});
    for (const send of [
      () => {
        throw new Error('boom');
      },
      () => new Promise<RunTelemetrySendResult>(() => {}),
    ]) {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
      const run = await review({ telemetryPort: { send } as never });
      expect(run).toEqual(baseline);
    }
  });
});
