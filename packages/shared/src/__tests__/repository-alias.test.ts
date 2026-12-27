import { describe, expect, it } from 'vitest';

import { repositoryKey, repositorySpellings, sameRepository, sameRepositoryRef } from '../repository-alias.js';

const EARLIER = [
  'martinkrakowski/fleet-v2',
  'https://github.com/martinkrakowski/fleet-v2.git',
  'https://github.com/martinkrakowski/fleet-v2',
  'https://github.com/martinkrakowski/fleet-v2/',
  'ssh://git@github.com/martinkrakowski/fleet-v2.git',
  'git@github.com:martinkrakowski/fleet-v2.git',
  'https://GitHub.com/MartinKrakowski/Fleet-V2.git',
];
const CURRENT = EARLIER.map((text) => text.replace(/fleet-v2/i, 'fleet-waves'));

describe('sameRepository', () => {
  it('every spelling of the earlier and of the current name is one repository', () => {
    for (const left of [...EARLIER, ...CURRENT]) {
      for (const right of [...EARLIER, ...CURRENT]) {
        expect(sameRepository(left, right), `${left} and ${right}`).toBe(true);
      }
    }
  });

  it.each([
    ['a longer name', 'martinkrakowski/fleet-v2-extra'],
    ['a longer remote name', 'https://github.com/martinkrakowski/fleet-waves-extra.git'],
    ['another owner with the earlier name', 'other/fleet-v2'],
    ['another owner with the current name', 'https://github.com/other/fleet-waves.git'],
    ['a look-alike host', 'https://github.com.example/martinkrakowski/fleet-v2.git'],
    ['another host', 'https://gitlab.com/martinkrakowski/fleet-v2.git'],
    ['a remote with credentials', 'https://user@github.com/martinkrakowski/fleet-v2.git'],
    ['a deeper path', 'https://github.com/martinkrakowski/fleet-v2/tree'],
    ['a local path', '/srv/martinkrakowski/fleet-v2'],
    ['a name with a newline', 'martinkrakowski/fleet-v2\n'],
    ['an empty text', ''],
  ])('%s stays a different repository', (_name, other) => {
    expect(sameRepository(other, 'martinkrakowski/fleet-v2')).toBe(false);
    expect(sameRepository('https://github.com/martinkrakowski/fleet-waves.git', other)).toBe(false);
    expect(sameRepository(other, other)).toBe(true);
  });

  it('the alias is that one pair: another owner keeps both names apart', () => {
    expect(sameRepository('other/fleet-v2', 'other/fleet-waves')).toBe(false);
    expect(sameRepository('https://github.com/other/app.git', 'other/app')).toBe(true);
  });

  it('text that is not a GitHub repository keeps its case', () => {
    expect(sameRepository('/srv/Repo', '/srv/repo')).toBe(false);
    expect(repositoryKey('/srv/Repo')).toBe('/srv/Repo');
  });

  it('a value that is not a string equals only itself, and no getter or trap runs', () => {
    let ran = 0;
    const hostile = new Proxy({}, { get: () => { ran += 1; throw new Error('read'); }, getPrototypeOf: () => { ran += 1; return null; } });
    for (const value of [undefined, null, 7, {}, [], hostile]) {
      expect(sameRepository(value, 'martinkrakowski/fleet-v2')).toBe(false);
      expect(sameRepository('martinkrakowski/fleet-v2', value)).toBe(false);
      expect(sameRepository(value, value)).toBe(true);
    }
    expect(sameRepository(undefined, null)).toBe(false);
    expect(ran).toBe(0);
  });

  it('reads a very long text in linear time', () => {
    const long = `martinkrakowski/${'.git'.repeat(250_000)}x/`;
    const started = performance.now();
    expect(sameRepository(long, 'martinkrakowski/fleet-v2')).toBe(false);
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

describe('sameRepositoryRef', () => {
  it('the two names of the repository match as pairs', () => {
    expect(
      sameRepositoryRef({ owner: 'martinkrakowski', repo: 'fleet-v2' }, { owner: 'martinkrakowski', repo: 'fleet-waves' }),
    ).toBe(true);
    expect(
      sameRepositoryRef({ owner: 'MartinKrakowski', repo: 'Fleet-V2' }, { owner: 'martinkrakowski', repo: 'fleet-waves' }),
    ).toBe(true);
    expect(
      sameRepositoryRef({ owner: 'martinkrakowski', repo: 'fleet-v2' }, { owner: 'martinkrakowski', repo: 'fleet-v2' }),
    ).toBe(true);
    expect(sameRepositoryRef({ owner: 'other', repo: 'app' }, { owner: 'other', repo: 'app' })).toBe(true);
  });

  it('a look-alike name stays a different repository', () => {
    expect(
      sameRepositoryRef(
        { owner: 'martinkrakowski', repo: 'fleet-v2' },
        { owner: 'martinkrakowski', repo: 'fleet-v2-extra' },
      ),
    ).toBe(false);
    expect(sameRepositoryRef({ owner: 'other', repo: 'fleet-v2' }, { owner: 'other', repo: 'fleet-waves' })).toBe(false);
    expect(
      sameRepositoryRef({ owner: 'martinkrakowski2', repo: 'fleet-v2' }, { owner: 'martinkrakowski', repo: 'fleet-waves' }),
    ).toBe(false);
  });

  it('a part holding a slash or a host never matches another pair', () => {
    expect(sameRepositoryRef({ owner: 'a/b', repo: 'c' }, { owner: 'a', repo: 'b/c' })).toBe(false);
    expect(sameRepositoryRef({ owner: 'a:b', repo: 'c' }, { owner: 'a', repo: 'c' })).toBe(false);
    expect(sameRepositoryRef({ owner: 'git@github.com', repo: 'y' }, { owner: 'github.com', repo: 'y' })).toBe(false);
    expect(sameRepositoryRef({ owner: 'a/b', repo: 'c' }, { owner: 'a/b', repo: 'c' })).toBe(true);
  });

  it('a value that is not a pair of texts never matches', () => {
    const pair = { owner: 'martinkrakowski', repo: 'fleet-waves' };
    const badValues: unknown[] = [
      undefined,
      null,
      7,
      'martinkrakowski/fleet-v2',
      [],
      ['a', 'b'],
      { 0: 'a', 1: 'b', length: 2 },
      { owner: 'martinkrakowski' },
      { repo: 'fleet-waves' },
      { owner: null, repo: 'fleet-waves' },
      { owner: 7, repo: 'fleet-waves' },
      {},
    ];
    for (const bad of badValues) {
      expect(sameRepositoryRef(bad, pair), JSON.stringify(bad) ?? String(bad)).toBe(false);
      expect(sameRepositoryRef(pair, bad)).toBe(false);
      expect(sameRepositoryRef(bad, bad)).toBe(false);
    }
  });

  it('an unknown key changes nothing, and a reserved key never matches another pair', () => {
    expect(
      sameRepositoryRef(
        { owner: 'martinkrakowski', repo: 'fleet-v2', extra: 'x' },
        { owner: 'martinkrakowski', repo: 'fleet-waves' },
      ),
    ).toBe(true);
    expect(sameRepositoryRef({ owner: '__proto__', repo: 'x' }, { owner: 'constructor', repo: 'x' })).toBe(false);
    expect(sameRepositoryRef({ owner: 'prototype', repo: 'x' }, { owner: '__proto__', repo: 'x' })).toBe(false);
    expect(sameRepositoryRef({ owner: '__proto__', repo: 'x' }, { owner: '__proto__', repo: 'x' })).toBe(true);
  });
});

describe('repositorySpellings', () => {
  it('the spellings start with the given text and never repeat', () => {
    expect(repositorySpellings('martinkrakowski/fleet-v2')).toEqual([
      'martinkrakowski/fleet-v2',
      'martinkrakowski/fleet-waves',
    ]);
    expect(repositorySpellings('martinkrakowski/fleet-waves')).toEqual([
      'martinkrakowski/fleet-waves',
      'martinkrakowski/fleet-v2',
    ]);
    expect(repositorySpellings('MartinKrakowski/Fleet-V2')).toEqual([
      'MartinKrakowski/Fleet-V2',
      'martinkrakowski/fleet-v2',
      'martinkrakowski/fleet-waves',
    ]);
    expect(repositorySpellings('MartinKrakowski/Fleet-Waves')).toEqual([
      'MartinKrakowski/Fleet-Waves',
      'martinkrakowski/fleet-v2',
      'martinkrakowski/fleet-waves',
    ]);
    expect(repositorySpellings('other/app')).toEqual(['other/app']);
    expect(repositorySpellings('https://github.com/martinkrakowski/fleet-v2.git')).toEqual([
      'https://github.com/martinkrakowski/fleet-v2.git',
    ]);
    expect(repositorySpellings('martinkrakowski/fleet-v2-extra')).toEqual(['martinkrakowski/fleet-v2-extra']);
    expect(repositorySpellings('martinkrakowski/fleet-v2/')).toEqual(['martinkrakowski/fleet-v2/']);
    expect(repositorySpellings('')).toEqual(['']);
  });
});
