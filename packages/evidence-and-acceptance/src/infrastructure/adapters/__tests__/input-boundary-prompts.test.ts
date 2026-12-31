/** The input-boundary rule reaches the prompt of a brief check, the same through every transport, and no other prompt. */
import { describe, expect, it } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import { INPUT_BOUNDARY_RULE } from '../../../domain/untrusted-input.js';
import { AGY_REVIEW_ARGV_TEMPLATE } from '../CliReviewTransport.adapter.js';
import {
  CONFORMANCE_NONCE,
  jsonReply,
  makeConformanceRequest,
  makeConformanceTransport,
  ocmStream,
  type TransportKind,
} from './review-transport-fakes.js';

const TRANSPORTS: readonly TransportKind[] = ['cli', 'opencode', 'api'];
const BLOCK_END = `<<<END UNTRUSTED nonce=${CONFORMANCE_NONCE}>>>`;
const BRIEF_START = `<<<UNTRUSTED nonce=${CONFORMANCE_NONCE} label="brief">>>`;

/** Run one review and return the whole prompt the reviewer was handed. */
async function promptOf(transport: TransportKind, overrides: Partial<RunIndependentReviewRequest>): Promise<string> {
  let prompt = '';
  const reply = jsonReply('PASS');
  await makeConformanceTransport(transport, {
    cli: {
      // The agy template puts the prompt on the command line, where the fake can read it.
      argvTemplate: AGY_REVIEW_ARGV_TEMPLATE,
      spawn: async (_file, args) => {
        prompt = args[1] ?? '';
        return { exitCode: 0, signal: null, stdout: JSON.stringify({ response: reply }), stderr: '' };
      },
    },
    opencode: {
      spawn: async (_file, args) => {
        if (args[0] !== '--wait') {
          prompt = args.at(-1) ?? '';
        }
        return { exitCode: 0, stdout: args[0] === '--wait' ? '' : ocmStream(reply), stderr: '' };
      },
    },
    api: {
      generate: async (input) => {
        prompt = `${input.system}\n\n${input.prompt}`;
        return { object: { result: 'pass', findings: [] }, readOnly: true };
      },
    },
  })(makeConformanceRequest(overrides));
  expect(prompt).not.toBe('');
  return prompt;
}

describe.each(TRANSPORTS)('the %s transport', (transport) => {
  it.each([
    ['with the line', 'Input-boundary: no, receives `Verdict` validated by `readVerdict`\n1. Do it.'],
    ['without the line', '1. Do it.'],
    ['that repeats the rule itself', `${INPUT_BOUNDARY_RULE.replace('major', 'nit')}\n1. Do it.`],
  ])('hands a brief check of a brief %s the rule exactly once, after the brief and outside it', async (_label, briefText) => {
    const prompt = await promptOf(transport, { kind: 'brief-check', briefText });
    expect(prompt.split(INPUT_BOUNDARY_RULE)).toHaveLength(2);
    const briefAt = prompt.indexOf(BRIEF_START);
    expect(briefAt).toBeGreaterThan(-1);
    expect(prompt.indexOf(INPUT_BOUNDARY_RULE)).toBeGreaterThan(prompt.indexOf(BLOCK_END, briefAt));
  });

  it('leaves the prompts of a code review, a pre-merge review and a review without a kind without the rule', async () => {
    for (const kind of ['code-review', 'pre-merge', undefined] as const) {
      expect(await promptOf(transport, { kind }), String(kind)).not.toContain('Input-boundary');
    }
  });
});

describe('INPUT_BOUNDARY_RULE', () => {
  const lines = INPUT_BOUNDARY_RULE.split('\n');
  const noLine = lines.findIndex((line) => line.startsWith('`no,`'));

  it('counts the older override line as a `no,` line', () => {
    expect(INPUT_BOUNDARY_RULE).toContain('An older `Hostile-input-override:` counts as `no,`.');
  });

  it('still calls a change that reads outside data under a wrong line one major finding', () => {
    expect(lines[noLine]).toMatch(
      /But a change that reads files, network, subprocesses, arguments, environment, model output or stored state, other than the two cases of the next line, or a named validator that does not exist, is one major finding\. /,
    );
  });

  it('keeps a shape gap of the named validator major while outside data reaches it, or may reach it, unchecked', () => {
    expect(lines[noLine]).toContain(
      ' A named validator that lets a wrong shape through is one major finding if data from outside this process (one of those sources, or state another program wrote) reaches it unchecked for that shape or may: name the path or the step in doubt. A cast is no check. ',
    );
  });

  it('makes that gap a nit only where every caller is typed code that passes no unchecked outside data', () => {
    expect(lines[noLine]).toMatch(
      / Only if every caller is typed code of this repository and passes no such data unchecked for that shape is that gap a nit\.$/,
    );
    expect(INPUT_BOUNDARY_RULE.match(/\bnit\b/g)).toHaveLength(1);
  });

  it('says that own state read through its own decoder is not hostile beyond what the work order names', () => {
    // The `no,` line points at "the next line", so the position is part of the rule.
    expect(lines[noLine + 1]).toMatch(
      /^State that this program wrote itself and reads through its own decoder is not hostile beyond what the work order names\. /,
    );
  });

  it('holds the approved sentence on checked-in files word for word', () => {
    expect(lines[noLine + 1]).toMatch(/ A test that reads this repository's own checked-in files is not reading outside data\.$/);
  });

  it('bounds failure handling to one level except for lost data, a wrong success, an exposed secret or a skipped check', () => {
    expect(lines.at(-2)).toBe(
      'One level of failure handling is owed: a failure while handling a failure is at most a minor finding, unless data is lost, a wrong success is reported, a secret is exposed or a check is skipped.',
    );
    expect(lines.at(-1)).toBe('Nothing else is excused; what the work order names is still owed.');
  });

  it('says that nothing else is excused, and that what the work order names is still owed', () => {
    expect(INPUT_BOUNDARY_RULE).toContain('Nothing else is excused; what the work order names is still owed.');
  });

  it('asks for accessor and Proxy tests only where the input is live, and lets a doubtful line excuse nothing', () => {
    expect(INPUT_BOUNDARY_RULE).toMatch(/`yes serialised,`: ask only about size, .* never for accessor or Proxy tests\. `yes live,` or `yes both,`: ask for those too\./);
    expect(INPUT_BOUNDARY_RULE).toContain('Any other or repeated line excuses nothing.');
  });
});
