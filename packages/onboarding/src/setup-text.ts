/**
 * The bounds of the free texts a setup answer carries: registry shapes are
 * replaced, control characters folded and lengths limited. Pure; the routes
 * call these on the way out, the engine results stay as they are.
 *
 * A value that a later step uses is never altered: it is answered as it is, or
 * left out. Hashes, the path of a written file and the draft candidate, which
 * goes back into a write, are answered unchanged.
 */

import { LANE_DIFF_SECRET_PATTERNS, namedSecretPatterns } from '@fleet/shared';
import type { SeatRecommendation, ToolModel, ModelListResult } from '@fleet/tooling';

import { redactSecrets } from './hosts/draft.js';
import type { InitDetection } from './init/detect.js';
import type { InstallationDiff } from './hosts/write.js';

/** The most characters of one text that the patterns read. */
const MAX_INPUT_CHARS = 64 * 1024;
/** Platform, versions and doctor subjects. The first line of `curl --version` can pass 200. */
const SHORT_CHARS = 300;
const LINE_CHARS = 500;
const DIFF_LINE_CHARS = 2_000;
const MAX_LINES = 100;
const CUT = ' … [cut]';
const KEY_WITHHELD = '[private key withheld]';

const PRIVATE_KEY = LANE_DIFF_SECRET_PATTERNS.filter((rule) => rule.name === 'private-key-block');
// A repeated word is taken with the value, so that the value cannot stay behind it.
const BEARER = /\bBearer(?:\s+Bearer\b)*\s+\S+/gi;
const CONTROLS = /[\p{Cc}\u2028\u2029]+/gu;
const KEY_FOOTER = /END [A-Z ]{0,40}PRIVATE KEY/;
/** One trimmed line of a key block, as it stands or as an element of a list. */
const keyLine = (content: string): RegExp => new RegExp(`^(?:- )?["']?(?:${content})(?:\\\\[rn])*["']?,?$`);
// What may stand between a header and the body: nothing, or one of the block's own header fields.
const KEY_FIELD = keyLine('|Proc-Type: \\d,[A-Z-]+|DEK-Info: [A-Z0-9-]+,[0-9A-F]+|(?:Version|Comment): [\\w .()-]*|(?:Hash|Charset): [A-Za-z0-9, -]{0,40}');
// A wrapped body line is at least 60 characters. A path starts with a slash, a body never does.
const BODY_FIRST = keyLine('[A-Za-z0-9+][A-Za-z0-9+/]{59,}={0,2}');
const BODY = keyLine('[A-Za-z0-9+/]{60,}={0,2}');
// The shorter last line of a body, and the checksum line some blocks add.
const BODY_END = keyLine('[A-Za-z0-9+][A-Za-z0-9+/]*={0,2}|=[A-Za-z0-9+/]{4}');
const CHECKSUM = keyLine('=[A-Za-z0-9+/]{4}');
const FOOTER_LINE = keyLine('-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----');
/**
 * The registry shapes as a value is searched for them: a shape that starts with
 * a letter or a digit does not count after one, so `task-` names stay.
 */
const IN_VALUES = [...namedSecretPatterns(), ...LANE_DIFF_SECRET_PATTERNS].map(
  ({ regex }) => new RegExp(`(?:(?<![\\p{L}\\p{N}])|(?![\\p{L}\\p{N}]))(?:${regex.source})`, 'u'),
);
/** The line the seat-policy check ends a cut list with. */
const ALREADY_CUT = /^installation: only the first \d+ errors are listed$/;

/** Looked for as the text will read: a tab or a line break does not split a header. */
function hasPrivateKey(text: string): boolean {
  const read = text.replace(CONTROLS, ' ');
  return PRIVATE_KEY.some((rule) => rule.regex.test(read));
}

/** The text up to the input limit, without the word the limit falls in. */
function limited(text: string): string {
  if (text.length <= MAX_INPUT_CHARS) return text;
  let end = MAX_INPUT_CHARS;
  while (end > 0 && !/\s/.test(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

/** Bearer values and registry shapes replaced, until a pass changes nothing. */
function replaced(text: string): string {
  let out = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = redactSecrets(out.replace(BEARER, '<redacted>'));
    if (next === out) return out;
    out = next;
  }
  return '<redacted>';
}

function cut(text: string, maxChars: number, wasLimited: boolean): string {
  if (!wasLimited && text.length <= maxChars) return text;
  // The first half of a two-part character does not stay alone.
  const kept = text.slice(0, maxChars - CUT.length).replace(/[\ud800-\udbff]$/, '');
  return `${kept}${CUT}`;
}

/** One free text as it may be answered; anything but a string is empty. */
export function boundSetupText(text: unknown, limits: { readonly maxChars: number }): string {
  if (typeof text !== 'string') return '';
  const read = limited(text);
  if (hasPrivateKey(read)) return KEY_WITHHELD;
  return cut(replaced(read.replace(CONTROLS, ' ')), limits.maxChars, read.length < text.length);
}

const short = (text: unknown): string => boundSetupText(text, { maxChars: SHORT_CHARS });
const line = (text: unknown): string => boundSetupText(text, { maxChars: LINE_CHARS });

/** At most 100 lines of errors, reasons or skipped entries, then one that counts the rest. */
export function boundSetupLines(lines: readonly string[]): string[] {
  const wasCut = ALREADY_CUT.test(lines.at(-1) ?? '');
  const count = wasCut ? lines.length - 1 : lines.length;
  if (count <= MAX_LINES) return lines.map(line);
  const left = `${count - MAX_LINES} more lines are not listed`;
  return [...lines.slice(0, MAX_LINES).map(line), wasCut ? `more than ${left}` : left];
}

function indentOf(text: string): string {
  return /^[ \t]*/.exec(text)![0].slice(0, DIFF_LINE_CHARS / 2);
}

/** One diff line with its indentation kept. */
function diffLine(text: string): string {
  const indent = indentOf(text);
  const rest = boundSetupText(text.slice(indent.length), { maxChars: DIFF_LINE_CHARS - indent.length });
  return `${indent}${rest}`;
}

/** Where a key block stands: before its body, in it, or past its shorter last line. */
type KeyPart = 'fields' | 'body' | 'last';

/** The part of the block `text` belongs to, or nothing when it cannot be a line of it. */
function keyPart(text: string, part: KeyPart): KeyPart | 'footer' | undefined {
  if (FOOTER_LINE.test(text)) return 'footer';
  if (part === 'fields') {
    if (BODY_FIRST.test(text)) return 'body';
    return KEY_FIELD.test(text) ? 'fields' : undefined;
  }
  if (part === 'last') return CHECKSUM.test(text) ? 'last' : undefined;
  if (BODY.test(text)) return 'body';
  return BODY_END.test(text) ? 'last' : undefined;
}

/** A header line: what stands before the header text is bounded like any line, the rest is replaced. */
function headerLine(text: string): string {
  const indent = indentOf(text);
  const read = text.slice(indent.length).replace(CONTROLS, ' ');
  let end = Math.min(...PRIVATE_KEY.map((rule) => rule.regex.exec(read)?.index ?? read.length));
  while (read[end - 1] === '-') end -= 1;
  const front = boundSetupText(read.slice(0, end), { maxChars: DIFF_LINE_CHARS - indent.length - KEY_WITHHELD.length });
  return `${indent}${front}${KEY_WITHHELD}`;
}

/**
 * The lines of one list. After a private key header a line is replaced only
 * while it can be a line of the key; the first one that cannot ends the block.
 */
function diffLines(lines: readonly string[]): string[] {
  let part: KeyPart | undefined;
  return lines.map((text) => {
    if (hasPrivateKey(text)) {
      part = KEY_FOOTER.test(text) ? undefined : 'fields';
      return headerLine(text);
    }
    // Trimmed first: patterns that allow spaces at both ends are slow on a long run of them.
    const next = part === undefined ? undefined : keyPart(text.trim(), part);
    part = next === 'footer' ? undefined : next;
    return next === undefined ? diffLine(text) : `${indentOf(text)}${KEY_WITHHELD}`;
  });
}

/** Every line stays, one for one: a write is confirmed by this diff. */
export function boundSetupDiff(diff: InstallationDiff): InstallationDiff {
  return { removed: diffLines(diff.removed), added: diffLines(diff.added) };
}

/** A doctor line with its subject bounded; the detail is bounded where the line is made. */
export function boundSetupDoctorLine<Line extends { readonly subject?: string }>(reported: Line): Line {
  return reported.subject === undefined ? reported : { ...reported, subject: short(reported.subject) };
}

/** True when a value holds a registry shape: it is then left out, not altered. */
function holdsShape(value: string): boolean {
  return IN_VALUES.some((pattern) => pattern.test(value));
}

function boundModel(model: ToolModel): ToolModel {
  const { variants, ...rest } = model;
  if (variants === undefined || !variants.some(holdsShape)) return model;
  const kept = variants.filter((variant) => !holdsShape(variant));
  return kept.length === 0 ? rest : { ...model, variants: kept };
}

function boundModels(models: ModelListResult): ModelListResult {
  if (models === 'unknown') return models;
  const list = 'source' in models ? models.models : models;
  const kept = list.filter((model) => !holdsShape(model.id)).map(boundModel);
  if (kept.length === 0) return 'unknown';
  return 'source' in models ? { ...models, models: kept } : kept;
}

/** The first non-empty line of what a tool printed. */
function printed(output: string): string {
  if (hasPrivateKey(limited(output))) return KEY_WITHHELD;
  const first = limited(output)
    .split(/\r?\n/)
    .find((candidate) => candidate.trim() !== '');
  return short(first?.trim() ?? '');
}

export function boundSetupDetection(detection: InitDetection): InitDetection {
  return {
    ...detection,
    platform: short(detection.platform),
    cwd: holdsShape(detection.cwd) ? '' : detection.cwd,
    platformTools: detection.platformTools.map((tool) =>
      tool.version === undefined ? tool : { ...tool, version: short(tool.version) },
    ),
    enabledTools: detection.enabledTools.map((tool) => ({
      ...tool,
      detectOutput: printed(tool.detectOutput),
      models: boundModels(tool.models),
    })),
  };
}

/** Seats and chains are what a later step uses: only the texts about them are bounded. */
export function boundSetupRecommendation(result: SeatRecommendation): SeatRecommendation {
  const skipped = boundSetupLines(result.skipped);
  if (result.outcome === 'no-valid-catalogue') {
    return { ...result, reasons: boundSetupLines(result.reasons), skipped };
  }
  const reasons = Object.fromEntries(Object.entries(result.reasons).map(([id, why]) => [id, line(why)]));
  return { ...result, reasons, skipped };
}
