/**
 * The frozen redaction rule set for text that may reach an orchestrator model.
 *
 * Every rule replaces a match with `[redacted:<rule-name>]`; a matched value is
 * never returned, logged or included in a refusal. The patterns have bounded
 * quantifiers and are applied in one pass per rule, so the work is linear in
 * the input length for the rule set as a whole. A value that exceeds a rule's
 * bound fails closed: the whole text becomes that rule's redaction marker. The
 * module is pure: no clock, no I/O and no environment access.
 *
 * Written forms of a named value. The assignment rules read a bare name before
 * `=`, and a bare password or token name before `:`. The two rules after them
 * run on their result and add:
 * - a name in quotes, also with blanks in it (`"db password": "v"`), behind any
 *   number of backslashes (`\"name\":\"v\"`) or in brackets (`x["name"] = "v"`);
 * - a name before `=` that only has a closing quote (`NAME"=v`);
 * - bare and quoted secret, api key, access key, private key and signing key
 *   names before `:`, in camel, kebab, snake or spaced spelling;
 * - `Basic` credentials after an `Authorization` name, quoted or not;
 * - an authorization header value of any scheme, replacing the value only, with
 *   a value on the next line and folded continuation lines;
 * - password names spelled with `passwd`, `passphrase`, `pwd` or `pass`, bare,
 *   quoted or escaped; a bare value after `passphrase:` is the rest of its line.
 * A URL with no `@` before the next whitespace has no user part and stays.
 * In the query of a URL, a parameter whose name ends in `sig`, `signature`,
 * `code`, `auth` or `credential` after `-` or `_` has only its value replaced.
 * A query starts at any `?` after the first URL scheme of an unbroken run of
 * text and ends at `#`, whatever its values hold.
 * Control and invisible characters are removed before any rule runs. The place
 * where one stood between two word characters still counts as a word boundary.
 * Input past one megabyte of UTF-16 units is refused.
 * A double quote, a single quote and a backtick all count as quotes. The
 * assignment rules read a backtick value up to the first blank; the rest of it,
 * up to its closing backtick, is removed right after them.
 * A `case 'name':` label followed by a line end, a brace or a bare statement
 * keyword stays. Other forms are not read: a list or an object as the value, a
 * value on the next line after another name than an authorization header, a name
 * with other punctuation in it, or a name spelled with character escapes.
 * Two rules at the end of the set hide long runs of text. Every run of 32 or
 * more hexadecimal digits is hidden, one of letters only included, except a
 * labelled forty-digit commit id and the payload of a known id. A run of 40 or
 * more characters is hidden when a piece of it holds an upper-case letter, a
 * lower-case letter and a digit; a run of 40 or more characters whose every
 * piece between the slashes holds those three is hidden too. The known ids
 * inside a run stay readable.
 */

/** One named redaction rule. The pattern is cloned before use, so its state is never shared. */
export interface OrchestratorRedactionRule {
  readonly name: string;
  readonly pattern: RegExp;
  /** A character that can continue a bounded match; present means an overlong match fails closed. */
  readonly continuation?: RegExp;
  /** A match ending in this shape is complete even when another character follows it. */
  readonly complete?: RegExp;
  /** The match is an assignment header and its value is consumed by the bounded assignment scanner. */
  readonly assignment?: boolean;
  /** The assignment name that this rule redacts. */
  readonly assignmentName?: RegExp;
  /** Whether an overlong assignment name makes this rule fail the whole text closed. */
  readonly failOnLongName?: boolean;
  /** An operator-sensitive check for an assignment name, when the name depends on the operator. */
  readonly assignmentNameCheck?: (name: string, operator: string) => boolean;
  /** The match is an operator after a quoted, bracketed or colon-separated name. */
  readonly namedValue?: boolean;
  /** The match starts a URL whose credential fields are consumed by the bounded URL scanner. */
  readonly credentialUrl?: boolean;
  /** The match starts a URL query parameter whose value is consumed by the bounded query scanner. */
  readonly queryCredential?: boolean;
  /** The match is an authorization header name whose value is consumed by the bounded header scanner. */
  readonly authorizationHeader?: boolean;
  /** The bounded match scanner that decides which parts of a long run stay readable. */
  readonly scanner?: 'long-hex' | 'long-opaque-blob';
}

/** The result of redacting one bounded piece of text. */
export interface OrchestratorRedactionResult {
  readonly text: string;
  readonly redactions: number;
  readonly truncated: boolean;
}

function frozenRule(
  name: string,
  pattern: RegExp,
  continuation?: RegExp,
  complete?: RegExp,
): OrchestratorRedactionRule {
  return Object.freeze({
    name,
    pattern: Object.freeze(pattern),
    ...(continuation === undefined ? {} : { continuation: Object.freeze(continuation) }),
    ...(complete === undefined ? {} : { complete: Object.freeze(complete) }),
  });
}

function frozenAssignmentRule(
  name: string,
  namePattern: RegExp,
  failOnLongName = true,
  operatorPattern: RegExp = /(?==)/,
): OrchestratorRedactionRule {
  return Object.freeze({
    name,
    pattern: Object.freeze(operatorPattern),
    assignment: true,
    assignmentName: Object.freeze(namePattern),
    failOnLongName,
  });
}

function frozenNamedValueRule(name: string): OrchestratorRedactionRule {
  return Object.freeze({ name, pattern: Object.freeze(/[=:]/), namedValue: true });
}

function frozenCredentialUrlRule(name: string, pattern: RegExp): OrchestratorRedactionRule {
  return Object.freeze({ name, pattern: Object.freeze(pattern), credentialUrl: true });
}

function frozenQueryCredentialRule(name: string): OrchestratorRedactionRule {
  return Object.freeze({ name, pattern: Object.freeze(/[?&]/), queryCredential: true });
}

/** The password words that count anywhere in a name. */
const CREDENTIAL_WORD = /passwd|passphrase|pwd/i;
/** A name whose last part is "pass": after a separator, or as a capitalised part (`dbPass`, `DBPass`, not `COMPASS`). */
const COMPOUND_PASS = /[^A-Za-z0-9][Pp][Aa][Ss][Ss]$|[a-z0-9]P[Aa][Ss][Ss]$|[A-Z]Pass$/;
/** The word before a last part "pass" that is set off by a hyphen or a blank. */
const PASS_QUALIFIER = /(?:^|[^a-z0-9])([a-z0-9]{1,16})[- \t]pass$/i;
/** Words that count or order a pass over some work (`first-pass`), which is a phase and no credential name. */
const COUNTING_WORDS: ReadonlySet<string> = new Set([
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'one', 'two', 'three', 'single', 'multi', 'previous', 'next', 'last', 'final',
]);

/** Whether a name is a counted pass, such as `second-pass` or `11th pass`. */
function isCountedPass(name: string): boolean {
  const word = PASS_QUALIFIER.exec(name)?.[1]?.toLowerCase() ?? '';
  return COUNTING_WORDS.has(word) || /^\d{1,3}(?:st|nd|rd|th)$/.test(word);
}

/**
 * Whether an assignment name is one of the password words. Before an equals
 * sign every name that ends in "pass" counts (`dbpass=`). A colon also follows
 * ordinary words, so there "pass" must be a visible part of a compound name.
 */
function isCredentialAssignmentName(name: string, operator: string): boolean {
  if (CREDENTIAL_WORD.test(name)) {
    return true;
  }
  if (operator === '=') {
    return /pass$/i.test(name);
  }
  return COMPOUND_PASS.test(name) && !isCountedPass(name);
}

function frozenCredentialAssignmentRule(name: string): OrchestratorRedactionRule {
  return Object.freeze({
    name,
    pattern: Object.freeze(/(?=[=:])/),
    assignment: true,
    failOnLongName: true,
    assignmentNameCheck: isCredentialAssignmentName,
  });
}

function frozenAuthorizationHeaderRule(name: string): OrchestratorRedactionRule {
  return Object.freeze({
    name,
    pattern: Object.freeze(/\b(?:Proxy-)?Authorization/i),
    authorizationHeader: true,
  });
}

function frozenScannerRule(
  name: string,
  pattern: RegExp,
  scanner: 'long-hex' | 'long-opaque-blob',
): OrchestratorRedactionRule {
  return Object.freeze({ name, pattern: Object.freeze(pattern), scanner });
}

/**
 * The complete rule set. Names shared with `scripts/lane-diff-check.sh` keep
 * the same spelling there; `home-path` is the broader rule required for an
 * orchestrator snapshot.
 */
export const ORCHESTRATOR_REDACTION_RULES: readonly OrchestratorRedactionRule[] = Object.freeze([
  frozenRule('bearer-token', /\bBearer[ \t]{1,64}[A-Za-z0-9._~+/=-]{8,512}/i, /[A-Za-z0-9._~+/=-]/),
  frozenRule('github-token', /\bgh[pousr]_[A-Za-z0-9]{20,512}/, /[A-Za-z0-9]/),
  frozenRule('github-fine-grained-token', /\bgithub_pat_[A-Za-z0-9_]{20,1024}/, /[A-Za-z0-9_]/),
  frozenRule('gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,512}/, /[A-Za-z0-9_-]/),
  frozenRule('aws-access-key', /\bAKIA[0-9A-Z]{16}/, /[0-9A-Z]/),
  frozenRule(
    'private-key-block',
    /-----BEGIN(?: [A-Z]{1,32})? PRIVATE KEY-----(?:[\s\S]{0,65536}?-----END(?: [A-Z]{1,32})? PRIVATE KEY-----|[\s\S]{0,65536})/i,
    /[\s\S]/,
    /-----END(?: [A-Z]{1,32})? PRIVATE KEY-----$/,
  ),
  frozenRule('google-oauth-access-token', /\bya29\.[A-Za-z0-9_-]{20,512}/, /[A-Za-z0-9_-]/),
  frozenRule('google-api-key', /\bAIza[0-9A-Za-z_-]{30,512}/, /[0-9A-Za-z_-]/),
  frozenRule('openrouter-key', /\bsk-or-v1-[0-9a-f]{20,512}/, /[0-9a-f]/),
  frozenRule('openai-style-key', /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,512}/, /[A-Za-z0-9_-]/),
  frozenRule('slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,512}/, /[A-Za-z0-9-]/),
  frozenRule('jwt', /\beyJ[A-Za-z0-9_-]{20,512}(?:\.[A-Za-z0-9_-]{10,512}){0,2}/, /[A-Za-z0-9_-]/),
  frozenRule(
    'ssh-public-key-material',
    /\bssh-(?:rsa|ed25519|dss|ecdsa) AAAA[A-Za-z0-9+/]{20,1024}/i,
    /[A-Za-z0-9+/=]/,
  ),
  frozenRule('agy-oauth-file', new RegExp(`\\bantigravity-${'oauth'}-token\\b`, 'i')),
  frozenAssignmentRule('opencode-server-password', /^OPENCODE_SERVER_PASSWORD$/, false),
  frozenAssignmentRule('secret-env-assignment', /(?:TOKEN|SECRET|PASSWORD|KEY)/i),
  frozenAssignmentRule('password-assignment', /PASSWORD/i, true, /(?=[=:])/),
  frozenAssignmentRule('token-assignment', /TOKEN/i, true, /(?=[=:])/),
  frozenCredentialAssignmentRule('credential-assignment'),
  frozenCredentialUrlRule('basic-auth-url', /:\/\//),
  // The user name keeps its dots (`lane.tester`), so a dotted home path is
  // one match and not a match that stops at the dot.
  frozenRule('home-path', /\/home\/[A-Za-z0-9._-]{1,64}(?:\/[^\s"'<>]{0,1024})?/i, /[^\s"'<>]/),
  frozenRule('email-address', /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\b/i, /[A-Za-z0-9._%+-]/),
  // The rules above come first and unchanged, so these two can only remove more.
  // Only after an authorization name, so the plain word "basic" stays.
  frozenRule(
    'basic-credential',
    /\bBasic(?<=\bAuthorization[\\"'`\]]{0,64}[ \t]{0,64}[:=][ \t]{0,64}[\\"'`]{0,64}Basic)[ \t]{1,64}[A-Za-z0-9+/=_-]{4,512}/i,
    /[A-Za-z0-9+/=_-]/,
  ),
  frozenAuthorizationHeaderRule('authorization-header'),
  frozenNamedValueRule('named-value'),
  frozenQueryCredentialRule('url-query-credential'),
  frozenScannerRule('long-hex', /[0-9A-Fa-f]{32,}/, 'long-hex'),
  frozenScannerRule('long-opaque-blob', /[A-Za-z0-9+/_-]{40,}={0,2}/, 'long-opaque-blob'),
]);

const INVALID_REDACTION_RESULT: OrchestratorRedactionResult = Object.freeze({
  text: '',
  redactions: 0,
  truncated: true,
});

/** The largest input scanned in one pass, in UTF-16 code units. */
const MAX_REDACTION_INPUT_LENGTH = 1024 * 1024;

/**
 * A run of control and invisible characters: the control characters except tab,
 * line feed and carriage return, every code point that Unicode lists as ignorable
 * in display (soft hyphen, zero-width characters, direction marks, overrides and
 * isolates, invisible operators, tags) and the interlinear annotation marks.
 */
const INVISIBLE_RUN = /(?:(?![\t\n\r])[\p{Cc}\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB])+/gu;
/** Marks a joint in the scanned text. It is itself removed from every input, so it is never ambiguous. */
const JOINT_MARK = '\u2060';

/**
 * Text without invisible characters. A joint is an index at which one was
 * removed between two word characters: a rule may start or end a word there.
 */
interface ScanText {
  readonly text: string;
  readonly joints: readonly number[];
  /** The text with a mark at every joint. */
  readonly marked: string;
}

/** One span of the scanned text and what replaces it. */
interface Edit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function scanText(text: string, joints: readonly number[]): ScanText {
  if (joints.length === 0) {
    return { text, joints, marked: text };
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const joint of joints) {
    parts.push(text.slice(cursor, joint), JOINT_MARK);
    cursor = joint;
  }
  return { text, joints, marked: `${parts.join('')}${text.slice(cursor)}` };
}

/** Removes control and invisible characters and records the joints; tab, line feed and carriage return stay. */
function removeInvisibleCharacters(text: string): ScanText {
  const parts: string[] = [];
  const joints: number[] = [];
  let cursor = 0;
  let length = 0;
  for (const match of text.matchAll(INVISIBLE_RUN)) {
    const end = match.index + match[0].length;
    parts.push(text.slice(cursor, match.index));
    length += match.index - cursor;
    if (/\w/.test(text.charAt(match.index - 1)) && /\w/.test(text.charAt(end))) {
      joints.push(length);
    }
    cursor = end;
  }
  return cursor === 0 ? scanText(text, []) : scanText(`${parts.join('')}${text.slice(cursor)}`, joints);
}

/** Applies edits that are in order and do not overlap, and moves the joints outside them along. */
function applyEdits(source: ScanText, edits: readonly Edit[]): ScanText {
  if (edits.length === 0) {
    return source;
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    parts.push(source.text.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  const joints: number[] = [];
  let passed = 0;
  let shift = 0;
  for (const joint of source.joints) {
    let edit = edits[passed];
    while (edit !== undefined && edit.end < joint) {
      shift += edit.replacement.length - (edit.end - edit.start);
      passed += 1;
      edit = edits[passed];
    }
    if (edit === undefined || edit.start > joint) {
      joints.push(joint + shift);
    }
  }
  return scanText(`${parts.join('')}${source.text.slice(cursor)}`, joints);
}

/** How many of the first `length` ascending values are below `limit`. */
function countBelow(length: number, limit: number, valueAt: (index: number) => number): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (valueAt(middle) < limit) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** One part of a pattern source: a boundary, an escape, a class, a group mark, a quantifier or a character. */
const PATTERN_PART = /\\.|\[(?:\\.|[^\]\\])*\]|\(\?<?[:=!]|\{\d+(?:,\d*)?\}|[^]/g;
/** The parts that match no character themselves. */
const PATTERN_STRUCTURE = /^(?:\\b|\(.*|[)|?*+]|\{.+)$/;

/** The same pattern for marked text: a joint mark may follow every character of a match. */
function jointPattern(pattern: RegExp): RegExp {
  const source = pattern.source.replace(PATTERN_PART, (part) =>
    PATTERN_STRUCTURE.test(part) ? part : `(?:${part}${JOINT_MARK}?)`,
  );
  return new RegExp(source, `${pattern.flags}g`);
}

/** One match of a rule pattern, as a span of the text without joint marks. */
interface RuleMatch {
  readonly start: number;
  readonly end: number;
}

/**
 * A search for a rule pattern from a given index on. Only a pattern with a word
 * boundary reads the marked text; every index outside refers to the plain text.
 */
function ruleSearch(source: ScanText, rule: OrchestratorRedactionRule): (from: number) => RuleMatch | undefined {
  const { text, joints, marked } = source;
  if (joints.length === 0 || !rule.pattern.source.includes(String.raw`\b`)) {
    const pattern = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
    return (from) => {
      pattern.lastIndex = from;
      const match = pattern.exec(text);
      return match === null ? undefined : { start: match.index, end: match.index + match[0].length };
    };
  }
  const pattern = jointPattern(rule.pattern);
  const plain = (index: number): number =>
    index - countBelow(joints.length, index, (joint) => (joints[joint] ?? 0) + joint);
  return (from) => {
    pattern.lastIndex = from + countBelow(joints.length, from, (joint) => joints[joint] ?? 0);
    const match = pattern.exec(marked);
    return match === null ? undefined : { start: plain(match.index), end: plain(match.index + match[0].length) };
  };
}

/** Whether a bounded match stopped while the credential shape could continue. */
function isOverlongMatch(rule: OrchestratorRedactionRule, text: string, match: RuleMatch): boolean {
  const continuation = rule.continuation;
  if (continuation === undefined) {
    return false;
  }
  if (match.end >= text.length || !continuation.test(text.charAt(match.end))) {
    return false;
  }
  return rule.complete === undefined || !rule.complete.test(text.slice(match.start, match.end));
}

const MAX_ASSIGNMENT_NAME_LENGTH = 1024;
const MAX_ASSIGNMENT_VALUE_LENGTH = 4096;
const MAX_ASSIGNMENT_SPACES = 64;

interface AssignmentHeader {
  readonly name: string;
  readonly nameStart: number;
  readonly valueStart: number;
  readonly overlong: boolean;
}

interface AssignmentValue {
  readonly end: number;
  readonly overlong: boolean;
}

/** Whether a character separates an unquoted assignment value from the next token. */
function isAssignmentWhitespace(character: string): boolean {
  return character === ' ' || character === '\t' || character === '\r' || character === '\n';
}

/** Whether a character may occur in an environment-variable name. */
function isAssignmentNameCharacter(character: string): boolean {
  return /[A-Za-z0-9_.-]/.test(character);
}

/**
 * Reads the bounded name before one equals sign. A name longer than the bound
 * is marked overlong so a sensitive-assignment rule can fail the text closed.
 */
function readAssignmentHeader(text: string, equalsIndex: number): AssignmentHeader {
  let index = equalsIndex - 1;
  let spaces = 0;
  while (index >= 0 && (text.charAt(index) === ' ' || text.charAt(index) === '\t')) {
    index -= 1;
    spaces += 1;
  }
  const nameEnd = index + 1;
  let nameLength = 0;
  while (index >= 0 && isAssignmentNameCharacter(text.charAt(index))) {
    index -= 1;
    nameLength += 1;
    if (nameLength > MAX_ASSIGNMENT_NAME_LENGTH) {
      return { name: '', nameStart: index + 1, valueStart: equalsIndex + 1, overlong: true };
    }
  }
  const nameStart = index + 1;
  let valueStart = equalsIndex + 1;
  let valueSpaces = 0;
  while (valueStart < text.length && (text.charAt(valueStart) === ' ' || text.charAt(valueStart) === '\t')) {
    valueStart += 1;
    valueSpaces += 1;
  }
  return {
    name: text.slice(nameStart, nameEnd),
    nameStart,
    valueStart,
    overlong: spaces > MAX_ASSIGNMENT_SPACES || valueSpaces > MAX_ASSIGNMENT_SPACES,
  };
}

/**
 * One escaped character inside an assignment value. A trailing backslash ends
 * the value; an escape that would cross the bound makes the value overlong.
 */
type EscapeStep =
  | { readonly kind: 'step'; readonly index: number; readonly count: number }
  | { readonly kind: 'done'; readonly value: AssignmentValue };

/** Reads the escaped character at `index` without running past the bound. */
function readEscape(text: string, index: number, count: number): EscapeStep {
  if (index + 1 >= text.length) {
    return { kind: 'done', value: { end: text.length, overlong: false } };
  }
  if (count + 2 > MAX_ASSIGNMENT_VALUE_LENGTH) {
    return { kind: 'done', value: { end: index, overlong: true } };
  }
  return { kind: 'step', index: index + 2, count: count + 2 };
}

/**
 * Consumes a quoted assignment value without running past its bound. The
 * value includes its closing quote, may contain spaces and treats an escaped
 * quote as content.
 */
function consumeQuotedAssignmentValue(text: string, start: number, quote: string): AssignmentValue {
  let index = start + 1;
  let count = 0;
  while (index < text.length && count < MAX_ASSIGNMENT_VALUE_LENGTH) {
    const character = text.charAt(index);
    if (character === '\\') {
      const escape = readEscape(text, index, count);
      if (escape.kind === 'done') {
        return escape.value;
      }
      index = escape.index;
      count = escape.count;
      continue;
    }
    if (character === quote) {
      return { end: index + 1, overlong: false };
    }
    index += 1;
    count += 1;
  }
  if (index < text.length && text.charAt(index) === quote) {
    return { end: index + 1, overlong: false };
  }
  return { end: index, overlong: index < text.length };
}

/** Consumes an unquoted assignment value up to the first whitespace. */
function consumeUnquotedAssignmentValue(text: string, start: number): AssignmentValue {
  let index = start;
  let count = 0;
  while (index < text.length && count < MAX_ASSIGNMENT_VALUE_LENGTH) {
    const character = text.charAt(index);
    if (character === '\\') {
      const escape = readEscape(text, index, count);
      if (escape.kind === 'done') {
        return escape.value;
      }
      index = escape.index;
      count = escape.count;
      continue;
    }
    if (isAssignmentWhitespace(character)) {
      break;
    }
    index += 1;
    count += 1;
  }
  const overlong = index < text.length && count === MAX_ASSIGNMENT_VALUE_LENGTH && !isAssignmentWhitespace(text.charAt(index));
  return { end: index, overlong };
}

/**
 * Consumes one assignment value without running past its bound. A quoted value
 * includes its closing quote, may contain spaces and treats an escaped quote as
 * content. An overlong value is reported so the caller can fail closed.
 */
function consumeAssignmentValue(text: string, start: number): AssignmentValue {
  const quote = text.charAt(start);
  if (quote === '"' || quote === "'") {
    return consumeQuotedAssignmentValue(text, start, quote);
  }
  return consumeUnquotedAssignmentValue(text, start);
}

/** Whether an unquoted value after this name is the whole rest of its line, blanks included. */
function readsWholeLine(name: string, operator: string): boolean {
  return operator === ':' && /passphrase/i.test(name);
}

function isLineBreak(character: string): boolean {
  return character === '\r' || character === '\n';
}

/** Consumes the rest of a line, from `start` on. */
function consumeLine(text: string, start: number): AssignmentValue {
  let index = start;
  while (index < text.length && !isLineBreak(text.charAt(index))) {
    if (index - start >= MAX_ASSIGNMENT_VALUE_LENGTH) {
      return { end: index, overlong: true };
    }
    index += 1;
  }
  return { end: index, overlong: false };
}

/** The names that count before an equals sign. */
const EQUALS_NAME = /TOKEN|SECRET|PASSWORD|KEY/i;
/** The names that count before a colon; a plain `key: value` in prose stays. */
const COLON_NAME = /TOKEN|PASSWORD|(?:api|access|private|signing|secret)[ \t_.-]?key/i;
/** The word "secret" in a name before a colon; a longer word such as "secretary" does not count. */
const SECRET_WORD = /[Ss][Ee][Cc][Rr][Ee](?:t[Ss]?(?![a-z])|T[Ss]?(?![A-Za-z]))/;
/** What may follow a `case` label without being a value. */
const CASE_BODY = /^(?:\{|(?:return|break|throw|continue);?)?$/;

interface NamedHeader {
  readonly name: string;
  readonly start: number;
  readonly quoted: boolean;
  readonly overlong: boolean;
}

function isBlank(character: string): boolean {
  return character === ' ' || character === '\t';
}

function isBackslash(character: string): boolean {
  return character === '\\';
}

function isQuote(character: string): boolean {
  return character === '"' || character === "'" || character === '`';
}

/** The last index at or before `index` whose character does not satisfy `accepts`. */
function skipBack(text: string, index: number, accepts: (character: string) => boolean): number {
  let current = index;
  while (current >= 0 && accepts(text.charAt(current))) {
    current -= 1;
  }
  return current;
}

/** Whether a name counts before this operator. */
function isSensitiveName(name: string, operator: string): boolean {
  if (isCredentialAssignmentName(name, operator)) {
    return true;
  }
  return operator === ':' ? COLON_NAME.test(name) || SECRET_WORD.test(name) : EQUALS_NAME.test(name);
}

/** Reads the unquoted name that ends at `last`. */
function readBareName(text: string, last: number): NamedHeader {
  const start = skipBack(text, last, isAssignmentNameCharacter) + 1;
  return { name: text.slice(start, last + 1), start, quoted: false, overlong: false };
}

/**
 * Reads the name before one operator. No name holds an operator or a quote, so
 * each character is read for a fixed number of operators at most.
 */
function readNamedHeader(text: string, operator: number): NamedHeader | undefined {
  let closing = skipBack(text, operator - 1, isBlank);
  const bracketed = text.charAt(closing) === ']';
  if (bracketed) {
    closing = skipBack(text, closing - 1, isBlank);
  }
  const quote = text.charAt(closing);
  if (!isQuote(quote)) {
    // The assignment rules already read every bare name before an equals sign.
    return bracketed || text.charAt(operator) === '=' ? undefined : readBareName(text, closing);
  }
  const last = skipBack(text, closing - 1, isBackslash);
  const opening = skipBack(text, last, (character) => isAssignmentNameCharacter(character) || isBlank(character));
  if (last - opening > MAX_ASSIGNMENT_NAME_LENGTH) {
    return { name: '', start: opening + 1, quoted: true, overlong: true };
  }
  if (text.charAt(opening) !== quote) {
    return text.charAt(operator) === '=' ? readBareName(text, last) : undefined;
  }
  let before = skipBack(text, opening - 1, isBackslash);
  if (bracketed) {
    const bracket = skipBack(text, before, isBlank);
    before = text.charAt(bracket) === '[' ? bracket - 1 : before;
  }
  return { name: text.slice(opening + 1, last + 1), start: before + 1, quoted: true, overlong: false };
}

/**
 * Whether a quote behind `slashes` backslashes ends a value that was opened
 * behind `opened` backslashes: one level of escaping is taken off at a time.
 */
function closesEscapedValue(slashes: number, opened: number): boolean {
  let left = slashes;
  let levels = opened;
  while (levels > 0 && left % 2 === 1) {
    left = (left - 1) / 2;
    levels = Math.floor((levels - 1) / 2);
  }
  return left % 2 === 0;
}

/** Consumes a value whose opening quote stood behind `opened` backslashes. */
function consumeEscapedQuotedValue(text: string, start: number, quote: string, opened: number): AssignmentValue {
  let slashes = 0;
  for (let index = start; index < text.length; index += 1) {
    if (index - start > MAX_ASSIGNMENT_VALUE_LENGTH) {
      return { end: index, overlong: true };
    }
    const character = text.charAt(index);
    if (character === quote && closesEscapedValue(slashes, opened)) {
      return { end: index + 1, overlong: false };
    }
    slashes = isBackslash(character) ? slashes + 1 : 0;
  }
  return { end: text.length, overlong: false };
}

/** The number of backslashes before the quote that opens a value, or -1 when none opens it. */
function openingSlashes(text: string, start: number): number {
  let opening = start;
  while (isBackslash(text.charAt(opening))) {
    opening += 1;
  }
  return isQuote(text.charAt(opening)) ? opening - start : -1;
}

/** The index after an operator, the rest of a longer one (`:=`, `=>`) and blanks. */
function namedValueStart(text: string, operator: number): number {
  let index = operator + 1;
  while (index < text.length && /[=:> \t]/.test(text.charAt(index))) {
    index += 1;
  }
  return index;
}

/** Whether a quoted name is a `case` label in front of nothing but code. */
function isCaseLabel(text: string, header: NamedHeader, value: string): boolean {
  return header.quoted && CASE_BODY.test(value) && /\bcase[ \t]{1,8}$/.test(text.slice(Math.max(0, header.start - 16), header.start));
}

/** The value after a named operator, and where the search for further names goes on. */
interface NamedValue extends AssignmentValue {
  readonly next: number;
  /** The end of the unquoted run that this value belongs to. */
  readonly unquotedEnd: number;
}

/**
 * Consumes the value that starts at `start`. An unquoted value is searched again
 * for further names, because a quoted value with blanks may begin inside it; the
 * end of the unquoted run is read only once.
 */
function consumeNamedValue(text: string, start: number, wholeLine: boolean, unquotedEnd: number): NamedValue {
  const slashes = openingSlashes(text, start);
  if (slashes >= 0) {
    const value =
      slashes === 0
        ? consumeQuotedAssignmentValue(text, start, text.charAt(start))
        : consumeEscapedQuotedValue(text, start + slashes + 1, text.charAt(start + slashes), slashes);
    return { ...value, next: value.end, unquotedEnd };
  }
  if (start < unquotedEnd && !wholeLine) {
    return { end: unquotedEnd, overlong: false, next: start, unquotedEnd };
  }
  const value = wholeLine ? consumeLine(text, start) : consumeAssignmentValue(text, start);
  const end = Math.max(value.end, unquotedEnd);
  return { end, overlong: value.overlong, next: start, unquotedEnd: end };
}

/** What a scan over the whole text decides: its edits in order, and whether the text fails closed after them. */
interface ScanEdits {
  readonly edits: readonly Edit[];
  readonly failed: boolean;
}

/** Finds every named value; spans that touch become one edit. */
function namedValueEdits(text: string): ScanEdits {
  const pattern = /[=:]/g;
  const edits: Edit[] = [];
  let unquotedEnd = 0;
  let lineEnd = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const header = readNamedHeader(text, match.index);
    if (header?.overlong === true) {
      return { edits, failed: true };
    }
    if (header === undefined || !isSensitiveName(header.name, match[0])) {
      continue;
    }
    const start = namedValueStart(text, match.index);
    const wholeLine = readsWholeLine(header.name, match[0]);
    const value = consumeNamedValue(text, start, wholeLine && start >= lineEnd, unquotedEnd);
    if (value.overlong) {
      return { edits, failed: true };
    }
    if (isCaseLabel(text, header, text.slice(start, value.end))) {
      continue;
    }
    const last = edits.at(-1);
    if (last === undefined || header.start >= last.end) {
      edits.push({ start: header.start, end: value.end, replacement: '[redacted:named-value]' });
    } else {
      edits[edits.length - 1] = { ...last, end: Math.max(last.end, value.end) };
    }
    unquotedEnd = value.unquotedEnd;
    lineEnd = wholeLine ? unquotedEnd : lineEnd;
    pattern.lastIndex = value.next;
  }
  return { edits, failed: false };
}

/**
 * Stands after a marker, with the opening backtick behind it, while the rest of
 * a backtick value is still in the text. The assignment rules treat it as an
 * ordinary character, so they match exactly what they match without it.
 */
const OPEN_VALUE = '\uE000';
const OPEN_VALUE_PATTERN = /\uE000(\\*)`/g;

/** The open-value mark for an assignment value that ends at `end`, or nothing when it is complete. */
function openValueMark(text: string, start: number, end: number): string {
  const slashes = openingSlashes(text, start);
  if (slashes < 0 || text.charAt(start + slashes) !== '`') {
    return '';
  }
  const value =
    slashes === 0
      ? consumeQuotedAssignmentValue(text, start, '`')
      : consumeEscapedQuotedValue(text, start + slashes + 1, '`', slashes);
  return value.end > end ? `${OPEN_VALUE}${text.slice(start, start + slashes + 1)}` : '';
}

/** The last open-value mark inside a span that a later rule replaces. */
function carriedMark(span: string): string {
  return span.includes(OPEN_VALUE) ? ([...span.matchAll(OPEN_VALUE_PATTERN)].at(-1)?.[0] ?? '') : '';
}

/** Finds the rest of every open backtick value, with its mark. */
function openValueEdits(text: string): ScanEdits {
  const pattern = new RegExp(OPEN_VALUE_PATTERN.source, 'g');
  const edits: Edit[] = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const slashes = match[1]?.length ?? 0;
    const start = match.index + match[0].length;
    const value =
      slashes === 0
        ? consumeQuotedAssignmentValue(text, start - 1, '`')
        : consumeEscapedQuotedValue(text, start, '`', slashes);
    if (value.overlong) {
      return { edits, failed: true };
    }
    edits.push({ start: match.index, end: value.end, replacement: '' });
    pattern.lastIndex = value.end;
  }
  return { edits, failed: false };
}

const MAX_URL_SCHEME_LENGTH = 64;
const MAX_URL_USERNAME_LENGTH = 128;
const MAX_URL_PASSWORD_LENGTH = 256;
const MAX_URL_REMAINDER_LENGTH = 1024;

interface CredentialUrl {
  readonly end: number;
  readonly matched: boolean;
  readonly overlong: boolean;
}

interface UrlScheme {
  readonly start: number;
  readonly valid: boolean;
  readonly overlong: boolean;
}

/** Whether a character may occur in a URI scheme. */
function isUrlSchemeCharacter(character: string): boolean {
  return /[A-Za-z0-9+.-]/.test(character);
}

/** Reads the bounded scheme immediately before one `://` marker. */
function readUrlScheme(text: string, markerIndex: number): UrlScheme {
  let index = markerIndex - 1;
  let length = 0;
  while (index >= 0 && isUrlSchemeCharacter(text.charAt(index))) {
    index -= 1;
    length += 1;
    if (length > MAX_URL_SCHEME_LENGTH) {
      return { start: index + 1, valid: false, overlong: true };
    }
  }
  // A scheme starts with a letter; what stands before the first one belongs to the text around the URL.
  const letter = text.slice(index + 1, markerIndex).search(/[A-Za-z]/);
  return { start: index + 1 + Math.max(letter, 0), valid: letter >= 0, overlong: false };
}

/** One URL segment, read up to its delimiter. */
interface UrlSegment {
  /** The index of the delimiter, or the end of the text. */
  readonly end: number;
  /** Whether the delimiter was found before the text ended. */
  readonly found: boolean;
  /** Whether the segment ran past its bound. */
  readonly overlong: boolean;
}

/**
 * Consumes one URL segment up to its delimiter. A segment that holds
 * whitespace is not part of a URL; a segment longer than its bound is
 * overlong and fails the caller closed.
 */
function consumeUrlSegment(text: string, start: number, delimiter: string, maxLength: number): UrlSegment {
  let index = start;
  let length = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === delimiter) {
      break;
    }
    if (isAssignmentWhitespace(character)) {
      return { end: index, found: false, overlong: false };
    }
    index += 1;
    length += 1;
    if (length > maxLength) {
      return { end: index, found: false, overlong: true };
    }
  }
  return { end: index, found: index < text.length, overlong: false };
}

/** The remainder of one URL, read up to the first whitespace. */
interface UrlRemainder {
  readonly end: number;
  readonly overlong: boolean;
}

/** Consumes the remainder of one URL after its at sign. */
function consumeUrlRemainder(text: string, start: number): UrlRemainder {
  let index = start;
  let remainderLength = 0;
  while (index < text.length && !isAssignmentWhitespace(text.charAt(index))) {
    index += 1;
    remainderLength += 1;
    if (remainderLength > MAX_URL_REMAINDER_LENGTH) {
      return { end: index, overlong: true };
    }
  }
  return { end: index, overlong: false };
}

/**
 * Consumes a URL userinfo section and its remainder. A URL without embedded
 * credentials is not a match. An overlong credential or remainder is reported
 * so the caller can fail the whole text closed.
 */
function consumeCredentialUrl(text: string, start: number): CredentialUrl {
  const user = consumeUrlSegment(text, start, ':', MAX_URL_USERNAME_LENGTH);
  if (user.overlong) {
    return { end: user.end, matched: true, overlong: true };
  }
  if (!user.found) {
    return { end: user.end, matched: false, overlong: false };
  }
  const password = consumeUrlSegment(text, user.end + 1, '@', MAX_URL_PASSWORD_LENGTH);
  if (password.overlong) {
    return { end: password.end, matched: true, overlong: true };
  }
  if (!password.found) {
    return { end: password.end, matched: false, overlong: false };
  }
  const remainder = consumeUrlRemainder(text, password.end + 1);
  return { end: remainder.end, matched: true, overlong: remainder.overlong };
}

const MAX_QUERY_CREDENTIAL_NAME_LENGTH = 1024;
const MAX_QUERY_CREDENTIAL_VALUE_LENGTH = 4096;
/** Query parameter names whose last `-` or `_` part carries a credential. */
const QUERY_CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  'sig', 'signature', 'code', 'auth', 'credential',
]);

/**
 * Cached forward scan of one whitespace-delimited run. Every URL marker in the
 * run shares this scan, so many markers cost one pass over the run.
 */
interface UrlMarkerRun {
  start: number;
  end: number;
  ats: number[];
  /** Where the first valid or overlong scheme of the run ends, or infinity. */
  firstScheme: number;
  questions: number[];
  hashes: number[];
}

function newUrlMarkerRun(): UrlMarkerRun {
  return { start: -1, end: -1, ats: [], firstScheme: Number.POSITIVE_INFINITY, questions: [], hashes: [] };
}

/** Whether a `://` with a valid or overlong scheme before it stands at `index`. */
function isUrlSchemeEnd(text: string, index: number): boolean {
  if (!text.startsWith('://', index)) {
    return false;
  }
  const scheme = readUrlScheme(text, index);
  return scheme.valid || scheme.overlong;
}

/** The cached whitespace-delimited run containing `index`. */
function urlMarkerRun(text: string, index: number, cache: UrlMarkerRun): UrlMarkerRun {
  if (cache.start <= index && index < cache.end) {
    return cache;
  }
  let start = index;
  while (start > 0 && !isAssignmentWhitespace(text.charAt(start - 1))) {
    start -= 1;
  }
  let end = start;
  const ats: number[] = [];
  let firstScheme = Number.POSITIVE_INFINITY;
  const questions: number[] = [];
  const hashes: number[] = [];
  while (end < text.length && !isAssignmentWhitespace(text.charAt(end))) {
    const character = text.charAt(end);
    if (character === '@') {
      ats.push(end);
    } else if (character === '?') {
      questions.push(end);
    } else if (character === '#') {
      hashes.push(end);
    } else if (firstScheme > end && isUrlSchemeEnd(text, end)) {
      firstScheme = end;
    }
    end += 1;
  }
  cache.start = start;
  cache.end = end;
  cache.ats = ats;
  cache.firstScheme = firstScheme;
  cache.questions = questions;
  cache.hashes = hashes;
  return cache;
}

/** Whether a character ends the value of a query credential parameter. */
function isQueryValueEnd(character: string): boolean {
  return (
    character === '&' ||
    character === '#' ||
    character === '<' ||
    character === '>' ||
    isQuote(character) ||
    isAssignmentWhitespace(character)
  );
}

/** Consumes one query value up to its delimiter or its bound. */
function consumeQueryCredentialValue(text: string, start: number): { readonly end: number; readonly overlong: boolean } {
  let index = start;
  while (index < text.length && !isQueryValueEnd(text.charAt(index))) {
    if (index - start >= MAX_QUERY_CREDENTIAL_VALUE_LENGTH) {
      return { end: index, overlong: true };
    }
    index += 1;
  }
  return { end: index, overlong: false };
}

/** The name before one query value, and where its equals sign stands. */
interface QueryName {
  readonly end: number;
  readonly equals: number;
  readonly overlong: boolean;
}

function readQueryName(text: string, start: number): QueryName {
  let index = start;
  while (index < text.length && !isQueryValueEnd(text.charAt(index)) && text.charAt(index) !== '?') {
    if (text.charAt(index) === '=') {
      break;
    }
    index += 1;
    if (index - start > MAX_QUERY_CREDENTIAL_NAME_LENGTH) {
      return { end: index, equals: -1, overlong: true };
    }
  }
  return { end: index, equals: text.charAt(index) === '=' ? index : -1, overlong: false };
}

/** Whether the last `-` or `_` part of a query name is one of the credential words. */
function isQueryCredentialName(name: string): boolean {
  const last = name.split(/[-_]/).at(-1)?.toLowerCase() ?? '';
  return QUERY_CREDENTIAL_NAMES.has(last);
}

/** The last of the ascending `positions` below `limit`, or -1. */
function lastBelow(positions: readonly number[], limit: number): number {
  return positions[countBelow(positions.length, limit, (index) => positions[index] ?? 0) - 1] ?? -1;
}

/**
 * Whether `marker` stands in the query of a URL in `run`: a `?` stands at or
 * before it with no `#` between them, and the first scheme of the run stands
 * before that `?`. What a query value holds makes no difference.
 */
function isInUrlQuery(marker: number, run: UrlMarkerRun): boolean {
  const question = lastBelow(run.questions, marker + 1);
  return question > lastBelow(run.hashes, marker) && run.firstScheme < question;
}

const MAX_AUTHORIZATION_VALUE_LENGTH = 4096;

interface AuthorizationValue {
  readonly start: number;
  readonly end: number;
  readonly overlong: boolean;
}

const REDACTION_MARKER_PATTERN = /\[redacted:(?:bearer-token|basic-credential)\]/;
/** What ends a quoted value whose name is quoted too: the next part of the same structure. */
const NEXT_STRUCTURE_PART = /(?:\s|\\+[nrt])*[,;)}\]]/y;
/** The rest of a line that holds nothing but closing punctuation. */
const ONLY_CLOSERS = /^[\s,;)}\]\\"'`]*$/;

/** Whether a character may stand between an authorization name and its operator. */
function isAuthorizationNameTail(character: string): boolean {
  return isBlank(character) || isBackslash(character) || isQuote(character) || character === ']';
}

/** The index after the line break at `index`. */
function afterLineBreak(text: string, index: number): number {
  return text.startsWith('\r\n', index) ? index + 2 : index + 1;
}

/** The first index from `start` on that holds no blank. */
function skipBlanks(text: string, start: number): number {
  let index = start;
  while (index < text.length && isBlank(text.charAt(index))) {
    index += 1;
  }
  return index;
}

/**
 * The index of the operator after an authorization name, or -1 when none follows.
 */
function authorizationOperator(text: string, afterName: number): number {
  let index = afterName;
  while (index < text.length && isAuthorizationNameTail(text.charAt(index))) {
    index += 1;
  }
  return text.charAt(index) === ':' || text.charAt(index) === '=' ? index : -1;
}

/** The index where the value after an operator starts, on the same line or on the next one. */
function authorizationValueStart(text: string, operator: number): number {
  const index = skipBlanks(text, operator + 1);
  return isLineBreak(text.charAt(index)) ? skipBlanks(text, afterLineBreak(text, index)) : index;
}

/**
 * Consumes a bare header value from `from` on, up to the end of its line and over
 * every folded line, which starts with a blank. The bound counts from `start`.
 */
function consumeBareAuthorizationValue(text: string, start: number, from = start): AuthorizationValue {
  let index = from;
  while (index < text.length) {
    if (isLineBreak(text.charAt(index)) && !isBlank(text.charAt(afterLineBreak(text, index)))) {
      break;
    }
    if (index - start >= MAX_AUTHORIZATION_VALUE_LENGTH) {
      return { start, end: index, overlong: true };
    }
    index += 1;
  }
  return { start, end: index, overlong: false };
}

/** Whether a quoted header value is complete at `end`, so that nothing after it belongs to it. */
function endsAfterQuote(text: string, end: number, quotedName: boolean): boolean {
  NEXT_STRUCTURE_PART.lastIndex = end;
  return quotedName && NEXT_STRUCTURE_PART.test(text);
}

/**
 * Consumes a quoted header value up to its closing quote. Further text after the
 * quote belongs to the value too, unless it is closing punctuation or, after a
 * quoted name, the next part of the structure.
 */
function consumeQuotedAuthorizationValue(
  text: string,
  start: number,
  quote: string,
  opened: number,
  quotedName: boolean,
): AuthorizationValue {
  let index = start;
  let slashes = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === quote && closesEscapedValue(slashes, opened)) {
      const content = { start, end: index - slashes, overlong: false };
      if (endsAfterQuote(text, index + 1, quotedName)) {
        return content;
      }
      const line = consumeBareAuthorizationValue(text, start, index + 1);
      return ONLY_CLOSERS.test(text.slice(index + 1, line.end)) ? content : line;
    }
    if (index - start >= MAX_AUTHORIZATION_VALUE_LENGTH) {
      return { start, end: index, overlong: true };
    }
    slashes = isBackslash(character) ? slashes + 1 : 0;
    index += 1;
  }
  return { start, end: index, overlong: false };
}

/**
 * Decides what one authorization header match does. Only the value is
 * replaced. A value that is exactly one bearer or basic marker stays, also with
 * a closing quote behind it. A larger value that holds such a marker is replaced
 * by it as a whole, so those rules keep their own marks; an overlong value fails
 * the whole text closed. The scan goes on after the value, so each character is
 * read for one header only.
 */
function authorizationHeaderStep(text: string, match: RuleMatch): RuleStep {
  const operator = authorizationOperator(text, match.end);
  if (operator < 0) {
    return skipStep(match);
  }
  const start = authorizationValueStart(text, operator);
  const slashes = openingSlashes(text, start);
  const quotedName = /["'`]/.test(text.slice(match.end, operator));
  const value =
    slashes < 0
      ? consumeBareAuthorizationValue(text, start)
      : consumeQuotedAuthorizationValue(text, start + slashes + 1, text.charAt(start + slashes), slashes, quotedName);
  if (value.overlong) {
    return { kind: 'fail-closed' };
  }
  const content = text.slice(value.start, value.end).trim();
  const marker = REDACTION_MARKER_PATTERN.exec(content)?.[0];
  const rest = marker !== undefined && content.startsWith(marker) ? content.slice(marker.length) : content;
  if (content === '' || (rest !== content && /^\\*["'`]?$/.test(rest))) {
    return { kind: 'skip', next: Math.max(value.end, match.end) };
  }
  return redactStep(value.start, value.end, value.end, marker);
}

/**
 * What one rule step decides about the text: replace one span, leave the
 * text alone and move the scan on, or fail the whole text closed.
 */
type RuleStep =
  | {
      readonly kind: 'redact';
      readonly start: number;
      readonly end: number;
      readonly next: number;
      readonly mark?: string;
      readonly replacement?: string;
    }
  | { readonly kind: 'skip'; readonly next: number }
  | { readonly kind: 'fail-closed' };

/** A step that leaves the text untouched and moves the scan one character on. */
function skipStep(match: RuleMatch): RuleStep {
  return { kind: 'skip', next: match.start + 1 };
}

/** A step that replaces one span with the rule's marker or a supplied marker. */
function redactStep(start: number, end: number, next: number, replacement?: string): RuleStep {
  return {
    kind: 'redact',
    start,
    end,
    next,
    ...(replacement === undefined ? {} : { replacement }),
  };
}

/**
 * Decides what one credential-URL match does. A URL with no `@` before the
 * next whitespace has no user part and is skipped; an overlong scheme or
 * credential fails the whole text closed.
 */
function credentialUrlStep(text: string, match: RuleMatch, runCache: UrlMarkerRun): RuleStep {
  const run = urlMarkerRun(text, match.start, runCache);
  if (countBelow(run.ats.length, match.end, (index) => run.ats[index] ?? 0) === run.ats.length) {
    return skipStep(match);
  }
  const scheme = readUrlScheme(text, match.start);
  const url = consumeCredentialUrl(text, match.end);
  if (!url.matched) {
    return skipStep(match);
  }
  if (scheme.overlong) {
    return { kind: 'fail-closed' };
  }
  if (!scheme.valid) {
    return skipStep(match);
  }
  if (url.overlong) {
    return { kind: 'fail-closed' };
  }
  return redactStep(scheme.start, url.end, url.end);
}

/** Decides what one URL query marker does, replacing only a credential value. */
function queryCredentialStep(text: string, match: RuleMatch, runCache: UrlMarkerRun): RuleStep {
  const run = urlMarkerRun(text, match.start, runCache);
  if (!isInUrlQuery(match.start, run)) {
    return skipStep(match);
  }
  const name = readQueryName(text, match.start + 1);
  if (name.overlong) {
    return { kind: 'fail-closed' };
  }
  if (name.equals < 0 || !isQueryCredentialName(text.slice(match.start + 1, name.equals))) {
    return { kind: 'skip', next: Math.max(name.end, match.start + 1) };
  }
  const valueStart = name.equals + 1;
  const value = consumeQueryCredentialValue(text, valueStart);
  if (value.overlong) {
    return { kind: 'fail-closed' };
  }
  if (text.startsWith('[redacted:', valueStart)) {
    return { kind: 'skip', next: value.end };
  }
  return redactStep(valueStart, value.end, value.end);
}

/** Whether one assignment rule reads this name before this operator. */
function matchesAssignmentName(rule: OrchestratorRedactionRule, name: string, operator: string): boolean {
  const check = rule.assignmentNameCheck;
  if (check !== undefined) {
    return check(name, operator);
  }
  const pattern = rule.assignmentName;
  return pattern !== undefined && pattern.test(name);
}

/**
 * Decides what one assignment match does. An assignment whose name does not
 * match the rule is skipped; an overlong name fails the text closed only
 * when the rule asks for it, and an overlong value always fails it closed.
 */
function assignmentStep(rule: OrchestratorRedactionRule, text: string, match: RuleMatch): RuleStep {
  const header = readAssignmentHeader(text, match.start);
  if (header.overlong) {
    if (rule.failOnLongName === true) {
      return { kind: 'fail-closed' };
    }
    return skipStep(match);
  }
  const operator = text.charAt(match.start);
  if (!matchesAssignmentName(rule, header.name, operator)) {
    return skipStep(match);
  }
  const value = consumeAssignmentValue(text, header.valueStart);
  const line = readsWholeLine(header.name, operator) ? consumeLine(text, header.valueStart) : value;
  if (value.overlong || line.overlong) {
    return { kind: 'fail-closed' };
  }
  const end = Math.max(value.end, line.end);
  const mark = openValueMark(text, header.valueStart, end);
  return { kind: 'redact', start: header.nameStart, end, next: end, mark };
}

/** The maximum look-back for a commit label or a known-id prefix. */
const MAX_RULE_LOOKBACK = 64;
/** The shortest piece of an opaque run that can hide the rest of the run. */
const MIN_OPAQUE_PIECE_LENGTH = 20;
/** The shortest run whose every piece between the slashes is mixed that can hide the run. */
const MIN_OPAQUE_RUN_LENGTH = 40;

/** A commit-id label directly before a forty-digit value, within the look-back bound. */
const COMMIT_LABEL_PATTERN =
  /(?:^|[^A-Za-z0-9_])["'`]?(?:merge[ \t]?sha|headrefoid|sha|oid|commit|head|base)["'`]?[ \t]*(?:[:=][ \t]*|[ \t]+)["'`]?$/i;

/** One known id shape kept readable in a long run: prefix, payload alphabet and allowed lengths. */
interface KnownIdShape {
  readonly prefix: string;
  /** The payload alphabet as a character class body. */
  readonly alphabet: string;
  /** Inclusive allowed payload lengths. */
  readonly minLength: number;
  readonly maxLength: number;
  /** Lower-case words and digits joined by hyphens, instead of one fixed-length payload. */
  readonly joined?: boolean;
  /** The payload is a hexadecimal run, so it can be a long-hex match. */
  readonly hex?: boolean;
}

/** The one table of known ids shared by the long-hex and long-opaque-blob rules. */
const KNOWN_ID_SHAPES: readonly KnownIdShape[] = Object.freeze([
  Object.freeze({ prefix: 'run-', alphabet: '0-9A-Fa-f', minLength: 64, maxLength: 64, hex: true }),
  Object.freeze({ prefix: 'run-', alphabet: '0-9A-HJKMNP-TV-Z', minLength: 26, maxLength: 26 }),
  Object.freeze({ prefix: 'attempt-', alphabet: '0-9A-HJKMNP-TV-Z', minLength: 26, maxLength: 26 }),
  Object.freeze({ prefix: 'pass-', alphabet: '0-9A-HJKMNP-TV-Z', minLength: 26, maxLength: 26 }),
  Object.freeze({ prefix: 'wo-', alphabet: 'a-z0-9', minLength: 1, maxLength: Number.POSITIVE_INFINITY, joined: true }),
]);

/** The global search patterns compiled from the known-id table. */
const KNOWN_ID_PATTERNS: readonly (readonly [shape: KnownIdShape, pattern: RegExp])[] = KNOWN_ID_SHAPES.map((shape) => {
  const body =
    shape.joined === true
      ? `[${shape.alphabet}]+(?:-[${shape.alphabet}]+)*`
      : `[${shape.alphabet}]{${shape.minLength},${shape.maxLength}}`;
  // No letter and no digit stands directly before the prefix or after the
  // payload, so a hyphen may delimit an id and a joined payload ends with a whole word.
  return [shape, new RegExp(`(?<![A-Za-z0-9])${shape.prefix}${body}(?![A-Za-z0-9])`, 'g')];
});

/** Whether a labelled forty-digit commit id stands directly before `start`. */
function hasCommitLabel(text: string, start: number): boolean {
  const windowStart = Math.max(0, start - MAX_RULE_LOOKBACK);
  const window = text.slice(windowStart, start);
  if (windowStart === 0) {
    return COMMIT_LABEL_PATTERN.test(window);
  }
  // A label may begin at the first character of the window. The character before it only tells
  // whether a word begins there; the word sentinel keeps a label from beginning any earlier.
  return COMMIT_LABEL_PATTERN.test(`X${text.charAt(windowStart - 1)}${window}`);
}

/** A letter or a digit of any script at the end of the text before an id. */
const WORD_CHARACTER_BEFORE = /[\p{L}\p{N}]$/u;
/** A letter or a digit of any script at the start of the text after an id. */
const WORD_CHARACTER_AFTER = /^[\p{L}\p{N}]/u;

/** Whether a hex match is the exact payload of a known id in the table. */
function isKnownHexId(text: string, start: number, length: number): boolean {
  const before = text.slice(Math.max(0, start - MAX_RULE_LOOKBACK), start);
  // Two units, so a character outside the basic plane is read whole.
  const after = text.slice(start + length, start + length + 2);
  return KNOWN_ID_SHAPES.some((shape) => {
    if (shape.hex !== true || shape.minLength !== length || shape.maxLength !== length) {
      return false;
    }
    return (
      before.endsWith(shape.prefix) &&
      !WORD_CHARACTER_BEFORE.test(before.slice(0, -shape.prefix.length)) &&
      !WORD_CHARACTER_AFTER.test(after)
    );
  });
}

/** Decides what one long-hex match does, keeping only the two declared exceptions. */
function longHexStep(rule: OrchestratorRedactionRule, text: string, match: RuleMatch): RuleStep {
  const length = match.end - match.start;
  if ((length === 40 && hasCommitLabel(text, match.start)) || isKnownHexId(text, match.start, length)) {
    return { kind: 'skip', next: match.end };
  }
  return redactStep(match.start, match.end, match.end);
}

/** One known-id span inside an opaque match. */
interface KnownIdRange {
  readonly start: number;
  readonly end: number;
}

/** Finds the non-overlapping known ids inside one opaque match, in source order. */
function knownIdRanges(value: string): readonly KnownIdRange[] {
  const ranges: KnownIdRange[] = [];
  for (const [shape, pattern] of KNOWN_ID_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(value); match !== null; match = pattern.exec(value)) {
      if (match[0].length - shape.prefix.length <= shape.maxLength) {
        ranges.push({ start: match.index, end: match.index + match[0].length });
      }
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const kept: KnownIdRange[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start >= cursor) {
      kept.push(range);
      cursor = range.end;
    }
  }
  return kept;
}

/** Whether one piece holds an upper-case letter, a lower-case letter and a digit. */
function isMixedPiece(piece: string): boolean {
  return /[A-Z]/.test(piece) && /[a-z]/.test(piece) && /[0-9]/.test(piece);
}

/** Whether one piece split at the known ids and at `/` is opaque enough to hide the run. */
function isOpaquePiece(piece: string): boolean {
  return piece.length >= MIN_OPAQUE_PIECE_LENGTH && isMixedPiece(piece);
}

/**
 * Whether one gap between the known ids hides the run: a piece of twenty characters that
 * mixes cases and digits, or a run of forty characters whose every piece between the
 * slashes mixes cases and digits. A gap of slashes alone has no piece and stays.
 */
function isOpaqueGap(gap: string): boolean {
  const pieces = gap.split('/');
  if (pieces.some(isOpaquePiece)) return true;
  if (gap.length < MIN_OPAQUE_RUN_LENGTH) return false;
  const filled = pieces.filter((piece) => piece.length > 0);
  return filled.length > 0 && filled.every(isMixedPiece);
}

/**
 * Decides what one long-opaque match does. A labelled forty-digit commit id and
 * the runs with no opaque piece stay; otherwise every gap between the known ids
 * is replaced with this rule's marker and the known ids are kept. A gap is opaque
 * when one of its pieces holds an upper-case letter, a lower-case letter and a
 * digit, or when the gap is forty characters long and every piece between its
 * slashes holds those three.
 */
function longOpaqueStep(rule: OrchestratorRedactionRule, text: string, match: RuleMatch): RuleStep {
  const value = text.slice(match.start, match.end);
  if (value.length === 40 && /^[0-9A-Fa-f]{40}$/.test(value) && hasCommitLabel(text, match.start)) {
    return { kind: 'skip', next: match.end };
  }
  const ranges = knownIdRanges(value);
  const gaps: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    gaps.push(value.slice(cursor, range.start));
    cursor = range.end;
  }
  gaps.push(value.slice(cursor));
  if (!gaps.some(isOpaqueGap)) {
    return { kind: 'skip', next: match.end };
  }

  const marker = `[redacted:${rule.name}]`;
  const parts: string[] = [];
  let at = 0;
  for (const range of ranges) {
    if (range.start > at) {
      parts.push(marker);
    }
    parts.push(value.slice(range.start, range.end));
    at = range.end;
  }
  if (at < value.length) {
    parts.push(marker);
  }
  return redactStep(match.start, match.end, match.end, parts.join(''));
}

/**
 * Decides what one plain match does. A match that stopped while the
 * credential shape could continue fails the whole text closed.
 */
function plainStep(rule: OrchestratorRedactionRule, text: string, match: RuleMatch): RuleStep {
  if (isOverlongMatch(rule, text, match)) {
    return { kind: 'fail-closed' };
  }
  return redactStep(match.start, match.end, Math.max(match.end, match.start + 1));
}

/** Dispatches one match to the rule shape that owns it. */
function ruleStep(rule: OrchestratorRedactionRule, text: string, match: RuleMatch, runCache: UrlMarkerRun): RuleStep {
  if (rule.credentialUrl === true) {
    return credentialUrlStep(text, match, runCache);
  }
  if (rule.queryCredential === true) {
    return queryCredentialStep(text, match, runCache);
  }
  if (rule.assignment === true) {
    return assignmentStep(rule, text, match);
  }
  if (rule.authorizationHeader === true) {
    return authorizationHeaderStep(text, match);
  }
  if (rule.scanner === 'long-hex') {
    return longHexStep(rule, text, match);
  }
  if (rule.scanner === 'long-opaque-blob') {
    return longOpaqueStep(rule, text, match);
  }
  return plainStep(rule, text, match);
}

/** Finds every authorization header from its name to the end of its value. */
function authorizationHeaderEdits(text: string): ScanEdits {
  const pattern = /authorization/gi;
  const edits: Edit[] = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const step = authorizationHeaderStep(text, { start: match.index, end: match.index + match[0].length });
    if (step.kind === 'fail-closed') {
      return { edits, failed: true };
    }
    pattern.lastIndex = step.next;
    if (step.kind === 'redact') {
      edits.push({ start: match.index, end: step.end, replacement: '' });
    }
  }
  return { edits, failed: false };
}

/**
 * The scans whose spans one rule must take to their end when it takes their
 * beginning into its own span: a password value may begin with a named value or
 * with an authorization header, and a header value with a named value.
 */
function coveredScans(rule: OrchestratorRedactionRule, text: string): readonly ScanEdits[] {
  if (rule.assignmentNameCheck !== undefined) {
    return [namedValueEdits(text), authorizationHeaderEdits(text)];
  }
  return rule.authorizationHeader === true ? [namedValueEdits(text)] : [];
}

/** The end of a span, moved to the end of the last covered span that begins inside it. */
function coveringEnd(scans: readonly ScanEdits[], end: number): number {
  let covered = end;
  for (const { edits } of scans) {
    const last = edits[countBelow(edits.length, end, (index) => edits[index]?.start ?? 0) - 1];
    covered = Math.max(covered, last?.end ?? 0);
  }
  return covered;
}

/** Finds every edit of one rule. */
function ruleEdits(source: ScanText, rule: OrchestratorRedactionRule): ScanEdits {
  const { text } = source;
  if (rule.namedValue === true) {
    return namedValueEdits(text);
  }
  const search = ruleSearch(source, rule);
  let covered: readonly ScanEdits[] | undefined;
  const edits: Edit[] = [];
  const runCache = newUrlMarkerRun();
  let next = 0;
  for (let match = search(next); match !== undefined; match = search(next)) {
    const step = ruleStep(rule, text, match, runCache);
    if (step.kind === 'fail-closed') {
      return { edits, failed: true };
    }
    next = step.next;
    if (step.kind === 'skip') {
      continue;
    }
    covered ??= coveredScans(rule, text);
    if (covered.some((scan) => scan.failed)) {
      return { edits, failed: true };
    }
    const end = coveringEnd(covered, step.end);
    next = Math.max(next, end);
    const marker = step.replacement ?? `[redacted:${rule.name}]`;
    const mark = step.mark || carriedMark(text.slice(step.start, end));
    edits.push({ start: step.start, end, replacement: `${marker}${mark}` });
  }
  return { edits, failed: false };
}

/** Applies the edits of one scan; a scan that failed closed leaves only the marker of its rule. */
function applyScan(source: ScanText, scan: ScanEdits, name: string): ScanText {
  return scan.failed ? scanText(`[redacted:${name}]`, []) : applyEdits(source, scan.edits);
}

/** The UTF-8 byte length of the code point beginning at `index`. */
function utf8CodePointBytes(text: string, index: number): { readonly bytes: number; readonly units: number } {
  const first = text.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff && index + 1 < text.length) {
    const second = text.charCodeAt(index + 1);
    if (second >= 0xdc00 && second <= 0xdfff) {
      return { bytes: 4, units: 2 };
    }
  }
  if (first <= 0x7f) {
    return { bytes: 1, units: 1 };
  }
  if (first <= 0x7ff) {
    return { bytes: 2, units: 1 };
  }
  return { bytes: 3, units: 1 };
}

/**
 * Cuts text at `maxBytes` UTF-8 bytes without splitting a code point. A cut
 * before the final code point is reported as truncated.
 */
function truncateUtf8(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  let bytes = 0;
  let end = 0;

  while (end < text.length) {
    const codePoint = utf8CodePointBytes(text, end);
    if (bytes + codePoint.bytes > maxBytes) {
      break;
    }
    bytes += codePoint.bytes;
    end += codePoint.units;
  }

  return { text: text.slice(0, end), truncated: end < text.length };
}

/**
 * Redacts every rule match in `text`, then cuts the result at `maxBytes` on a
 * code-point boundary. Control and invisible characters are removed before
 * any rule runs, without counting as a redaction. A non-string, an input past
 * the scan bound or a cap that is not a positive safe integer returns the fixed
 * empty/truncated refusal. The function is total and never throws.
 */
export function redactOrchestratorText(text: unknown, maxBytes: unknown): OrchestratorRedactionResult {
  try {
    if (
      typeof text !== 'string' ||
      text.length > MAX_REDACTION_INPUT_LENGTH ||
      !Number.isSafeInteger(maxBytes) ||
      (maxBytes as number) <= 0
    ) {
      return INVALID_REDACTION_RESULT;
    }

    let redacted = removeInvisibleCharacters(text);
    let redactions = 0;
    for (const rule of ORCHESTRATOR_REDACTION_RULES) {
      if (rule.name === 'basic-credential') {
        const open = openValueEdits(redacted.text);
        redacted = applyScan(redacted, open, 'named-value');
      }
      const scan = ruleEdits(redacted, rule);
      redacted = applyScan(redacted, scan, rule.name);
      redactions += scan.edits.length + (scan.failed ? 1 : 0);
    }

    const bounded = truncateUtf8(redacted.text, maxBytes as number);
    return {
      text: bounded.text,
      redactions,
      truncated: bounded.truncated,
    };
  } catch {
    return INVALID_REDACTION_RESULT;
  }
}
