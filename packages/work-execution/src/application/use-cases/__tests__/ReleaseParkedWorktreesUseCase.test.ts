/**
 * GCPARK1a: ReleaseParkedWorktreesUseCase. Fakes only: no real worktree, host,
 * remote or state directory is touched. Each test asserts the call sequence
 * (push, patch, remove, journal) as well as the verdict, so a check replaced by
 * a constant fails one of a pair.
 */

import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
} from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { WORKTREE_RELEASE_INTENT_VERSION, formatWorktreeReleasedDetail, parseWorktreeReleasedDetail } from '../../../domain/park-release.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type {
  InspectWorktreeForRemovalResult,
  RemoveWorktreeRequest,
  RemoveWorktreeResult,
} from '../../ports/out/WorkspacePort.out-port.js';
import { ReleaseParkedWorktreesUseCase } from '../ReleaseParkedWorktreesUseCase.use-case.js';
import type {
  ParkReleaseWorkspace,
  ParkedWorktreeRemotePort,
  ReleaseParkedWorktreesDependencies,
} from '../ReleaseParkedWorktreesUseCase.use-case.js';

const RUN = 'run-01JB000000000000000000000A';
const WORK_ORDER = 'wo-1';
const ATTEMPT = 'attempt-1';
const HEAD = 'a'.repeat(40);
const BRANCH = `fleet/${RUN}`;
const WORKTREE = '/srv/fleet/worktrees/example';
const PATCH = `${WORKTREE}.${ATTEMPT}.park.patch`;
const PARKED_AT = '2026-12-11T10:00:00.000Z';
const NOW = '2026-12-11T12:00:00.000Z';
const ACTIVITY = '2026-12-11T09:59:00.000Z';

const HOST = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: null,
  model: null,
  variant: null,
};

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: RUN,
    workOrderId: WORK_ORDER,
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT],
    prNumber: null,
    parked: { reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'gating', questionId: null },
    parkCount: 1,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
    ...overrides,
  } as LaneRunRecord;
}

function attemptRecord(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT,
    workOrderId: WORK_ORDER,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: 'b'.repeat(40),
    state: 'ended',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: HOST,
    createdAtIso: PARKED_AT,
    updatedAtIso: PARKED_AT,
    ...overrides,
  };
}

type Facts = Extract<InspectWorktreeForRemovalResult, { outcome: 'inspected' }>['facts'];

function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    path: WORKTREE,
    head: HEAD,
    branch: BRANCH,
    detached: false,
    headOnDefault: false,
    status: { tracked: 0, untracked: 0, unmerged: 0 },
    locked: false,
    inProgressOperations: [],
    lastActivity: { iso: ACTIVITY, unknown: false },
    sizeBytes: 1,
    ...overrides,
  };
}

interface Options {
  run?: LaneRunRecord;
  journalState?: LaneRunStateValue;
  parkedAtIso?: string;
  attempt?: AttemptRecord | null;
  extraAttempts?: AttemptRecord[];
  reservations?: unknown;
  runs?: unknown;
  listForRun?: () => Promise<unknown>;
  listAttempts?: () => Promise<unknown>;
  inspect?: () => Promise<unknown> | unknown;
  inspectSecond?: () => unknown;
  archive?: () => unknown;
  push?: () => unknown;
  readRemote?: () => unknown;
  preserve?: () => unknown;
  preserveWith?: (request: { patchPath: string }) => unknown;
  verify?: () => unknown;
  verifyExact?: (request: { patchPath: string }) => unknown;
  defaultBranch?: string | null;
  staged?: () => unknown;
  remove?: () => unknown;
  append?: () => Promise<void>;
  getRun?: () => Promise<unknown>;
  withoutRemote?: 'push' | 'read' | 'all';
  withoutWorkspace?: 'archive' | 'preserve' | 'verify' | 'verify-exact';
  timeoutMs?: number;
  laneArchive?: (() => unknown) | 'left-out';
  revert?: () => unknown;
  apply?: () => unknown;
  register?: () => unknown;
  journalled?: ActionJournalEntryRecord[];
  withoutSavedEdits?: true;
}

function setup(options: Options = {}) {
  const calls: string[] = [];
  const removeRequests: RemoveWorktreeRequest[] = [];
  const pushRequests: unknown[] = [];
  const archiveRequests: unknown[] = [];
  const journal: ActionJournalEntryRecord[] = [];
  let inspectCount = 0;
  const run = options.run ?? runRecord();
  const attempts = [...(options.attempt === null ? [] : [options.attempt ?? attemptRecord()]), ...(options.extraAttempts ?? [])];

  const workspace = {
    async inspectWorktreeForRemoval() {
      calls.push('inspect');
      inspectCount += 1;
      if (inspectCount > 1 && options.inspectSecond !== undefined) {
        return options.inspectSecond();
      }
      return options.inspect !== undefined ? options.inspect() : { outcome: 'inspected', facts: facts() };
    },
    async removeWorktree(request: RemoveWorktreeRequest) {
      calls.push('remove');
      removeRequests.push(request);
      return (options.remove !== undefined ? options.remove() : { outcome: 'removed', branchTip: HEAD }) as RemoveWorktreeResult;
    },
    async archiveWorktreeHead() {
      calls.push('archive');
      return options.archive !== undefined ? options.archive() : { outcome: 'archived', ref: `refs/archive/${RUN}` };
    },
    async preserveWorktreeEdits(request: { patchPath: string }) {
      calls.push('preserve');
      if (options.preserveWith !== undefined) {
        return options.preserveWith(request);
      }
      return options.preserve !== undefined ? options.preserve() : { outcome: 'preserved', patchPath: PATCH, patchBytes: 10 };
    },
    async verifySavedPatch() {
      calls.push('verify');
      return options.verify !== undefined ? options.verify() : true;
    },
    async verifySavedPatchExact(request: { patchPath: string }) {
      calls.push('verify-exact');
      return options.verifyExact !== undefined ? options.verifyExact(request) : true;
    },
    async resetWorktreeToHead() {
      calls.push('reset');
      return { outcome: 'reset', headCommit: HEAD };
    },
  } as unknown as Record<string, unknown>;
  if (options.withoutWorkspace !== undefined) {
    delete workspace[
      { archive: 'archiveWorktreeHead', preserve: 'preserveWorktreeEdits', verify: 'verifySavedPatch', 'verify-exact': 'verifySavedPatchExact' }[
        options.withoutWorkspace
      ]
    ];
  }

  const remote: ParkedWorktreeRemotePort = {
    async pushBranch(request) {
      calls.push('push');
      pushRequests.push(request);
      return (options.push !== undefined ? options.push() : { outcome: 'pushed' }) as { outcome: 'pushed' };
    },
    async readRemoteBranchHead() {
      calls.push('ls-remote');
      return (options.readRemote !== undefined ? options.readRemote() : { outcome: 'read', headSha: HEAD }) as {
        outcome: 'read';
        headSha: string;
      };
    },
  };
  if (options.withoutRemote === 'push' || options.withoutRemote === 'all') {
    delete remote.pushBranch;
  }
  if (options.withoutRemote === 'read' || options.withoutRemote === 'all') {
    delete remote.readRemoteBranchHead;
  }

  const deps: ReleaseParkedWorktreesDependencies = {
    runRepo: {
      async list() {
        return ('runs' in options ? options.runs : [run]) as readonly LaneRunRecord[];
      },
      async get() {
        return (options.getRun !== undefined ? await options.getRun() : run) as LaneRunRecord | null;
      },
    },
    runJournal: {
      async listForRun(runId: string) {
        if (options.listForRun !== undefined) {
          return (await options.listForRun()) as never;
        }
        return [
          laneRunConductEntry('01JB0000000000000000000001', runId, 'gating', '2026-12-11T09:00:00.000Z'),
          laneRunConductEntry('01JB0000000000000000000002', runId, options.journalState ?? 'parked', options.parkedAtIso ?? PARKED_AT),
        ];
      },
    },
    attemptRepo: {
      async listAttemptsByWorkOrder() {
        return (options.listAttempts !== undefined ? await options.listAttempts() : attempts) as never;
      },
    },
    workOrderRepo: {
      async findWorkOrderById() {
        return { id: WORK_ORDER, projectId: 'project-a' } as never;
      },
    },
    executionJournal: {
      async listJournalEntriesForAttempt() {
        return [...(options.journalled ?? []), ...journal];
      },
      async listActiveReservations() {
        return (options.reservations ?? []) as readonly CapacityReservationRecord[];
      },
      async appendJournalEntry(entry) {
        calls.push('journal');
        if (options.append !== undefined) {
          await options.append();
        }
        journal.push(entry);
      },
    },
    profileRead: {
      async readProjectProfile() {
        return {
          projectId: 'project-a',
          status: 'active',
          repository: 'https://example.com/example.git',
          clones: { 'lane-host': { path: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees' } },
          gateProcedures: [],
          revision: 1,
          ...(options.defaultBranch === undefined ? {} : { defaultBranch: options.defaultBranch }),
        } as never;
      },
    },
    workspace: workspace as unknown as ParkReleaseWorkspace,
    remote,
    ...(typeof options.laneArchive !== 'function'
      ? { laneArchive: options.laneArchive === 'left-out' ? (undefined as never) : null }
      : {
          laneArchive: {
            async archiveLane(request: unknown) {
              calls.push('lane-archive');
              archiveRequests.push(request);
              return (options.laneArchive as () => unknown)() as never;
            },
          },
        }),
    ...(options.withoutSavedEdits === true
      ? {}
      : {
          savedEdits: {
            async revertSavedPatch() {
              calls.push('revert');
              return (options.revert?.() ?? { outcome: 'applied' }) as never;
            },
            async applySavedPatch() {
              calls.push('apply');
              return (options.apply?.() ?? { outcome: 'applied' }) as never;
            },
            async registerForcedFiles() {
              calls.push('register');
              return (options.register?.() ?? { outcome: 'registered' }) as never;
            },
            async readStagedDifference() {
              calls.push('staged');
              return (options.staged === undefined ? { outcome: 'none' } : options.staged()) as never;
            },
          },
        }),
    isProxy: types.isProxy,
    now: () => NOW,
    ...(options.timeoutMs === undefined ? {} : { storeCallTimeoutMs: options.timeoutMs }),
  };
  return { useCase: new ReleaseParkedWorktreesUseCase(deps), calls, removeRequests, pushRequests, archiveRequests, journal };
}

const REAL = { dryRun: false } as const;

const status = (tracked: number, untracked: number) => ({ outcome: 'inspected', facts: facts({ status: { tracked, untracked, unmerged: 0 } }) });

const versions = (journal: readonly ActionJournalEntryRecord[]) => journal.map((entry) => entry.detail?.split(' ')[0]);
/** The open intent of a release an earlier sweep did not end. */
const begun = (): ActionJournalEntryRecord => ({
  id: 'begun', attemptId: ATTEMPT, workOrderId: WORK_ORDER, action: 'collect', baseCommit: 'b'.repeat(40), recordedAtIso: PARKED_AT,
  status: 'completed', sessionId: null,
  detail: formatWorktreeReleasedDetail(
    { runId: RUN, attemptId: ATTEMPT, worktreePath: WORKTREE, branchName: BRANCH, headSha: HEAD, patchPath: PATCH, releasedAtIso: PARKED_AT },
    WORKTREE_RELEASE_INTENT_VERSION,
  ),
});
/** Dirty on the first inspection, clean afterwards. */
const thenClean = (tracked: number, untracked: number) => {
  let inspected = 0;
  return () => ((inspected += 1) === 1 ? status(tracked, untracked) : status(0, 0));
};

describe('ReleaseParkedWorktreesUseCase', () => {
  it('pushes a clean parked worktree past grace, verifies origin, removes it and journals the fact last', async () => {
    const { useCase, calls, removeRequests, pushRequests, journal } = setup({ run: runRecord({ prNumber: 12 }) });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ outcome: 'completed', dryRun: false, refused: [], skipped: [] });
    expect(calls).toEqual(['inspect', 'archive', 'push', 'ls-remote', 'ls-remote', 'inspect', 'remove', 'journal']);
    expect(pushRequests).toEqual([
      { repositoryRoot: '/srv/fleet/clone', worktreePath: WORKTREE, headSha: HEAD, branchName: BRANCH, defaultBranch: null, projectId: 'project-a', recordedHost: HOST },
    ]);
    expect(removeRequests).toHaveLength(1);
    expect(removeRequests[0]).toMatchObject({
      repositoryRoot: '/srv/fleet/clone',
      worktreeRoot: '/srv/fleet/worktrees',
      worktreePath: WORKTREE,
      expectedHead: HEAD,
      expectedBranch: BRANCH,
      expectedLastActivityIso: ACTIVITY,
      manifest: { kind: 'force-unsealed', attemptId: ATTEMPT, approvalReference: 'archive-ref' },
    });
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ action: 'collect', status: 'completed', attemptId: ATTEMPT, workOrderId: WORK_ORDER });
    expect(parseWorktreeReleasedDetail(journal[0]?.detail)).toEqual({
      runId: RUN,
      attemptId: ATTEMPT,
      worktreePath: WORKTREE,
      branchName: BRANCH,
      headSha: HEAD,
      patchPath: null,
      releasedAtIso: NOW,
    });
  });

  it('uses the run branch recorded on the run and pushes only to it', async () => {
    const { useCase, pushRequests } = setup({
      run: runRecord({ branchName: 'fleet/custom' }),
      inspect: () => ({ outcome: 'inspected', facts: facts({ branch: 'fleet/custom' }) }),
    });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ outcome: 'completed', released: [{ branchName: 'fleet/custom' }] });
    expect(pushRequests).toMatchObject([{ branchName: 'fleet/custom' }]);
  });

  it('saves a dirty worktree as a patch, takes its edits out, re-inspects clean, removes it and records the patch in the fact', async () => {
    let inspected = 0;
    const { useCase, calls, journal } = setup({
      inspect: () => {
        inspected += 1;
        return { outcome: 'inspected', facts: facts({ status: { tracked: inspected === 1 ? 2 : 0, untracked: 0, unmerged: 0 } }) };
      },
    });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ outcome: 'completed', released: [{ patchPath: PATCH }] });
    expect(calls).toEqual(['inspect', 'archive', 'push', 'ls-remote', 'staged', 'preserve', 'verify', 'verify-exact', 'journal', 'verify-exact', 'revert', 'ls-remote', 'inspect', 'remove', 'journal']);
    expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-released/v1']);
    expect(parseWorktreeReleasedDetail(journal.at(-1)?.detail)?.patchPath).toBe(PATCH);
  });

  it('keeps a worktree the reverse patch left dirty and removes nothing', async () => {
    const { useCase, calls, journal } = setup({
      inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 2, untracked: 0, unmerged: 0 } }) }),
    });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ outcome: 'completed', released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
    expect(calls).not.toContain('remove');
    expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
  });

  it('keeps a worktree with untracked files, which the patch cannot save', async () => {
    const { useCase, calls } = setup({
      inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 0, untracked: 3, unmerged: 0 } }) }),
    });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'patch-failed' }] });
    expect(calls).toEqual(['inspect']);
  });

  describe('without a lane archive', () => {
    const PREPARED = ['inspect', 'archive', 'push', 'ls-remote', 'staged', 'preserve', 'verify', 'verify-exact'];
    const REMOVAL = ['ls-remote', 'inspect', 'remove'];
    const LATER = { dryRun: false, nowIso: '2026-12-11T13:00:00.000Z' } as const;

    /** A worktree whose edits `revert` takes out and `apply` puts back; the removal is refused the first time. */
    const stateful = (overrides: Options = {}) => {
      let out = false;
      let removals = 0;
      return setup({
        inspect: () => status(out ? 0 : 2, 0),
        verify: () => !out,
        revert: () => { out = true; return { outcome: 'applied' }; },
        apply: () => { out = false; return { outcome: 'applied' }; },
        remove: () => ((removals += 1) === 1 ? { outcome: 'refused', reason: 'busy' } : { outcome: 'removed', branchTip: HEAD }),
        ...overrides,
      });
    };

    it('puts the edits back without an archive when a later step refuses', async () => {
      const { useCase, calls, journal } = stateful();
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'remove-refused' }] });
      expect(calls).toEqual([...PREPARED, 'journal', 'verify-exact', 'revert', ...REMOVAL, 'inspect', 'verify', 'apply', 'register', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
      expect(await useCase.releaseParkedWorktrees(LATER)).toMatchObject({ released: [{ runId: RUN, patchPath: PATCH }], refused: [] });
      expect(versions(journal).slice(2)).toEqual(['worktree-release-intent/v1', 'worktree-released/v1']);
      expect(parseWorktreeReleasedDetail(journal.at(-1)?.detail)?.patchPath).toBe(PATCH);
    });

    it('leaves a release without an archive unfinished when the edits cannot be put back', async () => {
      let applies = 0;
      const { useCase, journal } = stateful({
        inspect: thenClean(2, 0),
        verify: (() => { let verified = 0; return () => (verified += 1) === 1; })(),
        apply: () => ((applies += 1) === 1 ? { outcome: 'refused', reason: 'patch-does-not-apply' } : { outcome: 'applied' }),
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-unfinished' }] });
      expect(versions(journal)).toEqual(['worktree-release-intent/v1']);
      expect(await useCase.releaseParkedWorktrees(LATER)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-put-back' }] });
      expect(applies).toBe(2);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('touches no dirty worktree without the means to put its edits back', async () => {
      const { useCase, calls, journal } = setup({ inspect: () => status(2, 0), withoutSavedEdits: true });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'not-configured' }] });
      expect(calls).toEqual(['inspect']);
      expect(journal).toEqual([]);
    });

    it('takes nothing out when a release without an archive cannot be recorded', async () => {
      const { useCase, calls, journal } = stateful({ append: async () => { throw new Error('store'); } });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-unrecorded' }] });
      expect(calls).toEqual([...PREPARED, 'journal']);
      expect(journal).toEqual([]);
    });

    it('releases a clean worktree without an archive with one journal entry', async () => {
      const { useCase, calls, journal } = setup({ withoutSavedEdits: true });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ runId: RUN, patchPath: null }], refused: [] });
      expect(calls).toEqual(['inspect', 'archive', 'push', 'ls-remote', ...REMOVAL, 'journal']);
      expect(versions(journal)).toEqual(['worktree-released/v1']);
    });

    it('releases with the saved patch once the cause is gone, after ten refused sweeps', async () => {
      const taken = new Set<string>();
      let out = false;
      let refusing = true;
      const { useCase, journal } = setup({
        inspect: () => status(out ? 0 : 2, 0),
        verify: () => !out,
        preserveWith: ({ patchPath }) => {
          if (taken.has(patchPath)) {
            return { outcome: 'refused', reason: 'destination-exists' };
          }
          taken.add(patchPath);
          return { outcome: 'preserved', patchPath, patchBytes: 1 };
        },
        revert: () => { out = true; return { outcome: 'applied' }; },
        apply: () => { out = false; return { outcome: 'applied' }; },
        remove: () => (refusing ? { outcome: 'refused', reason: 'busy' } : { outcome: 'removed', branchTip: HEAD }),
      });
      const sweep = (hour: number) => useCase.releaseParkedWorktrees({ dryRun: false, nowIso: `2026-12-11T${String(hour)}:00:00.000Z` });
      for (let hour = 12; hour < 22; hour += 1) {
        expect(await sweep(hour)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'remove-refused' }] });
      }
      refusing = false;
      expect(await sweep(22)).toMatchObject({ released: [{ runId: RUN, patchPath: PATCH }], refused: [] });
      expect([...taken]).toEqual([PATCH]);
      expect(versions(journal).at(-1)).toBe('worktree-released/v1');
    });

    it.each([
      ['without an archive', false],
      ['with an archive', true],
    ])('%s, leaves a release open while the edits may still be taken out, then puts them back and releases with the patch', async (_label, archiving) => {
      let out = false;
      let answering = false;
      let applies = 0;
      const unanswered = () => ({ outcome: 'unknown', reason: 'unanswered' });
      const takeOut = () => {
        if (!answering) {
          return unanswered();
        }
        out = true;
        return { outcome: 'applied' };
      };
      const { useCase, journal } = setup({
        ...(archiving ? { laneArchive: () => ({ outcome: 'archived', location: '/a/b' }) } : {}),
        inspect: () => status(out ? 0 : 2, 0),
        verify: () => !out,
        revert: takeOut,
        apply: () => { applies += 1; out = false; return { outcome: 'applied' }; },
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'reset-failed' }] });
      expect(versions(journal)).toEqual(['worktree-release-intent/v1']);
      // The command that gave no answer finishes after the sweep has ended.
      out = true;
      answering = true;
      expect(await useCase.releaseParkedWorktrees(LATER)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-put-back' }] });
      expect(applies).toBe(1);
      expect(await useCase.releaseParkedWorktrees({ dryRun: false, nowIso: '2026-12-11T14:00:00.000Z' })).toMatchObject({
        released: [{ runId: RUN, patchPath: PATCH }],
        refused: [],
      });
    });

    it('leaves a release open when the reverse patch stops part way, and the next sweep journals it as undone, applying nothing', async () => {
      const { useCase, calls, journal } = stateful({ revert: () => ({ outcome: 'refused', reason: 'git-refused' }) });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'reset-failed' }] });
      expect(calls).toEqual([...PREPARED, 'journal', 'verify-exact', 'revert']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1']);
      expect(await useCase.releaseParkedWorktrees(LATER)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-put-back' }] });
      expect(calls.slice(PREPARED.length + 3)).toEqual(['inspect', 'verify', 'register', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('leaves a release open, applying nothing, when the removal gives no answer', async () => {
      const { useCase, calls, journal } = stateful({ remove: () => { throw new Error('gone quiet'); } });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'remove-unknown' }] });
      expect(calls).toEqual([...PREPARED, 'journal', 'verify-exact', 'revert', ...REMOVAL]);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1']);
    });

    /** A worktree with a tracked edit made while the first begun entry is written; each patch holds the state it saved. */
    const editedInTheGap = (overrides: Options = {}) => {
      const saved = new Map<string, number>();
      let version = 1;
      let out = false;
      return setup({
        inspect: () => status(out ? 0 : 2, 0),
        verify: () => !out,
        preserveWith: ({ patchPath }) => {
          if (saved.has(patchPath)) {
            return { outcome: 'refused', reason: 'destination-exists' };
          }
          saved.set(patchPath, version);
          return { outcome: 'preserved', patchPath, patchBytes: 1 };
        },
        verifyExact: ({ patchPath }) => saved.get(patchPath) === version,
        append: async () => { version = 2; },
        revert: () => { out = true; return { outcome: 'applied' }; },
        ...overrides,
      });
    };

    it('takes nothing out when the worktree is edited while the begun entry is written', async () => {
      const { useCase, calls, journal } = editedInTheGap();
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
      expect(calls).toEqual([...PREPARED, 'journal', 'verify-exact', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
      const next = `${WORKTREE}.${ATTEMPT}.1.park.patch`;
      expect(await useCase.releaseParkedWorktrees(LATER)).toMatchObject({ released: [{ runId: RUN, patchPath: next }], refused: [] });
      expect(parseWorktreeReleasedDetail(journal.at(-1)?.detail)?.patchPath).toBe(next);
    });

    it('takes nothing out when the second check of the patch gives no answer', async () => {
      let compared = 0;
      const { useCase, calls, journal } = editedInTheGap({
        verifyExact: () => {
          if ((compared += 1) === 1) {
            return true;
          }
          throw new Error('gone quiet');
        },
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
      expect(calls).toEqual([...PREPARED, 'journal', 'verify-exact', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('says the release is unfinished, taking nothing out, when an edit in that gap cannot be journalled as undone', async () => {
      let appended = 0;
      let compared = 0;
      const { useCase, calls } = editedInTheGap({
        verifyExact: () => (compared += 1) === 1,
        append: async () => { if ((appended += 1) > 1) throw new Error('store'); },
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-unfinished' }] });
      expect(calls).toEqual([...PREPARED, 'journal', 'verify-exact', 'journal']);
    });

    it('takes nothing out when a stop is asked for while the begun entry is written', async () => {
      const lane = stateful({ append: async () => { lane.useCase.requestStop(); } });
      expect(await lane.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'stopped' }] });
      expect(lane.calls).toEqual([...PREPARED, 'journal', 'journal']);
      expect(versions(lane.journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('takes nothing out when the run is resumed while the begun entry is written', async () => {
      let resumed = false;
      const { useCase, calls, journal } = stateful({
        append: async () => { resumed = true; },
        getRun: async () => (resumed ? runRecord({ parked: null, revision: 2 }) : runRecord()),
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
      expect(calls).toEqual([...PREPARED, 'journal', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it.each([
      ['another head', { head: 'd'.repeat(40) }],
      ['another branch', { branch: 'fleet/other' }],
    ])('puts nothing into a worktree on %s, and leaves the release open', async (_label, seen) => {
      const { useCase, calls, journal } = setup({
        inspect: () => ({ outcome: 'inspected', facts: facts(seen) }),
        verify: () => false,
        journalled: [begun()],
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-unfinished' }] });
      expect(calls).toEqual(['inspect']);
      expect(journal).toEqual([]);
    });

    it('applies nothing to a worktree whose only change is an untracked file, when the patch check passes', async () => {
      const { useCase, calls } = setup({ inspect: () => status(0, 1), verify: () => true, journalled: [begun()] });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-put-back' }] });
      expect(calls).toEqual(['inspect', 'verify', 'register', 'journal']);
    });

    it.each([
      ['the patch check fails there', false],
      ['the patch check still passes there', true],
    ])('puts the edits of an unfinished release into a clean tree when %s', async (_label, checks) => {
      const { useCase, calls, journal } = setup({ verify: () => checks, journalled: [begun()] });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'release-put-back' }] });
      expect(calls).toEqual(['inspect', 'verify', 'apply', 'register', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-undone/v1']);
    });

    it.each([
      ['with the edits still there', status(2, 0), true, ['inspect', 'verify', 'register', 'journal']],
      ['with the edits applied just now', status(0, 0), false, ['inspect', 'verify', 'apply', 'register', 'journal']],
    ])('registers the forced files before the release is journalled as undone, %s', async (_label, seen, there, expected) => {
      const { useCase, calls, journal } = setup({ inspect: () => seen, verify: () => there, journalled: [begun()] });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'release-put-back' }] });
      expect(calls).toEqual(expected);
      expect(versions(journal)).toEqual(['worktree-release-undone/v1']);
    });

    it.each([
      ['refused', () => ({ outcome: 'refused', reason: 'git-refused' })],
      ['unanswered', () => ({ outcome: 'unknown', reason: 'unanswered' })],
      ['throwing', () => { throw new Error('boom'); }],
    ])('leaves the release unfinished when the forced files cannot be registered: %s', async (_label, register) => {
      const { useCase, journal } = setup({ inspect: () => status(2, 0), verify: () => true, journalled: [begun()], register });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'release-unfinished' }] });
      expect(journal).toEqual([]);
    });

    it('registers the forced files of a tree that reads as clean when the patch is already in it', async () => {
      const { useCase, calls, journal } = setup({
        verify: () => true,
        apply: () => ({ outcome: 'refused', reason: 'patch-does-not-apply' }),
        journalled: [begun()],
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'release-put-back' }] });
      expect(calls).toEqual(['inspect', 'verify', 'apply', 'register', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-undone/v1']);
    });

    it.each([
      ['another refusal', { outcome: 'refused', reason: 'git-refused' }],
      ['no answer', { outcome: 'unknown', reason: 'apply-unanswered' }],
    ])('leaves the release unfinished when applying to a tree that reads as clean gives %s', async (_label, answer) => {
      const { useCase, calls, journal } = setup({ verify: () => true, apply: () => answer, journalled: [begun()] });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'release-unfinished' }] });
      expect(calls).toEqual(['inspect', 'verify', 'apply']);
      expect(journal).toEqual([]);
    });

    it('touches no dirty worktree without the means to register its forced files', async () => {
      const { useCase, calls } = setup({ inspect: () => status(2, 0) });
      delete (useCase as unknown as { deps: { savedEdits: { registerForcedFiles?: unknown } } }).deps.savedEdits.registerForcedFiles;
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'not-configured' }] });
      expect(calls).toEqual(['inspect']);
    });
  });

  describe.each([
    ['without a lane archive', null],
    ['with a lane archive', () => ({ outcome: 'archived', location: '/a/b' })],
  ])('a dirty worktree, %s', (_label, laneArchive) => {
    /** `revert` takes the edits out and `apply` puts them back; `late` is what an edit made meanwhile leaves behind. */
    const lane = (overrides: Options = {}, late = 0) => {
      let out = false;
      return setup({
        ...(laneArchive === null ? {} : { laneArchive }),
        inspect: () => status(out ? late : 1, 0),
        verify: () => !out,
        revert: () => { out = true; return { outcome: 'applied' }; },
        apply: () => { out = false; return { outcome: 'applied' }; },
        ...overrides,
      });
    };
    /** The calls from the begun entry on. */
    const fromIntent = (calls: readonly string[]) => calls.slice(calls.indexOf('journal'));

    it('takes the saved edits out with the reverse patch', async () => {
      const { useCase, calls } = lane();
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ patchPath: PATCH }], refused: [] });
      expect(fromIntent(calls)).toEqual(['journal', 'verify-exact', 'revert', 'ls-remote', 'inspect', 'remove', 'journal']);
      expect(calls).not.toContain('reset');
    });

    it('keeps an edit written after the last check, and puts the saved edits back beside it', async () => {
      const { useCase, calls, journal } = lane({}, 1);
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
      expect(fromIntent(calls)).toEqual(['journal', 'verify-exact', 'revert', 'ls-remote', 'inspect', 'inspect', 'verify', 'apply', 'register', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('changes nothing when the reverse patch does not apply', async () => {
      const { useCase, calls, journal } = lane({ revert: () => ({ outcome: 'refused', reason: 'patch-does-not-apply' }) });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
      expect(fromIntent(calls)).toEqual(['journal', 'verify-exact', 'revert', 'journal']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('leaves the release open when the reverse patch gives no answer', async () => {
      const { useCase, calls, journal } = lane({ revert: () => ({ outcome: 'unknown', reason: 'apply-unanswered' }) });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'reset-failed' }] });
      expect(fromIntent(calls)).toEqual(['journal', 'verify-exact', 'revert']);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1']);
    });

    it.each([
      ['present', () => ({ outcome: 'present' })],
      ['unknown', () => ({ outcome: 'unknown', reason: 'difference-unread' })],
      ['unreadable', () => undefined],
      ['throwing', () => { throw new Error('boom'); }],
    ])('saves and journals nothing when the question before the save answers %s', async (_answer, staged) => {
      const { useCase, calls, journal } = lane({ staged });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'patch-failed' }] });
      expect(calls).toEqual(['inspect', 'archive', 'push', 'ls-remote', 'staged']);
      expect(journal).toEqual([]);
    });

    it('does not ask that question of a clean worktree', async () => {
      const { useCase, calls } = lane({ inspect: () => status(0, 0), staged: () => ({ outcome: 'present' }) });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ patchPath: null }], refused: [] });
      expect(calls).not.toContain('staged');
    });

    it('touches no dirty worktree without the means to ask that question', async () => {
      const { useCase, calls } = lane();
      delete (useCase as unknown as { deps: { savedEdits: { readStagedDifference?: unknown } } }).deps.savedEdits.readStagedDifference;
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'not-configured' }] });
      expect(calls).toEqual(['inspect']);
    });
  });

  describe('with a lane archive configured', () => {
    const archived = () => ({ outcome: 'archived', location: '/a/b', treeId: 'c'.repeat(40), existing: false, secretShaped: false });
    const WITH_ARCHIVE = ['inspect', 'archive', 'push', 'ls-remote'];

    it.each([['tracked edits', 2, 0], ['untracked files only', 0, 3]])(
      'proves the archive and the patch before it takes %s out, and journals the intent before and the fact after',
      async (_label, tracked, untracked) => {
        const { useCase, calls, archiveRequests, journal } = setup({
          laneArchive: archived,
          attempt: attemptRecord({ briefPackagePath: `${WORKTREE}/.lane/brief.md` }),
          inspect: thenClean(tracked, untracked),
        });
        expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ patchPath: PATCH }], refused: [] });
        expect(calls).toEqual([...WITH_ARCHIVE, 'staged', 'preserve', 'verify', 'lane-archive', 'verify-exact', 'journal', 'verify-exact', 'revert', 'ls-remote', 'inspect', 'remove', 'journal']);
        expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-released/v1']);
        expect(archiveRequests).toEqual([{
          runId: RUN, workOrderId: WORK_ORDER, attemptId: ATTEMPT, parkedReason: 'seat-plan-exhausted',
          repositoryRoot: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees', worktreePath: WORKTREE,
          expectedHead: HEAD, briefPath: `${WORKTREE}/.lane/brief.md`, restore: { patchPath: PATCH }, nowIso: NOW, recordedHost: HOST,
        }]);
      },
    );

    it.each([
      ['refused', () => ({ outcome: 'refused', reason: 'not-reproducible' }), 'lane-archive-refused'],
      ['unanswered', () => ({ outcome: 'unknown', step: 'diff' }), 'lane-archive-unknown'],
      ['nowhere', () => ({ outcome: 'archived' }), 'lane-archive-unknown'],
      ['unreadable', () => undefined, 'lane-archive-unknown'],
      ['throwing', () => { throw new Error('boom'); }, 'lane-archive-unknown'],
    ])('keeps the worktree untouched when the archive is %s', async (_label, laneArchive, reason) => {
      const { useCase, calls, journal } = setup({ laneArchive, inspect: () => status(1, 2) });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
      expect(calls).toEqual([...WITH_ARCHIVE, 'staged', 'preserve', 'verify', 'lane-archive']);
      expect(journal).toEqual([]);
    });

    const CLEAN_REMOVAL = [...WITH_ARCHIVE, 'lane-archive', 'ls-remote', 'inspect', 'remove'];

    it('writes no intent or undone journal entry when removing a clean archived worktree is refused', async () => {
      const { useCase, calls, journal } = setup({ laneArchive: archived, remove: () => ({ outcome: 'refused', reason: 'busy' }) });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'remove-refused' }] });
      expect(calls).toEqual(CLEAN_REMOVAL);
      expect(journal).toEqual([]);
    });

    it('refuses a clean archived worktree without journalling when resumed or stopped during archive', async () => {
      let resumed = false;
      const resumedLane = setup({
        laneArchive: () => { resumed = true; return archived(); },
        getRun: async () => (resumed ? runRecord({ parked: null, revision: 2 }) : runRecord()),
      });
      const stoppedLane = setup({ laneArchive: () => { stoppedLane.useCase.requestStop(); return archived(); } });
      for (const [lane, reason] of [[resumedLane, 'state-changed'], [stoppedLane, 'stopped']] as const) {
        expect(await lane.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
        expect(lane.calls).toEqual([...WITH_ARCHIVE, 'lane-archive']);
        expect(lane.journal).toEqual([]);
      }
    });

    it('releases a clean worktree with a lane archive using only the released journal entry', async () => {
      const { useCase, calls, journal } = setup({ laneArchive: archived });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ runId: RUN, patchPath: null }], refused: [] });
      expect(calls).toEqual([...CLEAN_REMOVAL, 'journal']);
      expect(versions(journal)).toEqual(['worktree-released/v1']);
    });

    it.each([
      ['with a lane archive', archived, 2],
      ['without a lane archive', undefined, 1],
    ])('reads a clean run again after the archive only: %s', async (_label, laneArchive, expected) => {
      let reads = 0;
      const { useCase } = setup({
        ...(laneArchive === undefined ? {} : { laneArchive }),
        getRun: async () => { reads += 1; return runRecord(); },
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ runId: RUN }] });
      expect(reads).toBe(expected);
    });

    it('settles a legacy null-patch release intent without restoring edits', async () => {
      const legacy = (): ActionJournalEntryRecord => ({
        ...begun(),
        detail: formatWorktreeReleasedDetail(
          { runId: RUN, attemptId: ATTEMPT, worktreePath: WORKTREE, branchName: BRANCH, headSha: HEAD, patchPath: null, releasedAtIso: PARKED_AT },
          WORKTREE_RELEASE_INTENT_VERSION,
        ),
      });
      expect(parseWorktreeReleasedDetail(legacy().detail, WORKTREE_RELEASE_INTENT_VERSION)?.patchPath).toBeNull();

      const standing = setup({ laneArchive: archived, journalled: [legacy()] });
      expect(await standing.useCase.releaseParkedWorktrees(REAL)).toEqual(
        expect.objectContaining({ released: [], refused: [{ runId: RUN, reason: 'release-put-back' }] }),
      );
      expect(standing.calls).toEqual(['inspect', 'journal']);
      expect(versions(standing.journal)).toEqual(['worktree-release-undone/v1']);

      const gone = setup({ laneArchive: archived, journalled: [legacy()], inspect: () => ({ outcome: 'refused', reason: 'not-a-linked-worktree' }) });
      expect(await gone.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ runId: RUN, patchPath: null }], refused: [] });
      expect(gone.calls).toEqual(['inspect', 'journal']);
      expect(versions(gone.journal)).toEqual(['worktree-released/v1']);
      expect(parseWorktreeReleasedDetail(gone.journal[0]?.detail)?.patchPath).toBeNull();
    });

    it('keeps a worktree in a merge conflict, archived or not', async () => {
      const { useCase, calls } = setup({
        laneArchive: archived,
        inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 0, untracked: 0, unmerged: 1 } }) }),
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'patch-failed' }] });
      expect(calls).toEqual(['inspect']);
    });

    it('puts the edits back when a later step refuses, and leaves the intent open when it cannot', async () => {
      for (const [apply, reason, last] of [
        [() => ({ outcome: 'applied' }), 'remove-refused', 'worktree-release-undone/v1'],
        [() => ({ outcome: 'refused', reason: 'patch-does-not-apply' }), 'release-unfinished', 'worktree-release-intent/v1'],
      ] as const) {
        let verified = 0;
        const { useCase, calls, journal } = setup({
          laneArchive: archived, inspect: thenClean(1, 1), remove: () => ({ outcome: 'refused', reason: 'busy' }), apply,
          verify: () => (verified += 1) === 1,
        });
        expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
        expect(calls).toContain('apply');
        expect(versions(journal).at(-1)).toBe(last);
      }
    });

    const UNTOUCHED = [...WITH_ARCHIVE, 'staged', 'preserve', 'verify', 'lane-archive', 'verify-exact', 'journal', 'journal'];

    it('touches nothing when the run is resumed while it is being archived, and journals the release as undone', async () => {
      let resumed = false;
      const { useCase, calls, journal } = setup({
        laneArchive: () => { resumed = true; return archived(); },
        inspect: thenClean(1, 1),
        getRun: async () => (resumed ? runRecord({ parked: null, revision: 2 }) : runRecord()),
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
      expect(calls).toEqual(UNTOUCHED);
      expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('touches nothing when a stop is asked for while the lane is being archived, and journals the release as undone', async () => {
      const lane = setup({ laneArchive: () => { lane.useCase.requestStop(); return archived(); }, inspect: thenClean(1, 1) });
      expect(await lane.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'stopped' }] });
      expect(lane.calls).toEqual(UNTOUCHED);
      expect(versions(lane.journal)).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('says the release is unfinished when a late stop cannot be journalled as undone, and still touches nothing', async () => {
      let appended = 0;
      const lane = setup({
        laneArchive: () => { lane.useCase.requestStop(); return archived(); },
        inspect: thenClean(1, 1),
        append: async () => { if ((appended += 1) > 1) throw new Error('store'); },
      });
      expect(await lane.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'release-unfinished' }] });
      expect(lane.calls).toEqual(UNTOUCHED);
      expect(versions(lane.journal)).toEqual(['worktree-release-intent/v1']);
    });

    it.each([
      ['its edits still in the worktree', status(1, 1), true, 'release-unfinished', ['inspect', 'verify'], []],
      ['its edits out of the worktree', status(0, 0), false, 'release-unfinished', ['inspect', 'verify'], []],
    ])('with the archive switched off again, refuses an unfinished release with %s', async (_label, seen, there, reason, expected, journalled) => {
      const { useCase, calls, journal } = setup({ inspect: () => seen, verify: () => there, journalled: [begun()], withoutSavedEdits: true });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
      expect(calls).toEqual(expected);
      expect(versions(journal)).toEqual(journalled);
    });

    it('with the archive switched off again, records the removal an unfinished release had already done', async () => {
      const { useCase, calls, journal } = setup({ inspect: () => ({ outcome: 'refused', reason: 'not-a-linked-worktree' }), journalled: [begun()] });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [{ runId: RUN, patchPath: PATCH }], refused: [] });
      expect(calls).toEqual(['inspect', 'journal']);
      expect(versions(journal)).toEqual(['worktree-released/v1']);
    });

    it('is not configured without the means to put edits back, and touches nothing', async () => {
      const { useCase, calls } = setup({ laneArchive: archived });
      delete (useCase as unknown as { deps: { savedEdits?: unknown } }).deps.savedEdits;
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ refused: [{ runId: RUN, reason: 'not-configured' }] });
      expect(calls).toEqual([]);
    });

    it('releases nothing when it was not told whether to archive', async () => {
      const { useCase, calls } = setup({ laneArchive: 'left-out' });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'not-configured' }] });
      expect(calls).toEqual([]);
    });

    it('passes a relative brief path on as recorded, and null only when there is none', async () => {
      for (const briefPackagePath of ['.lane/brief.md', null]) {
        const { useCase, archiveRequests } = setup({ laneArchive: archived, attempt: attemptRecord({ briefPackagePath }) });
        await useCase.releaseParkedWorktrees(REAL);
        expect(archiveRequests).toMatchObject([{ briefPath: briefPackagePath }]);
      }
    });

    it('a dry run writes no archive, whatever the worktree holds', async () => {
      for (const untracked of [0, 3]) {
        const { useCase, calls } = setup({ laneArchive: archived, inspect: () => status(0, untracked) });
        await useCase.releaseParkedWorktrees({ dryRun: true });
        expect(calls).toEqual(['inspect']);
      }
    });
  });

  it('keeps the worktree and returns a typed refusal when the push fails, throws or times out', async () => {
    for (const push of [
      () => ({ outcome: 'refused', reason: 'non-fast-forward' }),
      () => ({ outcome: 'unknown', reason: 'ssh' }),
      () => {
        throw new Error('boom');
      },
      () => undefined,
      () => ({ outcome: 'pushed', extra: true, hostile: new Proxy({}, {}) }),
    ]) {
      const { useCase, calls, journal } = setup({ push });
      const result = await useCase.releaseParkedWorktrees(REAL);
      expect(result).toMatchObject({ outcome: 'completed', released: [], refused: [{ runId: RUN, reason: 'push-failed' }] });
      expect(calls).not.toContain('remove');
      expect(calls).not.toContain('ls-remote');
      expect(journal).toEqual([]);
    }
  });

  it('keeps the worktree when the remote does not show the pushed head (ls-remote disagrees, is absent or unknown)', async () => {
    for (const readRemote of [
      () => ({ outcome: 'read', headSha: 'b'.repeat(40) }),
      () => ({ outcome: 'read', headSha: null }),
      () => ({ outcome: 'unknown', reason: 'ssh' }),
      () => {
        throw new Error('boom');
      },
    ]) {
      const { useCase, calls, journal } = setup({ readRemote });
      const result = await useCase.releaseParkedWorktrees(REAL);
      expect(result).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'origin-unverified' }] });
      expect(calls).toContain('push');
      expect(calls).not.toContain('remove');
      expect(journal).toEqual([]);
    }
  });

  it('re-reads the remote as the last step before the removal and keeps the worktree when it moved, vanished or cannot be read', async () => {
    for (const [second, reason] of [
      [() => ({ outcome: 'read', headSha: 'b'.repeat(40) }), 'remote-moved'],
      [() => ({ outcome: 'read', headSha: null }), 'remote-moved'],
      [() => ({ outcome: 'unknown', reason: 'ssh' }), 'remote-unverified'],
      [
        () => {
          throw new Error('boom');
        },
        'remote-unverified',
      ],
    ] as const) {
      let reads = 0;
      const { useCase, calls, journal } = setup({
        readRemote: () => {
          reads += 1;
          return reads === 1 ? { outcome: 'read', headSha: HEAD } : second();
        },
      });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
      expect(calls.filter((call) => call === 'ls-remote')).toHaveLength(2);
      expect(calls).not.toContain('remove');
      expect(journal).toEqual([]);
    }
    const ok = setup();
    await ok.useCase.releaseParkedWorktrees(REAL);
    expect(ok.calls.slice(ok.calls.indexOf('remove') - 2, ok.calls.indexOf('remove'))).toEqual(['ls-remote', 'inspect']);
  });

  it('keeps the worktree when the local head changed between the two checks, even though the remote still matches the old head', async () => {
    const { useCase, calls } = setup({
      inspectSecond: () => ({ outcome: 'inspected', facts: facts({ head: 'c'.repeat(40) }) }),
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'state-changed' }] });
    expect(calls).not.toContain('remove');
  });

  it('keeps a dirty worktree when the patch cannot be saved and takes nothing out and removes nothing', async () => {
    const dirty = () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) });
    for (const preserve of [
      () => ({ outcome: 'error', reason: 'disk' }),
      () => ({ outcome: 'refused', reason: 'git-refused' }),
      () => ({ outcome: 'refused', reason: 'nothing-to-preserve' }),
      () => {
        throw new Error('boom');
      },
    ]) {
      const { useCase, calls, journal } = setup({ inspect: dirty, preserve });
      const result = await useCase.releaseParkedWorktrees(REAL);
      expect(result).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'patch-failed' }] });
      expect(calls).not.toContain('revert');
      expect(calls).not.toContain('remove');
      expect(journal).toEqual([]);
    }
  });

  it('never relies on an existing patch that differs: it saves the current state to the next free sibling name and verifies that file', async () => {
    const dirty = () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) });
    const seen: string[] = [];
    let taken = 1;
    let compared = 0;
    const { useCase, calls } = setup({
      // The taken name holds another state; the new one matches.
      verifyExact: () => (compared += 1) > 1,
      inspect: dirty,
      inspectSecond: () => ({ outcome: 'inspected', facts: facts() }),
      preserveWith: (request) => {
        seen.push(request.patchPath);
        taken -= 1;
        return taken >= 0
          ? { outcome: 'refused', reason: 'destination-exists' }
          : { outcome: 'preserved', patchPath: request.patchPath, patchBytes: 1 };
      },
    });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(seen).toEqual([PATCH, `${WORKTREE}.${ATTEMPT}.1.park.patch`]);
    expect(result).toMatchObject({ released: [{ patchPath: `${WORKTREE}.${ATTEMPT}.1.park.patch` }], refused: [] });
    expect(calls.filter((call) => call === 'verify')).toHaveLength(1);
  });

  it('keeps the worktree when the new patch fails verification or every sibling name is taken, and takes nothing out', async () => {
    const dirty = () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) });
    const failedVerify = setup({ inspect: dirty, verify: () => false });
    expect(await failedVerify.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'patch-failed' }] });
    expect(failedVerify.calls).not.toContain('revert');
    expect(failedVerify.calls).not.toContain('remove');

    const names: string[] = [];
    const exhausted = setup({
      inspect: dirty,
      verifyExact: () => false,
      preserveWith: (request) => {
        names.push(request.patchPath);
        return { outcome: 'refused', reason: 'destination-exists' };
      },
    });
    expect(await exhausted.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'patch-failed' }] });
    expect(names).toHaveLength(9);
    expect(exhausted.calls).not.toContain('verify');
    expect(exhausted.calls).not.toContain('revert');
    expect(exhausted.calls).not.toContain('remove');
  });

  it('runs archive, push and ls-remote before re-reading the parked state: a resumed run is refused as state-changed and is not patched, reverted or removed', async () => {
    const { useCase, calls } = setup({
      inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      getRun: async () => runRecord({ parked: null }),
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
    expect(calls).toEqual(['inspect', 'archive', 'push', 'ls-remote']);
  });

  it('keeps the worktree when the reverse patch fails', async () => {
    const { useCase, calls } = setup({
      inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      revert: () => ({ outcome: 'refused', reason: 'git-refused' }),
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'reset-failed' }] });
    expect(calls).not.toContain('remove');
  });

  it('keeps a parked worktree within the grace period: skipped, no push, no patch, no removal', async () => {
    const { useCase, calls } = setup({ parkedAtIso: '2026-12-11T11:45:00.000Z' });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ released: [], refused: [], skipped: [{ runId: RUN, reason: 'within-grace' }] });
    expect(calls).toEqual([]);
  });

  it('honours the requested grace: a park 15 minutes old is released at 10 minutes and kept at 20', async () => {
    const parkedAtIso = '2026-12-11T11:45:00.000Z';
    expect(await setup({ parkedAtIso }).useCase.releaseParkedWorktrees({ dryRun: false, graceMinutes: 20 })).toMatchObject({
      released: [],
      skipped: [{ reason: 'within-grace' }],
    });
    expect(await setup({ parkedAtIso }).useCase.releaseParkedWorktrees({ dryRun: false, graceMinutes: 10 })).toMatchObject({
      released: [{ runId: RUN }],
    });
  });

  it('keeps the worktree while an attempt of the work order is live', async () => {
    for (const state of ['running', 'dispatching', 'reconciling', 'blocked', 'intent-recorded'] as const) {
      const { useCase, calls } = setup({ extraAttempts: [attemptRecord({ id: 'attempt-2', state })] });
      const result = await useCase.releaseParkedWorktrees(REAL);
      expect(result).toMatchObject({ released: [], refused: [], skipped: [{ runId: RUN, reason: 'live-attempt' }] });
      expect(calls).toEqual([]);
    }
  });

  it('keeps the worktree while a reservation holds one of its attempts', async () => {
    const reservation: CapacityReservationRecord = {
      id: 'res-1',
      attemptId: ATTEMPT,
      hostId: 'lane-host',
      slotIndex: 0,
      held: true,
      seatTool: null,
      reservedAtIso: PARKED_AT,
      releasedAtIso: null,
    };
    const { useCase, calls } = setup({ reservations: [reservation] });
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ released: [], skipped: [{ runId: RUN, reason: 'live-attempt' }] });
    expect(calls).toEqual([]);
  });

  it('leaves active, terminal and unknown runs untouched', async () => {
    for (const journalState of ['gating', 'merged', 'stopped', 'ready'] as const) {
      const { useCase, calls } = setup({ journalState });
      const result = await useCase.releaseParkedWorktrees(REAL);
      expect(result).toMatchObject({ released: [], refused: [], skipped: [{ runId: RUN, reason: 'not-parked' }] });
      expect(calls).toEqual([]);
    }
    const unparked = setup({ run: runRecord({ parked: null }) });
    expect(await unparked.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [], skipped: [] });
    expect(unparked.calls).toEqual([]);
  });

  it('refuses a run whose parked conduct timestamp is malformed as record-malformed and keeps the worktree', async () => {
    const { useCase, calls } = setup({
      listForRun: async () => [laneRunConductEntry('01JB0000000000000000000001', RUN, 'parked', 'not a time')],
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'record-malformed' }] });
    expect(calls).toEqual([]);
  });

  it('refuses a branch-mismatched, detached, locked or busy worktree and keeps it', async () => {
    const cases: [Partial<Facts>, string][] = [
      [{ branch: 'fleet/other' }, 'branch-mismatch'],
      [{ branch: null, detached: true }, 'detached'],
      [{ locked: true }, 'locked'],
      [{ inProgressOperations: ['rebase-merge'] }, 'busy'],
      [{ lastActivity: { iso: null, unknown: false } }, 'busy'],
      [{ lastActivity: { iso: ACTIVITY, unknown: true } }, 'busy'],
      [{ processInside: true }, 'busy'],
      [{ processInside: null }, 'busy'],
    ];
    for (const [override, reason] of cases) {
      const { useCase, calls } = setup({ inspect: () => ({ outcome: 'inspected', facts: facts(override) }) });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
      expect(calls).toEqual(['inspect']);
    }
  });

  it('skips a worktree git no longer lists, and refuses one the workspace cannot answer for', async () => {
    const gone = setup({ inspect: () => ({ outcome: 'refused', reason: 'not-a-linked-worktree' }) });
    expect(await gone.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [], skipped: [{ reason: 'already-gone' }] });
    for (const inspect of [() => ({ outcome: 'unknown', reason: 'ssh' }), () => ({ outcome: 'inspected', facts: { head: 'x' } }), () => null]) {
      const unknown = setup({ inspect });
      expect(await unknown.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'store-unreadable' }] });
      expect(unknown.calls).toEqual(['inspect']);
    }
  });

  it('refuses not-configured when a port method is missing, and keeps the worktree', async () => {
    const cases: Options[] = [
      { withoutRemote: 'push' },
      { withoutRemote: 'read' },
      { withoutRemote: 'all' },
      { withoutWorkspace: 'archive' },
      {
        withoutWorkspace: 'preserve',
        inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      },
      {
        withoutWorkspace: 'verify',
        inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      },
      {
        withoutWorkspace: 'verify-exact',
        inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      },
    ];
    for (const options of cases) {
      const { useCase, calls, journal } = setup(options);
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'not-configured' }] });
      expect(calls.filter((call) => call !== 'inspect')).toEqual([]);
      expect(journal).toEqual([]);
    }
  });

  it('refuses and keeps the worktree when archiveWorktreeHead refuses, is unknown or throws', async () => {
    const cases: [() => unknown, string][] = [
      [() => ({ outcome: 'refused', reason: 'unknown-commit' }), 'archive-refused'],
      [() => ({ outcome: 'unpublished' }), 'archive-refused'],
      [() => ({ outcome: 'unknown', reason: 'ssh' }), 'archive-unknown'],
      [() => ({ outcome: 'archived', ref: 'refs/heads/x' }), 'archive-unknown'],
      [
        () => {
          throw new Error('boom');
        },
        'archive-unknown',
      ],
    ];
    for (const [archive, reason] of cases) {
      const { useCase, calls } = setup({ archive });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
      expect(calls).toEqual(['inspect', 'archive']);
    }
    for (const outcome of ['published', 'patch-equivalent']) {
      expect(await setup({ archive: () => ({ outcome }) }).useCase.releaseParkedWorktrees(REAL)).toMatchObject({
        released: [{ runId: RUN }],
      });
    }
  });

  it('keeps the run when its parked state changed between the first read and the removal', async () => {
    let reads = 0;
    const { useCase, calls, journal } = setup({
      listForRun: async () => {
        reads += 1;
        return [
          laneRunConductEntry('01JB0000000000000000000001', RUN, 'parked', PARKED_AT),
          ...(reads > 1 ? [laneRunConductEntry('01JB0000000000000000000002', RUN, 'gating', NOW)] : []),
        ];
      },
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'state-changed' }] });
    expect(calls).not.toContain('remove');
    expect(journal).toEqual([]);

    const resumed = setup({ getRun: async () => runRecord({ parked: null }) });
    expect(await resumed.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'state-changed' }] });
    expect(resumed.calls).not.toContain('remove');
  });

  it('keeps the run when HEAD moved between the two inspections', async () => {
    const { useCase, calls } = setup({
      inspectSecond: () => ({ outcome: 'inspected', facts: facts({ head: 'c'.repeat(40) }) }),
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'state-changed' }] });
    expect(calls).not.toContain('remove');
  });

  it('reports remove-refused when removeWorktree refuses, and journals nothing', async () => {
    const { useCase, journal } = setup({ remove: () => ({ outcome: 'refused', reason: 'head-moved' }) });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'remove-refused' }] });
    expect(journal).toEqual([]);
  });

  it('reports remove-unknown when removeWorktree is partial, unknown, throws or answers an unreadable tip', async () => {
    for (const remove of [
      () => ({ outcome: 'partial', detail: 'directory-present' }),
      () => ({ outcome: 'unknown', reason: 'ssh' }),
      () => ({ outcome: 'removed', branchTip: 'nope' }),
      () => null,
      () => {
        throw new Error('boom');
      },
    ]) {
      const { useCase, journal } = setup({ remove });
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'remove-unknown' }] });
      expect(journal).toEqual([]);
    }
  });

  it('reports journal-failed when the fact cannot be journalled after the removal succeeded', async () => {
    const { useCase, calls } = setup({
      append: async () => {
        throw new Error('disk full');
      },
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'journal-failed' }] });
    expect(calls.indexOf('remove')).toBeLessThan(calls.indexOf('journal'));
  });

  it('names the pushed branch and the saved patch when the fact cannot be journalled after the removal', async () => {
    let appended = 0;
    const { useCase } = setup({
      inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      inspectSecond: () => ({ outcome: 'inspected', facts: facts() }),
      // The begun entry is written; the fact after the removal is not.
      append: async () => {
        if ((appended += 1) > 1) {
          throw new Error('disk full');
        }
      },
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({
      released: [],
      refused: [{ runId: RUN, reason: 'journal-failed', branchName: BRANCH, patchPath: PATCH }],
    });
  });

  it('keeps a worktree already removed with no fact: a retry skips it and touches nothing', async () => {
    const { useCase, calls } = setup({ inspect: () => ({ outcome: 'refused', reason: 'not-a-linked-worktree' }) });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], skipped: [{ runId: RUN, reason: 'already-gone' }] });
    expect(calls).toEqual(['inspect']);
  });

  it('refuses a protected run branch, a release branch and the profile default branch with exactly protected-branch, before any workspace or remote call', async () => {
    for (const [branch, defaultBranch] of [
      ['main', undefined],
      ['master', undefined],
      ['trunk', undefined],
      ['release/1.0', undefined],
      ['releases/x', undefined],
      ['refs/heads/x', undefined],
      ['fleet/custom', 'fleet/custom'],
    ] as const) {
      const { useCase, calls, journal } = setup({
        run: runRecord({ branchName: branch } as Partial<LaneRunRecord>),
        ...(defaultBranch === undefined ? {} : { defaultBranch }),
      });
      const result = await useCase.releaseParkedWorktrees(REAL);
      expect(result, branch).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'protected-branch' }] });
      expect(calls, branch).toEqual([]);
      expect(journal, branch).toEqual([]);
    }
  });

  it('refuses an unsafe branch spelling as record-malformed, not as a protected branch', async () => {
    for (const branchName of ['-x', 'a..b', 'x.lock']) {
      const { useCase, calls } = setup({ run: runRecord({ branchName } as Partial<LaneRunRecord>) });
      expect(await useCase.releaseParkedWorktrees(REAL), branchName).toMatchObject({ refused: [{ reason: 'record-malformed' }] });
      expect(calls).toEqual([]);
    }
  });

  it('refuses record-malformed when the profile carries a default branch that is not a string', async () => {
    for (const defaultBranch of [7, true, {}, ['main']]) {
      const { useCase, calls } = setup({ defaultBranch: defaultBranch as never });
      expect(await useCase.releaseParkedWorktrees(REAL), JSON.stringify(defaultBranch)).toMatchObject({ refused: [{ reason: 'record-malformed' }] });
      expect(calls).toEqual([]);
    }
  });

  it('stops starting runs once the deadline has passed and says so', async () => {
    const { useCase, calls } = setup();
    const result = await useCase.releaseParkedWorktrees({ ...REAL, deadlineAtMs: Date.now() - 1 });
    expect(result).toMatchObject({ outcome: 'completed', released: [], stoppedAtDeadline: true });
    expect(calls).toEqual([]);
    const later = await setup().useCase.releaseParkedWorktrees({ ...REAL, deadlineAtMs: Date.now() + 60_000 });
    expect(later).toMatchObject({ outcome: 'completed', released: [{ runId: RUN }] });
    expect(later).not.toHaveProperty('stoppedAtDeadline');
  });

  const manyRuns = (count: number): LaneRunRecord[] =>
    Array.from({ length: count }, (_, i) => runRecord({ runId: 'run-01JB00000000000000000' + String(i).padStart(5, '0') } as Partial<LaneRunRecord>));

  it('stops examining runs at the deadline when every run times out, and leaves the rest', async () => {
    const { useCase } = setup({ runs: manyRuns(200), timeoutMs: 15, listAttempts: () => new Promise(() => undefined) });
    const started = Date.now();
    const result = await useCase.releaseParkedWorktrees({ ...REAL, deadlineAtMs: started + 150 });
    expect(result).toMatchObject({ outcome: 'completed', released: [], stoppedAtDeadline: true });
    if (result.outcome === 'completed') {
      expect(result.refused.length).toBeGreaterThan(0);
      expect(result.refused.length).toBeLessThan(200);
      expect(result.refused.every((entry) => entry.reason === 'timeout')).toBe(true);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('examines at most maxExamined parked runs, refused or skipped alike, and says so', async () => {
    const { useCase } = setup({ runs: manyRuns(10), listAttempts: () => Promise.resolve([]) });
    const result = await useCase.releaseParkedWorktrees({ ...REAL, maxExamined: 3 });
    expect(result).toMatchObject({ outcome: 'completed', cappedAtExamined: true });
    if (result.outcome === 'completed') {
      expect(result.refused.length + result.skipped.length + result.released.length).toBe(3);
    }
    const all = await setup({ runs: manyRuns(2), listAttempts: () => Promise.resolve([]) }).useCase.releaseParkedWorktrees({ ...REAL, maxExamined: 3 });
    expect(all).not.toHaveProperty('cappedAtExamined');
  });

  it('counts malformed records toward the examined cap and reports the cap', async () => {
    const { useCase } = setup({ runs: [null, 7, 'x', null, 7, 'y'] });
    const result = await useCase.releaseParkedWorktrees({ ...REAL, maxExamined: 3 });
    expect(result).toMatchObject({ outcome: 'completed', cappedAtExamined: true });
    if (result.outcome === 'completed') {
      expect(result.refused).toHaveLength(3);
      expect(result.refused.every((entry) => entry.reason === 'record-malformed')).toBe(true);
    }
    const under = await setup({ runs: [null, 7] }).useCase.releaseParkedWorktrees({ ...REAL, maxExamined: 3 });
    expect(under).not.toHaveProperty('cappedAtExamined');
  });

  it('refuses a deadline that is not a positive safe integer', async () => {
    const { useCase, calls } = setup();
    for (const bad of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await useCase.releaseParkedWorktrees({ ...REAL, deadlineAtMs: bad }), String(bad)).toEqual({ outcome: 'refused', reason: 'invalid-input' });
    }
    expect(calls).toEqual([]);
  });

  it('keeps the worktree and takes nothing out when the saved patch is not byte-identical to the current diff', async () => {
    const { useCase, calls, journal } = setup({
      inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      verifyExact: () => false,
    });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'patch-failed' }] });
    expect(calls).not.toContain('revert');
    expect(calls).not.toContain('remove');
    expect(calls[calls.length - 1]).toBe('verify-exact');
    expect(journal).toEqual([]);
  });

  it('a stop asked for before the sweep starts no run and says so', async () => {
    const { useCase, calls, journal } = setup();
    useCase.requestStop();
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ outcome: 'completed', released: [], stopped: true });
    expect(calls).toEqual([]);
    expect(journal).toEqual([]);
  });

  it('a stop asked for during the push ends the run untouched: no patch, reverse patch, removal or journal entry', async () => {
    const holder: { stop: () => void } = { stop: () => undefined };
    const { useCase, calls, journal } = setup({
      inspect: () => ({ outcome: 'inspected', facts: facts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
      push: () => {
        holder.stop();
        return { outcome: 'pushed' };
      },
    });
    holder.stop = () => useCase.requestStop();
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'stopped' }] });
    expect(calls).toEqual(['inspect', 'archive', 'push', 'ls-remote']);
    expect(journal).toEqual([]);
  });

  it('a stop asked for once the reverse patch has begun still finishes the removal and the journal entry', async () => {
    const holder: { stop: () => void } = { stop: () => undefined };
    let inspected = 0;
    const { useCase, calls, journal } = setup({
      inspect: () => {
        inspected += 1;
        return { outcome: 'inspected', facts: facts({ status: { tracked: inspected === 1 ? 1 : 0, untracked: 0, unmerged: 0 } }) };
      },
      revert: () => {
        holder.stop();
        return { outcome: 'applied' };
      },
    });
    holder.stop = () => useCase.requestStop();
    const result = await useCase.releaseParkedWorktrees(REAL);
    expect(result).toMatchObject({ released: [{ runId: RUN, patchPath: PATCH }], refused: [] });
    expect(calls.slice(-3)).toEqual(['inspect', 'remove', 'journal']);
    expect(versions(journal)).toEqual(['worktree-release-intent/v1', 'worktree-released/v1']);
  });

  it('reports running while a sweep is in flight and goes idle only after it settles', async () => {
    let release: () => void = () => undefined;
    const gateOpen = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { useCase } = setup({
      push: async () => {
        await gateOpen;
        return { outcome: 'pushed' };
      },
    });
    expect(useCase.isRunning()).toBe(false);
    const sweep = useCase.releaseParkedWorktrees(REAL);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useCase.isRunning()).toBe(true);
    let idle = false;
    void useCase.whenIdle().then(() => {
      idle = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(idle).toBe(false);
    release();
    await sweep;
    await useCase.whenIdle();
    expect(idle).toBe(true);
    expect(useCase.isRunning()).toBe(false);
  });

  it('dry run reports the candidate and calls no push, patch, reverse patch, removal or journal', async () => {
    const { useCase, calls, journal } = setup();
    expect(await useCase.releaseParkedWorktrees({ dryRun: true })).toMatchObject({
      outcome: 'completed',
      dryRun: true,
      released: [],
      skipped: [{ runId: RUN, reason: 'dry-run' }],
    });
    expect(calls).toEqual(['inspect']);
    expect(journal).toEqual([]);
  });

  it('stops after the requested number of releases', async () => {
    const second = RUN.replace(/A$/, 'B');
    const { useCase } = setup({
      runs: [runRecord(), runRecord({ runId: second })],
    });
    const result = await useCase.releaseParkedWorktrees({ dryRun: true, maxReleases: 1 });
    expect(result).toMatchObject({ skipped: [{ runId: RUN, reason: 'dry-run' }] });
    expect((result as unknown as { skipped: unknown[] }).skipped).toHaveLength(1);
  });

  it('refuses hostile requests with a typed result and reads nothing', async () => {
    const { useCase, calls } = setup();
    const throwing = {
      dryRun: false,
      get nowIso(): string {
        throw new Error('boom');
      },
    };
    for (const request of [
      null,
      undefined,
      'x',
      { dryRun: 'false' },
      {},
      { dryRun: false, graceMinutes: 0 },
      { dryRun: false, graceMinutes: '30' },
      { dryRun: false, nowIso: 'tomorrow' },
      new Proxy({ dryRun: false }, {}),
      throwing,
      JSON.parse('{"dryRun":false,"__proto__":{}}'),
    ]) {
      expect(await useCase.releaseParkedWorktrees(request)).toEqual({ outcome: 'refused', reason: 'invalid-input' });
    }
    expect(calls).toEqual([]);
  });

  it('returns store-unreadable when the run list throws, is not an array, has a hole or lies about its length', async () => {
    const sparse = new Array(2);
    sparse[0] = runRecord();
    const cases: Options[] = [
      { runs: null },
      { runs: 'x' },
      { runs: { length: 1, 0: runRecord() } },
      { runs: sparse },
      { runs: Object.assign(new Array(2 ** 31), {}) },
      { runs: new Proxy([runRecord()], {}) },
    ];
    for (const options of cases) {
      const { useCase, calls } = setup(options);
      expect(await useCase.releaseParkedWorktrees(REAL)).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
      expect(calls).toEqual([]);
    }
    const { useCase } = setup();
    const throwing = new ReleaseParkedWorktreesUseCase({
      ...(useCase as unknown as { deps: ReleaseParkedWorktreesDependencies }).deps,
      runRepo: {
        async list() {
          throw new Error('boom');
        },
        async get() {
          return null;
        },
      },
    });
    expect(await throwing.releaseParkedWorktrees(REAL)).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
  });

  it('refuses a malformed run record, journal, attempt list or attempt and keeps every worktree', async () => {
    const malformedRun = setup({ runs: [{ runId: RUN }] });
    expect(await malformedRun.useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'record-malformed' }] });
    const cases: [Options, string][] = [
      [{ listForRun: async () => [{ kind: 'conduct' }] }, 'record-malformed'],
      [{ listForRun: async () => 'x' }, 'store-unreadable'],
      [{ listForRun: async () => Promise.reject(new Error('boom')) }, 'store-unreadable'],
      [{ listAttempts: async () => 'x' }, 'store-unreadable'],
      [{ listAttempts: async () => [{ id: ATTEMPT }] }, 'record-malformed'],
      [{ listAttempts: async () => Promise.reject(new Error('boom')) }, 'store-unreadable'],
      [{ reservations: 'x' }, 'store-unreadable'],
      [{ reservations: [{ id: 'r' }] }, 'record-malformed'],
      [{ attempt: null }, 'no-worktree'],
    ];
    for (const [options, reason] of cases) {
      const { useCase, calls } = setup(options);
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason }] });
      expect(calls).toEqual([]);
    }
  });

  const trapped = (target: object, touched: string[]): unknown =>
    new Proxy(target, {
      get(of, key) { touched.push(`get ${String(key)}`); return Reflect.get(of, key) as unknown; },
      ownKeys(of) { touched.push('ownKeys'); return Reflect.ownKeys(of); },
      getPrototypeOf(of) { touched.push('getPrototypeOf'); return Reflect.getPrototypeOf(of); },
      getOwnPropertyDescriptor(of, key) { touched.push('descriptor'); return Reflect.getOwnPropertyDescriptor(of, key); },
    });

  const getterAt = (target: object, key: string, touched: string[]): unknown =>
    Object.defineProperty(target, key, { enumerable: true, get: () => { touched.push(key); throw new Error('boom'); } });

  it('refuses a request with a getter, a trapped Proxy or a prototype key without running or polluting anything', async () => {
    const { useCase, calls } = setup();
    const touched: string[] = [];
    for (const request of [
      getterAt({ dryRun: false }, 'nowIso', touched),
      trapped({ dryRun: false }, touched),
      JSON.parse('{"dryRun":false,"__proto__":{"polluted":true}}') as unknown,
      { dryRun: false, constructor: { prototype: { polluted: true } } },
      { dryRun: false, prototype: { polluted: true } },
    ]) {
      expect(await useCase.releaseParkedWorktrees(request)).toEqual({ outcome: 'refused', reason: 'invalid-input' });
    }
    expect(touched).toEqual([]);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    expect(calls).toEqual([]);
  });

  /** Resolving a promise with an object reads its `then`; no other access is expected. */
  const beyondThenable = (touched: readonly string[]) => touched.filter((read) => read !== 'get then');

  it('refuses every per-run list that is not a bounded dense plain array, without running its code', async () => {
    const touched: string[] = [];
    const bad = (): unknown[] => [
      null,
      'x',
      { length: 1, 0: {} },
      { length: 2 ** 31 },
      new Array(2),
      new Array(4097).fill({}),
      trapped([], touched),
      getterAt([], '0', touched),
    ];
    const sources: ((value: unknown) => Options)[] = [
      (value) => ({ listForRun: async () => value }),
      (value) => ({ listAttempts: async () => value }),
      (value) => ({ reservations: value }),
    ];
    for (const [index, source] of sources.entries()) {
      for (const value of bad()) {
        // The fake reads `null` reservations as its empty default.
        if (index === 2 && value === null) {
          continue;
        }
        const { useCase, calls } = setup(source(value));
        expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ outcome: 'completed', refused: [{ runId: RUN, reason: 'store-unreadable' }] });
        expect(calls).toEqual([]);
      }
    }
    expect(beyondThenable(touched)).toEqual([]);
  });

  it('refuses an attempt journal that is not a bounded dense plain array and removes nothing', async () => {
    const touched: string[] = [];
    for (const value of [null, 'x', { length: 2 ** 31 }, new Array(2), new Array(4097).fill({}), trapped([], touched), getterAt([], '0', touched)]) {
      const { useCase, calls } = setup();
      const deps = (useCase as unknown as { deps: { executionJournal: { listJournalEntriesForAttempt: () => Promise<unknown> } } }).deps;
      deps.executionJournal.listJournalEntriesForAttempt = async () => value;
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'store-unreadable' }] });
      expect(calls).toEqual(['inspect']);
    }
    expect(beyondThenable(touched)).toEqual([]);
  });

  it('refuses a run list holding more than 4096 runs, a getter or a trapped record without running its code', async () => {
    const touched: string[] = [];
    for (const runs of [new Array(4097).fill(runRecord()), getterAt([], '0', touched), [trapped(runRecord(), touched)]]) {
      const { useCase, calls } = setup({ runs });
      expect(await useCase.releaseParkedWorktrees(REAL)).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
      expect(calls).toEqual([]);
    }
    expect(touched).toEqual([]);
  });

  it('refuses wrong primitive types on run, journal and attempt fields as record-malformed', async () => {
    const entry = laneRunConductEntry('01JB0000000000000000000001', RUN, 'parked', PARKED_AT);
    const cases: Options[] = [
      { runs: [{ ...runRecord(), workOrderId: 7 }] },
      { runs: [{ ...runRecord(), round: '0' }] },
      { listForRun: async () => [{ ...entry, runId: 7 }] },
      { listAttempts: async () => [{ ...attemptRecord(), worktreePath: 7 }] },
      { listAttempts: async () => [{ ...attemptRecord(), fixNumber: '0' }] },
    ];
    for (const options of cases) {
      const { useCase, calls } = setup(options);
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ reason: 'record-malformed' }] });
      expect(calls).toEqual([]);
    }
  });

  it('refuses a work order or profile with a getter, a Proxy or a wrong type as record-malformed', async () => {
    const touched: string[] = [];
    const overrides: Partial<Record<'workOrder' | 'profile', unknown>>[] = [
      { workOrder: getterAt({ id: WORK_ORDER }, 'projectId', touched) },
      { workOrder: trapped({ id: WORK_ORDER, projectId: 'project-a' }, touched) },
      { workOrder: { id: WORK_ORDER, projectId: 7 } },
      { profile: getterAt({}, 'clones', touched) },
      { profile: { defaultBranch: 7 } },
      { profile: { clones: { 'lane-host': { path: 7, worktreeRoot: '/srv/fleet/worktrees' } } } },
    ];
    for (const override of overrides) {
      const { useCase, calls } = setup();
      const deps = (useCase as unknown as { deps: Record<string, Record<string, unknown>> }).deps;
      if (override.workOrder !== undefined) {
        deps['workOrderRepo']!['findWorkOrderById'] = async () => override.workOrder;
      }
      if (override.profile !== undefined) {
        deps['profileRead']!['readProjectProfile'] = async () => override.profile;
      }
      expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'record-malformed' }] });
      expect(calls).toEqual([]);
    }
    expect(beyondThenable(touched)).toEqual([]);
  });

  it('times out a hung store read and keeps the worktree', async () => {
    const { useCase, calls } = setup({ timeoutMs: 10, listAttempts: () => new Promise(() => undefined) });
    expect(await useCase.releaseParkedWorktrees(REAL)).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'timeout' }] });
    expect(calls).toEqual([]);
  });
});

/** Real git against throwaway local repositories: a bare repository stands in for origin. */
describe('ReleaseParkedWorktreesUseCase against a real bare remote', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();

  function realSetup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcpark1a-'));
    const bare = path.join(root, 'origin.git');
    const clone = path.join(root, 'clone');
    git(root, 'init', '--bare', '-q', bare);
    git(bare, 'config', 'receive.autogc', 'false');
    git(root, 'init', '-q', clone);
    git(clone, 'config', 'user.email', 'test@example.com');
    git(clone, 'config', 'user.name', 'Test');
    git(clone, 'remote', 'add', 'origin', bare);
    fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n');
    git(clone, 'add', 'a.txt');
    git(clone, 'commit', '-q', '-m', 'one');
    git(clone, 'checkout', '-q', '-b', BRANCH);
    const head = git(clone, 'rev-parse', 'HEAD');
    const remote: ParkedWorktreeRemotePort = {
      async pushBranch(request) {
        // Never forced: a non-fast-forward is refused by git itself.
        git(clone, 'push', '-q', 'origin', `${request.headSha}:refs/heads/${request.branchName}`);
        return { outcome: 'pushed' };
      },
      async readRemoteBranchHead(request) {
        const out = git(clone, 'ls-remote', 'origin', `refs/heads/${request.branchName}`);
        return { outcome: 'read', headSha: out === '' ? null : (out.split(/\s+/)[0] ?? null) };
      },
    };
    return { root, bare, clone, head, remote };
  }

  function useCaseFor(env: ReturnType<typeof realSetup>, onRemove: () => void, beforeRemoveCheck?: () => void) {
    const base = setup({ inspect: () => ({ outcome: 'inspected', facts: facts({ head: env.head }) }) });
    const deps = (base.useCase as unknown as { deps: ReleaseParkedWorktreesDependencies }).deps;
    return new ReleaseParkedWorktreesUseCase({
      ...deps,
      remote: env.remote,
      runRepo: {
        ...deps.runRepo,
        async get(runId) {
          // The parked-state re-read is the last repository read: the remote moves right after it.
          const run = await deps.runRepo.get(runId);
          beforeRemoveCheck?.();
          return run;
        },
      },
      workspace: {
        ...(deps.workspace as ParkReleaseWorkspace),
        async inspectWorktreeForRemoval() {
          return { outcome: 'inspected', facts: facts({ head: env.head }) } as InspectWorktreeForRemovalResult;
        },
        async archiveWorktreeHead() {
          return { outcome: 'published' } as const;
        },
        async removeWorktree() {
          onRemove();
          return { outcome: 'removed', branchTip: env.head } as RemoveWorktreeResult;
        },
      },
    });
  }

  it('releases a clean parked worktree after a real push, and keeps it when the bare remote branch is force-moved before the removal', async () => {
    const released = realSetup();
    try {
      let removed = 0;
      const result = await useCaseFor(released, () => (removed += 1)).releaseParkedWorktrees(REAL);
      expect(result).toMatchObject({ released: [{ runId: RUN, headSha: released.head }], refused: [] });
      expect(removed).toBe(1);
      expect(git(released.bare, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(released.head);
    } finally {
      fs.rmSync(released.root, { recursive: true, force: true });
    }

    const moved = realSetup();
    try {
      let removed = 0;
      const forceMove = (): void => {
        git(moved.clone, 'commit', '-q', '--allow-empty', '-m', 'other');
        git(moved.clone, 'push', '-q', '--force', 'origin', `HEAD:refs/heads/${BRANCH}`);
        git(moved.clone, 'reset', '-q', '--hard', moved.head);
      };
      const result = await useCaseFor(moved, () => (removed += 1), forceMove).releaseParkedWorktrees(REAL);
      expect(result).toMatchObject({ released: [], refused: [{ runId: RUN, reason: 'remote-moved' }] });
      expect(removed).toBe(0);
      expect(git(moved.bare, 'rev-parse', `refs/heads/${BRANCH}`)).not.toBe(moved.head);
    } finally {
      fs.rmSync(moved.root, { recursive: true, force: true });
    }
  });

  it('saves the CURRENT edits to a fresh patch when a park-time patch already exists, so a later tracked edit is not lost', async () => {
    const env = realSetup();
    try {
      fs.writeFileSync(path.join(env.clone, 'c.txt'), 'c1\n');
      git(env.clone, 'add', 'c.txt');
      git(env.clone, 'commit', '-q', '-m', 'two files');
      const head = git(env.clone, 'rev-parse', 'HEAD');
      // The park-time patch holds only the first edit.
      fs.writeFileSync(path.join(env.clone, 'a.txt'), 'edited at park\n');
      const parkPatch = `${env.clone}.${ATTEMPT}.park.patch`;
      fs.writeFileSync(parkPatch, execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: env.clone }));
      // A tracked edit made after the park.
      fs.writeFileSync(path.join(env.clone, 'c.txt'), 'edited after park\n');
      const tracked = (): number => git(env.clone, 'status', '--porcelain', '--untracked-files=no').split('\n').filter(Boolean).length;
      const base = setup({ attempt: attemptRecord({ worktreePath: env.clone }) });
      const deps = (base.useCase as unknown as { deps: ReleaseParkedWorktreesDependencies }).deps;
      const useCase = new ReleaseParkedWorktreesUseCase({
        ...deps,
        remote: env.remote,
        savedEdits: {
          ...deps.savedEdits!,
          async revertSavedPatch({ patchPath }) {
            git(env.clone, 'apply', '-R', patchPath);
            git(env.clone, 'reset', '-q', '--mixed');
            return { outcome: 'applied' } as const;
          },
        },
        workspace: {
          async inspectWorktreeForRemoval() {
            return { outcome: 'inspected', facts: facts({ head, status: { tracked: tracked(), untracked: 0, unmerged: 0 } }) } as InspectWorktreeForRemovalResult;
          },
          async archiveWorktreeHead() {
            return { outcome: 'published' } as const;
          },
          async preserveWorktreeEdits(request) {
            if (fs.existsSync(request.patchPath)) {
              return { outcome: 'refused', reason: 'destination-exists' } as const;
            }
            fs.writeFileSync(request.patchPath, execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: env.clone }));
            return { outcome: 'preserved', patchPath: request.patchPath, patchBytes: 1 } as const;
          },
          async verifySavedPatch(request) {
            try {
              execFileSync('git', ['apply', '--check', '-R', request.patchPath], { cwd: env.clone, stdio: 'ignore' });
              return true;
            } catch {
              return false;
            }
          },
          async verifySavedPatchExact(request) {
            return fs.readFileSync(request.patchPath).equals(execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: env.clone }));
          },
          async removeWorktree() {
            return { outcome: 'removed', branchTip: head } as RemoveWorktreeResult;
          },
        } as ParkReleaseWorkspace,
      });
      const result = await useCase.releaseParkedWorktrees(REAL);
      const sibling = `${env.clone}.${ATTEMPT}.1.park.patch`;
      expect(result).toMatchObject({ released: [{ patchPath: sibling }], refused: [] });
      // Nothing is lost: the fresh patch carries both edits, and the old patch is the stale subset.
      const saved = fs.readFileSync(sibling, 'utf8');
      expect(saved).toContain('edited after park');
      expect(saved).toContain('edited at park');
      expect(fs.readFileSync(parkPatch, 'utf8')).not.toContain('edited after park');
      expect(fs.readFileSync(path.join(env.clone, 'c.txt'), 'utf8')).toBe('c1\n');
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });
});
