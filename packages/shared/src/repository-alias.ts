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

const REFERENCE_PART = /^[A-Za-z0-9_.-]+$/;
const PLAIN_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function referencePart(pair: unknown, key: 'owner' | 'repo'): unknown {
  if (typeof pair !== 'object' || pair === null) {
    return undefined;
  }
  return (pair as Record<string, unknown>)[key];
}

/**
 * Whether two `{ owner, repo }` values name the same repository. Only whole
 * texts are compared: when all four parts are strings of `[A-Za-z0-9_.-]` only,
 * the answer is `sameRepository` of the two joined texts; otherwise it is true
 * only when both parts are equal strings. So a part holding a slash, a colon or
 * a host never matches another pair, and a value that is not a pair of texts is
 * never a match. Total: never throws.
 */
export function sameRepositoryRef(left: unknown, right: unknown): boolean {
  const leftOwner = referencePart(left, 'owner');
  const leftRepo = referencePart(left, 'repo');
  const rightOwner = referencePart(right, 'owner');
  const rightRepo = referencePart(right, 'repo');
  const plainParts =
    typeof leftOwner === 'string' &&
    typeof leftRepo === 'string' &&
    typeof rightOwner === 'string' &&
    typeof rightRepo === 'string' &&
    REFERENCE_PART.test(leftOwner) &&
    REFERENCE_PART.test(leftRepo) &&
    REFERENCE_PART.test(rightOwner) &&
    REFERENCE_PART.test(rightRepo);
  if (plainParts) {
    return sameRepository(`${leftOwner}/${leftRepo}`, `${rightOwner}/${rightRepo}`);
  }
  return (
    typeof leftOwner === 'string' &&
    leftOwner === rightOwner &&
    typeof leftRepo === 'string' &&
    leftRepo === rightRepo
  );
}

/**
 * The texts under which a repository slug may appear: the given text first, then
 * the earlier and the current name when the given text names the declared pair
 * in any letter case, each once. Any other text stands alone.
 */
export function repositorySpellings(slug: string): readonly string[] {
  if (typeof slug !== 'string' || !PLAIN_SLUG.test(slug) || repositoryKey(slug) !== CURRENT_REPOSITORY) {
    return [slug];
  }
  const spellings = [slug];
  if (asciiLower(slug) !== EARLIER_REPOSITORY) {
    spellings.push(EARLIER_REPOSITORY);
  }
  if (asciiLower(slug) !== CURRENT_REPOSITORY) {
    spellings.push(CURRENT_REPOSITORY);
  }
  return spellings;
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
