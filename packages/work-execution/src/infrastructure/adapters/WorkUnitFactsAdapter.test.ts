import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkUnitFactsResult } from '../../application/ports/out/WorkUnitFactsPort.out-port.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { buildUnitInventory } from '../../domain/unit-inventory.js';
import { planWaves } from '../../domain/wave-planner.js';
import { WorkUnitFactsAdapter } from './WorkUnitFactsAdapter.adapter.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER_RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAW';
const THIRD_RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAX';

interface BriefFixture {
  readonly id: string;
  readonly tier: number;
  readonly dependsOn?: readonly string[];
  readonly ownedPaths?: readonly string[];
  readonly venue?: string;
  readonly titles?: readonly string[];
  readonly prose?: string;
}

function notesFor(fixture: BriefFixture): string {
  const dependencies = fixture.dependsOn?.join(', ') ?? 'none';
  const owned = fixture.ownedPaths?.join(', ') ?? 'packages/example';
  return [
    `ID: ${fixture.id}`,
    `TIER: ${fixture.tier}`,
    `DEPENDS: ${dependencies}`,
    `OWNED: ${owned}`,
    fixture.prose ?? '',
    '',
  ].join('\n');
}

function dispatchFor(fixture: BriefFixture): string {
  const venue = fixture.venue ?? 'fleet-waves';
  const titles = fixture.titles ?? [`${fixture.id} works`];
  return [
    `Venue: ${venue} (public repository fleet-v2)`,
    '',
    '## Required Test Titles',
    ...titles.map((title) => `- \`${title}\``),
    fixture.prose ?? '',
    '',
  ].join('\n');
}

async function writeBrief(
  briefsDirectory: string,
  fileId: string,
  fixture: BriefFixture,
): Promise<void> {
  await fs.writeFile(
    path.join(briefsDirectory, `${fileId}.notes.md`),
    notesFor(fixture),
    'utf8',
  );
  await fs.writeFile(
    path.join(briefsDirectory, `${fileId}.dispatch.md`),
    dispatchFor(fixture),
    'utf8',
  );
}

function runRecord(overrides: Partial<LaneRunRecord>): LaneRunRecord {
  return {
    version: 1,
    runId: RUN_ID,
    workOrderId: 'unit-alpha',
    tier: 1,
    seatPlanRef: 'seat-plan',
    cursors: {} as LaneRunRecord['cursors'],
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
    ...overrides,
  };
}

function journalEntry(
  runId: string,
  overrides: Partial<LaneRunJournalEntryRecord> = {},
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    kind: 'result',
    key: `${runId}/r1/collect/1/a1`,
    runId,
    recordedAtIso: '2026-12-18T10:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: 'completed',
    reasonCode: 'fix-no-progress',
    detail: null,
    grantId: null,
    state: null,
    ...overrides,
  };
}

function journalConduct(
  runId: string,
  entryId: string,
  state: LaneRunJournalEntryRecord['state'],
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: '2026-12-18T10:01:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state,
  };
}

function refusal(): WorkUnitFactsResult {
  return { ok: false, reason: 'facts-unreadable' };
}

function factsOf(result: WorkUnitFactsResult): NonNullable<Extract<WorkUnitFactsResult, { ok: true }>['facts']> {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error('expected facts');
  }
  return result.facts;
}

describe('WorkUnitFactsAdapter', () => {
  let briefsDirectory: string;

  beforeEach(async () => {
    briefsDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-facts-'));
  });

  afterEach(async () => {
    await fs.rm(briefsDirectory, { recursive: true, force: true }).catch(() => {});
  });

  function adapter(overrides: Partial<ConstructorParameters<typeof WorkUnitFactsAdapter>[0]> = {}) {
    return new WorkUnitFactsAdapter({
      briefsDirectory,
      repositoryDirectory: briefsDirectory,
      repository: 'fleet-v2',
      laneRuns: { list: async () => [] },
      runJournal: { listForRun: async () => [] },
      hosts: { readHosts: async () => [] },
      previousCapacity: { hosts: [] },
      commandExecutor: {
        run: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
      },
      ...overrides,
    });
  }

  it('reads unit id, tier, venue, owned paths, dependencies and acceptance titles from notes and dispatch briefs', async () => {
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 1,
      dependsOn: ['unit-gamma'],
      ownedPaths: ['packages/alpha'],
      venue: 'fleet-waves',
      titles: ['alpha handles its brief', 'alpha rejects bad input'],
    });
    await writeBrief(briefsDirectory, 'beta', {
      id: 'unit-beta',
      tier: 2,
      dependsOn: [],
      ownedPaths: ['packages/beta', 'packages/beta-test.ts'],
      venue: 'fleet-waves',
      titles: ['beta handles its brief'],
    });
    await writeBrief(briefsDirectory, 'gamma', {
      id: 'unit-gamma',
      tier: 2,
      dependsOn: ['unit-alpha'],
      ownedPaths: ['packages/gamma'],
      venue: 'fleet',
      titles: ['gamma handles its brief'],
    });

    const facts = factsOf(await adapter().readFacts());

    expect(facts.briefs).toEqual([
      {
        unitId: 'unit-alpha',
        venue: 'fleet-waves',
        tier: 1,
        acceptanceTitles: ['alpha handles its brief', 'alpha rejects bad input'],
        ownedPaths: ['packages/alpha'],
        dependsOn: ['unit-gamma'],
      },
      {
        unitId: 'unit-beta',
        venue: 'fleet-waves',
        tier: 2,
        acceptanceTitles: ['beta handles its brief'],
        ownedPaths: ['packages/beta', 'packages/beta-test.ts'],
        dependsOn: [],
      },
      {
        unitId: 'unit-gamma',
        venue: 'fleet',
        tier: 2,
        acceptanceTitles: ['gamma handles its brief'],
        ownedPaths: ['packages/gamma'],
        dependsOn: ['unit-alpha'],
      },
    ]);
    expect(facts.units).toEqual([
      {
        id: 'unit-alpha',
        repository: 'fleet-v2',
        ownedPaths: ['packages/alpha'],
        dependsOn: ['unit-gamma'],
        tier: 1,
        venue: 'fleet-waves',
        seatHints: [],
        status: 'briefed',
        briefFile: path.join(briefsDirectory, 'alpha.notes.md'),
      },
      {
        id: 'unit-beta',
        repository: 'fleet-v2',
        ownedPaths: ['packages/beta', 'packages/beta-test.ts'],
        dependsOn: [],
        tier: 2,
        venue: 'fleet-waves',
        seatHints: [],
        status: 'briefed',
        briefFile: path.join(briefsDirectory, 'beta.notes.md'),
      },
      {
        id: 'unit-gamma',
        repository: 'fleet-v2',
        ownedPaths: ['packages/gamma'],
        dependsOn: ['unit-alpha'],
        tier: 2,
        venue: 'fleet',
        seatHints: [],
        status: 'briefed',
        briefFile: path.join(briefsDirectory, 'gamma.notes.md'),
      },
    ]);
  });

  it('reads merged evidence from first-parent subjects naming wo-fleet-v2 units', async () => {
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 1,
      ownedPaths: ['packages/alpha'],
    });
    const calls: string[][] = [];
    const alphaSubject = 'feat: land wo-fleet-v2-unit-alpha';
    const betaSubject = 'feat: land wo-fleet-v2-unit-beta';
    const instance = adapter({
      commandExecutor: {
        run: async (argv) => {
          calls.push([...argv]);
          return {
            exitCode: 0,
            signal: null,
            stdout: `${alphaSubject}\n${betaSubject}\nchore: unrelated\n`,
            stderr: '',
          };
        },
      },
    });

    const facts = factsOf(await instance.readFacts());

    expect(calls).toEqual([
      ['git', 'log', '--first-parent', '--format=%s', '-n', '1000', 'origin/main'],
    ]);
    expect(facts.mergedEvidence).toEqual([
      { unitId: 'unit-alpha', source: alphaSubject },
      { unitId: 'unit-beta', source: betaSubject },
    ]);
    expect(facts.mergedUnitIds).toEqual(['unit-alpha', 'unit-beta']);
    expect(facts.knownUnitIds).toEqual(['unit-alpha', 'unit-beta']);
  });

  it('reports active and parked runs with their owned paths and host capacity as facts', async () => {
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 1,
      ownedPaths: ['packages/alpha'],
    });
    await writeBrief(briefsDirectory, 'beta', {
      id: 'unit-beta',
      tier: 2,
      ownedPaths: ['packages/beta'],
    });
    const parked = runRecord({
      runId: OTHER_RUN_ID,
      workOrderId: 'unit-beta',
      tier: 2,
      parked: {
        reason: 'review-seat-unavailable',
        qualifier: 'none',
        parkedFrom: 'running',
        questionId: null,
      },
      parkCount: 2,
    });
    const instance = adapter({
      laneRuns: {
        list: async () => [runRecord({ workOrderId: 'unit-alpha' }), parked],
      },
      runJournal: {
        listForRun: async (runId: string) =>
          runId === OTHER_RUN_ID
            ? [
                journalEntry(runId),
                journalConduct(runId, '01ARZ3NDEKTSV4RRFFQ69G5FAW', 'parked'),
                journalConduct(runId, '01ARZ3NDEKTSV4RRFFQ69G5FAX', 'parked'),
              ]
            : [],
      },
      hosts: {
        readHosts: async () => [
          { name: 'warm-host', eligible: true, maxLanes: 2 },
          { name: 'cold-host', eligible: false, maxLanes: 4 },
        ],
      },
      previousCapacity: {
        hosts: [{ name: 'warm-host', eligible: true, maxLanes: 3 }],
      },
    });

    const facts = factsOf(await instance.readFacts());

    expect(facts.units.map((unit) => ({ id: unit.id, status: unit.status, ownedPaths: unit.ownedPaths }))).toEqual([
      { id: 'unit-alpha', status: 'active', ownedPaths: ['packages/alpha'] },
      { id: 'unit-beta', status: 'parked', ownedPaths: ['packages/beta'] },
    ]);
    expect(facts.history).toEqual([
      { unitId: 'unit-alpha', parkCount: 0, noOpFixes: [] },
      { unitId: 'unit-beta', parkCount: 2, noOpFixes: [{ seat: '1', count: 1 }] },
    ]);
    expect(facts.currentCapacity).toEqual({
      hosts: [
        { name: 'warm-host', eligible: true, maxLanes: 2 },
        { name: 'cold-host', eligible: false, maxLanes: 4 },
      ],
    });
    expect(facts.previousCapacity).toEqual({
      hosts: [{ name: 'warm-host', eligible: true, maxLanes: 3 }],
    });
    expect(facts.freeSlots).toBe(2);
  });

  it('reports a merged run as merged and leaves a stopped run out of the units', async () => {
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 1,
      ownedPaths: ['packages/alpha'],
    });
    await writeBrief(briefsDirectory, 'beta', {
      id: 'unit-beta',
      tier: 1,
      ownedPaths: ['packages/beta'],
    });
    await writeBrief(briefsDirectory, 'gamma', {
      id: 'unit-gamma',
      tier: 1,
      ownedPaths: ['packages/gamma'],
    });
    const journalByRun: Record<string, readonly LaneRunJournalEntryRecord[]> = {
      [RUN_ID]: [journalConduct(RUN_ID, '01ARZ3NDEKTSV4RRFFQ69G5FAV', 'merged')],
      [OTHER_RUN_ID]: [journalConduct(OTHER_RUN_ID, '01ARZ3NDEKTSV4RRFFQ69G5FAW', 'stopped')],
      [THIRD_RUN_ID]: [journalConduct(THIRD_RUN_ID, '01ARZ3NDEKTSV4RRFFQ69G5FAX', 'dispatching')],
    };
    const instance = adapter({
      laneRuns: {
        list: async () => [
          runRecord({ runId: RUN_ID, workOrderId: 'unit-alpha' }),
          runRecord({ runId: OTHER_RUN_ID, workOrderId: 'unit-beta' }),
          runRecord({ runId: THIRD_RUN_ID, workOrderId: 'unit-gamma' }),
        ],
      },
      runJournal: {
        listForRun: async (runId: string) => journalByRun[runId] ?? [],
      },
    });

    const facts = factsOf(await instance.readFacts());

    expect(facts.units.map((unit) => ({ id: unit.id, status: unit.status }))).toEqual([
      { id: 'unit-alpha', status: 'merged' },
      { id: 'unit-gamma', status: 'active' },
    ]);
  });

  it('reads a tier-0 brief as a tier-0 unit', async () => {
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 0,
      ownedPaths: ['packages/alpha'],
    });

    const facts = factsOf(await adapter().readFacts());

    expect(facts.briefs.map((brief) => ({ unitId: brief.unitId, tier: brief.tier }))).toEqual([
      { unitId: 'unit-alpha', tier: 0 },
    ]);
    expect(facts.units.map((unit) => ({ id: unit.id, tier: unit.tier }))).toEqual([
      { id: 'unit-alpha', tier: 0 },
    ]);
  });

  it('refuses the whole read when any source fails', async () => {
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 1,
      ownedPaths: ['packages/alpha'],
    });
    await fs.writeFile(
      path.join(briefsDirectory, 'broken.notes.md'),
      'ID: broken\nTIER: 1\nDEPENDS: none\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(briefsDirectory, 'broken.dispatch.md'),
      'Venue: fleet-waves\n\n## Required Test Titles\n- `broken works`\n',
      'utf8',
    );
    expect(await adapter().readFacts()).toEqual(refusal());
    await fs.rm(path.join(briefsDirectory, 'broken.notes.md'), { force: true });
    await fs.rm(path.join(briefsDirectory, 'broken.dispatch.md'), { force: true });

    expect(
      await adapter({
        hosts: {
          readHosts: async () => {
            throw new Error('host source unavailable');
          },
        },
      }).readFacts(),
    ).toEqual(refusal());

    expect(
      await adapter({
        commandExecutor: {
          run: async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'failed' }),
        },
      }).readFacts(),
    ).toEqual(refusal());

    expect(
      await adapter({
        commandExecutor: {
          run: async () => ({
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: '',
            errorCode: 'timeout',
          }),
        },
      }).readFacts(),
    ).toEqual(refusal());
  });

  it('refuses duplicate ids, unknown tiers and oversized directories', async () => {
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 1,
      ownedPaths: ['packages/alpha'],
    });
    await writeBrief(briefsDirectory, 'duplicate', {
      id: 'unit-alpha',
      tier: 1,
      ownedPaths: ['packages/duplicate'],
    });
    expect(await adapter().readFacts()).toEqual(refusal());

    const unknownTierDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-tier-'));
    try {
      await writeBrief(unknownTierDirectory, 'alpha', {
        id: 'unit-alpha',
        tier: 9,
        ownedPaths: ['packages/alpha'],
      });
      expect(
        await new WorkUnitFactsAdapter({
          briefsDirectory: unknownTierDirectory,
          repositoryDirectory: unknownTierDirectory,
          repository: 'fleet-v2',
          laneRuns: { list: async () => [] },
          runJournal: { listForRun: async () => [] },
          hosts: { readHosts: async () => [] },
          previousCapacity: { hosts: [] },
          commandExecutor: {
            run: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
          },
        }).readFacts(),
      ).toEqual(refusal());
    } finally {
      await fs.rm(unknownTierDirectory, { recursive: true, force: true }).catch(() => {});
    }

    const oversizedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-oversized-'));
    try {
      await Promise.all(
        Array.from({ length: 513 }, async (_value, index) => {
          await fs.writeFile(
            path.join(oversizedDirectory, `unit-${index}.notes.md`),
            `ID: unit-${index}\nTIER: 1\nDEPENDS: none\nOWNED: packages/example\n`,
            'utf8',
          );
        }),
      );
      expect(
        await new WorkUnitFactsAdapter({
          briefsDirectory: oversizedDirectory,
          repositoryDirectory: oversizedDirectory,
          repository: 'fleet-v2',
          laneRuns: { list: async () => [] },
          runJournal: { listForRun: async () => [] },
          hosts: { readHosts: async () => [] },
          previousCapacity: { hosts: [] },
          commandExecutor: {
            run: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
          },
        }).readFacts(),
      ).toEqual(refusal());
    } finally {
      await fs.rm(oversizedDirectory, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('keeps no brief prose in the facts', async () => {
    const prose = 'BRIEF-PROSE-CANARY-MUST-NOT-SURVIVE';
    await writeBrief(briefsDirectory, 'alpha', {
      id: 'unit-alpha',
      tier: 1,
      ownedPaths: ['packages/alpha'],
      prose,
    });

    const facts = factsOf(await adapter().readFacts());

    expect(JSON.stringify(facts)).not.toContain(prose);
  });

  it('feeds the real unit inventory and wave planner with the facts it reads', async () => {
    await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, ownedPaths: ['packages/alpha'] });
    await writeBrief(briefsDirectory, 'beta', {
      id: 'unit-beta',
      tier: 2,
      ownedPaths: ['packages/beta'],
      dependsOn: ['unit-alpha'],
      venue: 'fleet-v2',
    });
    await writeBrief(briefsDirectory, 'gamma', { id: 'unit-gamma', tier: 0, ownedPaths: ['packages/gamma'], venue: 'fleet' });
    await writeBrief(briefsDirectory, 'delta', { id: 'unit-delta', tier: 1, ownedPaths: ['packages/delta'] });
    const instance = adapter({
      laneRuns: { list: async () => [runRecord({ workOrderId: 'unit-delta' })] },
      hosts: {
        readHosts: async () => [
          { name: 'host-a', eligible: true, maxLanes: 40 },
          { name: 'host-b', eligible: true, maxLanes: 40 },
        ],
      },
    });

    const facts = factsOf(await instance.readFacts());

    expect(facts.freeSlots).toBe(64);
    const inventory = buildUnitInventory(facts.units, types.isProxy);
    expect(inventory.ok).toBe(true);
    const planned = planWaves(
      { units: facts.units, freeSlots: facts.freeSlots, criticalPath: [], scores: facts.scores },
      types.isProxy,
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      throw new Error('expected a plan');
    }
    expect(planned.plan.held).toEqual(['unit-delta']);
    expect(planned.plan.waves.map((wave) => wave.unitIds)).toEqual([['unit-alpha', 'unit-gamma'], ['unit-beta']]);
  });

  it('refuses a venue the unit inventory does not accept', async () => {
    await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, venue: 'elsewhere' });

    expect(await adapter().readFacts()).toEqual(refusal());
  });

  it('keeps the slot count within the planner bound', async () => {
    const hosts = { readHosts: async () => [{ name: 'host-a', eligible: true, maxLanes: 1000 }] };

    expect(factsOf(await adapter({ hosts }).readFacts()).freeSlots).toBe(64);
  });

  it('counts only collect keys as no-op fixes and ignores any other result key', async () => {
    await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, ownedPaths: ['packages/alpha'] });
    const instance = adapter({
      laneRuns: { list: async () => [runRecord({ workOrderId: 'unit-alpha' })] },
      runJournal: {
        listForRun: async (runId: string) => [
          journalEntry(runId),
          journalEntry(runId, { entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAW', key: `${runId}/r1/resume/cli` }),
          journalEntry(runId, { entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAX', key: null }),
          journalEntry(runId, { entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAY', key: 'not-a-run-key' }),
        ],
      },
    });

    const facts = factsOf(await instance.readFacts());

    expect(facts.history).toEqual([
      { unitId: 'unit-alpha', parkCount: 0, noOpFixes: [{ seat: '1', count: 1 }] },
    ]);
  });
});
