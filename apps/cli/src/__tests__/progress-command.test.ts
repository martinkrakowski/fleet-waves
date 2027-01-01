// The `progress` command's CLI tests: a seeded state directory, the real
// command path through `runCli`, and the typed result on stdout. Every test
// asserts both the exit code and the output, so a constant or identity stub
// cannot pass.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProjectProfileRecord } from '@fleet/operator-coordination';
import {
  FEATURE_PROGRESS_SCHEMA_VERSION,
  LanePlanRepositoryAdapter,
  LaneRun,
  WorkOrderRepositoryAdapter,
  laneRunConductEntry,
  type FeatureProgressRowStatus,
  type FeatureProgressView,
  type LanePlanRecord,
  type LaneRunRecord,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-30T12:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const WORK_ORDER_ID = 'wo-example-1';

const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-progress-test-'));
  dirs.push(dir);
  return dir;
}

interface CapturedIo extends CliIo {
  readonly outLines: readonly string[];
  readonly errLines: readonly string[];
}

function captureIo(): CapturedIo {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text: string) => {
      outLines.push(text);
    },
    stderr: (text: string) => {
      errLines.push(text);
    },
  };
}

async function cli(
  argv: readonly string[],
  runtime?: FleetCliRuntime,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const io = captureIo();
  const code = await runCli(argv, io, runtime);
  return { code, stdout: io.outLines.join(''), stderr: io.errLines.join('') };
}

function planRecord(projectId: string, planId: string, featureSetId: string): LanePlanRecord {
  return {
    version: 1,
    projectId,
    planId,
    revision: 1,
    digest: 'a'.repeat(64),
    doc: `${planId}.md`,
    featureSet: { id: featureSetId, title: `Title ${featureSetId}` },
    lanes: [
      {
        laneId: 'L1',
        aliases: [],
        scope: 'progress command fixture scope',
        packages: ['work-execution'],
        sharedFiles: [],
        tier: 2,
        after: [],
        decisions: [],
        status: 'planned',
        brief: null,
        mergedPr: null,
        rollupOf: false,
      },
    ],
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: '2026-12-27T10:00:00.000Z',
  };
}

function workOrderRecord(): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: 'project-a',
    taskId: 'task-1',
    laneId: 'L1',
    repository: 'owner/repo',
    baseCommit: 'a'.repeat(40),
    ownedPaths: ['packages/work-execution/src'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    planRef: { projectId: 'project-a', planId: 'plan-a', laneId: 'L1' },
  };
}

const BASE_RUN_RECORD = {
  version: 1,
  workOrderId: WORK_ORDER_ID,
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: [],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

function runRecord(): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RUN_RECORD, runId: RUN_ID });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function profileRecord(
  projectId: string,
  displayName: string,
  status: 'active' | 'retired' = 'active',
): ProjectProfileRecord {
  return {
    projectId,
    displayName,
    repository: 'owner/repo',
    designatedDispatcherHost: 'host-a',
    policyRevision: 'policy-example-1',
    maxConcurrentLanes: 1,
    runnerCapabilities: {},
    revision: 0,
    updatedAtIso: NOW,
    status,
    defaultBranch: null,
    clones: {},
    gateProcedures: [],
    defaultAllowedPathPrefixes: [],
    lastProbe: null,
  };
}

let entryIdCounter = 0;
function nextEntryId(): string {
  const ordinal = String(entryIdCounter).padStart(22, '0').slice(-22);
  entryIdCounter += 1;
  return '01JB' + ordinal;
}

/** Every file of the directory tree, path relative to the root, contents as text. */
function snapshotFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const key = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path, key);
      } else {
        out[key] = readFileSync(path, 'utf8');
      }
    }
  };
  walk(root, '');
  return out;
}

describe('fleet-v2 progress', () => {
  it('prints feature progress JSON with exit code 0 for fleet-v2 progress', async () => {
    const stateDir = tempStateDir();
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a', 'alpha'));
    const read = await cli(['--state-dir', stateDir, 'progress', '--project', 'project-a', '--now', NOW, '--json']);
    expect(read.code).toBe(0);
    const doc = JSON.parse(read.stdout) as {
      outcome: string;
      progress?: { schemaVersion: number; complete: boolean; featureSets: Array<{ planIds: string[]; percentDone: number | null }> };
    };
    expect(doc.outcome).toBe('read');
    expect(doc.progress?.schemaVersion).toBe(1);
    expect(doc.progress?.complete).toBe(true);
    expect(doc.progress?.featureSets).toHaveLength(1);
    expect(doc.progress?.featureSets[0]?.planIds).toEqual(['project-a/plan-a']);
    expect(doc.progress?.featureSets[0]?.percentDone).toBe(0);
  });

  it('exits 1 when ReadFeatureProgressUseCase rejects and exits 2 on unknown options or over 100 projects', async () => {
    const stateDir = tempStateDir();
    const rejected = await cli(['--state-dir', stateDir, 'progress', '--now', 'not-an-iso', '--json']);
    expect(rejected.code).toBe(1);
    expect(JSON.parse(rejected.stdout)).toEqual({ outcome: 'rejected', reason: 'invalid-request' });
    const plain = await cli(['--state-dir', stateDir, 'progress', '--now', 'not-an-iso']);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toContain('progress was refused: invalid-request');

    const runtime = createFleetCliRuntime({ stateDir });
    const readFeatureProgress = vi.spyOn(runtime.execution.readFeatureProgress, 'readFeatureProgress');
    for (const argv of [
      ['--state-dir', stateDir, 'progress', '--bogus'],
      ['--state-dir', stateDir, 'progress', '--now'],
      ['--state-dir', stateDir, 'progress', '--now', ''],
      ['--state-dir', stateDir, 'progress', '--now', '-h'],
      ['--state-dir', stateDir, 'progress', '--json=1'],
      ['--state-dir', stateDir, 'progress', 'stray'],
    ]) {
      const refused = await cli(argv, runtime);
      expect(refused.code).toBe(2);
      expect(refused.stdout).toBe('');
      expect(refused.stderr).not.toBe('');
    }

    const many: string[] = ['--state-dir', stateDir, 'progress'];
    for (let index = 0; index <= 100; index += 1) {
      many.push('--project', `p${index}`);
    }
    const tooMany = await cli(many, runtime);
    expect(tooMany.code).toBe(2);
    expect(tooMany.stdout).toBe('');
    expect(tooMany.stderr).not.toBe('');
    expect(readFeatureProgress).not.toHaveBeenCalled();
  });

  it('reads the board stores read-only and leaves the state directory unchanged', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a', 'alpha'));
    const before = snapshotFiles(stateDir);
    expect(Object.keys(before).length).toBeGreaterThan(0);
    const read = await cli(['--state-dir', stateDir, 'progress', '--project', 'project-a', '--now', NOW, '--json'], runtime);
    expect(read.code).toBe(0);
    expect(JSON.parse(read.stdout).outcome).toBe('read');
    expect(read.stdout).toContain('plan-a');
    expect(snapshotFiles(stateDir)).toEqual(before);
  });

  it('progress --help exits 0 while the installation file is invalid', async () => {
    const stateDir = tempStateDir();
    const bad = join(stateDir, 'invalid-installation.json');
    writeFileSync(bad, '{ definitely not json');
    vi.stubEnv('FLEET_INSTALLATION_FILE', bad);
    for (const argv of [['progress', '--help'], ['progress', '-h'], ['progress', 'help']]) {
      const help = await cli(argv);
      expect(help.code, argv.join(' ')).toBe(0);
      expect(help.stdout, argv.join(' ')).toContain('Usage: fleet-v2 progress');
      expect(help.stderr, argv.join(' ')).toBe('');
      expect(help.stdout, argv.join(' ')).not.toContain('installation invalid');
    }
  });

  it('defaults to every project profile ordered by display name and truncates at 100', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const repository = runtime.coordination.projectProfileRepository;
    for (let index = 0; index <= 100; index += 1) {
      const projectId = `p${String(index).padStart(3, '0')}`;
      const displayName = `Name-${String(100 - index).padStart(3, '0')}`;
      await repository.saveProfile(profileRecord(projectId, displayName, index === 100 ? 'retired' : 'active'));
    }
    const readFeatureProgress = vi.spyOn(runtime.execution.readFeatureProgress, 'readFeatureProgress');
    const read = await cli(['--state-dir', stateDir, 'progress', '--now', NOW, '--json'], runtime);
    expect(read.code).toBe(0);
    expect(read.stderr).toContain('1 were left out');
    expect(readFeatureProgress).toHaveBeenCalledTimes(1);
    const request = readFeatureProgress.mock.calls[0]?.[0];
    expect(request?.projectIds).toHaveLength(100);
    expect(request?.projectIds[0]).toBe('p100');
    expect(request?.projectIds[1]).toBe('p099');
    expect(request?.projectIds).not.toContain('p000');
  });

  it('returns the typed rejected result when the default profile store is unreadable', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const list = vi.spyOn(runtime.coordination.listProjectProfilesReadOnly, 'listProjectProfiles');
    list.mockResolvedValueOnce({ outcome: 'rejected', reason: 'store unreadable' });
    const json = await cli(['--state-dir', stateDir, 'progress', '--now', NOW, '--json'], runtime);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ outcome: 'rejected', reason: 'unreadable-facts' });
    expect(json.stderr).toBe('');
    list.mockRejectedValueOnce(new Error('store unreadable'));
    const plain = await cli(['--state-dir', stateDir, 'progress', '--now', NOW], runtime);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toContain('progress was refused: unreadable-facts');
    expect(plain.stderr).toBe('');
  });

  it('progress prints no raw control character in text or JSON', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const hostile = '\u007f\u2028\u202e';
    const view: FeatureProgressView = {
      schemaVersion: FEATURE_PROGRESS_SCHEMA_VERSION,
      readAtIso: NOW,
      sources: [],
      complete: true,
      featureSets: [
        {
          featureSetId: 'alpha',
          title: `Title ${hostile}`,
          status: `ready${hostile}` as FeatureProgressRowStatus,
          percentDone: 0,
          counts: null,
          unlinkedMergedCount: null,
          planIds: [`project-a/plan-a${hostile}`],
          notRead: [],
        },
      ],
    };
    vi.spyOn(runtime.execution.readFeatureProgress, 'readFeatureProgress').mockResolvedValue({
      outcome: 'read',
      progress: view,
    });

    const text = await cli(['--state-dir', stateDir, 'progress', '--project', 'project-a', '--now', NOW], runtime);
    expect(text.code).toBe(0);
    for (const character of hostile) {
      expect(text.stdout, character).not.toContain(character);
    }
    expect(text.stdout).toContain('(unprintable)');

    const json = await cli(
      ['--state-dir', stateDir, 'progress', '--project', 'project-a', '--now', NOW, '--json'],
      runtime,
    );
    expect(json.code).toBe(0);
    for (const character of hostile) {
      expect(json.stdout, character).not.toContain(character);
    }
    for (const escape of ['\\u007f', '\\u2028', '\\u202e']) {
      expect(json.stdout, escape).toContain(escape);
    }
    const document = JSON.parse(json.stdout) as {
      progress?: { featureSets: Array<{ title: string; status: string; planIds: string[] }> };
    };
    const row = document.progress?.featureSets[0];
    expect(row?.title).toBe(`Title ${hostile}`);
    expect(row?.status).toBe(`ready${hostile}`);
    expect(row?.planIds).toEqual([`project-a/plan-a${hostile}`]);
  });

  it('shows the state of a run from its journal', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a', 'alpha'));
    await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder(workOrderRecord());
    await runtime.conductor.laneRunRepository.create(runRecord());
    await runtime.conductor.laneRunJournal.append(
      laneRunConductEntry(nextEntryId(), RUN_ID, 'parked', '2026-12-30T11:00:00.000Z'),
    );
    const read = await cli(['--state-dir', stateDir, 'progress', '--project', 'project-a', '--now', NOW, '--json'], runtime);
    expect(read.code).toBe(0);
    const doc = JSON.parse(read.stdout) as {
      outcome: string;
      progress?: { featureSets: Array<{ status: string; counts: { parked: number; inFlight: number; queued: number } | null }> };
    };
    expect(doc.outcome).toBe('read');
    const row = doc.progress?.featureSets[0];
    expect(row?.counts).not.toBeNull();
    expect(row?.counts?.parked).toBe(1);
    expect(row?.counts?.inFlight).toBe(0);
    expect(row?.counts?.queued).toBe(0);
  });
});
