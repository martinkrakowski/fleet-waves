import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel, SeatModel } from '../types.js';
import {
  validateSeatPolicy,
  v1FamilyWarnings,
  underlyingModelFamily,
} from '../policy.js';
import { checkInstallationModel, loadInstallation } from '../load.js';
import { parseInstallation } from '../parse.js';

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

  it('matches a forbidden route in any case', () => {
    const errors = validateSeatPolicy(
      installation({
        seats: [seat({ id: 'impl', model: 'Provider-A/Model-A' })],
        chains: { implementer: [{ seatId: 'impl' }] },
        policy: { forbiddenRoutes: [{ tool: 'opencode', modelPattern: 'provider-a/model-?' }] },
      }),
    );
    expect(errors).toContainEqual(expect.stringContaining('seat "impl" matches the forbidden route'));
  });

  it('checks many routes with many stars against many seats quickly, also after the parser', () => {
    const seats = Array.from({ length: 20 }, (_, index) =>
      seat({ id: `impl-${index}`, model: `provider-a/${'a'.repeat(100)}` }),
    );
    const chains = { implementer: seats.map(({ id }) => ({ seatId: id })) };
    const policy = {
      forbiddenRoutes: Array.from({ length: 30 }, () => ({ tool: 'opencode', modelPattern: `${'*a'.repeat(60)}b` })),
    };
    const started = performance.now();
    expect(validateSeatPolicy(installation({ seats, chains, policy }))).toEqual([]);
    const capabilities = {
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      filesystemScope: 'scoped-worktree',
    };
    const host = {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: { kind: 'opencode', port: 46000, capabilities, maxLanes: 2 },
    };
    const parsed = parseInstallation({
      schemaVersion: 2,
      hosts: { 'lane-host': host },
      tools: ['opencode'],
      seats,
      chains,
      policy,
      shelf: { provider: 'local' },
      forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
      verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
    });
    expect(parsed).toMatchObject({ ok: true });
    if (parsed.ok) expect(checkInstallationModel(parsed.installation).errors).toEqual([]);
    // Takes milliseconds; a matcher that tries every split between the stars takes minutes.
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 60_000);

  const TOO_MUCH = 'policy.forbiddenRoutes: too many or too long patterns to check';

  function routeErrors(patterns: readonly string[], models: readonly string[]): string[] {
    const seats = models.map((model, index) => seat({ id: `impl-${index}`, model }));
    return validateSeatPolicy(
      installation({
        seats,
        chains: { implementer: seats.map(({ id }) => ({ seatId: id })) },
        policy: { forbiddenRoutes: patterns.map((modelPattern) => ({ tool: 'opencode', modelPattern })) },
      }),
    );
  }

  it('matches up to the work limit, and one unit past it refuses the file instead of passing a seat', () => {
    // Lengths count one more each: 10,000 times 20,000 is the limit itself.
    const pattern = `*${'a'.repeat(9_998)}`;
    const atLimit = `p/${'a'.repeat(19_997)}`;
    expect(routeErrors([pattern], [atLimit])).toEqual([expect.stringContaining('matches the forbidden route')]);
    expect(routeErrors([pattern], [`${atLimit}a`])).toEqual([TOO_MUCH]);
    // A forbidden seat behind much other work is refused too, never skipped.
    expect(routeErrors(['b'.repeat(30_000), 'provider-a/*'], ['provider-a/model-a', 'x'.repeat(10_000)])).toEqual([
      TOO_MUCH,
    ]);
  });

  it('refuses many routes against many seats, and one long pair, without matching them', () => {
    const started = performance.now();
    const slow = `*${'a'.repeat(49)}b`;
    expect(routeErrors(Array(1_000).fill(slow), Array(700).fill(`p/${'a'.repeat(108)}`))).toEqual([TOO_MUCH]);
    expect(routeErrors([`*?${'a'.repeat(50_000)}b`], [`p/${'a'.repeat(100_000)}`])).toEqual([TOO_MUCH]);
    // Takes milliseconds; matching the long pair takes more than half a minute.
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);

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
