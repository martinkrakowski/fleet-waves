import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetInstallationV2, PolicySection } from '../types.js';
import { loadInstallation, requireValidInstallationModel } from '../load.js';
import { parseInstallation } from '../parse.js';
import {
  BOARD_BOUNDS,
  DEFAULT_BOARD_POLICY,
  resolveBoardPolicy,
} from '../policy.js';
import { isFleetInstallationV2, writeInstallationV2 } from '../write.js';

/** A minimal valid v2 file: one host with both required roles and a runner. */
const validV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

function parseV2Fixture(value: unknown): FleetInstallationV2 {
  const result = parseInstallation(value);
  if (!result.ok || !isFleetInstallationV2(result.installation)) {
    throw new Error('the fixture must parse as a v2 file');
  }
  return result.installation;
}

function withBoard(board: unknown): unknown {
  return {
    ...validV2,
    policy: { ...validV2.policy, board },
  };
}

/** `validV2` without a `policy` section at all. */
function validV2WithoutPolicy(): unknown {
  const copy = { ...validV2 };
  delete (copy as { policy?: unknown }).policy;
  return copy;
}

function policyOf(installation: { policy?: PolicySection }): PolicySection | undefined {
  return installation.policy;
}

describe('policy.board (WB6p)', () => {
  it('treats an absent block as the default', () => {
    const parsed = parseV2Fixture(validV2);
    const policy = parsed.policy;
    expect(policy).toBeDefined();
    if (policy !== undefined) {
      expect(Object.hasOwn(policy, 'board')).toBe(false);
    }
    const defaults = DEFAULT_BOARD_POLICY;
    expect(resolveBoardPolicy(policy)).toEqual(defaults);
    expect(resolveBoardPolicy(undefined)).toEqual(defaults);
    expect(resolveBoardPolicy(policyOf(validV2))).toEqual(defaults);
    expect(resolveBoardPolicy(parseV2Fixture(validV2WithoutPolicy()).policy)).toEqual(defaults);
    expect(defaults.forgeStaleMinutes).toBe(15);
    expect(defaults.declarationTtlMinutes).toBe(90);
    expect(defaults.doneWindowDays).toBe(14);
    expect(defaults.forgeSyncMinutes).toBe(10);
    expect(defaults.stallMultiplier).toBe(3);
    expect(Object.isFrozen(defaults)).toBe(true);
  });

  it('resolveBoardPolicy defaults the multiplier to three when it is absent', () => {
    const parsed = parseV2Fixture(withBoard({}));
    expect(parsed.policy?.board).toEqual({});
    expect(resolveBoardPolicy(undefined).stallMultiplier).toBe(3);
    expect(resolveBoardPolicy(parsed.policy).stallMultiplier).toBe(3);
    expect(resolveBoardPolicy({ board: { forgeStaleMinutes: 30 } } as never)).toEqual({
      ...DEFAULT_BOARD_POLICY,
      forgeStaleMinutes: 30,
    });
  });

  it('parseInstallation accepts the minimum and maximum stall multipliers', () => {
    for (const multiplier of [2, 20]) {
      const parsed = parseV2Fixture(withBoard({ stallMultiplier: multiplier }));
      expect(parsed.policy?.board).toEqual({ stallMultiplier: multiplier });
    }
  });

  it('resolveBoardPolicy accepts the minimum and maximum stall multipliers', () => {
    for (const multiplier of [2, 20]) {
      expect(resolveBoardPolicy({ board: { stallMultiplier: multiplier } } as never)).toEqual({
        ...DEFAULT_BOARD_POLICY,
        stallMultiplier: multiplier,
      });
    }
  });

  it('parseInstallation refuses a multiplier outside its bounds', () => {
    for (const multiplier of [1, 21, 1.5]) {
      expect(parseInstallation(withBoard({ stallMultiplier: multiplier }))).toEqual({
        ok: false,
        errors: ['policy.board.stallMultiplier: must be an integer 2..20'],
      });
    }
  });

  it('parseInstallation refuses a null or string stall multiplier', () => {
    for (const multiplier of [null, '3']) {
      expect(parseInstallation(withBoard({ stallMultiplier: multiplier }))).toEqual({
        ok: false,
        errors: ['policy.board.stallMultiplier: must be an integer 2..20'],
      });
    }
  });

  it('resolveBoardPolicy falls back to the default block for a bad multiplier', () => {
    for (const multiplier of [1, 21, 1.5, null, '3']) {
      expect(
        resolveBoardPolicy({ board: { stallMultiplier: multiplier } } as never),
      ).toEqual(DEFAULT_BOARD_POLICY);
      expect(
        resolveBoardPolicy({
          board: { stallMultiplier: multiplier, forgeStaleMinutes: 30 },
        } as never),
      ).toEqual(DEFAULT_BOARD_POLICY);
    }
  });

  it('writeInstallationV2 round-trips the stall multiplier', () => {
    const parsed = parseV2Fixture(withBoard({ stallMultiplier: 4 }));
    const written = writeInstallationV2(parsed);
    expect(written).toContain('"stallMultiplier": 4');
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation: parsed,
    });
  });

  it('defaults fill only absent fields and round-trips', () => {
    const blocks = [
      {},
      { forgeStaleMinutes: 30 },
      { doneWindowDays: 7 },
      { stallMultiplier: 4 },
      {
        forgeStaleMinutes: 20,
        declarationTtlMinutes: 120,
        doneWindowDays: 30,
        forgeSyncMinutes: 5,
        stallMultiplier: 8,
      },
    ];
    for (const block of blocks) {
      const typed = block as {
        forgeStaleMinutes?: number;
        declarationTtlMinutes?: number;
        doneWindowDays?: number;
        forgeSyncMinutes?: number;
        stallMultiplier?: number;
      };
      const resolved = resolveBoardPolicy({ board: block } as never);
      expect(resolved.forgeStaleMinutes).toBe(typed.forgeStaleMinutes ?? 15);
      expect(resolved.declarationTtlMinutes).toBe(typed.declarationTtlMinutes ?? 90);
      expect(resolved.doneWindowDays).toBe(typed.doneWindowDays ?? 14);
      expect(resolved.forgeSyncMinutes).toBe(typed.forgeSyncMinutes ?? 10);
      expect(resolved.stallMultiplier).toBe(typed.stallMultiplier ?? 3);
      const parsed = parseV2Fixture(withBoard(block));
      const written = writeInstallationV2(parsed);
      expect(parseInstallation(JSON.parse(written))).toEqual({
        ok: true,
        installation: parsed,
      });
    }
    const withConductor = parseV2Fixture({
      ...validV2,
      policy: {
        ...validV2.policy,
        conductor: { enabled: true },
        board: { forgeStaleMinutes: 20 },
      },
    });
    const writtenPolicy = JSON.parse(writeInstallationV2(withConductor)).policy as Record<string, unknown>;
    expect(Object.keys(writtenPolicy).indexOf('board')).toBeGreaterThan(
      Object.keys(writtenPolicy).indexOf('conductor'),
    );
  });

  it('fails closed to the default for malformed blocks', () => {
    const malformed: Array<[unknown, string[]]> = [
      ['x', ['policy.board: must be an object']],
      [{ forgeStaleMinutes: '15' }, ['policy.board.forgeStaleMinutes: must be an integer 1..1440']],
      [{ forgeStaleMinutes: 1.5 }, ['policy.board.forgeStaleMinutes: must be an integer 1..1440']],
      [{ forgeStaleMinutes: 0 }, ['policy.board.forgeStaleMinutes: must be an integer 1..1440']],
      [{ forgeStaleMinutes: 1441 }, ['policy.board.forgeStaleMinutes: must be an integer 1..1440']],
      [{ declarationTtlMinutes: 0 }, ['policy.board.declarationTtlMinutes: must be an integer 1..10080']],
      [{ declarationTtlMinutes: 10081 }, ['policy.board.declarationTtlMinutes: must be an integer 1..10080']],
      [{ doneWindowDays: 0 }, ['policy.board.doneWindowDays: must be an integer 1..3650']],
      [{ doneWindowDays: 3651 }, ['policy.board.doneWindowDays: must be an integer 1..3650']],
      [{ forgeSyncMinutes: 0 }, ['policy.board.forgeSyncMinutes: must be an integer 1..1440']],
      [{ forgeSyncMinutes: 1441 }, ['policy.board.forgeSyncMinutes: must be an integer 1..1440']],
      [{ forgeSyncMinutes: 10, extra: true }, ['policy.board: unknown key']],
    ];
    for (const [board, expectedErrors] of malformed) {
      expect(parseInstallation(withBoard(board))).toEqual({
        ok: false,
        errors: expectedErrors,
      });
      expect(resolveBoardPolicy({ board } as never)).toEqual(DEFAULT_BOARD_POLICY);
    }
    const noEcho = parseInstallation(withBoard({ forgeStaleMinutes: '15' }));
    expect(noEcho).toEqual({
      ok: false,
      errors: ['policy.board.forgeStaleMinutes: must be an integer 1..1440'],
    });
    if (!noEcho.ok) {
      expect(noEcho.errors.join('\n')).not.toContain('15');
    }
    let getterRan = false;
    const withGetter = {
      board: Object.assign(
        Object.create({
          get forgeStaleMinutes(): number {
            getterRan = true;
            return 15;
          },
        }),
        { extra: true },
      ),
    };
    expect(parseInstallation(withBoard(withGetter.board))).toEqual({
      ok: false,
      errors: ['policy.board: unknown key'],
    });
    expect(getterRan).toBe(false);
    expect(resolveBoardPolicy(withGetter as never)).toEqual(DEFAULT_BOARD_POLICY);
    expect(getterRan).toBe(false);
  });

  it('parseInstallation refuses an unknown board key', () => {
    expect(parseInstallation(withBoard({ stallMultiplier: 3, extra: true }))).toEqual({
      ok: false,
      errors: ['policy.board: unknown key'],
    });
  });

  it('parseInstallation refuses reserved board keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const board: Record<string, unknown> = { stallMultiplier: 3 };
      Object.defineProperty(board, key, {
        configurable: true,
        enumerable: true,
        value: true,
        writable: true,
      });
      expect(parseInstallation(withBoard(board))).toEqual({
        ok: false,
        errors: ['policy.board: unknown key'],
      });
    }
  });

  it('parseInstallation refuses an array-like object where an array is declared', () => {
    const forbiddenRoutes = { ...validV2.policy.forbiddenRoutes[0] };
    expect(
      parseInstallation({
        ...validV2,
        policy: {
          ...validV2.policy,
          forbiddenRoutes: { 0: forbiddenRoutes, length: 1 },
        },
      }),
    ).toEqual({
      ok: false,
      errors: ['policy.forbiddenRoutes: must be an array'],
    });
  });

  it('returns a validation error without running a throwing own getter', () => {
    for (const field of [
      'forgeStaleMinutes',
      'declarationTtlMinutes',
      'doneWindowDays',
      'forgeSyncMinutes',
      'stallMultiplier',
    ] as const) {
      let getterRan = false;
      const board: Record<string, unknown> = {};
      Object.defineProperty(board, field, {
        get() {
          getterRan = true;
          throw new Error(`getter for ${field} should not run`);
        },
        enumerable: true,
        configurable: true,
      });
      const bounds = BOARD_BOUNDS[field];
      let result: ReturnType<typeof parseInstallation> | undefined;
      expect(() => {
        result = parseInstallation(withBoard(board));
      }).not.toThrow();
      expect(getterRan).toBe(false);
      expect(result).toEqual({
        ok: false,
        errors: [`policy.board.${field}: must be an integer ${bounds.min}..${bounds.max}`],
      });
      expect(resolveBoardPolicy({ board } as never)).toEqual(DEFAULT_BOARD_POLICY);
      expect(getterRan).toBe(false);
    }

    let boardGetterRan = false;
    const policyWithGetter: Record<string, unknown> = { ...validV2.policy };
    Object.defineProperty(policyWithGetter, 'board', {
      get() {
        boardGetterRan = true;
        throw new Error('board block getter should not run');
      },
      enumerable: true,
      configurable: true,
    });
    let blockResult: ReturnType<typeof parseInstallation> | undefined;
    expect(() => {
      blockResult = parseInstallation({ ...validV2, policy: policyWithGetter });
    }).not.toThrow();
    expect(boardGetterRan).toBe(false);
    expect(blockResult).toEqual({
      ok: false,
      errors: ['policy.board: must be an object'],
    });
  });

  it('refuses board on a v1 file', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      policy: { board: { forgeStaleMinutes: 15 } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('installation: unknown key');
    }
  });

  it('carries the board section into the derived model', () => {
    const model = requireValidInstallationModel(
      parseV2Fixture(withBoard({ forgeStaleMinutes: 20 })),
    );
    expect(model.policy?.board).toEqual({ forgeStaleMinutes: 20 });
  });

  it('matches the work-execution defaults and domain bounds', () => {
    expect(DEFAULT_BOARD_POLICY.forgeStaleMinutes).toBe(15);
    expect(DEFAULT_BOARD_POLICY.declarationTtlMinutes).toBe(90);
    expect(DEFAULT_BOARD_POLICY.doneWindowDays).toBe(14);
    expect(DEFAULT_BOARD_POLICY.forgeSyncMinutes).toBe(10);
    expect(DEFAULT_BOARD_POLICY.stallMultiplier).toBe(3);
    expect(BOARD_BOUNDS.forgeStaleMinutes).toEqual({ min: 1, max: 1440 });
    expect(BOARD_BOUNDS.declarationTtlMinutes).toEqual({ min: 1, max: 10080 });
    expect(BOARD_BOUNDS.doneWindowDays).toEqual({ min: 1, max: 3650 });
    expect(BOARD_BOUNDS.stallMultiplier).toEqual({ min: 2, max: 20 });
  });
});

describe('installation input boundary', () => {
  it('loadInstallation refuses an oversized file before parsing it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fleet-board-'));
    try {
      const file = join(directory, 'oversized.json');
      await writeFile(file, ' '.repeat(2_000_000));
      const result = loadInstallation({ file });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toMatch(/: unreadable$/);
      }
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it('loadInstallation refuses text that does not parse', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fleet-board-'));
    try {
      const file = join(directory, 'malformed.json');
      await writeFile(file, '{"schemaVersion":');
      const result = loadInstallation({ file });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toEqual([`${file}: invalid JSON`]);
      }
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});
