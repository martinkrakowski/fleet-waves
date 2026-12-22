/**
 * Unit tests for SR5a: `firstPassSeat: 'auto'` on `PrepareBriefPackageUseCase`.
 * The prepare commits the first-pass seat and its ticket before the brief is
 * placed and freezes the committed assignment and selection into the
 * manifest; previews never commit; a commit that is absent, exhausted or
 * refused rejects the prepare and writes nothing.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  PrepareBriefPackageUseCase,
  type PrepareBriefPackageUseCaseRequest,
} from '../PrepareBriefPackageUseCase.use-case.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { BriefAuthoringPort } from '../../ports/out/BriefAuthoringPort.out-port.js';
import type { CommitSeatSelectionPort, CommitSeatSelectionResult } from '../../ports/in/CommitSeatSelectionPort.in-port.js';

function makeBriefAuthoring(): BriefAuthoringPort {
  return {
    async authorBrief() {
      return {
        outcome: 'authored',
        brief: {
          proseMarkdown: '# Frozen brief prose',
          provenance: 'orchestrator',
        },
      };
    },
  };
}

function makeArtifactPort(placeFrozenBrief: AttemptArtifactPort['placeFrozenBrief']): AttemptArtifactPort {
  return {
    async verifyIgnoredPaths(request) {
      return { outcome: 'ignored', checkedPaths: request.candidatePaths };
    },
    placeFrozenBrief,
    async collectCompletedAttemptArtifacts() {
      return {
        outcome: 'collected',
        artifacts: {
          headCommit: 'head456',
          commitsSinceBase: ['commit-1'],
          collectedArtifactPaths: ['dist/report.json'],
          notes: 'present',
        },
      };
    },
  };
}

const SEAT = { id: 'fp-1', model: 'seat-model', tool: 'opencode' };

function committedSelected(): CommitSeatSelectionResult {
  return {
    outcome: 'selected',
    role: 'first-pass',
    seatIndex: 0,
    seat: SEAT,
    ticket: 3,
    availableCount: 2,
  };
}

function autoRequest(overrides: Partial<PrepareBriefPackageUseCaseRequest> = {}): PrepareBriefPackageUseCaseRequest {
  return {
    workOrderId: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    policyRevision: 'policy-7',
    modelAssignment: {
      model: '',
      variant: 'default',
      fallbackModel: '',
      seatTool: 'opencode',
    },
    independentReviewer: 'reviewer-model',
    ownedPaths: ['packages/app-a/**'],
    permissions: ['filesystem:worktree'],
    acceptanceChecks: ['yarn test'],
    acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
    allowedPathPrefixes: ['packages/app-a'],
    stepLimit: 40,
    timeLimitSeconds: 3600,
    resourceBounds: { cpu: '2' },
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
    worktreePath: '/wt',
    firstPassSeat: 'auto',
    seatPlan: {
      version: 1 as const,
      'first-pass': [SEAT],
      fix: [{ id: 'fx-1', model: 'seat-model', tool: 'opencode' }],
      review: [{ id: 'rv-1', model: 'reviewer-model', tool: 'review-cli' }],
    },
    ...overrides,
  };
}

describe('PrepareBriefPackageUseCase firstPassSeat auto', () => {
  it('commits the ticket before placeFrozenBrief and freezes the committed assignment and selection', async () => {
    const order: string[] = [];
    let manifestJson = '';
    const commitSeatSelection: CommitSeatSelectionPort = {
      async commitSeatSelection(request) {
        order.push('commit');
        expect(request).toMatchObject({ projectId: 'proj-1', role: 'first-pass', workOrderId: 'wo-1' });
        return committedSelected();
      },
    };
    const placeFrozenBrief = vi.fn(async (request: { manifestJson: string }) => {
      order.push('place');
      manifestJson = request.manifestJson;
      return { outcome: 'placed' as const, prosePath: '.lane/brief.md', manifestPath: '.lane/brief-manifest.json' };
    });
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: makeArtifactPort(placeFrozenBrief),
      commitSeatSelection,
    });
    const result = await useCase.prepareBriefPackage(autoRequest());
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'prepared' });
    expect(order).toEqual(['commit', 'place']);
    const manifest = JSON.parse(manifestJson) as Record<string, unknown>;
    expect(manifest.modelAssignment).toMatchObject({
      model: 'seat-model',
      variant: 'default',
      fallbackModel: 'seat-model',
      seatTool: 'opencode',
    });
    expect(manifest.seatSelection).toMatchObject({
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'fp-1',
      ticket: 3,
      availableCount: 2,
    });
    expect(placeFrozenBrief).toHaveBeenCalledTimes(1);
  });

  it('rejects and writes nothing when the commit is exhausted or refused, or not wired', async () => {
    const placeFrozenBrief = vi.fn(async () => {
      throw new Error('must not place');
    });
    const exhausted: CommitSeatSelectionPort = {
      async commitSeatSelection() {
        return { outcome: 'exhausted', role: 'first-pass', ticket: 0, availableCount: 0, reason: 'no seat' };
      },
    };
    const refused: CommitSeatSelectionPort = {
      async commitSeatSelection() {
        return { outcome: 'refused', code: 'corrupt-ticket-store', reason: 'corrupt' };
      },
    };
    for (const commitSeatSelection of [exhausted, refused, undefined]) {
      const useCase = new PrepareBriefPackageUseCase({
        briefAuthoring: makeBriefAuthoring(),
        artifactPort: makeArtifactPort(placeFrozenBrief),
        ...(commitSeatSelection !== undefined ? { commitSeatSelection } : {}),
      });
      const result = await useCase.prepareBriefPackage(autoRequest());
      expect(result).toMatchObject({ outcome: 'rejected' });
    }
    expect(placeFrozenBrief).not.toHaveBeenCalled();
  });

  it('previewBriefPackage never calls commitSeatSelection', async () => {
    const commitSeatSelection: CommitSeatSelectionPort = {
      commitSeatSelection: vi.fn(async () => {
        throw new Error('previews must not commit a seat');
      }),
    };
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: makeArtifactPort(async () => {
        throw new Error('previews must not place');
      }),
      commitSeatSelection,
    });
    const result = await useCase.previewBriefPackage(autoRequest());
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'previewed' });
    expect(commitSeatSelection.commitSeatSelection).not.toHaveBeenCalled();
  });

  it('rejects and writes nothing when the commit returns an unknown or malformed outcome', async () => {
    const placeFrozenBrief = vi.fn(async () => {
      throw new Error('must not place');
    });
    const malformed: CommitSeatSelectionPort = {
      // A port adapter must never be trusted at runtime: an outcome that is
      // neither `selected`, `exhausted` nor `refused` is malformed and the
      // prepare rejects rather than dereferencing a seat that is not there.
      async commitSeatSelection() {
        return { outcome: 'replaced' } as unknown as CommitSeatSelectionResult;
      },
    };
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: makeArtifactPort(placeFrozenBrief),
      commitSeatSelection: malformed,
    });
    const result = await useCase.prepareBriefPackage(autoRequest());
    expect(result, JSON.stringify(result)).toMatchObject({
      outcome: 'rejected',
      reason: expect.stringContaining('unrecognised outcome'),
    });
    expect(placeFrozenBrief).not.toHaveBeenCalled();
  });

  it('rejects and writes nothing when firstPassSeat is auto without a seat plan, before any commit', async () => {
    const placeFrozenBrief = vi.fn(async () => {
      throw new Error('must not place');
    });
    const commitSeatSelection: CommitSeatSelectionPort = {
      commitSeatSelection: vi.fn(async () => {
        throw new Error('must not commit without a seat plan');
      }),
    };
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: makeArtifactPort(placeFrozenBrief),
      commitSeatSelection,
    });
    const { seatPlan: _omitted, ...withoutPlan } = autoRequest();
    void _omitted;
    const result = await useCase.prepareBriefPackage(withoutPlan as PrepareBriefPackageUseCaseRequest);
    expect(result, JSON.stringify(result)).toMatchObject({
      outcome: 'rejected',
      reason: expect.stringContaining("firstPassSeat 'auto' requires a seat plan"),
    });
    expect(commitSeatSelection.commitSeatSelection).not.toHaveBeenCalled();
    expect(placeFrozenBrief).not.toHaveBeenCalled();
  });

  it.each([
    ['a null reply', null, 'malformed answer'],
    ['an undefined reply', undefined, 'malformed answer'],
    ['an array reply', [], 'malformed answer'],
    ['a selected reply with no seat', { outcome: 'selected' }, 'malformed selected answer'],
    ['a selected reply whose seat has no model', { outcome: 'selected', seat: {}, seatIndex: 0, ticket: 1, availableCount: 1 }, 'malformed selected answer'],
    ['a selected reply with a negative seat index', { outcome: 'selected', seat: SEAT, seatIndex: -1, ticket: 1, availableCount: 1 }, 'malformed selected answer'],
    ['a selected reply with a fractional seat index', { outcome: 'selected', seat: SEAT, seatIndex: 1.5, ticket: 1, availableCount: 1 }, 'malformed selected answer'],
    ['a selected reply with a NaN seat index', { outcome: 'selected', seat: SEAT, seatIndex: Number.NaN, ticket: 1, availableCount: 1 }, 'malformed selected answer'],
    ['a selected reply whose seat index is beyond the frozen plan', { outcome: 'selected', seat: SEAT, seatIndex: 1, ticket: 1, availableCount: 1 }, 'malformed selected answer'],
    ['a selected reply with a fractional ticket', { outcome: 'selected', seat: SEAT, seatIndex: 0, ticket: 1.5, availableCount: 1 }, 'malformed selected answer'],
    ['a selected reply with a negative availableCount', { outcome: 'selected', seat: SEAT, seatIndex: 0, ticket: 1, availableCount: -1 }, 'malformed selected answer'],
    ['a selected reply whose seat has a different model than the plan entry at its in-range index', { outcome: 'selected', seat: { ...SEAT, model: 'other-model' }, seatIndex: 0, ticket: 1, availableCount: 1 }, 'malformed selected answer'],
    ['a selected reply whose seat has a different tool than the plan entry at its in-range index', { outcome: 'selected', seat: { ...SEAT, tool: 'agy' }, seatIndex: 0, ticket: 1, availableCount: 1 }, 'malformed selected answer'],
  ])('rejects and writes nothing for %s', async (_title, reply, expected) => {
    const placeFrozenBrief = vi.fn(async () => {
      throw new Error('must not place');
    });
    const malformed: CommitSeatSelectionPort = {
      async commitSeatSelection() {
        return reply as unknown as CommitSeatSelectionResult;
      },
    };
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: makeArtifactPort(placeFrozenBrief),
      commitSeatSelection: malformed,
    });
    const result = await useCase.prepareBriefPackage(autoRequest());
    expect(result, JSON.stringify(result)).toMatchObject({
      outcome: 'rejected',
      reason: expect.stringContaining(expected),
    });
    expect(placeFrozenBrief).not.toHaveBeenCalled();
  });
});

describe('PrepareBriefPackageUseCase Fix-rounds line', () => {
  const prepare = async (proseMarkdown: string) => {
    const placeFrozenBrief = vi.fn(async () => ({
      outcome: 'placed' as const, prosePath: '.lane/brief.md', manifestPath: '.lane/brief-manifest.json',
    }));
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: makeArtifactPort(placeFrozenBrief),
      commitSeatSelection: { commitSeatSelection: async () => committedSelected() },
    });
    return { result: await useCase.prepareBriefPackage(autoRequest({ proseMarkdown })), placeFrozenBrief };
  };

  it('answers the limit of the brief header, and none without the line', async () => {
    expect((await prepare('Tier 2.\nFix-rounds: 1\n\n## Goal\n')).result).toMatchObject({ prepared: { fixRoundLimit: 1 } });
    const { result } = await prepare('Tier 2.\n\n## Goal\n');
    expect(result.outcome === 'prepared' && Object.hasOwn(result.prepared, 'fixRoundLimit')).toBe(false);
  });

  it('rejects an unreadable line before anything is placed', async () => {
    const { result, placeFrozenBrief } = await prepare('Fix-rounds: 5\n\n## Goal\n');
    expect(result).toEqual({
      outcome: 'rejected', reason: "the brief header must hold at most one line 'Fix-rounds: 1' or 'Fix-rounds: 2'",
    });
    expect(placeFrozenBrief).not.toHaveBeenCalled();
  });

  it('rejects an authored brief over 64 KiB before its header is read', async () => {
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: {
        authorBrief: async () => ({
          outcome: 'authored' as const,
          brief: { proseMarkdown: `Fix-rounds: 5\n${'x'.repeat(64 * 1024)}`, provenance: 'hand-written-file' as const },
        }),
      },
      artifactPort: makeArtifactPort(vi.fn()),
      commitSeatSelection: { commitSeatSelection: async () => committedSelected() },
    });
    expect(await useCase.prepareBriefPackage(autoRequest())).toEqual({
      outcome: 'rejected', reason: 'proseMarkdown must be at most 64 KiB',
    });
  });
});
