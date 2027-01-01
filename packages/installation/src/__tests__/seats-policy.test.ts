import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetInstallationV2 } from '../types.js';
import { loadInstallation, requireValidInstallationModel } from '../load.js';
import { parseInstallation } from '../parse.js';
import {
  DEFAULT_SEATS_POLICY,
  SEATS_POLICY_KEYS,
  readSeatsPolicyBlock,
  resolveSeatsPolicy,
} from '../seats-policy.js';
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

function withSeats(block: unknown): unknown {
  return {
    ...validV2,
    policy: { ...validV2.policy, seats: block },
  };
}

describe('policy.seats (SR2)', () => {
  it('accepts well-formed blocks', () => {
    const blocks = [
      {},
      { rotate: [] },
      { rotate: ['first-pass', 'fix', 'review'] },
      { rotate: ['pre-merge', 'review', 'fix', 'first-pass'], cooldownMinutes: 0, observationCooldownMinutes: 1440 },
      { cooldownMinutes: 1440 },
    ];
    for (const block of blocks) {
      const parsed = parseV2Fixture(withSeats(block));
      expect(parsed.policy?.seats).toEqual(block);
    }
  });

  it('resolves an absent block to the default', () => {
    expect(resolveSeatsPolicy(parseV2Fixture(validV2).policy)).toEqual({
      rotate: [],
      cooldownMinutes: 60,
      observationCooldownMinutes: 0,
      restRefusedSeats: false,
      skipUnhealthySeatKeys: false,
      restAccountLimitedSeats: false,
    });
    expect(resolveSeatsPolicy(undefined)).toEqual(DEFAULT_SEATS_POLICY);
  });

  it('defaults fill only absent fields', () => {
    const cases: ReadonlyArray<{ block: object; expected: object }> = [
      { block: { cooldownMinutes: 15 }, expected: { rotate: [], cooldownMinutes: 15, observationCooldownMinutes: 0, restRefusedSeats: false, skipUnhealthySeatKeys: false, restAccountLimitedSeats: false } },
      { block: { rotate: ['review'] }, expected: { rotate: ['review'], cooldownMinutes: 60, observationCooldownMinutes: 0, restRefusedSeats: false, skipUnhealthySeatKeys: false, restAccountLimitedSeats: false } },
      { block: { observationCooldownMinutes: 30 }, expected: { rotate: [], cooldownMinutes: 60, observationCooldownMinutes: 30, restRefusedSeats: false, skipUnhealthySeatKeys: false, restAccountLimitedSeats: false } },
    ];
    for (const { block, expected } of cases) {
      const resolved = resolveSeatsPolicy({ seats: block });
      expect(resolved).toEqual(expected);
      expect(Object.keys(resolved)).toEqual(SEATS_POLICY_KEYS);
    }
  });

  it.each([
    { block: 'example', expected: ['policy.seats: must be an object'] },
    { block: [], expected: ['policy.seats: must be an object'] },
    { block: null, expected: ['policy.seats: must be an object'] },
    { block: 42, expected: ['policy.seats: must be an object'] },
    { block: { extra: 1 }, expected: ['policy.seats: unknown key'] },
    { block: { rotate: 'review' }, expected: ['policy.seats.rotate: must be a list of distinct roles from first-pass, fix, review, pre-merge'] },
    { block: { rotate: ['review', 'review'] }, expected: ['policy.seats.rotate: must be a list of distinct roles from first-pass, fix, review, pre-merge'] },
    { block: { rotate: ['implementer'] }, expected: ['policy.seats.rotate: must be a list of distinct roles from first-pass, fix, review, pre-merge'] },
    { block: { rotate: ['first-pass', 1] }, expected: ['policy.seats.rotate: must be a list of distinct roles from first-pass, fix, review, pre-merge'] },
    { block: { rotate: [null] }, expected: ['policy.seats.rotate: must be a list of distinct roles from first-pass, fix, review, pre-merge'] },
    { block: { cooldownMinutes: -1 }, expected: ['policy.seats.cooldownMinutes: must be an integer from 0 to 1440'] },
    { block: { cooldownMinutes: 1441 }, expected: ['policy.seats.cooldownMinutes: must be an integer from 0 to 1440'] },
    { block: { cooldownMinutes: 1.5 }, expected: ['policy.seats.cooldownMinutes: must be an integer from 0 to 1440'] },
    { block: { cooldownMinutes: '60' }, expected: ['policy.seats.cooldownMinutes: must be an integer from 0 to 1440'] },
    { block: { cooldownMinutes: Number.NaN }, expected: ['policy.seats.cooldownMinutes: must be an integer from 0 to 1440'] },
    { block: { observationCooldownMinutes: -1 }, expected: ['policy.seats.observationCooldownMinutes: must be an integer from 0 to 1440'] },
    { block: { observationCooldownMinutes: 2000 }, expected: ['policy.seats.observationCooldownMinutes: must be an integer from 0 to 1440'] },
  ])('refuses $block', ({ block, expected }) => {
    const result = parseInstallation(withSeats(block));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual(expected);
    }
  });

  it('errors never echo a value', () => {
    const blocks = [
      { rotate: ['XYZZY-role'] },
      { XYZZY_key: 1 },
      { cooldownMinutes: 'XYZZY' },
    ];
    for (const block of blocks) {
      const result = parseInstallation(withSeats(block));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        for (const error of result.errors) {
          expect(error).not.toContain('XYZZY');
        }
      }
    }
  });

  it('round-trips through the writer', () => {
    const blocks = [
      {},
      { rotate: [] },
      { rotate: ['first-pass', 'fix', 'review'] },
      { rotate: ['pre-merge', 'review', 'fix', 'first-pass'], cooldownMinutes: 0, observationCooldownMinutes: 1440 },
      { cooldownMinutes: 1440 },
    ];
    for (const block of blocks) {
      const parsed = parseV2Fixture(withSeats(block));
      const written = writeInstallationV2(parsed);
      expect(parseInstallation(JSON.parse(written))).toEqual({
        ok: true,
        installation: parsed,
      });
      const writtenPolicy = JSON.parse(written).policy as Record<string, unknown>;
      expect(Object.keys(writtenPolicy).at(-1)).toBe('seats');
    }
    const writtenWithoutSeats = writeInstallationV2(parseV2Fixture(validV2));
    expect(Object.hasOwn(JSON.parse(writtenWithoutSeats).policy, 'seats')).toBe(false);
    const writtenDefault = writeInstallationV2(parseV2Fixture(withSeats({ cooldownMinutes: 15 })));
    const writtenBlock = JSON.parse(writtenDefault).policy as { seats: Record<string, unknown> };
    expect(Object.keys(writtenBlock.seats)).toEqual(['cooldownMinutes']);
  });

  it('writes policy block keys in a fixed order', () => {
    const parsed = parseV2Fixture(withSeats({ restAccountLimitedSeats: false, skipUnhealthySeatKeys: false, observationCooldownMinutes: 5, rotate: ['fix'], cooldownMinutes: 10 }));
    const written = JSON.parse(writeInstallationV2(parsed)).policy as { seats: Record<string, unknown> };
    expect(Object.keys(written.seats)).toEqual(['rotate', 'cooldownMinutes', 'observationCooldownMinutes', 'skipUnhealthySeatKeys', 'restAccountLimitedSeats']);
    const both = parseV2Fixture({
      ...validV2,
      policy: { ...validV2.policy, telemetry: { enabled: false }, seats: {} },
    });
    const writtenBoth = JSON.parse(writeInstallationV2(both)).policy as Record<string, unknown>;
    expect(Object.keys(writtenBoth).slice(-2)).toEqual(['telemetry', 'seats']);
  });

  it('carries the seats section into the derived model and refuses it on a v1 file', () => {
    const model = requireValidInstallationModel(
      parseV2Fixture(withSeats({ cooldownMinutes: 5 })),
    );
    expect(model.policy?.seats).toEqual({ cooldownMinutes: 5 });
    const result = parseInstallation({
      schemaVersion: 1,
      policy: { seats: {} },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('installation: unknown key');
    }
  });

  it('fails closed to the default for bypassed blocks', () => {
    const bypassing = [
      { seats: { rotate: ['x'] } },
      { seats: null },
      { seats: { cooldownMinutes: 5000 } },
      { seats: { extra: 1 } },
      'example',
    ];
    for (const policy of bypassing) {
      expect(resolveSeatsPolicy(policy)).toEqual(DEFAULT_SEATS_POLICY);
    }
    const throwingGetter = {
      get seats(): never {
        throw new Error('boom');
      },
    };
    expect(resolveSeatsPolicy(throwingGetter)).toEqual(DEFAULT_SEATS_POLICY);
  });

  it('pins loadInstallation + resolveSeatsPolicy for policy.seats fixtures and refuses malformed files', () => {
    const directory = mkdtempSync(join(tmpdir(), 'seats-policy-'));
    try {
      const file = join(directory, 'fleet.json');
      const valid = withSeats({
        rotate: ['first-pass', 'fix', 'review', 'pre-merge'],
        cooldownMinutes: 30,
        observationCooldownMinutes: 10,
        restRefusedSeats: false,
      });
      writeFileSync(file, JSON.stringify(valid), 'utf8');
      const loaded = loadInstallation({ file, env: {} });
      expect(loaded.status).toBe('loaded');
      if (loaded.status === 'loaded') {
        expect(resolveSeatsPolicy(loaded.model.policy)).toEqual({
          rotate: ['first-pass', 'fix', 'review', 'pre-merge'],
          cooldownMinutes: 30,
          observationCooldownMinutes: 10,
          restRefusedSeats: false,
          skipUnhealthySeatKeys: false,
          restAccountLimitedSeats: false,
        });
      }
      const invalid = withSeats({ rotate: ['unknown-role'] });
      writeFileSync(file, JSON.stringify(invalid), 'utf8');
      const refused = loadInstallation({ file, env: {} });
      expect(refused.status).toBe('invalid');
      if (refused.status === 'invalid') {
        expect(refused.errors).toEqual([
          'policy.seats.rotate: must be a list of distinct roles from first-pass, fix, review, pre-merge',
        ]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns fresh, frozen results', () => {
    const input = { seats: { rotate: ['fix'] } };
    const first = resolveSeatsPolicy(input);
    const second = resolveSeatsPolicy(input);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.rotate).not.toBe(second.rotate);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.rotate)).toBe(true);
    const source: { rotate?: string[] } = {};
    const resolved = resolveSeatsPolicy({ seats: source });
    source.rotate = ['first-pass'];
    expect(resolved.rotate).toEqual([]);
    const emptyOne = resolveSeatsPolicy(undefined);
    const emptyTwo = resolveSeatsPolicy(undefined);
    expect(emptyOne).not.toBe(emptyTwo);
    expect(Object.isFrozen(emptyOne)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SEATS_POLICY)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SEATS_POLICY.rotate)).toBe(true);
  });

  it('resolves skipUnhealthySeatKeys to false by default', () => {
    expect(DEFAULT_SEATS_POLICY.skipUnhealthySeatKeys).toBe(false);
    expect(resolveSeatsPolicy(undefined).skipUnhealthySeatKeys).toBe(false);
    expect(resolveSeatsPolicy({}).skipUnhealthySeatKeys).toBe(false);
    expect(resolveSeatsPolicy({ seats: {} }).skipUnhealthySeatKeys).toBe(false);
    expect(resolveSeatsPolicy({ seats: { cooldownMinutes: 15 } }).skipUnhealthySeatKeys).toBe(false);
    expect(resolveSeatsPolicy({ seats: { restRefusedSeats: true } }).skipUnhealthySeatKeys).toBe(false);
    expect(SEATS_POLICY_KEYS).toContain('skipUnhealthySeatKeys');
    expect(Object.keys(resolveSeatsPolicy({ seats: {} }))).toEqual(SEATS_POLICY_KEYS);
    expect(parseV2Fixture(validV2).policy?.seats).toBeUndefined();
  });

  it('refuses a non-boolean skipUnhealthySeatKeys', () => {
    const expected = ['policy.seats.skipUnhealthySeatKeys: must be a boolean'];
    for (const value of ['true', 1, null, [], {}]) {
      expect(readSeatsPolicyBlock({ skipUnhealthySeatKeys: value })).toEqual({ ok: false, errors: expected });
      expect(parseInstallation(withSeats({ skipUnhealthySeatKeys: value }))).toEqual({
        ok: false,
        errors: expected,
      });
    }
    expect(() => parseInstallation(withSeats({ skipUnhealthySeatKeys: 'true' }))).not.toThrow();
  });

  it('keeps an explicit true', () => {
    expect(readSeatsPolicyBlock({ skipUnhealthySeatKeys: true, restRefusedSeats: false })).toEqual({
      ok: true,
      policy: { skipUnhealthySeatKeys: true, restRefusedSeats: false },
    });
    const parsed = parseV2Fixture(withSeats({ skipUnhealthySeatKeys: true }));
    expect(parsed.policy?.seats?.skipUnhealthySeatKeys).toBe(true);
    expect(resolveSeatsPolicy(parsed.policy).skipUnhealthySeatKeys).toBe(true);
    const written = JSON.parse(writeInstallationV2(parsed)) as {
      policy: { seats: Record<string, unknown> };
    };
    expect(written.policy.seats.skipUnhealthySeatKeys).toBe(true);
    expect(parseInstallation(written).ok).toBe(true);

    const directory = mkdtempSync(join(tmpdir(), 'seats-policy-skip-'));
    try {
      const file = join(directory, 'fleet.json');
      writeFileSync(file, JSON.stringify(withSeats({ skipUnhealthySeatKeys: true })), 'utf8');
      const loaded = loadInstallation({ file, env: {} });
      expect(loaded.status).toBe('loaded');
      if (loaded.status === 'loaded') {
        expect(resolveSeatsPolicy(loaded.model.policy).skipUnhealthySeatKeys).toBe(true);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resolves restAccountLimitedSeats to false by default', () => {
    expect(DEFAULT_SEATS_POLICY.restAccountLimitedSeats).toBe(false);
    expect(resolveSeatsPolicy(undefined).restAccountLimitedSeats).toBe(false);
    expect(resolveSeatsPolicy({}).restAccountLimitedSeats).toBe(false);
    expect(resolveSeatsPolicy({ seats: {} }).restAccountLimitedSeats).toBe(false);
    expect(resolveSeatsPolicy({ seats: { cooldownMinutes: 15 } }).restAccountLimitedSeats).toBe(false);
    expect(resolveSeatsPolicy({ seats: { restRefusedSeats: true } }).restAccountLimitedSeats).toBe(false);
    expect(SEATS_POLICY_KEYS).toContain('restAccountLimitedSeats');
    expect(Object.keys(resolveSeatsPolicy({ seats: {} }))).toEqual(SEATS_POLICY_KEYS);
    expect(parseV2Fixture(validV2).policy?.seats).toBeUndefined();
  });

  it('refuses a non-boolean restAccountLimitedSeats', () => {
    const expected = ['policy.seats.restAccountLimitedSeats: must be a boolean'];
    for (const value of ['true', 1, null, [], {}]) {
      expect(readSeatsPolicyBlock({ restAccountLimitedSeats: value })).toEqual({ ok: false, errors: expected });
      expect(parseInstallation(withSeats({ restAccountLimitedSeats: value }))).toEqual({
        ok: false,
        errors: expected,
      });
    }
    expect(() => parseInstallation(withSeats({ restAccountLimitedSeats: 'true' }))).not.toThrow();
  });

  it('keeps an explicit restAccountLimitedSeats', () => {
    expect(readSeatsPolicyBlock({ restAccountLimitedSeats: true, restRefusedSeats: false })).toEqual({
      ok: true,
      policy: { restAccountLimitedSeats: true, restRefusedSeats: false },
    });
    const parsed = parseV2Fixture(withSeats({ restAccountLimitedSeats: true }));
    expect(parsed.policy?.seats?.restAccountLimitedSeats).toBe(true);
    expect(resolveSeatsPolicy(parsed.policy).restAccountLimitedSeats).toBe(true);
    const written = JSON.parse(writeInstallationV2(parsed)) as {
      policy: { seats: Record<string, unknown> };
    };
    expect(written.policy.seats.restAccountLimitedSeats).toBe(true);
    expect(parseInstallation(written).ok).toBe(true);

    const directory = mkdtempSync(join(tmpdir(), 'seats-policy-rest-account-'));
    try {
      const file = join(directory, 'fleet.json');
      writeFileSync(file, JSON.stringify(withSeats({ restAccountLimitedSeats: true })), 'utf8');
      const loaded = loadInstallation({ file, env: {} });
      expect(loaded.status).toBe('loaded');
      if (loaded.status === 'loaded') {
        expect(resolveSeatsPolicy(loaded.model.policy).restAccountLimitedSeats).toBe(true);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('policy.seats hostile input at the decoded boundary', () => {
  // The installation text holding policy.seats is decoded once, at the boundary, by the
  // existing loader/parser and readSeatsPolicyBlock; every later read uses that decoded value.
  // Parsed text can hold no accessor and no trap, so none is constructed here.
  // Every refusal below is a typed result, never a named thrown error: parseInstallation and
  // readSeatsPolicyBlock refuse with { ok: false }, and loadInstallation refuses with
  // { status: 'invalid' }.
  //
  // A default-only `false` assertion would still pass if the resolver were replaced by a
  // constant `false`; it is paired with `keeps an explicit true` and
  // `refuses a non-boolean skipUnhealthySeatKeys`. A positive accept assertion alone would
  // still pass if the validator were replaced by an identity function; each refusal test
  // asserts its exact fixed error, so neither a constant nor an identity passes this suite.
  // prove each fix by breaking the code and watching the test fail, then restore it, and say which you proved this way.

  it('bounded bytes: input over the 1 MiB installation file limit is refused before parsing with a typed invalid result', () => {
    const directory = mkdtempSync(join(tmpdir(), 'seats-policy-cap-'));
    try {
      const file = join(directory, 'fleet.json');
      const text = JSON.stringify(withSeats({ skipUnhealthySeatKeys: true })) + ' '.repeat(1024 * 1024);
      writeFileSync(file, text, 'utf8');
      expect(() => loadInstallation({ file, env: {} })).not.toThrow();
      expect(loadInstallation({ file, env: {} })).toEqual({
        status: 'invalid',
        file,
        errors: [`${file}: unreadable`],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('schema validation: text that does not parse is refused with a typed invalid result', () => {
    const directory = mkdtempSync(join(tmpdir(), 'seats-policy-json-'));
    try {
      const file = join(directory, 'fleet.json');
      writeFileSync(file, '{ "policy": { "seats": { "skipUnhealthySeatKeys": true ', 'utf8');
      expect(() => loadInstallation({ file, env: {} })).not.toThrow();
      expect(loadInstallation({ file, env: {} })).toEqual({
        status: 'invalid',
        file,
        errors: [`${file}: invalid JSON`],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('schema validation: a missing required field is refused with a typed { ok: false } result', () => {
    const missingForge: Record<string, unknown> = {
      ...(withSeats({ skipUnhealthySeatKeys: true }) as Record<string, unknown>),
    };
    delete missingForge.forge;
    expect(parseInstallation(missingForge)).toEqual({ ok: false, errors: ['forge: required'] });
  });

  it('schema validation: a null block and a wrong type are refused with typed { ok: false } results', () => {
    expect(readSeatsPolicyBlock(null)).toEqual({
      ok: false,
      errors: ['policy.seats: must be an object'],
    });
    expect(readSeatsPolicyBlock({ skipUnhealthySeatKeys: 'true' })).toEqual({
      ok: false,
      errors: ['policy.seats.skipUnhealthySeatKeys: must be a boolean'],
    });
    expect(parseInstallation(withSeats(null))).toEqual({
      ok: false,
      errors: ['policy.seats: must be an object'],
    });
    expect(parseInstallation(withSeats({ skipUnhealthySeatKeys: 1 }))).toEqual({
      ok: false,
      errors: ['policy.seats.skipUnhealthySeatKeys: must be a boolean'],
    });
  });

  it('exact keys: an unknown key is refused with a typed { ok: false } result', () => {
    const block = { skipUnhealthySeatKeys: true, unexpected: 1 };
    const expected = { ok: false, errors: ['policy.seats: unknown key'] };
    expect(readSeatsPolicyBlock(block)).toEqual(expected);
    expect(parseInstallation(withSeats(block))).toEqual(expected);
  });

  it('reserved keys: __proto__, constructor and prototype are refused with the typed { ok: false } unknown-key error', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const block: unknown = JSON.parse(
        `{"skipUnhealthySeatKeys":true,"${key}":{"skipUnhealthySeatKeys":false}}`,
      );
      const expected = { ok: false, errors: ['policy.seats: unknown key'] };
      expect(readSeatsPolicyBlock(block)).toEqual(expected);
      expect(parseInstallation(withSeats(block))).toEqual(expected);
    }
  });

  it('array-like object where an array is declared: rotate is refused with a typed { ok: false } result', () => {
    const block = { skipUnhealthySeatKeys: true, rotate: { 0: 'fix', length: 1 } };
    const expected = {
      ok: false,
      errors: ['policy.seats.rotate: must be a list of distinct roles from first-pass, fix, review, pre-merge'],
    };
    expect(readSeatsPolicyBlock(block)).toEqual(expected);
    expect(parseInstallation(withSeats(block))).toEqual(expected);
  });
});
