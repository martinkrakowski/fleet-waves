// Shared kernel (lane Q0): the secret-shape registry every context that sends
// text off-host must scan against. SECRET_PATTERNS moved here unchanged from
// KeeperPublicationAdapter; the helpers built on it report only whether or
// where a secret shape appears, never the matched text itself.

/** One registry entry with its reporting rule name. */
export interface NamedSecretPattern {
  readonly name: string;
  readonly regex: RegExp;
}

/**
 * The legacy six secret shapes: one internal list from which both
 * `SECRET_PATTERNS` and `SECRET_PATTERN_NAMES` are derived, so the two legacy
 * exports cannot drift apart. Keep each regex and name stable:
 * `@fleet/brief-knowledge` pins the six entries. Two quantifiers are bounded
 * so a long line without a closing token cannot cost quadratic time: the
 * words between `BEGIN` and `PRIVATE KEY` (at most 256 characters) and the `jwt` start, which must begin a run of
 * token characters so each run is scanned once, with no cap on the first segment.
 */
const LEGACY_SECRET_SHAPES: readonly NamedSecretPattern[] = Object.freeze([
  { name: 'private-key-block', regex: /-----BEGIN [A-Z ]{0,256}PRIVATE KEY-----/ },
  { name: 'github-token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'openai-style-key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'slack-token', regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'jwt', regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
]);

export const SECRET_PATTERNS: readonly RegExp[] = Object.freeze(LEGACY_SECRET_SHAPES.map((s) => s.regex));

export const SECRET_PATTERN_NAMES: readonly string[] = Object.freeze(LEGACY_SECRET_SHAPES.map((s) => s.name));

/** The legacy six shapes, in registry order. */
export function namedSecretPatterns(): readonly NamedSecretPattern[] {
  return LEGACY_SECRET_SHAPES;
}

/** A key-block header with up to 40 characters of words. */
const KEY_HEADER = /BEGIN [A-Z ]{0,40}PRIVATE KEY/;

/** A header with 41 to 256 characters of words and no further `BEGIN ` in them. */
const LONG_KEY_HEADER = /BEGIN (?:(?!BEGIN )[A-Z ]){41,256}PRIVATE KEY/;

/** A `jwt` whose first part begins a run of token characters. */
const JWT_AT_RUN_START = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

/** One later part of a `jwt` that is not itself the start of one `JWT_AT_RUN_START` reads. */
const JWT_LATER_PART = String.raw`\.(?!eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10})[A-Za-z0-9_-]{10,16384}`;

/**
 * A `jwt` that starts after a `-` or `_`. Its parts have bounds, so that time stays linear: the
 * first part has at most 20 + 512 letters and digits before its first `-` or `_`, at most 512
 * between two of them and at most 64 of them, and is read only as far as the next such start; the
 * second part has at most 16,384 characters, and the third is read up to that many. A token
 * outside these bounds is not read by this rule.
 */
const JWT_AFTER_SEPARATOR = [
  String.raw`(?<=[_-])eyJ[A-Za-z0-9_-]{20}`,
  String.raw`[A-Za-z0-9]{0,512}(?:[_-](?!eyJ)[A-Za-z0-9]{0,512}){0,64}`,
  JWT_LATER_PART,
  JWT_LATER_PART,
].join('');

/**
 * Two readings of one shape, the narrow one first. The wide one never holds a place where the
 * narrow one could start, so a global replace hides all that the narrow one alone would hide.
 */
function eitherOf(narrow: RegExp, wide: string): RegExp {
  return new RegExp(`${narrow.source}|${wide}`);
}

/**
 * An `sk-` key at a boundary: anywhere but right after a letter, or after a letter that belongs to
 * an escape in JSON text (`\n`, `\r`, `\t`) or ends a terminal colour sequence (`[32m`).
 */
const SK_KEY = /(?:(?<![A-Za-z])|(?<=\\[nrt])|(?<=[0-9;\[]m))sk-[A-Za-z0-9_-]{20,}/;

/** One word of an ordinary name and its hyphen, where no `sk-` key of its own starts. */
const PLAIN_WORD = String.raw`(?!sk-[A-Za-z0-9_-]{20})[a-z]{0,19}-`;

/**
 * An `sk-` key right after a letter. Names such as `task-board-adapters` hold the same letters, so
 * text that is only words of at most 19 lower-case letters with hyphens between them is left out,
 * read to its end or for 17 words. Anything else (a digit, a capital, `_`, 20 letters in a row, or
 * another `sk-` key) makes it a key, hidden from this first `sk-` on. The bounds and the negative
 * form keep time linear and short.
 */
const SK_KEY_AFTER_LETTER = [
  String.raw`(?<=[A-Za-z])sk-`,
  `(?!(?:${PLAIN_WORD}){17}|(?:${PLAIN_WORD}){0,16}[a-z]{0,19}(?![A-Za-z0-9_-]))`,
  String.raw`[A-Za-z0-9_-]{20,}`,
].join('');

/**
 * The one canonical secret-pattern registry. All 17 named rules live here, in
 * the shell table's order, each POSIX ERE translated to an equivalent JS
 * RegExp, except in two rules, so that no rule costs quadratic time on a long
 * line: the key-block header words carry an upper bound (256), and `jwt` starts
 * at the beginning of a token-character run or, with bounded parts, after a `-`
 * or `_` in one.
 * A start after a letter or digit is left out, as names of code
 * such as `keyJournal.entry.reader` hold those letters. Both rules use only what
 * `grep -P` reads too, as the lane archive joins these sources. Two more rules
 * differ so that ordinary text is not read as a key: `openai-style-key` needs
 * more than short lower-case words when it starts right after a letter, and in
 * `basic-auth-url` a port at the end of a line is not a password, unless a
 * colon follows before the `@`. The parity
 * test rewrites these four differences.
 * The exported name is historical — this list began as the lane-diff
 * check's rule set and the barrel keeps the old name. The shell twin's table
 * is the `PAT` heredoc in `scripts/lane-diff-check.sh` (its non-secret rows are declared in the parity test); the parity test that pins this
 * registry to that table is
 * `packages/shared/src/__tests__/lane-diff-pattern-parity.test.ts`. The
 * matched text is never reported — only the rule name.
 */
export const LANE_DIFF_SECRET_PATTERNS: readonly NamedSecretPattern[] = [
  { name: 'aws-access-key', regex: /AKIA[0-9A-Z]{16}/ },
  { name: 'github-token', regex: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: 'github-fine-grained-token', regex: /github_pat_[A-Za-z0-9_]{20,}/ },
  { name: 'private-key-block', regex: eitherOf(KEY_HEADER, LONG_KEY_HEADER.source) },
  { name: 'google-oauth-access-token', regex: /ya29\.[A-Za-z0-9_-]{20,}/ },
  { name: 'google-api-key', regex: /AIza[0-9A-Za-z_-]{30,}/ },
  { name: 'openai-style-key', regex: eitherOf(SK_KEY, SK_KEY_AFTER_LETTER) },
  { name: 'openrouter-key', regex: /sk-or-v1-[0-9a-f]{20,}/ },
  { name: 'slack-token', regex: /xox[abpr]-[A-Za-z0-9-]{10,}/ },
  { name: 'jwt', regex: eitherOf(JWT_AT_RUN_START, JWT_AFTER_SEPARATOR) },
  { name: 'ssh-public-key-material', regex: /ssh-(rsa|ed25519|dss|ecdsa) AAAA[A-Za-z0-9+/]{20,}/ },
  { name: 'opencode-server-password', regex: /OPENCODE_SERVER_PASSWORD[ \t\v\f\r]*=[ \t\v\f\r]*[^ \t\v\f\r]+/ },
  { name: 'agy-oauth-file', regex: /antigravity-oauth-token/ },
  { name: 'home-credential-path', regex: /\/home\/[a-z]+\/\.(ssh|config\/gh|gemini|aws|docker\/config\.json)/ },
  { name: 'password-assignment', regex: /[Pp]assword[ \t\v\f\r]*[:=][ \t\v\f\r]*["'][^"']{6,}["']/ },
  { name: 'token-assignment', regex: /[Tt]oken[ \t\v\f\r]*[:=][ \t\v\f\r]*["'][A-Za-z0-9_./+=-]{16,}["']/ },
  { name: 'basic-auth-url', regex: /https?:\/\/[^/:@ \t\v\f\r]+:(?!\d{1,5}\n[^/:@ \t\v\f\r]*@)[^/@ \t\v\f\r]{6,}@/ },
];

/**
 * The text with every run of whitespace (line breaks, tabs and the Unicode
 * spaces included) turned into one space: the folding a screen applies so that
 * a shape written over several lines reads as one. Linear in the text length.
 */
export function normaliseForScreen(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/**
 * True when any secret pattern matches anywhere in `text`. Scans only the
 * legacy six, not the canonical seventeen: widening the shared scan is the
 * SP-1 follow-up (`@fleet/operator-coordination` pins the narrow behaviour and
 * is Track C's package).
 */
export function containsSecretShape(text: string): boolean {
  if (typeof text !== 'string') {
    return false;
  }
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Returns the 1-based line numbers of the lines that contain a secret
 * shape, in ascending order with duplicates removed. Returns numbers
 * only — never the matched text.
 */
export function findSecretShapeLines(text: string): number[] {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  const lines = text.split('\n');
  const hits: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (containsSecretShape(lines[index])) {
      hits.push(index + 1);
    }
  }
  return hits;
}
