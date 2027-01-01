// `work-order register --brief-request`: a brief the start would refuse is refused before the order is registered.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { seedProfile } from '../../__tests__/capability-grant-fixture.js';
import { createFleetCliRuntime, type FleetCliRuntime } from '../../composition.js';
import { CliUsageError } from '../payload.js';
import { workOrderCommands } from '../work-order.js';

const REPOSITORY = 'https://github.com/martinkrakowski/fleet-waves.git';
const REQUEST = {
  workOrderId: 'wo-example-1',
  projectId: 'proj-1',
  taskId: 'task-1',
  laneId: 'lane-1',
  repository: REPOSITORY,
  baseCommit: '1'.repeat(40),
  ownedPaths: ['apps/api/test/board-composition.test.ts'],
  policyRevision: 'pol-1',
};

/** The recorded command list of a brief that registered and was then refused at its start. */
const RECORDED_SPEC = {
  commitRequired: true,
  diffCheck: true,
  commands: [
    { argv: ['corepack', 'yarn', 'install', '--immutable'] },
    { argv: ['node', 'scripts/check-turbo-env.mjs'] },
    { argv: ['yarn', 'build', '--concurrency=4', '--force'] },
    { argv: ['yarn', 'typecheck', '--concurrency=4', '--force'] },
    { argv: ['yarn', 'lint', '--concurrency=4', '--force'] },
    { argv: ['yarn', 'lint:arch'] },
    { argv: ['yarn', 'sync:check'] },
    { argv: ['yarn', 'workspace', '@fleet/api', 'test', 'apps/api/server/wiring/__tests__/board-lane-route.test.ts'] },
    { argv: ['yarn', 'workspace', '@fleet/api', 'test', 'apps/api/server/wiring/__tests__/route-scopes.test.ts'] },
    { argv: ['yarn', 'workspace', '@fleet/api', 'test', 'apps/api/server/wiring/__tests__/route-snapshot.test.ts'] },
    { argv: ['yarn', 'workspace', '@fleet/api', 'test', 'apps/api/server/wiring/__tests__/board-route.test.ts'] },
    { argv: ['yarn', 'workspace', '@fleet/api', 'test', 'apps/api/test/board-composition.test.ts'] },
  ],
};
const INSIDE_SPEC = {
  ...RECORDED_SPEC,
  commands: RECORDED_SPEC.commands.map(({ argv }) => ({ argv: argv.map((arg) => arg.replace(/^apps\/api\//, '')) })),
};

const brief = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...REQUEST,
  modelAssignment: { model: 'model-1', variant: 'default', fallbackModel: 'model-2', seatTool: 'opencode' },
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'model-1', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'model-1', tool: 'opencode' }],
    review: [],
  },
  independentReviewer: 'reviewer-1',
  allowedPathPrefixes: REQUEST.ownedPaths,
  permissions: [],
  acceptanceSpec: INSIDE_SPEC,
  stepLimit: 60,
  timeLimitSeconds: 5400,
  resourceBounds: {},
  expectedArtifacts: [],
  ownerDecisionReferences: [],
  contextDecisions: [],
  prNotes: { hardToUndo: 'None', assumptions: 'None', challengeThis: 'None' },
  ...over,
});

describe('work-order register --brief-request', () => {
  let stateDir: string;
  let runtime: FleetCliRuntime;

  beforeEach(async () => {
    stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-brief-request-'));
    runtime = createFleetCliRuntime({ stateDir });
    const profile = await seedProfile(runtime, {
      projectId: 'proj-1',
      displayName: 'Example Project',
      repository: REPOSITORY,
      designatedDispatcherHost: 'host-example',
      policyRevision: 'pol-1',
      maxConcurrentLanes: 2,
      runnerCapabilities: { 'scoped-worktree': true, networkEgressRestricted: true },
    });
    expect(profile.outcome).toBe('registered');
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  const register = async (content: unknown, over: Record<string, unknown> = {}): Promise<unknown> => {
    const file = path.join(stateDir, 'brief-request.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
    return workOrderCommands.register({ ...REQUEST, ...over, briefRequest: file }, runtime);
  };
  const stored = () => runtime.execution.workOrderRepository.findWorkOrderById(REQUEST.workOrderId);

  it('refuses a recorded brief the start refuses, and registers and holds nothing', async () => {
    expect(await register(brief({ acceptanceSpec: RECORDED_SPEC }))).toEqual({
      outcome: 'refused',
      reason:
        'brief-rejected: acceptanceSpec command 8 names a test file by its repository path; use server/wiring/__tests__/board-lane-route.test.ts',
    });
    expect(await stored()).toBeNull();
    expect(await runtime.execution.listHeldWorkOrders.listHeldWorkOrders({})).toMatchObject({ held: [] });
  });

  it('keeps the predecessor of an order it refuses', async () => {
    await workOrderCommands.register({ ...REQUEST }, runtime);
    const next = { workOrderId: 'wo-example-2', supersedesWorkOrderId: REQUEST.workOrderId, retirePredecessor: true };
    expect(await register(brief({ workOrderId: 'wo-example-2', acceptanceSpec: RECORDED_SPEC }), next)).toMatchObject({ outcome: 'refused' });
    expect(await stored()).toMatchObject({ state: 'approved', revision: 1 });
    expect(await register(brief({ workOrderId: 'wo-example-2' }), next)).toMatchObject({ outcome: 'registered' });
    expect(await stored()).toMatchObject({ state: 'stopped' });
  });

  it('leaves a project without a profile to the answer of the registration itself', async () => {
    const own = await workOrderCommands.register({ ...REQUEST, projectId: 'proj-2' }, runtime);
    expect(own).not.toMatchObject({ outcome: 'registered' });
    expect(await register(brief({ projectId: 'proj-2', acceptanceSpec: RECORDED_SPEC }), { projectId: 'proj-2' })).toEqual(own);
  });

  it('registers the same brief once its test files are named inside the package', async () => {
    expect(await register(brief())).toMatchObject({ outcome: 'registered' });
    expect(await stored()).toMatchObject({ state: 'approved' });
  });

  it('registers as before when no brief request is named', async () => {
    expect(await workOrderCommands.register({ ...REQUEST }, runtime)).toMatchObject({ outcome: 'registered' });
  });

  it('is a usage error for a file that is no brief request of this order', async () => {
    for (const content of ['{', '[]', 'null', ' '.repeat(262_145), brief({ workOrderId: 'wo-other' }), brief({ projectId: 'proj-2' })]) {
      await expect(register(content)).rejects.toThrow(CliUsageError);
    }
    for (const briefRequest of [true, '', path.join(stateDir, 'missing.json')]) {
      await expect(workOrderCommands.register({ ...REQUEST, briefRequest }, runtime)).rejects.toThrow(CliUsageError);
    }
    expect(await stored()).toBeNull();
  });
});
