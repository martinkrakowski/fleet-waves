// The `board` command's CLI tests: seeded state directories, the real command
// path through `runCli`, the printed board and the typed refusals.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import {
  FORGE_OBSERVATION_SCHEMA_VERSION,
  ForgeObservation,
  ForgeObservationRepositoryAdapter,
  LanePlanRepositoryAdapter,
  LaneRunJournalAdapter,
  PULL_REQUEST_LINK_RECORD_VERSION,
  WORK_BOARD_SCHEMA_VERSION,
  laneRunConductEntry,
  type BoardOwnerEntry,
  type ForgeObservationRecord,
  type LaneGlance,
  type LanePlanRecord,
  type LaneRunRecord,
  type LaneWaits,
  type NoWaitsReason,
  type PlannedLaneRecord,
  type SourceReading,
  type WorkBoard,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from './composition.js';
import { runCli, type CliIo } from './index.js';


const NOW = '2026-12-30T12:00:00.000Z';

const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-board-test-'));
  dirs.push(dir);
  return dir;
}

interface Printed {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(argv: readonly string[], runtime?: FleetCliRuntime): Promise<Printed> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
  const code = await runCli(argv, io, runtime);
  return { code, stdout: out.join(''), stderr: err.join('') };
}

const board = (stateDir: string, args: readonly string[] = [], runtime?: FleetCliRuntime): Promise<Printed> =>
  cli(['--state-dir', stateDir, 'board', ...args], runtime);

function planLane(laneId: string, overrides: Partial<PlannedLaneRecord> = {}): PlannedLaneRecord {
  return {
    laneId,
    aliases: [],
    scope: `scope ${laneId}`,
    packages: ['pkg-a'],
    sharedFiles: [],
    tier: 1,
    after: [],
    decisions: [],
    status: 'planned',
    brief: null,
    mergedPr: null,
    ...overrides,
  };
}

function planRecord(
  projectId: string,
  planId: string,
  lanes: readonly PlannedLaneRecord[] = [planLane('L1')],
): LanePlanRecord {
  return {
    version: 1,
    projectId,
    planId,
    revision: 1,
    digest: 'a'.repeat(64),
    doc: `${planId}.md`,
    lanes,
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: '2026-12-27T10:00:00.000Z',
  };
}

function runRecord(runId: string, workOrderId: string): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: 'd'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
  };
}

function workOrderRecord(id: string): WorkOrderRecord {
  return {
    id,
    projectId: 'project-a',
    taskId: 'task-1',
    laneId: `lane-${id}`,
    repository: 'acme/app',
    baseCommit: 'a'.repeat(40),
    ownedPaths: ['packages/example/src'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: '2026-12-20T06:00:00.000Z',
    updatedAtIso: '2026-12-20T06:00:00.000Z',
  };
}

function forgeObservationRecord(
  overrides: Partial<ForgeObservationRecord> = {},
): ForgeObservationRecord {
  return {
    schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
    projectId: 'project-a',
    repository: 'acme/app',
    readAtIso: NOW,
    outcome: 'read',
    pullRequests: [
      {
        number: 7,
        state: 'open',
        headSha: 'c'.repeat(40),
        headRef: 'feature/one',
        baseRef: 'main',
        title: 'One',
        mergedAtIso: null,
        closedAtIso: null,
        ciState: 'passed',
      },
    ],
    ...overrides,
  };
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

function boardDocument(stdout: string): { outcome: string; board: WorkBoard } {
  return JSON.parse(stdout) as { outcome: string; board: WorkBoard };
}

/** The JSON answer of `board lane <ref> --tree --json`. */
interface LaneTreeDocument {
  readonly outcome: string;
  readonly card: { readonly key: string };
  readonly waits: LaneWaits | null;
  readonly noWaits: NoWaitsReason | null;
  readonly unblocks: readonly LaneGlance[];
  readonly readAtIso: string;
  readonly sources: readonly SourceReading[];
}

function laneTreeDocument(stdout: string): LaneTreeDocument {
  return JSON.parse(stdout) as LaneTreeDocument;
}

/** A plan whose lanes wait on one another: L2 and L4 after L1, L3 after L2 and L4. */
async function treeState(): Promise<{ stateDir: string; runtime: FleetCliRuntime }> {
  const stateDir = tempStateDir();
  const after = (laneId: string) => ({ projectId: 'project-a', planId: 'plan-a', laneId });
  const lanes = [
    planLane('L1'),
    planLane('L2', { after: [after('L1')] }),
    planLane('L4', { after: [after('L1')] }),
    planLane('L3', { after: [after('L2'), after('L4')] }),
  ];
  await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a', lanes));
  return { stateDir, runtime: createFleetCliRuntime({ stateDir }) };
}

const laneKeys = (stdout: string): readonly string[] =>
  boardDocument(stdout).board.lanes.map((lane) => lane.key);

/** Every state file a board source is read from. */
const BOARD_STATE_FILES = [
  'attempts.json',
  'brief-reads.json',
  'forge-observations.json',
  'journal.json',
  'lane-declarations.json',
  'lane-plans.json',
  'lane-runs.json',
  'link-conflicts.json',
  'merge-records.json',
  'owner-items.json',
  'owner-questions.json',
  'project-profiles.json',
  'pull-request-links.json',
  'reservations.json',
  'run-journal.json',
  'work-orders.json',
] as const;
const UNREAD_SOURCES = [
  'plans',
  'work-orders',
  'attempts',
  'runs',
  'declarations',
  'pr-links',
  'link-conflicts',
  'merge-records',
  'forge-observation',
  'owner-items',
  'questions',
  'review-evidence',
  'reservations',
  'project-profiles',
  'brief-reads',
];

const ACTIVE_PROJECT = {
  projectId: 'project-a',
  displayName: 'Project A',
  designatedDispatcherHost: 'host-a',
  policyRevision: 'policy-1',
  maxConcurrentLanes: 1,
  runnerCapabilities: {},
  updatedAtIso: NOW,
  status: 'active',
  repository: 'acme/app',
  clones: {},
  gateProcedures: [],
  revision: 1,
};

describe('fleet-v2 board', () => {
  it('a stored forge observation appears on the printed board', async () => {
    const stateDir = tempStateDir();
    const plans = new LanePlanRepositoryAdapter({ stateDir });
    await plans.saveLanePlan(planRecord('project-a', 'plan-a'));
    const linked = await plans.savePullRequestLink({
      version: PULL_REQUEST_LINK_RECORD_VERSION,
      repository: 'acme/app',
      number: 7,
      projectId: 'project-a',
      planId: 'plan-a',
      laneId: 'L1',
      source: 'cli',
      linkedAtIso: '2026-12-20T07:00:00.000Z',
    });
    expect(linked.outcome).toBe('saved');
    const observation = ForgeObservation.create(forgeObservationRecord(), types.isProxy);
    if (!observation.success) throw observation.error;
    await new ForgeObservationRepositoryAdapter({ stateDir }).saveObservation({ observation: observation.value });

    // The board answers for an old observation only while an active project has its repository.
    writeFileSync(join(stateDir, 'project-profiles.json'), JSON.stringify([ACTIVE_PROJECT]));

    const printed = await board(stateDir);
    expect(printed).toMatchObject({ code: 0, stderr: '' });
    expect(printed.stdout).toContain(`forge-observation acme/app: read at ${NOW}`);
    expect(printed.stdout).toContain('project-a/plan-a/L1');

    const json = await board(stateDir, ['--json']);
    expect(json.code).toBe(0);
    const lane = boardDocument(json.stdout).board.lanes.find((card) => card.key === 'project-a/plan-a/L1');
    expect(lane?.pullRequests).toEqual([
      expect.objectContaining({ number: 7, state: 'open', source: 'forge-observation', title: 'One', ciState: 'passed' }),
    ]);
  });

  it('a board read over many runs reads the run journal once', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const runIds = [1, 2, 3].map((n) => `run-01JB000000000000000000000${n}`);
    for (const [index, runId] of runIds.entries()) {
      await runtime.execution.workOrderRepository.saveWorkOrder(workOrderRecord(`wo-${index}`));
      const created = await runtime.conductor.laneRunRepository.create(runRecord(runId, `wo-${index}`));
      expect(created.outcome).toBe('saved');
      await runtime.conductor.laneRunJournal.append(
        laneRunConductEntry(`01JB000000000000000000000${index}`, runId, index === 0 ? 'collecting' : 'running', NOW),
      );
    }
    const listForRuns = vi.spyOn(LaneRunJournalAdapter.prototype, 'listForRuns');
    const listForRun = vi.spyOn(LaneRunJournalAdapter.prototype, 'listForRun');

    const read = await board(stateDir, ['--json'], runtime);
    expect(read.code).toBe(0);
    const document = boardDocument(read.stdout).board;
    expect(document.sources.find((source) => source.source === 'runs')?.status).toBe('read');
    expect(document.columns.inFlight.keys).toEqual(['wo:wo-0', 'wo:wo-1', 'wo:wo-2']);
    const [first, second, third] = document.lanes.map((lane) => lane.stepText);
    expect(first).not.toBe(second);
    expect(third).toBe(second);
    expect(listForRuns).toHaveBeenCalledTimes(1);
    expect([...(listForRuns.mock.calls[0]?.[0] ?? [])].sort()).toEqual(runIds);
    expect(listForRun).not.toHaveBeenCalled();
  });

  it('answers board help before composing a runtime and lists it in the root help', async () => {
    const badInstallation = join(tempStateDir(), 'invalid-installation.json');
    writeFileSync(badInstallation, '{ definitely not json');
    vi.stubEnv('FLEET_INSTALLATION_FILE', badInstallation);
    for (const token of ['--help', '-h', 'help', 'lane --help', 'lane -h', 'lane help']) {
      const help = await cli(['board', ...token.split(' ')]);
      expect(help, token).toMatchObject({ code: 0, stderr: '' });
      expect(help.stdout, token).toContain('Usage: fleet-v2 board');
    }
    const composed = await cli(['board']);
    expect(composed.code).not.toBe(0);
    const root = await cli(['--help']);
    expect(root.code).toBe(0);
    expect(root.stdout).toContain('board [--project <id>]');
    expect(root.stdout).toContain('board lane <ref>');
  });

  it('prints the filtered board as JSON and applies --plan, --package, --tier and --column', async () => {
    const stateDir = tempStateDir();
    const plans = new LanePlanRepositoryAdapter({ stateDir });
    await plans.saveLanePlan(
      planRecord('project-a', 'plan-a', [planLane('L1'), planLane('L2', { packages: ['pkg-b'], tier: 2 })]),
    );
    await plans.saveLanePlan(planRecord('project-b', 'plan-b', [planLane('L3', { packages: ['pkg-c'], tier: 0 })]));
    const runtime = createFleetCliRuntime({ stateDir });
    const [l1, l2, l3] = ['project-a/plan-a/L1', 'project-a/plan-a/L2', 'project-b/plan-b/L3'];

    for (const [flag, value, keys] of [
      ['--plan', 'plan-b', [l3]],
      ['--package', 'pkg-b', [l2]],
      ['--tier', '1', [l1]],
      ['--tier', '0', [l3]],
      ['--column', 'queued', [l1, l2, l3]],
      ['--column', 'done', []],
    ] as const) {
      const filtered = await board(stateDir, [flag, value, '--json'], runtime);
      expect(filtered.code, `${flag} ${value}`).toBe(0);
      const document = boardDocument(filtered.stdout);
      expect(document.outcome).toBe('read');
      expect(laneKeys(filtered.stdout), `${flag} ${value}`).toEqual(keys);
      expect(document.board.columns.queued.keys, `${flag} ${value}`).toEqual(keys);
    }

    const text = await board(stateDir, ['--package', 'pkg-b'], runtime);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(l2);
    expect(text.stdout).not.toContain(l1);
    expect(text.stdout).not.toContain(l3);
    expect(text.stdout.match(/^(Done|Waiting|In flight|Queued) \(.*\)$/gm)).toEqual([
      'Done (0)',
      'Waiting (0)',
      'In flight (0)',
      'Queued (1)',
    ]);
    const queued = await board(stateDir, ['--column=queued'], runtime);
    expect(queued.stdout).toContain('Queued (3)');
    expect(queued.stdout).toContain('Waiting (left out by --column)');
  });

  it('board prints no raw control character with --json', async () => {
    const stateDir = tempStateDir();
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a'));
    const runtime = createFleetCliRuntime({ stateDir });
    const real = await runtime.execution.readWorkBoard.readWorkBoard({});
    if (real.outcome !== 'read') throw new Error(real.reason);
    const hostile = '\u007f\u2028\u202e\u2069';
    vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard').mockResolvedValue({
      outcome: 'read',
      board: {
        ...real.board,
        lanes: real.board.lanes.map((card, index) =>
          index === 0 ? { ...card, label: `L1${hostile}` } : card,
        ),
      },
    });

    const json = await board(stateDir, ['--json'], runtime);
    expect(json.code).toBe(0);
    for (const character of hostile) {
      expect(json.stdout, character).not.toContain(character);
    }
    for (const escape of ['\\u007f', '\\u2028', '\\u202e', '\\u2069']) {
      expect(json.stdout, escape).toContain(escape);
    }
    expect(boardDocument(json.stdout).board.lanes[0]?.label).toBe(`L1${hostile}`);
  });

  it('keeps an owner entry that names a lane of the chosen plan, in the waiting column too', async () => {
    const stateDir = tempStateDir();
    const plans = new LanePlanRepositoryAdapter({ stateDir });
    await plans.saveLanePlan(planRecord('project-a', 'plan-a'));
    const runtime = createFleetCliRuntime({ stateDir });
    const real = await runtime.execution.readWorkBoard.readWorkBoard({});
    if (real.outcome !== 'read') throw new Error(real.reason);
    const entry: BoardOwnerEntry = {
      origin: 'owner-item',
      id: 'item-1',
      projectId: 'project-a',
      kind: 'decision',
      subject: 'Choose \u001b[31m',
      sinceIso: NOW,
      gating: false,
      gatesLanes: [],
      namesLanes: ['project-a/plan-a/L1'],
      placement: 'own-card',
      questionIds: [],
    };
    const waiting = { ...real.board.columns.waiting, entries: [{ kind: 'owner', origin: 'owner-item', id: 'item-1' }] as const };
    vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard').mockResolvedValue({
      outcome: 'read',
      board: { ...real.board, ownerItems: [entry], columns: { ...real.board.columns, waiting } },
    });
    for (const [args, count] of [
      [[], 1],
      [['--plan', 'plan-a'], 1],
      [['--plan', 'plan-a', '--column', 'waiting'], 1],
      [['--plan', 'plan-b'], 0],
      [['--column', 'queued'], 0],
    ] as const) {
      const document = boardDocument((await board(stateDir, [...args, '--json'], runtime)).stdout).board;
      expect(document.ownerItems, args.join(' ')).toHaveLength(count);
      expect(document.columns.waiting.entries, args.join(' ')).toHaveLength(count);
    }
    const text = await board(stateDir, [], runtime);
    expect(text.stdout).toContain(`owner item-1  decision  (unprintable)  since ${NOW}`);
  });

  it('board prints an owner entry origin that is not plain as unprintable', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const real = await runtime.execution.readWorkBoard.readWorkBoard({});
    if (real.outcome !== 'read') throw new Error(real.reason);
    const origin = 'owner-item\u0007';
    const entry = {
      origin,
      id: 'item-1',
      projectId: 'project-a',
      kind: 'decision',
      subject: null,
      sinceIso: NOW,
      gating: false,
      gatesLanes: [],
      namesLanes: [],
      placement: 'own-card',
      questionIds: [],
    } as unknown as BoardOwnerEntry;
    vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard').mockResolvedValue({
      outcome: 'read',
      board: {
        ...real.board,
        ownerItems: [entry],
        columns: {
          ...real.board.columns,
          waiting: {
            ...real.board.columns.waiting,
            entries: [{ kind: 'owner', origin, id: 'item-1' }] as unknown as WorkBoard['columns']['waiting']['entries'],
          },
        },
      },
    });

    const text = await board(stateDir, [], runtime);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain('(unprintable) item-1');
    expect(text.stdout).not.toContain(origin);
  });

  it('forwards project, normalized since and only the three board policy fields', async () => {
    const stateDir = tempStateDir();
    const policy = { forgeStaleMinutes: 21, declarationTtlMinutes: 60, doneWindowDays: 9 };
    const installation = { schemaVersion: 2, policy: { board: policy } } as unknown as FleetInstallation;
    const runtime = createFleetCliRuntime({ stateDir, installation });
    const read = vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard');

    const since = ['--since', '2026-12-30T14:00:00+02:00'];
    const lanes = ['--plan', 'plan-a', '--package', 'pkg-a', '--tier', '1', '--column', 'queued'];
    const filtered = await board(stateDir, ['--project', 'project-a', ...since, ...lanes, '--json'], runtime);
    expect(filtered.code).toBe(0);
    expect(boardDocument(filtered.stdout).board.doneCutoffIso).toBe(NOW);
    expect((await board(stateDir, [], runtime)).code).toBe(0);
    expect(read.mock.calls).toStrictEqual([[{ policy, projectId: 'project-a', sinceIso: NOW }], [{ policy }]]);
  });

  it('reads every board store read-only and leaves unreadable files where they are', async () => {
    const stateDir = tempStateDir();
    for (const name of BOARD_STATE_FILES) writeFileSync(join(stateDir, name), '{ not json');
    const before = snapshotFiles(stateDir);

    const read = await board(stateDir);
    expect(read.code).toBe(1);
    const unread = read.stdout.split('\n').filter((line) => /not read \((?!not-configured)/.test(line));
    expect(unread.map((line) => line.split(':')[0])).toEqual(UNREAD_SOURCES);
    expect(snapshotFiles(stateDir)).toEqual(before);
  });

  it('exits 2 for a bad flag, column, tier or time and reads nothing', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const read = vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard');
    for (const argv of [
      ['--bogus'],
      ['--project'],
      ['--project', ''],
      ['--project', '  '],
      ['--project', '--json'],
      ['--project', 'a', '--project', 'b'],
      ['--column', 'later'],
      ['--tier', '3'],
      ['--tier', 'one'],
      ['--since', '2026-12-30T12:00:00'],
      ['--since', 'not-a-time'],
      ['--since', '2026-02-30T12:00:00Z'],
      ['--since', '0000-01-01T00:00:00+01:00'],
      ['stray'],
      ['--json=1'],
      ['--json', '--json'],
      ['lane'],
      ['lane', '--json'],
      ['lane', 'a', 'b'],
      ['lane', 'a', '--project', 'b'],
      ['lane', '  '],
    ]) {
      const refused = await board(stateDir, argv, runtime);
      expect(refused, argv.join(' ')).toMatchObject({ code: 2, stdout: '' });
      expect(refused.stderr, argv.join(' ')).toMatch(/^board: .*see 'fleet-v2 board --help'\n$/);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('exits 2 for a state directory that does not exist', async () => {
    const stateDir = tempStateDir();
    const missing = join(stateDir, 'missing');
    const file = join(stateDir, 'invalid-installation.json');
    writeFileSync(file, '{ definitely not json');
    vi.stubEnv('FLEET_INSTALLATION_FILE', file);
    for (const path of [missing, file]) {
      // An invalid installation would be reported too if anything were composed.
      expect(await board(path)).toEqual({
        code: 2,
        stdout: '',
        stderr: '--state-dir must name an existing directory\n',
      });
    }
    expect(existsSync(missing)).toBe(false);
  });

  it('exits 2 for an over-long or reserved flag value', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const read = vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard');
    for (const flag of ['--project', '--column', '--plan', '--package', '--tier', '--since']) {
      for (const value of ['a'.repeat(257), 'é'.repeat(129)]) {
        const refused = await board(stateDir, [flag, value], runtime);
        expect(refused, flag).toMatchObject({ code: 2, stdout: '' });
        expect(refused.stderr).toContain(`${flag} is too long`);
      }
      for (const value of ['__proto__', 'constructor', 'prototype']) {
        const refused = await board(stateDir, [`${flag}=${value}`], runtime);
        expect(refused, `${flag} ${value}`).toMatchObject({ code: 2, stdout: '' });
        expect(refused.stderr).toContain(`${flag} is a reserved name`);
      }
    }
    for (const ref of ['a'.repeat(257), 'é'.repeat(129), '__proto__', 'constructor', 'prototype']) {
      const refused = await board(stateDir, ['lane', ref], runtime);
      expect(refused, ref).toMatchObject({ code: 2, stdout: '' });
      expect(refused.stderr).toMatch(/the lane reference is (too long|a reserved name)/);
    }
    expect(read).not.toHaveBeenCalled();
    expect((await board(stateDir, ['--plan', 'é'.repeat(128)], runtime)).code).toBe(0);
  });

  it('prints the board and exits 1 when a source could not be read', async () => {
    for (const [name, line] of [
      ['forge-observations.json', 'forge-observation: not read (unavailable)'],
      ['lane-plans.json', 'plans: not read (quarantined)'],
    ] as const) {
      const stateDir = tempStateDir();
      writeFileSync(join(stateDir, name), '{ not json');
      for (const args of [[], ['--column', 'done']]) {
        const read = await board(stateDir, args);
        expect(read, name).toMatchObject({ code: 1, stderr: '' });
        expect(read.stdout).toContain(line);
        expect(read.stdout).toContain('Done (0)');
      }
      expect(snapshotFiles(stateDir)).toEqual({ [name]: '{ not json' });
    }
  });

  it('refuses each hostile forge-observations state file as not read and leaves it in place', async () => {
    const base = forgeObservationRecord();
    const cases: readonly (readonly [string, string])[] = [
      ['text that does not parse', '{ not json'],
      ['a missing field', JSON.stringify([{ ...base, projectId: undefined }])],
      ['a null field', JSON.stringify([{ ...base, projectId: null }])],
      ['a wrong type', JSON.stringify([{ ...base, outcome: 7 }])],
      ['an unknown key', JSON.stringify([{ ...base, unrelated: 1 }])],
      ['the reserved key __proto__', JSON.stringify([{ ...base, ['__proto__']: {} }])],
      ['the reserved key constructor', JSON.stringify([{ ...base, constructor: {} }])],
      ['the reserved key prototype', JSON.stringify([{ ...base, prototype: {} }])],
      ['an array-like object where an array is declared', JSON.stringify({ 0: base, length: 1 })],
    ];
    for (const [name, written] of cases) {
      const stateDir = tempStateDir();
      writeFileSync(join(stateDir, 'forge-observations.json'), written);
      const read = await board(stateDir);
      expect(read, name).toMatchObject({ code: 1, stderr: '' });
      expect(read.stdout, name).toContain('forge-observation: not read (unavailable)');
      expect(snapshotFiles(stateDir), name).toEqual({ 'forge-observations.json': written });
    }
  });

  it('exits 1 with a fixed message for a refused or thrown read', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const real = await runtime.execution.readWorkBoard.readWorkBoard({});
    if (real.outcome !== 'read') throw new Error(real.reason);
    const read = vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard');
    const answers: readonly (readonly [string, () => unknown])[] = [
      ['refused', () => ({ outcome: 'refused', code: 'unreadable-facts', reason: 'private detail' })],
      ['thrown', () => Promise.reject(new Error('private detail'))],
      ['no answer', () => undefined],
      ['no lanes', () => ({ outcome: 'read', board: { schemaVersion: WORK_BOARD_SCHEMA_VERSION } })],
      ['a lane without a label', () => ({ outcome: 'read', board: { ...real.board, lanes: [{ key: 'a' }] } })],
      ['an unknown version', () => ({ outcome: 'read', board: { ...real.board, schemaVersion: 99 } })],
    ];
    for (const [name, answer] of answers) {
      read.mockImplementation(async () => (await answer()) as never);
      expect(await board(stateDir, [], runtime), name).toEqual({
        code: 1,
        stdout: '',
        stderr: 'board: the board could not be read\n',
      });
      const json = await board(stateDir, ['--json'], runtime);
      expect(json, name).toMatchObject({ code: 1, stderr: '' });
      expect(JSON.parse(json.stdout), name).toEqual({
        outcome: 'refused',
        code: 'board-unreadable',
        reason: 'the board could not be read',
      });
    }
    read.mockResolvedValue(real);
    expect((await board(stateDir, [], runtime)).code).toBe(0);
  });

  it('answers board-not-configured without the use case', async () => {
    const stateDir = tempStateDir();
    const composed = createFleetCliRuntime({ stateDir });
    const runtime = {
      ...composed,
      execution: { ...composed.execution, readWorkBoard: undefined },
    } as unknown as FleetCliRuntime;
    const reason = 'board-not-configured: the board read is not configured';
    expect(await board(stateDir, [], runtime)).toEqual({ code: 1, stdout: '', stderr: `board: ${reason}\n` });
    const json = await board(stateDir, ['--json'], runtime);
    expect(json).toMatchObject({ code: 1, stderr: '' });
    expect(JSON.parse(json.stdout)).toEqual({ outcome: 'refused', code: 'board-not-configured', reason });
  });

  it('prints one lane card with its waitsOn lines and returns the card as JSON', async () => {
    const stateDir = tempStateDir();
    const after = [{ projectId: 'project-a', planId: 'plan-a', laneId: 'L1' }];
    const lanes = [planLane('L1'), planLane('L2', { tier: 2, packages: ['pkg-b'], after })];
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a', lanes));
    const runtime = createFleetCliRuntime({ stateDir });

    const json = await board(stateDir, ['lane', 'L2', '--json'], runtime);
    expect(json).toMatchObject({ code: 0, stderr: '' });
    const document = JSON.parse(json.stdout) as Record<string, unknown> & { card: WorkBoard['lanes'][number] };
    expect(Object.keys(document)).toEqual(['outcome', 'card', 'readAtIso', 'sources']);
    expect(document.card.key).toBe('project-a/plan-a/L2');

    const text = await board(stateDir, ['lane', 'project-a/plan-a/L2'], runtime);
    expect(text).toMatchObject({ code: 0, stderr: '' });
    const [card, heading, ...guards] = text.stdout.trimEnd().split('\n');
    expect(card).toContain('project-a/plan-a/L2  L2  queued  tier 2  packages pkg-b');
    expect(heading).toBe(`  waits on (${document.card.waitsOn.length}):`);
    expect(guards).toHaveLength(document.card.waitsOn.length);
    expect(guards).toContainEqual(expect.stringMatching(/^ {4}after-not-done {2}blocked {2}.*L1 is done/));
  });

  it('finds a lane by its key, its work order, its label or its plan and label', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a'));
    await runtime.execution.workOrderRepository.saveWorkOrder(workOrderRecord('wo-1'));
    for (const [ref, key] of [
      ['project-a/plan-a/L1', 'project-a/plan-a/L1'],
      ['plan-a/L1', 'project-a/plan-a/L1'],
      ['L1', 'project-a/plan-a/L1'],
      ['wo:wo-1', 'wo:wo-1'],
      ['lane-wo-1', 'wo:wo-1'],
    ] as const) {
      const found = await board(stateDir, ['lane', ref], runtime);
      expect(found.code, ref).toBe(0);
      expect(found.stdout.startsWith(`  ${key}  `), ref).toBe(true);
    }
  });

  it('exits 1 for a lane that is not on the board', async () => {
    const stateDir = tempStateDir();
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a'));
    const reason = 'the lane is not on the board';
    for (const ref of ['project-a/plan-a/missing', 'plan-b/L1', 'wo:wo-missing', 'missing']) {
      expect(await board(stateDir, ['lane', ref]), ref).toEqual({ code: 1, stdout: '', stderr: `board: ${reason}\n` });
    }
    const json = await board(stateDir, ['lane', 'missing', '--json']);
    expect(json).toMatchObject({ code: 1, stderr: '' });
    expect(JSON.parse(json.stdout)).toEqual({ outcome: 'refused', code: 'lane-not-found', reason });
  });

  it('names the sources that were not read when the lane is not found', async () => {
    const stateDir = tempStateDir();
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a'));
    writeFileSync(join(stateDir, 'forge-observations.json'), '{ not json');

    const text = await board(stateDir, ['lane', 'missing']);
    expect(text.code).toBe(1);
    expect(text.stderr).toBe('board: the lane is not on the board; not read: forge-observation\n');
    expect(text.stderr).not.toContain('not-configured');

    const json = await board(stateDir, ['lane', 'missing', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({
      outcome: 'refused',
      code: 'lane-not-found',
      reason: 'the lane is not on the board; not read: forge-observation',
    });
  });

  it('exits 1 for a label that matches more than one lane', async () => {
    const stateDir = tempStateDir();
    const plans = new LanePlanRepositoryAdapter({ stateDir });
    await plans.saveLanePlan(planRecord('project-a', 'plan-a'));
    await plans.saveLanePlan(planRecord('project-b', 'plan-b'));
    expect(await board(stateDir, ['lane', 'L1'])).toEqual({
      code: 1,
      stdout: '',
      stderr: 'board: the lane reference matches more than one lane\n',
    });
    expect((await board(stateDir, ['lane', 'plan-b/L1'])).code).toBe(0);
  });

  it('prints the lane, names the unread source and exits 1 when a source could not be read', async () => {
    const stateDir = tempStateDir();
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(planRecord('project-a', 'plan-a'));
    writeFileSync(join(stateDir, 'forge-observations.json'), '{ not json');
    const before = snapshotFiles(stateDir);
    const read = await board(stateDir, ['lane', 'L1']);
    expect(read).toMatchObject({ code: 1, stderr: '' });
    expect(read.stdout).toContain('project-a/plan-a/L1');
    expect(read.stdout).toContain('forge-observation: not read (unavailable)');
    expect(read.stdout).not.toContain('not-configured');
    expect(snapshotFiles(stateDir)).toEqual(before);
  });

  it('prints the indented waits-for tree of a waiting lane', async () => {
    const { stateDir, runtime } = await treeState();

    const text = await board(stateDir, ['lane', 'L3', '--tree'], runtime);
    expect(text).toMatchObject({ code: 0, stderr: '' });
    expect(text.stdout).toContain('project-a/plan-a/L3  L3  queued');
    expect(text.stdout).toContain('  waits-for verdict: blocked');
    expect(text.stdout).toContain('  waits-for tree:');
    expect(text.stdout).toMatch(/ {4}L3 \(queued\)\n {6}after-not-done {2}blocked[^\n]*\n {8}L2 \(queued\)/);
    expect(text.stdout).toMatch(/seat {2}unknown {2}[^\n]*\[leaf\]/);
    expect(text.stdout).toMatch(/-> L1 \(queued\) {2}\[deduplicated\]/);

    const unblocking = await board(stateDir, ['lane', 'L2', '--tree'], runtime);
    expect(unblocking).toMatchObject({ code: 0, stderr: '' });
    expect(unblocking.stdout).toContain('  unblocks (1):');
    expect(unblocking.stdout).toMatch(/ {4}L3 \(queued\)/);
  });

  it('prints the whole tree in the JSON answer', async () => {
    const { stateDir, runtime } = await treeState();

    const json = await board(stateDir, ['lane', 'L3', '--tree', '--json'], runtime);
    expect(json).toMatchObject({ code: 0, stderr: '' });
    const document = laneTreeDocument(json.stdout);
    expect(Object.keys(document)).toEqual(['outcome', 'card', 'waits', 'noWaits', 'unblocks', 'readAtIso', 'sources']);
    expect(document.outcome).toBe('read');
    expect(document.card.key).toBe('project-a/plan-a/L3');
    expect(document.waits?.verdict).toBe('blocked');
    expect(document.waits?.chains).toHaveLength(2);
    const dependencies = (document.waits?.tree.children ?? []).filter(
      (child) => child.guard.reason === 'after-not-done',
    );
    expect(dependencies).toHaveLength(2);
    expect(dependencies[0]?.stop).toBe('expanded');
    const firstL1 = dependencies[0]?.node?.children.find((child) => child.guard.reason === 'after-not-done');
    expect(firstL1?.stop).toBe('expanded');
    expect(firstL1?.node?.lane.label).toBe('L1');
    expect(firstL1?.node?.children[0]?.stop).toBe('leaf');
    expect(dependencies[1]?.node?.children.find((child) => child.guard.reason === 'after-not-done')?.stop).toBe('deduplicated');
    expect(document.noWaits).toBeNull();
    expect(document.unblocks).toEqual([]);

    const none = await board(stateDir, ['lane', 'L2', '--tree', '--json'], runtime);
    expect(laneTreeDocument(none.stdout).unblocks).toHaveLength(1);
  });

  it('keeps the text and JSON answers as they were without the flag', async () => {
    const { stateDir, runtime } = await treeState();

    const json = await board(stateDir, ['lane', 'L2', '--json'], runtime);
    expect(json.code).toBe(0);
    expect(Object.keys(JSON.parse(json.stdout))).toEqual(['outcome', 'card', 'readAtIso', 'sources']);

    const text = await board(stateDir, ['lane', 'L2'], runtime);
    expect(text.code).toBe(0);
    expect(text.stdout).toMatch(/ {2}waits on \(\d+\):/);
    expect(text.stdout).not.toContain('waits-for tree');
    expect(text.stdout).not.toContain('unblocks');
  });

  it('refuses the flag without a lane or with a value', async () => {
    const { stateDir, runtime } = await treeState();
    const read = vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard');
    for (const argv of [
      ['--tree'],
      ['--tree=foo'],
      ['lane', 'L2', '--tree=foo'],
      ['lane', 'L2', '--tree', '--tree'],
    ] as const) {
      const refused = await board(stateDir, [...argv], runtime);
      expect(refused, argv.join(' ')).toMatchObject({ code: 2, stdout: '' });
      expect(refused.stderr, argv.join(' ')).toMatch(/^board: .*see 'fleet-v2 board --help'\n$/);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('exits 1 for the tree when a source was not read', async () => {
    const stateDir = tempStateDir();
    const after = { projectId: 'project-a', planId: 'plan-a', laneId: 'L1' };
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(
      planRecord('project-a', 'plan-a', [planLane('L1'), planLane('L2', { after: [after] })]),
    );
    writeFileSync(join(stateDir, 'forge-observations.json'), '{ not json');
    const before = snapshotFiles(stateDir);

    const read = await board(stateDir, ['lane', 'L2', '--tree']);
    expect(read).toMatchObject({ code: 1, stderr: '' });
    expect(read.stdout).toContain('project-a/plan-a/L2');
    expect(read.stdout).toContain('waits-for tree:');
    expect(read.stdout).toContain('forge-observation: not read (unavailable)');
    expect(read.stdout).not.toContain('not-configured');
    expect(snapshotFiles(stateDir)).toEqual(before);
  });

  it('names the reason when the lane waits on nothing', async () => {
    const stateDir = tempStateDir();
    await new LanePlanRepositoryAdapter({ stateDir }).saveLanePlan(
      planRecord('project-a', 'plan-a', [planLane('L1', { status: 'deferred' })]),
    );
    const runtime = createFleetCliRuntime({ stateDir });

    const text = await board(stateDir, ['lane', 'L1', '--tree'], runtime);
    expect(text).toMatchObject({ code: 0, stderr: '' });
    expect(text.stdout).toContain('project-a/plan-a/L1');
    expect(text.stdout).toContain('  waits on: none (deferred)');

    const json = await board(stateDir, ['lane', 'L1', '--tree', '--json'], runtime);
    expect(json.code).toBe(0);
    const document = laneTreeDocument(json.stdout);
    expect(document.waits).toBeNull();
    expect(document.noWaits).toBe('deferred');
  });
});
