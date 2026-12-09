import { describe, expect, it } from 'vitest';

import { assessConfigHealth, assessOrdering, assessReaper, configHealthMessages } from '../config-health.js';
import { ORDERING_MAX_PROJECTS } from '../ordering-policy.js';

const seat = (id: string, extra: Record<string, unknown> = {}) => ({ id, tool: 'opencode', model: 'm', roles: ['implementer'], costClass: 'paid', ...extra });
const model = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 2,
  tools: ['opencode'],
  seats: [seat('a'), seat('b')],
  chains: { implementer: [{ seatId: 'a' }], fix: [{ seatId: 'a' }, { seatId: 'b' }] },
  policy: { conductor: { enabled: true, reaper: { enabled: true } } },
  ...over,
});

describe('assessConfigHealth chains', () => {
  it('reports every chain ok when each seat exists, is healthy and has a declared tool', () => {
    const health = assessConfigHealth(model());
    expect(health.chains.map((c) => [c.role, c.severity])).toEqual([['implementer', 'ok'], ['fix', 'ok']]);
    expect(health.reaper).toBe('enabled');
    expect(configHealthMessages(health)).toEqual({ warnings: [], errors: [] });
  });

  it('warns when a chain names a seat id that does not exist and others remain usable', () => {
    const health = assessConfigHealth(model({ chains: { fix: [{ seatId: 'retired' }, { seatId: 'a' }] } }));
    expect(health.chains[0]).toMatchObject({ role: 'fix', severity: 'warning', usable: 1, steps: 2, unavailable: [{ seatId: 'retired', reason: 'unknown-seat' }] });
    expect(configHealthMessages(health).warnings[0]).toContain('retired(unknown-seat)');
  });

  it('warns for a seat marked unhealthy and for a seat whose tool is not a declared tool', () => {
    const health = assessConfigHealth(
      model({ seats: [seat('a'), seat('b', { health: 'unhealthy' }), seat('c', { tool: 'gone' })], chains: { fix: [{ seatId: 'a' }, { seatId: 'b' }, { seatId: 'c' }] } }),
    );
    expect(health.chains[0]?.unavailable).toEqual([
      { seatId: 'b', reason: 'unhealthy' },
      { seatId: 'c', reason: 'no-provider' },
    ]);
    expect(health.chains[0]?.severity).toBe('warning');
  });

  it('is an error when no seat of the chain is usable', () => {
    const health = assessConfigHealth(model({ seats: [seat('a', { health: 'unhealthy' })], chains: { implementer: [{ seatId: 'a' }, { seatId: 'zz' }] } }));
    expect(health.chains[0]?.severity).toBe('error');
    expect(configHealthMessages(health).errors).toEqual(['chains.implementer: no usable seat (a(unhealthy),zz(unknown-seat))']);
  });

  it('cannot judge reachability without declared tools, so a healthy seat stays usable', () => {
    const health = assessConfigHealth(model({ tools: undefined }));
    expect(health.chains.every((c) => c.severity === 'ok')).toBe(true);
  });

  it('treats a declared empty tools list as no reachable provider, not as undeclared', () => {
    const health = assessConfigHealth(model({ tools: [] }));
    expect(health.chains.every((c) => c.severity === 'error' && c.unavailable.every((u) => u.reason === 'no-provider'))).toBe(true);
  });

  it('fails closed when the tools declaration is present but unreadable', () => {
    for (const tools of ['invalid', [1], [undefined], { 0: 'opencode' }]) {
      const health = assessConfigHealth(model({ tools }));
      expect(health.chains.every((c) => c.severity === 'error' && c.unavailable.every((u) => u.reason === 'unreadable'))).toBe(true);
    }
  });

  it('reports every role as an error when the chains container is not a record', () => {
    for (const chains of ['x', [], 3, null]) {
      const health = assessConfigHealth(model({ chains }));
      expect(health.chains.map((c) => c.severity)).toEqual(['error', 'error', 'error', 'error']);
    }
  });

  it('treats a non-array chain, a hole, a getter and a non-record seat as unreadable, never ok', () => {
    expect(assessConfigHealth(model({ chains: { fix: 'a' } })).chains[0]?.severity).toBe('error');
    expect(assessConfigHealth(model({ chains: { fix: [undefined] } })).chains[0]?.severity).toBe('error');
    // eslint-disable-next-line no-sparse-arrays
    expect(assessConfigHealth(model({ chains: { fix: [, { seatId: 'a' }] } })).chains[0]?.severity).toBe('error');
    const getter = { get seatId(): string { throw new Error('boom'); } };
    expect(assessConfigHealth(model({ chains: { fix: [getter] } })).chains[0]?.severity).toBe('error');
    expect(assessConfigHealth(model({ seats: [null] })).chains.every((c) => c.severity === 'error')).toBe(true);
  });

  it('refuses an enormous chain or seat list instead of walking it', () => {
    const steps = Array.from({ length: 100_000 }, () => ({ seatId: 'a' }));
    expect(assessConfigHealth(model({ chains: { fix: steps } })).chains[0]?.severity).toBe('error');
    const seats = Array.from({ length: 100_000 }, (_, i) => seat(`s${i}`));
    expect(assessConfigHealth(model({ seats })).chains.every((c) => c.severity === 'error')).toBe(true);
  });

  it('rejects an id that is not a plain token and survives a prototype-polluting key', () => {
    const polluted = JSON.parse('{"schemaVersion":2,"__proto__":{"chains":{"fix":[{"seatId":"a"}]}},"seats":[],"chains":{"fix":[{"seatId":"a b"}]}}');
    expect(assessConfigHealth(polluted).chains[0]?.unavailable[0]?.reason).toBe('unreadable');
    expect(assessConfigHealth({ schemaVersion: 2 }).chains).toEqual([]);
  });

  it('answers an empty assessment for a non-record, a proxy-free array, null and undefined', () => {
    for (const input of [undefined, null, [], 'x', 3]) {
      expect(assessConfigHealth(input)).toEqual({ chains: [], reaper: 'absent', ordering: [] });
    }
  });
});

describe('assessReaper', () => {
  it('reads absent, disabled and enabled', () => {
    expect(assessReaper(undefined)).toBe('absent');
    expect(assessReaper({})).toBe('absent');
    expect(assessReaper({ conductor: { enabled: true } })).toBe('absent');
    expect(assessReaper({ conductor: { reaper: { enabled: false } } })).toBe('disabled');
    expect(assessReaper({ conductor: { reaper: { enabled: true } } })).toBe('enabled');
  });

  it('is unreadable for a wrong primitive, a non-record section or a getter, never enabled', () => {
    expect(assessReaper({ conductor: { reaper: { enabled: 'yes' } } })).toBe('unreadable');
    expect(assessReaper({ conductor: { reaper: [] } })).toBe('unreadable');
    expect(assessReaper({ conductor: 'x' })).toBe('unreadable');
    expect(assessReaper('x')).toBe('unreadable');
    expect(assessReaper({ conductor: { reaper: { get enabled() { return true; } } } })).toBe('unreadable');
  });

  it('puts a worktree GC warning in the messages when the reaper is not enabled', () => {
    const messages = configHealthMessages(assessConfigHealth(model({ policy: {} })));
    expect(messages.warnings).toEqual(['worktree GC is off (policy.conductor.reaper absent)']);
  });
});

describe('assessOrdering', () => {
  it('reports nothing when the block is absent or valid', () => {
    expect(assessOrdering(undefined)).toEqual([]);
    expect(assessOrdering({})).toEqual([]);
    expect(assessOrdering({ ordering: undefined })).toEqual([]);
    expect(assessOrdering({ ordering: {} })).toEqual([]);
    expect(assessOrdering({ ordering: { alpha: { mode: 'shadow' }, beta: { mode: 'live' }, gamma: {} } })).toEqual([]);
  });

  it('is unreadable as a whole for a null, array, primitive or getter block, never healthy', () => {
    const unreadable = [{ projectId: '*', reason: 'unreadable' }];
    expect(assessOrdering({ ordering: null })).toEqual(unreadable);
    expect(assessOrdering({ ordering: [] })).toEqual(unreadable);
    expect(assessOrdering({ ordering: 'x' })).toEqual(unreadable);
    expect(assessOrdering({ ordering: 3 })).toEqual(unreadable);
    expect(assessOrdering('x')).toEqual(unreadable);
    expect(assessOrdering({ get ordering() { throw new Error('boom'); } })).toEqual(unreadable);
  });

  it('is unreadable as a whole past the project bound without walking the entries', () => {
    const ordering: Record<string, unknown> = {};
    for (let index = 0; index <= ORDERING_MAX_PROJECTS; index += 1) {
      ordering[`p${index}`] = { mode: 'auto' };
    }
    expect(assessOrdering({ ordering })).toEqual([{ projectId: '*', reason: 'unreadable' }]);
  });

  it('accepts exactly the bound of project entries', () => {
    const ordering: Record<string, unknown> = {};
    for (let index = 0; index < ORDERING_MAX_PROJECTS; index += 1) {
      ordering[`p${index}`] = { mode: 'off' };
    }
    expect(assessOrdering({ ordering })).toEqual([]);
  });

  it('reports a non-record or throwing-getter project entry as unreadable, sorted by project id', () => {
    const ordering = {
      zeta: 'x',
      alpha: { get mode() { throw new Error('boom'); } },
      beta: null,
      gamma: { mode: 'shadow' },
      get delta() { throw new Error('boom'); },
    };
    expect(assessOrdering({ ordering })).toEqual([
      { projectId: 'alpha', reason: 'unreadable' },
      { projectId: 'beta', reason: 'unreadable' },
      { projectId: 'delta', reason: 'unreadable' },
      { projectId: 'zeta', reason: 'unreadable' },
    ]);
  });

  it('reports an unknown or non-string mode as unknown-mode without echoing the value', () => {
    expect(assessOrdering({ ordering: { alpha: { mode: 'auto' } } })).toEqual([{ projectId: 'alpha', reason: 'unknown-mode' }]);
    expect(assessOrdering({ ordering: { alpha: { mode: 7 } } })).toEqual([{ projectId: 'alpha', reason: 'unknown-mode' }]);
    expect(assessOrdering({ ordering: { alpha: { mode: null } } })).toEqual([{ projectId: 'alpha', reason: 'unknown-mode' }]);
    expect(assessOrdering({ ordering: { alpha: { mode: undefined } } })).toEqual([{ projectId: 'alpha', reason: 'unknown-mode' }]);
    expect(JSON.stringify(assessOrdering({ ordering: { alpha: { mode: 'auto' } } }))).not.toContain('auto');
  });
});

describe('assessConfigHealth ordering', () => {
  it('carries ordering issues into the assessment and messages without touching chains or the reaper', () => {
    const health = assessConfigHealth(model({ policy: { conductor: { reaper: { enabled: true } }, ordering: { alpha: { mode: 'auto' }, beta: 'x' } } }));
    expect(health.ordering).toEqual([
      { projectId: 'alpha', reason: 'unknown-mode' },
      { projectId: 'beta', reason: 'unreadable' },
    ]);
    expect(health.reaper).toBe('enabled');
    expect(configHealthMessages(health)).toEqual({
      warnings: ['policy.ordering.alpha: unknown-mode', 'policy.ordering.beta: unreadable'],
      errors: [],
    });
  });

  it('emits the whole-block warning for an unreadable ordering block', () => {
    const health = assessConfigHealth(model({ policy: { conductor: { reaper: { enabled: true } }, ordering: [] } }));
    expect(health.ordering).toEqual([{ projectId: '*', reason: 'unreadable' }]);
    expect(configHealthMessages(health).warnings).toEqual(['policy.ordering.*: unreadable']);
  });

  it('adds no ordering warning for a valid block', () => {
    const health = assessConfigHealth(model({ policy: { conductor: { reaper: { enabled: true } }, ordering: { alpha: { mode: 'live' } } } }));
    expect(health.ordering).toEqual([]);
    expect(configHealthMessages(health)).toEqual({ warnings: [], errors: [] });
  });
});
