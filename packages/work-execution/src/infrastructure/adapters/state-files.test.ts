import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  StateFileUnreadableError,
  StateFileUnknownVersionError,
  inspectRecordListBytes,
  quarantineUnreadable,
  type StateFileDescriptor,
  type StateFileInspection,
} from './file-store.js';
import { parseConductorPassTraceStateRecord } from '../../domain/conductor-pass-trace.js';
import { parseConductorHaltStateRecord } from './ConductorHaltAdapter.adapter.js';
import { ConductorPassTraceAdapter } from './ConductorPassTraceAdapter.adapter.js';
import { KillallHaltMarkerAdapter, parseKillallHaltMarkerStateRecord } from './KillallHaltMarkerAdapter.adapter.js';
import { KillallTrainPauseAdapter, parseKillallTrainPauseStateRecord } from './KillallTrainPauseAdapter.adapter.js';
import { WORK_EXECUTION_STATE_FILES } from './state-files.js';
import { WorkOrderRepositoryAdapter, parseWorkOrderStateRecord } from './WorkOrderRepositoryAdapter.adapter.js';
import { AttemptRepositoryAdapter } from './AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from './ExecutionJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter, parseLaneRunStateRecord } from './LaneRunRepositoryAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from './ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from './ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter, resetRunJournalReadCache } from './LaneRunJournalAdapter.adapter.js';
import { LanePlanRepositoryAdapter } from './LanePlanRepositoryAdapter.adapter.js';
import { MergeQueueRepositoryAdapter } from './MergeQueueRepositoryAdapter.adapter.js';
import { MergeRecordRepositoryAdapter } from './MergeRecordRepositoryAdapter.adapter.js';
import {
  TelemetryDispositionAdapter,
  parseTelemetryDispositionStateRecord,
} from './TelemetryDispositionAdapter.adapter.js';
import {
  buildDaemonStatusRecord,
  type BuildDaemonStatusInput,
  type DaemonLeaseRecord,
  type DaemonStatusRecord,
} from '../../domain/daemon-tick.js';
import {
  projectJobOutcomeToDaemonEvent,
  serializeDaemonEventHeader,
  serializeDaemonEventLine,
  type DaemonEventRecord,
} from '../../domain/daemon-events.js';
import { DaemonStatusFileAdapter } from './DaemonStatusFileAdapter.adapter.js';
import { DaemonPauseAdapter } from './DaemonPauseAdapter.adapter.js';
import { DaemonLeaseAdapter } from './DaemonLeaseAdapter.adapter.js';
import { DaemonEventProjectionAdapter } from './DaemonEventProjectionAdapter.adapter.js';
import { SeatHealthStoreAdapter } from './SeatHealthStoreAdapter.adapter.js';

const VALID_FIXTURES: Readonly<Record<string, readonly unknown[]>> = {
  'work-orders.json': [
    { id: 'wo-1', revision: 1 },
    { id: 'wo-2', revision: 1 },
  ],
  'attempts.json': [
    {
      id: 'att-1',
      workOrderId: 'wo-1',
      createdAtIso: '2026-10-25T00:00:00.000Z',
      updatedAtIso: '2026-10-25T00:00:00.000Z',
    },
    {
      id: 'att-2',
      workOrderId: 'wo-1',
      createdAtIso: '2026-10-25T00:01:00.000Z',
      updatedAtIso: '2026-10-25T00:01:00.000Z',
    },
  ],
  'journal.json': [
    { id: 'je-1', attemptId: 'a', action: 'dispatch' },
    { id: 'je-2', attemptId: 'a', action: 'dispatch' },
  ],
  'reservations.json': [
    { id: 'rs-1', attemptId: 'a' },
    { id: 'rs-2', attemptId: 'a' },
  ],
  'lane-runs.json': [
    {
      version: 1,
      runId: 'run-01JB0000000000000000000000',
      workOrderId: 'wo-example-1',
      tier: 2,
      seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null },
      round: 0,
      attemptIds: ['attempt-example-1'],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy-example-1',
    },
    {
      version: 1,
      runId: 'run-01JB0000000000000000000001',
      workOrderId: 'wo-example-2',
      tier: 2,
      seatPlanRef: 'b'.repeat(64),
      cursors: { 'first-pass': null, fix: null, review: null },
      round: 0,
      attemptIds: [],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy-example-2',
    },
  ],
  'conductor-driver-lease.json': [
    {
      version: 1,
      holderId: 'driver-example-1',
      fence: 1,
      leaseUntilIso: '2026-10-27T10:02:00.000Z',
    },
    {
      version: 1,
      holderId: 'driver-example-2',
      fence: 2,
      leaseUntilIso: '2026-10-27T10:02:00.000Z',
    },
  ],
  'conductor-halt.json': [
    { version: 1, halted: true, changedAtIso: '2026-10-27T10:00:00.000Z' },
    { version: 1, halted: false, changedAtIso: '2026-10-27T10:01:00.000Z' },
  ],
  'run-journal.json': [
    {
      version: 1,
      entryId: '01JB0000000000000000000000',
      kind: 'intent',
      key: 'run-01JB0000000000000000000000/r0/dispatch/0/a1',
      runId: 'run-01JB0000000000000000000000',
      recordedAtIso: '2026-10-25T00:00:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: '01JB0000000000000000000001',
      outcome: null,
      reasonCode: null,
      grantId: null,
      state: null,
    },
    {
      version: 1,
      entryId: '01JB0000000000000000000002',
      kind: 'result',
      key: 'run-01JB0000000000000000000000/r0/dispatch/0/a1',
      runId: 'run-01JB0000000000000000000000',
      recordedAtIso: '2026-10-25T00:01:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: 'completed',
      reasonCode: null,
      grantId: null,
      state: null,
    },
  ],
  'lane-plans.json': [
    {
      version: 1,
      projectId: 'proj-1',
      planId: 'plan-1',
      revision: 1,
      digest: 'a'.repeat(64),
      doc: 'docs/plan-1.md',
      lanes: [
        {
          laneId: 'L1',
          aliases: [],
          scope: 'wire the lane plan store',
          packages: ['work-execution'],
          sharedFiles: [],
          tier: 1,
          after: [],
          decisions: [],
          status: 'planned',
          brief: null,
          mergedPr: null,
        },
      ],
      decisions: [],
      exclusiveOrder: [],
      importedAtIso: '2026-10-25T00:00:00.000Z',
    },
    {
      version: 1,
      projectId: 'proj-2',
      planId: 'plan-2',
      revision: 1,
      digest: 'b'.repeat(64),
      doc: 'docs/plan-2.md',
      lanes: [
        {
          laneId: 'L2',
          aliases: [],
          scope: 'wire the lane plan store again',
          packages: ['work-execution'],
          sharedFiles: [],
          tier: 0,
          after: [],
          decisions: [],
          status: 'planned',
          brief: null,
          mergedPr: null,
        },
      ],
      decisions: [],
      exclusiveOrder: [],
      importedAtIso: '2026-10-25T00:01:00.000Z',
    },
  ],
  'telemetry-dispositions.json': [
    {
      version: 1,
      saltFingerprint: 'abc12345',
      spans: {
        [`${'a'.repeat(32)}`]: {
          [`${'b'.repeat(16)}`]: 'pending',
          [`${'c'.repeat(16)}`]: 'exported@collector',
        },
      },
      counters: {
        timeout: 0,
        network: 0,
        auth: 0,
        'http-4xx': 1,
        'http-5xx': 0,
        partial: 0,
        'salt-mismatch': 0,
        'queue-drops': 2,
      },
      lastExportAtIso: '2026-10-27T10:00:00.000Z',
    },
  ],
  'conductor-passes.json': [
    {
      passId: 'pass-1',
      nowIso: '2026-10-27T10:00:00.000Z',
      holderId: 'driver-example-1',
      halted: false,
      progressed: true,
      maxActiveRuns: 2,
      passConcurrency: 1,
      dispatchStaggerMs: 20000,
      runs: [
        {
          runId: 'run-01JB0000000000000000000000',
          report: { outcome: 'advanced', steps: [{ outcome: 'entered', state: 'running' }] },
        },
      ],
      attention: [{ runId: 'run-01JB0000000000000000000000', kind: 'stop-grace-exceeded' }],
    },
    {
      schemaVersion: 1,
      passId: 'pass-2',
      nowIso: '2026-10-27T10:01:00.000Z',
      holderId: 'driver-example-2',
      halted: true,
      progressed: false,
      maxActiveRuns: 1,
      passConcurrency: 1,
      dispatchStaggerMs: 10000,
      runs: [{ runId: 'run-01JB0000000000000000000001', report: { outcome: 'skipped', reason: 'lease-held' } }],
      attention: [],
    },
  ],
  'merge-queue.json': [
    {
      version: 1,
      entryId: '01JB0000000000000000000000',
      repository: { owner: 'fleet', repo: 'v2' },
      repoDigest: '0123456789ab',
      pullRequest: 7,
      headOid: '0123456789abcdef0123456789abcdef01234567',
      state: 'queued',
      reason: null,
      attempt: 0,
      notBeforeIso: null,
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      enqueuedBy: 'cli',
      supersedes: null,
      runId: null,
      attemptId: null,
      workOrderId: null,
      tier: 2,
      verifiedHeadOid: null,
      verifiedBy: null,
      policyRevision: null,
      premergeReceiptHeadOid: null,
      veto: null,
      mergeCommitOid: null,
      mergedAtIso: null,
      revision: 1,
    },
    {
      version: 1,
      entryId: '01JB0000000000000000000001',
      repository: { owner: 'fleet', repo: 'v2' },
      repoDigest: '0123456789ab',
      pullRequest: 8,
      headOid: '0123456789abcdef0123456789abcdef01234568',
      state: 'queued',
      reason: null,
      attempt: 0,
      notBeforeIso: null,
      enqueuedAtIso: '2026-11-01T11:00:00.000Z',
      enqueuedBy: 'cli',
      supersedes: null,
      runId: null,
      attemptId: null,
      workOrderId: null,
      tier: 1,
      verifiedHeadOid: null,
      verifiedBy: null,
      policyRevision: null,
      premergeReceiptHeadOid: null,
      veto: null,
      mergeCommitOid: null,
      mergedAtIso: null,
      revision: 1,
    },
  ],
  'killall-halt.json': [
    { version: 1, halted: true, changedAtIso: '2026-10-27T10:00:00.000Z' },
    { version: 1, halted: false, changedAtIso: '2026-10-27T10:01:00.000Z' },
  ],
  'killall-train-pause.json': [
    { version: 1, paused: true, requestedAtIso: '2026-10-27T10:00:00.000Z' },
    { version: 1, paused: false, requestedAtIso: '2026-10-27T10:01:00.000Z' },
  ],
  'merge-records.json': [
    {
      repository: 'acme/app',
      number: 7,
      headSha: '0123456789abcdef0123456789abcdef01234567',
      mergedAtIso: '2026-11-05T10:00:00.000Z',
      firstSeenAtIso: '2026-11-05T10:01:00.000Z',
      source: 'forge-observation',
      merger: 'unknown',
    },
    {
      repository: 'acme/app',
      number: 8,
      headSha: '0123456789abcdef0123456789abcdef01234568',
      mergedAtIso: '2026-11-05T11:00:00.000Z',
      firstSeenAtIso: '2026-11-05T11:00:30.000Z',
      source: 'fleet-forge-action',
      merger: 'fleet',
      actionRef: 'action-8',
    },
  ],
};

const READS: Readonly<Record<string, (stateDir: string) => Promise<unknown>>> = {
  'work-orders.json': (stateDir) =>
    new WorkOrderRepositoryAdapter({ stateDir }).listWorkOrdersByProject(),
  'attempts.json': (stateDir) => new AttemptRepositoryAdapter({ stateDir }).listAllAttempts(),
  'journal.json': (stateDir) =>
    new ExecutionJournalAdapter({ stateDir }).listJournalEntriesForAttempt('a'),
  'reservations.json': (stateDir) =>
    new ExecutionJournalAdapter({ stateDir }).listActiveReservations(),
  'lane-runs.json': (stateDir) => new LaneRunRepositoryAdapter({ stateDir }).list(),
  'conductor-driver-lease.json': (stateDir) => new ConductorDriverLeaseAdapter({ stateDir }).read(),
  'conductor-halt.json': async (stateDir) => {
    // The halt port's `read()` never throws for an unreadable marker (it
    // reads `unreadable`), so this observes the same inspection the adapter
    // performs, which quarantines and throws the matching detail.
    const target = path.join(stateDir, 'conductor-halt.json');
    const buffer = await fs.readFile(target);
    const inspection = inspectRecordListBytes(buffer, parseConductorHaltStateRecord);
    if (inspection.status === 'unreadable') {
      return quarantineUnreadable(target, inspection.detail, buffer);
    }
    return new ConductorHaltAdapter({ stateDir }).read();
  },
  'run-journal.json': (stateDir) =>
    new LaneRunJournalAdapter({ stateDir }).listForRun('run-01JB0000000000000000000000'),
  'lane-plans.json': (stateDir) =>
    new LanePlanRepositoryAdapter({ stateDir }).listLanePlans(),
  'telemetry-dispositions.json': async (stateDir) => {
    // The disposition port's `read()` never throws for an unreadable store
    // (it reads `unreadable`), so this observes the same inspection the
    // adapter performs, which quarantines and throws the matching detail.
    const target = path.join(stateDir, 'telemetry-dispositions.json');
    const buffer = await fs.readFile(target);
    const inspection = inspectRecordListBytes(buffer, parseTelemetryDispositionStateRecord);
    if (inspection.status === 'unreadable') {
      return quarantineUnreadable(target, inspection.detail, buffer);
    }
    return new TelemetryDispositionAdapter({ stateDir }).read();
  },
  'conductor-passes.json': async (stateDir) => {
    // The trace adapter's `list()` never throws for an unreadable ring (it
    // reads `unreadable`), so this observes the same inspection the adapter
    // performs, which quarantines and throws the matching detail.
    const target = path.join(stateDir, 'conductor-passes.json');
    const buffer = await fs.readFile(target);
    const inspection = inspectRecordListBytes(buffer, parseConductorPassTraceStateRecord);
    if (inspection.status === 'unreadable') {
      return quarantineUnreadable(target, inspection.detail, buffer);
    }
    return new ConductorPassTraceAdapter({ stateDir }).list();
  },
  'merge-queue.json': (stateDir) =>
    new MergeQueueRepositoryAdapter({ stateDir }).listMergeEntries({
      deadlineIso: new Date(Date.now() + 60_000).toISOString(),
    }),
  'killall-halt.json': async (stateDir) => {
    // The killall halt port's `read()` never throws for an unreadable marker
    // (it reads `unreadable`), so this observes the same inspection the
    // adapter performs, which quarantines and throws the matching detail.
    const target = path.join(stateDir, 'killall-halt.json');
    const buffer = await fs.readFile(target);
    const inspection = inspectRecordListBytes(buffer, parseKillallHaltMarkerStateRecord);
    if (inspection.status === 'unreadable') {
      return quarantineUnreadable(target, inspection.detail, buffer);
    }
    return new KillallHaltMarkerAdapter({ stateDir }).read();
  },
  'killall-train-pause.json': async (stateDir) => {
    // The train-pause port's `read()` never throws for an unreadable store
    // (it reads `unreadable`), so this observes the same inspection the
    // adapter performs, which quarantines and throws the matching detail.
    const target = path.join(stateDir, 'killall-train-pause.json');
    const buffer = await fs.readFile(target);
    const inspection = inspectRecordListBytes(buffer, parseKillallTrainPauseStateRecord);
    if (inspection.status === 'unreadable') {
      return quarantineUnreadable(target, inspection.detail, buffer);
    }
    return new KillallTrainPauseAdapter({ stateDir }).read();
  },
  'merge-records.json': (stateDir) => new MergeRecordRepositoryAdapter({ stateDir }).listMergeRecords(),
};

type FixtureKind = 'valid' | 'not-json' | 'not-list' | 'bad-record';

function bytesFor(basename: string, kind: FixtureKind): Buffer {
  if (kind === 'not-json') return Buffer.from('{ not json');
  if (kind === 'not-list') return Buffer.from('{}');
  const first = VALID_FIXTURES[basename]![0];
  if (kind === 'bad-record') {
    return Buffer.from(JSON.stringify([first, { bogus: true }]));
  }
  return Buffer.from(JSON.stringify(VALID_FIXTURES[basename]));
}

const CASES: Array<{
  basename: string;
  kind: FixtureKind;
  inspect: (bytes: Buffer) => StateFileInspection;
  read: (stateDir: string) => Promise<unknown>;
  bytes: Buffer;
  expectedOk: boolean;
}> = [];

for (const descriptor of WORK_EXECUTION_STATE_FILES) {
  // The record-list loop below only covers the list stores (they have an array
  // fixture and an adapter reader); the single-record, glob and projection
  // descriptors get kind-specific tests of their own.
  if (VALID_FIXTURES[descriptor.basename] === undefined) {
    continue;
  }
  const kinds: readonly FixtureKind[] = ['valid', 'not-json', 'not-list', 'bad-record'];
  for (const kind of kinds) {
    const bytes = bytesFor(descriptor.basename, kind);
    CASES.push({
      basename: descriptor.basename,
      kind,
      inspect: (b: Buffer) => descriptor.inspect(b),
      read: READS[descriptor.basename]!,
      bytes,
      expectedOk: kind === 'valid',
    });
  }
}

describe('work-execution state file descriptors match the store readers', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-e1b-state-files-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it.each(CASES)('$basename / $kind', async ({ basename, bytes, inspect, read, expectedOk }) => {
    await fs.writeFile(path.join(tempDir, basename), bytes);
    const inspection = inspect(bytes);
    const outcome = await read(tempDir).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    if (inspection.status === 'ok') {
      expect(outcome).toBe('resolved');
    } else {
      expect(outcome).toBeInstanceOf(StateFileUnreadableError);
      expect((outcome as StateFileUnreadableError).detail).toBe(inspection.detail);
    }
    expect(expectedOk).toBe(inspection.status === 'ok');
  });

  it('a valid baseBranch stays readable and an unparsable one fails validation (CB1)', () => {
    // The work-order store parser accepts an absent key ({ id, revision })
    // and a present valid value, and refuses a present unparsable one.
    const workOrderInspect = (bytes: Buffer) => inspectRecordListBytes(bytes, parseWorkOrderStateRecord);
    expect(workOrderInspect(Buffer.from(JSON.stringify([{ id: 'wo-1', revision: 1, baseBranch: 'chain/example' }]))).status).toBe('ok');
    expect(workOrderInspect(Buffer.from(JSON.stringify([{ id: 'wo-1', revision: 1 }]))).status).toBe('ok');
    const badWorkOrder = workOrderInspect(
      // RP1: the work-order store parser accepts any safe branch name
      // (e.g. a profile defaultBranch like `staging`), so the unparsable
      // value here is one that fails `isSafeWorkOrderBranchName`.
      Buffer.from(JSON.stringify([{ id: 'wo-1', revision: 1, baseBranch: 'bad..branch' }])),
    );
    expect(badWorkOrder.status).toBe('unreadable');
    expect(badWorkOrder.status === 'unreadable' ? badWorkOrder.detail : '').toBe('record 0 failed validation');

    // The lane-run store parser (LaneRun.create) refuses an unparsable
    // baseBranch the same way; a valid one and the fixture without the key stay readable.
    const laneRunInspect = (bytes: Buffer) => inspectRecordListBytes(bytes, parseLaneRunStateRecord);
    const withBaseBranch = VALID_FIXTURES['lane-runs.json']!.map((record) => ({
      ...(record as Record<string, unknown>),
      baseBranch: 'main',
    }));
    expect(laneRunInspect(Buffer.from(JSON.stringify(withBaseBranch))).status).toBe('ok');
    const unparsable = VALID_FIXTURES['lane-runs.json']!.map((record) => ({
      ...(record as Record<string, unknown>),
      baseBranch: 'release',
    }));
    expect(laneRunInspect(Buffer.from(JSON.stringify(unparsable))).status).toBe('unreadable');
  });

  it('lists exactly the owned state files', () => {
    expect(WORK_EXECUTION_STATE_FILES.map((descriptor: StateFileDescriptor) => descriptor.basename)).toEqual([
      'work-orders.json',
      'attempts.json',
      'journal.json',
      'reservations.json',
      'lane-runs.json',
      'conductor-driver-lease.json',
      'conductor-halt.json',
      'run-journal.json',
      'lane-plans.json',
      'telemetry-dispositions.json',
      'conductor-passes.json',
      'daemon/status.json',
      'daemon/paused.json',
      'daemon/leases',
      'daemon/events.jsonl',
      'merge-queue.json',
      'killall-halt.json',
      'killall-train-pause.json',
      'seat-tickets.json',
      'seat-observations.json',
      'merge-records.json',
      'held-work-orders.json',
      'cutover.json',
      'cutover-shadow.json',
      'cutover-shadow-attestations.json',
      'land-adoptions',
      'seat-health.json',
    ]);
  });
});

describe('versioned store descriptors', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-e1b-versioned-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const VERSIONED_STORES = [
    'attempts.json',
    'journal.json',
    'reservations.json',
    'lane-runs.json',
    'run-journal.json',
    'lane-plans.json',
    'merge-records.json',
  ];

  it('reports schemaVersions [1] on valid fixtures', () => {
    for (const basename of VERSIONED_STORES) {
      const descriptor = WORK_EXECUTION_STATE_FILES.find((d) => d.basename === basename)!;
      const bytes = Buffer.from(JSON.stringify(VALID_FIXTURES[basename]));
      expect(descriptor.inspect(bytes)).toEqual({
        status: 'ok',
        recordCount: 2,
        schemaVersions: [1],
      });
    }
  });

  it.each(VERSIONED_STORES)('refuses an unknown schemaVersion on %s without quarantine', async (basename) => {
    const fixture = VALID_FIXTURES[basename]!;
    const bad = [...fixture];
    bad[1] = { ...(bad[1] as Record<string, unknown>), schemaVersion: 2 };
    const bytes = Buffer.from(JSON.stringify(bad));
    await fs.writeFile(path.join(tempDir, basename), bytes);

    const descriptor = WORK_EXECUTION_STATE_FILES.find((d) => d.basename === basename)!;
    expect(descriptor.inspect(bytes)).toEqual({
      status: 'unknown-version',
      detail: 'record 1 has an unsupported schemaVersion (unknown-schema-version)',
      recordIndex: 1,
    });

    await expect(READS[basename]!(tempDir)).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    await expect(fs.stat(path.join(tempDir, 'quarantine'))).rejects.toThrow();
  });
});

describe('conductor-passes.json versioning and restore', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-conductor-passes-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('a conductor-passes.json record with schemaVersion: 2 inspects as unknown-version', () => {
    const descriptor = WORK_EXECUTION_STATE_FILES.find((d) => d.basename === 'conductor-passes.json')!;
    const badRecord = {
      ...(VALID_FIXTURES['conductor-passes.json']![0] as Record<string, unknown>),
      schemaVersion: 2,
    };
    const bytes = Buffer.from(JSON.stringify([badRecord]));
    expect(descriptor.inspect(bytes)).toEqual({
      status: 'unknown-version',
      detail: 'record 0 has an unsupported schemaVersion (unknown-schema-version)',
      recordIndex: 0,
    });
  });

  it('a current record and an old record without the field still inspect ok', () => {
    const descriptor = WORK_EXECUTION_STATE_FILES.find((d) => d.basename === 'conductor-passes.json')!;
    const oldRecord = VALID_FIXTURES['conductor-passes.json']![0]!;
    const currentRecord = VALID_FIXTURES['conductor-passes.json']![1]!;

    const oldBytes = Buffer.from(JSON.stringify([oldRecord]));
    expect(descriptor.inspect(oldBytes)).toEqual({
      status: 'ok',
      recordCount: 1,
      schemaVersions: [1],
    });

    const currentBytes = Buffer.from(JSON.stringify([currentRecord]));
    expect(descriptor.inspect(currentBytes)).toEqual({
      status: 'ok',
      recordCount: 1,
      schemaVersions: [1],
    });

    const bothBytes = Buffer.from(JSON.stringify([oldRecord, currentRecord]));
    expect(descriptor.inspect(bothBytes)).toEqual({
      status: 'ok',
      recordCount: 2,
      schemaVersions: [1],
    });
  });

  it('a locked restore refuses an unknown schemaVersion and leaves bytes and quarantine directory unchanged', async () => {
    const descriptor = WORK_EXECUTION_STATE_FILES.find((d) => d.basename === 'conductor-passes.json')!;
    const filePath = path.join(tempDir, 'conductor-passes.json');
    const badRecord = {
      ...(VALID_FIXTURES['conductor-passes.json']![0] as Record<string, unknown>),
      schemaVersion: 2,
    };
    const currentBytes = Buffer.from(JSON.stringify([badRecord]));
    await fs.writeFile(filePath, currentBytes);

    const candidate = Buffer.from(JSON.stringify(VALID_FIXTURES['conductor-passes.json']));
    const currentSha = createHash('sha256').update(currentBytes).digest('hex');

    const outcome = await descriptor.restore({
      stateDir: tempDir,
      candidate,
      expectedCurrentSha256: currentSha,
    });

    expect(outcome).toEqual({
      status: 'refused',
      reason: 'conductor-passes.json has an unsupported schemaVersion; state restore replaces only a missing or unreadable store',
    });
    expect(await fs.readFile(filePath)).toEqual(currentBytes);
    await expect(fs.stat(path.join(tempDir, 'quarantine'))).rejects.toThrow();
  });
});

describe('seat-health.json descriptor', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-seat-health-state-file-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const checkResult = async () => {
    const descriptor = WORK_EXECUTION_STATE_FILES.find((d) => d.basename === 'seat-health.json')!;
    return (await descriptor.check(tempDir)).result;
  };

  it('lists seat-health.json in the state files', async () => {
    expect(WORK_EXECUTION_STATE_FILES.at(-1)?.basename).toBe('seat-health.json');
    expect(await checkResult()).toEqual({ status: 'missing' });

    const store = new SeatHealthStoreAdapter({ stateDir: tempDir });
    expect(await store.save(0, { marks: [], cleared: [] })).toEqual({ outcome: 'saved' });
    expect(await checkResult()).toEqual({ status: 'ok', recordCount: 1 });
  });

  it('reports a malformed seat-health file as invalid', async () => {
    const empty = { version: 1, revision: 1, marks: [], cleared: [] };
    const malformed: Readonly<Record<string, string>> = {
      'text that is not JSON': '{ not json',
      'a list': '[]',
      'a missing field': JSON.stringify({ version: 1, revision: 1, marks: [] }),
      'an unknown field': JSON.stringify({ ...empty, extra: true }),
      'more than 64 KiB': JSON.stringify(empty).padEnd(64 * 1024 + 1),
    };
    for (const [label, text] of Object.entries(malformed)) {
      await fs.writeFile(path.join(tempDir, 'seat-health.json'), text);
      expect(await checkResult(), label).toEqual({
        status: 'unreadable',
        detail: 'not a valid seat-health record',
        recordIndex: null,
      });
      expect(await fs.readFile(path.join(tempDir, 'seat-health.json'), 'utf8'), label).toBe(text);
    }
  });

  it('reports an unknown seat-health version', async () => {
    const text = JSON.stringify({ version: 2, revision: 1, marks: [], cleared: [] });
    await fs.writeFile(path.join(tempDir, 'seat-health.json'), text);
    expect(await checkResult()).toEqual({
      status: 'unknown-version',
      detail: 'unsupported seat-health version',
      recordIndex: 0,
    });
  });
});

const TICK_ID = 'tick-0AAAAAAAAAAAAAAAAAAAAAAAAA';

function buildStatusRecord(): DaemonStatusRecord {
  const nowIso = new Date().toISOString();
  const input: BuildDaemonStatusInput = {
    tickId: TICK_ID,
    startedAtIso: nowIso,
    finishedAtIso: nowIso,
    paused: false,
    halted: false,
    forgeReachable: null,
    jobs: [
      {
        jobId: 'notifier',
        outcome: 'completed',
        reasonCode: null,
        leaseFence: null,
        durationMs: 0,
        nextNotBeforeIso: null,
        consecutiveBudgetExhausted: 0,
      },
    ],
    repositories: [],
    notifierCursor: null,
  };
  const built = buildDaemonStatusRecord(input);
  if (!built.ok) {
    throw new Error('invalid status fixture');
  }
  return built.record;
}

function buildLeaseRecord(scope: string): DaemonLeaseRecord {
  return {
    version: 1,
    scope,
    holderId: TICK_ID,
    fence: 1,
    leaseUntilIso: new Date(Date.now() + 60_000).toISOString(),
  };
}

function buildEventFixture(n: number): DaemonEventRecord {
  const read = projectJobOutcomeToDaemonEvent({
    eventId: `01JB00000000000000000000${String(n).padStart(2, '0')}`,
    tickId: TICK_ID,
    jobId: 'notifier',
    jobOutcome: { outcome: 'completed', progressed: true },
    recordedAtIso: new Date().toISOString(),
  });
  if (!read.ok) {
    throw new Error('invalid event fixture');
  }
  return read.record;
}

describe('daemon state file descriptors', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-daemon-state-files-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const descriptorFor = (basename: string): StateFileDescriptor =>
    WORK_EXECUTION_STATE_FILES.find((d) => d.basename === basename)!;

  it('status.json inspects a single version 1 record and refuses a list', () => {
    const descriptor = descriptorFor('daemon/status.json');
    expect(descriptor.inspect(Buffer.from(JSON.stringify(buildStatusRecord())))).toEqual({
      status: 'ok',
      recordCount: 1,
    });
    expect(descriptor.inspect(Buffer.from('[{}]'))).toEqual({
      status: 'unreadable',
      detail: 'expects a single record',
      recordIndex: null,
    });
  });

  it('paused.json inspects a single version 1 record', () => {
    const descriptor = descriptorFor('daemon/paused.json');
    const bytes = Buffer.from(
      JSON.stringify({ version: 1, paused: true, changedAtIso: new Date().toISOString() }),
    );
    expect(descriptor.inspect(bytes)).toEqual({ status: 'ok', recordCount: 1 });
  });

  it('status.json with version 2 reports unknown-version and never quarantines', async () => {
    const descriptor = descriptorFor('daemon/status.json');
    const bad = { ...buildStatusRecord(), version: 2 };
    const bytes = Buffer.from(JSON.stringify(bad));
    expect(descriptor.inspect(bytes)).toEqual({
      status: 'unknown-version',
      detail: 'DaemonStatus version is not supported',
      recordIndex: 0,
    });
    await fs.mkdir(path.join(tempDir, 'daemon'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'daemon', 'status.json'), bytes);
    const check = await descriptor.check(tempDir);
    expect(check.result.status).toBe('unknown-version');
    await expect(fs.stat(path.join(tempDir, 'daemon', 'quarantine'))).rejects.toThrow();
  });

  it('a nested unreadable status file quarantines beside itself and reads by leaf name', async () => {
    const descriptor = descriptorFor('daemon/status.json');
    const garbage = Buffer.from('{ "not": json');
    await fs.mkdir(path.join(tempDir, 'daemon'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'daemon', 'status.json'), garbage);
    const adapter = new DaemonStatusFileAdapter({ stateDir: tempDir });
    await expect(adapter.read()).resolves.toEqual({ status: 'unreadable' });
    const check = await descriptor.check(tempDir);
    expect(check.result.status).toBe('unreadable');
    expect(check.quarantineCopies.length).toBeGreaterThan(0);
    const copy = check.quarantineCopies[0]!;
    const read = await descriptor.readQuarantineCopy(tempDir, copy.name);
    expect(read.status).toBe('read');
    expect(read.status === 'read' ? read.bytes : null).toEqual(garbage);
  });

  it('daemon/leases aggregates lease files and names the first failing file', async () => {
    const descriptor = descriptorFor('daemon/leases');
    await fs.mkdir(path.join(tempDir, 'daemon', 'leases'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'daemon', 'leases', 'notifier.json'),
      JSON.stringify(buildLeaseRecord('notifier')),
    );
    const one = await descriptor.check(tempDir);
    expect(one.result).toEqual({ status: 'ok', recordCount: 1 });

    await fs.mkdir(path.join(tempDir, 'daemon', 'leases', 'merge'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'daemon', 'leases', 'merge', 'abc123def456.json'),
      JSON.stringify(buildLeaseRecord('merge/abc123def456')),
    );
    const two = await descriptor.check(tempDir);
    expect(two.result).toEqual({ status: 'ok', recordCount: 2 });

    await fs.writeFile(path.join(tempDir, 'daemon', 'leases', 'notifier.json'), Buffer.from('garbage'));
    const bad = await descriptor.check(tempDir);
    expect(bad.result.status).toBe('unreadable');
    expect(bad.result.status === 'unreadable' ? bad.result.detail : '').toContain('notifier.json');
  });

  it('land-adoptions reports a symlinked or non-directory store as unreadable and is missing when absent', async () => {
    const descriptor = descriptorFor('land-adoptions');
    expect((await descriptor.check(tempDir)).result).toEqual({ status: 'missing' });
    const elsewhere = path.join(tempDir, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, path.join(tempDir, 'land-adoptions'));
    expect((await descriptor.check(tempDir)).result.status).toBe('unreadable');
    await fs.rm(path.join(tempDir, 'land-adoptions'));
    await fs.writeFile(path.join(tempDir, 'land-adoptions'), 'x');
    expect((await descriptor.check(tempDir)).result.status).toBe('unreadable');
    await fs.rm(path.join(tempDir, 'land-adoptions'));
    await fs.mkdir(path.join(tempDir, 'land-adoptions'));
    expect((await descriptor.check(tempDir)).result).toEqual({ status: 'ok', recordCount: 0 });
  });

  it('land-adoptions reports a symlinked entry inside a real directory as unreadable', async () => {
    const descriptor = descriptorFor('land-adoptions');
    const store = path.join(tempDir, 'land-adoptions');
    const elsewhere = path.join(tempDir, 'elsewhere');
    await fs.mkdir(store);
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(elsewhere, 'pr-1.json'), '{}');
    await fs.symlink(path.join(elsewhere, 'pr-1.json'), path.join(store, 'pr-1.json'));
    expect((await descriptor.check(tempDir)).result.status).toBe('unreadable');
    await fs.rm(path.join(store, 'pr-1.json'));
    await fs.mkdir(path.join(store, 'nested'));
    await fs.symlink(elsewhere, path.join(store, 'nested', 'link'));
    expect((await descriptor.check(tempDir)).result.status).toBe('unreadable');
    await fs.rm(path.join(store, 'nested'), { recursive: true });
    expect((await descriptor.check(tempDir)).result).toEqual({ status: 'ok', recordCount: 0 });
  });

  it('daemon/leases is missing when absent and refuses directory-wide restore', async () => {
    const descriptor = descriptorFor('daemon/leases');
    const missing = await descriptor.check(tempDir);
    expect(missing.result).toEqual({ status: 'missing' });
    const outcome = await descriptor.restore({
      stateDir: tempDir,
      candidate: Buffer.from(JSON.stringify(buildLeaseRecord('notifier'))),
      expectedCurrentSha256: null,
    });
    expect(outcome.status).toBe('refused');
  });

  it('events.jsonl inspects ok for valid and garbage headers, never unreadable', () => {
    const descriptor = descriptorFor('daemon/events.jsonl');
    const header = serializeDaemonEventHeader();
    const line1 = serializeDaemonEventLine(buildEventFixture(1))!;
    const line2 = serializeDaemonEventLine(buildEventFixture(2))!;
    expect(descriptor.inspect(Buffer.from(`${header}\n${line1}\n${line2}\n`))).toEqual({
      status: 'ok',
      recordCount: 2,
    });
    expect(descriptor.inspect(Buffer.from('garbage header\n'))).toEqual({
      status: 'ok',
      recordCount: 0,
      detail: 'projection header missing or malformed',
    });
    expect(descriptor.inspect(Buffer.from(''))).toEqual({
      status: 'ok',
      recordCount: 0,
      detail: 'projection header missing or malformed',
    });
  });

  it('events.jsonl consecutive appends only append new lines without repeating existing content', async () => {
    const adapter = new DaemonEventProjectionAdapter({ stateDir: tempDir });
    const event1 = buildEventFixture(1);
    const event2 = buildEventFixture(2);

    const first = await adapter.append([event1]);
    expect(first.appended).toBe(1);

    const second = await adapter.append([event2]);
    expect(second.appended).toBe(1);

    const read = await adapter.readAfterCursor(null);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      throw new Error('expected read to be ok');
    }
    expect(read.events).toHaveLength(2);
    expect(read.events[0]?.eventId).toBe(event1.eventId);
    expect(read.events[1]?.eventId).toBe(event2.eventId);

    const fileContent = await fs.readFile(path.join(tempDir, 'daemon', 'events.jsonl'), 'utf8');
    const lines = fileContent.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(serializeDaemonEventHeader());
  });

  it('daemon adapters refuse unknown schemaVersion with StateFileUnknownVersionError without quarantining', async () => {
    const statusDir = path.join(tempDir, 'daemon');
    await fs.mkdir(statusDir, { recursive: true });
    const badStatusBytes = Buffer.from(JSON.stringify({ ...buildStatusRecord(), version: 2 }));
    const statusPath = path.join(statusDir, 'status.json');
    await fs.writeFile(statusPath, badStatusBytes);

    const statusAdapter = new DaemonStatusFileAdapter({ stateDir: tempDir });
    await expect(statusAdapter.read()).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    expect(await fs.readFile(statusPath)).toEqual(badStatusBytes);
    await expect(fs.stat(path.join(statusDir, 'quarantine'))).rejects.toThrow();

    const badPauseBytes = Buffer.from(
      JSON.stringify({ version: 2, paused: true, changedAtIso: '2026-10-27T10:00:00.000Z' }),
    );
    const pausePath = path.join(statusDir, 'paused.json');
    await fs.writeFile(pausePath, badPauseBytes);

    const pauseAdapter = new DaemonPauseAdapter({ stateDir: tempDir });
    await expect(pauseAdapter.read()).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    expect(await fs.readFile(pausePath)).toEqual(badPauseBytes);
    await expect(fs.stat(path.join(statusDir, 'quarantine'))).rejects.toThrow();

    const leasesDir = path.join(statusDir, 'leases');
    await fs.mkdir(leasesDir, { recursive: true });
    const badLeaseBytes = Buffer.from(JSON.stringify({ ...buildLeaseRecord('notifier'), version: 2 }));
    const leasePath = path.join(leasesDir, 'notifier.json');
    await fs.writeFile(leasePath, badLeaseBytes);

    const leaseAdapter = new DaemonLeaseAdapter({ stateDir: tempDir });
    await expect(leaseAdapter.read('notifier')).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    expect(await fs.readFile(leasePath)).toEqual(badLeaseBytes);
    await expect(fs.stat(path.join(leasesDir, 'quarantine'))).rejects.toThrow();
  });

  it('daemon/leases check scans nested lease quarantine directories even when a lease file has failed', async () => {
    const descriptor = descriptorFor('daemon/leases');
    const mergeDir = path.join(tempDir, 'daemon', 'leases', 'merge');
    await fs.mkdir(mergeDir, { recursive: true });

    await fs.writeFile(
      path.join(tempDir, 'daemon', 'leases', 'notifier.json'),
      JSON.stringify(buildLeaseRecord('notifier')),
    );

    const badLeasePath = path.join(mergeDir, '0123456789ab.json');
    const garbageBytes = Buffer.from('{ unparseable lease content');
    await fs.writeFile(badLeasePath, garbageBytes);

    const leaseAdapter = new DaemonLeaseAdapter({ stateDir: tempDir });
    await expect(leaseAdapter.read('merge/0123456789ab')).rejects.toBeInstanceOf(StateFileUnreadableError);

    const mergeQuarantineDir = path.join(mergeDir, 'quarantine');
    const quarantineFiles = await fs.readdir(mergeQuarantineDir);
    expect(quarantineFiles.length).toBeGreaterThan(0);

    const check = await descriptor.check(tempDir);
    expect(check.result.status).toBe('unreadable');
    expect(check.result.status === 'unreadable' ? check.result.detail : '').toContain('merge/0123456789ab.json');
    expect(check.quarantineCopies).toHaveLength(1);
    expect(check.quarantineCopies[0]!.name).toBe(quarantineFiles[0]!);

    const read = await descriptor.readQuarantineCopy(tempDir, check.quarantineCopies[0]!.name);
    expect(read.status).toBe('read');
    if (read.status === 'read') {
      expect(read.bytes).toEqual(garbageBytes);
    }
  });

  it('events.jsonl append skips duplicate event ids within batch or file', async () => {
    const adapter = new DaemonEventProjectionAdapter({ stateDir: tempDir });
    const event1 = buildEventFixture(1);

    const first = await adapter.append([event1, event1]);
    expect(first.appended).toBe(1);

    const second = await adapter.append([event1]);
    expect(second.appended).toBe(0);

    const read = await adapter.readAfterCursor(null);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      throw new Error('expected read to be ok');
    }
    expect(read.events).toHaveLength(1);
    expect(read.events[0]?.eventId).toBe(event1.eventId);
  });

  it('DaemonLeaseAdapter refuses a lease scope with more than one slash', async () => {
    const adapter = new DaemonLeaseAdapter({ stateDir: tempDir });
    await expect(
      adapter.acquire({
        scope: 'a/b/c',
        holderId: TICK_ID,
        observedFence: 0,
        leaseUntilIso: new Date(Date.now() + 60_000).toISOString(),
        nowIso: new Date().toISOString(),
      }),
    ).rejects.toThrow('DaemonLeaseAdapter refuses an unsafe lease scope');
  });

  it('DaemonLeaseAdapter treats a lease whose record scope differs from its file path as unreadable', async () => {
    const leasesDir = path.join(tempDir, 'daemon', 'leases');
    await fs.mkdir(leasesDir, { recursive: true });
    const leasePath = path.join(leasesDir, 'notifier.json');
    await fs.writeFile(leasePath, JSON.stringify(buildLeaseRecord('other')));

    const adapter = new DaemonLeaseAdapter({ stateDir: tempDir });
    await expect(adapter.read('notifier')).rejects.toBeInstanceOf(StateFileUnreadableError);

    const mutateResult = await adapter.acquire({
      scope: 'notifier',
      holderId: TICK_ID,
      observedFence: 0,
      leaseUntilIso: new Date(Date.now() + 60_000).toISOString(),
      nowIso: new Date().toISOString(),
    });
    expect(mutateResult).toEqual({ outcome: 'refused', reason: 'lease-unreadable' });
  });

  it('DaemonLeaseAdapter refuses acquire before persisting when candidate record would not read back', async () => {
    const adapter = new DaemonLeaseAdapter({ stateDir: tempDir });
    const mutateResult = await adapter.acquire({
      scope: 'notifier',
      holderId: 'driver-example-1',
      observedFence: 0,
      leaseUntilIso: new Date(Date.now() + 60_000).toISOString(),
      nowIso: new Date().toISOString(),
    });
    expect(mutateResult).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.read('notifier')).toBeNull();
  });

  it('MergeQueueRepositoryAdapter refuses configured file names that collide with other stores', async () => {
    for (const name of ['lane-plans.json', 'killall-halt.json', 'killall-train-pause.json']) {
      expect(
        () => new MergeQueueRepositoryAdapter({ stateDir: tempDir, fileName: name }),
      ).toThrow('MergeQueueRepositoryAdapter refuses a fileName that collides with another store');
    }
  });
});

// STATUSCOST1b: no retained run-journal parse outlives a test that writes the file directly.
afterEach(() => {
  resetRunJournalReadCache();
});
