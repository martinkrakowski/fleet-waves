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
