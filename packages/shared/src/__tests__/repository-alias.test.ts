import { describe, expect, it } from 'vitest';
import {
  CANONICAL_REPOSITORY_SLUG,
  LEGACY_REPOSITORY_SLUG,
  canonicalRepositoryParts,
  canonicalRepositorySlug,
  repositorySlugAliases,
  sameRepository,
} from '../repository-alias.js';

describe('repository alias', () => {
  it('maps the earlier slug to the canonical slug', () => {
    expect(canonicalRepositorySlug(LEGACY_REPOSITORY_SLUG)).toBe(CANONICAL_REPOSITORY_SLUG);
    expect(canonicalRepositorySlug(CANONICAL_REPOSITORY_SLUG)).toBe(CANONICAL_REPOSITORY_SLUG);
    expect(canonicalRepositoryParts('martinkrakowski', 'fleet-v2')).toEqual({ owner: 'martinkrakowski', repo: 'fleet-waves' });
  });

  it('matches old/old, new/new, old/new and upper-case spellings', () => {
    const spellings = ['martinkrakowski/fleet-v2', 'martinkrakowski/fleet-waves', 'MartinKrakowski/Fleet-V2', 'MARTINKRAKOWSKI/FLEET-WAVES'];
    for (const a of spellings) {
      for (const b of spellings) {
        expect(sameRepository(a, b)).toBe(true);
      }
    }
    expect(sameRepository({ owner: 'martinkrakowski', repo: 'fleet-v2' }, { owner: 'martinkrakowski', repo: 'fleet-waves' })).toBe(true);
    expect(sameRepository({ owner: 'martinkrakowski', repo: 'fleet-v2' }, 'martinkrakowski/fleet-waves')).toBe(true);
  });

  it('keeps look-alikes and other owners different', () => {
    expect(sameRepository('martinkrakowski/fleet-v2-extra', 'martinkrakowski/fleet-waves')).toBe(false);
    expect(sameRepository('martinkrakowski/fleet-waves-extra', 'martinkrakowski/fleet-v2')).toBe(false);
    expect(sameRepository('other/fleet-v2', 'martinkrakowski/fleet-waves')).toBe(false);
    expect(sameRepository('other/fleet-v2', 'other/fleet-waves')).toBe(false);
    expect(sameRepository('martinkrakowski/fleet-v2', 'martinkrakowski/other')).toBe(false);
    expect(sameRepository('martinkrakowski.evil/fleet-v2', 'martinkrakowski/fleet-v2')).toBe(false);
  });

  it('lists both slugs for the aliased pair and only the slug otherwise', () => {
    expect(repositorySlugAliases('martinkrakowski/fleet-v2')).toEqual([CANONICAL_REPOSITORY_SLUG, LEGACY_REPOSITORY_SLUG]);
    expect(repositorySlugAliases('other/repo')).toEqual(['other/repo']);
  });
});
