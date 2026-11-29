/**
 * Unit tests for SR4a2: `ReadSeatCatalogUseCase` — the read-only answer of
 * the installation's seat catalogue, the plan it builds, the unhealthy seat
 * ids and the defaulted seats policy. The port is an in-memory fake; nothing
 * writes anywhere.
 */

import { describe, expect, it } from 'vitest';

import type { SeatCatalogPort, SeatCatalogRead } from '../../ports/out/SeatCatalogPort.out-port.js';
import type { SeatPlanFromCatalogResult } from '../../../domain/seat-selection.js';
import { PREVIEW_SEAT_REVIEW_KINDS } from '../../ports/in/PreviewSeatSelectionPort.in-port.js';
import { ReadSeatCatalogUseCase as ReadSeatCatalogUseCaseClass } from '../ReadSeatCatalogUseCase.use-case.js';
import {
  PreviewSeatSelectionUseCase,
  ReadSeatCatalogUseCase,
} from '../../../index.js';

const CATALOG = {
  seats: [
    { id: 'fp-1', tool: 'opencode', model: 'impl-a', health: 'healthy' },
    { id: 'fp-2', tool: 'opencode', model: 'impl-b', health: 'unhealthy' },
    { id: 'rv-1', tool: 'review-cli', model: 'review-x', health: 'healthy' },
  ],
  chains: {
    implementer: [{ seatId: 'fp-1' }, { seatId: 'fp-2' }],
    reviewer: [{ seatId: 'rv-1' }],
  },
};

const PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'impl-a', tool: 'opencode' },
    { id: 'fp-2', model: 'impl-b', tool: 'opencode' },
  ],
  fix: [
    { id: 'fp-1', model: 'impl-a', tool: 'opencode' },
    { id: 'fp-2', model: 'impl-b', tool: 'opencode' },
  ],
  review: [{ id: 'rv-1', model: 'review-x', tool: 'review-cli' }],
};

function catalogPortFixture(overrides: {
  catalogAnswer?: () => SeatCatalogRead;
  planAnswer?: () => SeatPlanFromCatalogResult;
} = {}): SeatCatalogPort {
  return {
    readSeatCatalog:
      overrides.catalogAnswer ??
      (() => ({ outcome: 'ok', catalog: CATALOG }) as SeatCatalogRead),
    readSeatPlan:
      overrides.planAnswer ?? (() => ({ plan: PLAN }) as SeatPlanFromCatalogResult),
  };
}

describe('ReadSeatCatalogUseCase', () => {
  it('is exported from the package root with its port and the preview pair', () => {
    // The ports are types: the compile-time check is the import itself. The
    // use cases and the port's kind list are values the package exports.
    expect(ReadSeatCatalogUseCase).toBeDefined();
    expect(PreviewSeatSelectionUseCase).toBeDefined();
    expect(PREVIEW_SEAT_REVIEW_KINDS).toEqual(['brief-check', 'code-review', 'pre-merge']);
    expect(ReadSeatCatalogUseCaseClass).toBe(ReadSeatCatalogUseCase);
  });

  it('answers the catalogue, the built plan, the unhealthy ids and the defaulted policy', async () => {
    const useCase = new ReadSeatCatalogUseCaseClass({ seatCatalog: catalogPortFixture() });
    await expect(useCase.execute()).resolves.toEqual({
      outcome: 'ok',
      catalog: CATALOG,
      plan: PLAN,
      unhealthySeatIds: ['fp-2'],
      policy: { rotate: [], cooldownMinutes: 60, observationCooldownMinutes: 0 },
    });
  });

  it('defaults absent and invalid policy fields field by field', async () => {
    const useCase = new ReadSeatCatalogUseCaseClass({
      seatCatalog: catalogPortFixture(),
      seatsPolicy: {
        rotate: ['first-pass', 'not-a-role', 'review'],
        cooldownMinutes: -5,
        observationCooldownMinutes: 2000,
      },
    });
    const result = await useCase.execute();
    expect(result.outcome === 'ok' && result.policy).toEqual({
      rotate: ['first-pass', 'review'],
      cooldownMinutes: 60,
      observationCooldownMinutes: 0,
    });
  });

  it('accepts a plain object request exactly like an undefined one', async () => {
    const useCase = new ReadSeatCatalogUseCaseClass({ seatCatalog: catalogPortFixture() });
    await expect(useCase.execute({})).resolves.toMatchObject({ outcome: 'ok' });
  });

  it.each([
    ['null', null],
    ['a string', 'catalog'],
    ['a number', 7],
    ['an array', []],
  ])('a %s request is the unknown invalid-request answer, never a throw', async (_name, input) => {
    const useCase = new ReadSeatCatalogUseCaseClass({ seatCatalog: catalogPortFixture() });
    await expect(useCase.execute(input)).resolves.toEqual({
      outcome: 'unknown',
      reason: 'invalid-request',
    });
  });

  it('an absent catalogue reads absent with the port reason', async () => {
    const useCase = new ReadSeatCatalogUseCaseClass({
      seatCatalog: catalogPortFixture({
        catalogAnswer: () => ({ outcome: 'absent', reason: 'the installation declares no seat catalogue' }),
      }),
    });
    await expect(useCase.execute()).resolves.toEqual({
      outcome: 'absent',
      reason: 'the installation declares no seat catalogue',
    });
  });

  it('an unknown catalogue and an unbuildable plan read unknown, never an empty plan', async () => {
    const unknown = new ReadSeatCatalogUseCaseClass({
      seatCatalog: catalogPortFixture({
        catalogAnswer: () => ({ outcome: 'unknown', reason: 'unreadable' }),
      }),
    });
    await expect(unknown.execute()).resolves.toEqual({ outcome: 'unknown', reason: 'unreadable' });

    const unbuildable = new ReadSeatCatalogUseCaseClass({
      seatCatalog: catalogPortFixture({
        planAnswer: () => ({ reason: 'The installation has no implementer chain to build a seat plan from' }),
      }),
    });
    await expect(unbuildable.execute()).resolves.toEqual({
      outcome: 'unknown',
      reason: 'The installation has no implementer chain to build a seat plan from',
    });
  });

  it('a throwing catalogue read reads unknown, never a throw', async () => {
    const useCase = new ReadSeatCatalogUseCaseClass({
      seatCatalog: catalogPortFixture({
        catalogAnswer: () => {
          throw new Error('unreadable');
        },
      }),
    });
    await expect(useCase.execute()).resolves.toEqual({ outcome: 'unknown', reason: 'seat-catalog-unreadable' });
  });

  it('reads nothing but the catalogue port and writes nothing', async () => {
    let planReads = 0;
    const useCase = new ReadSeatCatalogUseCaseClass({
      seatCatalog: catalogPortFixture({
        planAnswer: () => {
          planReads += 1;
          return { plan: PLAN };
        },
      }),
    });
    await useCase.execute();
    expect(planReads).toBe(1);
  });
});
