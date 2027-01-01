import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { ReleaseOpenOperationPeek } from '../../../application/ports/out/ReleaseStorePort.out-port.js';
import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type {
  LanePlanRecord,
  PlannedLaneRecord,
} from '../../../domain/lane-plan-records.js';
import type {
  OrchestratorSnapshotOperations,
  OrchestratorSnapshotUnit,
} from '../../../domain/orchestrator-snapshot.js';
import {
  OrchestratorSnapshotSourceAdapter,
  RELEASE_PEEK_TIMEOUT_MS,
  type OrchestratorSnapshotSourceAdapterOptions,
} from '../OrchestratorSnapshotSourceAdapter.adapter.js';
import {
  ReleaseStoreAdapter,
  RELEASE_STORE_PEEK_TIMEOUT_MS,
  type ReleaseStoreFs,
} from '../ReleaseStoreAdapter.adapter.js';

const NOW = '2026-12-18T12:00:00.000Z';
const RELEASE_ROOT = '/srv/releases';
const SHA = 'a'.repeat(40);
const OP_ID = 'a'.repeat(32);

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function adapterOf(
  overrides: Partial<OrchestratorSnapshotSourceAdapterOptions>,
): OrchestratorSnapshotSourceAdapter {
  return new OrchestratorSnapshotSourceAdapter({
    hosts: [{ name: 'host-a', maxLanes: 4, gateSlots: 8 }],
    baseBranch: 'main',
    nowIso: () => NOW,
    ...overrides,
  });
}

function releaseNotesOf(input: { readonly ops?: unknown }): readonly string[] {
  const ops = input.ops as OrchestratorSnapshotOperations;
  return (ops.notes ?? []).filter((note) => note.includes('release'));
}

function releaseOperationsOf(input: { readonly ops?: unknown }): OrchestratorSnapshotOperations {
  return input.ops as OrchestratorSnapshotOperations;
}

function plannedLane(laneId: string): PlannedLaneRecord {
  return {
    laneId,
    aliases: [],
    scope: 'packages/example',
    packages: ['packages/example'],
    sharedFiles: [],
    tier: 1,
    after: [],
    decisions: [],
    status: 'planned',
    brief: null,
    mergedPr: null,
  };
}

function planOf(
  projectId: string,
  planId: string,
  laneId: string,
  tier: 0 | 1 | 2 = 1,
): LanePlanRecord {
  return {
    version: 1,
    projectId,
    planId,
    revision: 1,
    digest: 'c'.repeat(64),
    doc: 'plan',
    lanes: [{ ...plannedLane(laneId), tier }],
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: NOW,
  };
}

function approvedOrderOf(
  id: string,
  planRef: { readonly projectId: string; readonly planId: string; readonly laneId: string },
  ownedPaths: readonly string[],
): WorkOrderRecord {
  return {
    id,
    projectId: planRef.projectId,
    taskId: 'task-1',
    laneId: planRef.laneId,
    repository: 'example',
    baseCommit: SHA,
    ownedPaths,
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    planRef,
  };
}

type AwaitedCallStandIn<A extends unknown[], R> = Mock<(...args: A) => R> & {
  readonly whenCalled: Promise<void>;
};

/**
 * A `vi.fn` stand-in that also carries a promise resolving on its first call, so a test can wait
 * for the call itself instead of polling with real timers.
 */
function standInAwaitingCall<A extends unknown[], R>(
  impl: (...args: A) => R,
): AwaitedCallStandIn<A, R> {
  let resolveCalled!: () => void;
  const whenCalled = new Promise<void>((resolve) => {
    resolveCalled = resolve;
  });
  const fn = vi.fn((...args: A) => {
    resolveCalled();
    return impl(...args);
  });
  return Object.assign(fn, { whenCalled });
}

/** Wait until the stand-in was called for the first time. */
async function untilCalled(standIn: { readonly whenCalled: Promise<void> }): Promise<void> {
  await standIn.whenCalled;
}

describe('orchestrator snapshot scoped unit facts and release peeks', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orchestrator-snapshot-scoped-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('maps distinct unit facts for two plans sharing a lane id without falling back to flat briefs', async () => {
    const dispatchText = '# Scoped dispatch\n';
    const notesA = 'PR_TITLE: Scoped A\nTIER: 1\nDEPENDS: none\nOWNED: packages/a\n';
    const notesB = 'PR_TITLE: Scoped B\nTIER: 2\nDEPENDS: none\nOWNED: packages/b\n';
    const scopeA = { projectId: 'proj-a', planId: 'plan-1', laneId: 'lane-shared' };
    const scopeB = { projectId: 'proj-b', planId: 'plan-2', laneId: 'lane-shared' };

    // Flat files for the same lane carry decoy facts; neither plan may read them.
    await fs.mkdir(path.join(tempDir, 'briefs'), { recursive: true });
    await fs.mkdir(path.join(tempDir, 'fable-receipts'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'briefs', 'lane-shared.dispatch.md'), dispatchText);
    await fs.writeFile(
      path.join(tempDir, 'briefs', 'lane-shared.notes.md'),
      'PR_TITLE: Flat decoy\nTIER: 0\nDEPENDS: none\nOWNED: packages/flat\n',
    );
    await fs.writeFile(path.join(tempDir, 'briefs', 'lane-shared.HELD'), '');
    await fs.writeFile(path.join(tempDir, 'fable-receipts', 'lane-shared.receipt'), 'invalid\n');

    const briefsA = path.join(tempDir, 'briefs', scopeA.projectId, scopeA.planId);
    const briefsB = path.join(tempDir, 'briefs', scopeB.projectId, scopeB.planId);
    const receiptsB = path.join(tempDir, 'fable-receipts', scopeB.projectId, scopeB.planId);
    await fs.mkdir(briefsA, { recursive: true });
    await fs.mkdir(briefsB, { recursive: true });
    await fs.mkdir(receiptsB, { recursive: true });
    await fs.writeFile(path.join(briefsA, 'lane-shared.dispatch.md'), dispatchText);
    await fs.writeFile(path.join(briefsA, 'lane-shared.notes.md'), notesA);
    await fs.writeFile(path.join(briefsB, 'lane-shared.dispatch.md'), dispatchText);
    await fs.writeFile(path.join(briefsB, 'lane-shared.notes.md'), notesB);
    await fs.writeFile(
      path.join(receiptsB, 'lane-shared.receipt'),
      [
        'Lane: lane-shared',
        'Verdict: PASS',
        `Brief-SHA256: ${sha256Of(Buffer.from(dispatchText))}`,
        `Notes-SHA256: ${sha256Of(Buffer.from(notesB))}`,
        '',
      ].join('\n'),
    );

    const input = await adapterOf({
      operatorDir: tempDir,
      lanePlans: {
        listLanePlans: async () => [
          planOf(scopeA.projectId, scopeA.planId, scopeA.laneId, 1),
          planOf(scopeB.projectId, scopeB.planId, scopeB.laneId, 2),
        ],
      },
      workOrderRepo: {
        listWorkOrdersByProject: async () => [
          approvedOrderOf('wo-fleet-v2-lane-shared-001', scopeB, ['packages/b']),
        ],
      },
      forgeRead: {
        listOpenPullRequestsByBase: async () => ({ outcome: 'listed', pullRequests: [] }),
        readPullRequestChangedFiles: async () => ({ outcome: 'found', files: [] }),
      },
    }).read();

    const units = input.units as readonly OrchestratorSnapshotUnit[];
    expect(units).toHaveLength(2);
    const [unitA, unitB] = units;
    expect(unitA!.title).toBe('Scoped A');
    expect(unitA!.tierText).toBe('1');
    expect(unitA!.hold).toBe(false);
    expect(unitA!.fableReviewedBrief).toBe(false);
    expect(unitA!.why).toBeNull();
    expect(unitA!.ready).toBe(true);
    expect(unitB!.title).toBe('Scoped B');
    expect(unitB!.tierText).toBe('2');
    expect(unitB!.hold).toBe(false);
    expect(unitB!.fableReviewedBrief).toBe(true);
    expect(unitB!.why).toBe('has-order');
    expect(unitB!.ready).toBe(false);
  });

  it('rejects a work-order row whose planRef is explicitly null', async () => {
    const scope = { projectId: 'proj-a', planId: 'plan-1', laneId: 'lane-a' };
    const row = {
      ...approvedOrderOf('wo-fleet-v2-lane-a-001', scope, ['packages/a']),
      planRef: null,
    } as unknown as WorkOrderRecord;
    const input = await adapterOf({
      operatorDir: tempDir,
      lanePlans: {
        listLanePlans: async () => [planOf(scope.projectId, scope.planId, scope.laneId)],
      },
      workOrderRepo: { listWorkOrdersByProject: async () => [row] },
      forgeRead: {
        listOpenPullRequestsByBase: async () => ({ outcome: 'listed', pullRequests: [] }),
        readPullRequestChangedFiles: async () => ({ outcome: 'found', files: [] }),
      },
    }).read();
    expect(releaseOperationsOf(input).notes).toContain('fact-unreadable:workOrderRepo');
  });

  it('treats a hanging release peek as an unreadable release fact after the timeout', async () => {
    vi.useFakeTimers();
    const pending = new Promise<ReleaseOpenOperationPeek>(() => undefined);
    const peek = standInAwaitingCall(async () => pending);
    const reading = adapterOf({
      releaseStore: { peekAnyOpenOperation: peek },
      releaseRoot: RELEASE_ROOT,
    }).read();
    await untilCalled(peek);
    expect(peek).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RELEASE_PEEK_TIMEOUT_MS);
    const timedOut = await reading;
    expect(releaseOperationsOf(timedOut).releaseRunning).toBeNull();
    expect(releaseNotesOf(timedOut)).toEqual(['fact-unreadable:release']);
    expect(peek).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const fastPeek = standInAwaitingCall(
      () =>
        new Promise<ReleaseOpenOperationPeek>((resolve) => {
          setTimeout(() => resolve({ outcome: 'none' }), 1_000);
        }),
    );
    const fastReading = adapterOf({
      releaseStore: { peekAnyOpenOperation: fastPeek },
      releaseRoot: RELEASE_ROOT,
    }).read();
    await untilCalled(fastPeek);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(RELEASE_PEEK_TIMEOUT_MS);
    const fast = await fastReading;
    expect(releaseOperationsOf(fast).releaseRunning).toBe(false);
    expect(releaseNotesOf(fast)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns unreadable when the release directory read exceeds its timeout', async () => {
    vi.useFakeTimers();
    const opsDir = path.join(tempDir, '.release-ops');
    await fs.mkdir(opsDir, { recursive: true });
    const intentPath = path.join(opsDir, `install-${SHA}.intent`);
    await fs.writeFile(
      intentPath,
      `{"version":1,"opId":"${OP_ID}","action":"install","sha":"${SHA}","createdAtIso":"2026-11-01T09:00:00.000Z","repointed":false}`,
    );

    const pendingEntries = new Promise<Awaited<ReturnType<ReleaseStoreFs['readdir']>>>(() => undefined);
    const readdir = standInAwaitingCall(() => pendingEntries);
    const hangingDir = new ReleaseStoreAdapter({
      readdir: readdir as unknown as ReleaseStoreFs['readdir'],
    });
    const dirReading = hangingDir.peekAnyOpenOperation({ root: tempDir, action: 'install' });
    await untilCalled(readdir);
    expect(readdir).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RELEASE_STORE_PEEK_TIMEOUT_MS);
    expect(await dirReading).toEqual({ outcome: 'unreadable' });
    expect(vi.getTimerCount()).toBe(0);

    const pendingText = new Promise<string>(() => undefined);
    const readFile = standInAwaitingCall(() => pendingText);
    const hangingText = new ReleaseStoreAdapter({
      readFile: readFile as unknown as ReleaseStoreFs['readFile'],
    });
    const textReading = hangingText.peekAnyOpenOperation({ root: tempDir, action: 'install' });
    await untilCalled(readFile);
    expect(readFile).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RELEASE_STORE_PEEK_TIMEOUT_MS);
    expect(await textReading).toEqual({ outcome: 'unreadable' });
    expect(vi.getTimerCount()).toBe(0);

    const fast = new ReleaseStoreAdapter();
    expect(await fast.peekAnyOpenOperation({ root: tempDir, action: 'install' })).toEqual({
      outcome: 'open',
      opId: OP_ID,
      sha: SHA,
      repointed: false,
      openedAtIso: '2026-11-01T09:00:00.000Z',
    });
    expect(await fast.peekAnyOpenOperation({ root: tempDir, action: 'swap' })).toEqual({
      outcome: 'none',
    });
  });
});
