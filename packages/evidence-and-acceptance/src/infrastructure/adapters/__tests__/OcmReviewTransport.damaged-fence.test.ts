import { describe, expect, it } from 'vitest';

import { MAX_FINDING_SUMMARY_LENGTH } from '../../../domain/review-answer-schema.js';
import { parseReviewReply, parseReviewReplyStrict, REVIEW_REPLY_CONTRACT } from '../OcmReviewTransport.adapter.js';
import { CONFORMANCE_REVIEWER_MODEL, makeCliSpawn, makeConformanceRequest, makeConformanceTransport, makeOcmSpawn } from './review-transport-fakes.js';

const FENCE = '```';
const finding = (severity: string, summary = 'Reads past the end of the list.'): Record<string, unknown> => ({
  severity,
  file: 'src/a.ts',
  line: 3,
  summary,
});
const answer = (verdict: string, findings: readonly unknown[]): string => JSON.stringify({ verdict, findings });
const damaged = (json: string, close: string): string => `${FENCE}json\n${json}${close}`;
/** The same block, closed the way the contract asks for it. */
const closed = (json: string): string => damaged(json, `\n${FENCE}`);

const DAMAGED_CLOSES: ReadonlyArray<readonly [string, string]> = [
  ['one glued backtick', '`\n'],
  ['two glued backticks', '``'],
  ['no backtick at all', ''],
  ['one backtick on its own line', '\n`\n'],
];
const PARSERS = [
  ['parseReviewReply', parseReviewReply],
  ['parseReviewReplyStrict', parseReviewReplyStrict],
] as const;
const UNREAD = { result: 'unknown', findings: [], unknownReason: 'unparseable-verdict-truncated' };

/**
 * The one rule line of the reply contract that tells the reviewer what a
 * failing verdict needs, found by its text; `null` when the contract has none.
 */
function findingRule(contract: string): string | null {
  return contract.split('\n').find((entry) => entry.includes('must list at least one finding')) ?? null;
}

describe.each(PARSERS)('%s, a reply whose closing fence is damaged', (_name, parse) => {
  it.each(DAMAGED_CLOSES)('reads a failing answer closed by %s as fail with its findings', (_label, close) => {
    const reply = damaged(answer('FAIL', [finding('major'), finding('minor', 'Dead branch.')]), close);
    expect(parse(reply)).toEqual({
      result: 'fail',
      findings: [
        expect.objectContaining({ findingId: 'review-1', severity: 'major', filePath: 'src/a.ts', line: 3 }),
        expect.objectContaining({ findingId: 'review-2', severity: 'minor', summary: 'Dead branch.' }),
      ],
    });
  });

  it('reads a PASS verdict that carries a blocker as fail, like a closed block', () => {
    expect(parse(damaged(answer('PASS', [finding('blocker')]), '`')).result).toBe('fail');
  });

  it.each(DAMAGED_CLOSES)('never reads an answer that would pass when closed by %s', (_label, close) => {
    for (const json of [answer('PASS', []), answer('PASS', [finding('nit')]), answer('FAIL', [finding('minor')]), answer('FAIL', [])]) {
      expect(parse(damaged(json, close))).toEqual(UNREAD);
    }
  });

  it('keeps a reply cut off inside its json unread at every length', () => {
    const whole = damaged(answer('FAIL', [finding('major')]), '');
    for (let length = `${FENCE}json\n`.length + 1; length < whole.length; length += 1) {
      expect(parse(whole.slice(0, length)).result, String(length)).toBe('unknown');
    }
  });

  it('keeps a damaged block unread when its content breaks the answer schema', () => {
    const fail = answer('FAIL', [finding('major')]);
    const broken = [
      fail.replace('"verdict"', '"verdict":"FAIL","verdict"'),
      fail.replace('"findings"', '"note":"x","findings"'),
      answer('FAIL', [finding('major', 'x'.repeat(MAX_FINDING_SUMMARY_LENGTH + 1))]),
      `${fail} and more text`,
    ];
    for (const json of broken) {
      expect(parse(damaged(json, '`')), json.slice(0, 60)).toEqual(UNREAD);
    }
  });

  it('keeps the reply unread when another json block or an unclosed echoed block comes first', () => {
    const last = damaged(answer('FAIL', [finding('major')]), '`');
    const echoed = `<<<UNTRUSTED nonce=${'a'.repeat(32)} label="diff">>>\n${last}`;
    expect(parse(`${FENCE}json\n${answer('PASS', [])}\n${FENCE}\n${last}`).result).toBe('unknown');
    expect(parse(echoed).result).toBe('unknown');
  });
});

describe('REVIEW_REPLY_CONTRACT', () => {
  it('asks for summaries well below the length the parser still reads', () => {
    expect(REVIEW_REPLY_CONTRACT).toContain('"summary":"<= 200 chars"');
    expect(REVIEW_REPLY_CONTRACT).toContain('at most 200 characters');
    expect(REVIEW_REPLY_CONTRACT).not.toContain('300');
    const long = damaged(answer('FAIL', [finding('major', 'x'.repeat(MAX_FINDING_SUMMARY_LENGTH))]), `\n${FENCE}`);
    expect(parseReviewReplyStrict(long).result).toBe('fail');
  });

  it('says how the block is closed', () => {
    expect(REVIEW_REPLY_CONTRACT).toContain('Close it with three backticks on their own line.');
  });

  it('tells the reviewer that a failing verdict needs a finding in the block', () => {
    const lines = REVIEW_REPLY_CONTRACT.split('\n');
    const ruleAt = lines.findIndex((entry) => entry.includes('must list at least one finding'));
    expect(ruleAt).toBeGreaterThanOrEqual(0);
    const rule = lines[ruleAt] ?? '';
    expect(rule).toContain('"FAIL"');
    // The reason goes on the file it concerns, with a null line when no single line fits.
    expect(rule).toContain('on the file it concerns, with "line": null when no single line fits.');
    // A reason written only in prose is not a finding the reader can act on.
    expect(rule).toContain('written only in prose do not count.');
    // The rule reads right after the rule that allows an empty findings list.
    expect(lines[ruleAt - 1] ?? '').toContain('"findings":[]');
  });

  it('the finding rule asks for a blocker or major finding', () => {
    const rule = findingRule(REVIEW_REPLY_CONTRACT);
    expect(rule).not.toBeNull();
    expect(rule ?? '').toContain('of severity "blocker" or "major"');
    // A minor or a nit is not the reason for a failure.
    expect(rule ?? '').not.toContain('"minor"');
    expect(rule ?? '').not.toContain('"nit"');
  });

  it('the finding rule never suggests a passing verdict', () => {
    const rule = findingRule(REVIEW_REPLY_CONTRACT);
    expect(rule).not.toBeNull();
    // The rule names the failing verdict only; it never tells the reviewer to pass.
    expect(rule ?? '').toContain('"FAIL"');
    expect(rule ?? '').not.toMatch(/pass/i);
  });
});

describe('a closed reply with a failing verdict', () => {
  it('reads a failing reply as fail only with a blocker or major finding', () => {
    for (const parse of [parseReviewReply, parseReviewReplyStrict]) {
      for (const severity of ['blocker', 'major'] as const) {
        const parsed = parse(closed(answer('FAIL', [finding(severity)])));
        expect(parsed.result, `${parse.name} ${severity}`).toBe('fail');
        expect(parsed.findings.map((entry) => entry.severity), `${parse.name} ${severity}`).toEqual([severity]);
      }
      for (const severity of ['minor', 'nit'] as const) {
        const parsed = parse(closed(answer('FAIL', [finding(severity)])));
        expect(parsed.result, `${parse.name} ${severity}`).toBe('pass');
        expect(parsed.findings.map((entry) => entry.severity), `${parse.name} ${severity}`).toEqual([severity]);
        expect(parsed.findings[0]?.state, `${parse.name} ${severity}`).toBe('unresolved');
      }
    }
  });

  it('still reads a failing reply without a finding as unknown', () => {
    for (const parse of [parseReviewReply, parseReviewReplyStrict]) {
      const parsed = parse(closed(answer('FAIL', [])));
      expect(parsed, parse.name).toEqual({ result: 'unknown', findings: [], unknownReason: 'no-findings-on-fail' });
      expect(parsed.result, parse.name).not.toBe('pass');
    }
  });
});

describe.each(['opencode', 'cli'] as const)('the %s transport', (kind) => {
  const review = async (reply: string) =>
    makeConformanceTransport(kind, { cli: { spawn: makeCliSpawn(reply) }, opencode: { spawn: makeOcmSpawn(reply) } })(
      makeConformanceRequest({ reviewerModel: CONFORMANCE_REVIEWER_MODEL }),
    );

  it('returns fail with the findings of a failing answer closed by one backtick, and unknown for a passing one', async () => {
    const failing = await review(damaged(answer('FAIL', [finding('major')]), '`\n'));
    expect(failing.result).toBe('fail');
    expect(failing.findings).toHaveLength(1);
    expect(failing.unknownReason).toBeUndefined();
    const passing = await review(damaged(answer('PASS', []), '`\n'));
    expect(passing).toMatchObject({ result: 'unknown', findings: [], unknownReason: 'unparseable-verdict-truncated' });
  });
});

describe.each(PARSERS)('%s, a failing answer that breaks off inside its findings', (_name, parse) => {
  it('is named as cut off although its block is closed, and its findings are not used', () => {
    // The shape of a recorded answer: prose, two whole findings, then a tail where the array should have ended.
    const findings = [finding('major'), finding('minor', 'Dead branch.')].map((entry) => JSON.stringify(entry)).join(',');
    const reply = `I read the change.\n\n${FENCE}json\n{"verdict":"FAIL","findings":[${findings}],"}\n${FENCE}\n`;
    expect(parse(reply)).toEqual(UNREAD);
  });
});
