export type DescriptionUndecidedReason =
  | 'visibility-unknown' | 'description-unreadable' | 'phrases-unusable' | 'paths-unreadable' | 'packages-unreadable';

export type DescriptionRuleResult =
  | { readonly outcome: 'pass' }
  | { readonly outcome: 'refuse'; readonly reason: 'phrase-found'; readonly count: number }
  | { readonly outcome: 'refuse'; readonly reason: 'docs-not-updated'; readonly packages: readonly string[] }
  | { readonly outcome: 'undecided'; readonly reason: DescriptionUndecidedReason };

export interface DescriptionPhrasesInput {
  /** `unknown`: it could not be read. */
  readonly visibility: 'public' | 'private' | 'unknown';
  /** The empty text for a pull request without one; null when it could not be read. */
  readonly description: string | null;
  /** Lower case; `#` stands for one or more digits. Null or empty: the list could not be read. */
  readonly phrases: readonly string[] | null;
}

export interface DocsChangeInput {
  readonly changedPaths: readonly string[] | null;
  /** `packages/<name>` or `apps/<name>` with a README.md or a docs folder on the base branch. */
  readonly packagesWithDocs: ReadonlySet<string> | null;
  /** The empty text for a pull request without one; null when it could not be read. */
  readonly description: string | null;
}

const MAX_PHRASES = 200;
const PHRASE = /^[a-z0-9 #-]{2,80}$/;
const LINE_END = /\r\n|\n|\r/;
const SOURCE_FILE = /^(?:packages|apps)\/[^/]+\/.+\.(?:ts|tsx|js|mjs|cjs|py|sh)$/;
/**
 * Copied on purpose from the rule in use today, which matches these folder names anywhere in a path: also
 * a package with such a name and a `docs` folder below `src`. Both rules must answer the same.
 */
const NO_BEHAVIOUR = /(?:\/(?:__tests__|test|tests|fixtures?|dist|node_modules|docs)\/)|(?:\.(?:test|spec)\.[a-z]+$)/;
const DOCS_FILE = /^(?:packages|apps)\/[^/]+\/(?:README\.md$|docs\/.)/;
const DOCS_LINE = /^[\s>*-]*docs:\s*unchanged because\s+\S+\s+\S+\s+\S/i;

const packageOf = (path: string): string => path.split('/').slice(0, 2).join('/');
const undecided = (reason: DescriptionUndecidedReason): DescriptionRuleResult => ({ outcome: 'undecided', reason });

/** Only the letters, digits, spaces, `-` and `#` that PHRASE allows arrive here, so nothing needs escaping. */
function phrasePattern(phrase: string): RegExp {
  return new RegExp(`(?:^|[^a-z0-9])${phrase.replace(/#+/g, '[0-9]+')}(?:s|es)?(?:[^a-z0-9]|$)`, 'i');
}

export function evaluateDescriptionPhrases(input: DescriptionPhrasesInput): DescriptionRuleResult {
  const { visibility, description, phrases } = input;
  if (visibility === 'private') {
    return { outcome: 'pass' };
  }
  if (visibility === 'unknown') {
    return undecided('visibility-unknown');
  }
  if (description === null || description === '') {
    return undecided('description-unreadable');
  }
  const usable = phrases !== null && phrases.length > 0 && phrases.length <= MAX_PHRASES;
  if (!usable || !phrases.every((phrase) => PHRASE.test(phrase))) {
    return undecided('phrases-unusable');
  }
  const lines = description.split(LINE_END);
  const count = [...new Set(phrases)].map(phrasePattern).filter((pattern) => lines.some((line) => pattern.test(line))).length;
  return count === 0 ? { outcome: 'pass' } : { outcome: 'refuse', reason: 'phrase-found', count };
}

export function evaluateDocsChange(input: DocsChangeInput): DescriptionRuleResult {
  const { changedPaths, packagesWithDocs, description } = input;
  if (changedPaths === null) {
    return undecided('paths-unreadable');
  }
  if (packagesWithDocs === null) {
    return undecided('packages-unreadable');
  }
  if (description === null) {
    return undecided('description-unreadable');
  }
  if (description.split(LINE_END).some((line) => DOCS_LINE.test(line))) {
    return { outcome: 'pass' };
  }
  const documented = new Set(changedPaths.filter((path) => DOCS_FILE.test(path)).map(packageOf));
  const changed = new Set(changedPaths.filter((path) => SOURCE_FILE.test(path) && !NO_BEHAVIOUR.test(path)).map(packageOf));
  const packages = [...changed].filter((name) => packagesWithDocs.has(name) && !documented.has(name)).sort((a, b) => (a < b ? -1 : 1));
  return packages.length === 0 ? { outcome: 'pass' } : { outcome: 'refuse', reason: 'docs-not-updated', packages };
}
