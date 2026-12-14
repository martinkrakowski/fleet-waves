import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel, SeatModel } from '../types.js';
import {
  resolveFanOutPolicy,
  validateSeatPolicy,
  v1FamilyWarnings,
  underlyingModelFamily,
} from '../policy.js';
import { loadInstallation } from '../load.js';

function seat(overrides: Partial<SeatModel> & { id: string }): SeatModel {
  return {
    tool: 'opencode',
    model: 'example-provider/example-model',
    roles: ['implementer'],
    costClass: 'plan-quota',
    ...overrides,
  };
}

function installation(
  overrides: Partial<FleetInstallationModel> = {},
): FleetInstallationModel {
  return {
    schemaVersion: 2,
    hosts: Object.create(null),
    ...overrides,
  };
}

describe('underlyingModelFamily (installation copy)', () => {
  it('matches the shared rule across prefixes, variants and suffixes', () => {
    const sameFamily: readonly [string, string][] = [
      ['nvidia/z-ai/glm-5.3-flash', 'openrouter/z-ai/glm-5.3'],
      ['openrouter/z-ai/glm-5.3', 'z-ai/glm-5.3#none'],
      ['opencode/longcat-2.5-preview-free', 'longcat-2.5'],
      ['bare-model', 'bare-model'],
    ];
    for (const [left, right] of sameFamily) {
      expect(underlyingModelFamily(left)).toBe(underlyingModelFamily(right));
    }
    const distinct: readonly [string, string][] = [
      // Every Claude model shares the `claude` vendor-line family, so
      // sonnet vs opus is no longer a distinct pair (owner rule:
      // one family per vendor line); gemini, grok, gpt and glm stay
      // distinct.
      ['gemini-3.1-pro', 'grok-4.7'],
      ['gpt-6-luna', 'glm-5.3'],
      ['claude-opus-5-5', 'glm-5.3'],
    ];
    for (const [left, right] of distinct) {
      expect(underlyingModelFamily(left)).not.toBe(underlyingModelFamily(right));
    }
  });
});

describe('validateSeatPolicy', () => {
  it('accepts a policy-clean catalogue', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'impl', model: 'provider-a/glm-5.3', costClass: 'paid' }),
          seat({ id: 'reviewer', model: 'provider-b/grok-4.7', roles: ['reviewer'] }),
        ],
        chains: {
          implementer: [{ seatId: 'impl' }],
          reviewer: [{ seatId: 'reviewer' }],
        },
      }),
    );
    expect(errors).toEqual([]);
  });

  it('refuses a chain that references an unknown seat', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [seat({ id: 'impl' })],
        chains: { implementer: [{ seatId: 'impl' }, { seatId: 'missing' }] },
      }),
    );
    expect(errors).toContainEqual(
      'chains.implementer[1]: references unknown seat "missing"',
    );
  });

  it('refuses a seat whose model yields an empty model family', () => {
    for (const model of ['', '/', 'z-ai/', '#low']) {
      const errors = validateSeatPolicy(
        installation({
          seats: [seat({ id: 'impl', model })],
          chains: { implementer: [{ seatId: 'impl' }] },
        }),
      );
      expect(errors).toContainEqual(
        `seats.impl: model "${model}" yields an empty model family`,
      );
    }
  });

  it('applies the family rule to reviewer-role seats that are not chain members', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'impl', model: 'openrouter/z-ai/glm-5.3' }),
          seat({
            id: 'standalone-reviewer',
            model: 'z-ai/glm-5.3-flash',
            roles: ['reviewer'],
            costClass: 'paid',
          }),
        ],
        chains: { implementer: [{ seatId: 'impl' }] },
      }),
    );
    expect(errors).toContainEqual(
      'seats.standalone-reviewer: seat "standalone-reviewer" shares the implementer chain\'s model family (z-ai/glm-5.3-flash)',
    );
  });

  it('refuses a chain seat that does not hold the chain role', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'impl' }),
          seat({ id: 'wrong', roles: ['reviewer'] }),
        ],
        chains: { implementer: [{ seatId: 'impl' }, { seatId: 'wrong' }] },
      }),
    );
    expect(errors).toContainEqual(
      'chains.implementer[1]: seat "wrong" does not hold the role "implementer"',
    );
  });

  it('reports unknown chain seats at the file positions when file chains are given', () => {
    // The derived chains come from a useFreeSeats false installation, so
    // free-a is already dropped and ghost's reduced position is 0; the file
    // position is 1 and must be named exactly once.
    const errors = validateSeatPolicy(
      installation({
        seats: [seat({ id: 'free-a', model: 'a/m1', costClass: 'free' })],
        chains: { implementer: [{ seatId: 'ghost' }] },
        policy: { useFreeSeats: false },
      }),
      { implementer: [{ seatId: 'free-a' }, { seatId: 'ghost' }] },
    );
    expect(errors).toEqual(['chains.implementer[1]: references unknown seat "ghost"']);
  });

  it('reports chain role errors at the file positions when file chains are given', () => {
    // The reduced position of wrong is 0 (free-a was dropped); the file
    // position is 1 and must be the one the message names.
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'free-a', model: 'a/m1', costClass: 'free' }),
          seat({ id: 'wrong', model: 'b/m2', roles: ['reviewer'], costClass: 'paid' }),
        ],
        chains: { implementer: [{ seatId: 'wrong' }] },
        policy: { useFreeSeats: false },
      }),
      { implementer: [{ seatId: 'free-a' }, { seatId: 'wrong' }] },
    );
    expect(errors).toContainEqual(
      'chains.implementer[1]: seat "wrong" does not hold the role "implementer"',
    );
    expect(errors).not.toContainEqual(
      'chains.implementer[0]: seat "wrong" does not hold the role "implementer"',
    );
  });

  it('refuses a seat holding implementer and a reviewer role', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [seat({ id: 'both', roles: ['implementer', 'reviewer'] })],
        chains: { implementer: [{ seatId: 'both' }] },
      }),
    );
    expect(errors).toContainEqual(
      'seats.both: a seat must not hold implementer and a reviewer role',
    );
  });

  it('refuses a reviewer sharing the implementer family across providers and variants', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'impl', model: 'openrouter/z-ai/glm-5.3' }),
          seat({
            id: 'reviewer',
            model: 'nvidia/z-ai/glm-5.3-flash',
            roles: ['reviewer'],
            costClass: 'paid',
          }),
        ],
        chains: {
          implementer: [{ seatId: 'impl' }],
          reviewer: [{ seatId: 'reviewer' }],
        },
      }),
    );
    expect(errors).toContainEqual(
      expect.stringContaining('chains.reviewer: seat "reviewer" shares the implementer'),
    );
  });

  it('refuses a high-risk reviewer sharing any implementer-chain family', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'impl', model: 'a/glm-5.3' }),
          seat({ id: 'impl-fallback', model: 'b/grok-4.7' }),
          seat({
            id: 'hr-reviewer',
            model: 'c/grok-4.7-fast#high',
            roles: ['high-risk-reviewer'],
            costClass: 'paid',
          }),
        ],
        chains: {
          implementer: [{ seatId: 'impl' }, { seatId: 'impl-fallback' }],
          'high-risk-reviewer': [{ seatId: 'hr-reviewer' }],
        },
      }),
    );
    expect(errors).toContainEqual(
      expect.stringContaining('chains.high-risk-reviewer: seat "hr-reviewer"'),
    );
  });

  it('accepts a free seat beside a paid seat of the same role', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'free-impl', model: 'a/m1', costClass: 'free' }),
          seat({ id: 'paid-impl', model: 'b/m2', costClass: 'paid' }),
        ],
        chains: {
          implementer: [{ seatId: 'free-impl' }, { seatId: 'paid-impl' }],
        },
      }),
    );
    expect(errors).toEqual([]);
  });

  it('refuses a free seat that is the only seat of a role', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'free-impl', model: 'a/m1', costClass: 'free' }),
          seat({ id: 'reviewer', model: 'b/m2', roles: ['reviewer'] }),
        ],
        chains: {
          implementer: [{ seatId: 'free-impl' }],
          reviewer: [{ seatId: 'reviewer' }],
        },
      }),
    );
    expect(errors).toContainEqual(
      'chains.implementer: the free seat "free-impl" must not be the only seat of the role',
    );
  });

  it('refuses seats matching a forbidden route glob', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'impl', model: 'provider-a/model-a' }),
          seat({ id: 'blocked', model: 'provider-a/forbidden-model-x' }),
        ],
        chains: { implementer: [{ seatId: 'impl' }, { seatId: 'blocked' }] },
        policy: {
          forbiddenRoutes: [{ tool: 'opencode', modelPattern: 'provider-a/forbidden-*' }],
        },
      }),
    );
    expect(errors).toContainEqual(
      expect.stringContaining(
        'policy.forbiddenRoutes[0]: seat "blocked" matches the forbidden route',
      ),
    );
  });

  it('does not refuse seats of another tool or a non-matching model', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [
          seat({ id: 'impl', model: 'provider-a/model-a' }),
          seat({ id: 'other-tool', tool: 'agy', model: 'provider-a/forbidden-model-x' }),
        ],
        chains: { implementer: [{ seatId: 'impl' }, { seatId: 'other-tool' }] },
        policy: {
          forbiddenRoutes: [{ tool: 'opencode', modelPattern: 'provider-a/forbidden-*' }],
        },
      }),
    );
    expect(errors).toEqual([]);
  });

  it('refuses a non-positive per-lane cost ceiling', () => {
    for (const ceiling of [0, -1]) {
      const errors = validateSeatPolicy(
        installation({
          seats: [seat({ id: 'impl' })],
          chains: { implementer: [{ seatId: 'impl' }] },
          policy: { perLaneCostCeiling: ceiling },
        }),
      );
      expect(errors).toContainEqual('policy.perLaneCostCeiling: must be a positive number');
    }
    const positive = validateSeatPolicy(
      installation({
        seats: [seat({ id: 'impl' })],
        chains: { implementer: [{ seatId: 'impl' }] },
        policy: { perLaneCostCeiling: 1.5 },
      }),
    );
    expect(positive).toEqual([]);
  });
});

describe('loader policy enforcement', () => {
  let tempDir: string;

  const writeV2 = (value: unknown): string => {
    tempDir = mkdtempSync(join(tmpdir(), 'fleet-policy-'));
    const file = join(tempDir, 'fleet.json');
    writeFileSync(file, JSON.stringify(value));
    return file;
  };

  const cleanup = (): void => {
    rmSync(tempDir, { recursive: true, force: true });
  };

  it('refuses a hand-edited v2 file that violates the policy without any hook', () => {
    const file = writeV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: {
        host: {
          transport: 'local',
          worktreeRoot: '/tmp/wt',
          roles: ['orchestrator', 'lane-runner', 'verifier'],
          runner: { kind: 'opencode', port: 4166, maxLanes: 1 },
        },
      },
      seats: [
        seat({ id: 'impl', model: 'openrouter/z-ai/glm-5.3' }),
        seat({
          id: 'reviewer',
          model: 'z-ai/glm-5.3-flash',
          roles: ['reviewer'],
          costClass: 'paid',
        }),
      ],
      chains: {
        implementer: [{ seatId: 'impl' }],
        reviewer: [{ seatId: 'reviewer' }],
      },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors.join('\n')).toContain('shares the implementer');
      }
    } finally {
      cleanup();
    }
  });

  it('warns, but never refuses, a v1 reviewer sharing the implementer family', () => {
    const file = writeV2({
      schemaVersion: 1,
      runner: { agent: 'a', model: 'openrouter/z-ai/glm-5.3' },
      reviewer: { agent: 'b', model: 'nvidia/z-ai/glm-5.3-flash' },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('loaded');
      if (result.status === 'loaded') {
        expect(
          result.warnings.some((warning) =>
            warning.startsWith('policy: v1 reviewer shares the implementer model family'),
          ),
        ).toBe(true);
      }
      const reloaded = loadInstallation({ file, env: {} });
      if (reloaded.status !== 'invalid') {
        expect(v1FamilyWarnings(reloaded.model)).toHaveLength(1);
      }
    } finally {
      cleanup();
    }
  });

  const policyHosts = {
    host: {
      transport: 'local',
      worktreeRoot: '/tmp/wt',
      roles: ['orchestrator', 'lane-runner', 'verifier'],
      runner: { kind: 'opencode', port: 4166, maxLanes: 1 },
    },
  };

  it('with useFreeSeats false, drops free seats from chains and keeps paid ones', () => {
    const file = writeV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: policyHosts,
      seats: [
        seat({ id: 'free-impl', model: 'a/m1', costClass: 'free' }),
        seat({ id: 'paid-impl', model: 'b/m2', costClass: 'paid' }),
      ],
      chains: {
        implementer: [{ seatId: 'free-impl' }, { seatId: 'paid-impl' }],
      },
      policy: { useFreeSeats: false },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('loaded');
      if (result.status === 'loaded') {
        expect(result.model.chains?.implementer).toEqual([{ seatId: 'paid-impl' }]);
      }
    } finally {
      cleanup();
    }
  });

  it('with useFreeSeats false, refuses a role left without any seat', () => {
    const file = writeV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: policyHosts,
      seats: [seat({ id: 'free-impl', model: 'a/m1', costClass: 'free' })],
      chains: { implementer: [{ seatId: 'free-impl' }] },
      policy: { useFreeSeats: false },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toContainEqual(
          'chains.implementer: every seat is free and policy.useFreeSeats is false; add a paid or plan-quota seat',
        );
      }
    } finally {
      cleanup();
    }
  });

  it('with useFreeSeats false, does not report a role with no chain', () => {
    const file = writeV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: policyHosts,
      seats: [
        seat({ id: 'free-impl', model: 'a/m1', costClass: 'free' }),
        seat({
          id: 'paid-reviewer',
          model: 'b/m2',
          roles: ['reviewer'],
          costClass: 'paid',
        }),
      ],
      chains: { reviewer: [{ seatId: 'paid-reviewer' }] },
      policy: { useFreeSeats: false },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('loaded');
    } finally {
      cleanup();
    }
  });

  it('with useFreeSeats false, an unknown chain seat is refused at the file position', () => {
    // The parser refuses the unknown seat before the policy runs and names
    // the position itself: ghost sits at file position 1, while the reduced
    // chain (free-a dropped) would place it at 0.
    const file = writeV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: policyHosts,
      seats: [seat({ id: 'free-a', model: 'a/m1', costClass: 'free' })],
      chains: { implementer: [{ seatId: 'free-a' }, { seatId: 'ghost' }] },
      policy: { useFreeSeats: false },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toContainEqual('chains.implementer[1].seatId: unknown seat');
        expect(result.errors).not.toContainEqual('chains.implementer[0].seatId: unknown seat');
      }
    } finally {
      cleanup();
    }
  });

  it('with useFreeSeats false, chain role errors name the file position', () => {
    // free-a is dropped from the derived chain, so the reduced position of
    // wrong is 0; the reported position must be the file's 1.
    const file = writeV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: policyHosts,
      seats: [
        seat({ id: 'free-a', model: 'a/m1', costClass: 'free' }),
        seat({ id: 'wrong', model: 'b/m2', roles: ['reviewer'], costClass: 'paid' }),
      ],
      chains: { implementer: [{ seatId: 'free-a' }, { seatId: 'wrong' }] },
      policy: { useFreeSeats: false },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toContainEqual(
          'chains.implementer[1]: seat "wrong" does not hold the role "implementer"',
        );
        expect(result.errors).not.toContainEqual(
          'chains.implementer[0]: seat "wrong" does not hold the role "implementer"',
        );
      }
    } finally {
      cleanup();
    }
  });

  it('with useFreeSeats false, refuses seats that look free but are not declared free', () => {
    const cases: { seat: Partial<SeatModel> & { id: string }; expected: string }[] = [
      {
        seat: { id: 'impl', model: 'x/y:free', costClass: 'paid' },
        expected:
          'seats.impl: model "x/y:free" looks free but costClass is "paid"; declare it free or remove it',
      },
      {
        seat: { id: 'impl', model: 'x/y', variant: 'free', costClass: 'paid' },
        expected:
          'seats.impl: model "x/y" variant "free" looks free but costClass is "paid"; declare it free or remove it',
      },
      {
        seat: { id: 'impl', model: 'x/y', variant: 'FREE', costClass: 'plan-quota' },
        expected:
          'seats.impl: model "x/y" variant "FREE" looks free but costClass is "plan-quota"; declare it free or remove it',
      },
      {
        seat: { id: 'impl', model: 'x/y-free', costClass: 'paid' },
        expected:
          'seats.impl: model "x/y-free" looks free but costClass is "paid"; declare it free or remove it',
      },
      {
        seat: { id: 'impl', model: 'x/y', variant: 'turbo-free', costClass: 'paid' },
        expected:
          'seats.impl: model "x/y" variant "turbo-free" looks free but costClass is "paid"; declare it free or remove it',
      },
      {
        seat: { id: 'impl', model: 'x/y:FREE', costClass: 'paid' },
        expected:
          'seats.impl: model "x/y:FREE" looks free but costClass is "paid"; declare it free or remove it',
      },
      {
        seat: { id: 'impl', model: 'x/y-Free', costClass: 'plan-quota' },
        expected:
          'seats.impl: model "x/y-Free" looks free but costClass is "plan-quota"; declare it free or remove it',
      },
    ];
    for (const { seat: seatOverrides, expected } of cases) {
      const file = writeV2({
        schemaVersion: 2,
        forge: { mode: 'none' },
        hosts: policyHosts,
        seats: [seat(seatOverrides)],
        chains: { implementer: [{ seatId: 'impl' }] },
        policy: { useFreeSeats: false },
      });
      try {
        const result = loadInstallation({ file, env: {} });
        expect(result.status).toBe('invalid');
        if (result.status === 'invalid') {
          expect(result.errors).toContainEqual(expected);
        }
      } finally {
        cleanup();
      }
    }
  });

  it('with useFreeSeats false, an explicit empty chain is not reported as emptied', () => {
    // The parser refuses an empty chain outright, before the free-seat drop
    // could empty it; the emptied message never appears.
    const file = writeV2({
      schemaVersion: 2,
      forge: { mode: 'none' },
      hosts: policyHosts,
      seats: [seat({ id: 'paid-impl', model: 'b/m2', costClass: 'paid' })],
      chains: { implementer: [{ seatId: 'paid-impl' }], reviewer: [] },
      policy: { useFreeSeats: false },
    });
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toContainEqual('chains.reviewer: must be a non-empty array');
        expect(result.errors).not.toContainEqual(
          'chains.reviewer: every seat is free and policy.useFreeSeats is false; add a paid or plan-quota seat',
        );
      }
    } finally {
      cleanup();
    }
  });

  it('with useFreeSeats false, a dropped free implementer relaxes the reviewer family rule', () => {
    // free-impl (family m) shares a family with the reviewer rev; the flag
    // absent refuses that file. With the flag off the drop removes the
    // family from the implementer chain and the error disappears.
    const base = {
      schemaVersion: 2 as const,
      forge: { mode: 'none' as const },
      hosts: policyHosts,
      seats: [
        seat({ id: 'free-impl', model: 'a/m1', costClass: 'free' }),
        seat({ id: 'paid-impl', model: 'b/gpt2', costClass: 'paid' }),
        seat({ id: 'rev', model: 'c/m1', roles: ['reviewer'], costClass: 'paid' }),
      ],
      chains: {
        implementer: [{ seatId: 'free-impl' }, { seatId: 'paid-impl' }],
        reviewer: [{ seatId: 'rev' }],
      },
    };
    const familyError =
      'chains.reviewer: seat "rev" shares the implementer chain\'s model family (c/m1)';
    try {
      const absent = loadInstallation({ file: writeV2(base), env: {} });
      expect(absent.status).toBe('invalid');
      if (absent.status === 'invalid') {
        expect(absent.errors).toContainEqual(familyError);
      }
      cleanup();
      const off = loadInstallation({
        file: writeV2({ ...base, policy: { useFreeSeats: false } }),
        env: {},
      });
      expect(off.status).toBe('loaded');
      if (off.status === 'loaded') {
        expect(off.model.chains?.implementer).toEqual([{ seatId: 'paid-impl' }]);
      }
    } finally {
      cleanup();
    }
  });

  it('without the flag, a single free implementer seat still fails the only-seat rule', () => {
    const base = {
      schemaVersion: 2 as const,
      forge: { mode: 'none' as const },
      hosts: policyHosts,
      seats: [seat({ id: 'free-impl', model: 'a/m1', costClass: 'free' })],
      chains: { implementer: [{ seatId: 'free-impl' }] },
    };
    for (const policy of [undefined, { useFreeSeats: true }]) {
      const file = writeV2(policy === undefined ? base : { ...base, policy });
      try {
        const result = loadInstallation({ file, env: {} });
        expect(result.status).toBe('invalid');
        if (result.status === 'invalid') {
          expect(result.errors).toContainEqual(
            'chains.implementer: the free seat "free-impl" must not be the only seat of the role',
          );
        }
      } finally {
        cleanup();
      }
    }
  });

  it('with the flag absent or true, a free-looking paid seat produces no looks-free error', () => {
    const base = {
      schemaVersion: 2 as const,
      forge: { mode: 'none' as const },
      hosts: policyHosts,
      seats: [seat({ id: 'impl', model: 'x/y:free', costClass: 'paid' })],
      chains: { implementer: [{ seatId: 'impl' }] },
    };
    for (const policy of [undefined, { useFreeSeats: true }]) {
      const file = writeV2(policy === undefined ? base : { ...base, policy });
      try {
        const result = loadInstallation({ file, env: {} });
        expect(result.status).toBe('loaded');
      } finally {
        cleanup();
      }
    }
  });
});

describe('policy.providerBudgets (CL2)', () => {
  let tempDir: string;

  const writeV2 = (policy: unknown): string => {
    tempDir = mkdtempSync(join(tmpdir(), 'fleet-provider-budgets-'));
    const file = join(tempDir, 'fleet.json');
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        forge: { mode: 'none' },
        ...(policy === undefined ? {} : { policy }),
        hosts: {
          host: {
            transport: 'local',
            worktreeRoot: '/tmp/wt',
            roles: ['orchestrator', 'lane-runner', 'verifier'],
            runner: { kind: 'opencode', port: 4166, maxLanes: 1 },
          },
        },
        seats: [
          seat({ id: 'impl', model: 'openrouter/z-ai/glm-5.3' }),
          seat({
            id: 'reviewer',
            model: 'provider-b/grok-4.7',
            roles: ['reviewer'],
            costClass: 'paid',
          }),
        ],
        chains: {
          implementer: [{ seatId: 'impl' }],
          reviewer: [{ seatId: 'reviewer' }],
        },
      }),
    );
    return file;
  };

  const cleanup = (): void => {
    rmSync(tempDir, { recursive: true, force: true });
  };

  it('policy.providerBudgets refuses a duplicate provider and a non-positive cap', () => {
    for (const providerBudgets of [
      [
        { provider: 'openai', monthlyUsd: 10 },
        { provider: 'openai', monthlyUsd: 5 },
      ],
      [{ provider: 'openai', monthlyUsd: 0 }],
      [{ provider: 'openai', monthlyUsd: -5 }],
      [{ provider: 'openai', monthlyUsd: Number.NaN }],
      [{ provider: 'openai', monthlyUsd: Number.POSITIVE_INFINITY }],
      [{ provider: 'openai', monthlyUsd: '10' }],
      [{ provider: 'openai', monthlyUsd: 10, extra: 1 }],
      [{ provider: '', monthlyUsd: 10 }],
      [{ provider: 'openai/extra', monthlyUsd: 10 }],
      'not-an-array',
    ] as unknown[]) {
      const file = writeV2({ providerBudgets });
      try {
        const result = loadInstallation({ file, env: {} });
        expect(result.status).toBe('invalid');
        if (result.status === 'invalid') {
          const joined = result.errors.join('\n');
          expect(joined).toContain('policy.providerBudgets');
          // The refusal names the field and never echoes the value.
          expect(joined).not.toContain('openai');
          expect(joined).not.toContain('10');
        }
      } finally {
        cleanup();
      }
    }
    // A duplicate is named at its position by the policy re-validation too.
    const errors = validateSeatPolicy(
      installation({
        seats: [],
        policy: {
          providerBudgets: [
            { provider: 'openai', monthlyUsd: 10 },
            { provider: 'openai', monthlyUsd: 5 },
          ],
        },
      } as Partial<FleetInstallationModel>),
    );
    expect(errors.some((error) => error.includes('duplicate provider'))).toBe(true);
  });

  it('policy.providerBudgets absent means no cap', () => {
    const file = writeV2(undefined);
    try {
      const result = loadInstallation({ file, env: {} });
      expect(result.status).toBe('loaded');
      if (result.status === 'loaded') {
        expect(
          (result.model as unknown as { policy?: { providerBudgets?: unknown } }).policy
            ?.providerBudgets,
        ).toBeUndefined();
      }
    } finally {
      cleanup();
    }
  });

  it('policy.providerBudgets re-validation refuses a getter and a transparent proxy instead of reading no cap', () => {
    // A getter in the block's place: the descriptor is read, the getter is
    // never run, and the field is refused rather than treated as absent.
    let getterRan = false;
    const getterPolicy = {
      get providerBudgets() {
        getterRan = true;
        return [];
      },
    };
    const getterErrors = validateSeatPolicy(
      installation({ seats: [], policy: getterPolicy } as unknown as Partial<FleetInstallationModel>),
    );
    expect(getterRan).toBe(false);
    expect(getterErrors).toContain('policy.providerBudgets: must be an array');

    // A transparent Proxy over a valid array and a valid entry: neither passes.
    const proxyArray = new Proxy([{ provider: 'openai', monthlyUsd: 10 }], {});
    const proxyEntry = new Proxy({ provider: 'openai', monthlyUsd: 10 }, {});
    const proxyArrayErrors = validateSeatPolicy(
      installation({
        seats: [],
        policy: { providerBudgets: proxyArray },
      } as unknown as Partial<FleetInstallationModel>),
    );
    expect(proxyArrayErrors).toContain('policy.providerBudgets: must be an array');
    const proxyEntryErrors = validateSeatPolicy(
      installation({
        seats: [],
        policy: { providerBudgets: [proxyEntry] },
      } as unknown as Partial<FleetInstallationModel>),
    );
    expect(proxyEntryErrors).toContain('policy.providerBudgets[0]: must be an object');
  });
});

describe('policy.fanOut', () => {
  let tempDir: string;

  const writeV2 = (policy: unknown): string => {
    tempDir = mkdtempSync(join(tmpdir(), 'fleet-fan-out-'));
    const file = join(tempDir, 'fleet.json');
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        forge: { mode: 'none' },
        ...(policy === undefined ? {} : { policy }),
        hosts: {
          host: {
            transport: 'local',
            worktreeRoot: '/tmp/wt',
            roles: ['orchestrator', 'lane-runner', 'verifier'],
            runner: { kind: 'opencode', port: 4166, maxLanes: 1 },
          },
        },
        seats: [
          seat({ id: 'impl', model: 'openrouter/z-ai/glm-5.3' }),
          seat({
            id: 'reviewer',
            model: 'provider-b/grok-4.7',
            roles: ['reviewer'],
            costClass: 'paid',
          }),
        ],
        chains: {
          implementer: [{ seatId: 'impl' }],
          reviewer: [{ seatId: 'reviewer' }],
        },
      }),
    );
    return file;
  };

  const cleanup = (): void => {
    rmSync(tempDir, { recursive: true, force: true });
  };

  const loadPolicy = (
    policy: unknown,
  ): { status: string; errors: readonly string[]; policySection: unknown } => {
    const file = writeV2(policy);
    try {
      const result = loadInstallation({ file, env: {} });
      if (result.status === 'loaded') {
        return {
          status: 'loaded',
          errors: [],
          policySection: (result.model as unknown as { policy?: unknown }).policy,
        };
      }
      return {
        status: result.status,
        errors: 'errors' in result ? result.errors : [],
        policySection: undefined,
      };
    } finally {
      cleanup();
    }
  };

  const expectResolvedOff = (read: { ok: boolean; policy?: unknown }): void => {
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    const resolved = read.policy as {
      mode: string;
      bestOfN: { enabled: boolean; n: number; tiers: unknown; budgetUsd?: number };
      autoSplit: { enabled: boolean; maxSubLanes: number; tiers: unknown };
    };
    expect(resolved.mode).toBe('off');
    expect(resolved.bestOfN.enabled).toBe(false);
    expect(resolved.bestOfN.n).toBe(2);
    expect(resolved.bestOfN.tiers).toEqual([1]);
    expect('budgetUsd' in resolved.bestOfN).toBe(false);
    expect(resolved.autoSplit.enabled).toBe(false);
    expect(resolved.autoSplit.maxSubLanes).toBe(3);
    expect(resolved.autoSplit.tiers).toEqual([1, 2]);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.bestOfN)).toBe(true);
    expect(Object.isFrozen(resolved.autoSplit)).toBe(true);
    expect(Object.isFrozen(resolved.bestOfN.tiers)).toBe(true);
    expect(Object.isFrozen(resolved.autoSplit.tiers)).toBe(true);
  };

  const resolveSection = (policySection: unknown): { ok: boolean; policy?: unknown; errors?: readonly string[] } =>
    resolveFanOutPolicy(policySection as never) as unknown as {
      ok: boolean;
      policy?: unknown;
      errors?: readonly string[];
    };

  const seatErrors = (policy: unknown): readonly string[] =>
    validateSeatPolicy(
      installation({ seats: [], policy } as unknown as Partial<FleetInstallationModel>),
    );

  it('absent policy.fanOut resolves off and a file without it still loads', () => {
    for (const policy of [undefined, { useFreeSeats: true }]) {
      const result = loadPolicy(policy);
      expect(result.status).toBe('loaded');
      expect((result.policySection as { fanOut?: unknown } | undefined)?.fanOut).toBeUndefined();
      const read = resolveSection(result.policySection);
      expectResolvedOff(read);
      const second = resolveSection(result.policySection);
      expect(second.ok).toBe(true);
      expect(second.policy).not.toBe(read.policy);
    }
  });

  it('mode on with no enabled child keeps mode on and both children disabled', () => {
    for (const fanOut of [
      { mode: 'on' },
      { mode: 'on', bestOfN: { enabled: false }, autoSplit: { enabled: false } },
    ]) {
      const result = loadPolicy({ fanOut });
      expect(result.status).toBe('loaded');
      const read = resolveSection(result.policySection);
      expect(read.ok).toBe(true);
      if (!read.ok) {
        return;
      }
      const resolved = read.policy as {
        mode: string;
        bestOfN: { enabled: boolean; n: number; tiers: unknown };
        autoSplit: { enabled: boolean; maxSubLanes: number; tiers: unknown };
      };
      expect(resolved.mode).toBe('on');
      expect(resolved.bestOfN.enabled).toBe(false);
      expect(resolved.bestOfN.n).toBe(2);
      expect(resolved.bestOfN.tiers).toEqual([1]);
      expect(resolved.autoSplit.enabled).toBe(false);
      expect(resolved.autoSplit.maxSubLanes).toBe(3);
      expect(resolved.autoSplit.tiers).toEqual([1, 2]);
    }
  });

  it('a valid best-of-n or auto-split block loads and resolves', () => {
    const bestOfN = loadPolicy({
      fanOut: { mode: 'on', bestOfN: { enabled: true, n: 3, tiers: [2, 1], budgetUsd: 2.5 } },
    });
    expect(bestOfN.status).toBe('loaded');
    const bestOfNStored = (bestOfN.policySection as { fanOut?: Record<string, unknown> }).fanOut;
    expect(bestOfNStored?.autoSplit).toBeUndefined();
    const bestOfNRead = resolveSection(bestOfN.policySection);
    expect(bestOfNRead.ok).toBe(true);
    if (bestOfNRead.ok) {
      const resolved = bestOfNRead.policy as {
        bestOfN: { enabled: boolean; n: number; tiers: unknown; budgetUsd?: number };
        autoSplit: { enabled: boolean; maxSubLanes: number; tiers: unknown };
      };
      expect(resolved.bestOfN).toEqual({ enabled: true, n: 3, tiers: [2, 1], budgetUsd: 2.5 });
      expect(resolved.autoSplit).toEqual({ enabled: false, maxSubLanes: 3, tiers: [1, 2] });
    }

    const autoSplit = loadPolicy({
      fanOut: { mode: 'on', autoSplit: { enabled: true, maxSubLanes: 2, tiers: [2] } },
    });
    expect(autoSplit.status).toBe('loaded');
    const autoSplitStored = (autoSplit.policySection as { fanOut?: Record<string, unknown> })
      .fanOut;
    expect(autoSplitStored?.bestOfN).toBeUndefined();
    const autoSplitRead = resolveSection(autoSplit.policySection);
    expect(autoSplitRead.ok).toBe(true);
    if (autoSplitRead.ok) {
      const resolved = autoSplitRead.policy as {
        bestOfN: { enabled: boolean; n: number; tiers: unknown; budgetUsd?: number };
        autoSplit: { enabled: boolean; maxSubLanes: number; tiers: unknown };
      };
      expect(resolved.bestOfN).toEqual({ enabled: false, n: 2, tiers: [1] });
      expect('budgetUsd' in resolved.bestOfN).toBe(false);
      expect(resolved.autoSplit).toEqual({ enabled: true, maxSubLanes: 2, tiers: [2] });
    }

    const off = loadPolicy({ fanOut: { mode: 'off' } });
    expect(off.status).toBe('loaded');
    expect((off.policySection as { fanOut?: unknown }).fanOut).toEqual({ mode: 'off' });
    expectResolvedOff(resolveSection(off.policySection));
  });

  it('best-of-n n outside 2..3 is a load error', () => {
    for (const n of [0, 1, 4, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, true]) {
      const result = loadPolicy({
        fanOut: { mode: 'on', bestOfN: { enabled: true, n, budgetUsd: 1 } },
      });
      expect(result.status).toBe('invalid');
      expect(result.errors.join('\n')).toContain(
        'policy.fanOut.bestOfN.n: must be an integer 2..3',
      );
    }
    const omitted = loadPolicy({ fanOut: { mode: 'on', bestOfN: { enabled: true, budgetUsd: 1 } } });
    expect(omitted.status).toBe('loaded');
    const read = resolveSection(omitted.policySection);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect((read.policy as { bestOfN: { n: number } }).bestOfN.n).toBe(2);
    }
  });

  it('auto-split maxSubLanes outside 2..3 is a load error', () => {
    for (const maxSubLanes of [
      0, 1, 4, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, true, 50,
    ]) {
      const result = loadPolicy({
        fanOut: { mode: 'on', autoSplit: { enabled: true, maxSubLanes } },
      });
      expect(result.status).toBe('invalid');
      expect(result.errors.join('\n')).toContain(
        'policy.fanOut.autoSplit.maxSubLanes: must be an integer 2..3',
      );
    }
    const omitted = loadPolicy({ fanOut: { mode: 'on', autoSplit: { enabled: true } } });
    expect(omitted.status).toBe('loaded');
    const read = resolveSection(omitted.policySection);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect((read.policy as { autoSplit: { maxSubLanes: number } }).autoSplit.maxSubLanes).toBe(3);
    }
  });

  it('a tier other than 1 or 2 is a load error', () => {
    for (const tiers of [[3], [0], [1.5], ['1'], [null], [1, 1], [1, 2, 1], [], true, '1', {}]) {
      const result = loadPolicy({
        fanOut: { mode: 'on', bestOfN: { enabled: true, tiers, budgetUsd: 1 } },
      });
      expect(result.status).toBe('invalid');
      expect(result.errors.join('\n')).toContain('policy.fanOut.bestOfN.tiers');
    }
    // A huge length is refused after one `length` read: no index getter runs.
    // Checked through the model validator directly — the file path stringifies
    // the fixture, which would run the getter before the loader ever sees it.
    const spied: unknown[] = new Array(1_000_000);
    let indexRead = false;
    Object.defineProperty(spied, 2, {
      get() {
        indexRead = true;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });
    const longErrors = seatErrors({
      fanOut: { mode: 'on', bestOfN: { enabled: true, tiers: spied, budgetUsd: 1 } },
    });
    expect(longErrors).toContain('policy.fanOut.bestOfN.tiers: must be an array of 1 or 2 tiers');
    expect(indexRead).toBe(false);
    // A hole between index 0 and the declared length is refused by position.
    // Checked through the model validator directly: the file path stringifies
    // the fixture, which fills the hole with `null` before the loader runs.
    const hole: unknown[] = new Array(2);
    hole[0] = 1;
    const holeErrors = seatErrors({
      fanOut: { mode: 'on', bestOfN: { enabled: true, tiers: hole, budgetUsd: 1 } },
    });
    expect(holeErrors).toContain(
      'policy.fanOut.bestOfN.tiers[1]: must be present (no array hole)',
    );
    // The integer 2 alone is valid and keeps its written position.
    const singleTwo = loadPolicy({
      fanOut: { mode: 'on', bestOfN: { enabled: true, tiers: [2], budgetUsd: 1 } },
    });
    expect(singleTwo.status).toBe('loaded');
    const read = resolveSection(singleTwo.policySection);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect((read.policy as { bestOfN: { tiers: unknown } }).bestOfN.tiers).toEqual([2]);
    }
  });

  it('best-of-n enabled without a positive budgetUsd is a load error', () => {
    const absent = loadPolicy({ fanOut: { mode: 'on', bestOfN: { enabled: true, n: 2 } } });
    expect(absent.status).toBe('invalid');
    expect(absent.errors.join('\n')).toContain(
      'policy.fanOut.bestOfN.budgetUsd: must be a positive finite number',
    );
    for (const budgetUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1', null, true]) {
      const result = loadPolicy({
        fanOut: { mode: 'on', bestOfN: { enabled: true, budgetUsd } },
      });
      expect(result.status).toBe('invalid');
      expect(result.errors.join('\n')).toContain(
        'policy.fanOut.bestOfN.budgetUsd: must be a positive finite number',
      );
    }
    // Disabled with `budgetUsd` absent is valid and resolves without one.
    const disabled = loadPolicy({ fanOut: { mode: 'on', bestOfN: { enabled: false } } });
    expect(disabled.status).toBe('loaded');
    const disabledRead = resolveSection(disabled.policySection);
    expect(disabledRead.ok).toBe(true);
    if (disabledRead.ok) {
      const bestOfN = (disabledRead.policy as {
        bestOfN: Record<string, unknown>;
      }).bestOfN;
      expect('budgetUsd' in bestOfN).toBe(false);
    }
    // A positive finite `budgetUsd` while disabled is stored and resolved.
    const disabledWithBudget = loadPolicy({
      fanOut: { mode: 'on', bestOfN: { enabled: false, budgetUsd: 2.5 } },
    });
    expect(disabledWithBudget.status).toBe('loaded');
    const withBudgetRead = resolveSection(disabledWithBudget.policySection);
    expect(withBudgetRead.ok).toBe(true);
    if (withBudgetRead.ok) {
      expect(
        (withBudgetRead.policy as { bestOfN: { budgetUsd?: number } }).bestOfN.budgetUsd,
      ).toBe(2.5);
    }
  });

  it('both children enabled is a load error', () => {
    const result = loadPolicy({
      fanOut: {
        mode: 'on',
        bestOfN: { enabled: true, n: 3, tiers: [1, 2], budgetUsd: 2 },
        autoSplit: { enabled: true, maxSubLanes: 2, tiers: [1] },
      },
    });
    expect(result.status).toBe('invalid');
    expect(result.errors.join('\n')).toContain(
      'policy.fanOut: best-of-n and auto-split cannot both be enabled',
    );
  });

  it('a child enabled while mode is off is a load error', () => {
    const bestOfN = loadPolicy({
      fanOut: { mode: 'off', bestOfN: { enabled: true, budgetUsd: 1 } },
    });
    expect(bestOfN.status).toBe('invalid');
    expect(bestOfN.errors.join('\n')).toContain(
      'policy.fanOut.bestOfN.enabled: allowed only when mode is on',
    );
    const autoSplit = loadPolicy({
      fanOut: { mode: 'off', autoSplit: { enabled: true } },
    });
    expect(autoSplit.status).toBe('invalid');
    expect(autoSplit.errors.join('\n')).toContain(
      'policy.fanOut.autoSplit.enabled: allowed only when mode is on',
    );
  });

  it('malformed or adversarial fanOut is refused and never resolves enabled', () => {
    // The `policy` argument itself is unreadable.
    for (const policy of [null, 5, 'x', [1], new Proxy({}, {})]) {
      const read = resolveSection(policy);
      expect(read.ok).toBe(false);
      expect(read.errors).toEqual(['policy: must be a plain object']);
    }
    const throwing = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
        ownKeys() {
          throw new Error('trap');
        },
      },
    );
    expect(resolveSection(throwing).errors).toEqual(['policy: must be a plain object']);

    // An own accessor `fanOut`: the getter never runs.
    let getterRan = false;
    const getterPolicy = {
      get fanOut() {
        getterRan = true;
        return { mode: 'on' };
      },
    };
    expect(seatErrors(getterPolicy)).toContain('policy.fanOut: must be a plain data property');
    expect(getterRan).toBe(false);
    const getterRead = resolveSection(getterPolicy);
    expect(getterRead.ok).toBe(false);
    expect(getterRead.errors).toEqual(['policy.fanOut: must be a plain data property']);

    // A present `fanOut` of the wrong shape.
    for (const fanOut of [null, 'on', 3, true, [1], new Proxy({}, {})]) {
      expect(seatErrors({ fanOut })).toContain('policy.fanOut: must be a plain object');
    }

    // Too many own names, and any own symbol.
    const nine = {
      mode: 'on',
      bestOfN: { enabled: false },
      autoSplit: { enabled: false },
      a: 1, b: 2, c: 3, d: 4, e: 5, f: 6,
    };
    expect(seatErrors({ fanOut: nine })).toContain('policy.fanOut: too many keys');
    const wideChild = { enabled: false, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8 };
    expect(seatErrors({ fanOut: { mode: 'on', bestOfN: wideChild } })).toContain(
      'policy.fanOut.bestOfN: too many keys',
    );
    const symbol = Symbol('adversarial');
    expect(seatErrors({ fanOut: { mode: 'on', [symbol]: 1 } })).toContain(
      'policy.fanOut: must be a plain object',
    );

    // A dangerous own key is named only as an unknown key.
    const protoBlock = JSON.parse('{"mode":"on","__proto__":{"enabled":true}}') as object;
    expect(seatErrors({ fanOut: protoBlock })).toContain('policy.fanOut: unknown key');
    expect(
      (Object.prototype as unknown as Record<string, unknown>).enabled,
    ).toBeUndefined();
    const constructorBlock = { mode: 'on', constructor: 1 };
    expect(seatErrors({ fanOut: constructorBlock })).toContain('policy.fanOut: unknown key');

    // `mode` problems.
    expect(seatErrors({ fanOut: {} })).toContain('policy.fanOut.mode: required');
    let modeGetterRan = false;
    const modeAccessor = {
      get mode() {
        modeGetterRan = true;
        return 'on';
      },
    };
    expect(seatErrors({ fanOut: modeAccessor })).toContain(
      'policy.fanOut.mode: must be a plain data property',
    );
    expect(modeGetterRan).toBe(false);
    for (const mode of ['OFF', ' off ', '', null, 1, 'sk-secret']) {
      const errors = seatErrors({ fanOut: { mode } });
      expect(errors).toContain('policy.fanOut.mode: must be one of off, on');
      expect(errors.join('\n')).not.toContain('sk-');
    }

    // Child problems.
    expect(seatErrors({ fanOut: { mode: 'on', bestOfN: 'x' } })).toContain(
      'policy.fanOut.bestOfN: must be a plain object',
    );
    expect(seatErrors({ fanOut: { mode: 'on', autoSplit: new Proxy({}, {}) } })).toContain(
      'policy.fanOut.autoSplit: must be a plain object',
    );
    let childGetterRan = false;
    const childAccessorPolicy: Record<string, unknown> = { mode: 'on' };
    Object.defineProperty(childAccessorPolicy, 'bestOfN', {
      get() {
        childGetterRan = true;
        return { enabled: false };
      },
      enumerable: true,
      configurable: true,
    });
    expect(seatErrors({ fanOut: childAccessorPolicy })).toContain(
      'policy.fanOut.bestOfN: must be a plain data property',
    );
    expect(childGetterRan).toBe(false);
    expect(seatErrors({ fanOut: { mode: 'on', bestOfN: {} } })).toContain(
      'policy.fanOut.bestOfN.enabled: required',
    );
    expect(seatErrors({ fanOut: { mode: 'on', autoSplit: { enabled: 'yes' } } })).toContain(
      'policy.fanOut.autoSplit.enabled: must be a boolean',
    );

    // Tiers adversarial shapes.
    let tiersGetterRan = false;
    const tiersAccessor = {
      enabled: false,
      get tiers() {
        tiersGetterRan = true;
        return [1];
      },
    };
    expect(seatErrors({ fanOut: { mode: 'on', bestOfN: tiersAccessor } })).toContain(
      'policy.fanOut.bestOfN.tiers: must be an array of 1 or 2 tiers',
    );
    expect(tiersGetterRan).toBe(false);
    expect(
      seatErrors({ fanOut: { mode: 'on', bestOfN: { enabled: false, tiers: new Proxy([], {}) } } }),
    ).toContain('policy.fanOut.bestOfN.tiers: must be an array of 1 or 2 tiers');
    const indexAccessor = [1, 2];
    let indexGetterRan = false;
    Object.defineProperty(indexAccessor, 0, {
      get() {
        indexGetterRan = true;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });
    expect(
      seatErrors({ fanOut: { mode: 'on', bestOfN: { enabled: false, tiers: indexAccessor } } }),
    ).toContain('policy.fanOut.bestOfN.tiers[0]: must be a plain data property');
    expect(indexGetterRan).toBe(false);

    // An absent `fanOut` pushes no fanOut error at all.
    expect(
      seatErrors({ useFreeSeats: true }).filter((error) => error.includes('fanOut')),
    ).toEqual([]);
  });
});
