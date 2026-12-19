import { describe, expect, it } from 'vitest';

import {
  assessConfigHealth,
  deriveInstallationModel,
  isFleetInstallationV2,
  parseInstallation,
  writeInstallationV2,
} from '../index.js';

/** A minimal v2 file: two implementer/fix seats and one reviewer. */
function fixture(step: Record<string, unknown> = {}, seat: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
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
      { id: 'a', tool: 'opencode', model: 'acme/alpha-1', roles: ['implementer'], costClass: 'paid', ...seat },
      { id: 'b', tool: 'opencode', model: 'acme/gamma-1', roles: ['implementer'], costClass: 'paid' },
      { id: 'rev', tool: 'opencode', model: 'acme/beta-1', roles: ['reviewer'], costClass: 'paid' },
    ],
    chains: {
      implementer: [{ seatId: 'a', ...step }, { seatId: 'b' }],
      fix: [{ seatId: 'b' }],
      reviewer: [{ seatId: 'rev' }],
    },
    ...extra,
  };
}

function parsed(value: unknown) {
  const result = parseInstallation(value);
  if (!result.ok || !isFleetInstallationV2(result.installation)) {
    throw new Error(result.ok ? 'not v2' : result.errors.join('; '));
  }
  return result.installation;
}

function errorsOf(value: unknown): string {
  const result = parseInstallation(value);
  return result.ok ? '' : result.errors.join('; ');
}

const UNTIL = '2027-01-01T00:00:00Z';

describe('seat availability fields', () => {
  it('parses, derives and round-trips the step and seat fields', () => {
    const step = { state: 'inactive', priority: 2, weight: 3, reason: 'quota spent', until: UNTIL };
    const raw = fixture(step, { state: 'inactive', reason: 'owner-off', until: UNTIL });
    const installation = parsed(raw);
    expect(installation.chains?.implementer?.[0]).toEqual({ seatId: 'a', ...step });
    expect(installation.seats?.[0]).toMatchObject({ state: 'inactive', reason: 'owner-off', until: UNTIL });
    const derived = deriveInstallationModel(installation);
    expect(derived.model.seats?.[0]).toMatchObject({ state: 'inactive', reason: 'owner-off', until: UNTIL });
    expect(derived.model.chains?.implementer?.[0]).toEqual({ seatId: 'a', ...step });
    expect(parsed(JSON.parse(writeInstallationV2(installation)))).toEqual(installation);
  });

  it('leaves a file without the fields exactly as before', () => {
    const raw = fixture();
    const installation = parsed(raw);
    expect(installation.seats).toStrictEqual(raw.seats);
    expect(installation.chains).toStrictEqual(raw.chains);
    expect(JSON.parse(writeInstallationV2(installation))).toStrictEqual(raw);
    const { model } = deriveInstallationModel(installation);
    expect(model.seats).toStrictEqual(raw.seats);
    expect(model.chains).toStrictEqual(raw.chains);
    const chain = (role: string) => ({ role, severity: 'ok', steps: role === 'implementer' ? 2 : 1, usable: role === 'implementer' ? 2 : 1, unavailable: [] });
    expect(assessConfigHealth(model, '2026-12-01T00:00:00Z').chains).toStrictEqual(['implementer', 'fix', 'reviewer'].map(chain));
  });

  it.each(['2027-02-30T00:00:00Z', '2027-04-31T00:00:00Z', '2027-02-29T00:00:00+01:00', '2027-13-01T00:00:00Z'])(
    'refuses the impossible date %s',
    (until) => {
      expect(errorsOf(fixture({ state: 'inactive', until }))).toContain('chains.implementer[0].until');
    },
  );

  it('accepts a leap day', () => {
    expect(errorsOf(fixture({ state: 'inactive', until: '2028-02-29T12:00:00Z' }))).toBe('');
  });

  it('keeps an inactive seat inactive when the instant asked about cannot be read', () => {
    const { model } = deriveInstallationModel(parsed(fixture({ state: 'inactive', until: UNTIL })));
    const implementer = assessConfigHealth(model, 'not a time').chains.find((chain) => chain.role === 'implementer');
    expect(implementer).toMatchObject({ usable: 1 });
  });

  it.each(['2027-01-01', '0', '2027-02-30T00:00:00Z'])(
    'keeps an inactive step inactive in config health when until is malformed (%s)',
    (until) => {
      const { model } = deriveInstallationModel(parsed(fixture()));
      const changed = {
        ...model,
        chains: {
          ...model.chains,
          implementer: model.chains?.implementer?.map((step, index) =>
            index === 0 ? { ...step, state: 'inactive' as const, until } : step,
          ),
        },
      };
      const implementer = assessConfigHealth(changed, '2027-02-01T00:00:00Z').chains.find(
        (chain) => chain.role === 'implementer',
      );
      expect(implementer).toMatchObject({ usable: 1 });
    },
  );

  it.each([
    [{ state: 'off' }, 'chains.implementer[0].state'],
    [{ priority: -1 }, 'chains.implementer[0].priority'],
    [{ priority: 1.5 }, 'chains.implementer[0].priority'],
    [{ weight: 0 }, 'chains.implementer[0].weight'],
    [{ weight: 101 }, 'chains.implementer[0].weight'],
    [{ reason: 'why' }, 'chains.implementer[0].reason'],
    [{ until: UNTIL }, 'chains.implementer[0].until'],
    [{ state: 'inactive', until: '2027-01-01' }, 'chains.implementer[0].until'],
    [{ state: 'inactive', reason: 'line\nbreak' }, 'chains.implementer[0].reason'],
  ])('refuses the step %j', (step, path) => {
    expect(errorsOf(fixture(step))).toContain(path);
  });

  it.each([
    [{ state: 'trial' }, 'seats[0].state'],
    [{ reason: 'why' }, 'seats[0].reason'],
    [{ priority: 1 }, 'seats[0]'],
  ])('refuses the seat %j', (seat, path) => {
    expect(errorsOf(fixture({}, seat))).toContain(path);
  });

  it('accepts an escalation seat that is inactive and out of the fix chain', () => {
    const policy = { policy: { conductor: { enabled: true, escalationSeat: 'a' } } };
    expect(errorsOf(fixture({}, {}, policy))).toContain('escalation-seat-not-in-fix-chain');
    expect(errorsOf(fixture({}, { state: 'inactive' }, policy))).toBe('');
  });

  it('counts an inactive seat as unusable only while it is inactive', () => {
    const chainOf = (step: Record<string, unknown>, nowIso: string) => {
      const derived = deriveInstallationModel(parsed(fixture(step)));
      return assessConfigHealth(derived.model, nowIso).chains.find((chain) => chain.role === 'implementer');
    };
    const step = { state: 'inactive', until: UNTIL };
    expect(chainOf(step, '2026-12-01T00:00:00Z')).toMatchObject({ usable: 1, severity: 'ok', unavailable: [] });
    expect(chainOf(step, '2027-02-01T00:00:00Z')).toMatchObject({ usable: 2, severity: 'ok' });
  });

  it.each(['seat', 'step'])('never counts a %s with an unknown state as usable', (where) => {
    const { model } = deriveInstallationModel(parsed(fixture()));
    const bogus = <T extends object>(entry: T, index: number): T => (index === 0 ? { ...entry, state: 'bogus' } : entry);
    const changed =
      where === 'seat'
        ? { ...model, seats: model.seats?.map(bogus) }
        : { ...model, chains: { ...model.chains, implementer: model.chains?.implementer?.map(bogus) } };
    expect(assessConfigHealth(changed).chains[0]).toMatchObject({
      usable: 1,
      unavailable: [{ seatId: 'a', reason: 'unreadable' }],
    });
  });

  it('reports a chain with no active seat as an error', () => {
    const derived = deriveInstallationModel(parsed(fixture({}, { state: 'inactive' }, {
      chains: { implementer: [{ seatId: 'a' }], reviewer: [{ seatId: 'rev' }] },
    })));
    expect(assessConfigHealth(derived.model).chains[0]).toMatchObject({
      severity: 'error',
      usable: 0,
      unavailable: [{ seatId: 'a', reason: 'inactive' }],
    });
  });
});
