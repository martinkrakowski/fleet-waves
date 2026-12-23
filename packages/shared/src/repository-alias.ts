/**
 * One rule for "is this the same repository", shared so that every comparison
 * treats the renamed repository and its earlier name as one.
 *
 * Stored records name a repository as `owner/repo` or as a GitHub remote
 * (`https://github.com/owner/repo.git`, `ssh://git@github.com/owner/repo.git`,
 * `git@github.com:owner/repo.git`), under the earlier or the current name, and
 * are never rewritten. All of those spellings share one key. GitHub names are
 * ASCII and case-insensitive, so only ASCII letters change case. Any other
 * text (a local path, another host, a remote with credentials) is its own key,
 * unchanged: only the one declared pair is an alias, and a look-alike owner,
 * name or host stays a different repository.
 */

const EARLIER_REPOSITORY = 'martinkrakowski/fleet-v2';
const CURRENT_REPOSITORY = 'martinkrakowski/fleet-waves';

const REPOSITORY_SPELLING =
  /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)?([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/;

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
}

/** The comparison key of a repository text: a lower-case `owner/repo` under the current name, or the text itself. */
export function repositoryKey(repository: string): string {
  const slug = REPOSITORY_SPELLING.exec(asciiLower(repository))?.[1];
  if (slug === undefined) {
    return repository;
  }
  return slug === EARLIER_REPOSITORY ? CURRENT_REPOSITORY : slug;
}

/**
 * Whether two stored repository values name the same repository. Total: a value
 * that is not a string (a damaged or minimal record) equals only itself.
 */
export function sameRepository(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  return typeof left === 'string' && typeof right === 'string' && repositoryKey(left) === repositoryKey(right);
}
