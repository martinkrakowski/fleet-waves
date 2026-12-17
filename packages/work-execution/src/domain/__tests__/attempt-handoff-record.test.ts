import { describe, expect, it } from 'vitest';

import { laneWorktreeOf, readAttemptHandoff } from '../execution-records.js';

const HEAD = 'ab'.repeat(20);

/** A complete valid handoff input; tests override one field at a time. */
function validHandoffInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    laneHost: {
      kind: 'opencode',
      remotePort: 65535,
      host: null,
      hostName: 'solstice',
      agent: null,
      model: null,
      variant: null,
    },
    laneWorktreePath: '/srv/wt/run-1',
    bareClonePath: '/srv/relay.git',
    expectedParentHead: HEAD,
    preGuardVerifiedAtIso: null,
    postGuardVerifiedAtIso: null,
    fetchedHeadCommit: null,
    ...overrides,
  };
}

/** The attempt fixture for `laneWorktreeOf`: an `agy` attempt on the container host. */
function agyAttempt(handoff: unknown): Parameters<typeof laneWorktreeOf>[0] {
  const runner: import('../execution-records.js').AttemptRunnerRecord = {
    kind: 'agy',
    remotePort: null,
    host: 'agy-lanes',
    hostName: 'agy-lanes',
    agent: null,
    model: null,
    variant: null,
  };
  return {
    worktreePath: '/home/lane/worktrees/attempt-1',
    runner,
    ...(handoff === undefined ? {} : { handoff }),
  } as unknown as Parameters<typeof laneWorktreeOf>[0];
}

describe('readAttemptHandoff guard timestamps and fetched head', () => {
  it('round-trips valid non-null timestamps and fetchedHeadCommit exactly', () => {
    const fetched = 'cd'.repeat(20);
    const input = validHandoffInput({
      preGuardVerifiedAtIso: '2026-10-15T09:00:00.000Z',
      postGuardVerifiedAtIso: '2026-12-31T23:59:59.999Z',
      fetchedHeadCommit: fetched,
    });
    const result = readAttemptHandoff(input);
    expect(result.kind).toBe('valid');
    if (result.kind === 'valid') {
      expect(result.handoff.preGuardVerifiedAtIso).toBe('2026-10-15T09:00:00.000Z');
      expect(result.handoff.postGuardVerifiedAtIso).toBe('2026-12-31T23:59:59.999Z');
      expect(result.handoff.fetchedHeadCommit).toBe(fetched);
    }
  });

  it('refuses malformed non-null timestamps and fetched heads', () => {
    for (const bad of ['2026-10-15', 'not a date', 5, '2026-10-15T09:00:00.000+00:00']) {
      expect(readAttemptHandoff(validHandoffInput({ preGuardVerifiedAtIso: bad }))).toEqual({ kind: 'invalid' });
      expect(readAttemptHandoff(validHandoffInput({ postGuardVerifiedAtIso: bad }))).toEqual({ kind: 'invalid' });
    }
    for (const bad of ['CD'.repeat(20), 'cd'.repeat(19), 'zz'.repeat(20), 5]) {
      expect(readAttemptHandoff(validHandoffInput({ fetchedHeadCommit: bad }))).toEqual({ kind: 'invalid' });
    }
  });
});

describe('AttemptHandoffRecord', () => {
  it('readAttemptHandoff accepts a complete lane-host handoff and returns absent or empty only for undefined and null', () => {
    const input = validHandoffInput();
    const read = readAttemptHandoff(input);
    expect(read.kind).toBe('valid');
    if (read.kind !== 'valid') {
      return;
    }
    expect(Object.isFrozen(read.handoff)).toBe(true);
    expect(Object.isFrozen(read.handoff.laneHost)).toBe(true);
    // A frozen copy: mutating the input does not change the result.
    const laneHost = input.laneHost as Record<string, unknown>;
    laneHost.hostName = 'mutated';
    input.laneWorktreePath = '/mutated';
    expect(read.handoff.laneHost.hostName).toBe('solstice');
    expect(read.handoff.laneWorktreePath).toBe('/srv/wt/run-1');
    // `undefined` is absent and `null` is empty; neither is invalid.
    expect(readAttemptHandoff(undefined)).toEqual({ kind: 'absent' });
    expect(readAttemptHandoff(null)).toEqual({ kind: 'empty' });
    // An optional `useFreeSeats: true` is kept on the copy.
    const withFreeSeats = validHandoffInput({
      laneHost: { ...(input.laneHost as Record<string, unknown>), hostName: 'solstice', useFreeSeats: true },
    });
    const freeRead = readAttemptHandoff(withFreeSeats);
    expect(freeRead.kind).toBe('valid');
    if (freeRead.kind === 'valid') {
      expect(freeRead.handoff.laneHost.useFreeSeats).toBe(true);
    }
  });

  it('readAttemptHandoff refuses malformed, hostile and oversized handoff input', () => {
    // Non-plain-object values, including a sparse array, an array-like, a
    // function and a class instance, are `invalid`, never a thrown error.
    class NotPlain {}
    for (const value of [
      1,
      'handoff',
      ['laneHost'],
      Object.assign(Array.from({ length: 3 }), { 5: 'sparse' }),
      { 0: 'a', 1: 'b', length: 2 },
      () => 'handoff',
      new NotPlain(),
    ]) {
      expect(readAttemptHandoff(value)).toEqual({ kind: 'invalid' });
    }
    // Missing any of the seven keys, an extra key, an own `constructor`,
    // `prototype` or `__proto__` key, and a symbol key are `invalid` before
    // any value read.
    const sevenKeys = Object.keys(validHandoffInput());
    for (const key of sevenKeys) {
      const missing = validHandoffInput();
      delete missing[key];
      expect(readAttemptHandoff(missing)).toEqual({ kind: 'invalid' });
    }
    expect(readAttemptHandoff(validHandoffInput({ extra: 'nope' }))).toEqual({ kind: 'invalid' });
    const withConstructor = validHandoffInput();
    Object.defineProperty(withConstructor, 'constructor', { value: 1, enumerable: true });
    expect(readAttemptHandoff(withConstructor)).toEqual({ kind: 'invalid' });
    const withProto = validHandoffInput();
    Object.defineProperty(withProto, 'prototype', { value: 1, enumerable: true });
    expect(readAttemptHandoff(withProto)).toEqual({ kind: 'invalid' });
    const withProtoKey = validHandoffInput();
    Object.defineProperty(withProtoKey, '__proto__', { value: 1, enumerable: true });
    expect(readAttemptHandoff(withProtoKey)).toEqual({ kind: 'invalid' });
    const withSymbol = validHandoffInput();
    Object.defineProperty(withSymbol, Symbol('s'), { value: 1, enumerable: true });
    expect(readAttemptHandoff(withSymbol)).toEqual({ kind: 'invalid' });

    // `laneHost` refusals: `kind` is never defaulted to `opencode`.
    for (const kind of [undefined, 'agy', 'OpenCode', 1]) {
      expect(
        readAttemptHandoff(validHandoffInput({ laneHost: { ...validHandoffInput().laneHost as Record<string, unknown>, kind } })),
      ).toEqual({ kind: 'invalid' });
    }
    for (const remotePort of [0, 65536, 1.5, NaN, Infinity, -0]) {
      expect(
        readAttemptHandoff(
          validHandoffInput({ laneHost: { ...(validHandoffInput().laneHost as Record<string, unknown>), remotePort } }),
        ),
      ).toEqual({ kind: 'invalid' });
    }
    // `remotePort: null` and `host: null` on an otherwise valid object stay valid.
    const nullPort = readAttemptHandoff(
      validHandoffInput({ laneHost: { ...(validHandoffInput().laneHost as Record<string, unknown>), remotePort: null } }),
    );
    expect(nullPort.kind).toBe('valid');
    expect(nullPort.kind === 'valid' ? nullPort.handoff.laneHost.remotePort : undefined).toBeNull();
    for (const host of [`-o`, 'bad host', `x`.repeat(129)]) {
      expect(
        readAttemptHandoff(
          validHandoffInput({ laneHost: { ...(validHandoffInput().laneHost as Record<string, unknown>), host } }),
        ),
      ).toEqual({ kind: 'invalid' });
    }
    for (const hostName of ['', 'bad host']) {
      expect(
        readAttemptHandoff(
          validHandoffInput({ laneHost: { ...(validHandoffInput().laneHost as Record<string, unknown>), hostName } }),
        ),
      ).toEqual({ kind: 'invalid' });
    }
    for (const agent of ['', 'x'.repeat(201)]) {
      expect(
        readAttemptHandoff(
          validHandoffInput({ laneHost: { ...(validHandoffInput().laneHost as Record<string, unknown>), agent } }),
        ),
      ).toEqual({ kind: 'invalid' });
    }
    expect(
      readAttemptHandoff(
        validHandoffInput({ laneHost: { ...(validHandoffInput().laneHost as Record<string, unknown>), useFreeSeats: 'yes' } }),
      ),
    ).toEqual({ kind: 'invalid' });
    // A getter on `useFreeSeats` is never run.
    const getterLaneHost: Record<string, unknown> = {
      kind: 'opencode',
      remotePort: 65535,
      host: null,
      hostName: 'solstice',
      agent: null,
      model: null,
      variant: null,
    };
    Object.defineProperty(getterLaneHost, 'useFreeSeats', {
      enumerable: true,
      get(): never {
        throw new Error('hostile getter');
      },
    });
    expect(readAttemptHandoff(validHandoffInput({ laneHost: getterLaneHost }))).toEqual({
      kind: 'invalid',
    });

    // Parent head refusals.
    for (const expectedParentHead of [
      'HEAD',
      'AB'.repeat(20),
      'ab'.repeat(19),
      'ab'.repeat(20) + 'cd',
      'ab'.repeat(32),
    ]) {
      expect(
        readAttemptHandoff(validHandoffInput({ expectedParentHead })),
      ).toEqual({ kind: 'invalid' });
    }
    // `fetchedHeadCommit` refusals: equal to the parent, or empty.
    expect(readAttemptHandoff(validHandoffInput({ fetchedHeadCommit: HEAD }))).toEqual({
      kind: 'invalid',
    });
    expect(readAttemptHandoff(validHandoffInput({ fetchedHeadCommit: '' }))).toEqual({
      kind: 'invalid',
    });
    // Timestamp refusals: no milliseconds, and a 25-character string.
    for (const timestamp of [
      '2026-10-15T09:00:00Z',
      '2026-10-15T09:00:00.0000Z',
      '2026-99-99T99:99:99.999Z',
      '2026-02-30T09:00:00.000Z',
      '2026-10-15T24:00:00.000Z',
    ]) {
      expect(
        readAttemptHandoff(validHandoffInput({ preGuardVerifiedAtIso: timestamp })),
      ).toEqual({ kind: 'invalid' });
      expect(
        readAttemptHandoff(validHandoffInput({ postGuardVerifiedAtIso: timestamp })),
      ).toEqual({ kind: 'invalid' });
    }
    // Path refusals: not a relay path, or colliding with the other path.
    for (const { laneWorktreePath, bareClonePath } of [
      { laneWorktreePath: '/srv/wt/run-1', bareClonePath: '/srv/wt/run-1' },
      { laneWorktreePath: '/srv/wt', bareClonePath: '/srv/wt/relay.git' },
      { laneWorktreePath: '/srv/../wt', bareClonePath: '/srv/relay.git' },
    ]) {
      expect(readAttemptHandoff(validHandoffInput({ laneWorktreePath, bareClonePath }))).toEqual({
        kind: 'invalid',
      });
    }

    // A throwing `get` trap on a Proxy of a valid handoff never runs, and
    // the result stays valid.
    let trapRan = false;
    const getTrap = new Proxy(validHandoffInput(), {
      get(): never {
        trapRan = true;
        throw new Error('hostile get');
      },
    });
    expect(readAttemptHandoff(getTrap).kind).toBe('valid');
    expect(trapRan).toBe(false);
    // A throwing `ownKeys` or `getPrototypeOf` trap is `invalid` and the
    // function does not throw.
    expect(
      readAttemptHandoff(
        new Proxy(validHandoffInput(), {
          ownKeys(): never {
            throw new Error('hostile ownKeys');
          },
        }),
      ),
    ).toEqual({ kind: 'invalid' });
    expect(
      readAttemptHandoff(
        new Proxy(validHandoffInput(), {
          getPrototypeOf(): never {
            throw new Error('hostile getPrototypeOf');
          },
        }),
      ),
    ).toEqual({ kind: 'invalid' });
  });

  it('laneWorktreeOf uses the handoff lane path when a handoff is present', () => {
    const handoffRead = readAttemptHandoff(validHandoffInput());
    if (handoffRead.kind !== 'valid') {
      throw new Error('fixture must be valid');
    }
    const withHandoff = laneWorktreeOf(agyAttempt(handoffRead.handoff));
    expect(withHandoff.worktreePath).toBe('/srv/wt/run-1');
    expect(withHandoff.runner?.kind).toBe('opencode');
    // `handoff: null` and an omitted field both read as the attempt's own
    // runner and worktree path.
    const nullHandoff = laneWorktreeOf(agyAttempt(null));
    expect(nullHandoff.worktreePath).toBe('/home/lane/worktrees/attempt-1');
    expect(nullHandoff.runner?.kind).toBe('agy');
    const absentHandoff = laneWorktreeOf(agyAttempt(undefined));
    expect(absentHandoff.worktreePath).toBe('/home/lane/worktrees/attempt-1');
    expect(absentHandoff.runner?.kind).toBe('agy');
  });
});

describe('readAttemptHandoff control characters and lane host fields', () => {
  const laneHostWith = (overrides: Record<string, unknown>): Record<string, unknown> =>
    validHandoffInput({ laneHost: { ...(validHandoffInput().laneHost as Record<string, unknown>), ...overrides } });

  it('refuses a control character or DEL in bareClonePath and laneWorktreePath', () => {
    for (const bad of ['/srv/relay\n.git', '/srv/relay\u0000.git', '/srv/relay\u001f.git', '/srv/relay\u007f.git']) {
      expect(readAttemptHandoff(validHandoffInput({ bareClonePath: bad }))).toEqual({ kind: 'invalid' });
      expect(readAttemptHandoff(validHandoffInput({ laneWorktreePath: bad }))).toEqual({ kind: 'invalid' });
    }
    expect(readAttemptHandoff(validHandoffInput({ bareClonePath: '/srv/relay.git' })).kind).toBe('valid');
  });

  it('refuses a -0, fractional or out-of-range remotePort and keeps the bounds valid', () => {
    for (const remotePort of [-0, 0, 65536, 1.5, '80', undefined]) {
      expect(readAttemptHandoff(laneHostWith({ remotePort }))).toEqual({ kind: 'invalid' });
    }
    for (const remotePort of [1, 65535, null]) {
      expect(readAttemptHandoff(laneHostWith({ remotePort })).kind).toBe('valid');
    }
  });

  it('refuses control characters in agent, model and variant and a non-boolean useFreeSeats', () => {
    for (const field of ['agent', 'model', 'variant']) {
      for (const bad of ['a\nb', 'a\u007fb', '\u0000']) {
        expect(readAttemptHandoff(laneHostWith({ [field]: bad }))).toEqual({ kind: 'invalid' });
      }
      expect(readAttemptHandoff(laneHostWith({ [field]: 'plain-seat' })).kind).toBe('valid');
    }
    for (const useFreeSeats of ['yes', 1, null]) {
      expect(readAttemptHandoff(laneHostWith({ useFreeSeats }))).toEqual({ kind: 'invalid' });
    }
    expect(readAttemptHandoff(laneHostWith({ useFreeSeats: false })).kind).toBe('valid');
  });

  it('refuses an invalid host or hostName and a non-string host', () => {
    for (const host of ['-o', 'bad host', 5, '']) {
      expect(readAttemptHandoff(laneHostWith({ host }))).toEqual({ kind: 'invalid' });
    }
    for (const hostName of ['', 'bad host', 5]) {
      expect(readAttemptHandoff(laneHostWith({ hostName }))).toEqual({ kind: 'invalid' });
    }
  });
});
