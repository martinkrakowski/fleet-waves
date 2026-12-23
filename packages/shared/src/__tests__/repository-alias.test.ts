import { describe, expect, it } from 'vitest';

import { repositoryKey, sameRepository } from '../repository-alias.js';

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
