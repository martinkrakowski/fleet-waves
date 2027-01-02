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

describe.each(PARSERS)('%s, a closed block whose json breaks off behind a whole finding', (_name, parse) => {
  const CUT_OFF = 'unparseable-verdict-truncated';
  const head = (verdict: string): string => `{"verdict":"${verdict}","findings":[`;
  const list = (...findings: readonly unknown[]): string => findings.map((entry) => JSON.stringify(entry)).join(',');
  const block = (json: string): string => `I read the change.\n\n${closed(json)}\n`;
  /** Its one quote and its brace read as JSON only when the escape is honoured. */
  const SUMMARY = 'Reads `"}` and `a[1]}` past the end \\ of it.';
  const TWO = list(finding('major', SUMMARY), finding('minor', 'Dead branch.'));
  /** What stood behind the last finding in recorded answers. */
  const BROKEN_ENDS = ['', '\n]', '],"}', '],"\n}', ',', ']'] as const;

  it.each(BROKEN_ENDS)('reads a failing answer that ends in %j as fail with all its findings', (end) => {
    expect(parse(block(head('FAIL') + TWO + end))).toEqual({
      result: 'fail',
      findings: [
        expect.objectContaining({ findingId: 'review-1', severity: 'major', summary: SUMMARY }),
        expect.objectContaining({ findingId: 'review-2', severity: 'minor', summary: 'Dead branch.' }),
      ],
    });
  });

  it('reads a PASS verdict that carries a blocker as fail, like a whole answer', () => {
    const repaired = parse(block(head('PASS') + list(finding('blocker'))));
    const whole = parse(block(answer('PASS', [finding('blocker')])));
    expect(repaired.result).toBe('fail');
    expect(repaired).toEqual(whole);
  });

  it.each(BROKEN_ENDS)('never reads an answer without a blocker or major that ends in %j', (end) => {
    for (const start of [head('PASS'), head('PASS') + list(finding('nit')), head('FAIL') + list(finding('minor')), head('FAIL')]) {
      expect(parse(block(start + end)), start).toMatchObject({ result: 'unknown', findings: [] });
    }
    // The same major makes the same end readable: the end is not what is refused here.
    expect(parse(block(head('FAIL') + list(finding('major')) + end)).result).toBe('fail');
  });

  it('keeps an answer unread when its last finding is cut, at every length', () => {
    const first = head('FAIL') + list(finding('major'));
    const second = `,${list(finding('major', 'The second defect.'))}`;
    // Lengths 0 (`""`) and 1 (`","`) are repairable ends behind the first whole
    // major finding, so they read as fail; from `,{` on, every cut stays unread.
    for (const end of ['', ',']) {
      expect(parse(block(first + end)).result, JSON.stringify(end)).toBe('fail');
    }
    for (let length = 2; length < second.length; length += 1) {
      expect(parse(block(first + second.slice(0, length))), String(length)).toEqual({ result: 'unknown', findings: [], unknownReason: CUT_OFF });
    }
    expect(parse(block(first + second)).findings).toHaveLength(2);
  });

  it('keeps an answer unread when a repaired end would hide another fault', () => {
    const major = list(finding('major'));
    // Positive control: a whole major finding behind a repairable broken end
    // reads as fail, so the unknowns below come from the hidden faults.
    expect(parse(block(`${head('FAIL')}${major}],"}`)), 'repairable end').toEqual({
      result: 'fail',
      findings: [expect.objectContaining({ severity: 'major' })],
    });
    const broken = [
      `${head('FAIL')}${major}],"note":"x"`,
      `${head('FAIL')}${major}] and more text`,
      `${head('FAIL')}${major} ${major}`,
      `{"findings":[${major}`,
      `{"note":"x","verdict":"FAIL","findings":[${major}`,
      `{"verdict":"PASS",${head('FAIL').slice(1)}${major}`,
      head('FAIL') + list({ severity: 'major', file: '../a.ts', line: 3, summary: 'Outside.' }),
      head('FAIL') + list(finding('major', 'x'.repeat(MAX_FINDING_SUMMARY_LENGTH + 1))),
      head('FAIL') + major.replace('"line"', '"line":1,"line"'),
    ];
    for (const json of broken) {
      expect(parse(block(json)), json.slice(0, 60)).toMatchObject({ result: 'unknown', findings: [] });
    }
  });

  it('keeps a broken end unread when the block itself is not closed', () => {
    expect(parse(block(head('FAIL') + TWO)).result).toBe('fail');
    expect(parse(damaged(head('FAIL') + TWO, ''))).toEqual(UNREAD);
  });
});
