/**
 * The salvage-resume groundwork: the start-incomplete ledger's
 * `journal-unknown` reason code, and the `seatRole` option that lets a
 * fix-round brief match the seat plan's fix seats instead of its
 * first-pass seats. Every other caller keeps the first-pass behaviour.
 */

import { describe, expect, it } from 'vitest';

import { readStartIncompleteFact } from '../../../domain/start-incomplete-fact.js';
import {
  validateStaticBriefRequest,
  type PrepareBriefPackageUseCaseRequest,
} from '../PrepareBriefPackageUseCase.use-case.js';

const FIRST_PASS_SEAT = {
  id: 'fp-1',
  model: 'openrouter/minimax/minimax-m3.1-flash',
  tool: 'opencode',
};
const FIX_SEAT = {
  id: 'fx-1',
  model: 'opencode-go/glm-5.3',
  tool: 'opencode',
};
const REVIEW_SEAT = {
  id: 'rv-1',
  model: 'openrouter/openai/gpt-6-luna',
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [FIRST_PASS_SEAT],
  fix: [FIX_SEAT],
  review: [REVIEW_SEAT],
};

const ASSIGNMENT = {
  model: FIRST_PASS_SEAT.model,
  variant: 'default',
  fallbackModel: 'opencode-go/hy4-flash',
  seatTool: 'opencode' as const,
};

function briefRequest(
  overrides: Partial<PrepareBriefPackageUseCaseRequest> = {},
): PrepareBriefPackageUseCaseRequest {
  return {
    workOrderId: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    policyRevision: 'policy-7',
    modelAssignment: ASSIGNMENT,
    independentReviewer: REVIEW_SEAT.model,
    ownedPaths: ['packages/app-a/**'],
    permissions: ['filesystem:worktree'],
    acceptanceChecks: ['yarn test'],
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['corepack', 'yarn', 'build'] }],
    },
    allowedPathPrefixes: ['packages/app-a'],
    stepLimit: 40,
    timeLimitSeconds: 3600,
    resourceBounds: { cpu: '2' },
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
    seatPlan: SEAT_PLAN,
    ...overrides,
  };
}

describe('the start-incomplete reason codes', () => {
  it('accepts journal-unknown as a StartIncompleteReasonCode', () => {
    const fact = {
      attemptId: 'attempt-example-1',
      runId: 'run-01JB0000000000000000000000',
      step: 'attempt',
      reasonCode: 'journal-unknown',
      recordedAtIso: '2026-11-10T03:06:47.000Z',
    };

    expect(readStartIncompleteFact(fact)).toEqual({ ok: true, fact });
    expect(readStartIncompleteFact({ ...fact, reasonCode: 'journal-unknown-typo' })).toEqual({
      ok: false,
      code: 'invalid',
    });
  });
});

describe('the brief seat role', () => {
  it('matches fix seats when seatRole is fix and refuses a first-pass-only seat', () => {
    const fixSeat = briefRequest({
      seatRole: 'fix',
      modelAssignment: { ...ASSIGNMENT, model: FIX_SEAT.model },
    });
    expect(validateStaticBriefRequest(fixSeat)).toEqual({ ok: true });

    const firstPassSeat = briefRequest({
      seatRole: 'fix',
      modelAssignment: { ...ASSIGNMENT, model: FIRST_PASS_SEAT.model },
    });
    const refused = validateStaticBriefRequest(firstPassSeat);
    expect(refused.ok).toBe(false);
    if (refused.ok === false) {
      expect(refused.reason).toContain('fix seat');
      expect(refused.reason).not.toBe('Model assignment must match a first-pass seat of the seat plan');
    }
  });

  it('defaults seatRole to first-pass and refuses a fix-only seat when omitted', () => {
    const omitted = briefRequest({ modelAssignment: { ...ASSIGNMENT, model: FIRST_PASS_SEAT.model } });
    expect(validateStaticBriefRequest(omitted)).toEqual({ ok: true });

    const explicit = briefRequest({
      seatRole: 'first-pass',
      modelAssignment: { ...ASSIGNMENT, model: FIRST_PASS_SEAT.model },
    });
    expect(validateStaticBriefRequest(explicit)).toEqual({ ok: true });

    const fixOnly = briefRequest({ modelAssignment: { ...ASSIGNMENT, model: FIX_SEAT.model } });
    const refused = validateStaticBriefRequest(fixOnly);
    expect(refused.ok).toBe(false);
    if (refused.ok === false) {
      expect(refused.reason).toBe('Model assignment must match a first-pass seat of the seat plan');
    }
  });

  it('refuses an unknown seatRole at runtime', () => {
    const unknownRole = briefRequest({
      seatRole: 'fixx' as PrepareBriefPackageUseCaseRequest['seatRole'],
    });
    const refused = validateStaticBriefRequest(unknownRole);
    expect(refused.ok).toBe(false);
    if (refused.ok === false) {
      expect(refused.reason).toContain('seatRole');
    }
  });

  it('refuses seatRole fix combined with firstPassSeat auto', () => {
    const incompatible = briefRequest({
      seatRole: 'fix',
      firstPassSeat: 'auto',
      modelAssignment: { ...ASSIGNMENT, model: '' },
    });
    const refused = validateStaticBriefRequest(incompatible);
    expect(refused.ok).toBe(false);
    if (refused.ok === false) {
      expect(refused.reason).toContain('seatRole');
    }
  });
});
