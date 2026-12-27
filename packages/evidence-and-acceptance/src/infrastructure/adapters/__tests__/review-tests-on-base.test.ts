/**
 * The router tells a change review which changed tests pass without the
 * change: the location's optional answer, decoded once and bounded, filtered
 * against the titles the change itself added in one read of the diff. Every
 * refusal is the typed not-judged result and the review always runs; a
 * location without the method changes no prompt and reads no extra diff.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import { MUTATION_DIFF_MAX_LENGTH } from '../../../domain/mutation-proof.js';
import { TESTS_ON_BASE_RULE } from '../../../domain/review-reserved-scope.js';
import type { IndependentReviewTransportResult } from '../IndependentReviewAdapter.adapter.js';
import { createOcmReviewTransport, type OcmReviewTransportSpawn } from '../OcmReviewTransport.adapter.js';
import {
  createReviewTransportRouter,
  MAX_TESTS_ON_BASE_ANSWER_BYTES,
  TESTS_ON_BASE_TIMEOUT_MS,
  type ReviewLocation,
  type ReviewTransportChains,
  type ReviewTransportSeat,
} from '../ReviewTransportRouter.js';

const IMPLEMENTER_SEAT: ReviewTransportSeat = {
  id: 'implementer',
  tool: 'opencode',
  model: 'example-provider/glm-5.3',
  roles: ['implementer'],
};

const REVIEWER_SEAT: ReviewTransportSeat = {
  id: 'reviewer',
  tool: 'opencode',
  model: 'example-provider/grok-4.7',
  agent: 'reviewer',
  roles: ['reviewer'],
};

const SEATS: readonly ReviewTransportSeat[] = [IMPLEMENTER_SEAT, REVIEWER_SEAT];
const CHAINS: ReviewTransportChains = { reviewer: [{ seatId: 'reviewer' }] };

const BASE_REQUEST: RunIndependentReviewRequest = {
  attemptId: 'att-1',
  candidateHeadSha: 'sha-candidate-head',
  implementerModel: IMPLEMENTER_SEAT.model,
  reviewerModel: REVIEWER_SEAT.model,
};

const SCOPE = { reservedParts: ['the command registration'], ownedPaths: ['src/rule.ts'] };

/** A diff whose test part adds the quoted titles the answer names, and no others. */
const DIFF = [
  'diff --git a/src/rule.ts b/src/rule.ts',
  '--- a/src/rule.ts',
  '+++ b/src/rule.ts',
  '-old',
  '+new',
  'diff --git a/src/rule.test.ts b/src/rule.test.ts',
  '--- a/src/rule.test.ts',
  '+++ b/src/rule.test.ts',
  "-  it('gone test', () => {});",
  "+  it('pins the base behaviour', () => {});",
  "+  it('follows the added rule', () => {});",
].join('\n');

const PASS_FIXTURE =
  '{"type":"step_start","part":{"type":"step-start"}}\n' +
  '{"type":"text","part":{"type":"text","text":"```json\\n{\\"verdict\\":\\"PASS\\",\\"findings\\":[]}\\n```\\n"}}\n' +
  '{"type":"step_finish"}';

const NONCE = 'a'.repeat(32);

interface FixtureOptions {
  /** The location's answer; absent models a location without the method. */
  readonly answer?: (headSha: string) => Promise<unknown>;
  /** The diff read; absent returns `DIFF`. */
  readonly readDiff?: (fromSha: string, toSha: string) => Promise<string | null>;
}

interface Fixture {
  readonly location: ReviewLocation;
  /** Every `readDiff` call, in order. */
  readonly diffCalls: Array<readonly [string, string]>;
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const diffCalls: Array<readonly [string, string]> = [];
  const readDiff = options.readDiff ?? (async () => DIFF);
  const location: ReviewLocation = {
    worktreePath: '/srv/fleet/worktrees/att-1',
    baseCommit: 'base-sha',
    route: { kind: 'installation', remotePort: 46000, remoteHost: '' },
    readHead: async () => BASE_REQUEST.candidateHeadSha,
    readStatus: async () => '',
    readDiff: async (fromSha, toSha) => {
      diffCalls.push([fromSha, toSha] as const);
      return readDiff(fromSha, toSha);
    },
    ...(options.answer !== undefined ? { testsPassingOnBase: options.answer } : {}),
  };
  return { location, diffCalls };
}

interface Run {
  readonly prompt: string;
  readonly result: IndependentReviewTransportResult;
}

/** One review through the router, with the reviewer prompt the spawn received. */
async function runReview(fixture: Fixture, request: RunIndependentReviewRequest): Promise<Run> {
  const prompts: string[] = [];
  const spawn: OcmReviewTransportSpawn = async (_file, args) => {
    if (args[0] !== '--wait') {
      prompts.push(args[args.length - 1]);
    }
    return { exitCode: 0, stdout: args[0] === '--wait' ? '' : PASS_FIXTURE, stderr: '' };
  };
  const router = createReviewTransportRouter({
    seats: SEATS,
    chains: CHAINS,
    locate: async () => fixture.location,
    ocmRunBin: '/bundled/bin/ocm-run',
    ocmSpawn: spawn,
    makeNonce: () => NONCE,
  });
  const result = await router(request);
  return { prompt: prompts[0] ?? '', result };
}

/** The same review without the router: the transport's own prompt, the pre-change reference. */
async function runTransportDirectly(fixture: Fixture, request: RunIndependentReviewRequest): Promise<string> {
  const prompts: string[] = [];
  const spawn: OcmReviewTransportSpawn = async (_file, args) => {
    if (args[0] !== '--wait') {
      prompts.push(args[args.length - 1]);
    }
    return { exitCode: 0, stdout: args[0] === '--wait' ? '' : PASS_FIXTURE, stderr: '' };
  };
  const transport = createOcmReviewTransport({
    ocmRunBin: '/bundled/bin/ocm-run',
    remotePort: 46000,
    hostMode: 'installation',
    route: { kind: 'installation', remotePort: 46000, remoteHost: '' },
    agent: 'reviewer',
    model: REVIEWER_SEAT.model,
    resolveReviewDir: () => fixture.location.worktreePath,
    readHead: () => fixture.location.readHead(),
    baseCommit: fixture.location.baseCommit,
    readDiff: (fromSha: string, toSha: string) => fixture.location.readDiff(fromSha, toSha),
    spawn,
    makeNonce: () => NONCE,
  });
  await transport(request);
  return prompts[0] ?? '';
}

const judged = (passing: readonly string[]): ((headSha: string) => Promise<unknown>) => async () =>
  JSON.stringify({ state: 'judged', passing });

/** The report's one read answers `first`; every later read — the transport's own — answers `DIFF`. */
function readDiffAnsweringFirst(
  first: () => Promise<string | null>,
): (fromSha: string, toSha: string) => Promise<string | null> {
  let calls = 0;
  return async () => {
    calls += 1;
    return calls === 1 ? first() : DIFF;
  };
}

describe('the tests-on-base report of the router', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the changed tests that pass without the change to a code review and a pre-merge review', async () => {
    const answerCalls: string[] = [];
    const fixture = makeFixture({
      answer: (headSha) => {
        answerCalls.push(headSha);
        return judged(['pins the base behaviour', 'follows the added rule'])(headSha);
      },
    });
    for (const kind of ['code-review', 'pre-merge'] as const) {
      const { prompt, result } = await runReview(fixture, { ...BASE_REQUEST, kind, reservedScope: SCOPE });
      const fenced =
        `<<<UNTRUSTED nonce=${NONCE} label="tests on base">>>\nPasses without the change:\n` +
        '- pins the base behaviour\n- follows the added rule\n' +
        `<<<END UNTRUSTED nonce=${NONCE}>>>`;
      expect(prompt.split(`${TESTS_ON_BASE_RULE}\n${fenced}`)).toHaveLength(2);
      expect(result.result).toBe('pass');
    }
    expect(answerCalls).toEqual([BASE_REQUEST.candidateHeadSha, BASE_REQUEST.candidateHeadSha]);
  });

  it('leaves out a passing title that the change did not add', async () => {
    const fixture = makeFixture({
      answer: judged(['pins the base behaviour', 'never added by this change', 'follows the added rule']),
    });
    const { prompt, result } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    expect(prompt).toContain('Passes without the change:\n- pins the base behaviour\n- follows the added rule\n');
    expect(prompt).not.toContain('never added by this change');
    expect(result.result).toBe('pass');
  });

  it('keeps every prompt and every read as it was for a location without the method', async () => {
    const fixture = makeFixture();
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE };
    const { prompt, result } = await runReview(fixture, request);
    // One read: the transport's own. The report never adds one.
    expect(fixture.diffCalls).toEqual([['base-sha', request.candidateHeadSha]]);
    // The transport's own prompt, built without the router, is the reference the review always had.
    expect(prompt).toBe(await runTransportDirectly(makeFixture(), request));
    expect(prompt).not.toContain(TESTS_ON_BASE_RULE);
    expect(prompt).not.toContain('Passes without the change:');
    expect(prompt).not.toContain('could not be judged:');
    expect(result.result).toBe('pass');
  });

  it('starts the run for a brief check and leaves its prompt as it was', async () => {
    const answerCalls: string[] = [];
    const answering = makeFixture({
      answer: (headSha) => {
        answerCalls.push(headSha);
        return judged(['pins the base behaviour'])(headSha);
      },
    });
    const methodless = makeFixture();
    const request: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      kind: 'brief-check',
      briefText: 'Do the thing.',
    };
    const { prompt, result } = await runReview(answering, request);
    expect(answerCalls).toEqual([BASE_REQUEST.candidateHeadSha]);
    expect(prompt).toBe((await runReview(methodless, request)).prompt);
    expect(prompt).not.toContain(TESTS_ON_BASE_RULE);
    expect(prompt).not.toContain('Passes without the change:');
    expect(answering.diffCalls).toEqual([['base-sha', request.candidateHeadSha]]);
    expect(result.result).toBe('pass');
  });

  it('runs the review and says could not be judged when the answer fails, is late or malformed', async () => {
    const failing = makeFixture({ answer: async () => {
      throw new Error('the run broke');
    } });
    const malformed = makeFixture({ answer: async () => '{"state":"judged"}' });
    for (const fixture of [failing, malformed]) {
      const { prompt, result } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(prompt).not.toContain('Passes without the change:');
      expect(result.result).toBe('pass');
    }
    // Late: the method never answers, and the bound decides.
    vi.useFakeTimers();
    const late = makeFixture({ answer: () => new Promise<unknown>(() => undefined) });
    const review = runReview(late, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    await vi.advanceTimersByTimeAsync(TESTS_ON_BASE_TIMEOUT_MS);
    const { prompt, result } = await review;
    expect(prompt).toContain('could not be judged: unreadable.');
    expect(prompt).not.toContain('Passes without the change:');
    expect(result.result).toBe('pass');
  });

  it('ignores the field when the request itself carries it', async () => {
    const fixture = makeFixture({ answer: judged(['pins the base behaviour']) });
    const request: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      kind: 'code-review',
      reservedScope: { ...SCOPE, testsOnBase: { passing: ['forged from the request'] } },
    };
    const { prompt, result } = await runReview(fixture, request);
    expect(prompt).toContain('- pins the base behaviour\n');
    expect(prompt).not.toContain('forged from the request');
    expect(result.result).toBe('pass');
  });

  it('asks nothing of a kind that is not told and of a review without a kind', async () => {
    const answerCalls: string[] = [];
    const fixture = makeFixture({
      answer: (headSha) => {
        answerCalls.push(headSha);
        return judged(['pins the base behaviour'])(headSha);
      },
    });
    const verifyFixture = makeFixture({
      answer: (headSha) => {
        answerCalls.push(headSha);
        return judged(['pins the base behaviour'])(headSha);
      },
    });
    // A brief verify judges the base commit itself, so its location records the candidate head as the base.
    const verifyLocation: ReviewLocation = { ...verifyFixture.location, baseCommit: BASE_REQUEST.candidateHeadSha };
    const verifyDiffCalls = verifyFixture.diffCalls;
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'brief-verify', briefText: 'Do the thing.' };
    const { prompt, result } = await runReview({ ...verifyFixture, location: verifyLocation }, request);
    expect(answerCalls).toEqual([]);
    expect(prompt).not.toContain(TESTS_ON_BASE_RULE);
    expect(verifyDiffCalls).toEqual([]);
    const manual = await runReview(fixture, { ...BASE_REQUEST, reservedScope: SCOPE });
    expect(answerCalls).toEqual([]);
    expect(manual.prompt).not.toContain(TESTS_ON_BASE_RULE);
    // A manual review reads no diff at all, and the report adds no read of its own.
    expect(fixture.diffCalls).toHaveLength(0);
    expect(result.result).toBe('pass');
  });

  it('adds the report to an empty scope when the request has none, and to its own scope when it has one', async () => {
    const fixture = makeFixture({ answer: judged(['pins the base behaviour']) });
    const withoutScope = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review' });
    const withScope = await runReview(fixture, {
      ...BASE_REQUEST,
      kind: 'code-review',
      reservedScope: SCOPE,
    });
    expect(withoutScope.prompt).toContain('Passes without the change:\n- pins the base behaviour\n');
    // An empty scope renders no reserved-parts section; only the report is added.
    expect(withoutScope.prompt.split('Passes without the change:')).toHaveLength(2);
    expect(withScope.prompt).toContain('Reserved for other units');
    expect(withScope.prompt).toContain('Passes without the change:');
  });

  it('reports no changed test when the judged list is empty and the diff adds no quoted title', async () => {
    const fixture = makeFixture({ answer: judged([]) });
    const { prompt, result } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    expect(prompt).toContain('No changed test was seen to pass without the change.');
    expect(prompt).not.toContain('Passes without the change:');
    expect(result.result).toBe('pass');
  });

  it('passes a not-judged reason of the location through, and a word outside the fixed list reads as unknown', async () => {
    const fixture = makeFixture({ answer: async () => '{"state":"not-judged","reason":"unreadable"}' });
    const { prompt } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    expect(prompt).toContain('could not be judged: unreadable.');
    const odd = makeFixture({
      answer: async () => '{"state":"not-judged","reason":"runner exploded spectacularly"}',
    });
    const oddPrompt = (await runReview(odd, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE })).prompt;
    expect(oddPrompt).toContain('could not be judged: unknown.');
    expect(oddPrompt).not.toContain('runner exploded');
  });

  it('adds nothing when the answer is nothing-to-run', async () => {
    const fixture = makeFixture({ answer: async () => '{"state":"nothing-to-run"}' });
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE };
    const { prompt, result } = await runReview(fixture, request);
    expect(fixture.diffCalls).toEqual([['base-sha', request.candidateHeadSha]]);
    expect(prompt).toBe(await runTransportDirectly(makeFixture(), request));
    expect(result.result).toBe('pass');
  });

  describe('hostile input (every refusal is the typed not-judged result; none is a named error, and the review runs)', () => {
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE };

    it('refuses a title list over five hundred entries from its length alone, before any title is looked at', async () => {
      // Every title is a valid short string, so only the length of the list can refuse.
      const fixture = makeFixture({ answer: judged(Array.from({ length: 501 }, (_unused, index) => `title ${index}`)) });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(prompt).not.toContain('Passes without the change:');
      expect(result.result).toBe('pass');
    });

    it('refuses a diff over the mutation limit through the diff partition, as not judged with diff-unreadable', async () => {
      // The report's own read returns the over-limit diff; the transport's later read still embeds a normal one.
      const fixture = makeFixture({
        answer: judged(['pins the base behaviour']),
        readDiff: readDiffAnsweringFirst(async () => 'x'.repeat(MUTATION_DIFF_MAX_LENGTH + 1)),
      });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: diff-unreadable.');
      expect(prompt).not.toContain('Passes without the change:');
      expect(result.result).toBe('pass');
    });

    it('refuses a diff that cannot be read or split as not judged with diff-unreadable', async () => {
      for (const first of [async () => null, async () => 'not a diff at all\n']) {
        const fixture = makeFixture({ answer: judged(['pins the base behaviour']), readDiff: readDiffAnsweringFirst(first) });
        const { prompt, result } = await runReview(fixture, request);
        expect(prompt).toContain('could not be judged: diff-unreadable.');
        expect(result.result).toBe('pass');
      }
    });

    it('refuses a text answer that does not parse as this shape, with the typed not-judged result', async () => {
      for (const answer of [async () => 'not an object', async () => '', async () => 7]) {
        const fixture = makeFixture({ answer });
        const { prompt, result } = await runReview(fixture, request);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(result.result).toBe('pass');
      }
    });

    it('refuses a missing field, a null and a wrong type with the typed not-judged result', async () => {
      for (const answer of [
        async () => '{"state":"judged"}',
        async () => '{"state":"not-judged"}',
        async () => 'null',
        async () => '{"state":"judged","passing":"no array"}',
        async () => '{"passing":["pins the base behaviour"]}',
        async () => '{"state":"judged","passing":[7]}',
        async () => '{"state":"judged","passing":[],"reason":"unreadable"}',
        async () => '{"state":"nothing-to-run","passing":[]}',
      ]) {
        const fixture = makeFixture({ answer });
        const { prompt, result } = await runReview(fixture, request);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(prompt).not.toContain('Passes without the change:');
        expect(result.result).toBe('pass');
      }
    });

    it('refuses an unknown key of the answer with the typed not-judged result', async () => {
      const fixture = makeFixture({ answer: async () => '{"state":"judged","passing":[],"extra":"x"}' });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(result.result).toBe('pass');
    });

    it('refuses a reserved key of the answer with the typed not-judged result', async () => {
      // The serialized answer carries the reserved name as an own key, exactly as a hostile file would.
      const fixture = makeFixture({
        answer: async () => '{"state":"judged","passing":[],"__proto__":{"polluted":true}}',
      });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(result.result).toBe('pass');
    });

    it('refuses an array-like where the array is declared with the typed not-judged result', async () => {
      const arrayLike = { length: 2, 0: 'pins the base behaviour', 1: 'follows the added rule' };
      const fixture = makeFixture({ answer: async () => JSON.stringify({ state: 'judged', passing: arrayLike }) });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(result.result).toBe('pass');
    });

    it('refuses a padded answer over the byte cap before JSON.parse sees it', async () => {
      // A valid answer padded past the cap: its parse would succeed, so only
      // the cap before the parse can turn it into the not-judged report.
      const padded = ' '.repeat(MAX_TESTS_ON_BASE_ANSWER_BYTES) + '{"state":"judged","passing":[]}';
      const fixture = makeFixture({ answer: async () => padded });
      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        const { prompt, result } = await runReview(fixture, request);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(prompt).not.toContain('No changed test was seen to pass without the change.');
        expect(parseSpy.mock.calls.some(([text]) => text === padded)).toBe(false);
        expect(result.result).toBe('pass');
      } finally {
        parseSpy.mockRestore();
      }
    });

    it('counts the bytes of the answer and not its characters', async () => {
      // The euro sign is three UTF-8 bytes in one character, so this text is
      // under the cap in characters and over it in bytes.
      const wide = `{"state":"judged","passing":["${'\u20AC'.repeat(Math.floor(MAX_TESTS_ON_BASE_ANSWER_BYTES / 3) + 1)}"]}`;
      expect(wide.length).toBeLessThan(MAX_TESTS_ON_BASE_ANSWER_BYTES);
      const fixture = makeFixture({ answer: async () => wide });
      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        const { prompt, result } = await runReview(fixture, request);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(parseSpy.mock.calls.some(([text]) => text === wide)).toBe(false);
        expect(result.result).toBe('pass');
      } finally {
        parseSpy.mockRestore();
      }
    });

    it('still judges an answer that carries the most titles the schema allows', async () => {
      // The byte cap is derived from the schema's bounds, so the largest
      // answer the schema accepts is judged and not refused for its length.
      const titles = Array.from({ length: 500 }, (_unused, index) => `title ${index}`.padEnd(2048, 'x'));
      const answer = JSON.stringify({ state: 'judged', passing: titles });
      expect(Buffer.byteLength(answer, 'utf8')).toBeLessThan(MAX_TESTS_ON_BASE_ANSWER_BYTES);
      const fixture = makeFixture({ answer: async () => answer });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('No changed test was seen to pass without the change.');
      expect(prompt).not.toContain('could not be judged:');
      expect(result.result).toBe('pass');
    });
  });

  it('caps the report at twenty titles, each cut at two hundred characters', async () => {
    const titles = ['L'.repeat(250), ...Array.from({ length: 24 }, (_unused, index) => `title ${index}`)];
    const diff = [
      'diff --git a/src/rule.ts b/src/rule.ts',
      '--- a/src/rule.ts',
      '+++ b/src/rule.ts',
      '-old',
      '+new',
      'diff --git a/src/rule.test.ts b/src/rule.test.ts',
      '--- a/src/rule.test.ts',
      '+++ b/src/rule.test.ts',
      ...titles.map((title) => `+  it('${title}', () => {});`),
    ].join('\n');
    const fixture = makeFixture({ answer: judged(titles), readDiff: async () => diff });
    const { prompt, result } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    const report = prompt.split('Passes without the change:\n')[1]?.split(`\n<<<END UNTRUSTED nonce=${NONCE}>>>`)[0] ?? '';
    const lines = report.split('\n').filter((line) => line.startsWith('- '));
    expect(lines).toEqual(['- ' + 'L'.repeat(200), ...Array.from({ length: 19 }, (_unused, index) => `- title ${index}`)]);
    expect(result.result).toBe('pass');
  });
});
