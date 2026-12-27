import { describe, expect, it } from 'vitest';

import { readSeatTemplates } from '../seat-templates.js';

/*
 * Every refusal in this suite is a typed `{ ok: false, errors }` result;
 * `readSeatTemplates` never throws. That covers each hostile-input choice:
 * bounded bytes (over 16 templates or 32 steps per chain), schema validation
 * (unparsable text, missing field, null, wrong type), exact keys (unknown key),
 * reserved keys (__proto__, constructor, prototype), and an array-like object
 * where an array is declared.
 */

const KNOWN = new Set(['impl-a', 'impl-b', 'rev-a', 'rev-b', 'fix-a']);

function step(seatId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { seatId, ...extra };
}

function chains(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    implementer: [step('impl-a')],
    reviewer: [step('rev-a')],
    ...overrides,
  };
}

function template(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, chains: chains(), ...overrides };
}

describe('readSeatTemplates (valid inputs)', () => {
  it('reads a template with seat states and limits', () => {
    const input = [
      {
        name: 'standard',
        chains: {
          implementer: [
            { seatId: 'impl-a', state: 'active', priority: 1, weight: 60 },
            { seatId: 'impl-b', state: 'trial', priority: 2, weight: 25 },
          ],
          reviewer: [
            { seatId: 'rev-a', state: 'inactive', reason: 'on leave', until: '2027-01-15T09:00:00Z' },
            { seatId: 'rev-b' },
          ],
          fix: [{ seatId: 'fix-a', state: 'inactive', reason: 'paused' }],
        },
        limits: { reviewFixRounds: { tier1: 1, tier2: 2 }, maxActiveRuns: 12 },
      },
      {
        name: 'fallback-template',
        chains: {
          implementer: [{ seatId: 'impl-b' }],
          reviewer: [{ seatId: 'rev-b' }],
        },
        limits: { maxActiveRuns: 64 },
      },
    ];
    const result = readSeatTemplates(input, KNOWN);
    expect(result).toEqual({ ok: true, templates: input });
    if (result.ok) {
      expect(result.templates.map((entry) => entry.name)).toEqual(['standard', 'fallback-template']);
      expect(result.templates[0]?.chains.fix).toEqual([
        { seatId: 'fix-a', state: 'inactive', reason: 'paused' },
      ]);
    }
  });

  it('accepts name, limit and seat state boundary values', () => {
    const longestName = `a${'b'.repeat(31)}`;
    const result = readSeatTemplates([
      template('a', {
        limits: { reviewFixRounds: { tier1: 1, tier2: 2 }, maxActiveRuns: 1 },
      }),
      template(longestName, {
        chains: {
          implementer: [step('impl-a', { state: 'active', priority: 0, weight: 1 })],
          reviewer: [step('rev-a', { state: 'trial', priority: 1000, weight: 100 })],
        },
        limits: { reviewFixRounds: {}, maxActiveRuns: 64 },
      }),
    ], KNOWN);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.templates[1]?.name).toBe(longestName);
    }
  });
});

describe('readSeatTemplates (refusals)', () => {
  it('refuses a step naming an unknown seat', () => {
    const result = readSeatTemplates([
      template('standard', {
        chains: {
          implementer: [step('missing-seat')],
          reviewer: [step('rev-a')],
        },
      }),
    ], KNOWN);
    expect(result).toEqual({
      ok: false,
      errors: ['seatTemplates[0].chains.implementer[0].seatId: unknown seat'],
    });
    expect(readSeatTemplates([template('standard')], KNOWN).ok).toBe(true);
  });

  it('refuses duplicate names and limits outside bounds', () => {
    expect(readSeatTemplates([template('same'), template('same')], KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates[1].name: must be unique'],
    });
    const badLimits: Array<[Record<string, unknown>, string]> = [
      [{ reviewFixRounds: { tier1: 0 } }, 'seatTemplates[0].limits.reviewFixRounds.tier1: out-of-bounds'],
      [{ reviewFixRounds: { tier1: 3 } }, 'seatTemplates[0].limits.reviewFixRounds.tier1: out-of-bounds'],
      [{ reviewFixRounds: { tier2: 0 } }, 'seatTemplates[0].limits.reviewFixRounds.tier2: out-of-bounds'],
      [{ reviewFixRounds: { tier2: 3 } }, 'seatTemplates[0].limits.reviewFixRounds.tier2: out-of-bounds'],
      [{ maxActiveRuns: 0 }, 'seatTemplates[0].limits.maxActiveRuns: out-of-bounds'],
      [{ maxActiveRuns: 65 }, 'seatTemplates[0].limits.maxActiveRuns: out-of-bounds'],
    ];
    for (const [limits, error] of badLimits) {
      expect(readSeatTemplates([template('standard', { limits })], KNOWN)).toEqual({
        ok: false,
        errors: [error],
      });
    }
  });

  it('refuses unknown, reserved and array-like input', () => {
    const reservedProto = JSON.parse(
      '{"name":"standard","chains":{"implementer":[{"seatId":"impl-a"}],"reviewer":[{"seatId":"rev-a"}]},"__proto__":{}}',
    );
    expect(reservedProto).not.toBeNull();
    const cases: Array<[unknown, string]> = [
      [[template('standard', { extra: true })], 'seatTemplates[0]: unknown-key'],
      [
        [template('standard', {
          chains: { implementer: [step('impl-a')], reviewer: [step('rev-a')], extra: [] },
        })],
        'seatTemplates[0].chains: unknown-key',
      ],
      [
        [template('standard', {
          chains: {
            implementer: [step('impl-a', { extra: 1 })],
            reviewer: [step('rev-a')],
          },
        })],
        'seatTemplates[0].chains.implementer[0]: unknown-key',
      ],
      [
        [template('standard', { limits: { maxActiveRuns: 1, extra: 2 } })],
        'seatTemplates[0].limits: unknown-key',
      ],
      [[reservedProto], 'seatTemplates[0]: reserved-key'],
      [
        [template('standard', {
          chains: {
            implementer: [step('impl-a', { constructor: 'x' })],
            reviewer: [step('rev-a')],
          },
        })],
        'seatTemplates[0].chains.implementer[0]: reserved-key',
      ],
      [
        [template('standard', {
          chains: {
            implementer: [step('impl-a')],
            reviewer: [step('rev-a', { prototype: 'x' })],
          },
        })],
        'seatTemplates[0].chains.reviewer[0]: reserved-key',
      ],
      [{ 0: template('standard'), length: 1 }, 'seatTemplates: wrong-type'],
      [
        [template('standard', {
          chains: { implementer: { 0: step('impl-a'), length: 1 }, reviewer: [step('rev-a')] },
        })],
        'seatTemplates[0].chains.implementer: wrong-type',
      ],
      [
        [template('standard', {
          chains: {
            implementer: [step('impl-a')],
            reviewer: [step('rev-a')],
            fix: { 0: step('fix-a'), length: 1 },
          },
        })],
        'seatTemplates[0].chains.fix: wrong-type',
      ],
    ];
    for (const [input, error] of cases) {
      expect(() => readSeatTemplates(input, KNOWN)).not.toThrow();
      expect(readSeatTemplates(input, KNOWN)).toEqual({ ok: false, errors: [error] });
    }
  });

  it('refuses more templates or steps than the bound', () => {
    const seventeenTemplates = Array.from({ length: 17 }, (_, index) => template(`t${index}`));
    expect(readSeatTemplates(seventeenTemplates, KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates: out-of-bounds'],
    });
    const thirtyThreeSteps = Array.from({ length: 33 }, () => step('impl-a'));
    expect(readSeatTemplates([
      template('standard', {
        chains: { implementer: thirtyThreeSteps, reviewer: [step('rev-a')] },
      }),
    ], KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates[0].chains.implementer: out-of-bounds'],
    });

    const sixteenTemplates = Array.from({ length: 16 }, (_, index) => template(`t${index}`));
    const thirtyTwoSteps = Array.from({ length: 32 }, () => step('impl-a'));
    const atBound = readSeatTemplates([
      ...sixteenTemplates.slice(0, 15),
      template('t15', {
        chains: { implementer: thirtyTwoSteps, reviewer: [step('rev-a')] },
      }),
    ], KNOWN);
    expect(atBound.ok).toBe(true);
  });

  it('refuses text that does not parse, missing fields, null and wrong types', () => {
    const malformed: unknown[] = [
      '{not parsed',
      template('standard'),
      [null],
      [template('standard', { name: null })],
      [template('standard', { name: 7 })],
      [template('standard', { chains: null })],
      [template('standard', { chains: [] })],
      [template('standard', { chains: { implementer: [step('impl-a')] } })],
      [template('standard', { chains: { reviewer: [step('rev-a')] } })],
      [template('standard', {
        chains: { implementer: [null], reviewer: [step('rev-a')] },
      })],
      [template('standard', {
        chains: { implementer: ['impl-a'], reviewer: [step('rev-a')] },
      })],
      [template('standard', {
        chains: { implementer: [step('impl-a', { priority: '1' })], reviewer: [step('rev-a')] },
      })],
      [template('standard', {
        chains: { implementer: [step('impl-a', { state: 'paused' })], reviewer: [step('rev-a')] },
      })],
      [template('standard', { limits: null })],
      [template('standard', { limits: { reviewFixRounds: null } })],
      [template('standard', { limits: { reviewFixRounds: [] } })],
      [template('standard', { limits: { maxActiveRuns: '12' } })],
    ];
    for (const input of malformed) {
      const result = readSeatTemplates(input, KNOWN);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors.every((error) => typeof error === 'string')).toBe(true);
      }
    }
    expect(readSeatTemplates([template('Bad_Name')], KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates[0].name: pattern-mismatch'],
    });
  });

  it('refuses reason or until unless the state is inactive', () => {
    const withoutInactive = [
      template('standard', {
        chains: { implementer: [step('impl-a', { reason: 'why' })], reviewer: [step('rev-a')] },
      }),
      template('standard', {
        chains: {
          implementer: [step('impl-a', { state: 'active', reason: 'why' })],
          reviewer: [step('rev-a')],
        },
      }),
      template('standard', {
        chains: {
          implementer: [step('impl-a', { state: 'trial', until: '2027-01-15T09:00:00Z' })],
          reviewer: [step('rev-a')],
        },
      }),
    ];
    expect(readSeatTemplates([withoutInactive[0]], KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates[0].chains.implementer[0].reason: only allowed with state inactive'],
    });
    expect(readSeatTemplates([withoutInactive[1]], KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates[0].chains.implementer[0].reason: only allowed with state inactive'],
    });
    expect(readSeatTemplates([withoutInactive[2]], KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates[0].chains.implementer[0].until: only allowed with state inactive'],
    });
  });

  it('refuses empty chains and unusable inactive fields', () => {
    expect(readSeatTemplates([
      template('standard', { chains: { implementer: [], reviewer: [step('rev-a')] } }),
    ], KNOWN)).toEqual({
      ok: false,
      errors: ['seatTemplates[0].chains.implementer: must be a non-empty array'],
    });
    expect(readSeatTemplates([
      template('standard', {
        chains: { implementer: [step('impl-a')], reviewer: [], fix: [] },
      }),
    ], KNOWN)).toEqual({
      ok: false,
      errors: [
        'seatTemplates[0].chains.reviewer: must be a non-empty array',
        'seatTemplates[0].chains.fix: must be a non-empty array',
      ],
    });
    expect(readSeatTemplates([
      template('standard', {
        chains: {
          implementer: [step('impl-a', { state: 'inactive', reason: 'line\nbreak' })],
          reviewer: [step('rev-a', { state: 'inactive', until: 'tomorrow' })],
        },
      }),
    ], KNOWN)).toEqual({
      ok: false,
      errors: [
        'seatTemplates[0].chains.implementer[0].reason: must be a short plain text',
        'seatTemplates[0].chains.reviewer[0].until: must be an ISO date and time with a zone',
      ],
    });
  });
});
