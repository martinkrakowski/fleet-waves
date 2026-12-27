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
 * - an authorization header value of any scheme, replacing the value only;
 * - password names spelled with `passwd`, `passphrase`, `pwd` or `pass`.
 * Control and invisible characters are removed before any rule runs, and
 * input past one megabyte of UTF-16 units is refused.
 * A double quote, a single quote and a backtick all count as quotes. The
 * assignment rules read a backtick value up to the first blank; the rest of it,
 * up to its closing backtick, is removed right after them.
 * A `case 'name':` label followed by a line end, a brace or a bare statement
 * keyword stays. Other forms are not read: a list or an object as the value, a
 * value on the next line, a name with other punctuation in it, or a name spelled
 * with character escapes.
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
  /** The match is an authorization header name whose value is consumed by the bounded header scanner. */
  readonly authorizationHeader?: boolean;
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

/** Whether an assignment name is one of the password words this rule reads. */
function isCredentialAssignmentName(name: string, operator: string): boolean {
  if (/passwd|passphrase|pwd/i.test(name)) {
    return true;
  }
  if (!/pass$/i.test(name)) {
    return false;
  }
  const prefix = name.slice(0, -4);
  if (prefix === '') {
    return operator === '=';
  }
  if (operator === ':' && name.toLowerCase() === 'first-pass') {
    return false;
  }
  return /[^A-Za-z0-9]$/.test(prefix) || /[A-Z]/.test(name.charAt(name.length - 4));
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
]);

const INVALID_REDACTION_RESULT: OrchestratorRedactionResult = Object.freeze({
  text: '',
  redactions: 0,
  truncated: true,
});

/** The largest input scanned in one pass, in UTF-16 code units. */
const MAX_REDACTION_INPUT_LENGTH = 1024 * 1024;

/** Whether one UTF-16 code unit is one of the control or invisible characters removed before the rules. */
function isRemovedControlByte(code: number): boolean {
  if (code <= 0x08 || code === 0x0b || code === 0x0c) {
    return true;
  }
  if (code >= 0x0e && code <= 0x1f) {
    return true;
  }
  if (code >= 0x7f && code <= 0x9f) {
    return true;
  }
  if (code === 0x00ad || code === 0x2060 || code === 0xfeff) {
    return true;
  }
  return code >= 0x200b && code <= 0x200f;
}

/** Removes control and invisible characters before any rule runs; tab, line feed and carriage return stay. */
function removeControlBytes(text: string): string {
  const kept: string[] = [];
  let from = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (isRemovedControlByte(text.charCodeAt(index))) {
      if (index > from) {
        kept.push(text.slice(from, index));
      }
      from = index + 1;
    }
  }
  return from === 0 ? text : `${kept.join('')}${text.slice(from)}`;
}

/** Whether a bounded match stopped while the credential shape could continue. */
function isOverlongMatch(rule: OrchestratorRedactionRule, text: string, match: RegExpExecArray): boolean {
  const continuation = rule.continuation;
  if (continuation === undefined) {
    return false;
  }
  const end = match.index + match[0].length;
  if (end >= text.length || !continuation.test(text.charAt(end))) {
    return false;
  }
  return rule.complete === undefined || !rule.complete.test(match[0]);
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

/**
 * Replaces every named value. An unquoted value is searched again for further
 * names, because a quoted value with blanks may begin inside it; spans that
 * touch become one marker, and the end of the unquoted run is read only once.
 */
function applyNamedValueRule(text: string, rule: OrchestratorRedactionRule): { readonly text: string; readonly count: number } {
  const pattern = new RegExp(rule.pattern.source, 'g');
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  let unquotedEnd = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const header = readNamedHeader(text, match.index);
    if (header?.overlong === true) {
      return { text: `[redacted:${rule.name}]`, count: count + 1 };
    }
    if (header === undefined || !isSensitiveName(header.name, match[0])) {
      continue;
    }
    const start = namedValueStart(text, match.index);
    const slashes = openingSlashes(text, start);
    let value: AssignmentValue = { end: unquotedEnd, overlong: false };
    if (slashes > 0) {
      value = consumeEscapedQuotedValue(text, start + slashes + 1, text.charAt(start + slashes), slashes);
    } else if (slashes === 0) {
      value = consumeQuotedAssignmentValue(text, start, text.charAt(start));
    } else if (start >= unquotedEnd) {
      value = consumeAssignmentValue(text, start);
    }
    if (value.overlong) {
      return { text: `[redacted:${rule.name}]`, count: count + 1 };
    }
    if (isCaseLabel(text, header, text.slice(start, value.end))) {
      continue;
    }
    if (count === 0 || header.start >= cursor) {
      parts.push(text.slice(cursor, header.start), `[redacted:${rule.name}]`);
      count += 1;
    }
    cursor = Math.max(cursor, value.end);
    unquotedEnd = slashes < 0 ? value.end : unquotedEnd;
    pattern.lastIndex = slashes < 0 ? start : value.end;
  }
  return { text: count === 0 ? text : `${parts.join('')}${text.slice(cursor)}`, count };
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

/** Removes the rest of every open backtick value with its mark; an overlong one fails closed. */
function closeOpenValues(text: string): string {
  if (!text.includes(OPEN_VALUE)) {
    return text;
  }
  const pattern = new RegExp(OPEN_VALUE_PATTERN.source, 'g');
  const parts: string[] = [];
  let cursor = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const slashes = match[1]?.length ?? 0;
    const start = match.index + match[0].length;
    const value =
      slashes === 0
        ? consumeQuotedAssignmentValue(text, start - 1, '`')
        : consumeEscapedQuotedValue(text, start, '`', slashes);
    if (value.overlong) {
      return '[redacted:named-value]';
    }
    parts.push(text.slice(cursor, match.index));
    cursor = value.end;
    pattern.lastIndex = value.end;
  }
  return `${parts.join('')}${text.slice(cursor)}`;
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
  const start = index + 1;
  const valid = length > 0 && /[A-Za-z]/.test(text.charAt(start));
  return { start, valid, overlong: false };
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

const MAX_AUTHORIZATION_VALUE_LENGTH = 4096;

interface AuthorizationValue {
  readonly start: number;
  readonly end: number;
  readonly overlong: boolean;
}

const REDACTION_MARKER_PATTERN = /\[redacted:(?:bearer-token|basic-credential)\]/;

/** The first complete bearer or basic redaction marker in one bounded value. */
function redactionMarkerWithin(text: string, start: number, end: number): string | undefined {
  return REDACTION_MARKER_PATTERN.exec(text.slice(start, end))?.[0];
}

/** Whether a character may stand between an authorization name and its operator. */
function isAuthorizationNameTail(character: string): boolean {
  return isBlank(character) || isBackslash(character) || isQuote(character) || character === ']';
}

/** The index where the value after an authorization name starts, or -1 when no operator follows. */
function authorizationValueStart(text: string, afterName: number): number {
  let index = afterName;
  while (index < text.length && isAuthorizationNameTail(text.charAt(index))) {
    index += 1;
  }
  if (index >= text.length || (text.charAt(index) !== ':' && text.charAt(index) !== '=')) {
    return -1;
  }
  index += 1;
  while (index < text.length && isBlank(text.charAt(index))) {
    index += 1;
  }
  return index;
}

/** Consumes the content of a quoted header value up to its closing quote. */
function consumeQuotedAuthorizationValue(
  text: string,
  start: number,
  quote: string,
  opened: number,
): AuthorizationValue {
  let index = start;
  let slashes = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === quote && closesEscapedValue(slashes, opened)) {
      return { start, end: index - slashes, overlong: false };
    }
    if (index - start >= MAX_AUTHORIZATION_VALUE_LENGTH) {
      return { start, end: index, overlong: true };
    }
    slashes = isBackslash(character) ? slashes + 1 : 0;
    index += 1;
  }
  return { start, end: index, overlong: false };
}

/** Consumes a bare header value up to the end of its line. */
function consumeBareAuthorizationValue(text: string, start: number): AuthorizationValue {
  let index = start;
  while (index < text.length && text.charAt(index) !== '\r' && text.charAt(index) !== '\n') {
    if (index - start >= MAX_AUTHORIZATION_VALUE_LENGTH) {
      return { start, end: index, overlong: true };
    }
    index += 1;
  }
  return { start, end: index, overlong: false };
}

/**
 * Decides what one authorization header match does. Only the value is
 * replaced, up to its closing quote or the end of the line. A value that
 * starts with a marker stays, and a marker inside a larger value keeps its
 * identity while the whole value is replaced, so the bearer and basic rules
 * keep their own marks; an overlong value fails the whole text closed.
 */
function authorizationHeaderStep(text: string, match: RegExpExecArray): RuleStep {
  const start = authorizationValueStart(text, match.index + match[0].length);
  if (start < 0) {
    return skipStep(match);
  }
  const slashes = openingSlashes(text, start);
  const value =
    slashes < 0
      ? consumeBareAuthorizationValue(text, start)
      : consumeQuotedAuthorizationValue(text, start + slashes + 1, text.charAt(start + slashes), slashes);
  if (value.overlong) {
    return { kind: 'fail-closed' };
  }
  if (text.startsWith('[redacted:', value.start)) {
    return skipStep(match);
  }
  const existingMarker = redactionMarkerWithin(text, value.start, value.end);
  if (existingMarker !== undefined) {
    return redactStep(value.start, value.end, value.end, existingMarker);
  }
  return redactStep(value.start, value.end, value.end);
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
function skipStep(match: RegExpExecArray): RuleStep {
  return { kind: 'skip', next: match.index + 1 };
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
 * Decides what one credential-URL match does. A URL without embedded
 * credentials is skipped; an overlong scheme or credential fails the whole
 * text closed.
 */
function credentialUrlStep(text: string, match: RegExpExecArray): RuleStep {
  const scheme = readUrlScheme(text, match.index);
  const url = consumeCredentialUrl(text, match.index + match[0].length);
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
function assignmentStep(rule: OrchestratorRedactionRule, text: string, match: RegExpExecArray): RuleStep {
  const header = readAssignmentHeader(text, match.index);
  if (header.overlong) {
    if (rule.failOnLongName === true) {
      return { kind: 'fail-closed' };
    }
    return skipStep(match);
  }
  if (!matchesAssignmentName(rule, header.name, text.charAt(match.index))) {
    return skipStep(match);
  }
  const value = consumeAssignmentValue(text, header.valueStart);
  if (value.overlong) {
    return { kind: 'fail-closed' };
  }
  const mark = openValueMark(text, header.valueStart, value.end);
  return { kind: 'redact', start: header.nameStart, end: value.end, next: value.end, mark };
}

/**
 * Decides what one plain match does. A match that stopped while the
 * credential shape could continue fails the whole text closed.
 */
function plainStep(rule: OrchestratorRedactionRule, text: string, match: RegExpExecArray): RuleStep {
  const end = match.index + match[0].length;
  if (isOverlongMatch(rule, text, match)) {
    return { kind: 'fail-closed' };
  }
  if (match[0].length === 0) {
    return redactStep(match.index, end, match.index + 1);
  }
  return redactStep(match.index, end, end);
}

/** Dispatches one match to the rule shape that owns it. */
function ruleStep(rule: OrchestratorRedactionRule, text: string, match: RegExpExecArray): RuleStep {
  if (rule.credentialUrl === true) {
    return credentialUrlStep(text, match);
  }
  if (rule.assignment === true) {
    return assignmentStep(rule, text, match);
  }
  if (rule.authorizationHeader === true) {
    return authorizationHeaderStep(text, match);
  }
  return plainStep(rule, text, match);
}

/** Applies one rule and returns the rewritten text plus its match count. */
function applyRule(text: string, rule: OrchestratorRedactionRule): { readonly text: string; readonly count: number } {
  if (rule.namedValue === true) {
    return applyNamedValueRule(text, rule);
  }
  const flags = rule.pattern.flags.replace(/g/g, '');
  const pattern = new RegExp(rule.pattern.source, `${flags}g`);
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;

  while (true) {
    const match = pattern.exec(text);
    if (match === null) {
      break;
    }
    const step = ruleStep(rule, text, match);
    if (step.kind === 'fail-closed') {
      return { text: `[redacted:${rule.name}]`, count: count + 1 };
    }
    pattern.lastIndex = step.next;
    if (step.kind === 'skip') {
      continue;
    }
    parts.push(text.slice(cursor, step.start));
    const replacement = step.replacement ?? `[redacted:${rule.name}]`;
    parts.push(`${replacement}${step.mark || carriedMark(text.slice(step.start, step.end))}`);
    cursor = step.end;
    count += 1;
  }

  return { text: count === 0 ? text : `${parts.join('')}${text.slice(cursor)}`, count };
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

    let redacted = removeControlBytes(text);
    let redactions = 0;
    for (const rule of ORCHESTRATOR_REDACTION_RULES) {
      if (rule.name === 'basic-credential') {
        redacted = closeOpenValues(redacted);
      }
      const applied = applyRule(redacted, rule);
      redacted = applied.text;
      redactions += applied.count;
    }

    const bounded = truncateUtf8(redacted, maxBytes as number);
    return {
      text: bounded.text,
      redactions,
      truncated: bounded.truncated,
    };
  } catch {
    return INVALID_REDACTION_RESULT;
  }
}
