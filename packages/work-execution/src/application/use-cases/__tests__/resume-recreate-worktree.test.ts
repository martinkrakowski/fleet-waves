/**
 * A parked run's released worktree is recreated (ref, saved patch, dependencies)
 * before a resume or a fix round conducts on it. In-memory journal and workspace fakes; the
 * journal and the workspace calls are recorded so every refusal is shown to make no mutation.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord, AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunParkRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry } from '../../../domain/lane-run-step-facts.js';
import {
  findLatestWorktreeReleasedFact,
  formatWorktreeRecreateDetail,
  formatWorktreeRecreateFinishDetail,
  formatWorktreeReleasedDetail,
  type WorktreeReleasedFact,
} from '../../../domain/park-release.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { ProjectProfileView } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import type { PrepareFixAttemptDependencies } from '../PrepareFixAttemptUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';
import { DuplicateJournalEntryError } from '../../ports/out/ExecutionJournalPort.out-port.js';
import { recreateEntryId, recreateReleasedWorktree } from '../resume-recreate-worktree.js';
import type { ResumeRecreateDependencies, ResumeRecreateWorkspace } from '../resume-recreate-worktree.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const WO = 'wo-example-1';
const ATTEMPT = 'attempt-example-1';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const FINISH_NOW = '2026-10-27T11:02:00.000Z';
const RELEASED_AT = '2026-10-27T09:00:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const BASE_COMMIT = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const ROOT = '/srv/worktrees';
const WT = '/srv/worktrees/wo-example-1/wt-example-1';
const PATCH = WT + '.' + ATTEMPT + '.park.patch';
const CLONE = '/srv/clones/example';
const BRANCH = 'fleet/' + RUN_ID;
const RESUME_KEY = `${RUN_ID}/park/1/resume@cli`;
const HOST = 'lane-host-example';
const RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: HOST,
  agent: null,
  model: null,
  variant: null,
};

const FACT: WorktreeReleasedFact = {
  runId: RUN_ID,
  attemptId: ATTEMPT,
  worktreePath: WT,
  branchName: BRANCH,
  headSha: HEAD,
  patchPath: PATCH,
  releasedAtIso: RELEASED_AT,
};

const WORK_ORDER = {
  id: WO,
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: BASE_COMMIT,
  ownedPaths: ['packages/example/src'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
} as unknown as WorkOrderRecord;

const PROFILE: ProjectProfileView = {
  projectId: 'project-example-1',
  status: 'active',
  repository: 'example/repo',
  clones: { [HOST]: { path: CLONE, worktreeRoot: ROOT } },
  gateProcedures: [],
  revision: 1,
};

function attemptRecord(overrides: Record<string, unknown> = {}): AttemptRecord {
  return {
    id: ATTEMPT,
    workOrderId: WO,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WT,
    baseCommit: BASE_COMMIT,
    state: 'collected',
    outcome: null,
    revision: 0,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
    runner: RUNNER,
    seatPlan: null,
    seatSelection: null,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  } as unknown as AttemptRecord;
}

function releaseEntry(fact: WorktreeReleasedFact = FACT): ActionJournalEntryRecord {
  return {
    id: fact.attemptId + ':collect:worktree-released:' + String(Date.parse(fact.releasedAtIso)),
    attemptId: fact.attemptId,
    workOrderId: WO,
    action: 'collect',
    baseCommit: BASE_COMMIT,
    recordedAtIso: fact.releasedAtIso,
    status: 'completed',
    sessionId: null,
    detail: formatWorktreeReleasedDetail(fact),
  };
}

/** An in-memory attempt journal: the port's two calls, the appended entries recorded. */
class MemExecutionJournal {
  readonly entries: ActionJournalEntryRecord[] = [];
  failAppendWhenDetailHas: string | null = null;

  constructor(seed: readonly ActionJournalEntryRecord[]) {
    this.entries.push(...seed);
  }

  async listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]> {
    return this.entries.filter((entry) => entry.attemptId === attemptId);
  }

  async appendJournalEntry(entry: ActionJournalEntryRecord): Promise<void> {
    if (this.failAppendWhenDetailHas !== null && entry.detail?.includes(this.failAppendWhenDetailHas)) {
      throw new Error('journal fault');
    }
    if (this.entries.some((existing) => existing.id === entry.id)) {
      throw new DuplicateJournalEntryError(entry.id);
    }
    this.entries.push(entry);
  }

  recreateDetails(): string[] {
    return this.entries.map((entry) => entry.detail ?? '').filter((detail) => detail.startsWith('worktree-recreate/v1 '));
  }

  finishClaimIds(): string[] {
    return this.entries.map((entry) => entry.id).filter((id): id is string => typeof id === 'string' && id.includes(':finish:'));
  }
}

type Answer = unknown | 'never';

interface WorkspaceOptions {
  readonly readRef?: Answer;
  readonly create?: Answer;
  readonly patch?: Answer;
  readonly ensurePatch?: Answer;
  readonly register?: Answer;
  readonly install?: Answer;
  readonly contained?: Answer;
  /** Paths whose canonical location escapes the root (answered `escaped`). */
  readonly escapedPaths?: readonly string[];
  readonly omit?: readonly string[];
}

/** A workspace fake that records every call; `'never'` answers never resolve, an `Error` answer throws. */
function workspaceFake(options: WorkspaceOptions = {}): { readonly ws: ResumeRecreateWorkspace; readonly calls: string[]; readonly requests: readonly unknown[] } {
  const calls: string[] = [];
  const requests: unknown[] = [];
  const answer = (chosen: Answer, fallback: unknown): unknown => {
    if (chosen === 'never') {
      return new Promise(() => undefined);
    }
    return chosen instanceof Error ? Promise.reject(chosen) : Promise.resolve(chosen ?? fallback);
  };
  const methods: Record<string, unknown> = {
    readRefHead: async () => {
      calls.push('readRefHead');
      return answer(options.readRef, { outcome: 'read', headSha: HEAD });
    },
    createWorktreeFromRef: async (request: unknown) => {
      calls.push('createWorktreeFromRef');
      requests.push(request);
      return answer(options.create, { outcome: 'recreated' });
    },
    applySavedPatch: async () => {
      calls.push('applySavedPatch');
      return answer(options.patch, { outcome: 'applied' });
    },
    ensureSavedPatch: async () => {
      calls.push('ensureSavedPatch');
      return answer(options.ensurePatch, { outcome: 'applied' });
    },
    registerForcedFiles: async () => {
      calls.push('registerForcedFiles');
      return answer(options.register, { outcome: 'registered' });
    },
    installWorktreeDependencies: async () => {
      calls.push('installWorktreeDependencies');
      return answer(options.install, { outcome: 'installed' });
    },
    resolveContainedPath: async (request: { readonly path: string }) => {
      calls.push('resolveContainedPath');
      if (options.escapedPaths?.includes(request.path) === true) {
        return { outcome: 'escaped' };
      }
      return options.contained ?? { outcome: 'contained' };
    },
  };
  for (const name of options.omit ?? []) {
    delete methods[name];
  }
  return { ws: methods as ResumeRecreateWorkspace, calls, requests };
}

interface DepsOptions {
  readonly journal?: MemExecutionJournal;
  readonly workspace?: ResumeRecreateWorkspace;
  readonly attempt?: AttemptRecord | null | 'never';
  readonly timeoutMs?: number;
  readonly profile?: ProjectProfileView | null;
  readonly withoutProfile?: boolean;
}

function depsFor(options: DepsOptions = {}, journal = options.journal ?? new MemExecutionJournal([releaseEntry()])): ResumeRecreateDependencies {
  return {
    executionJournal: journal,
    attemptRepo: {
      findAttemptById: async () => {
        if (options.attempt === 'never') {
          return new Promise(() => undefined);
        }
        return options.attempt === undefined ? attemptRecord() : options.attempt;
      },
    } as never,
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    ...(options.withoutProfile === true ? {} : { profileRead: { readProjectProfile: async () => (options.profile === undefined ? PROFILE : options.profile) } }),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    isProxy: types.isProxy,
    ...(options.timeoutMs === undefined ? {} : { storeCallTimeoutMs: options.timeoutMs }),
  };
}

const RUN = { runId: RUN_ID, workOrderId: WO, attemptIds: [ATTEMPT] };

function intentEntry(at: string = LATER, fact: WorktreeReleasedFact = FACT): ActionJournalEntryRecord {
  return {
    ...releaseEntry(fact),
    id: recreateEntryId('intent', fact),
    recordedAtIso: at,
    detail: formatWorktreeRecreateDetail('intent', fact),
  };
}

function claimEntry(tryNumber: number, at: string, intent: ActionJournalEntryRecord, fact: WorktreeReleasedFact = FACT): ActionJournalEntryRecord {
  const detail = formatWorktreeRecreateFinishDetail(tryNumber, fact);
  if (detail === null) {
    throw new Error('fixture must be a valid claim');
  }
  return {
    ...releaseEntry(fact),
    id: intent.id + ':finish:' + String(tryNumber),
    recordedAtIso: at,
    detail,
  };
}

const FINISH_CALLS = [
  'resolveContainedPath',
  'resolveContainedPath',
  'readRefHead',
  'createWorktreeFromRef',
  'ensureSavedPatch',
  'registerForcedFiles',
  'installWorktreeDependencies',
];

describe('recreateReleasedWorktree', () => {
  it('recreates from ref, saved patch and dependencies, then journals the completion', async () => {
    const journal = new MemExecutionJournal([releaseEntry()]);
    const { ws, calls } = workspaceFake();
    const result = await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, LATER);

    expect(result).toEqual({ kind: 'recreated', fact: FACT });
    expect(calls).toEqual(['resolveContainedPath', 'resolveContainedPath', 'readRefHead', 'createWorktreeFromRef', 'applySavedPatch', 'registerForcedFiles', 'installWorktreeDependencies']);
    expect(journal.recreateDetails()).toHaveLength(2);
    expect(journal.recreateDetails()[0]).toContain('phase=intent');
    expect(journal.recreateDetails()[1]).toContain('phase=completed');
  });

  it('skips the saved patch and still installs when the fact has no patch', async () => {
    const journal = new MemExecutionJournal([releaseEntry({ ...FACT, patchPath: null })]);
    const { ws, calls } = workspaceFake();
    const result = await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, LATER);

    expect(result.kind).toBe('recreated');
    expect(calls).toEqual(['resolveContainedPath', 'readRefHead', 'createWorktreeFromRef', 'installWorktreeDependencies']);
  });

  it('leaves a run without a worktree-released fact untouched', async () => {
    const { ws, calls } = workspaceFake();
    const profileCalls: string[] = [];
    const deps = depsFor({ workspace: ws, journal: new MemExecutionJournal([]) });
    const result = await recreateReleasedWorktree(
      {
        ...deps,
        profileRead: { readProjectProfile: async (id: string) => (profileCalls.push(id), PROFILE) },
        workOrderRepo: { findWorkOrderById: async () => (profileCalls.push('work-order'), WORK_ORDER) },
      },
      RUN,
      LATER,
    );

    expect(result).toEqual({ kind: 'not-released' });
    expect(calls).toEqual([]);
    expect(profileCalls).toEqual([]);
  });

  it('parks with ref-missing and never creates the worktree when the recorded ref is absent', async () => {
    const { ws, calls } = workspaceFake({ readRef: { outcome: 'read', headSha: null } });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'ref-missing' });
    expect(calls).not.toContain('createWorktreeFromRef');
  });

  it('parks with head-mismatch and never creates the worktree when the ref sha differs from the recorded head', async () => {
    const { ws, calls } = workspaceFake({ readRef: { outcome: 'read', headSha: 'c'.repeat(40) } });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'head-mismatch' });
    expect(calls).not.toContain('createWorktreeFromRef');
  });

  it('parks with patch-apply-failed and never installs when the recorded patch does not apply', async () => {
    const { ws, calls } = workspaceFake({ patch: { outcome: 'refused', reason: 'conflict' } });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'patch-apply-failed' });
    expect(calls).not.toContain('installWorktreeDependencies');
  });

  it('registers the forced files on resume before the install', async () => {
    const { ws, calls } = workspaceFake();
    expect((await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).kind).toBe('recreated');
    expect(calls.slice(calls.indexOf('applySavedPatch'))).toEqual(['applySavedPatch', 'registerForcedFiles', 'installWorktreeDependencies']);
  });

  it.each([
    ['refused', { outcome: 'refused', reason: 'git-refused' }],
    ['unanswered', { outcome: 'unknown', reason: 'unanswered' }],
  ])('parks with patch-apply-failed and never installs when registering the forced files is %s', async (_label, register) => {
    const { ws, calls } = workspaceFake({ register });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'patch-apply-failed' });
    expect(calls).not.toContain('installWorktreeDependencies');
  });

  it('returns not-configured when the patch is saved but registerForcedFiles is not wired', async () => {
    const { ws, calls } = workspaceFake({ omit: ['registerForcedFiles'] });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'not-configured' });
    expect(calls).toEqual([]);
  });

  it('parks with install-failed when dependency installation fails', async () => {
    const { ws } = workspaceFake({ install: { outcome: 'unknown', reason: 'timeout in npm' } });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'install-failed' });
  });

  it('returns recreate-failed when createWorktreeFromRef does not report recreated', async () => {
    const { ws, calls } = workspaceFake({ create: { outcome: 'refused', reason: 'branch locked' } });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'recreate-failed' });
    expect(calls).not.toContain('applySavedPatch');
    expect(calls).not.toContain('installWorktreeDependencies');
  });

  it('returns not-configured when a required optional workspace method is missing', async () => {
    const { ws, calls } = workspaceFake({ omit: ['readRefHead'] });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'not-configured' });
    expect(calls).toEqual([]);
  });

  it('returns not-configured when the patch is saved but applySavedPatch is not wired', async () => {
    const { ws, calls } = workspaceFake({ omit: ['applySavedPatch'] });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'not-configured' });
    expect(calls).toEqual([]);
  });

  it('needs ensureSavedPatch to finish a recreate, not to begin one', async () => {
    const journal = new MemExecutionJournal([releaseEntry()]);
    const first = workspaceFake({ omit: ['ensureSavedPatch'], install: { outcome: 'refused', reason: 'npm failed' } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: first.ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'install-failed' });
    expect(first.calls).toContain('applySavedPatch');
    const next = workspaceFake({ omit: ['ensureSavedPatch'] });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: next.ws }), RUN, FINISH_NOW)).toEqual({ kind: 'refused', reason: 'not-configured' });
    expect(next.calls).toEqual([]);
    expect(journal.finishClaimIds()).toEqual([]);
  });

  it('returns timeout when a workspace call exceeds the deadline', async () => {
    const { ws } = workspaceFake({ readRef: 'never' });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws, timeoutMs: 20 }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'timeout' });
  });

  it('times out a hanging repository read at the short store deadline, whatever the workspace deadline', async () => {
    const { ws, calls } = workspaceFake();
    const started = Date.now();
    const result = await recreateReleasedWorktree(
      { ...depsFor({ workspace: ws, attempt: 'never', timeoutMs: 20 }), workspaceCallTimeoutMs: 60_000 },
      RUN,
      LATER,
    );
    expect(result).toEqual({ kind: 'refused', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(calls).toEqual([]);
  });

  it('times out a hanging journal read at the short store deadline, whatever the workspace deadline', async () => {
    const { ws, calls } = workspaceFake();
    const hanging = { ...new MemExecutionJournal([releaseEntry()]), listJournalEntriesForAttempt: () => new Promise<never>(() => undefined), appendJournalEntry: async () => undefined };
    const started = Date.now();
    const result = await recreateReleasedWorktree(
      { ...depsFor({ workspace: ws, timeoutMs: 20 }), executionJournal: hanging as never, workspaceCallTimeoutMs: 60_000 },
      RUN,
      LATER,
    );
    expect(result).toEqual({ kind: 'refused', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(calls).toEqual([]);
  });

  it('lets a workspace call run past the store deadline up to the workspace deadline', async () => {
    const { ws } = workspaceFake();
    const slow = { ...ws, installWorktreeDependencies: () => new Promise((resolve) => setTimeout(() => resolve({ outcome: 'installed' }), 120)) } as ResumeRecreateWorkspace;
    const deps = depsFor({ workspace: slow, timeoutMs: 40 });
    expect((await recreateReleasedWorktree(deps, RUN, LATER)).kind).toBe('refused');
    const fresh = depsFor({ workspace: slow, timeoutMs: 40, journal: new MemExecutionJournal([releaseEntry()]) });
    expect(await recreateReleasedWorktree({ ...fresh, workspaceCallTimeoutMs: 5_000 }, RUN, LATER)).toEqual({ kind: 'recreated', fact: FACT });
  });

  it('returns store-unreadable when a port call throws or returns an unknown outcome', async () => {
    const thrown = workspaceFake({ create: new Error('adapter fault') });
    expect(await recreateReleasedWorktree(depsFor({ workspace: thrown.ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'store-unreadable' });
    const unknown = workspaceFake({ readRef: { outcome: 'bogus' } });
    expect(await recreateReleasedWorktree(depsFor({ workspace: unknown.ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'store-unreadable' });
  });

  it('refuses a worktree path that escapes the clone root by traversal, without any workspace call', async () => {
    const escaped = { ...FACT, worktreePath: ROOT + '/../escape/wt' };
    const journal = new MemExecutionJournal([releaseEntry(escaped)]);
    const { ws, calls } = workspaceFake();
    const result = await recreateReleasedWorktree(
      depsFor({ journal, workspace: ws, attempt: attemptRecord({ worktreePath: escaped.worktreePath }) }),
      RUN,
      LATER,
    );
    expect(result).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(calls).toEqual([]);
  });

  it('refuses a patch path outside the release patch location, without any workspace call', async () => {
    const journal = new MemExecutionJournal([releaseEntry({ ...FACT, patchPath: '/tmp/elsewhere.patch' })]);
    const { ws, calls } = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(calls).toEqual([]);
  });

  it('refuses a worktree whose canonical location escapes the root through a symlink', async () => {
    const { ws, calls } = workspaceFake({ contained: { outcome: 'escaped' } });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(calls).toEqual(['resolveContainedPath']);
  });

  it('refuses a saved patch whose canonical location escapes the root through a symlink, before any mutation', async () => {
    const { ws, calls } = workspaceFake({ escapedPaths: [PATCH] });
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(calls).toEqual(['resolveContainedPath', 'resolveContainedPath']);
  });

  it('refuses malformed and hostile journal inputs with record-malformed', async () => {
    const { ws } = workspaceFake();
    const notArray = { listJournalEntriesForAttempt: async () => ({ length: 1 }), appendJournalEntry: async () => undefined };
    const nullList = { listJournalEntriesForAttempt: async () => null, appendJournalEntry: async () => undefined };
    for (const executionJournal of [notArray, nullList]) {
      const deps = { ...depsFor({ workspace: ws }), executionJournal } as unknown as ResumeRecreateDependencies;
      expect(await recreateReleasedWorktree(deps, RUN, LATER)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    }
    const corrupt = { ...releaseEntry(), detail: 'worktree-released/v1 runId=broken' };
    expect(await recreateReleasedWorktree(depsFor({ workspace: ws, journal: new MemExecutionJournal([corrupt]) }), RUN, LATER)).toEqual({
      kind: 'refused',
      reason: 'record-malformed',
    });
  });

  it('a second recreate of the same released fact calls no workspace method', async () => {
    const journal = new MemExecutionJournal([releaseEntry()]);
    const first = workspaceFake();
    expect((await recreateReleasedWorktree(depsFor({ journal, workspace: first.ws }), RUN, LATER)).kind).toBe('recreated');
    const second = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: second.ws }), RUN, LATER)).toEqual({ kind: 'not-released' });
    expect(second.calls).toEqual([]);
  });

  it.each([
    ['patch', { patch: { outcome: 'refused', reason: 'conflict' } }],
    ['install', { install: { outcome: 'refused', reason: 'npm failed' } }],
    ['create', { create: { outcome: 'refused', reason: 'branch locked' } }],
  ] as const)('a retry after a %s failure makes no workspace call', async (_name, failing) => {
    const journal = new MemExecutionJournal([releaseEntry()]);
    const first = workspaceFake(failing as WorkspaceOptions);
    expect((await recreateReleasedWorktree(depsFor({ journal, workspace: first.ws }), RUN, LATER)).kind).toBe('refused');
    const retry = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: retry.ws }), RUN, LATER)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(retry.calls).toEqual([]);
  });

  it('refuses while ANY recreate intent of the run is unfinished, even when a newer release fact has no patch', async () => {
    const journal = new MemExecutionJournal([releaseEntry()]);
    const first = workspaceFake({ patch: { outcome: 'refused', reason: 'conflict' } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: first.ws }), RUN, LATER)).toEqual({ kind: 'refused', reason: 'patch-apply-failed' });
    const newer = { ...FACT, patchPath: null, releasedAtIso: '2026-10-27T09:30:00.000Z' };
    journal.entries.push(releaseEntry(newer));
    const retry = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: retry.ws }), RUN, LATER)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(retry.calls).toEqual([]);
  });

  it('keys the intent entry deterministically per release fact and refuses a duplicate intent before any mutation', async () => {
    const id = recreateEntryId('intent', FACT);
    expect(id).toBe(recreateEntryId('intent', { ...FACT }));
    expect(id).not.toBe(recreateEntryId('completed', FACT));
    expect(id).not.toBe(recreateEntryId('intent', { ...FACT, releasedAtIso: '2026-10-27T09:30:00.000Z' }));
    const journal = new MemExecutionJournal([releaseEntry()]);
    journal.entries.push({ ...releaseEntry(), id, detail: 'a concurrent writer got there first' });
    const { ws, calls } = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, LATER)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(calls).not.toContain('createWorktreeFromRef');
    expect(calls).not.toContain('applySavedPatch');
    expect(calls).not.toContain('installWorktreeDependencies');
  });

  it('reads each attempt journal under its own cap, so a long run is not refused for its total length', async () => {
    const filler = (n: number): ActionJournalEntryRecord => ({ ...releaseEntry(), id: 'filler-' + String(n), detail: null });
    const entries = Array.from({ length: 3000 }, (_, n) => filler(n));
    const second = 'attempt-example-2';
    const journal = new MemExecutionJournal([...entries, releaseEntry(), ...entries.map((e) => ({ ...e, id: e.id + 'b', attemptId: second }))]);
    const { ws } = workspaceFake();
    const result = await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), { ...RUN, attemptIds: [ATTEMPT, second] }, LATER);
    expect(result.kind).toBe('recreated');
  });

  it('a failed completion append keeps the intent and the retry makes no workspace call', async () => {
    const journal = new MemExecutionJournal([releaseEntry()]);
    journal.failAppendWhenDetailHas = 'phase=completed';
    const first = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: first.ws }), RUN, LATER)).toEqual({
      kind: 'refused',
      reason: 'store-unreadable',
    });
    journal.failAppendWhenDetailHas = null;
    const retry = workspaceFake();
    expect((await recreateReleasedWorktree(depsFor({ journal, workspace: retry.ws }), RUN, LATER)).kind).toBe('refused');
    expect(retry.calls).toEqual([]);
  });

  it('finishes a recreate that stopped at any step', async () => {
    const failures: readonly [WorkspaceOptions, string][] = [
      [{ create: { outcome: 'refused', reason: 'git-refused' } }, 'recreate-failed'],
      [{ patch: { outcome: 'refused', reason: 'conflict' } }, 'patch-apply-failed'],
      [{ register: { outcome: 'unknown', reason: 'unanswered' } }, 'patch-apply-failed'],
      [{ install: { outcome: 'refused', reason: 'npm failed' } }, 'install-failed'],
    ];
    for (const [failing, reason] of failures) {
      const journal = new MemExecutionJournal([releaseEntry()]);
      const first = workspaceFake(failing);
      expect(await recreateReleasedWorktree(depsFor({ journal, workspace: first.ws }), RUN, LATER)).toEqual({ kind: 'refused', reason });
      expect(journal.recreateDetails().filter((detail) => detail.includes('phase=intent'))).toHaveLength(1);
      expect(journal.finishClaimIds()).toEqual([]);

      const finish = workspaceFake({ create: { outcome: 'recreated', clean: true } });
      expect(await recreateReleasedWorktree(depsFor({ journal, workspace: finish.ws }), RUN, FINISH_NOW)).toEqual({ kind: 'recreated', fact: FACT });
      expect(finish.calls).toEqual(FINISH_CALLS);
      expect(finish.requests).toEqual([expect.objectContaining({ adoptExisting: true })]);
      expect(journal.recreateDetails()).toHaveLength(2);
      expect(journal.finishClaimIds()).toEqual([recreateEntryId('intent', FACT) + ':finish:1']);
    }
  });

  it('writes no second intent when it finishes a recreate', async () => {
    const journal = new MemExecutionJournal([releaseEntry(), intentEntry()]);
    const { ws } = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, FINISH_NOW)).toEqual({ kind: 'recreated', fact: FACT });
    expect(journal.recreateDetails().filter((detail) => detail.includes('phase=intent'))).toHaveLength(1);
    expect(journal.recreateDetails().filter((detail) => detail.includes('phase=completed'))).toHaveLength(1);
    expect(journal.entries.filter((entry) => entry.detail?.startsWith('worktree-recreate-finish/v1 '))).toHaveLength(1);
  });

  it('refuses when two recreates are open, or the open one is not of the newest release', async () => {
    const older: WorktreeReleasedFact = { ...FACT, releasedAtIso: '2026-10-27T08:00:00.000Z', headSha: 'c'.repeat(40) };
    const two = new MemExecutionJournal([releaseEntry(older), intentEntry(NOW, older), releaseEntry(), intentEntry(NOW)]);
    const first = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal: two, workspace: first.ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(first.calls).toEqual([]);

    const onlyOlder = new MemExecutionJournal([releaseEntry(older), intentEntry(NOW, older), releaseEntry()]);
    const second = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal: onlyOlder, workspace: second.ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(second.calls).toEqual([]);
  });

  it('leaves a recreate alone that began less than 60 minutes ago, or whose time cannot be read', async () => {
    for (const nowIso of [LATER, '2026-10-27T11:01:00.000Z', 'not-a-time']) {
      const journal = new MemExecutionJournal([releaseEntry(), intentEntry()]);
      const { ws, calls } = workspaceFake();
      expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, nowIso)).toEqual({
        kind: 'refused',
        reason: 'recreate-intent-unfinished',
      });
      expect(calls).toEqual([]);
    }
    const journal = new MemExecutionJournal([releaseEntry(), { ...intentEntry(), recordedAtIso: 'unreadable' }]);
    const { ws, calls } = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(calls).toEqual([]);
  });

  it('keeps the intent open when a repeated step does not answer', async () => {
    const journal = new MemExecutionJournal([releaseEntry(), intentEntry()]);
    const hung = workspaceFake({ install: 'never' });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: hung.ws, timeoutMs: 20 }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'timeout',
    });
    expect(journal.recreateDetails().filter((detail) => detail.includes('phase=completed'))).toEqual([]);
    expect(journal.finishClaimIds()).toEqual([recreateEntryId('intent', FACT) + ':finish:1']);

    const thrown = workspaceFake({ create: new Error('adapter fault') });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: thrown.ws }), RUN, '2026-10-27T12:02:00.000Z')).toEqual({
      kind: 'refused',
      reason: 'store-unreadable',
    });
    expect(journal.recreateDetails().filter((detail) => detail.includes('phase=completed'))).toEqual([]);

    const done = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: done.ws }), RUN, '2026-10-27T13:02:00.000Z')).toEqual({
      kind: 'recreated',
      fact: FACT,
    });

    const separate = new MemExecutionJournal([releaseEntry(), intentEntry()]);
    const refused = workspaceFake({ install: { outcome: 'refused', reason: 'npm failed' } });
    expect(await recreateReleasedWorktree(depsFor({ journal: separate, workspace: refused.ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'install-failed',
    });
    expect(separate.recreateDetails().filter((detail) => detail.includes('phase=completed'))).toEqual([]);
  });

  /** Counts `appendJournalEntry` calls so a refusal can be tied to the exact guard. */
  function withAppendCounter(journal: MemExecutionJournal): { readonly calls: () => number; readonly reset: () => void } {
    let count = 0;
    const append = journal.appendJournalEntry.bind(journal);
    journal.appendJournalEntry = async (entry) => {
      count += 1;
      return append(entry);
    };
    return { calls: () => count, reset: () => { count = 0; } };
  }

  it('refuses a fourth finish attempt after three finish claims even once the minimum age elapsed', async () => {
    const intent = intentEntry();
    const journal = new MemExecutionJournal([releaseEntry(), intent]);
    const counter = withAppendCounter(journal);
    for (const at of ['2026-10-27T11:02:00.000Z', '2026-10-27T12:02:00.000Z', '2026-10-27T13:02:00.000Z']) {
      const failing = workspaceFake({ install: { outcome: 'refused', reason: 'npm failed' } });
      expect(await recreateReleasedWorktree(depsFor({ journal, workspace: failing.ws }), RUN, at)).toEqual({
        kind: 'refused',
        reason: 'install-failed',
      });
    }
    expect(journal.finishClaimIds()).toHaveLength(3);

    counter.reset();
    const fourth = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: fourth.ws }), RUN, '2026-10-27T14:02:00.000Z')).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(fourth.calls).toEqual([]);
    expect(counter.calls()).toBe(0);
  });

  it('enforces the 60-minute minimum age between finish claims while tries remain', async () => {
    const intent = intentEntry();
    const journal = new MemExecutionJournal([releaseEntry(), intent, claimEntry(1, '2026-10-27T11:02:00.000Z', intent)]);
    const counter = withAppendCounter(journal);

    const tooSoon = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: tooSoon.ws }), RUN, '2026-10-27T12:01:59.000Z')).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(tooSoon.calls).toEqual([]);
    expect(counter.calls()).toBe(0);

    counter.reset();
    const onTime = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: onTime.ws }), RUN, '2026-10-27T12:02:00.000Z')).toEqual({
      kind: 'recreated',
      fact: FACT,
    });
    expect(journal.finishClaimIds()).toEqual([
      recreateEntryId('intent', FACT) + ':finish:1',
      recreateEntryId('intent', FACT) + ':finish:2',
    ]);
    expect(counter.calls()).toBe(2);
  });

  it('refuses a concurrent second in-flight finish on duplicate claim without calling the workspace', async () => {
    const journal = new MemExecutionJournal([releaseEntry(), intentEntry()]);
    const preClaim = journal.entries.slice();
    const counter = withAppendCounter(journal);
    let releaseCreate: () => void = () => undefined;
    const createGate = new Promise<void>((done) => {
      releaseCreate = done;
    });
    let enteredCreate: () => void = () => undefined;
    const createEntered = new Promise<void>((done) => {
      enteredCreate = done;
    });
    const first = workspaceFake();
    const firstWs: ResumeRecreateWorkspace = {
      ...first.ws,
      createWorktreeFromRef: async (request) => {
        enteredCreate();
        await createGate;
        return first.ws.createWorktreeFromRef!(request);
      },
    };
    const pending = recreateReleasedWorktree(depsFor({ journal, workspace: firstWs }), RUN, FINISH_NOW);
    await createEntered;
    expect(journal.finishClaimIds()).toEqual([recreateEntryId('intent', FACT) + ':finish:1']);

    counter.reset();
    const preClaimJournal = {
      listJournalEntriesForAttempt: async (attemptId: string) => preClaim.filter((entry) => entry.attemptId === attemptId),
      appendJournalEntry: journal.appendJournalEntry.bind(journal),
    } as unknown as MemExecutionJournal;
    const second = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal: preClaimJournal, workspace: second.ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(second.calls).toEqual([]);
    expect(counter.calls()).toBe(1);

    releaseCreate();
    await expect(pending).resolves.toEqual({ kind: 'recreated', fact: FACT });
    expect(journal.finishClaimIds()).toEqual([recreateEntryId('intent', FACT) + ':finish:1']);
  });

  it('refuses a tree that is not clean when the release has no patch', async () => {
    const cleanFact: WorktreeReleasedFact = { ...FACT, patchPath: null };
    for (const create of [{ outcome: 'recreated', clean: false }, { outcome: 'recreated' }]) {
      const journal = new MemExecutionJournal([releaseEntry(cleanFact), intentEntry(LATER, cleanFact)]);
      const { ws, calls } = workspaceFake({ create });
      expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, FINISH_NOW)).toEqual({
        kind: 'refused',
        reason: 'recreate-failed',
      });
      expect(calls).not.toContain('installWorktreeDependencies');
      expect(journal.recreateDetails().filter((detail) => detail.includes('phase=completed'))).toEqual([]);
    }
    const journal = new MemExecutionJournal([releaseEntry(cleanFact), intentEntry(LATER, cleanFact)]);
    const { ws, calls } = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'recreated',
      fact: cleanFact,
    });
    expect(calls).toEqual(['resolveContainedPath', 'readRefHead', 'createWorktreeFromRef', 'installWorktreeDependencies']);
  });

  it('finishes a recreate when an older release left its own finish claim in the journal', async () => {
    const older: WorktreeReleasedFact = { ...FACT, releasedAtIso: '2026-10-27T08:00:00.000Z', headSha: 'c'.repeat(40) };
    const olderIntent = intentEntry(NOW, older);
    const olderClaim = claimEntry(1, '2026-10-27T09:02:00.000Z', olderIntent, older);
    const olderCompleted: ActionJournalEntryRecord = {
      ...releaseEntry(older),
      id: recreateEntryId('completed', older),
      recordedAtIso: '2026-10-27T09:00:00.000Z',
      detail: formatWorktreeRecreateDetail('completed', older),
    };
    const journal = new MemExecutionJournal([releaseEntry(older), olderIntent, olderClaim, olderCompleted, releaseEntry(), intentEntry()]);
    const { ws } = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, FINISH_NOW)).toEqual({ kind: 'recreated', fact: FACT });
    expect(journal.finishClaimIds()).toEqual([olderClaim.id, recreateEntryId('intent', FACT) + ':finish:1']);
  });

  it('returns not-configured when a repeated workspace method is missing, and record-malformed for a corrupt claim', async () => {
    const journal = new MemExecutionJournal([releaseEntry(), intentEntry()]);
    const missing = workspaceFake({ omit: ['ensureSavedPatch'] });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: missing.ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'not-configured',
    });
    expect(missing.calls).toEqual([]);

    const corrupt = new MemExecutionJournal([
      releaseEntry(),
      intentEntry(),
      claimEntry(1, '2026-10-27T11:02:00.000Z', intentEntry(), { ...FACT, headSha: 'd'.repeat(40) }),
    ]);
    const { ws, calls } = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal: corrupt, workspace: ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'record-malformed',
    });
    expect(calls).toEqual([]);
  });

  it('refuses a recreate whose open intent carries a day the month does not have', async () => {
    const journal = new MemExecutionJournal([releaseEntry(), intentEntry('2026-02-30T11:00:00.000Z')]);
    const { ws, calls } = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, FINISH_NOW)).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(calls).toEqual([]);
    expect(journal.finishClaimIds()).toEqual([]);
    expect(journal.recreateDetails().filter((detail) => detail.includes('phase=completed'))).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['is not text', { id: 7 }],
    ['names no known recreate', { id: 'unknown:finish:1' }],
  ])('refuses a finish claim of this release whose entry id %s, and repeats no step', async (_label, damage) => {
    const corrupt = { ...claimEntry(1, '2026-10-27T11:02:00.000Z', intentEntry()), ...damage } as unknown as ActionJournalEntryRecord;
    const journal = new MemExecutionJournal([releaseEntry(), intentEntry(), corrupt]);
    const { ws, calls } = workspaceFake({ create: { outcome: 'recreated', clean: true } });
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: ws }), RUN, '2026-10-27T13:02:00.000Z')).toEqual({
      kind: 'refused',
      reason: 'record-malformed',
    });
    expect(calls).toEqual([]);
    expect(journal.entries).toHaveLength(3);
  });

  it('lets one of two resumes that read the same journal finish, and the other refuses without a workspace call', async () => {
    const journal = new MemExecutionJournal([releaseEntry(), intentEntry()]);
    let readers = 0;
    let bothRead: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      bothRead = resolve;
    });
    const shared = {
      listJournalEntriesForAttempt: async (attemptId: string) => {
        const listed = await journal.listJournalEntriesForAttempt(attemptId);
        readers += 1;
        if (readers === 2) {
          bothRead();
        }
        await gate;
        return listed;
      },
      appendJournalEntry: (entry: ActionJournalEntryRecord) => journal.appendJournalEntry(entry),
    };
    const passes = [workspaceFake(), workspaceFake()];
    const results = await Promise.all(
      passes.map(({ ws }) => recreateReleasedWorktree({ ...depsFor({ workspace: ws }), executionJournal: shared }, RUN, FINISH_NOW)),
    );
    expect(results.map((result) => (result.kind === 'refused' ? result.reason : result.kind)).sort()).toEqual(['recreate-intent-unfinished', 'recreated']);
    expect(passes.map(({ calls }) => calls.length).sort((a, b) => a - b)).toEqual([0, FINISH_CALLS.length]);
    expect(journal.finishClaimIds()).toEqual([recreateEntryId('intent', FACT) + ':finish:1']);
  });

  it('counts the try of a process that ended between its claim and the finish', async () => {
    const intent = intentEntry();
    const journal = new MemExecutionJournal([releaseEntry(), intent, claimEntry(1, FINISH_NOW, intent)]);
    const early = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: early.ws }), RUN, '2026-10-27T12:01:59.000Z')).toEqual({
      kind: 'refused',
      reason: 'recreate-intent-unfinished',
    });
    expect(early.calls).toEqual([]);
    const next = workspaceFake();
    expect(await recreateReleasedWorktree(depsFor({ journal, workspace: next.ws }), RUN, '2026-10-27T12:02:00.000Z')).toEqual({ kind: 'recreated', fact: FACT });
    expect(journal.finishClaimIds()).toEqual([intent.id + ':finish:1', intent.id + ':finish:2']);
  });
});

describe('findLatestWorktreeReleasedFact hostile input', () => {
  const find = (entries: unknown, runId: unknown = RUN_ID) => findLatestWorktreeReleasedFact(entries, runId, types.isProxy);

  it('refuses null and undefined input with record-malformed, without throwing', () => {
    expect(find(null)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(find(undefined)).toEqual({ kind: 'refused', reason: 'record-malformed' });
  });

  it('refuses a non-iterable where an array is declared with record-malformed', () => {
    expect(find('not a list')).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(find({})).toEqual({ kind: 'refused', reason: 'record-malformed' });
  });

  it('refuses a sparse array with record-malformed', () => {
    const sparse: unknown[] = [];
    sparse.length = 2;
    sparse[1] = releaseEntry();
    expect(find(sparse)).toEqual({ kind: 'refused', reason: 'record-malformed' });
  });

  it('refuses a wrong primitive type with record-malformed, and skips a non-string detail', () => {
    expect(find(['text'])).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(find([{ ...releaseEntry(), action: 5 }])).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(find([{ ...releaseEntry(), status: 5 }])).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(find(RUN_ID as unknown)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(find([{ ...releaseEntry(), detail: 7 }])).toEqual({ kind: 'none' });
  });

  it('refuses a non-string runId argument with record-malformed', () => {
    expect(find([releaseEntry()], 42)).toEqual({ kind: 'refused', reason: 'record-malformed' });
  });

  it('refuses a hostile object with a throwing getter with record-malformed, and never invokes the getter', () => {
    let reads = 0;
    const hostile = {
      action: 'collect',
      status: 'completed',
      get detail(): string {
        reads += 1;
        throw new Error('getter must not run');
      },
    };
    expect(find([hostile])).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(reads).toBe(0);
  });

  it('refuses a Proxy wrapping a valid-looking list with record-malformed, before any trap runs', () => {
    let traps = 0;
    const trapping = new Proxy([releaseEntry()], {
      get() {
        traps += 1;
        throw new Error('trap must not run');
      },
      getOwnPropertyDescriptor() {
        traps += 1;
        throw new Error('trap must not run');
      },
    });
    expect(find(trapping)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(traps).toBe(0);
  });

  it('refuses an array-like object with a lying or enormous length with record-malformed', () => {
    expect(find({ length: 1_000_000_000 })).toEqual({ kind: 'refused', reason: 'record-malformed' });
    const enormous: unknown[] = [];
    enormous.length = 1_000_000_000;
    expect(find(enormous)).toEqual({ kind: 'refused', reason: 'record-malformed' });
  });

  it('handles prototype-polluting keys without mutating Object.prototype', () => {
    const polluting = JSON.parse('[{"__proto__":{"polluted":true},"constructor":{"prototype":1},"action":"collect","status":"completed","detail":null}]');
    expect(find(polluting)).toEqual({ kind: 'none' });
    const malformed = JSON.parse('[{"__proto__":{"polluted":true},"constructor":{"prototype":1}}]');
    expect(find(malformed)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('refuses a corrupt worktree-released/v1 detail with record-malformed', () => {
    expect(find([{ ...releaseEntry(), detail: 'worktree-released/v1 runId=' + RUN_ID }])).toEqual({ kind: 'refused', reason: 'record-malformed' });
  });

  it('bounds the input: 4096 entries are read, 4097 are refused before the scan', () => {
    const filler = { action: 'collect', status: 'intent-recorded', detail: null };
    expect(find(Array.from({ length: 4096 }, () => ({ ...filler })))).toEqual({ kind: 'none' });
    expect(find(Array.from({ length: 4097 }, () => ({ ...filler })))).toEqual({ kind: 'refused', reason: 'record-malformed' });
  });

  it('returns none for a fact that already has a recreate intent, and the newer fact when there is one', () => {
    const intent = (fact: WorktreeReleasedFact, phase: 'intent' | 'completed'): ActionJournalEntryRecord => ({
      ...releaseEntry(fact),
      id: recreateEntryId(phase, fact),
      detail: formatWorktreeRecreateDetail(phase, fact),
    });
    expect(find([releaseEntry(), intent(FACT, 'intent')])).toEqual({ kind: 'none' });
    expect(find([releaseEntry(), intent(FACT, 'intent'), intent(FACT, 'completed')])).toEqual({ kind: 'none' });
    const newer = { ...FACT, patchPath: null, releasedAtIso: '2026-10-27T09:30:00.000Z' };
    expect(find([releaseEntry(), releaseEntry(newer), intent(FACT, 'intent')])).toEqual({ kind: 'found', fact: newer });
    expect(find([releaseEntry()])).toEqual({ kind: 'found', fact: FACT });
  });

  it('returns the newest fact of the run, a later entry winning a tie', () => {
    const older = { ...FACT, releasedAtIso: '2026-10-27T08:00:00.000Z', attemptId: 'attempt-example-0' };
    const latest = find([releaseEntry(older), releaseEntry(FACT), { ...releaseEntry(FACT), id: 'tie' }]);
    expect(latest).toEqual({ kind: 'found', fact: FACT });
  });
});

interface ResumeFixture {
  readonly repo: LaneRunRepositoryAdapter;
  readonly journal: LaneRunJournalAdapter;
  readonly resume: ResumeLaneRunUseCase;
  readonly executionJournal: MemExecutionJournal;
  readonly calls: string[];
  readonly refreshes: unknown[];
}

const REFRESH_PARK: LaneRunParkRecord = {
  reason: 'base-refresh-needed',
  qualifier: null,
  parkedFrom: 'gating',
  questionId: null,
};

const FIX_NO_PROGRESS_PARK: LaneRunParkRecord = {
  reason: 'fix-no-progress',
  qualifier: null,
  parkedFrom: 'collecting',
  questionId: null,
};

let ulid = 0;
function newUlid(): string {
  ulid += 1;
  return '01JB0000000000000000' + String(ulid).padStart(6, '0');
}

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: WO,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    ...overrides,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

async function resumeFixture(options: {
  readonly workspace?: ResumeRecreateWorkspace;
  readonly state?: LaneRunStateValue;
  readonly withRecreate?: boolean;
  readonly park?: LaneRunParkRecord;
  readonly order?: string[];
  /** The run's branch, and the port of a lane whose folder is a repository of its own and was never released. */
  readonly ownLane?: { readonly branchName: string; readonly port: ResumeRecreateDependencies['laneRepository'] };
}): Promise<ResumeFixture> {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const branch = options.ownLane === undefined ? {} : { branchName: options.ownLane.branchName };
  expect((await repo.create(runRecord(branch))).outcome).toBe('saved');
  expect((await repo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome).toBe('saved');
  expect(
    (
      await repo.save(
        runRecord({ ...branch, parked: options.park ?? REFRESH_PARK, parkCount: 1, revision: 2, lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL } }),
        { holderId: HOLDER, fence: 1, nowIso: NOW },
      )
    ).outcome,
  ).toBe('saved');
  expect((await journal.append(laneRunConductEntry(newUlid(), RUN_ID, options.state ?? 'parked', NOW))).outcome).toBe('appended');
  const executionJournal = new MemExecutionJournal(options.ownLane === undefined ? [releaseEntry()] : []);
  const { ws, calls } = workspaceFake();
  const refreshes: unknown[] = [];
  const workspace = options.workspace ?? ws;
  const recreate = options.withRecreate === false ? undefined : {
    ...depsFor({
      journal: executionJournal,
      workspace,
      ...(options.ownLane === undefined ? {} : { attempt: attemptRecord({ laneFolder: { form: 'own', baseCommit: BASE_COMMIT, receivedHead: HEAD } }) }),
    }),
    ...(options.ownLane === undefined ? {} : { laneRepository: options.ownLane.port }),
  };
  const resume = new ResumeLaneRunUseCase({
    runRepo: repo,
    runJournal: journal,
    newUlid,
    attemptRepo: { findAttemptById: async () => attemptRecord() },
    workspaceRefresh: {
      refreshFromMain: async (request: unknown) => {
        refreshes.push(request);
        return { outcome: 'refreshed', newBaseCommit: 'c'.repeat(40), newHeadCommit: HEAD } as never;
      },
    } as never,
    ...(recreate === undefined ? {} : { worktreeRecreate: recreate }),
    ...(options.order === undefined
      ? {}
      : {
          worktreeInspect: {
            inspectWorktree: async () => {
              options.order?.push('inspectWorktree');
              return { checkedOutCommit: HEAD, uncommittedPaths: [] };
            },
          } as never,
        }),
  });
  return { repo, journal, resume, executionJournal, calls, refreshes };
}

async function seedResume(fx: ResumeFixture, expectedRevision = 2): Promise<void> {
  const appended = await fx.journal.append({
    ...laneRunIntentEntry(newUlid(), RUN_ID, RESUME_KEY, null, NOW),
    expectedRevision,
  } as LaneRunJournalEntryRecord);
  expect(appended.outcome).toBe('appended');
}

async function seedStop(fx: ResumeFixture): Promise<void> {
  const appended = await fx.journal.append({
    ...laneRunIntentEntry(newUlid(), RUN_ID, RUN_ID + '/stop@cli', null, NOW),
    mode: 'graceful',
    expectedRevision: 2,
  } as LaneRunJournalEntryRecord);
  expect(appended.outcome).toBe('appended');
}

function applyResume(fx: ResumeFixture) {
  return fx.resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: LATER } as never);
}

async function resultsOf(fx: ResumeFixture): Promise<readonly LaneRunJournalEntryRecord[]> {
  return (await fx.journal.listForKey(RESUME_KEY)).filter((entry) => entry.kind === 'result');
}

describe('ResumeLaneRunUseCase recreates a released worktree before resuming', () => {
  it('recreate from ref + patch + install continues the resume', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'resumed', to: 'ready', key: RESUME_KEY });
    expect(calls).toEqual(['resolveContainedPath', 'resolveContainedPath', 'readRefHead', 'createWorktreeFromRef', 'applySavedPatch', 'registerForcedFiles', 'installWorktreeDependencies']);
    expect(fx.refreshes).toHaveLength(1);
  });

  it("asks for an own lane repository under the branch of the run's record, and keeps the resume pending when it is refused", async () => {
    const asked: unknown[] = [];
    const none = async () => ({ outcome: 'unknown', reason: 'not-asked' }) as const;
    const fx = await resumeFixture({
      park: { ...REFRESH_PARK, reason: 'seat-plan-exhausted' },
      ownLane: {
        branchName: 'fleet/named',
        port: {
          readLaneFolder: async (target) => { asked.push(target); return { outcome: 'refused', reason: 'lane-config-untrusted' }; },
          createLaneRepository: none,
          replaceLaneCommit: none,
        },
      },
    });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'lane-repository:lane-config-untrusted' });
    expect(asked).toEqual([
      { clonePath: CLONE, worktreeRoot: ROOT, worktreePath: WT, branchName: 'fleet/named', baseCommit: BASE_COMMIT, repositoryAddress: 'example/repo', recordedHost: RUNNER },
    ]);
    expect(await resultsOf(fx)).toEqual([]);
  });

  it('parks the resume with ref-missing and leaves the intent pending', async () => {
    const { ws, calls } = workspaceFake({ readRef: { outcome: 'read', headSha: null } });
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'ref-missing' });
    expect((await fx.repo.get(RUN_ID))?.parked).toMatchObject({ reason: 'base-refresh-needed' });
    expect(calls).not.toContain('createWorktreeFromRef');
    expect(await resultsOf(fx)).toEqual([]);
  });

  it('parks the resume with head-mismatch when the ref sha differs from the recorded head', async () => {
    const { ws, calls } = workspaceFake({ readRef: { outcome: 'read', headSha: 'd'.repeat(40) } });
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'head-mismatch' });
    expect(calls).not.toContain('createWorktreeFromRef');
  });

  it('parks the resume with patch-apply-failed when the recorded patch does not apply', async () => {
    const { ws, calls } = workspaceFake({ patch: { outcome: 'unknown', reason: 'git apply timed out' } });
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'patch-apply-failed' });
    expect(calls).not.toContain('installWorktreeDependencies');
    expect(await resultsOf(fx)).toEqual([]);
  });

  it('parks the resume with install-failed when dependency installation fails', async () => {
    const { ws } = workspaceFake({ install: { outcome: 'refused', reason: 'lockfile mismatch' } });
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'install-failed' });
    expect((await fx.repo.get(RUN_ID))?.parked).not.toBeNull();
  });

  it('leaves a run without a worktree-released fact untouched', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws });
    fx.executionJournal.entries.length = 0;
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'resumed', to: 'ready', key: RESUME_KEY });
    expect(calls).toEqual([]);
  });

  it('returns not-configured when the recreate workspace is not wired', async () => {
    const { ws } = workspaceFake({ omit: ['createWorktreeFromRef'] });
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'not-configured' });
  });

  it('a resume of a stopped run calls no workspace method', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws, state: 'stopped' });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'run-stopped' });
    expect(calls).toEqual([]);
  });

  it('a resume with a stale revision calls no workspace method', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx, 1);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'stale-revision' });
    expect(calls).toEqual([]);
  });

  it('a fix-no-progress resume of a stopped run calls no workspace method', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws, state: 'stopped', park: FIX_NO_PROGRESS_PARK });
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'run-stopped' });
    expect(calls).toEqual([]);
  });

  it('a fix-no-progress resume with a stale revision calls no workspace method', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws, park: FIX_NO_PROGRESS_PARK });
    await seedResume(fx, 1);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'stale-revision' });
    expect(calls).toEqual([]);
  });

  it('a resume with a stop pending calls no workspace method', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws });
    await seedStop(fx);
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'stop-pending' });
    expect(calls).toEqual([]);
  });

  it('a fix-no-progress resume with a stop pending calls no workspace method', async () => {
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws, park: FIX_NO_PROGRESS_PARK });
    await seedStop(fx);
    await seedResume(fx);

    expect(await applyResume(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'stop-pending' });
    expect(calls).toEqual([]);
  });

  it('a fix-no-progress resume recreates the worktree before the escalation inspects it', async () => {
    const order: string[] = [];
    const { ws } = workspaceFake();
    const recording = Object.fromEntries(
      Object.entries(ws).map(([name, fn]) => [
        name,
        async (request: never) => {
          order.push(name);
          return (fn as (r: never) => Promise<unknown>)(request);
        },
      ]),
    ) as unknown as ResumeRecreateWorkspace;
    const fx = await resumeFixture({ workspace: recording, park: FIX_NO_PROGRESS_PARK, order });
    await seedResume(fx);
    await applyResume(fx);

    expect(order).toContain('installWorktreeDependencies');
    expect(order).toContain('inspectWorktree');
    expect(order.indexOf('installWorktreeDependencies')).toBeLessThan(order.indexOf('inspectWorktree'));
  });

  it('a refused recreate journals no result, so the resume intent stays pending', async () => {
    const { ws } = workspaceFake({ readRef: { outcome: 'read', headSha: null } });
    const fx = await resumeFixture({ workspace: ws });
    await seedResume(fx);
    await applyResume(fx);

    expect(await resultsOf(fx)).toEqual([]);
    const intents = (await fx.journal.listForKey(RESUME_KEY)).filter((entry) => entry.kind === 'intent');
    expect(intents).toHaveLength(1);
  });
});

describe('ResumeLaneRunUseCase request-time fix-no-progress for a released worktree', () => {
  const requestOf = (fx: ResumeFixture) =>
    fx.resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: newUlid(), nowIso: LATER, expectedRevision: 2 } as never);

  async function released(fact: WorktreeReleasedFact, extra: readonly ActionJournalEntryRecord[] = []) {
    const order: string[] = [];
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws, park: FIX_NO_PROGRESS_PARK, order });
    fx.executionJournal.entries.length = 0;
    fx.executionJournal.entries.push(releaseEntry(fact), ...extra);
    return { fx, order, calls };
  }

  it('escalates from the release fact when the saved patch holds uncommitted work, reading no disk and calling no workspace method', async () => {
    const { fx, order, calls } = await released(FACT);
    const result = await requestOf(fx);
    expect(result).not.toMatchObject({ outcome: 'refused' });
    expect(order).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('keeps the plain refusal for a clean release (no saved patch), with no disk read and no workspace call', async () => {
    const { fx, order, calls } = await released({ ...FACT, patchPath: null });
    expect(await requestOf(fx)).toMatchObject({ outcome: 'refused', reason: 'fix-no-progress' });
    expect(order).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('decides as for a live dirty tree when the released head differs from the attempt head: saved edits still escalate', async () => {
    const { fx, order, calls } = await released({ ...FACT, headSha: 'e'.repeat(40) });
    expect(await requestOf(fx)).not.toMatchObject({ outcome: 'refused' });
    expect(order).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('keeps the plain refusal when the fact names another worktree path', async () => {
    const { fx, order } = await released({ ...FACT, worktreePath: '/srv/worktrees/wo-example-1/elsewhere' });
    expect(await requestOf(fx)).toMatchObject({ outcome: 'refused', reason: 'fix-no-progress' });
    expect(order).toEqual([]);
  });

  const recreateEntry = (phase: 'intent' | 'completed'): ActionJournalEntryRecord => ({
    id: ATTEMPT + ':collect:worktree-recreate:' + phase + ':1',
    attemptId: ATTEMPT,
    workOrderId: WO,
    action: 'collect',
    baseCommit: BASE_COMMIT,
    recordedAtIso: LATER,
    status: 'completed',
    sessionId: null,
    detail: formatWorktreeRecreateDetail(phase, FACT),
  });

  it('keeps the plain refusal once a recreate was begun for the fact', async () => {
    const { fx, order, calls } = await released(FACT, [recreateEntry('intent')]);
    expect(await requestOf(fx)).toMatchObject({ outcome: 'refused', reason: 'fix-no-progress' });
    expect(order).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('keeps the plain refusal once a recreate completed: at request time any state but none refuses', async () => {
    const { fx, order, calls } = await released(FACT, [recreateEntry('completed')]);
    expect(await requestOf(fx)).toMatchObject({ outcome: 'refused', reason: 'fix-no-progress' });
    expect(order).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('keeps the plain refusal when the fact names another attempt than the run\'s last', async () => {
    const other: WorktreeReleasedFact = { ...FACT, attemptId: 'attempt-other' };
    const entry: ActionJournalEntryRecord = { ...releaseEntry(FACT), detail: formatWorktreeReleasedDetail(other) };
    const { fx, order, calls } = await released(FACT);
    fx.executionJournal.entries.length = 0;
    fx.executionJournal.entries.push(entry);
    expect(await requestOf(fx)).toMatchObject({ outcome: 'refused', reason: 'fix-no-progress' });
    expect(order).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('keeps the plain refusal when the journal cannot be read or is malformed', async () => {
    for (const listed of [
      () => Promise.reject(new Error('disk')),
      () => Promise.resolve('not-an-array'),
      () => Promise.resolve([null]),
      () => Promise.resolve([{ action: 'collect', status: 'completed', detail: 'worktree-released/v1 runId=x' }]),
    ]) {
      const { fx, order, calls } = await released(FACT);
      (fx.executionJournal as { listJournalEntriesForAttempt: unknown }).listJournalEntriesForAttempt = listed;
      expect(await requestOf(fx)).toMatchObject({ outcome: 'refused', reason: 'fix-no-progress' });
      expect(order).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  it('inspects the live worktree as before when the recreate dependencies are not wired, calling no recreate method', async () => {
    const order: string[] = [];
    const { ws, calls } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws, park: FIX_NO_PROGRESS_PARK, order, withRecreate: false });
    expect(await requestOf(fx)).toMatchObject({ outcome: 'refused' });
    expect(order).toEqual(['inspectWorktree']);
    expect(calls).toEqual([]);
  });

  it('inspects the live worktree as before when the run has no release fact', async () => {
    const order: string[] = [];
    const { ws } = workspaceFake();
    const fx = await resumeFixture({ workspace: ws, park: FIX_NO_PROGRESS_PARK, order });
    fx.executionJournal.entries.length = 0;
    expect(await requestOf(fx)).toMatchObject({ outcome: 'refused' });
    expect(order).toEqual(['inspectWorktree']);
  });
});

async function fixHarness(options: {
  readonly workspace?: ResumeRecreateWorkspace;
  readonly journal?: MemExecutionJournal;
  readonly withRunRepo?: boolean;
  readonly stopped?: boolean;
  readonly journalFails?: boolean;
  readonly runsAnswer?: unknown;
  readonly journalAnswer?: unknown;
}) {
  const attempts = new AttemptRepositoryAdapter();
  await attempts.saveAttempt(attemptRecord());
  const journal = options.journal ?? new MemExecutionJournal([releaseEntry()]);
  const { ws, calls } = workspaceFake();
  const workspace = options.workspace ?? ws;
  const run = runRecord();
  const runRepo = {
    list: async () => ('runsAnswer' in options ? options.runsAnswer : options.withRunRepo === false ? [] : [run]),
  };
  const deps: PrepareFixAttemptDependencies = {
    attemptRepo: attempts,
    runRepo: runRepo as never,
    ...(options.journalFails === true
      ? {
          runJournal: {
            listForRun: async () => {
              throw new Error('journal fault');
            },
          } as never,
        }
      : {}),
    ...('journalAnswer' in options
      ? { runJournal: { listForRun: async () => options.journalAnswer } as never }
      : {}),
    ...(options.stopped === true
      ? {
          runJournal: {
            listForRun: async () => [laneRunConductEntry(newUlid(), RUN_ID, 'stopped', NOW)],
          } as never,
        }
      : {}),
    worktreeRecreate: depsFor({ journal, workspace }),
  };
  const useCase = new PrepareFixAttemptUseCase(deps);
  return { useCase, attempts, calls, journal };
}

const FIX_REQUEST = {
  fixAttemptId: 'attempt-example-2',
  workOrderId: WO,
  priorAttemptId: ATTEMPT,
  numberedFixes: ['fix the failing check'],
  nowIso: LATER,
};

describe('PrepareFixAttemptUseCase recreates a released worktree before a fix round', () => {
  it('recreate from ref + patch + install continues the fix round', async () => {
    const fx = await fixHarness({});
    const result = await fx.useCase.prepareFixAttempt(FIX_REQUEST as never);

    expect(result.outcome).toBe('prepared');
    expect(fx.calls).toEqual(['resolveContainedPath', 'resolveContainedPath', 'readRefHead', 'createWorktreeFromRef', 'applySavedPatch', 'registerForcedFiles', 'installWorktreeDependencies']);
    expect(await fx.attempts.findAttemptById('attempt-example-2')).not.toBeNull();
  });

  it('refuses the fix round and saves no fix attempt when the recreate refuses', async () => {
    const { ws } = workspaceFake({ readRef: { outcome: 'read', headSha: null } });
    const fx = await fixHarness({ workspace: ws });
    const result = await fx.useCase.prepareFixAttempt(FIX_REQUEST as never);

    expect(result).toEqual({ outcome: 'refused', reason: 'worktree-recreate-refused: ref-missing' });
    expect(await fx.attempts.findAttemptById('attempt-example-2')).toBeNull();
  });

  it('a fix round prepared after a recreate calls no workspace method', async () => {
    const journal = new MemExecutionJournal([releaseEntry()]);
    const first = await fixHarness({ journal });
    expect((await first.useCase.prepareFixAttempt(FIX_REQUEST as never)).outcome).toBe('prepared');

    const second = await fixHarness({ journal });
    expect((await second.useCase.prepareFixAttempt(FIX_REQUEST as never)).outcome).toBe('prepared');
    expect(second.calls).toEqual([]);
  });

  it('a fix round of a stopped run skips the recreate and calls no workspace method', async () => {
    const fx = await fixHarness({ stopped: true });
    expect((await fx.useCase.prepareFixAttempt(FIX_REQUEST as never)).outcome).toBe('prepared');
    expect(fx.calls).toEqual([]);
  });

  it('a fix round refuses store-unreadable and calls no workspace method when the run journal read throws', async () => {
    const fx = await fixHarness({ journalFails: true });
    expect(await fx.useCase.prepareFixAttempt(FIX_REQUEST as never)).toEqual({ outcome: 'refused', reason: 'worktree-recreate-refused: store-unreadable' });
    expect(fx.calls).toEqual([]);
    expect(await fx.attempts.findAttemptById('attempt-example-2')).toBeNull();
  });

  it.each([
    ['a record with a throwing getter', [{ workOrderId: 'other', attemptIds: [], get extra(): never { throw new Error('getter ran'); } }]],
    ['a Proxy list', new Proxy([], {})],
  ])('a fix round refuses store-unreadable when the runs list is %s', async (_name, runsAnswer) => {
    const fx = await fixHarness({ runsAnswer });
    expect(await fx.useCase.prepareFixAttempt(FIX_REQUEST as never)).toEqual({ outcome: 'refused', reason: 'worktree-recreate-refused: store-unreadable' });
    expect(fx.calls).toEqual([]);
  });

  it.each([
    ['an object', { length: 0 }],
    ['null', null],
    ['a string', 'stopped'],
  ])('a fix round refuses store-unreadable and calls no workspace method when the run journal list resolves to %s', async (_name, journalAnswer) => {
    const fx = await fixHarness({ journalAnswer });
    expect(await fx.useCase.prepareFixAttempt(FIX_REQUEST as never)).toEqual({ outcome: 'refused', reason: 'worktree-recreate-refused: store-unreadable' });
    expect(fx.calls).toEqual([]);
    expect(await fx.attempts.findAttemptById('attempt-example-2')).toBeNull();
  });

  it('a fix round whose prior attempt is held by no run continues unchanged', async () => {
    const fx = await fixHarness({ withRunRepo: false });
    expect((await fx.useCase.prepareFixAttempt(FIX_REQUEST as never)).outcome).toBe('prepared');
    expect(fx.calls).toEqual([]);
  });
});
