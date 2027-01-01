import { describe, expect, it } from 'vitest';

import { canonicalConductorJson, conductorRevision } from '../conductor-revision.js';
import {
  CONDUCTOR_AUTO_START_BOUNDS,
  DEFAULT_CONDUCTOR_AUTO_START,
  DEFAULT_CONDUCTOR_POLICY,
  resolveConductorPolicy,
} from '../policy.js';
import { parseInstallation } from '../parse.js';
import { positionedErrors } from '../positioned-errors.js';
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

const AUTO_START = 'policy.conductor.autoStart';

/** The minimal file with this `policy.conductor` section. */
function fileWith(conductor: unknown): unknown {
  return { ...validV2, policy: { ...validV2.policy, conductor } };
}

function parsedPolicy(file: unknown) {
  const parsed = parseInstallation(file);
  if (!parsed.ok || !isFleetInstallationV2(parsed.installation)) {
    throw new Error(`expected a valid version 2 file: ${JSON.stringify(parsed)}`);
  }
  return parsed.installation.policy;
}

/**
 * The loader names exactly these errors, and the resolver answers the whole default. The conductor
 * around the block is on, so an answer that only dropped the block would still say `enabled: true`.
 */
function expectRefused(autoStart: unknown, errors: readonly string[]): void {
  const conductor = { enabled: true, autoStart };
  expect(parseInstallation(fileWith(conductor))).toEqual({ ok: false, errors });
  expect(resolveConductorPolicy({ conductor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
}

/** What a file without `policy.conductor` resolves to, written out so that no default can move unseen. */
const RESOLVED_WITHOUT_CONDUCTOR = {
  enabled: false,
  stopGraceMinutes: 45,
  phantomRunGraceMinutes: 15,
  fixNoProgressCapMinutes: 25,
  reviewSeatUnavailableWindowMinutes: 120,
  codeReviewBesideBriefCheck: false,
  convergingReviews: false,
  premergeMode: 'human-gate',
  ciFixRounds: 1,
  slowSuites: 'local',
  reviewFixRounds: { tier1: 2, tier2: 2 },
  maxSeatParks: 3,
  waitAttentionHours: 24,
  maxDiffLines: 1500,
  maxDiffFiles: 30,
  gateSequence: false,
  attestAllowOldQualityFindings: false,
  detachedReviews: false,
  reviewQueueCap: false,
  ciRerunFailedOnce: false,
  salvageResume: false,
  mergeOwnerItems: false,
  laneRepository: 'worktree',
  orchestratorTick: {
    mode: 'off',
    actEnabled: false,
    effectiveMode: 'off',
    everyPasses: 10,
    chain: [],
    caps: { dispatch: 4, stop: 3, resume: 3, close: 3, ack: 20, escalate: 3 },
    timeoutMinutes: 20,
    keepDays: 7,
    scratch: {},
    operatorDir: null,
  },
  reaper: {
    enabled: true,
    intervalMinutes: 10,
    graceMinutes: 5,
    staleStopMinutes: 30,
    repairs: {
      'dead-attempt': false,
      'leaked-slot': false,
      'stale-stop': false,
      'stale-attention': false,
      'merged-worktree': false,
      'park-release': false,
      'orphan-session': false,
    },
    worktrees: { retentionHours: 24, maxRemovalsPerPass: 10, passBudgetSeconds: 120, gateJobRetentionDays: 3 },
    disk: { minFreePercent: 15, clearFreePercent: 20 },
    archive: { destination: null, retentionDays: 30, excludeProjects: [] },
  },
  workOrders: { approvedTtlMinutes: 120 },
  autoStart: { enabled: false, maxPerPass: 3, staleAfterDays: 5 },
};

describe('policy.conductor.autoStart', () => {
  it('defaults autoStart to off', () => {
    const expected = { enabled: false, maxPerPass: 3, staleAfterDays: 5 };
    expect(DEFAULT_CONDUCTOR_AUTO_START).toEqual(expected);
    expect(DEFAULT_CONDUCTOR_POLICY.autoStart).toEqual(expected);
    expect(resolveConductorPolicy(undefined).autoStart).toEqual(expected);
    expect(resolveConductorPolicy({ conductor: { enabled: true } }).autoStart).toEqual(expected);
    // Deeply frozen.
    expect(Object.isFrozen(DEFAULT_CONDUCTOR_AUTO_START)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CONDUCTOR_POLICY.autoStart)).toBe(true);
    expect(Object.isFrozen(resolveConductorPolicy(undefined).autoStart)).toBe(true);
    expect(Object.isFrozen(resolveConductorPolicy({ conductor: { enabled: true } }).autoStart)).toBe(true);
  });

  it('declares bounds that hold the two default numbers', () => {
    expect(CONDUCTOR_AUTO_START_BOUNDS).toEqual({
      maxPerPass: { min: 1, max: 8 },
      staleAfterDays: { min: 1, max: 30 },
    });
    for (const field of ['maxPerPass', 'staleAfterDays'] as const) {
      const { min, max } = CONDUCTOR_AUTO_START_BOUNDS[field];
      expect(DEFAULT_CONDUCTOR_AUTO_START[field]).toBeGreaterThanOrEqual(min);
      expect(DEFAULT_CONDUCTOR_AUTO_START[field]).toBeLessThanOrEqual(max);
    }
  });

  it('keeps the resolved policy and the revision of an installation without the key', () => {
    const absent = parsedPolicy(validV2);
    expect(resolveConductorPolicy(absent)).toStrictEqual(RESOLVED_WITHOUT_CONDUCTOR);
    expect(conductorRevision(resolveConductorPolicy(absent))).toBe('78cc1fdb1b30');

    const on = parsedPolicy(fileWith({ enabled: true }));
    expect(on?.conductor).toStrictEqual({ enabled: true });
    expect(resolveConductorPolicy(on)).toStrictEqual({ ...RESOLVED_WITHOUT_CONDUCTOR, enabled: true });
    expect(conductorRevision(resolveConductorPolicy(on))).toBe('ed656a35e15c');
  });

  it('keeps the revision with a default autoStart block', () => {
    const without = resolveConductorPolicy({ conductor: { enabled: true } });
    const withDefault = resolveConductorPolicy({
      conductor: { enabled: true, autoStart: { enabled: false, maxPerPass: 3, staleAfterDays: 5 } },
    });
    expect(withDefault).toEqual(without);
    expect(conductorRevision(withDefault)).toBe(conductorRevision(without));
  });

  it('adds an autoStart block from the file to the canonical JSON and the revision only while it is on', () => {
    const resolvedWith = (autoStart?: object) =>
      resolveConductorPolicy(parsedPolicy(fileWith({ enabled: true, ...(autoStart && { autoStart }) })));
    const without = resolvedWith();
    for (const off of [{ enabled: false }, { enabled: false, maxPerPass: 8, staleAfterDays: 30 }]) {
      expect(canonicalConductorJson(resolvedWith(off))).toBe(canonicalConductorJson(without));
      expect(conductorRevision(resolvedWith(off))).toBe(conductorRevision(without));
    }
    const autoStart = { enabled: true, maxPerPass: 8, staleAfterDays: 30 };
    const on = resolvedWith(autoStart);
    // The block is the only difference: every other hashed field stays as it is.
    expect(JSON.parse(canonicalConductorJson(on))).toEqual({
      ...JSON.parse(canonicalConductorJson(without)),
      autoStart,
    });
    expect(conductorRevision(on)).not.toBe(conductorRevision(without));
  });

  it('resolves a given autoStart block and fills the two default numbers', () => {
    const cases = [
      [{ enabled: true }, { enabled: true, maxPerPass: 3, staleAfterDays: 5 }],
      [{ enabled: false }, { enabled: false, maxPerPass: 3, staleAfterDays: 5 }],
      [{ enabled: true, maxPerPass: 1 }, { enabled: true, maxPerPass: 1, staleAfterDays: 5 }],
      [{ enabled: true, staleAfterDays: 1 }, { enabled: true, maxPerPass: 3, staleAfterDays: 1 }],
      [
        { enabled: true, maxPerPass: 8, staleAfterDays: 30 },
        { enabled: true, maxPerPass: 8, staleAfterDays: 30 },
      ],
    ] as const;
    for (const [given, effective] of cases) {
      const policy = parsedPolicy(fileWith({ enabled: true, autoStart: given }));
      // The parsed section holds what the file says; only the resolver fills in defaults.
      expect(policy?.conductor).toStrictEqual({ enabled: true, autoStart: given });
      const resolved = resolveConductorPolicy(policy);
      expect(resolved).toEqual({ ...DEFAULT_CONDUCTOR_POLICY, enabled: true, autoStart: effective });
      expect(Object.isFrozen(resolved.autoStart)).toBe(true);
    }
  });

  it('refuses a non boolean enabled', () => {
    for (const enabled of ['true', 1, 0, null, [], {}]) {
      expectRefused({ enabled }, [`${AUTO_START}.enabled: must be a boolean`]);
    }
    expectRefused({}, [`${AUTO_START}.enabled: required`]);
    expectRefused({ maxPerPass: 3, staleAfterDays: 5 }, [`${AUTO_START}.enabled: required`]);
  });

  it('refuses an unknown autoStart key', () => {
    for (const key of ['maxPerPas', 'Enabled', '__proto__', 'constructor', 'prototype']) {
      // Parsed from text, so that `__proto__` is an own key as it is in a file.
      const autoStart: unknown = JSON.parse(`{"enabled":true,"${key}":1}`);
      expectRefused(autoStart, [`${AUTO_START}: unknown key`]);
    }
  });

  it('refuses an autoStart number outside its range', () => {
    for (const maxPerPass of [0, 9, -1, 1.5, '3', null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRefused({ enabled: true, maxPerPass }, [`${AUTO_START}.maxPerPass: must be an integer 1..8`]);
    }
    for (const staleAfterDays of [0, 31, -1, 1.5, '5', null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRefused({ enabled: true, staleAfterDays }, [`${AUTO_START}.staleAfterDays: must be an integer 1..30`]);
    }
  });

  it('refuses an autoStart that is not a plain object', () => {
    for (const autoStart of [null, [], [{ enabled: true }], 'on', 1, true]) {
      expectRefused(autoStart, [`${AUTO_START}: must be an object`]);
    }
    // An array-like object is an object, so its index and its length are the unknown keys.
    expectRefused({ 0: true, length: 1 }, [
      `${AUTO_START}: unknown key`,
      `${AUTO_START}: unknown key`,
      `${AUTO_START}.enabled: required`,
    ]);
  });

  it('places an autoStart error by position', () => {
    const file = fileWith({
      enabled: true,
      autoStart: { enabled: 'yes', maxPerPass: 9, staleAfterDays: 0, 'name-from-the-file': 1 },
    });
    const parsed = parseInstallation(file);
    expect(parsed.ok).toBe(false);
    expect(positionedErrors(file, parsed.ok ? [] : parsed.errors)).toEqual([
      `${AUTO_START}: unknown key`,
      `${AUTO_START}.enabled: must be a boolean`,
      `${AUTO_START}.maxPerPass: must be an integer 1..8`,
      `${AUTO_START}.staleAfterDays: must be an integer 1..30`,
    ]);
  });
});

describe('policy.conductor.maxDiffLines and maxDiffFiles', () => {
  it('resolves policy.conductor.maxDiffLines and maxDiffFiles defaults and keeps revision unchanged at defaults', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.maxDiffLines).toBe(1500);
    expect(DEFAULT_CONDUCTOR_POLICY.maxDiffFiles).toBe(30);
    const without = resolveConductorPolicy({ conductor: { enabled: true } } as never);
    expect(without.maxDiffLines).toBe(1500);
    expect(without.maxDiffFiles).toBe(30);
    const atDefaults = resolveConductorPolicy({
      conductor: { enabled: true, maxDiffLines: 1500, maxDiffFiles: 30 },
    } as never);
    expect(atDefaults.maxDiffLines).toBe(1500);
    expect(atDefaults.maxDiffFiles).toBe(30);
    // The revision does not move, because both fields are left out of the canonical JSON at their default.
    expect(conductorRevision(atDefaults)).toBe(conductorRevision(without));
    const canonical = JSON.parse(canonicalConductorJson(atDefaults)) as Record<string, unknown>;
    expect(canonical).not.toHaveProperty('maxDiffLines');
    expect(canonical).not.toHaveProperty('maxDiffFiles');
  });

  it('accepts in-range policy.conductor.maxDiffLines and maxDiffFiles and updates revision when non-default', () => {
    for (const [maxDiffLines, maxDiffFiles] of [[100, 1], [1500, 30], [20000, 200]] as const) {
      const policy = parsedPolicy(fileWith({ enabled: true, maxDiffLines, maxDiffFiles }));
      // The parsed section holds what the file says; only the resolver fills in defaults.
      expect(policy?.conductor).toStrictEqual({ enabled: true, maxDiffLines, maxDiffFiles });
      const resolved = resolveConductorPolicy(policy);
      expect(resolved.maxDiffLines).toBe(maxDiffLines);
      expect(resolved.maxDiffFiles).toBe(maxDiffFiles);
    }
    const base = conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never));
    const lines = resolveConductorPolicy({ conductor: { enabled: true, maxDiffLines: 2000 } } as never);
    const files = resolveConductorPolicy({ conductor: { enabled: true, maxDiffFiles: 40 } } as never);
    // Each field alone moves the revision, so neither of the two is ignored.
    expect(conductorRevision(lines)).not.toBe(base);
    expect(conductorRevision(files)).not.toBe(base);
    const canonical = JSON.parse(canonicalConductorJson(lines)) as Record<string, unknown>;
    expect(canonical.maxDiffLines).toBe(2000);
    expect(canonical).not.toHaveProperty('maxDiffFiles');
  });

  it('refuses invalid policy.conductor.maxDiffLines and maxDiffFiles values', () => {
    for (const maxDiffLines of [99, 20001, 0, -1, 1.5, '1500', true, null, [], { 0: 1500, length: 1 }]) {
      expect(parseInstallation(fileWith({ enabled: true, maxDiffLines }))).toEqual({
        ok: false,
        errors: ['policy.conductor.maxDiffLines: must be an integer 100..20000'],
      });
      expect(resolveConductorPolicy({ conductor: { enabled: true, maxDiffLines } } as never)).toEqual(
        DEFAULT_CONDUCTOR_POLICY,
      );
    }
    for (const maxDiffFiles of [0, 201, -1, 1.5, '30', true, null, [], { 0: 30, length: 1 }]) {
      expect(parseInstallation(fileWith({ enabled: true, maxDiffFiles }))).toEqual({
        ok: false,
        errors: ['policy.conductor.maxDiffFiles: must be an integer 1..200'],
      });
      expect(resolveConductorPolicy({ conductor: { enabled: true, maxDiffFiles } } as never)).toEqual(
        DEFAULT_CONDUCTOR_POLICY,
      );
    }
  });

  it('refuses unknown and reserved keys beside maxDiffLines and maxDiffFiles', () => {
    for (const key of ['maxDiffLine', 'maxDiffFile', 'MaxDiffLines', '__proto__', 'constructor', 'prototype']) {
      // Parsed from text, so that `__proto__` is an own key as it is in a file.
      const conductor: unknown = JSON.parse(`{"enabled":true,"maxDiffLines":1500,"maxDiffFiles":30,"${key}":1}`);
      expect(parseInstallation(fileWith(conductor))).toEqual({
        ok: false,
        errors: ['policy.conductor: unknown key'],
      });
      expect(resolveConductorPolicy({ conductor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
  });

  it('keeps both diff limits when the installation is written and parsed again', () => {
    const parsed = parseInstallation(fileWith({ enabled: true, maxDiffLines: 2000, maxDiffFiles: 40 }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || !isFleetInstallationV2(parsed.installation)) {
      throw new Error('expected a valid version 2 file');
    }
    const written = writeInstallationV2(parsed.installation);
    const document = JSON.parse(written) as { policy?: { conductor?: Record<string, unknown> } };
    expect(document.policy?.conductor).toMatchObject({ maxDiffLines: 2000, maxDiffFiles: 40 });
    const again = parseInstallation(JSON.parse(written) as unknown);
    expect(again.ok).toBe(true);
    if (!again.ok || !isFleetInstallationV2(again.installation)) {
      throw new Error('expected the written file to parse as a version 2 file');
    }
    const resolved = resolveConductorPolicy(again.installation.policy);
    expect(resolved.maxDiffLines).toBe(2000);
    expect(resolved.maxDiffFiles).toBe(40);
  });
});

describe('policy.conductor.salvageResume', () => {
  it('is off when the key is absent and keeps the revision unchanged while it is off', () => {
    expect(DEFAULT_CONDUCTOR_POLICY.salvageResume).toBe(false);
    const without = resolveConductorPolicy(parsedPolicy(fileWith({ enabled: true })));
    const off = resolveConductorPolicy(parsedPolicy(fileWith({ enabled: true, salvageResume: false })));
    expect(without.salvageResume).toBe(false);
    expect(off.salvageResume).toBe(false);
    expect(conductorRevision(off)).toBe(conductorRevision(without));
    expect(JSON.parse(canonicalConductorJson(off))).not.toHaveProperty('salvageResume');
  });

  it('is on only when the file says true, and then moves the revision', () => {
    const policy = parsedPolicy(fileWith({ enabled: true, salvageResume: true }));
    expect(policy?.conductor).toStrictEqual({ enabled: true, salvageResume: true });
    const on = resolveConductorPolicy(policy);
    expect(on).toEqual({ ...DEFAULT_CONDUCTOR_POLICY, enabled: true, salvageResume: true });
    expect(JSON.parse(canonicalConductorJson(on))).toMatchObject({ salvageResume: true });
    expect(conductorRevision(on)).not.toBe(
      conductorRevision(resolveConductorPolicy({ conductor: { enabled: true } } as never)),
    );
  });

  it('refuses every value that is not a boolean', () => {
    for (const salvageResume of ['true', 'false', 1, 0, null, [], {}, { 0: true, length: 1 }]) {
      expect(parseInstallation(fileWith({ enabled: true, salvageResume }))).toEqual({
        ok: false,
        errors: ['policy.conductor.salvageResume: must be a boolean'],
      });
      expect(resolveConductorPolicy({ conductor: { enabled: true, salvageResume } } as never)).toEqual(
        DEFAULT_CONDUCTOR_POLICY,
      );
    }
  });

  it('refuses unknown and reserved keys beside salvageResume', () => {
    for (const key of ['salvageResumes', 'SalvageResume', '__proto__', 'constructor', 'prototype']) {
      // Parsed from text, so that `__proto__` is an own key as it is in a file.
      const conductor: unknown = JSON.parse(`{"enabled":true,"salvageResume":true,"${key}":true}`);
      expect(parseInstallation(fileWith(conductor))).toEqual({
        ok: false,
        errors: ['policy.conductor: unknown key'],
      });
      expect(resolveConductorPolicy({ conductor } as never)).toEqual(DEFAULT_CONDUCTOR_POLICY);
    }
  });

  it('writes the setting back as the file has it, and byte-identical without the key when the file has none', () => {
    const rewrite = (value: unknown): string => {
      const parsed = parseInstallation(value);
      if (!parsed.ok || !isFleetInstallationV2(parsed.installation)) {
        throw new Error(`expected a valid version 2 file: ${JSON.stringify(parsed)}`);
      }
      return writeInstallationV2(parsed.installation);
    };
    for (const conductor of [{ enabled: true }, { enabled: true, salvageResume: true }, { enabled: true, salvageResume: false }]) {
      const written = rewrite(fileWith(conductor));
      const document = JSON.parse(written) as { policy?: { conductor?: unknown } };
      expect(document.policy?.conductor).toStrictEqual(conductor);
      expect(rewrite(document)).toBe(written);
    }
    expect(rewrite(fileWith({ enabled: true }))).not.toContain('salvageResume');
  });
});
