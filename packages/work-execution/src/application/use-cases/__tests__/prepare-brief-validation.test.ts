import { describe, expect, it, vi } from 'vitest';

import {
  PrepareBriefPackageUseCase,
  prepareBriefRejectionDetail,
  PROSE_MARKDOWN_MAX_BYTES,
  simpleDeterministicHexDigest,
  validateStaticBriefRequest,
  type PrepareBriefPackageUseCaseRequest,
} from '../PrepareBriefPackageUseCase.use-case.js';
import { MAX_HANDOVER_BRIEF_BYTES } from '../../../domain/lane-run-handover.js';
import { readBriefPackageManifest } from '../../../domain/value-objects/BriefPackage.vo.js';
import type { GateCoverageReader } from '../../../domain/value-objects/AcceptanceSpec.vo.js';
import type { BriefAuthoringPort } from '../../ports/out/BriefAuthoringPort.out-port.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';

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

function makeArtifactPort(): AttemptArtifactPort {
  return {
    async verifyIgnoredPaths(request) {
      return { outcome: 'ignored', checkedPaths: request.candidatePaths };
    },
    async placeFrozenBrief() {
      return {
        outcome: 'placed',
        prosePath: '.lane/brief.md',
        manifestPath: '.lane/brief-manifest.json',
      };
    },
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

function validRequest(overrides: Partial<PrepareBriefPackageUseCaseRequest> = {}): PrepareBriefPackageUseCaseRequest {
  return {
    workOrderId: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    policyRevision: 'policy-7',
    modelAssignment: {
      model: 'implementer-model',
      variant: 'default',
      fallbackModel: 'fallback-model',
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
    ownerDecisionReferences: ['decision-1'],
    contextDecisions: [
      {
        proposalId: 'p-1',
        knowledgeEntryId: 'ke-1',
        version: 'v1',
        proposedBecause: 'lexical match',
        accepted: true,
        decisionBecause: 'applicable to this lane',
      },
    ],
    worktreePath: '/wt',
    ...overrides,
  };
}

function makeUseCase(deps: { worktreePath?: string } = {}) {
  return new PrepareBriefPackageUseCase({
    briefAuthoring: makeBriefAuthoring(),
    artifactPort: makeArtifactPort(),
    ...deps,
  });
}

describe('PrepareBriefPackageUseCase contextDecisions validation', () => {
  const REASON = 'contextDecisions must be an array of context decisions';

  it('rejects a missing or null contextDecisions, which the contract requires (CX7a review minor)', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    for (const value of [undefined, null]) {
      const request = validRequest({ contextDecisions: value as unknown as PrepareBriefPackageUseCaseRequest['contextDecisions'] });
      const result = await useCase.prepareBriefPackage(request);
      expect(result).toEqual({ outcome: 'rejected', reason: REASON });
    }
  });

  it('rejects a context decision with an empty identifier, entry or version (CX7a review minor)', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const base = {
      proposalId: 'p-1', knowledgeEntryId: 'ke-1', version: 'v1',
      proposedBecause: 'lexical match', accepted: true, decisionBecause: 'applicable to this lane',
    };
    for (const field of ['proposalId', 'knowledgeEntryId', 'version'] as const) {
      const request = validRequest({ contextDecisions: [{ ...base, [field]: '' }] });
      const result = await useCase.prepareBriefPackage(request);
      expect(result).toEqual({ outcome: 'rejected', reason: REASON });
    }
  });

  it('rejects a contextDecisions that is not an array without throwing', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const request = validRequest({ contextDecisions: {} as unknown as PrepareBriefPackageUseCaseRequest['contextDecisions'] });
    const result = await useCase.prepareBriefPackage(request);
    expect(result).toEqual({ outcome: 'rejected', reason: REASON });
  });

  it('rejects a contextDecisions entry that is not an object', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const request = validRequest({
      contextDecisions: ['not-an-object'] as unknown as PrepareBriefPackageUseCaseRequest['contextDecisions'],
    });
    const result = await useCase.prepareBriefPackage(request);
    expect(result).toEqual({ outcome: 'rejected', reason: REASON });
  });

  it('rejects a contextDecisions entry whose accepted field is not a boolean', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const request = validRequest({
      contextDecisions: [
        { decisionBecause: 'reviewed', accepted: 'false' },
      ] as unknown as PrepareBriefPackageUseCaseRequest['contextDecisions'],
    });
    const result = await useCase.prepareBriefPackage(request);
    expect(result).toEqual({ outcome: 'rejected', reason: REASON });
  });

  it('rejects a contextDecisions entry that omits required decision fields', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const request = validRequest({
      contextDecisions: [
        { decisionBecause: 'reviewed', accepted: true },
      ] as unknown as PrepareBriefPackageUseCaseRequest['contextDecisions'],
    });
    const result = await useCase.prepareBriefPackage(request);
    expect(result).toEqual({ outcome: 'rejected', reason: REASON });
  });

  it('rejects a contextDecisions entry with non-string knowledge fields', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const request = validRequest({
      contextDecisions: [
        { proposalId: 'p-1', knowledgeEntryId: 7, version: 'v1', proposedBecause: 'match', accepted: true, decisionBecause: 'reviewed' },
      ] as unknown as PrepareBriefPackageUseCaseRequest['contextDecisions'],
    });
    const result = await useCase.prepareBriefPackage(request);
    expect(result).toEqual({ outcome: 'rejected', reason: REASON });
  });

  it('previewBriefPackage rejects a non-array contextDecisions without throwing and echoes no path', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const request = validRequest({ contextDecisions: {} as unknown as PrepareBriefPackageUseCaseRequest['contextDecisions'] });
    const result = await useCase.previewBriefPackage(request);
    expect(result).toEqual({ outcome: 'rejected', reason: REASON });
    if (result.outcome === 'rejected') {
      expect(result.reason).not.toContain('/wt');
    }
  });

  it('still prepares a valid request with one accepted decision', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const result = await useCase.prepareBriefPackage(validRequest());
    expect(result.outcome).toBe('prepared');
  });
});

describe('PrepareBriefPackageUseCase path validation', () => {
  it('rejects when worktreePath is missing from the request and deps', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(validRequest({ worktreePath: undefined }));

    expect(result).toEqual({ outcome: 'rejected', reason: 'worktreePath is required' });
  });

  it('rejects when worktreePath is not a non-empty string', async () => {
    const useCase = makeUseCase();

    for (const worktreePath of ['', '   ', 0, null, true]) {
      const result = await useCase.prepareBriefPackage(
        validRequest({ worktreePath: worktreePath as unknown as string }),
      );
      expect(result).toEqual({ outcome: 'rejected', reason: 'worktreePath is required' });
    }
  });

  it('rejects a worktree path that is not absolute or is the filesystem root', async () => {
    const useCase = makeUseCase();

    for (const worktreePath of ['.', 'wt', '/', '//']) {
      const result = await useCase.prepareBriefPackage(validRequest({ worktreePath }));
      expect(result).toEqual({
        outcome: 'rejected',
        reason: 'worktreePath must be an absolute path that is not the filesystem root',
      });
    }
  });

  it('accepts an absolute non-root worktree path', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(validRequest({ worktreePath: '/wt' }));
    expect(result.outcome).not.toBe('rejected');
  });

  it('rejects when expectedArtifacts is not an array', async () => {
    const useCase = makeUseCase();

    for (const expectedArtifacts of [undefined, 'x', { 0: 'x' }, 7]) {
      const result = await useCase.prepareBriefPackage(
        validRequest({ expectedArtifacts: expectedArtifacts as unknown as string[] }),
      );
      expect(result).toEqual({
        outcome: 'rejected',
        reason: 'expectedArtifacts must be an array of strings',
      });
    }
  });

  it('rejects when an expectedArtifacts entry escapes the worktree', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });

    for (const [artifact, reason] of [
      ['/etc/passwd', 'expectedArtifacts entry is not a valid worktree-relative path: /etc/passwd'],
      ['../escape', 'expectedArtifacts entry is not a valid worktree-relative path: ../escape'],
      [
        'a/../../escape',
        'expectedArtifacts entry is not a valid worktree-relative path: a/../../escape',
      ],
      ['C:\\x', 'expectedArtifacts entry is not a valid worktree-relative path: C:\\x'],
    ] as const) {
      const result = await useCase.prepareBriefPackage(
        validRequest({ expectedArtifacts: [artifact] }),
      );
      expect(result).toEqual({ outcome: 'rejected', reason });
    }
  });

  it('rejects a non-string expectedArtifacts entry by name', async () => {
    const useCase = makeUseCase();

    const result = await useCase.prepareBriefPackage(
      validRequest({ expectedArtifacts: [42 as unknown as string] }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'expectedArtifacts entry is not a valid worktree-relative path: 42',
    });
  });

  it('does not call authorBrief on any rejection', async () => {
    const authorBrief = vi.fn(async () => {
      return {
        outcome: 'authored' as const,
        brief: {
          proseMarkdown: '# Frozen brief prose',
          provenance: 'orchestrator' as const,
        },
      };
    });
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: { authorBrief },
      artifactPort: makeArtifactPort(),
      worktreePath: '/wt',
    });

    await useCase.prepareBriefPackage(validRequest({ expectedArtifacts: undefined as unknown as string[] }));
    await useCase.prepareBriefPackage(validRequest({ expectedArtifacts: ['/etc/passwd'] }));
    await useCase.prepareBriefPackage(validRequest({ expectedArtifacts: ['../escape'] }));

    expect(authorBrief).not.toHaveBeenCalled();
  });

  it('satisfies the worktreePath requirement from deps when the request omits it', async () => {
    const useCase = makeUseCase({ worktreePath: '/wt' });
    const request = validRequest();
    delete (request as { worktreePath?: string }).worktreePath;
    const result = await useCase.prepareBriefPackage(request);

    expect(result.outcome).toBe('prepared');
    if (result.outcome === 'prepared') {
      expect(result.prepared.prosePath).toBe('.lane/brief.md');
      expect(result.prepared.manifestPath).toBe('.lane/brief-manifest.json');
    }
  });

  it('prepares a brief for a valid request with an explicit worktreePath', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(validRequest());

    expect(result.outcome).toBe('prepared');
    if (result.outcome === 'prepared') {
      expect(result.prepared.prosePath).toBe('.lane/brief.md');
      expect(result.prepared.manifestPath).toBe('.lane/brief-manifest.json');
    }
  });
});

function makeCapturingArtifactPort(): {
  port: AttemptArtifactPort;
  placedManifestJsons: string[];
  placedRequests: Parameters<AttemptArtifactPort['placeFrozenBrief']>[0][];
  verifyIgnoredPathsRequests: Parameters<AttemptArtifactPort['verifyIgnoredPaths']>[0][];
} {
  const placedManifestJsons: string[] = [];
  const placedRequests: Parameters<AttemptArtifactPort['placeFrozenBrief']>[0][] = [];
  const verifyIgnoredPathsRequests: Parameters<AttemptArtifactPort['verifyIgnoredPaths']>[0][] = [];
  const port: AttemptArtifactPort = {
    async verifyIgnoredPaths(request) {
      verifyIgnoredPathsRequests.push(request);
      return { outcome: 'ignored', checkedPaths: request.candidatePaths };
    },
    async placeFrozenBrief(request) {
      placedRequests.push(request);
      placedManifestJsons.push(request.manifestJson);
      return {
        outcome: 'placed',
        prosePath: '.lane/brief.md',
        manifestPath: '.lane/brief-manifest.json',
      };
    },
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
  return { port, placedManifestJsons, placedRequests, verifyIgnoredPathsRequests };
}

describe('PrepareBriefPackageUseCase acceptance spec (S2a)', () => {
  it('rejects a request without an acceptance spec', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(validRequest({ acceptanceSpec: undefined }));

    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'acceptanceSpec is required: commitRequired, diffCheck and at least one command',
    });
  });

  it('rejects an acceptance spec with a shell-string command', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(
      validRequest({
        acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn build'] }] },
      }),
    );

    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'AcceptanceSpec command 1 looks like a shell string; give each argument its own argv entry',
      reasonClass: 'acceptance-spec-shell',
    });
  });

  it('rejects a package without allowed path prefixes', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(validRequest({ allowedPathPrefixes: [] }));

    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'allowedPathPrefixes is required: the acceptance spec diff check refuses every changed path outside them',
    });
  });

  it('freezes the acceptance spec into the placed manifest', async () => {
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: captured.port,
    });

    const result = await useCase.prepareBriefPackage(validRequest());
    expect(result.outcome).toBe('prepared');
    expect(captured.placedManifestJsons).toHaveLength(1);
    const manifest = JSON.parse(captured.placedManifestJsons[0]) as { acceptanceSpec?: unknown };
    expect(manifest.acceptanceSpec).toEqual({
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['corepack', 'yarn', 'build'] }],
    });
  });

  it('forwards the recorded host to ignored-path verification and the frozen brief placement (KF-8)', async () => {
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: captured.port,
    });
    const recordedHost = {
      kind: 'opencode' as const,
      hostName: 'lane-ssh',
      remotePort: 41002,
      host: 'lane-ssh',
      agent: null,
      model: null,
      variant: null,
    };
    const result = await useCase.prepareBriefPackage(validRequest({ recordedHost }));
    expect(result.outcome).toBe('prepared');
    expect(captured.verifyIgnoredPathsRequests).toHaveLength(1);
    expect(captured.verifyIgnoredPathsRequests[0].recordedHost).toEqual(recordedHost);
    expect(captured.placedRequests).toHaveLength(1);
    expect(captured.placedRequests[0].recordedHost).toEqual(recordedHost);

    // A request without a recorded host verifies and places without one (manual prepare).
    const manual = makeCapturingArtifactPort();
    const manualUseCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: manual.port,
    });
    await manualUseCase.prepareBriefPackage(validRequest());
    expect(manual.verifyIgnoredPathsRequests).toHaveLength(1);
    expect(manual.verifyIgnoredPathsRequests[0].recordedHost).toBeUndefined();
    expect(manual.placedRequests).toHaveLength(1);
    expect(manual.placedRequests[0].recordedHost).toBeUndefined();
  });

  it('covers the acceptance spec in the brief digest', async () => {
    const useCase = makeUseCase();
    const first = await useCase.prepareBriefPackage(validRequest());
    const second = await useCase.prepareBriefPackage(
      validRequest({
        acceptanceSpec: {
          commitRequired: true,
          diffCheck: true,
          commands: [{ argv: ['corepack', 'yarn', 'build:prod'] }],
        },
      }),
    );

    expect(first.outcome).toBe('prepared');
    expect(second.outcome).toBe('prepared');
    if (first.outcome === 'prepared' && second.outcome === 'prepared') {
      expect(first.prepared.briefDigest).not.toBe(second.prepared.briefDigest);
    }
  });

  it('does not call authorBrief on any acceptance-spec rejection', async () => {
    const authorBrief = vi.fn(async () => {
      return {
        outcome: 'authored' as const,
        brief: {
          proseMarkdown: '# Frozen brief prose',
          provenance: 'orchestrator' as const,
        },
      };
    });
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: { authorBrief },
      artifactPort: makeArtifactPort(),
      worktreePath: '/wt',
    });

    await useCase.prepareBriefPackage(validRequest({ acceptanceSpec: undefined }));
    await useCase.prepareBriefPackage(
      validRequest({
        acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn build'] }] },
      }),
    );
    await useCase.prepareBriefPackage(validRequest({ allowedPathPrefixes: [] }));

    expect(authorBrief).not.toHaveBeenCalled();
  });
});

describe('PrepareBriefPackageUseCase rejection reason class', () => {
  it('rejects a shell argv with reasonClass acceptance-spec-shell', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(
      validRequest({
        acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['bash', 'run.sh'] }] },
      }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'AcceptanceSpec command 1 must not run a shell',
      reasonClass: 'acceptance-spec-shell',
    });
  });

  it('carries no reasonClass for a non-shell rejection', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(
      validRequest({
        acceptanceSpec: {
          commitRequired: true,
          diffCheck: true,
          commands: [
            {
              argv: ['yarn', 'test'],
              coverage: { reader: 'jest' as GateCoverageReader, unitKind: 'tests', minUnits: 1 },
            },
          ],
        },
      }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'AcceptanceSpec command 1 names an unknown coverage reader',
    });
    expect(result).not.toHaveProperty('reasonClass');
  });

  it('keeps reasonClass on a preview rejection while redacting a path-bearing reason', async () => {
    const useCase = makeUseCase();
    const result = await useCase.previewBriefPackage(
      validRequest({
        ownedPaths: ['shell'],
        acceptanceSpec: {
          commitRequired: true,
          diffCheck: true,
          commands: [{ argv: ['yarn build'] }],
        },
      }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'the brief request was refused: a supplied path or path prefix is invalid or unavailable',
      reasonClass: 'acceptance-spec-shell',
    });
  });
});

function makeProseCapturingArtifactPort(): { port: AttemptArtifactPort; placedProseMarkdowns: string[] } {
  const placedProseMarkdowns: string[] = [];
  const port: AttemptArtifactPort = {
    async verifyIgnoredPaths(request) {
      return { outcome: 'ignored', checkedPaths: request.candidatePaths };
    },
    async placeFrozenBrief(request) {
      placedProseMarkdowns.push(request.proseMarkdown);
      return {
        outcome: 'placed',
        prosePath: '.lane/brief.md',
        manifestPath: '.lane/brief-manifest.json',
      };
    },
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
  return { port, placedProseMarkdowns };
}

describe('PrepareBriefPackageUseCase acceptance checks (KF-13a)', () => {
  const TWO_COMMANDS = {
    commitRequired: true,
    diffCheck: true,
    commands: [{ argv: ['corepack', 'yarn', 'build'] }, { argv: ['corepack', 'yarn', 'test'] }],
  } as const;
  const CHECK_COUNT_REASON = 'acceptanceChecks must name one check per acceptanceSpec command, in order';

  it('rejects a 3-check / 2-command brief with the fixed reason', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(
      validRequest({ acceptanceChecks: ['build', 'test', 'lint'], acceptanceSpec: TWO_COMMANDS }),
    );

    expect(result).toEqual({ outcome: 'rejected', reason: CHECK_COUNT_REASON });
  });

  it('rejects acceptance checks that are not a non-empty string array', async () => {
    const useCase = makeUseCase();
    const duplicate = await useCase.prepareBriefPackage(
      validRequest({ acceptanceChecks: ['same', 'same'], acceptanceSpec: TWO_COMMANDS }),
    );
    expect(duplicate).toEqual({ outcome: 'rejected', reason: 'acceptanceChecks must be distinct names' });
    for (const acceptanceChecks of ['build', 7, ['build', ''], ['build', '  ']]) {
      const result = await useCase.prepareBriefPackage(
        validRequest({ acceptanceChecks: acceptanceChecks as unknown as string[] }),
      );
      expect(result).toEqual({ outcome: 'rejected', reason: CHECK_COUNT_REASON });
    }
  });

  it('accepts a 2-check / 2-command brief', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(
      validRequest({ acceptanceChecks: ['build', 'test'], acceptanceSpec: TWO_COMMANDS }),
    );

    expect(result.outcome).toBe('prepared');
  });

  it('accepts absent or empty acceptance checks', async () => {
    const useCase = makeUseCase();
    const absent = await useCase.prepareBriefPackage(validRequest({ acceptanceChecks: undefined }));
    const empty = await useCase.prepareBriefPackage(validRequest({ acceptanceChecks: [] }));

    expect(absent.outcome).toBe('prepared');
    expect(empty.outcome).toBe('prepared');
  });
});

describe('PrepareBriefPackageUseCase proseMarkdown (KF-6)', () => {
  it('skips authoring and places the supplied prose when proseMarkdown is present', async () => {
    const authorBrief = vi.fn(async () => {
      return {
        outcome: 'authored' as const,
        brief: {
          proseMarkdown: '# Frozen brief prose',
          provenance: 'orchestrator' as const,
        },
      };
    });
    const captured = makeProseCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: { authorBrief },
      artifactPort: captured.port,
      worktreePath: '/wt',
    });

    const prose = '# Fix round 1 handover';
    const result = await useCase.prepareBriefPackage(validRequest({ proseMarkdown: prose }));
    expect(result.outcome).toBe('prepared');
    if (result.outcome === 'prepared') {
      expect(result.prepared.prosePath).toBe('.lane/brief.md');
    }
    expect(captured.placedProseMarkdowns).toEqual([prose]);
    expect(authorBrief).not.toHaveBeenCalled();
  });

  it('covers the supplied prose in the brief digest', async () => {
    const useCase = makeUseCase();
    const first = await useCase.prepareBriefPackage(validRequest({ proseMarkdown: '# Fix round 1' }));
    const second = await useCase.prepareBriefPackage(validRequest({ proseMarkdown: '# Fix round 2' }));

    expect(first.outcome).toBe('prepared');
    expect(second.outcome).toBe('prepared');
    if (first.outcome === 'prepared' && second.outcome === 'prepared') {
      expect(first.prepared.briefDigest).not.toBe(second.prepared.briefDigest);
    }
  });

  it('rejects an empty proseMarkdown', async () => {
    const useCase = makeUseCase();

    for (const proseMarkdown of ['', '   ', 0, null, true]) {
      const result = await useCase.prepareBriefPackage(
        validRequest({ proseMarkdown: proseMarkdown as unknown as string }),
      );
      expect(result).toEqual({ outcome: 'rejected', reason: 'proseMarkdown must be a non-empty string' });
    }
  });

  it('rejects a secret-shaped proseMarkdown', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(
      validRequest({ proseMarkdown: 'ghp_' + 'A'.repeat(20) }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'proseMarkdown contains a secret-shaped value and was refused',
    });
  });

  it('rejects a proseMarkdown over 64 KiB', async () => {
    const useCase = makeUseCase();
    const result = await useCase.prepareBriefPackage(
      validRequest({ proseMarkdown: 'x'.repeat(64 * 1024 + 1) }),
    );
    expect(result).toEqual({ outcome: 'rejected', reason: 'proseMarkdown must be at most 64 KiB' });
  });
});

describe('PrepareBriefPackageUseCase runner agent (KF-7)', () => {
  const agentSeatPlan = {
    version: 1 as const,
    'first-pass': [{ id: 'fp-1', model: 'implementer-model', tool: 'opencode', agent: 'lane' }],
    fix: [{ id: 'fx-1', model: 'implementer-model', tool: 'opencode' }],
    review: [],
  };

  it('accepts and freezes an assignment whose agent matches its first-pass seat', async () => {
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: captured.port,
    });

    const result = await useCase.prepareBriefPackage(
      validRequest({
        seatPlan: agentSeatPlan,
        modelAssignment: {
          ...validRequest().modelAssignment,
          agent: 'lane',
        },
      }),
    );
    expect(result.outcome).toBe('prepared');
    expect(captured.placedManifestJsons).toHaveLength(1);
    const manifest = JSON.parse(captured.placedManifestJsons[0]) as { modelAssignment?: unknown };
    expect(manifest.modelAssignment).toMatchObject({ agent: 'lane' });
  });

  it('rejects an invalid model assignment agent', async () => {
    const useCase = makeUseCase();

    for (const agent of ['', '   ', 'a'.repeat(65), 'lane-glm!', '-lane', 5]) {
      const result = await useCase.prepareBriefPackage(
        validRequest({
          modelAssignment: { ...validRequest().modelAssignment, agent: agent as unknown as string },
        }),
      );
      expect(result).toEqual({
        outcome: 'rejected',
        reason:
          'Model assignment agent must be a non-empty string of at most 64 characters matching [A-Za-z0-9][A-Za-z0-9._-]*',
      });
    }
  });
});

describe('PrepareBriefPackageUseCase CO28b schemaVersion 2 and frozen inputs', () => {
  const PROSE = '# CO28b frozen prose';
  const seatPlan = {
    version: 1 as const,
    'first-pass': [{ id: 'fp-1', model: 'implementer-model', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'implementer-model', tool: 'opencode' }],
    review: [],
  };
  const prNotes = { hardToUndo: 'undo-a', assumptions: 'assume-b', challengeThis: 'challenge-c' };

  it('prepares a schemaVersion 2 manifest that round-trips through readBriefPackageManifest', async () => {
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: captured.port,
      worktreePath: '/wt',
    });

    const result = await useCase.prepareBriefPackage(
      validRequest({ proseMarkdown: PROSE, seatPlan, prNotes }),
    );
    expect(result.outcome).toBe('prepared');
    if (result.outcome !== 'prepared') return;

    expect(captured.placedManifestJsons).toHaveLength(1);
    const manifestRaw = captured.placedManifestJsons[0];
    expect(JSON.parse(manifestRaw)).toMatchObject({ schemaVersion: 2 });
    expect(simpleDeterministicHexDigest(PROSE + '\n' + manifestRaw)).toBe(result.prepared.briefDigest);

    const read = readBriefPackageManifest(
      {
        manifestRaw,
        prose: PROSE,
        expectedBriefDigest: result.prepared.briefDigest,
        attemptId: result.prepared.attemptId,
        prosePath: result.prepared.prosePath,
        manifestPath: result.prepared.manifestPath,
        baseCommit: 'abc123',
        policyRevision: 'policy-7',
        independentReviewer: 'reviewer-model',
        ownedPaths: ['packages/app-a/**'],
      },
      { computeDigest: simpleDeterministicHexDigest },
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.schemaVersion).toBe(2);
    expect(read.explicitSchemaVersion).toBe(true);
    const pkg = read.value;
    expect(pkg.getBriefDigest()).toBe(result.prepared.briefDigest);
    expect(pkg.getLimits()!.getStepLimit()).toBe(40);
    expect(pkg.getLimits()!.getTimeLimitSeconds()).toBe(3600);
    expect(pkg.getLimits()!.getResourceBounds()).toEqual({ cpu: '2' });
    expect(pkg.getSelectedContextVersions()).toEqual([{ knowledgeEntryId: 'ke-1', version: 'v1' }]);
    expect(pkg.getOwnerDecisionReferences()).toEqual(['decision-1']);
    expect(pkg.getSeatPlan()).not.toBeNull();
    expect(pkg.getPrNotes()).toEqual(prNotes);
  });

  it('rejects null, non-object, sparse array, and throwing-getter requests without throwing', async () => {
    const useCase = makeUseCase();
    const plainObjectReason = { outcome: 'rejected', reason: 'Brief request must be a plain object' };

    expect(await useCase.prepareBriefPackage(null as unknown as PrepareBriefPackageUseCaseRequest)).toEqual(plainObjectReason);
    expect(await useCase.prepareBriefPackage('text' as unknown as PrepareBriefPackageUseCaseRequest)).toEqual(plainObjectReason);
    expect(await useCase.prepareBriefPackage(42 as unknown as PrepareBriefPackageUseCaseRequest)).toEqual(plainObjectReason);
    expect(await useCase.prepareBriefPackage([] as unknown as PrepareBriefPackageUseCaseRequest)).toEqual(plainObjectReason);
    expect(await useCase.previewBriefPackage(null as unknown as PrepareBriefPackageUseCaseRequest)).toEqual(plainObjectReason);

    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'workOrderId', { enumerable: true, get() { throw new Error('boom'); } });
    const hostileResult = await useCase.prepareBriefPackage(hostile as unknown as PrepareBriefPackageUseCaseRequest);
    expect(hostileResult).toEqual({ outcome: 'rejected', reason: 'Brief request could not be read safely' });
  });

  it('refuses invalid frozen inputs before invoking placeFrozenBrief', async () => {
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: captured.port,
      worktreePath: '/wt',
    });

    const badBounds = await useCase.prepareBriefPackage(validRequest({ resourceBounds: 'cpu' as unknown as Record<string, string> }));
    expect(badBounds).toEqual({ outcome: 'rejected', reason: 'resourceBounds must be an object of string values' });

    const tooManyBounds: Record<string, string> = {};
    for (let index = 0; index < 33; index += 1) {
      tooManyBounds['k' + index] = 'v';
    }
    const countResult = await useCase.prepareBriefPackage(validRequest({ resourceBounds: tooManyBounds }));
    expect(countResult).toEqual({ outcome: 'rejected', reason: 'resourceBounds must hold at most 32 entries' });

    const badStepLimit = await useCase.prepareBriefPackage(validRequest({ stepLimit: 100_001 }));
    expect(badStepLimit).toEqual({ outcome: 'rejected', reason: 'stepLimit must be a whole number between 1 and 100000' });

    const tooManyDecisions = Array.from({ length: 129 }, (_, index) => 'd' + index);
    const decisionsResult = await useCase.prepareBriefPackage(
      validRequest({ ownerDecisionReferences: tooManyDecisions }),
    );
    expect(decisionsResult).toEqual({ outcome: 'rejected', reason: 'ownerDecisionReferences must hold at most 128 entries' });

    const sparseResult = await useCase.prepareBriefPackage(
      validRequest({ ownerDecisionReferences: new Array(2) as unknown as string[] }),
    );
    expect(sparseResult).toEqual({ outcome: 'rejected', reason: 'ownerDecisionReferences must be a dense array of strings' });

    expect(captured.placedRequests).toHaveLength(0);
    expect(captured.verifyIgnoredPathsRequests).toHaveLength(0);
  });

  it('refuses secret-shaped resourceBounds and ownerDecisionReferences without echoing values or paths', async () => {
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: captured.port,
      worktreePath: '/wt',
    });

    const awsToken = ['AK', 'IA', '1'.repeat(16)].join('');
    const githubToken = ['github', 'pat', 'A'.repeat(24)].join('_');

    const boundsResult = await useCase.prepareBriefPackage(
      validRequest({ resourceBounds: { cpu: awsToken } }),
    );
    expect(boundsResult).toEqual({
      outcome: 'rejected',
      reason: 'resourceBounds contains a secret-shaped value and was refused',
    });

    const decisionsResult = await useCase.prepareBriefPackage(
      validRequest({ ownerDecisionReferences: [githubToken] }),
    );
    expect(decisionsResult).toEqual({
      outcome: 'rejected',
      reason: 'ownerDecisionReferences contains a secret-shaped value and was refused',
    });

    expect(captured.placedRequests).toHaveLength(0);
    if (boundsResult.outcome === 'rejected') expect(boundsResult.reason).not.toContain(awsToken);
    if (decisionsResult.outcome === 'rejected') expect(decisionsResult.reason).not.toContain(githubToken);
    expect(JSON.stringify(boundsResult)).not.toContain('/wt');
  });

  it('refuses NUL-bearing owner decision references before any outbound call', async () => {
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: makeBriefAuthoring(),
      artifactPort: captured.port,
      worktreePath: '/wt',
    });

    const nulRef = 'decision' + String.fromCharCode(0) + '-1';
    const result = await useCase.prepareBriefPackage(
      validRequest({ ownerDecisionReferences: [nulRef] }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason:
        'ownerDecisionReferences entries must be non-empty strings of at most 256 characters',
    });
    expect(captured.placedRequests).toHaveLength(0);
    expect(captured.verifyIgnoredPathsRequests).toHaveLength(0);
  });

  it('builds from the validated snapshot when the caller mutates the request during the awaited authoring call', async () => {
    const captured = makeCapturingArtifactPort();
    const request = validRequest({ ownerDecisionReferences: ['decision-1'] });
    const nulRef = 'decision' + String.fromCharCode(0) + '-evil';
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: {
        async authorBrief() {
          // The request passed preflight; now the caller changes it mid-flight.
          (request.ownerDecisionReferences as string[]).push(nulRef);
          (request.ownedPaths as string[]).push('outside/**');
          (request as { baseCommit: string }).baseCommit = 'mutated-base';
          return { outcome: 'authored', brief: { proseMarkdown: '# Frozen brief prose', provenance: 'orchestrator' } };
        },
      },
      artifactPort: captured.port,
      worktreePath: '/wt',
    });

    const result = await useCase.prepareBriefPackage(request);

    expect(result.outcome).toBe('prepared');
    expect(captured.placedRequests).toHaveLength(1);
    const manifestJson = captured.placedRequests[0]?.manifestJson ?? '';
    expect(manifestJson).not.toContain(String.fromCharCode(0));
    expect(manifestJson).not.toContain('\\u0000');
    expect(manifestJson).not.toContain('mutated-base');
    expect(manifestJson).not.toContain('outside/**');
    const manifest = JSON.parse(manifestJson) as {
      ownerDecisionReferences: string[];
      ownedPaths: string[];
      baseCommit: string;
    };
    expect(manifest.ownerDecisionReferences).toEqual(['decision-1']);
    expect(manifest.ownedPaths).toEqual(['packages/app-a/**']);
    expect(manifest.baseCommit).toBe('abc123');
  });

  describe('CB6: brief caps and rejection categories', () => {
    // Both caps are UTF-8 byte caps, and the handover cap keeps a 4096-byte
    // margin below the placement cap, so a byte-measured handover can never
    // grow past the placement limit between the two checks. Constant pins:
    // no runtime cost beyond two integer comparisons.
    it('pins MAX_HANDOVER_BRIEF_BYTES at exactly 4096 bytes below PROSE_MARKDOWN_MAX_BYTES', () => {
      expect(MAX_HANDOVER_BRIEF_BYTES).toBe(60 * 1024);
      expect(PROSE_MARKDOWN_MAX_BYTES).toBe(64 * 1024);
      expect(PROSE_MARKDOWN_MAX_BYTES - MAX_HANDOVER_BRIEF_BYTES).toBe(4096);
      expect(MAX_HANDOVER_BRIEF_BYTES).toBeLessThan(PROSE_MARKDOWN_MAX_BYTES);
    });

    // Each lookup is one exact-equality switch over a closed vocabulary: O(1)
    // regardless of input, never a scan of free text, and it never throws —
    // a throwing getter or a lying Proxy reads as the generic token because
    // `switch` compares with strict equality without touching any property.
    it('maps every known proseMarkdown refusal reason to its closed detail token', () => {
      expect(prepareBriefRejectionDetail('proseMarkdown must be at most 64 KiB')).toBe(
        'prepare-brief-rejected-too-large',
      );
      expect(prepareBriefRejectionDetail('proseMarkdown contains a secret-shaped value and was refused')).toBe(
        'prepare-brief-rejected-secret-shaped',
      );
      expect(prepareBriefRejectionDetail('proseMarkdown must be a non-empty string')).toBe(
        'prepare-brief-rejected-invalid',
      );
    });

    it('falls back to the generic token for every hostile or unknown reason without throwing', () => {
      // A getter that throws: `switch` never reads it, so the call returns.
      const hostile = {
        get toStringSource(): string {
          throw new Error('getter');
        },
        [Symbol.toPrimitive]() {
          throw new Error('toPrimitive');
        },
      };
      const lyingProxy = new Proxy(
        {},
        {
          get() {
            throw new Error('trap');
          },
          getOwnPropertyDescriptor() {
            throw new Error('trap');
          },
          ownKeys() {
            throw new Error('trap');
          },
        },
      );
      const hostileReasons: unknown[] = [
        'an unknown reason string',
        '',
        'prepare-refused',
        null,
        undefined,
        7,
        {},
        hostile,
        lyingProxy,
      ];
      for (const reason of hostileReasons) {
        expect(prepareBriefRejectionDetail(reason)).toBe('prepare-brief-rejected');
      }
    });

    it('maps the real use-case rejections to their categories without any outbound call', async () => {
      const captured = makeCapturingArtifactPort();
      const useCase = new PrepareBriefPackageUseCase({
        briefAuthoring: makeBriefAuthoring(),
        artifactPort: captured.port,
        worktreePath: '/wt',
      });

      // Too large: one byte past the 64 KiB prose cap.
      const tooLarge = await useCase.prepareBriefPackage(
        validRequest({ proseMarkdown: 'x'.repeat(PROSE_MARKDOWN_MAX_BYTES + 1) }),
      );
      expect(tooLarge).toEqual({
        outcome: 'rejected',
        reason: 'proseMarkdown must be at most 64 KiB',
      });
      expect(prepareBriefRejectionDetail(
        tooLarge.outcome === 'rejected' ? tooLarge.reason : undefined,
      )).toBe('prepare-brief-rejected-too-large');

      // Invalid: an empty prose.
      const empty = await useCase.prepareBriefPackage(validRequest({ proseMarkdown: '   ' }));
      expect(empty).toEqual({
        outcome: 'rejected',
        reason: 'proseMarkdown must be a non-empty string',
      });
      expect(prepareBriefRejectionDetail(
        empty.outcome === 'rejected' ? empty.reason : undefined,
      )).toBe('prepare-brief-rejected-invalid');

      // Secret-shaped: the use case refuses before any placement.
      const secretShaped = await useCase.prepareBriefPackage(
        validRequest({ proseMarkdown: `prefix ${['AK', 'IA', '1'.repeat(16)].join('')}` }),
      );
      expect(secretShaped).toEqual({
        outcome: 'rejected',
        reason: 'proseMarkdown contains a secret-shaped value and was refused',
      });
      expect(prepareBriefRejectionDetail(
        secretShaped.outcome === 'rejected' ? secretShaped.reason : undefined,
      )).toBe('prepare-brief-rejected-secret-shaped');

      // A rejection that is none of the three maps to the generic token —
      // this is the exact composition review-fix journals through
      // `prepareBriefRejectionDetail(briefResult.reason)`.
      const other = await useCase.prepareBriefPackage(validRequest({ baseCommit: '' }));
      if (other.outcome === 'rejected') {
        expect(prepareBriefRejectionDetail(other.reason)).toBe('prepare-brief-rejected');
      } else {
        throw new Error('expected a rejection for an empty baseCommit');
      }

      // No rejection above ever reached the artifact port.
      expect(captured.placedRequests).toHaveLength(0);
      expect(captured.verifyIgnoredPathsRequests).toHaveLength(0);
    });
  });
});

describe('PrepareBriefPackageUseCase fanOut and parts (FANOUT-4)', () => {
  const PROSE = '# Frozen brief prose';
  const MODE_REASON = 'fanOut must be one of off, best-of-n, auto-split';
  const PARTS_DISALLOWED_REASON = 'fanOut parts are only valid when fanOut is auto-split';
  const VALID_PARTS = [
    { id: 'part-a', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
    { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: ['part-a'] },
  ] as const;

  function makeFanOutUseCase() {
    const captured = makeCapturingArtifactPort();
    const authorBrief = vi.fn(async () => ({
      outcome: 'authored' as const,
      brief: {
        proseMarkdown: PROSE,
        provenance: 'orchestrator' as const,
      },
    }));
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: { authorBrief },
      artifactPort: captured.port,
      worktreePath: '/wt',
    });
    return { captured, authorBrief, useCase };
  }

  function manifestRecord(raw: string): Record<string, unknown> {
    return JSON.parse(raw) as Record<string, unknown>;
  }

  function expectManifestReadable(raw: string, digest: string, attemptId: string): void {
    const read = readBriefPackageManifest(
      {
        manifestRaw: raw,
        prose: PROSE,
        expectedBriefDigest: digest,
        attemptId,
        prosePath: '.lane/brief.md',
        manifestPath: '.lane/brief-manifest.json',
        baseCommit: 'abc123',
        policyRevision: 'policy-7',
        independentReviewer: 'reviewer-model',
        ownedPaths: ['packages/app-a/**'],
      },
      { computeDigest: simpleDeterministicHexDigest },
    );
    expect(read.ok).toBe(true);
  }

  async function expectRejectedEverywhere(
    request: PrepareBriefPackageUseCaseRequest,
    reason: string,
  ): Promise<void> {
    const { captured, authorBrief, useCase } = makeFanOutUseCase();
    const prepared = await useCase.prepareBriefPackage(request);
    const previewed = await useCase.previewBriefPackage(request);
    const staticCheck = validateStaticBriefRequest(request);

    expect(prepared).toEqual({ outcome: 'rejected', reason });
    expect(previewed).toEqual({ outcome: 'rejected', reason });
    expect(staticCheck).toEqual({ ok: false, reason });
    expect(authorBrief).not.toHaveBeenCalled();
    expect(captured.verifyIgnoredPathsRequests).toHaveLength(0);
    expect(captured.placedRequests).toHaveLength(0);
  }

  it('omitted fanOut preserves existing manifest, digest, and preview behaviour', async () => {
    const { captured, useCase } = makeFanOutUseCase();
    const prepared = await useCase.prepareBriefPackage(validRequest());
    expect(prepared.outcome).toBe('prepared');
    if (prepared.outcome !== 'prepared') return;

    expect(captured.placedManifestJsons).toHaveLength(1);
    const manifestRaw = captured.placedManifestJsons[0];
    const manifest = manifestRecord(manifestRaw);
    expect(manifest).not.toHaveProperty('fanOut');
    expect(manifest).not.toHaveProperty('parts');
    expect(prepared.prepared.briefDigest).toBe(
      simpleDeterministicHexDigest(PROSE + '\n' + manifestRaw),
    );
    expectManifestReadable(manifestRaw, prepared.prepared.briefDigest, prepared.prepared.attemptId);

    const previewed = await useCase.previewBriefPackage(validRequest());
    expect(previewed.outcome).toBe('previewed');
    if (previewed.outcome === 'previewed') {
      expect(previewed.preview.briefDigest).toBe(prepared.prepared.briefDigest);
    }
  });

  it('freezes fanOut best-of-n and off into the manifest and covers them in the digest', async () => {
    const omitted = makeFanOutUseCase();
    const omittedResult = await omitted.useCase.prepareBriefPackage(validRequest());
    expect(omittedResult.outcome).toBe('prepared');
    if (omittedResult.outcome !== 'prepared') return;
    const omittedDigest = omittedResult.prepared.briefDigest;

    const digests = new Set<string>([omittedDigest]);
    for (const fanOut of ['off', 'best-of-n'] as const) {
      const captured = makeFanOutUseCase();
      const result = await captured.useCase.prepareBriefPackage(validRequest({ fanOut }));
      expect(result.outcome).toBe('prepared');
      if (result.outcome !== 'prepared') return;

      expect(captured.captured.placedManifestJsons).toHaveLength(1);
      const manifestRaw = captured.captured.placedManifestJsons[0];
      const manifest = manifestRecord(manifestRaw);
      expect(manifest.fanOut).toBe(fanOut);
      expect(manifest).not.toHaveProperty('parts');
      expect(result.prepared.briefDigest).toBe(
        simpleDeterministicHexDigest(PROSE + '\n' + manifestRaw),
      );
      digests.add(result.prepared.briefDigest);
      expectManifestReadable(manifestRaw, result.prepared.briefDigest, result.prepared.attemptId);

      const previewed = await captured.useCase.previewBriefPackage(validRequest({ fanOut }));
      expect(previewed.outcome).toBe('previewed');
      if (previewed.outcome === 'previewed') {
        expect(previewed.preview.briefDigest).toBe(result.prepared.briefDigest);
      }
    }
    expect(digests.size).toBe(3);
  });

  it('freezes auto-split fanOut and parts into the manifest and covers them in the digest', async () => {
    const captured = makeFanOutUseCase();
    const result = await captured.useCase.prepareBriefPackage(
      validRequest({ fanOut: 'auto-split', parts: VALID_PARTS }),
    );
    expect(result.outcome).toBe('prepared');
    if (result.outcome !== 'prepared') return;

    expect(captured.captured.placedManifestJsons).toHaveLength(1);
    const manifestRaw = captured.captured.placedManifestJsons[0];
    const manifest = manifestRecord(manifestRaw);
    expect(manifest.fanOut).toBe('auto-split');
    expect(manifest.parts).toEqual(VALID_PARTS);
    expect(result.prepared.briefDigest).toBe(
      simpleDeterministicHexDigest(PROSE + '\n' + manifestRaw),
    );
    expectManifestReadable(manifestRaw, result.prepared.briefDigest, result.prepared.attemptId);

    const previewed = await captured.useCase.previewBriefPackage(
      validRequest({ fanOut: 'auto-split', parts: VALID_PARTS }),
    );
    expect(previewed.outcome).toBe('previewed');
    if (previewed.outcome === 'previewed') {
      expect(previewed.preview.briefDigest).toBe(result.prepared.briefDigest);
    }

    const omitted = makeFanOutUseCase();
    const omittedResult = await omitted.useCase.prepareBriefPackage(validRequest());
    expect(omittedResult.outcome).toBe('prepared');
    if (omittedResult.outcome === 'prepared') {
      expect(omittedResult.prepared.briefDigest).not.toBe(result.prepared.briefDigest);
    }
  });

  it('refuses auto-split with absent, null, or empty parts as split-unspecified without calling authorBrief', async () => {
    for (const parts of [undefined, null, []]) {
      await expectRejectedEverywhere(
        validRequest({
          fanOut: 'auto-split',
          parts: parts as PrepareBriefPackageUseCaseRequest['parts'],
        }),
        'split-unspecified',
      );
    }
  });

  it('refuses invalid fanOut values and parts outside auto-split', async () => {
    for (const fanOut of [null, 123, true, [], {}, 'parallel', '']) {
      await expectRejectedEverywhere(
        validRequest({ fanOut: fanOut as PrepareBriefPackageUseCaseRequest['fanOut'] }),
        MODE_REASON,
      );
    }

    for (const fanOut of [undefined, 'off', 'best-of-n'] as const) {
      await expectRejectedEverywhere(
        validRequest({ fanOut, parts: VALID_PARTS }),
        PARTS_DISALLOWED_REASON,
      );
    }
  });

  it('propagates planAutoSplit refusals split-invalid, split-overlap, split-incomplete, and split-cycle on prepare, preview, and static check', async () => {
    const cases: readonly {
      readonly reason: string;
      readonly ownedPaths?: readonly string[];
      readonly parts: PrepareBriefPackageUseCaseRequest['parts'];
    }[] = [
      {
        reason: 'split-invalid',
        parts: [
          { id: 'same', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
          { id: 'same', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
        ],
      },
      {
        reason: 'split-invalid',
        parts: [
          { id: 'part-a', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
          { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
          { id: 'part-c', ownedPaths: ['packages/app-a/docs'], landsAfter: [] },
          { id: 'part-d', ownedPaths: ['packages/app-a/examples'], landsAfter: [] },
        ],
      },
      {
        reason: 'split-invalid',
        parts: [
          { id: 'part-a', ownedPaths: [], landsAfter: [] },
          { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
        ],
      },
      {
        reason: 'split-invalid',
        parts: [
          { id: 'part-a', ownedPaths: ['packages/app-b/src'], landsAfter: [] },
          { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
        ],
      },
      {
        reason: 'split-overlap',
        parts: [
          { id: 'part-a', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
          { id: 'part-b', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
        ],
      },
      {
        reason: 'split-incomplete',
        ownedPaths: ['packages/app-a/**', 'packages/app-b/**'],
        parts: [
          { id: 'part-a', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
          { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
        ],
      },
      {
        reason: 'split-cycle',
        parts: [
          { id: 'part-a', ownedPaths: ['packages/app-a/src'], landsAfter: ['part-b'] },
          { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: ['part-a'] },
        ],
      },
      {
        reason: 'split-cycle',
        parts: [
          { id: 'part-a', ownedPaths: ['packages/app-a/src'], landsAfter: ['missing-part'] },
          { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
        ],
      },
    ];

    for (const testCase of cases) {
      await expectRejectedEverywhere(
        validRequest({
          fanOut: 'auto-split',
          ...(testCase.ownedPaths === undefined ? {} : { ownedPaths: testCase.ownedPaths }),
          parts: testCase.parts,
        }),
        testCase.reason,
      );
    }
  });

  it('refuses sparse arrays, lying length, hostile getters, Proxy traps, prototype-polluting keys, NUL, secret-shaped, and oversized fanOut inputs without throwing', async () => {
    const getterPart: Record<string, unknown> = {
      id: 'part-a',
      ownedPaths: ['packages/app-a/src'],
      landsAfter: [],
    };
    Object.defineProperty(getterPart, 'id', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });

    const prototypePart: Record<string, unknown> = {
      id: 'part-a',
      ownedPaths: ['packages/app-a/src'],
      landsAfter: [],
      constructor: 'polluting',
    };

    const lyingLength = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'length') {
          return { value: 1, writable: true, enumerable: false, configurable: false };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });

    const throwingParts = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor() {
        throw new Error('hostile proxy');
      },
    });

    const accessorRequest = validRequest();
    Object.defineProperty(accessorRequest, 'fanOut', {
      enumerable: true,
      get() {
        throw new Error('hostile fanOut');
      },
    });

    const throwingRequest = new Proxy(validRequest(), {
      getPrototypeOf() {
        throw new Error('hostile prototype');
      },
    });

    const tooManyParts = Array.from({ length: 17 }, (_, index) => ({
      id: `part-${index}`,
      ownedPaths: [`packages/app-a/part-${index}`],
      landsAfter: [],
    }));
    const tooManyEntries = [
      {
        id: 'part-a',
        ownedPaths: Array.from({ length: 257 }, () => 'packages/app-a/src'),
        landsAfter: [],
      },
      { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
    ];
    const tooLong = [
      {
        id: 'x'.repeat(257),
        ownedPaths: ['packages/app-a/src'],
        landsAfter: [],
      },
      { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
    ];
    const nul = [
      {
        id: 'part-a',
        ownedPaths: ['packages/app-a/' + String.fromCharCode(0)],
        landsAfter: [],
      },
      { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
    ];
    const secret = [
      {
        id: ['AK', 'IA', '1'.repeat(16)].join(''),
        ownedPaths: ['packages/app-a/src'],
        landsAfter: [],
      },
      { id: 'part-b', ownedPaths: ['packages/app-a/test'], landsAfter: [] },
    ];

    const hostileRequests: PrepareBriefPackageUseCaseRequest[] = [
      validRequest({ fanOut: 'auto-split', parts: new Array(2) as never }),
      validRequest({ fanOut: 'auto-split', parts: lyingLength as never }),
      validRequest({ fanOut: 'auto-split', parts: throwingParts as never }),
      validRequest({ fanOut: 'auto-split', parts: [getterPart] as never }),
      validRequest({ fanOut: 'auto-split', parts: [prototypePart] as never }),
      validRequest({ fanOut: 'auto-split', parts: [Object.create({ inherited: true })] as never }),
      validRequest({ fanOut: 'auto-split', parts: tooManyParts as never }),
      validRequest({ fanOut: 'auto-split', parts: tooManyEntries as never }),
      validRequest({ fanOut: 'auto-split', parts: tooLong as never }),
      validRequest({ fanOut: 'auto-split', parts: nul as never }),
      validRequest({ fanOut: 'auto-split', parts: secret as never }),
      accessorRequest,
      throwingRequest,
    ];

    const allowedReasons = new Set([
      'split-invalid',
      MODE_REASON,
      'Brief request could not be read safely',
    ]);
    const { captured, authorBrief, useCase } = makeFanOutUseCase();
    for (const request of hostileRequests) {
      const prepared = await useCase.prepareBriefPackage(request);
      const previewed = await useCase.previewBriefPackage(request);
      const staticCheck = validateStaticBriefRequest(request);

      expect(prepared.outcome).toBe('rejected');
      expect(previewed.outcome).toBe('rejected');
      expect(staticCheck.ok).toBe(false);
      if (prepared.outcome === 'rejected') {
        expect(allowedReasons.has(prepared.reason)).toBe(true);
      }
      if (previewed.outcome === 'rejected') {
        expect(allowedReasons.has(previewed.reason)).toBe(true);
      }
      if (!staticCheck.ok) {
        expect(allowedReasons.has(staticCheck.reason)).toBe(true);
      }
    }
    expect(authorBrief).not.toHaveBeenCalled();
    expect(captured.verifyIgnoredPathsRequests).toHaveLength(0);
    expect(captured.placedRequests).toHaveLength(0);

    const accessorStatic = validateStaticBriefRequest(accessorRequest);
    expect(accessorStatic).toEqual({ ok: false, reason: MODE_REASON });
    const throwingPrepared = await useCase.prepareBriefPackage(throwingRequest);
    expect(throwingPrepared).toEqual({
      outcome: 'rejected',
      reason: 'Brief request could not be read safely',
    });
  });

  it('reports an unreadable parts as split-invalid even when fanOut is present, and an unreadable fanOut as the mode refusal', () => {
    const partsAccessor = validRequest({ fanOut: 'auto-split' });
    Object.defineProperty(partsAccessor, 'parts', {
      enumerable: true,
      get() {
        throw new Error('hostile parts');
      },
    });
    expect(validateStaticBriefRequest(partsAccessor)).toEqual({ ok: false, reason: 'split-invalid' });

    const fanOutAccessor = validRequest({ parts: VALID_PARTS as never });
    Object.defineProperty(fanOutAccessor, 'fanOut', {
      enumerable: true,
      get() {
        throw new Error('hostile fanOut');
      },
    });
    expect(validateStaticBriefRequest(fanOutAccessor)).toEqual({ ok: false, reason: MODE_REASON });
  });

  it('preserves frozen fanOut and parts when the caller mutates the request during authorBrief', async () => {
    const originalParts = VALID_PARTS.map((part) => ({
      ...part,
      ownedPaths: [...part.ownedPaths],
      landsAfter: [...part.landsAfter],
    }));
    const request = validRequest({ fanOut: 'auto-split', parts: originalParts });
    const captured = makeCapturingArtifactPort();
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: {
        async authorBrief() {
          const mutableParts = request.parts as unknown as Array<{
            id: string;
            ownedPaths: string[];
          }>;
          mutableParts[0].id = 'mutated-part';
          mutableParts[0].ownedPaths.push('packages/app-a/mutated');
          return {
            outcome: 'authored' as const,
            brief: { proseMarkdown: PROSE, provenance: 'orchestrator' as const },
          };
        },
      },
      artifactPort: captured.port,
      worktreePath: '/wt',
    });

    const result = await useCase.prepareBriefPackage(request);
    expect(result.outcome).toBe('prepared');
    if (result.outcome !== 'prepared') return;

    expect(captured.placedManifestJsons).toHaveLength(1);
    const manifestRaw = captured.placedManifestJsons[0];
    const manifest = manifestRecord(manifestRaw);
    expect(manifest.fanOut).toBe('auto-split');
    expect(manifest.parts).toEqual(VALID_PARTS);
    expect(manifestRaw).not.toContain('mutated-part');
    expect(manifestRaw).not.toContain('packages/app-a/mutated');
    expect(result.prepared.briefDigest).toBe(
      simpleDeterministicHexDigest(PROSE + '\n' + manifestRaw),
    );
  });
});
