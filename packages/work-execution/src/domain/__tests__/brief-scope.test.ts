import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { checkBriefScope } from '../brief-scope.js';

const INVALID = { ok: false, reason: 'invalid-input' };

function scope(owned: readonly string[], listed: readonly string[], allowed: readonly string[]): unknown {
  return { owned, listed, allowed };
}

function check(input: unknown): ReturnType<typeof checkBriefScope> {
  return checkBriefScope(input, types.isProxy);
}

function numbered(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `src/file-${index}.ts`);
}

describe('checkBriefScope', () => {
  it('accepts paths equal to or under an allowed prefix', () => {
    expect(check(scope(['packages/a', 'packages/a/src/x.ts'], ['docs/guide.md'], ['packages/a', 'docs/']))).toEqual({
      ok: true,
    });
    expect(
      check(scope(['packages/a', 'packages/a/src/x.ts', 'packages/b/x.ts'], ['docs/guide.md'], ['packages/a', 'docs/'])),
    ).toEqual({ ok: false, reason: 'outside-allowed', outside: [{ source: 'owned', path: 'packages/b/x.ts' }] });
    expect(check(scope(numbered(64), numbered(64), ['src', ...numbered(63)]))).toEqual({ ok: true });
    const long = `src/${'a'.repeat(508)}`;
    expect(long).toHaveLength(512);
    expect(check(scope([long], [], ['src']))).toEqual({ ok: true });
  });

  it('treats a shared text prefix that is not a folder as outside', () => {
    expect(check(scope(['packages/ab/x.ts'], ['Packages/a/y.ts', 'packages'], ['packages/a']))).toEqual({
      ok: false,
      reason: 'outside-allowed',
      outside: [
        { source: 'owned', path: 'packages/ab/x.ts' },
        { source: 'listed', path: 'Packages/a/y.ts' },
        { source: 'listed', path: 'packages' },
      ],
    });
    expect(check(scope(['src/x.ts'], [], ['src/*']))).toEqual({
      ok: false,
      reason: 'outside-allowed',
      outside: [{ source: 'owned', path: 'src/x.ts' }],
    });
  });

  it('lists outside paths once, owned first', () => {
    const input = scope(['z/2', 'in/a', 'z/1', 'z/2'], ['y/1', 'z/1', 'in/b', 'y/1'], ['in']);
    expect(check(input)).toEqual({
      ok: false,
      reason: 'outside-allowed',
      outside: [
        { source: 'owned', path: 'z/2' },
        { source: 'owned', path: 'z/1' },
        { source: 'listed', path: 'y/1' },
      ],
    });
  });

  it('answers allowed-empty when nothing is allowed', () => {
    const empty = { ok: false, reason: 'allowed-empty' };
    expect(check(scope(['src/x.ts'], ['src/y.ts'], []))).toEqual(empty);
    expect(check(scope([], [], []))).toEqual(empty);
    expect(check(scope(['src/x.ts'], ['src/y.ts'], ['src']))).toEqual({ ok: true });
  });

  it('refuses traversal, absolute paths and hostile arguments', () => {
    let runs = 0;
    const trap = (): never => {
      runs += 1;
      throw new Error('a trap or getter ran');
    };
    const handler: ProxyHandler<object> = {
      get: trap,
      has: trap,
      ownKeys: trap,
      getPrototypeOf: trap,
      getOwnPropertyDescriptor: trap,
    };
    const getterEnvelope = Object.defineProperty({ listed: [], allowed: ['src'] }, 'owned', {
      enumerable: true,
      get: trap,
    });
    const getterList = Object.defineProperty(['src/x.ts'], 0, { enumerable: true, get: trap });
    const hole = ['src/x.ts', 'src/y.ts'];
    delete hole[0];
    const huge: string[] = [];
    huge.length = 4_294_967_295;
    const badPaths = [
      '',
      '/etc/x',
      'C:/x',
      'c:x',
      'src\\x.ts',
      'src/\u0000x',
      'src/x\n',
      'src/\u007fx',
      './src/x.ts',
      'src/./x.ts',
      'src/../x.ts',
      '..',
      'src/..',
      `src/${'a'.repeat(509)}`,
    ];
    const badLists: unknown[] = [
      null,
      undefined,
      5,
      true,
      'src/x.ts',
      {},
      { length: Number.MAX_SAFE_INTEGER, 0: 'src/x.ts' },
      hole,
      huge,
      getterList,
      new Proxy(['src/x.ts'], handler),
      [new Proxy({}, handler)],
      [5],
      [null],
      numbered(65),
      ...badPaths.map((path) => [path]),
    ];
    const good = { owned: ['src/x.ts'], listed: ['src/y.ts'], allowed: ['src'] };
    const badInputs: unknown[] = [
      null,
      undefined,
      5,
      'src',
      [],
      {},
      { owned: [], listed: [] },
      { ...good, extra: [] },
      JSON.parse('{"owned":[],"listed":[],"allowed":["src"],"__proto__":{"polluted":true}}'),
      JSON.parse('{"owned":[],"listed":[],"constructor":{"prototype":{}}}'),
      getterEnvelope,
      new Proxy(good, handler),
      ...['owned', 'listed', 'allowed'].flatMap((key) => badLists.map((list) => ({ ...good, [key]: list }))),
    ];

    expect(check(good)).toEqual({ ok: true });
    for (const [index, input] of badInputs.entries()) {
      expect(check(input), `case ${index}`).toEqual(INVALID);
    }
    expect(runs).toBe(0);
  });
});
