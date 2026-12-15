/**
 * One canonical repository-slug rule, shared so every comparison site treats
 * the renamed repository and its earlier name as one repository.
 *
 * The canonical slug is `martinkrakowski/fleet-waves`. The earlier slug
 * `martinkrakowski/fleet-v2` is accepted as equal on read. Stored records are
 * never rewritten; writers emit the canonical slug and readers accept both.
 * The comparison is ASCII-case-insensitive (repository names are ASCII), and
 * only the one declared pair aliases: any other owner, any other repository
 * name and any look-alike (`fleet-v2-extra`, another owner's `fleet-v2`) stays
 * different.
 */

const ALIAS_OWNER = 'martinkrakowski';
const CANONICAL_REPO = 'fleet-waves';
const LEGACY_REPO = 'fleet-v2';

/** The canonical repository slug. */
export const CANONICAL_REPOSITORY_SLUG = `${ALIAS_OWNER}/${CANONICAL_REPO}`;

/** The earlier repository slug, accepted as equal to the canonical one on read. */
export const LEGACY_REPOSITORY_SLUG = `${ALIAS_OWNER}/${LEGACY_REPO}`;

/** A repository named as separate owner and repository segments. */
export interface RepositoryParts {
  readonly owner: string;
  readonly repo: string;
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** `owner`/`repo` on the canonical key: ASCII-lower-cased, the earlier name mapped to the canonical one. */
export function canonicalRepositoryParts(owner: string, repo: string): RepositoryParts {
  const lowerOwner = asciiLower(owner);
  const lowerRepo = asciiLower(repo);
  if (lowerOwner === ALIAS_OWNER && lowerRepo === LEGACY_REPO) {
    return { owner: lowerOwner, repo: CANONICAL_REPO };
  }
  return { owner: lowerOwner, repo: lowerRepo };
}

/** An `owner/repo` string on the canonical key. A string without exactly one `/` is only ASCII-lower-cased. */
export function canonicalRepositorySlug(slug: string): string {
  const lower = asciiLower(slug);
  return lower === LEGACY_REPOSITORY_SLUG ? CANONICAL_REPOSITORY_SLUG : lower;
}

/** Every slug that names the same repository as `slug` as written: the canonical and earlier slug for the aliased pair, otherwise `slug` alone. */
export function repositorySlugAliases(slug: string): readonly string[] {
  return canonicalRepositorySlug(slug) === CANONICAL_REPOSITORY_SLUG
    ? [CANONICAL_REPOSITORY_SLUG, LEGACY_REPOSITORY_SLUG]
    : [slug];
}

function keyOf(value: string | RepositoryParts): string {
  return typeof value === 'string'
    ? canonicalRepositorySlug(value)
    : canonicalRepositorySlug(`${value.owner}/${value.repo}`);
}

/** Whether two repositories (`owner/repo` strings or owner and repo parts) are the same repository on the canonical key. */
export function sameRepository(left: string | RepositoryParts, right: string | RepositoryParts): boolean {
  return keyOf(left) === keyOf(right);
}
