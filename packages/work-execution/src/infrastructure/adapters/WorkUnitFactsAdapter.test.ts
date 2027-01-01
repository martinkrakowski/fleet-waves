import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkUnitFactsResult } from '../../application/ports/out/WorkUnitFactsPort.out-port.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { detectStaleUnits } from '../../domain/stale-detection.js';
import { BRIEF_LINT_MAX_OWNED_FILES } from '../../domain/unit-brief-lint.js';
import { buildUnitInventory } from '../../domain/unit-inventory.js';
import { planWaves } from '../../domain/wave-planner.js';
import { pinnedLocalGitArgv } from './GitClonePinning.helper.js';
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
      pinnedLocalGitArgv(briefsDirectory, ['log', '--no-show-signature', '--first-parent', '--format=%s', '-n', '1000', 'origin/main']),
    ]);
    expect(facts.mergedEvidence).toEqual([
      { unitId: 'unit-alpha', source: 'commit' },
      { unitId: 'unit-beta', source: 'commit' },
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
      runHosts: async () => new Map([[RUN_ID, 'warm-host']]),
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
    expect(facts.freeSlots).toBe(1);
  });

  it('reports a merged run as merged and a run that was only stopped as briefed again', async () => {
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
      { id: 'unit-beta', status: 'briefed' },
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

  it('refuses the whole read when a source fails, and leaves a malformed brief out visibly', async () => {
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
    const lenient = adapter();
    expect(factsOf(await lenient.readFacts()).units.map((unit) => unit.id)).toEqual(['unit-alpha']);
    expect(lenient.lastReadReport()?.skippedBriefs).toEqual([{ reason: 'no-owned', count: 1 }]);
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

  it('refuses oversized directories, and leaves duplicate ids and an unknown tier out visibly', async () => {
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
    const duplicates = adapter();
    expect(factsOf(await duplicates.readFacts()).units).toEqual([]);
    expect(duplicates.lastReadReport()?.skippedBriefs).toEqual([{ reason: 'duplicate-id', count: 2 }]);

    const unknownTierDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-tier-'));
    try {
      await writeBrief(unknownTierDirectory, 'alpha', {
        id: 'unit-alpha',
        tier: 9,
        ownedPaths: ['packages/alpha'],
      });
      const tierReader = new WorkUnitFactsAdapter({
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
      });
      expect(factsOf(await tierReader.readFacts()).units).toEqual([]);
      expect(tierReader.lastReadReport()?.skippedBriefs).toEqual([{ reason: 'bad-tier', count: 1 }]);
    } finally {
      await fs.rm(unknownTierDirectory, { recursive: true, force: true }).catch(() => {});
    }

    const oversizedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-oversized-'));
    try {
      await Promise.all(
        Array.from({ length: 2049 }, async (_value, index) => {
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
      commandExecutor: {
        run: async () => ({ exitCode: 0, signal: null, stdout: 'Land the alpha unit (unit-alpha) (#12)\nfeat: beta wo-fleet-v2-unit-beta\n', stderr: '' }),
      },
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
    // The stale detector reads the evidence exactly as the adapter shapes it.
    const stale = detectStaleUnits(
      { units: facts.units, mergedEvidence: facts.mergedEvidence, splits: facts.splits },
      types.isProxy,
    );
    expect(stale.ok).toBe(true);
    if (!stale.ok) {
      throw new Error('expected findings');
    }
    // The detector names both units the evidence marks as merged while their briefs still wait.
    expect(stale.findings.map((finding) => [finding.unitId, finding.code])).toEqual(
      expect.arrayContaining([['unit-alpha', 'already-merged'], ['unit-beta', 'already-merged']]),
    );
    expect(planned.plan.held).toEqual(['unit-delta']);
    expect(planned.plan.waves.map((wave) => wave.unitIds)).toEqual([['unit-alpha', 'unit-gamma'], ['unit-beta']]);
  });

  it('leaves out a brief whose venue the unit inventory does not accept, visibly', async () => {
    await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, venue: 'elsewhere' });
    const reader = adapter();

    expect(factsOf(await reader.readFacts()).units).toEqual([]);
    expect(reader.lastReadReport()?.skippedBriefs).toEqual([{ reason: 'bad-venue', count: 1 }]);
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
  describe('on the data the repository really holds', () => {
    const execSubjects = (subjects: readonly string[]) => ({
      run: async () => ({ exitCode: 0, signal: null, stdout: subjects.join('\n') + '\n', stderr: '' }),
    });

    it('matches real work-order tokens to brief ids case-insensitively and never to a longer unit id', async () => {
      for (const id of ['WUO6', 'WUO6B', 'PR3c']) {
        await writeBrief(briefsDirectory, id, { id, tier: 1, ownedPaths: [`packages/${id}`] });
      }
      const instance = adapter({
        commandExecutor: execSubjects([
          'Land wo-fleet-v2-wuo6b-1218u',
          'Land wo-fleet-v2-pr3c-1211',
          'Land wo-fleet-v2-wuo6-1218u',
          'Land wo-fleet-v2-wuo6c-1218u',
        ]),
        laneRuns: {
          list: async () => [runRecord({ workOrderId: 'wo-fleet-v2-wuo6-1218u' }), runRecord({ runId: OTHER_RUN_ID, workOrderId: 'wo-fleet-v2-wuo6c-1218u' })],
        },
      });

      const facts = factsOf(await instance.readFacts());

      expect(facts.mergedEvidence.map((entry) => entry.unitId)).toEqual(['WUO6B', 'PR3c', 'WUO6', 'wuo6c-1218u']);
      expect(facts.units.map((unit) => [unit.id, unit.status])).toEqual([['PR3c', 'briefed'], ['WUO6', 'active'], ['WUO6B', 'briefed']]);
      expect(instance.lastReadReport()?.skippedRuns).toEqual([{ reason: 'no-brief', count: 1 }]);
    });

    it('reads units from helper branches, trailing unit names and conductor run branches, and counts train merges as a known gap', async () => {
      await writeBrief(briefsDirectory, 'FANOUT-3', { id: 'FANOUT-3', tier: 1, ownedPaths: ['packages/fanout'] });
      await writeBrief(briefsDirectory, 'WUO9', { id: 'WUO9', tier: 1, ownedPaths: ['packages/wuo9'] });
      await writeBrief(briefsDirectory, 'RUNNER', { id: 'RUNNER', tier: 1, ownedPaths: ['packages/runner'] });
      const instance = adapter({
        commandExecutor: execSubjects([
          'Merge pull request #2168 from owner/helper/FANOUT-3',
          'feat(cli): config check validates a candidate (WUO9)',
          `Merge pull request #2164 from owner/fleet/${RUN_ID}`,
          'Merge pull request #2190 from owner/train/batch-main-1797642783-2584188',
          'Merge pull request #2191 from owner/train/batch-main-1797642799-2584100',
        ]),
        laneRuns: { list: async () => [runRecord({ workOrderId: 'wo-fleet-v2-runner-1218u' })] },
      });

      const facts = factsOf(await instance.readFacts());

      expect(facts.mergedEvidence).toEqual([
        { unitId: 'FANOUT-3', source: 'commit' },
        { unitId: 'WUO9', source: 'commit' },
        { unitId: 'RUNNER', source: 'commit' },
      ]);
      expect(instance.lastReadReport()?.mergeSubjectsWithoutUnit).toBe(2);
    });

    it('subtracts the active runs of each host from the free slots, and the runs of an unknown host from the total', async () => {
      await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, ownedPaths: ['packages/alpha'] });
      await writeBrief(briefsDirectory, 'beta', { id: 'unit-beta', tier: 1, ownedPaths: ['packages/beta'] });
      await writeBrief(briefsDirectory, 'gamma', { id: 'unit-gamma', tier: 1, ownedPaths: ['packages/gamma'] });
      const base = {
        laneRuns: {
          list: async () => [
            runRecord({ runId: RUN_ID, workOrderId: 'unit-alpha' }),
            runRecord({ runId: OTHER_RUN_ID, workOrderId: 'unit-beta' }),
            runRecord({ runId: THIRD_RUN_ID, workOrderId: 'unit-gamma' }),
          ],
        },
        hosts: {
          readHosts: async () => [
            { name: 'host-a', eligible: true, maxLanes: 2 },
            { name: 'host-b', eligible: true, maxLanes: 3 },
            { name: 'host-c', eligible: false, maxLanes: 9 },
          ],
        },
      };
      const known = adapter({
        ...base,
        runHosts: async () => new Map([[RUN_ID, 'host-a'], [OTHER_RUN_ID, 'host-a'], [THIRD_RUN_ID, 'host-b']]),
      });
      expect(factsOf(await known.readFacts()).freeSlots).toBe(2);
      const unknownHost = adapter({ ...base, runHosts: async () => new Map([[RUN_ID, 'host-a']]) });
      expect(factsOf(await unknownHost.readFacts()).freeSlots).toBe(2);
      expect(unknownHost.lastReadReport()?.activeRunsOnUnknownHost).toBe(2);
      expect(factsOf(await adapter(base).readFacts()).freeSlots).toBe(2);
    });

    it('reads more than 512 briefs by leaving merged units out of the inventory, and refuses when more than 512 units remain', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-many-'));
      try {
        for (let index = 0; index < 600; index += 1) {
          await writeBrief(directory, `u${index}`, { id: `u${index}`, tier: 1, ownedPaths: [`packages/u${index}`] });
        }
        const runs = Array.from({ length: 100 }, (_v, index) => ({
          runId: `run-01ARZ3NDEKTSV4RRFFQ69G${String(index).padStart(4, '0')}`,
          workOrderId: `u${index}`,
        }));
        const merged = (runId: string): readonly LaneRunJournalEntryRecord[] => [journalConduct(runId, '01ARZ3NDEKTSV4RRFFQ69G5FAV', 'merged')];
        const options = {
          briefsDirectory: directory,
          repositoryDirectory: directory,
          repository: 'fleet-v2',
          laneRuns: { list: async () => runs.map((run) => runRecord(run)) },
          runJournal: { listForRun: async (runId: string) => merged(runId) },
          hosts: { readHosts: async () => [] },
          previousCapacity: { hosts: [] },
          commandExecutor: { run: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }) },
        };
        const reader = new WorkUnitFactsAdapter(options);
        const facts = factsOf(await reader.readFacts());
        expect(facts.units).toHaveLength(512);
        expect(facts.briefs).toHaveLength(500);
        expect(reader.lastReadReport()).toMatchObject({ briefs: 600, units: 512, mergedUnitsLeftOut: 88, unitsNotLinted: 12, mergedEvidenceHistoryLimit: 1000 });
        const fewer = new WorkUnitFactsAdapter({ ...options, laneRuns: { list: async () => runs.slice(0, 50).map((run) => runRecord(run)) } });
        expect(await fewer.readFacts()).toEqual(refusal());
      } finally {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
      }
    }, 30_000);

    it('skips a run whose work order names no brief, visibly, and still refuses a malformed run record', async () => {
      await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, ownedPaths: ['packages/alpha'] });
      const reader = adapter({
        laneRuns: { list: async () => [runRecord({ workOrderId: 'wo-fleet-v2-nothing-1218u' }), runRecord({ runId: OTHER_RUN_ID, workOrderId: 'unit-alpha' })] },
      });
      const facts = factsOf(await reader.readFacts());
      expect(facts.units.map((unit) => [unit.id, unit.status])).toEqual([['unit-alpha', 'active']]);
      expect(reader.lastReadReport()?.skippedRuns).toEqual([{ reason: 'no-brief', count: 1 }]);
      expect(await adapter({ laneRuns: { list: async () => [runRecord({ tier: 7 as never })] } }).readFacts()).toEqual(refusal());
    });

    it('uses the brief lint size cap by default and carries the previous capacity it was given, never the current one', async () => {
      await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, ownedPaths: ['packages/a', 'packages/b'] });
      const reader = adapter({
        previousCapacity: { hosts: [{ name: 'host-a', eligible: true, maxLanes: 1 }] },
        hosts: { readHosts: async () => [{ name: 'host-a', eligible: true, maxLanes: 2 }] },
      });
      const facts = factsOf(await reader.readFacts());
      expect(facts.limits).toEqual({ maxOwnedFiles: BRIEF_LINT_MAX_OWNED_FILES });
      expect(facts.previousCapacity).toEqual({ hosts: [{ name: 'host-a', eligible: true, maxLanes: 1 }] });
      expect(facts.currentCapacity).not.toEqual(facts.previousCapacity);
    });

    it('counts the lanes of every active run against the capacity, whether or not its brief was read', async () => {
      await writeBrief(briefsDirectory, 'alpha', { id: 'unit-alpha', tier: 1, ownedPaths: ['packages/alpha'] });
      const reader = adapter({
        laneRuns: {
          list: async () => [
            runRecord({ runId: RUN_ID, workOrderId: 'unit-alpha' }),
            runRecord({ runId: OTHER_RUN_ID, workOrderId: 'wo-fleet-v2-ghost-1218u' }),
            runRecord({ runId: THIRD_RUN_ID, workOrderId: 'wo-fleet-v2-ghost-1218v' }),
          ],
        },
        hosts: { readHosts: async () => [{ name: 'host-a', eligible: true, maxLanes: 5 }] },
        runHosts: async () => new Map([[RUN_ID, 'host-a'], [OTHER_RUN_ID, 'host-a']]),
      });
      const facts = factsOf(await reader.readFacts());
      expect(facts.freeSlots).toBe(2);
      expect(reader.lastReadReport()).toMatchObject({ skippedRuns: [{ reason: 'no-brief', count: 2 }], activeRunsOnUnknownHost: 1 });
    });

    it('treats briefs whose ids differ only by case as duplicates, both left out and counted', async () => {
      await writeBrief(briefsDirectory, 'upper', { id: 'WUO6', tier: 1, ownedPaths: ['packages/a'] });
      await writeBrief(briefsDirectory, 'lower', { id: 'wuo6', tier: 1, ownedPaths: ['packages/b'] });
      await writeBrief(briefsDirectory, 'other', { id: 'OTHER', tier: 1, ownedPaths: ['packages/c'] });
      const reader = adapter({ laneRuns: { list: async () => [runRecord({ workOrderId: 'wo-fleet-v2-wuo6-1218u' })] } });
      const facts = factsOf(await reader.readFacts());
      expect(facts.units.map((unit) => unit.id)).toEqual(['OTHER']);
      expect(reader.lastReadReport()?.skippedBriefs).toEqual([{ reason: 'duplicate-id', count: 2 }]);
      expect(reader.lastReadReport()?.skippedRuns).toEqual([{ reason: 'no-brief', count: 1 }]);
    });
    it('never drops a unit that a remaining unit depends on, drops merged leaves in id order, and lints only planable units in id order', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-deps-'));
      try {
        for (let index = 0; index < 520; index += 1) {
          const dependsOn = index === 519 ? ['u0'] : [];
          await writeBrief(directory, `u${index}`, { id: `u${index}`, tier: 1, ownedPaths: [`packages/u${index}`], dependsOn });
        }
        const runs = Array.from({ length: 10 }, (_v, index) => ({
          runId: `run-01ARZ3NDEKTSV4RRFFQ69G${String(index).padStart(4, '0')}`,
          workOrderId: `u${index}`,
        }));
        const reader = new WorkUnitFactsAdapter({
          briefsDirectory: directory,
          repositoryDirectory: directory,
          repository: 'fleet-v2',
          laneRuns: { list: async () => runs.map((run) => runRecord(run)) },
          runJournal: { listForRun: async (runId: string) => [journalConduct(runId, '01ARZ3NDEKTSV4RRFFQ69G5FAV', 'merged')] },
          hosts: { readHosts: async () => [] },
          previousCapacity: { hosts: [] },
          commandExecutor: { run: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }) },
        });
        const facts = factsOf(await reader.readFacts());
        const ids = facts.units.map((unit) => unit.id);
        expect(ids).toContain('u0');
        expect(ids).not.toContain('u1');
        expect(ids).toContain('u9');
        expect(ids).toHaveLength(512);
        expect(reader.lastReadReport()).toMatchObject({ mergedUnitsLeftOut: 8, unitsNotLinted: 2 });
        const lintedIds = facts.briefs.map((brief) => brief.unitId);
        expect(lintedIds).not.toContain('u0');
        expect(lintedIds).toEqual([...lintedIds].sort());
        expect(facts.knownUnitIds[0]).toBe('u0');
      } finally {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
      }
    }, 30_000);

    it('may drop a merged pair b on a together, and then no remaining unit has an unknown dependency', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-unit-pair-'));
      try {
        for (let index = 0; index < 512; index += 1) {
          await writeBrief(directory, `u${index}`, { id: `u${index}`, tier: 1, ownedPaths: [`packages/u${index}`], dependsOn: index === 511 ? ['u0'] : [] });
        }
        await writeBrief(directory, 'pa', { id: 'm-a', tier: 1, ownedPaths: ['packages/ma'] });
        await writeBrief(directory, 'pb', { id: 'm-b', tier: 1, ownedPaths: ['packages/mb'], dependsOn: ['m-a'] });
        const runs = [
          { runId: 'run-01ARZ3NDEKTSV4RRFFQ69G0001', workOrderId: 'm-a' },
          { runId: 'run-01ARZ3NDEKTSV4RRFFQ69G0002', workOrderId: 'm-b' },
        ];
        const reader = new WorkUnitFactsAdapter({
          briefsDirectory: directory,
          repositoryDirectory: directory,
          repository: 'fleet-v2',
          laneRuns: { list: async () => runs.map((run) => runRecord(run)) },
          runJournal: { listForRun: async (runId: string) => [journalConduct(runId, '01ARZ3NDEKTSV4RRFFQ69G5FAV', 'merged')] },
          hosts: { readHosts: async () => [] },
          previousCapacity: { hosts: [] },
          commandExecutor: { run: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }) },
        });
        const facts = factsOf(await reader.readFacts());
        const ids = new Set(facts.units.map((unit) => unit.id));
        expect(ids.has('m-a') || ids.has('m-b')).toBe(false);
        expect(reader.lastReadReport()?.mergedUnitsLeftOut).toBe(2);
        for (const unit of facts.units) {
          expect(unit.dependsOn.every((dependency) => ids.has(dependency))).toBe(true);
        }
      } finally {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
      }
    }, 30_000);

    it.each([['OT-DOMAIN'], ['OT-SNAPSHOT'], ['OT-CONFIG']])(
      'never reads the token of the -2 unit as its base unit when the longer brief is missing, and counts it (%s)',
      async (base) => {
        const lower = base.toLowerCase();
        await writeBrief(briefsDirectory, base, { id: base, tier: 1, ownedPaths: [`packages/${lower}`] });
        const reader = adapter({
          commandExecutor: execSubjects([`Land wo-fleet-v2-${lower}-2-1218u`, `Land wo-fleet-v2-${lower}-1218u`]),
          laneRuns: { list: async () => [runRecord({ workOrderId: `wo-fleet-v2-${lower}-2-1218u` })] },
        });
        const facts = factsOf(await reader.readFacts());
        expect(facts.mergedEvidence.map((entry) => entry.unitId)).toEqual([`${lower}-2-1218u`, base]);
        expect(facts.units.map((unit) => [unit.id, unit.status])).toEqual([[base, 'briefed']]);
        expect(reader.lastReadReport()).toMatchObject({ skippedRuns: [{ reason: 'no-brief', count: 1 }], evidenceTokensUnmatched: 1 });
      },
    );

    it('reads the token of the longer unit as the longer unit when its brief is present, and a labelled token matches nothing', async () => {
      await writeBrief(briefsDirectory, 'base', { id: 'OT-DOMAIN', tier: 1, ownedPaths: ['packages/a'] });
      await writeBrief(briefsDirectory, 'two', { id: 'OT-DOMAIN-2', tier: 1, ownedPaths: ['packages/b'] });
      const reader = adapter({
        commandExecutor: execSubjects(['Land wo-fleet-v2-ot-domain-2-1218u', 'Land wo-fleet-v2-ot-domain-r2-1218u', 'Land wo-fleet-v2-ot-domain-2026-12-07']),
        laneRuns: { list: async () => [runRecord({ workOrderId: 'wo-fleet-v2-ot-domain-2-1218u' })] },
      });
      const facts = factsOf(await reader.readFacts());
      expect(facts.units.map((unit) => [unit.id, unit.status])).toEqual([['OT-DOMAIN', 'briefed'], ['OT-DOMAIN-2', 'active']]);
      expect(facts.mergedEvidence.map((entry) => entry.unitId)).toEqual(['OT-DOMAIN-2', 'ot-domain-r2-1218u', 'OT-DOMAIN']);
      expect(reader.lastReadReport()?.evidenceTokensUnmatched).toBe(1);
    });
  });
});
