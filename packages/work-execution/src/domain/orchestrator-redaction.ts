/**
 * The frozen redaction rule set for text that may reach an orchestrator model.
 *
 * Every rule replaces a match with `[redacted:<rule-name>]`; a matched value is
 * never returned, logged or included in a refusal. The patterns have bounded
 * quantifiers and are applied in one pass per rule, so the work is linear in
 * the input length for the rule set as a whole. A value that exceeds a rule's
 * bound fails closed: the whole text becomes that rule's redaction marker. The
 * module is pure: no clock, no I/O and no environment access.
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
  /** The match starts a URL whose credential fields are consumed by the bounded URL scanner. */
  readonly credentialUrl?: boolean;
  /** The assignment keeps its name and replaces only its value. */
  readonly preserveAssignmentName?: boolean;
  /** The assignment skips a value that is already redacted. */
  readonly skipRedactedValue?: boolean;
  /** How far the run goes when the match ended because of its bound (default: to the next whitespace). */
  readonly runMode?: RunMode;
  /** A match of this shape ended because of a bound even though no continuation character follows it. */
  readonly overlongShape?: RegExp;
  /** A bounded scanner with a rule-specific shape. */
  readonly scanner?: 'authorization' | 'long-hex' | 'long-opaque';
}

/**
 * How far a run extends past a bounded match that ended because of its bound (the next character would still belong
 * to it): `whitespace` to the next whitespace; `after-gap` over a run of whitespace and then to the next whitespace;
 * `line` to the end of the line; `rest` to the end of the text (a key block has no safe stop).
 */
type RunMode = 'whitespace' | 'after-gap' | 'line' | 'rest';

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
  options: { readonly runMode?: RunMode; readonly overlongShape?: RegExp } = {},
): OrchestratorRedactionRule {
  return Object.freeze({
    name,
    pattern: Object.freeze(pattern),
    ...(continuation === undefined ? {} : { continuation: Object.freeze(continuation) }),
    ...(complete === undefined ? {} : { complete: Object.freeze(complete) }),
    ...(options.runMode === undefined ? {} : { runMode: options.runMode }),
    ...(options.overlongShape === undefined ? {} : { overlongShape: Object.freeze(options.overlongShape) }),
  });
}

function frozenAssignmentRule(
  name: string,
  namePattern: RegExp,
  failOnLongName = true,
  operatorPattern: RegExp = /(?==)/,
  preserveAssignmentName = false,
  skipRedactedValue = false,
): OrchestratorRedactionRule {
  return Object.freeze({
    name,
    pattern: Object.freeze(operatorPattern),
    assignment: true,
    assignmentName: Object.freeze(namePattern),
    failOnLongName,
    ...(preserveAssignmentName ? { preserveAssignmentName: true } : {}),
    ...(skipRedactedValue ? { skipRedactedValue: true } : {}),
  });
}

function frozenCredentialUrlRule(name: string, pattern: RegExp): OrchestratorRedactionRule {
  return Object.freeze({
    name,
    pattern: Object.freeze(pattern),
    credentialUrl: true,
  });
}

function frozenScannerRule(
  name: string,
  pattern: RegExp,
  scanner: 'authorization' | 'long-hex' | 'long-opaque',
): OrchestratorRedactionRule {
  return Object.freeze({ name, pattern: Object.freeze(pattern), scanner });
}

/**
 * The complete rule set. Names shared with `scripts/lane-diff-check.sh` keep
 * the same spelling there; `home-path` is the broader rule required for an
 * orchestrator snapshot.
 *
 * A token prefix may follow an underscore or a digit. The explicit lookbehind
 * rejects a preceding letter, so ordinary words do not turn their suffixes
 * into token matches.
 */
export const ORCHESTRATOR_REDACTION_RULES: readonly OrchestratorRedactionRule[] = Object.freeze([
  frozenScannerRule('authorization-header', /(?<![A-Za-z])(?:proxy-)?authorization/i, 'authorization'),
  frozenRule(
    'bearer-token',
    /(?<![A-Za-z])Bearer(?:[ \t]{1,64}[A-Za-z0-9._~+/=-]{8,512}|[ \t]{65})/i,
    /[A-Za-z0-9._~+/=-]/,
    undefined,
    { runMode: 'after-gap', overlongShape: /^Bearer[ \t]{65}$/i },
  ),
  frozenRule('github-token', /(?<![A-Za-z])gh[pousr]_[A-Za-z0-9_]{16,512}/, /[A-Za-z0-9_]/),
  frozenRule('github-fine-grained-token', /(?<![A-Za-z])github_pat_[A-Za-z0-9_]{16,1024}/, /[A-Za-z0-9_]/),
  frozenRule('gitlab-token', /(?<![A-Za-z])glpat-[A-Za-z0-9_-]{16,512}/, /[A-Za-z0-9_-]/),
  frozenRule('aws-access-key', /(?<![A-Za-z])AKIA[0-9A-Z]{16}/, /[0-9A-Z]/),
  frozenRule(
    'private-key-block',
    /-----BEGIN(?: [A-Z]{1,32})? PRIVATE KEY-----(?:[\s\S]{0,65536}?-----END(?: [A-Z]{1,32})? PRIVATE KEY-----|[\s\S]{0,65536})/i,
    /[\s\S]/,
    /-----END(?: [A-Z]{1,32})? PRIVATE KEY-----$/,
    { runMode: 'rest' },
  ),
  frozenRule('google-oauth-access-token', /(?<![A-Za-z])ya29\.[A-Za-z0-9_-]{20,512}/, /[A-Za-z0-9_-]/),
  frozenRule('google-api-key', /(?<![A-Za-z])AIza[0-9A-Za-z_-]{30,512}/, /[0-9A-Za-z_-]/),
  frozenRule('openrouter-key', /(?<![A-Za-z])sk-or-v1-[0-9a-f]{20,512}/, /[0-9a-f]/),
  frozenRule('openai-style-key', /(?<![A-Za-z])(?:sk|pk|rk)-[A-Za-z0-9_-]{16,512}/, /[A-Za-z0-9_-]/),
  frozenRule('slack-token', /(?<![A-Za-z])xox[abprs-][A-Za-z0-9-]{10,512}/, /[A-Za-z0-9-]/),
  frozenRule('jwt', /(?<![A-Za-z])eyJ[A-Za-z0-9_-]{20,512}(?:\.[A-Za-z0-9_-]{10,512})*/, /[A-Za-z0-9_-]/),
  frozenRule(
    'ssh-public-key-material',
    /(?<![A-Za-z])ssh-(?:rsa|ed25519|dss|ecdsa) AAAA[A-Za-z0-9+/]{20,1024}/i,
    /[A-Za-z0-9+/=]/,
  ),
  frozenRule('agy-oauth-file', new RegExp(`\\bantigravity-${'oauth'}-token\\b`, 'i')),
  // An assignment whose value is already a redaction marker is left alone, so a second pass changes nothing.
  frozenAssignmentRule('opencode-server-password', /^OPENCODE_SERVER_PASSWORD$/, false, /(?==)/, false, true),
  // The merged name test (any name containing one of these words) is kept; narrowing it would let `KEY=value` through.
  frozenAssignmentRule('secret-env-assignment', /(?:TOKEN|SECRET|PASSWORD|KEY|_PASS$)/i, true, /(?==)/, false, true),
  frozenAssignmentRule('password-assignment', /PASSWORD/i, true, /(?=[=:])/, false, true),
  frozenAssignmentRule('token-assignment', /TOKEN/i, true, /(?=[=:])/, false, true),
  // `^(?:pass|key)$` is tested against the assignment NAME only (the words before the operator), never against the
  // text around it: a sentence that merely contains the word `pass` or `key` is not touched.
  frozenAssignmentRule(
    'credential-assignment',
    /(?:secret|token|password|passwd|pwd|passphrase|api[\s_-]*key|private[\s_-]*key|credential|auth)|^(?:pass|key)$/i,
    true,
    /(?=[=:])/,
    true,
    true,
  ),
  frozenCredentialUrlRule('basic-auth-url', /:\/\//),
  frozenScannerRule('long-hex', /[0-9A-Fa-f]{32,512}/, 'long-hex'),
  frozenScannerRule('long-opaque-blob', /[A-Za-z0-9+/_-]{40,512}={0,2}/, 'long-opaque'),
  // The user name keeps its dots (`lane.tester`), so a dotted home path is
  // one match and not a match that stops at the dot. Once a slash follows the
  // name, the whole path is consumed (a colon or bracket inside it is part of it);
  // a bracket or colon directly after the name is prose and stays.
  frozenRule(
    'home-path',
    /\/home\/[A-Za-z0-9._-]{1,64}(?:\/[^\s"'<>]{0,1024})?/i,
    /[^\s"'<>]/,
    // Complete unless the path used its whole 1024-character tail or the name its 64 characters: a bracket or colon
    // straight after a shorter match is prose.
    /^(?!\/home\/[A-Za-z0-9._-]{64}$)(?!\/home\/[A-Za-z0-9._-]{1,64}\/[^\s"'<>]{1024}$)[\s\S]*$/i,
  ),
  // No bounded quantifier: a start is tried only at the beginning of a run of address characters, so a longer local
  // part or domain is matched whole and the work stays linear.
  frozenRule('email-address', /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+\b/i),
]);

const INVALID_REDACTION_RESULT: OrchestratorRedactionResult = Object.freeze({
  text: '',
  redactions: 0,
  truncated: true,
});

/** The largest caller input scanned in one pass. */
const MAX_REDACTION_INPUT_LENGTH = 1024 * 1024;

/** Whether a bounded match stopped while the credential shape could continue. */
function isOverlongMatch(rule: OrchestratorRedactionRule, text: string, match: RegExpExecArray): boolean {
  if (rule.overlongShape !== undefined && rule.overlongShape.test(match[0])) {
    return true;
  }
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
  readonly nameEnd: number;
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

/** Whether a character may occur in an environment-variable or field name. */
function isAssignmentNameCharacter(character: string): boolean {
  return /[A-Za-z0-9_. -]/.test(character);
}

/**
 * Reads the bounded name before one assignment operator. A quoted JSON name
 * keeps both quotes for display while the rule matches only its inner text.
 */
function readAssignmentHeader(text: string, operatorIndex: number): AssignmentHeader {
  let index = operatorIndex - 1;
  let spaces = 0;
  while (
    index >= 0 &&
    spaces <= MAX_ASSIGNMENT_SPACES &&
    (text.charAt(index) === ' ' || text.charAt(index) === '\t')
  ) {
    index -= 1;
    spaces += 1;
  }

  const closingQuote = text.charAt(index) === '"' || text.charAt(index) === "'";
  const closingQuoteIndex = closingQuote ? index : -1;
  if (closingQuote) {
    index -= 1;
  }

  const scannedNameEnd = index + 1;
  let nameLength = 0;
  while (index >= 0 && isAssignmentNameCharacter(text.charAt(index))) {
    index -= 1;
    nameLength += 1;
    if (nameLength > MAX_ASSIGNMENT_NAME_LENGTH) {
      return {
        name: '',
        nameStart: index + 1,
        nameEnd: index + 1,
        valueStart: operatorIndex + 1,
        overlong: true,
      };
    }
  }

  const scannedNameStart = index + 1;
  const name = text.slice(scannedNameStart, scannedNameEnd);
  let nameStart = scannedNameStart;
  let nameEnd = scannedNameEnd;
  if (closingQuote && text.charAt(index) === text.charAt(closingQuoteIndex)) {
    nameStart = index;
    nameEnd = closingQuoteIndex + 1;
  }

  let valueStart = operatorIndex + 1;
  let valueSpaces = 0;
  while (
    valueStart < text.length &&
    valueSpaces <= MAX_ASSIGNMENT_SPACES &&
    (text.charAt(valueStart) === ' ' || text.charAt(valueStart) === '\t')
  ) {
    valueStart += 1;
    valueSpaces += 1;
  }
  return {
    name,
    nameStart,
    nameEnd,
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
  const overlong =
    index < text.length && count === MAX_ASSIGNMENT_VALUE_LENGTH && !isAssignmentWhitespace(text.charAt(index));
  return { end: index, overlong };
}

/**
 * Consumes one assignment value without running past its bound. A quoted value
 * includes its closing quote, may contain spaces and treats an escaped quote
 * as content. An overlong value is reported so the caller can fail closed.
 */
function consumeAssignmentValue(text: string, start: number): AssignmentValue {
  const quote = text.charAt(start);
  if (quote === '"' || quote === "'") {
    return consumeQuotedAssignmentValue(text, start, quote);
  }
  return consumeUnquotedAssignmentValue(text, start);
}

/** Every marker this module can write: the bare one of the name-keeping rule and one per rule name. */
const REDACTION_MARKERS: ReadonlySet<string> = new Set([
  '[redacted]',
  ...ORCHESTRATOR_REDACTION_RULES.map((rule) => `[redacted:${rule.name}]`),
]);

/**
 * Whether the assignment value the scanner consumed is EXACTLY one of the markers (after removing one pair of
 * matching quotes): a plain string comparison, no pattern and no delimiter list. A value that merely starts with a
 * marker, or holds anything after it, is not already redacted and is replaced whole. Idempotence needs no help from
 * the scanner: a replaced value is written back as a marker in the same quoting, so it is read back as exactly one.
 */
function isRedactedAssignmentValue(text: string, start: number, end: number): boolean {
  const value = text.slice(start, end).trim();
  const quote = value.charAt(0);
  const unquoted =
    value.length >= 2 && (quote === '"' || quote === "'") && value.charAt(value.length - 1) === quote
      ? value.slice(1, -1)
      : value;
  return REDACTION_MARKERS.has(unquoted);
}

const MAX_URL_SCHEME_LENGTH = 64;
const MAX_URL_USERNAME_LENGTH = 128;
const MAX_URL_PASSWORD_LENGTH = 256;
const MAX_URL_REMAINDER_LENGTH = 1024;
const MAX_URL_SEARCH_LENGTH = 4096;

interface CredentialUrl {
  readonly end: number;
  readonly matched: boolean;
  readonly overlong: boolean;
  /** The search window ended at its limit (not at whitespace or the end of the text): the whole run was taken. */
  readonly limited?: true;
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
 * The URL text at the scan position: the characters up to the next whitespace (or the 4096-character limit), with
 * the last at sign among them. One scan serves every `://` inside the run, so many openers read each character a
 * constant number of times. The user-info colon depends on the opener and is read apart (`userInfoColonAt`).
 */
interface UrlScanState {
  from: number;
  end: number;
  lastAt: number;
  limited: boolean;
}

function newUrlScanState(): UrlScanState {
  return { from: -1, end: -1, lastAt: -1, limited: false };
}

/** Whether a character ends the user-info part of a URL. */
function isAuthorityDelimiter(character: string): boolean {
  return character === '/' || character === '?' || character === '#';
}

function authoritySegmentAt(text: string, start: number, state: UrlScanState): UrlScanState {
  if (state.from >= 0 && start >= state.from && start <= state.end) {
    return state;
  }
  let index = start;
  let lastAt = -1;
  const limit = start + MAX_URL_SEARCH_LENGTH;
  while (index < text.length && index < limit && !isAssignmentWhitespace(text.charAt(index))) {
    if (text.charAt(index) === '@') {
      lastAt = index;
    }
    index += 1;
  }
  state.from = start;
  state.end = index;
  state.lastAt = lastAt;
  state.limited = index >= limit && index < text.length && !isAssignmentWhitespace(text.charAt(index));
  return state;
}

/**
 * The user-info colon of the URL that starts at `start`: the first colon before any `/`, `?` or `#`, so a path that
 * happens to contain a colon and an at sign is not a credential. Every `://` holds a colon, so one opener's read
 * stops there at the latest and the reads of different openers never overlap.
 */
function userInfoColonAt(text: string, start: number, end: number): number {
  for (let index = start; index < end; index += 1) {
    const character = text.charAt(index);
    if (character === ':') {
      return index;
    }
    if (isAuthorityDelimiter(character)) {
      return -1;
    }
  }
  return -1;
}

/** Whether an authority delimiter (`/`, `?`, `#`) occurs before any user-info colon inside the given span. */
function hasAuthorityDelimiterBeforeColon(text: string, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    const character = text.charAt(index);
    if (character === ':') {
      return false;
    }
    if (isAuthorityDelimiter(character)) {
      return true;
    }
  }
  return false;
}

/**
 * Consumes a URL userinfo section and its remainder. A URL without an at sign
 * is not a match, so a long credential-free URL remains ordinary text. A path,
 * query or fragment delimiter may occur inside the password; the whole URL is
 * then hidden, never only the part before the delimiter.
 */
function consumeCredentialUrl(text: string, start: number, state: UrlScanState): CredentialUrl {
  const segment = authoritySegmentAt(text, start, state);
  // The LAST at sign before the end of the URL ends the user part, so `user@mail.test:secret@host` is read whole.
  // No at sign in front of the end proves nothing when the scan stopped at its LIMIT (a longer user part, or a long
  // path, without any delimiter): fail closed on the run up to the next whitespace, and say so. But an authority
  // delimiter before any user-info colon means the URL already reached its path, query or fragment and is
  // credential-free; a long one stays unchanged.
  if (segment.lastAt < start) {
    if (!segment.limited) {
      return { end: start, matched: false, overlong: false };
    }
    if (hasAuthorityDelimiterBeforeColon(text, start, segment.end)) {
      return { end: start, matched: false, overlong: false };
    }
    return { end: segment.end, matched: true, overlong: false, limited: true };
  }
  const colon = userInfoColonAt(text, start, segment.end);
  if (colon < 0 || colon >= segment.lastAt) {
    return { end: start, matched: false, overlong: false };
  }
  if (
    colon - start > MAX_URL_USERNAME_LENGTH ||
    segment.lastAt - colon - 1 > MAX_URL_PASSWORD_LENGTH
  ) {
    return { end: segment.end, matched: true, overlong: true };
  }
  if (segment.limited) {
    return { end: segment.end, matched: true, overlong: false, limited: true };
  }
  const remainder = consumeUrlRemainder(text, segment.lastAt + 1);
  return { end: remainder.end, matched: true, overlong: remainder.overlong };
}

/**
 * The ONE place that decides how far a run goes when a bounded match ended because of its bound (the next character
 * would still belong to it). Every bounded rule uses it: the run is replaced, never left half visible. For a quoted
 * value (`quote`) the run goes to the closing quote (an escaped quote is content) or to the end of the text. Each
 * call moves forward over characters the caller then skips, so the work stays linear.
 */
function boundRunEnd(text: string, from: number, mode: RunMode, quote: string | null = null): number {
  if (mode === 'rest') {
    return text.length;
  }
  let index = from;
  if (quote !== null) {
    while (index < text.length) {
      const character = text.charAt(index);
      if (character === '\\') {
        index += 2;
        continue;
      }
      index += 1;
      if (character === quote) {
        return index;
      }
    }
    return text.length;
  }
  if (mode === 'line') {
    while (index < text.length && text.charAt(index) !== '\n' && text.charAt(index) !== '\r') {
      index += 1;
    }
    return index;
  }
  if (mode === 'after-gap') {
    while (index < text.length && isAssignmentWhitespace(text.charAt(index))) {
      index += 1;
    }
  }
  while (index < text.length && !isAssignmentWhitespace(text.charAt(index))) {
    index += 1;
  }
  return index;
}

/** A step that replaces a span cut short by its bound; the answer reports `truncated`. */
function boundStep(start: number, end: number): RuleStep {
  return { kind: 'redact', start, end, next: end, limited: true };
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
      readonly replacement?: string;
      readonly limited?: true;
    }
  | { readonly kind: 'skip'; readonly next: number }
  | { readonly kind: 'fail-closed' };

/** A step that leaves the text untouched and moves the scan one character on. */
function skipStep(match: RegExpExecArray): RuleStep {
  return { kind: 'skip', next: match.index + 1 };
}

/** A step that replaces one span with the rule's marker or a bounded replacement. */
function redactStep(start: number, end: number, next: number, replacement?: string): RuleStep {
  if (replacement === undefined) {
    return { kind: 'redact', start, end, next };
  }
  return { kind: 'redact', start, end, next, replacement };
}

/**
 * Decides what one credential-URL match does. A URL without embedded
 * credentials is skipped; an overlong scheme or credential fails the whole
 * text closed.
 */
function credentialUrlStep(text: string, match: RegExpExecArray, state: UrlScanState): RuleStep {
  const scheme = readUrlScheme(text, match.index);
  const url = consumeCredentialUrl(text, match.index + match[0].length, state);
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
    return boundStep(scheme.start, boundRunEnd(text, url.end, 'whitespace'));
  }
  if (url.limited === true) {
    return boundStep(scheme.start, boundRunEnd(text, url.end, 'whitespace'));
  }
  return redactStep(scheme.start, url.end, url.end);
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
  const namePattern = rule.assignmentName;
  if (namePattern === undefined || !namePattern.test(header.name)) {
    return skipStep(match);
  }
  const value = consumeAssignmentValue(text, header.valueStart);
  if (value.overlong) {
    const opening = text.charAt(header.valueStart);
    const quote = opening === '"' || opening === "'" ? opening : null;
    return boundStep(header.nameStart, boundRunEnd(text, value.end, 'whitespace', quote));
  }
  if (rule.skipRedactedValue === true && isRedactedAssignmentValue(text, header.valueStart, value.end)) {
    return skipStep(match);
  }
  if (rule.preserveAssignmentName === true) {
    // The name, the operator and the quoting are kept, so the replaced value reads back as exactly one marker.
    const name = text.slice(header.nameStart, header.nameEnd);
    const between = text.slice(header.nameEnd, header.valueStart);
    const first = text.charAt(header.valueStart);
    const quoted =
      (first === '"' || first === "'") && value.end - header.valueStart >= 2 && text.charAt(value.end - 1) === first;
    const quote = quoted ? first : '';
    return redactStep(header.nameStart, value.end, value.end, `${name}${between}${quote}[redacted]${quote}`);
  }
  return redactStep(header.nameStart, value.end, value.end);
}

/**
 * Decides what one plain match does. A match that stopped while the
 * credential shape could continue fails the whole text closed.
 */
function plainStep(rule: OrchestratorRedactionRule, text: string, match: RegExpExecArray): RuleStep {
  const end = match.index + match[0].length;
  if (isOverlongMatch(rule, text, match)) {
    return boundStep(match.index, boundRunEnd(text, end, rule.runMode ?? 'whitespace'));
  }
  if (match[0].length === 0) {
    return redactStep(match.index, end, match.index + 1);
  }
  return redactStep(match.index, end, end);
}

/** Dispatches one match to the rule shape that owns it. */
function ruleStep(
  rule: OrchestratorRedactionRule,
  text: string,
  match: RegExpExecArray,
  urlState: UrlScanState,
): RuleStep {
  if (rule.credentialUrl === true) {
    return credentialUrlStep(text, match, urlState);
  }
  if (rule.assignment === true) {
    return assignmentStep(rule, text, match);
  }
  return plainStep(rule, text, match);
}

/** One rule applied to a text: the new text, the match count and whether the rule failed closed (wiped the text). */
interface RuleApplication {
  readonly text: string;
  readonly count: number;
  readonly wiped?: true;
  /** A span was replaced because its search window hit a limit: the answer reports `truncated`. */
  readonly cut?: true;
}

/** Applies one ordinary rule and returns the rewritten text plus its match count. */
function applyRule(text: string, rule: OrchestratorRedactionRule): RuleApplication {
  const flags = rule.pattern.flags.replace(/g/g, '');
  const pattern = new RegExp(rule.pattern.source, `${flags}g`);
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  let cut = false;
  const urlState = newUrlScanState();

  while (true) {
    const match = pattern.exec(text);
    if (match === null) {
      break;
    }
    const step = ruleStep(rule, text, match, urlState);
    if (step.kind === 'fail-closed') {
      return { text: `[redacted:${rule.name}]`, count: count + 1, wiped: true };
    }
    pattern.lastIndex = step.next;
    if (step.kind === 'skip') {
      continue;
    }
    parts.push(text.slice(cursor, step.start));
    parts.push(step.replacement ?? `[redacted:${rule.name}]`);
    cursor = step.end;
    count += 1;
    cut = cut || step.limited === true;
  }

  return {
    text: count === 0 ? text : `${parts.join('')}${text.slice(cursor)}`,
    count,
    ...(cut ? { cut: true as const } : {}),
  };
}

/** The one-line authorization-header value, bounded at four KiB. */
interface HeaderValue {
  readonly end: number;
  readonly overlong: boolean;
  readonly empty: boolean;
}

/** Reads the value of one authorization header through the end of its line. */
function readAuthorizationValue(text: string, start: number): HeaderValue {
  let index = start;
  let length = 0;
  while (index < text.length && text.charAt(index) !== '\n' && text.charAt(index) !== '\r') {
    index += 1;
    length += 1;
    if (length > MAX_ASSIGNMENT_VALUE_LENGTH) {
      return { end: index, overlong: true, empty: false };
    }
  }
  let contentStart = start;
  while (contentStart < index && isAssignmentWhitespace(text.charAt(contentStart))) {
    contentStart += 1;
  }
  return { end: index, overlong: false, empty: contentStart === index };
}

/** Applies the authorization-header rule, preserving no part of the header value. */
function applyAuthorizationRule(
  text: string,
  rule: OrchestratorRedactionRule,
): RuleApplication {
  const pattern = new RegExp(rule.pattern.source, 'gi');
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  let cut = false;

  while (true) {
    const match = pattern.exec(text);
    if (match === null) {
      break;
    }
    let index = match.index + match[0].length;
    if (text.charAt(index) === '"' || text.charAt(index) === "'") {
      index += 1;
    }
    while (index < text.length && (text.charAt(index) === ' ' || text.charAt(index) === '\t')) {
      index += 1;
    }
    if (text.charAt(index) !== ':' && text.charAt(index) !== '=') {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    index += 1;
    while (index < text.length && (text.charAt(index) === ' ' || text.charAt(index) === '\t')) {
      index += 1;
    }
    const value = readAuthorizationValue(text, index);
    if (value.overlong) {
      parts.push(text.slice(cursor, match.index));
      parts.push(`[redacted:${rule.name}]`);
      cursor = boundRunEnd(text, value.end, 'line');
      count += 1;
      cut = true;
      pattern.lastIndex = cursor;
      continue;
    }
    if (value.empty || isRedactedAssignmentValue(text, index, value.end)) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    parts.push(text.slice(cursor, match.index));
    parts.push(`[redacted:${rule.name}]`);
    cursor = value.end;
    count += 1;
    pattern.lastIndex = value.end;
  }

  return {
    text: count === 0 ? text : `${parts.join('')}${text.slice(cursor)}`,
    count,
    ...(cut ? { cut: true as const } : {}),
  };
}

/** The commit-shaped field names that may label a forty-character hex value. */
const COMMIT_FIELD_NAMES = ['sha', 'oid', 'commit', 'head', 'headrefoid', 'base', 'merge sha', 'mergesha'] as const;

/** Normalizes a field label for the bounded commit-id comparison. */
function normalizeFieldName(value: string): string {
  return value.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Every look BACK in this module has a fixed bound, so a scan that starts at many positions never rereads a long
 * stretch. The assignment name and spaces use their own bounds; the URL scheme uses `MAX_URL_SCHEME_LENGTH`; the
 * field label uses `MAX_FIELD_LABEL_LOOKBACK`; and an id prefix is at most eight characters. A look that reaches its
 * bound finds no label or prefix.
 */
const MAX_FIELD_LABEL_LOOKBACK = 64;

/** Reads the field label immediately before one hex run, looking back at most `MAX_FIELD_LABEL_LOOKBACK` characters. */
function readFieldLabel(text: string, valueStart: number): string | null {
  const floor = Math.max(0, valueStart - MAX_FIELD_LABEL_LOOKBACK);
  let index = valueStart - 1;
  const skipBlanks = (): void => {
    while (index >= floor && (text.charAt(index) === ' ' || text.charAt(index) === '\t')) {
      index -= 1;
    }
  };
  skipBlanks();
  if (text.charAt(index) === '"' || text.charAt(index) === "'") {
    index -= 1;
    skipBlanks();
  }
  // A label may stand with an operator (`sha: <id>`) or in plain prose directly before the id (`commit <id>`).
  let labelCharacter = /[A-Za-z0-9 _-]/;
  if (text.charAt(index) === ':' || text.charAt(index) === '=') {
    // With an operator the label is the one key word before it; in prose it is the whole run of words.
    labelCharacter = /[A-Za-z0-9_-]/;
    index -= 1;
    skipBlanks();
    if (text.charAt(index) === '"' || text.charAt(index) === "'") {
      index -= 1;
    }
  } else if (index === valueStart - 1) {
    return null;
  }
  const labelEnd = index + 1;
  while (index >= floor && labelCharacter.test(text.charAt(index))) {
    index -= 1;
  }
  if (floor > 0 && index < floor) {
    return null;
  }
  const label = text.slice(index + 1, labelEnd);
  return label.length === 0 ? null : label;
}

/** The exact length of a commit-id exception. */
const HEX_EXCEPTION_COMMIT_LENGTHS: readonly number[] = [40];

/** Whether a forty-character hex value is directly labelled as a commit id. */
function isLabelledCommitId(text: string, valueStart: number, length: number): boolean {
  const after = text.charAt(valueStart + length);
  if (!HEX_EXCEPTION_COMMIT_LENGTHS.includes(length) || (after !== '' && /[A-Za-z0-9]/.test(after))) {
    return false;
  }
  const label = readFieldLabel(text, valueStart);
  if (label === null) {
    return false;
  }
  const normalized = normalizeFieldName(label);
  return COMMIT_FIELD_NAMES.some((field) => normalized === field);
}

/** One exact id-prefix exception of the long-hex rule. */
interface HexIdException {
  readonly prefix: string;
  readonly lengths: readonly number[];
}

/**
 * The id-prefix exceptions in one table. A prefix excuses only the listed run lengths, and no letter or digit may
 * follow the run. Every other length or continuation is hidden.
 */
const HEX_ID_EXCEPTIONS: readonly HexIdException[] = [
  { prefix: 'attempt-', lengths: [32, 40] },
  { prefix: 'att-', lengths: [32, 40] },
  { prefix: 'run-', lengths: [32, 40] },
  { prefix: 'wo-', lengths: [32, 40] },
];

/** Whether a hexadecimal run is exactly one known id: a prefix, an allowed length and no letter or digit after it. */
function followsKnownIdPrefix(text: string, valueStart: number, length: number): boolean {
  const after = text.charAt(valueStart + length);
  if (after !== '' && /[A-Za-z0-9]/.test(after)) {
    return false;
  }
  return HEX_ID_EXCEPTIONS.some(
    (entry) =>
      entry.lengths.includes(length) &&
      valueStart >= entry.prefix.length &&
      text.slice(valueStart - entry.prefix.length, valueStart) === entry.prefix,
  );
}

/**
 * Applies the long-hex rule. The ONLY runs it leaves are the two declared exceptions: a forty-character value
 * directly labelled as a commit id, with an operator or as `commit <id>` in prose (`isLabelledCommitId`) and a run that follows a known id prefix
 * (`followsKnownIdPrefix`: `run-`, `wo-`, `att-`, `attempt-`). A run after any other character, a letter or digit
 * included, is redacted: a letter in front of the run is not a reason to show it.
 */
function applyLongHexRule(
  text: string,
  rule: OrchestratorRedactionRule,
): RuleApplication {
  const pattern = new RegExp(rule.pattern.source, 'g');
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  let cut = false;

  while (true) {
    const match = pattern.exec(text);
    if (match === null) {
      break;
    }
    const end = match.index + match[0].length;
    if (end < text.length && /[0-9A-Fa-f]/.test(text.charAt(end))) {
      parts.push(text.slice(cursor, match.index));
      parts.push(`[redacted:${rule.name}]`);
      cursor = boundRunEnd(text, end, 'whitespace');
      count += 1;
      cut = true;
      pattern.lastIndex = cursor;
      continue;
    }
    if (
      isLabelledCommitId(text, match.index, match[0].length) ||
      followsKnownIdPrefix(text, match.index, match[0].length)
    ) {
      pattern.lastIndex = end;
      continue;
    }
    parts.push(text.slice(cursor, match.index));
    parts.push(`[redacted:${rule.name}]`);
    cursor = end;
    count += 1;
    pattern.lastIndex = end;
  }

  return {
    text: count === 0 ? text : `${parts.join('')}${text.slice(cursor)}`,
    count,
    ...(cut ? { cut: true as const } : {}),
  };
}

/** One known id kept inside an opaque blob. */
interface KnownIdRange {
  readonly start: number;
  readonly end: number;
}

/** The known run, attempt, pass and work-order id shapes kept inside a blob. */
const KNOWN_OPAQUE_ID_PATTERN =
  /(?:run|attempt|pass)-[0-9A-Z]{26}|wo-[A-Za-z0-9]{26}|wo-[a-z0-9]+(?:-[a-z0-9]+)*/g;

/** Finds the known ids inside one opaque blob in source order. */
function knownOpaqueIdRanges(value: string): readonly KnownIdRange[] {
  const pattern = new RegExp(KNOWN_OPAQUE_ID_PATTERN.source, 'g');
  const ranges: KnownIdRange[] = [];
  let match = pattern.exec(value);
  while (match !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
    match = pattern.exec(value);
  }
  return ranges;
}

/** Whether one bounded run mixes upper case, lower case and a digit. */
function hasMixedOpaqueShape(value: string): boolean {
  const hasUpper = /[A-Z]/.test(value);
  const hasLower = /[a-z]/.test(value);
  const hasDigit = /[0-9]/.test(value);
  return hasUpper && hasLower && hasDigit;
}

/** Whether one bounded run mixes cases and digits and is not pure hexadecimal. */
function isOpaqueRun(value: string): boolean {
  const pureHex = /^[0-9A-Fa-f]+$/.test(value);
  return hasMixedOpaqueShape(value) && !pureHex;
}

/** Whether the whitespace-delimited word around `index` holds a URL scheme marker before it (bounded look-back). */
function isInsideUrl(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && index - start < MAX_URL_REMAINDER_LENGTH && !isAssignmentWhitespace(text.charAt(start - 1))) {
    start -= 1;
  }
  return text.slice(start, index).includes('://');
}

/**
 * Whether every character in `segment` belongs to the blob character class (`[A-Za-z0-9+/_-]`). A segment that
 * matches is part of the opaque blob value the caller already accepted; plain path words like `docs` or `guide`
 * (all lower case, possibly with hyphens) also match, but they are excluded by the combined-length threshold
 * below so a single short word is never redacted on its own.
 */
function isBlobSegment(segment: string): boolean {
  if (segment.length === 0) {
    return false;
  }
  return /^[A-Za-z0-9+/_-]+$/.test(segment);
}

/**
 * Redacts the path or query segments of one URL that are opaque by themselves; the host and plain path words stay
 * readable. Consecutive segments made of blob characters whose combined length reaches the blob threshold are
 * redacted as one run so an opaque secret split across short `/`-separated segments is never left visible. Appends
 * the rewritten parts to `parts` and returns the new cursor and the number of runs redacted (one per redacted run,
 * not per segment).
 */
function redactOpaqueUrlSegments(
  text: string,
  value: string,
  blobStart: number,
  cursorIn: number,
  parts: string[],
): { readonly cursor: number; readonly count: number } {
  let cursor = cursorIn;
  let count = 0;
  const segments = value.split('/');
  let offset = 0;
  let runStart = -1;
  let runLength = 0;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment.length >= MIN_URL_SEGMENT_LENGTH && isOpaqueRun(segment)) {
      // Flush any pending short-segment run first.
      if (runStart >= 0 && runLength >= MIN_URL_SEGMENT_LENGTH) {
        const runOffset = offsetOf(segments, runStart);
        const runEnd = offsetOf(segments, index) - 1;
        parts.push(text.slice(cursor, blobStart + runOffset));
        parts.push('[redacted:long-opaque-blob]');
        cursor = blobStart + runEnd;
        count += 1;
      }
      runStart = -1;
      runLength = 0;
      // Single long opaque segment.
      parts.push(text.slice(cursor, blobStart + offset));
      parts.push('[redacted:long-opaque-blob]');
      cursor = blobStart + offset + segment.length;
      count += 1;
    } else if (isBlobSegment(segment)) {
      // Blob-character segment (may be pure hex or otherwise individually non-opaque).  Accumulate.
      if (runStart < 0) {
        runStart = index;
      }
      runLength += segment.length;
    } else {
      // Plain word or host segment: flush any accumulated run.
      if (runStart >= 0 && runLength >= MIN_URL_SEGMENT_LENGTH) {
        const runOffset = offsetOf(segments, runStart);
        const runEnd = offsetOf(segments, index) - 1;
        parts.push(text.slice(cursor, blobStart + runOffset));
        parts.push('[redacted:long-opaque-blob]');
        cursor = blobStart + runEnd;
        count += 1;
      }
      runStart = -1;
      runLength = 0;
    }
    offset += segment.length + 1;
  }

  // Flush a run that reaches the end of the value.
  if (runStart >= 0 && runLength >= MIN_URL_SEGMENT_LENGTH) {
    const runOffset = offsetOf(segments, runStart);
    const runEnd = offsetOf(segments, segments.length) - 1;
    parts.push(text.slice(cursor, blobStart + runOffset));
    parts.push('[redacted:long-opaque-blob]');
    cursor = blobStart + runEnd;
    count += 1;
  }

  return { cursor, count };
}

/** The byte offset of segment `index` inside the unsplit value (the sum of the lengths of earlier segments plus their
 *  separators). */
function offsetOf(segments: readonly string[], index: number): number {
  let sum = 0;
  for (let pos = 0; pos < index; pos += 1) {
    sum += segments[pos].length + 1;
  }
  return sum;
}

/** The shortest URL path or query segment judged opaque on its own (the blob rule's bound). */
const MIN_URL_SEGMENT_LENGTH = 40;

/** The minimum opaque remainder length after a known id is kept. */
const MIN_OPAQUE_REMAINDER_LENGTH = 20;

/** Whether one opaque remainder is large and secret-shaped enough to redact. */
function shouldRedactOpaqueRemainder(value: string): boolean {
  return value.length >= MIN_OPAQUE_REMAINDER_LENGTH && hasMixedOpaqueShape(value);
}

/** Applies the long-opaque-blob rule while retaining known ids inside it. */
function applyLongOpaqueRule(
  text: string,
  rule: OrchestratorRedactionRule,
): RuleApplication {
  const pattern = new RegExp(rule.pattern.source, 'g');
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  let cut = false;

  while (true) {
    const match = pattern.exec(text);
    if (match === null) {
      break;
    }
    const matched = match[0];
    const value = matched.replace(/=+$/, '');
    const end = match.index + matched.length;
    if (end < text.length && /[-A-Za-z0-9+/_=]/.test(text.charAt(end))) {
      parts.push(text.slice(cursor, match.index));
      parts.push(`[redacted:${rule.name}]`);
      cursor = boundRunEnd(text, end, 'whitespace');
      count += 1;
      cut = true;
      pattern.lastIndex = cursor;
      continue;
    }
    if (!isOpaqueRun(value)) {
      pattern.lastIndex = end;
      continue;
    }

    if (isInsideUrl(text, match.index)) {
      const redacted = redactOpaqueUrlSegments(text, value, match.index, cursor, parts);
      cursor = redacted.cursor;
      count += redacted.count;
      pattern.lastIndex = end;
      continue;
    }
    const ranges = knownOpaqueIdRanges(value);
    const blobStart = match.index;
    let localCursor = 0;
    for (const range of ranges) {
      const remainder = value.slice(localCursor, range.start);
      if (shouldRedactOpaqueRemainder(remainder)) {
        parts.push(text.slice(cursor, blobStart + localCursor));
        parts.push(`[redacted:${rule.name}]`);
        cursor = blobStart + range.start;
        count += 1;
      }
      parts.push(text.slice(cursor, blobStart + range.end));
      cursor = blobStart + range.end;
      localCursor = range.end;
    }
    const tail = value.slice(localCursor);
    if (shouldRedactOpaqueRemainder(tail)) {
      parts.push(text.slice(cursor, blobStart + localCursor));
      parts.push(`[redacted:${rule.name}]`);
      cursor = blobStart + value.length;
      count += 1;
    } else {
      parts.push(text.slice(cursor, blobStart + value.length));
      cursor = blobStart + value.length;
    }
    pattern.lastIndex = end;
  }

  return {
    text: count === 0 ? text : `${parts.join('')}${text.slice(cursor)}`,
    count,
    ...(cut ? { cut: true as const } : {}),
  };
}

/** Applies the one scanner rule selected by `scanner`. */
function applyScannerRule(
  text: string,
  rule: OrchestratorRedactionRule,
): RuleApplication {
  if (rule.scanner === 'authorization') {
    return applyAuthorizationRule(text, rule);
  }
  if (rule.scanner === 'long-hex') {
    return applyLongHexRule(text, rule);
  }
  return applyLongOpaqueRule(text, rule);
}

/** Whether one code unit is one of the control bytes removed before the rules. */
function isRemovedControlByte(code: number): boolean {
  if (code <= 0x08) {
    return true;
  }
  if (code === 0x0b || code === 0x0c) {
    return true;
  }
  if (code >= 0x0e && code <= 0x1f) {
    return true;
  }
  // DEL and the C1 controls (U+007F to U+009F), then the soft hyphen, the zero-width and direction-mark characters
  // (U+200B to U+200F), the word joiner (U+2060) and the byte order mark (U+FEFF): any of them inside a token would
  // split it for the rules and hide it. (The proposal parser REFUSES the format characters of a watch note instead of
  // removing them, so the two keep their own sets.)
  if (code >= 0x7f && code <= 0x9f) {
    return true;
  }
  if (code === 0x00ad || code === 0x2060 || code === 0xfeff) {
    return true;
  }
  return code >= 0x200b && code <= 0x200f;
}

/** Removes the bounded control-byte set before any credential rule runs. */
function removeControlBytes(text: string): string {
  const output: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (!isRemovedControlByte(code)) {
      output.push(text.charAt(index));
    }
  }
  return output.join('');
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
 * code-point boundary. A non-string, an oversized input or a cap that is not
 * a positive safe integer returns the fixed empty/truncated refusal. The
 * function is total and never throws.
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
    // A rule that failed closed replaced the whole text by its marker: the answer says so through `truncated`.
    let wiped = false;
    let cut = false;
    for (const rule of ORCHESTRATOR_REDACTION_RULES) {
      const applied = rule.scanner === undefined ? applyRule(redacted, rule) : applyScannerRule(redacted, rule);
      redacted = applied.text;
      redactions += applied.count;
      wiped = wiped || applied.wiped === true;
      cut = cut || applied.cut === true;
    }

    const bounded = truncateUtf8(redacted, maxBytes as number);
    return {
      text: bounded.text,
      redactions,
      truncated: bounded.truncated || wiped || cut,
    };
  } catch {
    return INVALID_REDACTION_RESULT;
  }
}
