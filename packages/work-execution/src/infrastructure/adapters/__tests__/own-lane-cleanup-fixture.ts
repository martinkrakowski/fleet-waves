/** One finished run whose lane folder is a git repository of its own, with real git and in-memory stores. */
import * as path from 'node:path';
import { expect } from 'vitest';

import type { ActionJournalEntryRecord, AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReapLaneWorktreesDependencies } from '../../../application/use-cases/ReapLaneWorktreesUseCase.use-case.js';
import { LaneArchiveAdapter } from '../LaneArchiveAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { adapter, git, setup } from './lane-repository-fixture.js';

export const RUN = 'run-01JB000000000000000000000A';
export const OWN_BRANCH = `fleet/${RUN}`;
export const LANE_HOST = {
  kind: 'opencode' as const, remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: null, model: null, variant: null,
};
export type LaneFolder = NonNullable<AttemptRecord['laneFolder']>;

export async function ownLane() {
  const made = setup();
  const env = { ...made, target: { ...made.target, branchName: OWN_BRANCH } };
  expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'created' });
  const keptBases = () => git(env.clone, 'for-each-ref', '--format=%(refname)', 'refs/fleet/lane-base');
  const inClone = (ref = `refs/heads/${OWN_BRANCH}`) => git(env.clone, 'for-each-ref', '--format=%(objectname)', ref) || null;
  return { ...env, keptBases, inClone };
}
export type OwnLaneEnv = Awaited<ReturnType<typeof ownLane>>;

/** Records every command, and runs `before` ahead of the first one it accepts. */
export function watching(when: (argv: readonly string[]) => boolean = () => false, before: () => void = () => undefined) {
  const real = new LocalExecutor();
  const commands: (readonly string[])[] = [];
  let done = false;
  const executor: CommandExecutorPort = {
    run: async (argv, options) => {
      commands.push(argv);
      if (!done && when(argv)) {
        done = true;
        before();
      }
      return real.run(argv, options);
    },
  };
  return { executor, commands };
}

/** What every use case that ends a lane is made of, for the run of `env`, idle and with nothing open at the forge. */
export function storesFor(
  env: Pick<OwnLaneEnv, 'root' | 'clone' | 'lane' | 'base' | 'target'>,
  options: { readonly laneFolder?: LaneFolder | null; readonly state?: 'merged' | 'stopped' | 'parked'; readonly executor?: CommandExecutorPort } = {},
) {
  const { state = 'merged', executor = new LocalExecutor() } = options;
  const at = new Date().toISOString();
  const laneFolder = options.laneFolder === undefined ? { form: 'own' as const, baseCommit: env.base, receivedHead: null } : options.laneFolder;
  const workOrder = {
    id: 'wo-a', projectId: 'project-a', taskId: 'task-1', laneId: 'lane-1', repository: 'repo-1', baseCommit: env.base, ownedPaths: ['src'],
    policyRevision: 'policy-1', prerequisiteWorkOrderIds: [], state: state === 'parked' ? 'active' : state, revision: 1, createdAtIso: at, updatedAtIso: at,
    risk: 'standard',
  } as WorkOrderRecord;
  const attempt = {
    id: 'attempt-1', workOrderId: 'wo-a', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: env.lane, baseCommit: env.base,
    state: 'collected', outcome: null, briefDigest: 'b'.repeat(64), briefPackagePath: '.lane/brief.md', sessionId: null, completionReceipt: null,
    artifacts: {
      headCommit: env.base, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present',
      manifestPath: `.lane/artifacts-manifest-${'a'.repeat(16)}.json`, manifestSha256: 'a'.repeat(64),
    },
    runner: LANE_HOST, createdAtIso: at, updatedAtIso: at, ...(laneFolder === null ? {} : { laneFolder }),
  } as AttemptRecord;
  const run = {
    version: 1, runId: RUN, workOrderId: 'wo-a', tier: 2, seatPlanRef: 'c'.repeat(64), cursors: { 'first-pass': 0, fix: null, review: null }, round: 0,
    attemptIds: ['attempt-1'], prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-1',
  } as unknown as LaneRunRecord;
  const entries: ActionJournalEntryRecord[] = [];
  const executorForRecordedHost = () => ({ ok: true as const, executor });
  const workspace = new WorkspaceAdapter({
    executorForRecordedHost, checkArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    laneRecords: { listAttemptsByWorktreePath: async (folder) => (folder === attempt.worktreePath ? [attempt] : []) },
  });
  const laneArchive = new LaneArchiveAdapter({
    archiveRoot: path.join(env.root, 'archive'), executorForRecordedHost, workspace: workspace as never,
  });
  const profile = {
    projectId: 'project-a', status: 'active', repository: env.target.repositoryAddress, gateProcedures: [], revision: 1,
    clones: { 'lane-host': { path: env.clone, worktreeRoot: env.target.worktreeRoot } },
  };
  const reaper = {
    workOrderRepo: { findWorkOrderById: async () => workOrder },
    attemptRepo: { listAttemptsByWorkOrder: async () => [attempt] },
    runRepo: { list: async () => [run] },
    runJournal: { listForRun: async () => [laneRunConductEntry('01JB0000000000000000000001', RUN, state, at)] },
    executionJournal: {
      listActiveReservations: async () => [],
      listJournalEntriesForAttempt: async () => entries,
      appendJournalEntry: async (entry: ActionJournalEntryRecord) => { entries.push(entry); },
    },
    profileRead: { readProjectProfile: async () => profile },
    workspace,
    attemptArtifact: { checkArtifactManifestForRemoval: async () => ({ outcome: 'sealed' }) },
    runnerForAttempt: { runnerForAttempt: () => ({ ok: true, runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } }) },
    laneArchive: null,
    laneRepository: adapter(executor),
  } as unknown as ReapLaneWorktreesDependencies;
  return { reaper, entries, attempt, run, profile, workspace, laneArchive };
}

/** A time the given number of hours from now. */
export const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
