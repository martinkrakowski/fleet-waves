/**
 * APIRV1c: the optional `reviewApiModel` field on v2 seats — valid values,
 * every refusal, the `V2_SEAT_KEYS` whitelist, derived-model exposure, the
 * writer round-trip, and the hostile-input shapes pinned by the brief.
 */

import { describe, expect, it } from 'vitest';

import { V2_SEAT_KEYS } from './keys.js';
import { deriveInstallationModel } from './model.js';
import { parseInstallation } from './parse.js';
import type { FleetInstallationV2 } from './types.js';
import { writeInstallationV2 } from './write.js';

const BASE_SEAT = {
  id: 'reviewer',
  tool: 'opencode',
  model: 'example-provider/example-model',
  roles: ['reviewer'],
  costClass: 'plan-quota',
};

const BASE = {
  schemaVersion: 2,
  forge: { mode: 'none' },
  tools: ['opencode'],
  hosts: {
    lane: {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: { kind: 'opencode', port: 46000 },
    },
  },
};

function withSeat(seat: unknown): unknown {
  return { ...BASE, seats: [seat] };
}

function parseSeat(seat: unknown) {
  return parseInstallation(withSeat(seat));
}

describe('reviewApiModel on v2 seats', () => {
  it('omits reviewApiModel when absent on parsed seat and derived model', () => {
    const result = parseSeat({ ...BASE_SEAT });
    expect(result.ok).toBe(true);
    if (!result.ok || result.installation.schemaVersion !== 2) {
      return;
    }
    const seat = result.installation.seats?.[0];
    expect(seat).toBeDefined();
    expect(Object.hasOwn(seat ?? {}, 'reviewApiModel')).toBe(false);
    const outcome = deriveInstallationModel(result.installation);
    const derived = outcome.model.seats?.[0];
    expect(derived).toBeDefined();
    expect(Object.hasOwn(derived ?? {}, 'reviewApiModel')).toBe(false);
  });

  it('parses and exposes a valid reviewApiModel on SeatSection and SeatModel', () => {
    const result = parseInstallation({
      ...BASE,
      seats: [
        { ...BASE_SEAT, reviewApiModel: 'openai/gpt-6-luna' },
        {
          ...BASE_SEAT,
          id: 'second',
          reviewApiModel: 'anthropic/claude-sonnet-4:latest',
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok || result.installation.schemaVersion !== 2) {
      return;
    }
    expect(result.installation.seats?.map((seat) => seat.reviewApiModel)).toEqual([
      'openai/gpt-6-luna',
      'anthropic/claude-sonnet-4:latest',
    ]);
    const outcome = deriveInstallationModel(result.installation);
    expect(outcome.model.seats?.map((seat) => seat.reviewApiModel)).toEqual([
      'openai/gpt-6-luna',
      'anthropic/claude-sonnet-4:latest',
    ]);
  });

  it('round-trips reviewApiModel through writeInstallationV2 and parseInstallation', () => {
    const first = parseSeat({ ...BASE_SEAT, reviewApiModel: 'openai/gpt-6-luna' });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const text = writeInstallationV2(first.installation as FleetInstallationV2);
    const written = JSON.parse(text) as { seats: Array<Record<string, unknown>> };
    expect(written.seats[0]?.reviewApiModel).toBe('openai/gpt-6-luna');
    const second = parseInstallation(JSON.parse(text));
    expect(second.ok).toBe(true);
    if (!second.ok || second.installation.schemaVersion !== 2) {
      return;
    }
    expect(second.installation.seats?.[0]?.reviewApiModel).toBe('openai/gpt-6-luna');
  });

  it('accepts reviewApiModel at exactly 128 characters', () => {
    const value = 'a'.repeat(128);
    const result = parseSeat({ ...BASE_SEAT, reviewApiModel: value });
    expect(result.ok).toBe(true);
    if (result.ok && result.installation.schemaVersion === 2) {
      expect(result.installation.seats?.[0]?.reviewApiModel).toBe(value);
    }
  });

  it('accepts reviewApiModel in V2_SEAT_KEYS while still refusing unknown seat keys', () => {
    expect(V2_SEAT_KEYS).toContain('reviewApiModel');
    const result = parseSeat({ ...BASE_SEAT, reviewApiModel: 'openai/gpt-6-luna', bogus: 'x' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual(['seats[0]: unknown key']);
    }
  });

  it('refuses accessor and throwing getter on reviewApiModel without invoking it', () => {
    let calls = 0;
    const seat = {
      ...BASE_SEAT,
      get reviewApiModel(): string {
        calls += 1;
        throw new Error('getter must not run');
      },
    };
    const result = parseSeat(seat);
    expect(calls).toBe(0);
    expect(result).toEqual({
      ok: false,
      errors: ['seats[0].reviewApiModel: must be a plain data property'],
    });
  });

  it('refuses null and non-string reviewApiModel values', () => {
    for (const value of [null, 123, true, {}, []]) {
      const result = parseSeat({ ...BASE_SEAT, reviewApiModel: value });
      expect(result).toEqual({
        ok: false,
        errors: ['seats[0].reviewApiModel: must be a non-empty string'],
      });
    }
  });

  it('refuses empty and whitespace-only reviewApiModel values', () => {
    for (const value of ['', '   ']) {
      const result = parseSeat({ ...BASE_SEAT, reviewApiModel: value });
      expect(result).toEqual({
        ok: false,
        errors: ['seats[0].reviewApiModel: must be a non-empty string'],
      });
    }
  });

  it('refuses leading and trailing whitespace including space, tab, newline, and non-breaking space on reviewApiModel', () => {
    const padded = [
      ' openai/gpt-6-luna',
      'openai/gpt-6-luna ',
      'openai/gpt-6-luna\t',
      'openai/gpt-6-luna\n',
      'openai/gpt-6-luna\u00a0',
    ];
    for (const value of padded) {
      const result = parseSeat({ ...BASE_SEAT, reviewApiModel: value });
      expect(result).toEqual({
        ok: false,
        errors: ['seats[0].reviewApiModel: must not have leading or trailing whitespace'],
      });
      expect(JSON.stringify(result)).not.toContain(value);
    }
  });

  it('treats an own reviewApiModel property set to undefined as absent, and drops it through JSON', () => {
    const result = parseSeat({ ...BASE_SEAT, reviewApiModel: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.installation.schemaVersion).toBe(2);
    if (result.installation.schemaVersion !== 2) {
      return;
    }
    expect(Object.hasOwn(result.installation.seats?.[0] ?? {}, 'reviewApiModel')).toBe(false);
    const outcome = deriveInstallationModel(result.installation);
    expect(Object.hasOwn(outcome.model.seats?.[0] ?? {}, 'reviewApiModel')).toBe(false);

    const jsonSeat = JSON.parse(
      JSON.stringify({ ...BASE_SEAT, reviewApiModel: undefined }),
    ) as unknown;
    expect(Object.hasOwn(jsonSeat as object, 'reviewApiModel')).toBe(false);
    const jsonResult = parseSeat(jsonSeat);
    expect(jsonResult.ok).toBe(true);
    if (!jsonResult.ok) {
      return;
    }
    expect(jsonResult.installation.schemaVersion).toBe(2);
    if (jsonResult.installation.schemaVersion !== 2) {
      return;
    }
    const parsedSeat = jsonResult.installation.seats?.[0];
    expect(Object.hasOwn(parsedSeat ?? {}, 'reviewApiModel')).toBe(false);
  });

  it('refuses reviewApiModel longer than 128 characters', () => {
    const result = parseSeat({ ...BASE_SEAT, reviewApiModel: 'a'.repeat(129) });
    expect(result).toEqual({
      ok: false,
      errors: ['seats[0].reviewApiModel: must be at most 128 characters'],
    });
  });

  it('refuses secret-shaped reviewApiModel without echoing the value', () => {
    const secret = `sk-${'A'.repeat(24)}`;
    const result = parseSeat({ ...BASE_SEAT, reviewApiModel: secret });
    expect(result).toEqual({
      ok: false,
      errors: ['seats[0].reviewApiModel: must not contain secret-shaped text'],
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('refuses openrouter and opencode prefixed reviewApiModel values', () => {
    const message =
      'seats[0].reviewApiModel: must be a bare provider model id (not model ids with the `openrouter` prefix or model ids with the `opencode` prefix)';
    for (const value of [
      'openrouter/openai/gpt-6-luna',
      'OpenRouter/openai/gpt-6-luna',
      'opencode/openai/gpt-6-luna',
      'OPENCODE/openai/gpt-6-luna',
    ]) {
      const result = parseSeat({ ...BASE_SEAT, reviewApiModel: value });
      expect(result).toEqual({ ok: false, errors: [message] });
      expect(JSON.stringify(result)).not.toContain(value);
    }
  });

  it('refuses reviewApiModel values outside the allowed charset', () => {
    const message =
      'seats[0].reviewApiModel: must match ^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$';
    for (const value of [
      'openai gpt-6-luna',
      'openai;gpt',
      'openai\ngpt',
      '-openai/gpt',
      '/openai/gpt',
    ]) {
      const result = parseSeat({ ...BASE_SEAT, reviewApiModel: value });
      expect(result).toEqual({ ok: false, errors: [message] });
      expect(JSON.stringify(result)).not.toContain(value);
    }
  });

  it('refuses non-array seats and non-object or sparse seat entries', () => {
    expect(parseInstallation({ ...BASE, seats: 'reviewer' })).toEqual({
      ok: false,
      errors: ['seats: must be an array'],
    });
    for (const entry of [null, 'reviewer', 7, []]) {
      expect(parseInstallation({ ...BASE, seats: [entry] })).toEqual({
        ok: false,
        errors: ['seats[0]: must be an object'],
      });
    }
    const sparse = new Array(1);
    expect(parseInstallation({ ...BASE, seats: sparse })).toEqual({
      ok: false,
      errors: ['seats[0]: must be an object'],
    });
  });

  it('ignores reviewApiModel inherited from the prototype chain', () => {
    const seat = Object.create({ reviewApiModel: 'openai/gpt-6-luna' }) as Record<string, unknown>;
    Object.assign(seat, BASE_SEAT);
    const result = parseSeat(seat);
    expect(result.ok).toBe(true);
    if (result.ok && result.installation.schemaVersion === 2) {
      expect(Object.hasOwn(result.installation.seats?.[0] ?? {}, 'reviewApiModel')).toBe(false);
    }
  });

  it('refuses prototype-polluting own keys on a seat as unknown keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const seat = JSON.parse(
        JSON.stringify({ ...BASE_SEAT }).replace(/\}$/, `,"${key}":{"x":1}}`),
      ) as unknown;
      const result = parseSeat(seat);
      expect(result).toEqual({ ok: false, errors: ['seats[0]: unknown key'] });
    }
  });

  it('refuses a Proxy seat whose descriptor trap throws', () => {
    const seat = new Proxy(
      { ...BASE_SEAT, reviewApiModel: 'openai/gpt-6-luna' },
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
      },
    );
    const result = parseSeat(seat);
    expect(result).toEqual({ ok: false, errors: ['installation: unreadable'] });
    expect(JSON.stringify(result)).not.toContain('trap');
  });

  it('refuses an array-like seats value with a lying length', () => {
    const arrayLike = { length: 1_000_000_000, 0: { ...BASE_SEAT } };
    expect(parseInstallation({ ...BASE, seats: arrayLike })).toEqual({
      ok: false,
      errors: ['seats: must be an array'],
    });
  });

  it('refuses null and undefined installation roots', () => {
    const expected = { ok: false, errors: ['installation: must be an object'] };
    expect(parseInstallation(null)).toEqual(expected);
    expect(parseInstallation(undefined)).toEqual(expected);
  });
});
