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

function frozenCredentialUrlRule(name: string, pattern: RegExp): OrchestratorRedactionRule {
  return Object.freeze({ name, pattern: Object.freeze(pattern), credentialUrl: true });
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
  frozenRule('openai-style-key', /\bsk-[A-Za-z0-9_-]{20,512}/, /[A-Za-z0-9_-]/),
  frozenRule('slack-token', /\bxox[abpr]-[A-Za-z0-9-]{10,512}/, /[A-Za-z0-9-]/),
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
  frozenCredentialUrlRule('basic-auth-url', /:\/\//),
  frozenRule('home-path', /\/home\/[A-Za-z0-9_][A-Za-z0-9_-]{0,63}(?:\/[^\s"'<>]{0,1024})?/i, /[^\s"'<>]/),
  frozenRule('email-address', /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\b/i, /[A-Za-z0-9._%+-]/),
]);

const INVALID_REDACTION_RESULT: OrchestratorRedactionResult = Object.freeze({
  text: '',
  redactions: 0,
  truncated: true,
});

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
 * Consumes one assignment value without running past its bound. A quoted value
 * includes its closing quote, may contain spaces and treats an escaped quote as
 * content. An overlong value is reported so the caller can fail closed.
 */
function consumeAssignmentValue(text: string, start: number): AssignmentValue {
  const quote = text.charAt(start);
  if (quote === '"' || quote === "'") {
    let index = start + 1;
    let count = 0;
    while (index < text.length && count < MAX_ASSIGNMENT_VALUE_LENGTH) {
      const character = text.charAt(index);
      if (character === '\\') {
        if (index + 1 >= text.length) {
          return { end: text.length, overlong: false };
        }
        if (count + 2 > MAX_ASSIGNMENT_VALUE_LENGTH) {
          return { end: index, overlong: true };
        }
        index += 2;
        count += 2;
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

  let index = start;
  let count = 0;
  while (index < text.length && count < MAX_ASSIGNMENT_VALUE_LENGTH) {
    const character = text.charAt(index);
    if (character === '\\') {
      if (index + 1 >= text.length) {
        return { end: text.length, overlong: false };
      }
      if (count + 2 > MAX_ASSIGNMENT_VALUE_LENGTH) {
        return { end: index, overlong: true };
      }
      index += 2;
      count += 2;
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

/**
 * Consumes a URL userinfo section and its remainder. A URL without embedded
 * credentials is not a match. An overlong credential or remainder is reported
 * so the caller can fail the whole text closed.
 */
function consumeCredentialUrl(text: string, start: number): CredentialUrl {
  let index = start;
  let usernameLength = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === ':') {
      break;
    }
    if (isAssignmentWhitespace(character)) {
      return { end: index, matched: false, overlong: false };
    }
    index += 1;
    usernameLength += 1;
    if (usernameLength > MAX_URL_USERNAME_LENGTH) {
      return { end: index, matched: true, overlong: true };
    }
  }
  if (index >= text.length) {
    return { end: index, matched: false, overlong: false };
  }

  index += 1;
  let passwordLength = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === '@') {
      break;
    }
    if (isAssignmentWhitespace(character)) {
      return { end: index, matched: false, overlong: false };
    }
    index += 1;
    passwordLength += 1;
    if (passwordLength > MAX_URL_PASSWORD_LENGTH) {
      return { end: index, matched: true, overlong: true };
    }
  }
  if (index >= text.length) {
    return { end: index, matched: false, overlong: false };
  }

  index += 1;
  let remainderLength = 0;
  while (index < text.length && !isAssignmentWhitespace(text.charAt(index))) {
    index += 1;
    remainderLength += 1;
    if (remainderLength > MAX_URL_REMAINDER_LENGTH) {
      return { end: index, matched: true, overlong: true };
    }
  }
  return { end: index, matched: true, overlong: false };
}

/** Applies one rule and returns the rewritten text plus its match count. */
function applyRule(text: string, rule: OrchestratorRedactionRule): { readonly text: string; readonly count: number } {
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
    if (rule.credentialUrl === true) {
      const scheme = readUrlScheme(text, match.index);
      const valueStart = match.index + match[0].length;
      const url = consumeCredentialUrl(text, valueStart);
      if (!url.matched) {
        pattern.lastIndex = match.index + 1;
        continue;
      }
      if (scheme.overlong) {
        return { text: `[redacted:${rule.name}]`, count: count + 1 };
      }
      if (!scheme.valid) {
        pattern.lastIndex = match.index + 1;
        continue;
      }
      if (url.overlong) {
        return { text: `[redacted:${rule.name}]`, count: count + 1 };
      }
      parts.push(text.slice(cursor, scheme.start));
      parts.push(`[redacted:${rule.name}]`);
      cursor = url.end;
      count += 1;
      pattern.lastIndex = url.end;
      continue;
    }
    if (rule.assignment === true) {
      const header = readAssignmentHeader(text, match.index);
      if (header.overlong) {
        if (rule.failOnLongName === true) {
          return { text: `[redacted:${rule.name}]`, count: count + 1 };
        }
        pattern.lastIndex = match.index + 1;
        continue;
      }
      const namePattern = rule.assignmentName;
      if (namePattern === undefined || !namePattern.test(header.name)) {
        pattern.lastIndex = match.index + 1;
        continue;
      }
      const value = consumeAssignmentValue(text, header.valueStart);
      if (value.overlong) {
        return { text: `[redacted:${rule.name}]`, count: count + 1 };
      }
      parts.push(text.slice(cursor, header.nameStart));
      parts.push(`[redacted:${rule.name}]`);
      cursor = value.end;
      count += 1;
      pattern.lastIndex = value.end;
      continue;
    }

    count += 1;
    const end = match.index + match[0].length;
    if (isOverlongMatch(rule, text, match)) {
      return { text: `[redacted:${rule.name}]`, count };
    }
    parts.push(text.slice(cursor, match.index));
    parts.push(`[redacted:${rule.name}]`);
    cursor = end;
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
    }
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
 * code-point boundary. A non-string or a cap that is not a positive safe
 * integer returns the fixed empty/truncated refusal. The function is total and
 * never throws.
 */
export function redactOrchestratorText(text: unknown, maxBytes: unknown): OrchestratorRedactionResult {
  try {
    if (typeof text !== 'string' || !Number.isSafeInteger(maxBytes) || (maxBytes as number) <= 0) {
      return INVALID_REDACTION_RESULT;
    }

    let redacted = text;
    let redactions = 0;
    for (const rule of ORCHESTRATOR_REDACTION_RULES) {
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
