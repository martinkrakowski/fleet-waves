// Lane SR5a: the CLI surface for `brief prepare --firstPassSeat auto`. The
// flag is validated at the boundary (only `auto`), requires a seat plan,
// needs no --seatTool/--model, and an exhausted commit surfaces as exit 1.

import { describe, expect, it } from 'vitest';

import { runCli, type CliIo } from '../index.js';
import { createFleetCliRuntime } from '../composition.js';
import type { FleetInstallation } from '@fleet/installation';

function capturingIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { stdout: (t) => stdout.push(t), stderr: (t) => stderr.push(t) },
    stdout,
    stderr,
  };
}

function makeInstallation(): FleetInstallation {
  return {
    schemaVersion: 2,
    forge: { mode: 'none' },
    seats: [
      { id: 'impl-a', tool: 'opencode', model: 'acme/minimax-m3.1-flash', roles: ['implementer'], costClass: 'paid' },
      { id: 'impl-b', tool: 'opencode', model: 'acme/argon-4', roles: ['implementer'], costClass: 'paid' },
      { id: 'rev-a', tool: 'opencode', model: 'acme/grok-4.7', roles: ['reviewer'], costClass: 'paid' },
    ],
    chains: {
      implementer: [{ seatId: 'impl-a' }],
      fix: [{ seatId: 'impl-b' }],
      reviewer: [{ seatId: 'rev-a' }],
    },
  };
}

function briefArgs(extra: string[] = []): string[] {
  return [
    'brief',
    'prepare',
    '--workOrderId',
    'wo-sr5a',
    '--projectId',
    'proj-sr5a',
    '--taskId',
    'task-sr5a',
    '--laneId',
    'lane-sr5a',
    '--repository',
    'github.com/org/repo',
    '--baseCommit',
    'abc123',
    '--policyRevision',
    'pol-1',
    '--ownedPaths',
    'src/',
    '--allowedPathPrefixes',
    '["src/"]',
    '--independentReviewer',
    'reviewer-model',
    ...extra,
  ];
}

interface CapturedBriefRequest {
  firstPassSeat?: string;
  modelAssignment?: { model?: string; variant?: string; seatTool?: string };
  seatPlan?: unknown;
}

interface StubPrepareBrief {
  prepareBriefPackage(
    req: CapturedBriefRequest,
  ): Promise<{ outcome: 'prepared' | 'rejected'; reason?: string }>;
}

function stubPrepare(
  runtime: ReturnType<typeof createFleetCliRuntime>,
  answer: { outcome: 'prepared' | 'rejected'; reason?: string } = { outcome: 'prepared' },
) {
  let captured: CapturedBriefRequest | undefined;
  const stub = runtime.execution.prepareBriefPackage as unknown as StubPrepareBrief;
  stub.prepareBriefPackage = async (req) => {
    captured = req;
    return answer;
  };
  return { captured: () => captured };
}

describe('brief prepare --firstPassSeat', () => {
  it('auto with a seat plan succeeds without --seatTool or --model and passes firstPassSeat auto', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { captured } = stubPrepare(rt);
    const { io } = capturingIo();
    const code = await runCli(
      briefArgs(['--seatPlanFromInstallation', '--firstPassSeat', 'auto']),
      io,
      rt,
    );
    expect(code).toBe(0);
    expect(captured()?.firstPassSeat).toBe('auto');
    expect(captured()?.seatPlan).toBeDefined();
    expect(captured()?.modelAssignment?.model).toBe('');
  });

  it('rejects an unknown --firstPassSeat value with a usage error (exit 2)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    stubPrepare(rt);
    const { io, stderr } = capturingIo();
    const code = await runCli(briefArgs(['--firstPassSeat', 'foo']), io, rt);
    expect(code).toBe(2);
    expect(stderr.join('')).toContain("brief prepare --firstPassSeat accepts only 'auto'");
  });

  it('rejects --firstPassSeat auto without a seat plan with a usage error (exit 2)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    stubPrepare(rt);
    const { io, stderr } = capturingIo();
    const code = await runCli(briefArgs(['--firstPassSeat', 'auto']), io, rt);
    expect(code).toBe(2);
    expect(stderr.join('')).toContain('--firstPassSeat auto requires a seat plan');
  });

  it('an exhausted seat commit surfaces as exit 1', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    stubPrepare(rt, { outcome: 'rejected', reason: 'seat commit exhausted: no seat' });
    const { io, stdout } = capturingIo();
    const code = await runCli(
      briefArgs(['--seatPlanFromInstallation', '--firstPassSeat', 'auto']),
      io,
      rt,
    );
    expect(code).toBe(1);
    expect(stdout.join('')).toContain('seat commit exhausted');
  });
});
