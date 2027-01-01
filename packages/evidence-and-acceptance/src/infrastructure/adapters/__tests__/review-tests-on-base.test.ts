/**
 * The router tells a change review which changed tests pass without the
 * change: the location's optional answer, decoded once and bounded, filtered
 * against the titles the change itself added in one read of the diff. Every
 * refusal is the typed not-judged result and the review always runs; a
 * location without the method changes no prompt and reads no extra diff.
 */
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import { MUTATION_DIFF_MAX_LENGTH } from '../../../domain/mutation-proof.js';
import { NAMED_BREAKS_RULE, TESTS_ON_BASE_REASONS, TESTS_ON_BASE_RULE } from '../../../domain/review-reserved-scope.js';
import type { IndependentReviewTransportResult } from '../IndependentReviewAdapter.adapter.js';
import {
  createOcmReviewTransport,
  ReviewTransportError,
  type OcmReviewTransportSpawn,
} from '../OcmReviewTransport.adapter.js';
import {
  createReviewTransportRouter,
  NAMED_BREAKS_TIMEOUT_MS,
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

/** A diff whose test part adds no quoted title, so no passing title can match it. */
const DIFF_WITHOUT_QUOTED_TITLES = [
  'diff --git a/src/rule.ts b/src/rule.ts',
  '--- a/src/rule.ts',
  '+++ b/src/rule.ts',
  '-old',
  '+new',
  'diff --git a/src/rule.test.ts b/src/rule.test.ts',
  '--- a/src/rule.test.ts',
  '+++ b/src/rule.test.ts',
  '-  expect(1).toBe(1);',
  '+  expect(2).toBe(2);',
].join('\n');

/** A diff that changes no test file at all. */
const DIFF_WITHOUT_TEST_FILE = [
  'diff --git a/src/rule.ts b/src/rule.ts',
  '--- a/src/rule.ts',
  '+++ b/src/rule.ts',
  '-old',
  '+new',
].join('\n');

const PASS_FIXTURE =
  '{"type":"step_start","part":{"type":"step-start"}}\n' +
  '{"type":"text","part":{"type":"text","text":"```json\\n{\\"verdict\\":\\"PASS\\",\\"findings\\":[]}\\n```\\n"}}\n' +
  '{"type":"step_finish"}';

const NONCE = 'a'.repeat(32);

interface FixtureOptions {
  /** The location's answer; absent models a location without the method. */
  readonly answer?: (headSha: string) => Promise<unknown>;
  /** The location's named-breaks answer; absent models a location without the method. */
  readonly namedBreaks?: (headSha: string) => Promise<unknown>;
  /** The diff read; absent returns `DIFF`. */
  readonly readDiff?: (fromSha: string, toSha: string) => Promise<string | null>;
  /** The head of the worktree; absent is the candidate head of `BASE_REQUEST`. */
  readonly head?: string;
  /** Whether the workspace is based on the recorded base; absent models a location without the check. */
  readonly verifyBase?: (baseCommit: string, headSha: string) => Promise<boolean | null>;
  /** Re-prepares the workspace after a mismatch; absent models a location without it. */
  readonly reprepare?: (headSha: string) => Promise<string | null>;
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
    readHead: async () => options.head ?? BASE_REQUEST.candidateHeadSha,
    readStatus: async () => '',
    readDiff: async (fromSha, toSha) => {
      diffCalls.push([fromSha, toSha] as const);
      return readDiff(fromSha, toSha);
    },
    ...(options.answer !== undefined ? { testsPassingOnBase: options.answer } : {}),
    ...(options.namedBreaks !== undefined ? { namedBreaksOnHead: options.namedBreaks } : {}),
    ...(options.verifyBase !== undefined ? { verifyBase: options.verifyBase } : {}),
    ...(options.reprepare !== undefined ? { reprepare: options.reprepare } : {}),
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
  ({ state: 'judged', passing });

/** The named-breaks prompt section, rule and fenced report together. */
const fencedNamedBreaks = (text: string): string =>
  `${NAMED_BREAKS_RULE}\n<<<UNTRUSTED nonce=${NONCE} label="named breaks">>>\n${text}\n<<<END UNTRUSTED nonce=${NONCE}>>>`;

/** The module of the real location method; the package that owns it is no dependency of this one. */
const PRODUCER_URL = new URL(
  '../../../../../work-execution/src/infrastructure/adapters/BaseTestRun.helper.ts',
  import.meta.url,
);

/** The module that holds the result words the location method passes on. */
const RESULT_WORDS_URL = new URL('./HostTestProof.helper.ts', PRODUCER_URL);

interface CommandAnswer {
  readonly exitCode: number;
  readonly signal: null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Producer {
  createBaseTestReader(options: {
    readonly executor: { run(argv: readonly string[]): Promise<CommandAnswer> };
    readonly worktreePath: string;
    readonly baseCommit: string;
    readonly gitHardening: readonly string[];
    readonly gateSlot: { readonly path: string; readonly slots: number };
  }): (headSha: string) => Promise<unknown>;
}

// The source of the codec that the real method uses, so that no built package has to exist.
vi.mock('@fleet/shared', async () => import(new URL('../../../../../shared/src/index.ts', import.meta.url).href));

/** The real location method; its host prints the given texts, one for each command, and then fails. */
async function realAnswer(...stdout: readonly string[]): Promise<(headSha: string) => Promise<unknown>> {
  return realAnswerRecording([], ...stdout);
}

/**
 * The same method, with every argv it passed to the executor recorded in
 * `executed`, so that the commands it really ran are visible.
 */
async function realAnswerRecording(
  executed: string[][],
  ...stdout: readonly string[]
): Promise<(headSha: string) => Promise<unknown>> {
  const { createBaseTestReader } = (await import(PRODUCER_URL.href)) as Producer;
  let calls = 0;
  return createBaseTestReader({
    executor: {
      run: async (argv: readonly string[]) => {
        executed.push([...argv]);
        const text = stdout[calls];
        calls += 1;
        return { exitCode: text === undefined ? 255 : 0, signal: null, stdout: text ?? '', stderr: '' };
      },
    },
    worktreePath: '/srv/fleet/worktrees/att-1',
    baseCommit: 'b'.repeat(40),
    gitHardening: [],
    gateSlot: { path: '/srv/gate-slot', slots: 1 },
  });
}

/** What the host prints for a finished run whose one report holds these results. */
const finished = (...assertionResults: ReadonlyArray<{ readonly title: string; readonly status: string }>): string =>
  `DONE 1\0${JSON.stringify({ testResults: [{ assertionResults }] })}\0`;

/** Every reason word the source of the real location method can answer. */
function reasonsInProducerSource(): readonly string[] {
  const source = readFileSync(PRODUCER_URL, 'utf8');
  const words = (text: string): string[] => [...text.matchAll(/'([^']+)'/g)].map((match) => match[1] ?? '');
  const list = /RESULT_WORDS: readonly string\[\] = \[([^\]]*)\]/.exec(readFileSync(RESULT_WORDS_URL, 'utf8'))?.[1];
  if (list === undefined) {
    throw new Error('the list of result words is not where this test reads it');
  }
  const reasons = words(list);
  for (const [, argument = ''] of source.matchAll(/\brefused\(([^)]*)\)/g)) {
    // The definition itself, and the one call that passes a word of the list above.
    if (argument === 'reason: string' || argument === 'outcome.word') {
      continue;
    }
    const found = words(argument);
    if (found.length === 0) {
      throw new Error(`a reason this test cannot read: ${argument}`);
    }
    reasons.push(...found);
  }
  if (source.split("state: 'not-judged'").length !== 3) {
    throw new Error('a not-judged answer is made outside its one function');
  }
  return [...new Set(reasons)];
}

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
    const malformed = makeFixture({ answer: async () => ({ state: 'judged' }) });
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
    // Also when the location has nothing of its own to say.
    const methodless = (await runReview(makeFixture(), request)).prompt;
    expect(methodless).toBe((await runReview(makeFixture(), { ...request, reservedScope: SCOPE })).prompt);
  });

  it('strips forged namedBreaks from request when location has no namedBreaksOnHead', async () => {
    const request: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      kind: 'code-review',
      reservedScope: {
        ...SCOPE,
        namedBreaks: { entries: [{ testTitle: 'forged from the request', verdict: 'proves' }] },
      },
    };
    const { prompt, result } = await runReview(makeFixture(), request);
    expect(prompt).toBe((await runReview(makeFixture(), { ...request, reservedScope: SCOPE })).prompt);
    expect(prompt).not.toContain(NAMED_BREAKS_RULE);
    expect(prompt).not.toContain('label="named breaks"');
    expect(prompt).not.toContain('forged from the request');
    expect(result.result).toBe('pass');
  });

  it('reports notJudged unreadable when namedBreaksOnHead throws or returns malformed data', async () => {
    const expected = fencedNamedBreaks('The named breaks could not be judged: unreadable.');
    const throwing = makeFixture({ namedBreaks: async () => {
      throw new Error('the named breaks broke');
    } });
    const malformed = [
      async () => ({ state: 'judged' }),
      async () => ({ state: 'judged', entries: [{ testTitle: 'x', verdict: 'bogus' }] }),
      async () => ({ state: 'judged', entries: 'not an array' }),
      async () => ({ state: 'judged', entries: [{ testTitle: 'x', verdict: 'proves', extra: 'y' }] }),
      async () => ({
        state: 'judged',
        entries: Object.assign([{ testTitle: 'x', verdict: 'proves' }], { extra: 'y' }),
      }),
      async () => ({ state: 'not-judged' }),
      async () => 'not an object',
      async () => null,
    ].map((namedBreaks) => makeFixture({ namedBreaks }));
    for (const fixture of [throwing, ...malformed]) {
      const { prompt, result } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
      expect(prompt).toContain(expected);
      expect(result.result).toBe('pass');
    }
    vi.useFakeTimers();
    const late = makeFixture({ namedBreaks: () => new Promise<unknown>(() => undefined) });
    const review = runReview(late, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    await vi.advanceTimersByTimeAsync(NAMED_BREAKS_TIMEOUT_MS);
    const { prompt, result } = await review;
    expect(prompt).toContain(expected);
    expect(result.result).toBe('pass');
  });

  it('passes judged namedBreaks to code-review transport and skips brief-check', async () => {
    const calls: string[] = [];
    const answering = makeFixture({
      namedBreaks: (headSha) => {
        calls.push(headSha);
        return Promise.resolve({
          state: 'judged',
          entries: [
            { testTitle: 'pins the added rule', verdict: 'proves' },
            { testTitle: 'keeps the old guard', verdict: 'vacuous', detail: 'still passes with the break' },
            { testTitle: 'checks the fallback', verdict: 'inconclusive' },
          ],
        });
      },
    });
    const fenced = fencedNamedBreaks(
      'Named break results:\n' +
      '- proves: pins the added rule\n' +
      '- vacuous: keeps the old guard — still passes with the break\n' +
      '- inconclusive: checks the fallback',
    );
    for (const kind of ['code-review', 'pre-merge'] as const) {
      const { prompt, result } = await runReview(answering, { ...BASE_REQUEST, kind, reservedScope: SCOPE });
      expect(prompt).toContain(fenced);
      expect(result.result).toBe('pass');
    }
    expect(calls).toEqual([BASE_REQUEST.candidateHeadSha, BASE_REQUEST.candidateHeadSha]);

    const nothingToRun = makeFixture({ namedBreaks: async () => ({ state: 'nothing-to-run' }) });
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE };
    const none = await runReview(nothingToRun, request);
    expect(none.prompt).toBe(await runTransportDirectly(makeFixture(), request));
    expect(none.prompt).not.toContain(NAMED_BREAKS_RULE);
    expect(none.result.result).toBe('pass');

    const briefCalls: string[] = [];
    const briefCheck = makeFixture({
      namedBreaks: (headSha) => {
        briefCalls.push(headSha);
        return Promise.resolve({ state: 'judged', entries: [{ testTitle: 'x', verdict: 'proves' }] });
      },
    });
    const briefRequest: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'brief-check', briefText: 'Do it.' };
    const brief = await runReview(briefCheck, briefRequest);
    expect(briefCalls).toEqual([]);
    expect(brief.prompt).not.toContain(NAMED_BREAKS_RULE);
    expect(brief.result.result).toBe('pass');
  });

  it('lists at most twenty named breaks, vacuous ones first, and says how many were left out', async () => {
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE };
    const proving = Array.from({ length: 21 }, (_unused, index) => ({ testTitle: `proof ${index}`, verdict: 'proves' }));
    const vacuous = [{ testTitle: 'late one', verdict: 'vacuous' }, { testTitle: 'late two', verdict: 'vacuous' }];
    const promptFor = async (entries: readonly unknown[]): Promise<string> =>
      (await runReview(makeFixture({ namedBreaks: async () => ({ state: 'judged', entries }) }), request)).prompt;
    const lines = (count: number): string[] => proving.slice(0, count).map((entry) => `- proves: ${entry.testTitle}`);

    expect(await promptFor([...proving, ...vacuous])).toContain(fencedNamedBreaks([
      'Named break results:',
      '- vacuous: late one',
      '- vacuous: late two',
      ...lines(18),
      'Results left out of this list: 3. Every `vacuous` result is listed before any other.',
    ].join('\n')));
    // Exactly twenty fit: the order of the answer stays and nothing is said to be missing.
    expect(await promptFor([...proving.slice(0, 19), vacuous[0]])).toContain(
      fencedNamedBreaks(['Named break results:', ...lines(19), '- vacuous: late one'].join('\n')),
    );
  });

  it('cuts a reported title and detail at two hundred characters, never inside a surrogate pair', async () => {
    const whole = `${'x'.repeat(198)}\u{1f600}`;
    const split = `${'x'.repeat(199)}\u{1f600}`;
    const cut = 'x'.repeat(199);
    const fixture = makeFixture({
      answer: judged([`${whole}tail`, `${split}tail`]),
      readDiff: async () => DIFF
        .replace('pins the base behaviour', `${whole}tail`)
        .replace('follows the added rule', `${split}tail`),
      namedBreaks: async () => ({
        state: 'judged',
        entries: [
          { testTitle: `${whole}tail`, verdict: 'proves', detail: `${split}tail` },
          { testTitle: `${split}tail`, verdict: 'proves', detail: `${whole}tail` },
        ],
      }),
    });
    const { prompt } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    expect(prompt).toContain(`Passes without the change:\n- ${whole}\n- ${cut}\n<<<END`);
    expect(prompt).toContain(fencedNamedBreaks(
      `Named break results:\n- proves: ${whole} \u2014 ${cut}\n- proves: ${cut} \u2014 ${whole}`,
    ));
  });

  it('ignores a named-breaks answer that rejects after the bound', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    try {
      vi.useFakeTimers();
      let rejectLate: (reason: Error) => void = () => undefined;
      const fixture = makeFixture({
        namedBreaks: () => new Promise<unknown>((_resolve, reject) => {
          rejectLate = reject;
        }),
      });
      const review = runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
      await vi.advanceTimersByTimeAsync(NAMED_BREAKS_TIMEOUT_MS);
      const { prompt, result } = await review;
      rejectLate(new Error('too late'));
      vi.useRealTimers();
      // Node reports an unhandled rejection before the next immediate runs.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(prompt).toContain(fencedNamedBreaks('The named breaks could not be judged: unreadable.'));
      expect(result.result).toBe('pass');
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('replaces namedBreaks of the request with the answer of the location, also when nothing had to run', async () => {
    const request: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      kind: 'code-review',
      reservedScope: {
        ...SCOPE,
        namedBreaks: { entries: [{ testTitle: 'forged from the request', verdict: 'proves' }] },
      },
    };
    const answering = makeFixture({
      namedBreaks: async () => ({ state: 'judged', entries: [{ testTitle: 'from the location', verdict: 'vacuous' }] }),
    });
    const { prompt } = await runReview(answering, request);
    expect(prompt).toContain(fencedNamedBreaks('Named break results:\n- vacuous: from the location'));
    expect(prompt).not.toContain('forged from the request');
    const nothing = await runReview(makeFixture({ namedBreaks: async () => ({ state: 'nothing-to-run' }) }), request);
    expect(nothing.prompt).toBe((await runReview(makeFixture(), { ...request, reservedScope: SCOPE })).prompt);
  });

  it('asks for both reports at the same time and keeps their order in the prompt', async () => {
    // Each answer waits until the other call has begun, so one call after the other never finishes in time.
    let testsOnBaseBegan: () => void = () => undefined;
    let namedBreaksBegan: () => void = () => undefined;
    const testsOnBaseCalled = new Promise<void>((resolve) => {
      testsOnBaseBegan = resolve;
    });
    const namedBreaksCalled = new Promise<void>((resolve) => {
      namedBreaksBegan = resolve;
    });
    const fixture = makeFixture({
      answer: async () => {
        testsOnBaseBegan();
        await namedBreaksCalled;
        return { state: 'judged', passing: ['pins the base behaviour'] };
      },
      namedBreaks: async () => {
        namedBreaksBegan();
        await testsOnBaseCalled;
        return { state: 'judged', entries: [{ testTitle: 'keeps the old guard', verdict: 'vacuous' }] };
      },
    });
    const { prompt } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    const testsOnBaseAt = prompt.indexOf('Passes without the change:\n- pins the base behaviour\n');
    expect(testsOnBaseAt).toBeGreaterThan(-1);
    expect(prompt.indexOf(fencedNamedBreaks('Named break results:\n- vacuous: keeps the old guard')))
      .toBeGreaterThan(testsOnBaseAt);
  });

  it('resolves the review base before reading the tests-on-base diff and uses the reprepared base', async () => {
    // The workspace is not based on the recorded base; the re-prepared one is.
    const fixture = makeFixture({
      answer: judged(['pins the base behaviour']),
      verifyBase: async (baseCommit) => baseCommit === 'reprepared-sha',
      reprepare: async () => 'reprepared-sha',
    });
    const { prompt, result } = await runReview(fixture, {
      ...BASE_REQUEST,
      kind: 'code-review',
      reservedScope: SCOPE,
    });
    // The report's own read and the transport's own read both use the re-prepared base.
    expect(fixture.diffCalls).toEqual([
      ['reprepared-sha', BASE_REQUEST.candidateHeadSha],
      ['reprepared-sha', BASE_REQUEST.candidateHeadSha],
    ]);
    expect(prompt).toContain('Passes without the change:\n- pins the base behaviour\n');
    expect(result.result).toBe('pass');
  });

  it('skips the tests-on-base report without reading a diff when the review base resolves to null', async () => {
    const request: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      kind: 'code-review',
      reservedScope: { ...SCOPE, testsOnBase: { passing: ['forged from the request'] } },
    };
    // The workspace base does not verify and cannot be re-prepared: the review base is null.
    const refused = makeFixture({
      answer: judged(['pins the base behaviour']),
      verifyBase: async () => false,
    });
    const thrown = await runReview(refused, request).then(
      () => null,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(ReviewTransportError);
    expect((thrown as ReviewTransportError).code).toBe('review-base-mismatch');
    // No diff was read at all: the report never ran.
    expect(refused.diffCalls).toEqual([]);

    // A workspace whose second check passes lets the review run; the report
    // says the tests could not be judged rather than being silently skipped.
    let checks = 0;
    const checked = makeFixture({
      answer: judged(['pins the base behaviour']),
      verifyBase: async () => {
        checks += 1;
        return checks > 1;
      },
    });
    const { prompt, result } = await runReview(checked, request);
    // One read: the transport's own. The report never adds one.
    expect(checked.diffCalls).toEqual([['base-sha', request.candidateHeadSha]]);
    expect(prompt).toContain(TESTS_ON_BASE_RULE);
    expect(prompt).toContain('could not be judged: unreadable.');
    expect(prompt).not.toContain('Passes without the change:');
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
    // The diff adds no quoted title, so no passing title can be one the change added.
    for (const answer of [judged([]), judged(['pins the base behaviour'])]) {
      const fixture = makeFixture({ answer, readDiff: async () => DIFF_WITHOUT_QUOTED_TITLES });
      const { prompt, result } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
      expect(prompt).toContain('No changed test was seen to pass without the change.');
      expect(prompt).not.toContain('Passes without the change:');
      expect(result.result).toBe('pass');
    }
  });

  it('passes a not-judged reason of the location through, and a word outside the fixed list reads as unknown', async () => {
    const fixture = makeFixture({ answer: async () => ({ state: 'not-judged', reason: 'unreadable' }) });
    const { prompt } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    expect(prompt).toContain('could not be judged: unreadable.');
    const odd = makeFixture({
      answer: async () => ({ state: 'not-judged', reason: 'runner exploded spectacularly' }),
    });
    const oddPrompt = (await runReview(odd, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE })).prompt;
    expect(oddPrompt).toContain('could not be judged: unknown.');
    expect(oddPrompt).not.toContain('runner exploded');
  });

  it('adds nothing when the answer is nothing-to-run', async () => {
    const fixture = makeFixture({ answer: async () => ({ state: 'nothing-to-run' }) });
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE };
    const { prompt, result } = await runReview(fixture, request);
    expect(fixture.diffCalls).toEqual([['base-sha', request.candidateHeadSha]]);
    expect(prompt).toBe(await runTransportDirectly(makeFixture(), request));
    expect(result.result).toBe('pass');
  });

  it('finds an added title whose quotes are escaped or of another kind', async () => {
    const titles = ["keeps the caller's order", 'says "no" once', 'takes a `mark` in a title'];
    const diff = DIFF.replace(
      "+  it('follows the added rule', () => {});",
      [
        String.raw`+  it('keeps the caller\'s order', () => {});`,
        `+  it('says "no" once', () => {}); // it's fine`,
        "+  it('a', f); it(`takes a \\`mark\\` in a title`, () => {});",
      ].join('\n'),
    );
    const fixture = makeFixture({ answer: judged(titles), readDiff: async () => diff });
    const { prompt } = await runReview(fixture, { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE });
    expect(prompt).toContain(`Passes without the change:\n${titles.map((title) => `- ${title}`).join('\n')}\n<<<END`);
  });

  describe('with the real location method', () => {
    const head = 'a'.repeat(40);
    const request: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      candidateHeadSha: head,
      kind: 'code-review',
      reservedScope: SCOPE,
    };
    const promptFor = async (answer: (headSha: string) => Promise<unknown>, headSha = head): Promise<string> =>
      (await runReview(makeFixture({ answer, head: headSha }), { ...request, candidateHeadSha: headSha })).prompt;

    it('names the titles of a finished run that the change added', async () => {
      const answer = await realAnswer(
        finished(
          { title: 'pins the base behaviour', status: 'passed' },
          { title: 'follows the added rule', status: 'failed' },
          { title: 'never added by this change', status: 'passed' },
        ),
      );
      expect(await promptFor(answer)).toContain('Passes without the change:\n- pins the base behaviour\n<<<END');
    });

    it('says that no changed test was seen to pass when every one failed', async () => {
      const prompt = await promptFor(await realAnswer(finished({ title: 'follows the added rule', status: 'failed' })));
      expect(prompt).toContain('No changed test was seen to pass without the change.');
      expect(prompt).not.toContain('could not be judged:');
    });

    it('adds nothing when no test file changed', async () => {
      const executed: string[][] = [];
      const answer = await realAnswerRecording(executed, 'NONE\n', 'src/rule.ts\0');
      const fixture = makeFixture({ answer, head, readDiff: async () => DIFF_WITHOUT_TEST_FILE });
      const { prompt, result } = await runReview(fixture, request);
      // The real reader ran: it read the recorded job and listed the changed
      // files, and started nothing, because no changed file was a test.
      expect(executed.map((argv) => argv[3])).toEqual(['fleet-base-tests-read', 'fleet-base-tests-names']);
      // One read: the transport's own. The report never adds one.
      expect(fixture.diffCalls).toEqual([['base-sha', head]]);
      expect(prompt).toBe(
        await runTransportDirectly(makeFixture({ head, readDiff: async () => DIFF_WITHOUT_TEST_FILE }), request),
      );
      expect(result.result).toBe('pass');
    });

    it('prints every reason the location answers as its own word', async () => {
      const cases: ReadonlyArray<readonly [string, readonly string[], string?]> = [
        ['running', ['NONE\n', 'src/rule.test.ts\0', 'STARTED\n']],
        ['running', ['AGE 5\n']],
        ['lost', ['AGE 99999\n']],
        ['no-slot', ['WORD no-slot\n']],
        ['timeout', ['WORD timeout\n']],
        ['setup-failed', ['WORD setup-failed\n']],
        ['install-failed', ['WORD install-failed\n']],
        ['build-failed', ['WORD build-failed\n']],
        ['no-tests-ran', [finished()]],
        ['report-unreadable', ['DONE 1\0no report\0']],
        ['files-unsupported', ['NONE\n', '/absolute.test.ts\0']],
        ['host-unanswered', []],
        ['commits-unsupported', [], 'no-full-sha'],
      ];
      for (const [reason, stdout, headSha] of cases) {
        const prompt = await promptFor(await realAnswer(...stdout), headSha);
        expect(prompt).toContain(`could not be judged: ${reason}.`);
        expect(prompt).not.toContain('No changed test was seen to pass');
      }
      expect(new Set(cases.map(([reason]) => reason))).toEqual(new Set(reasonsInProducerSource()));
    });

    it('lists exactly the reasons in the source of the location, and the two of the review itself', () => {
      expect([...TESTS_ON_BASE_REASONS].sort()).toEqual(
        [...reasonsInProducerSource(), 'unreadable', 'diff-unreadable'].sort(),
      );
    });
  });

  describe('hostile input (every refusal is the typed not-judged result; none is a named error, and the review runs)', () => {
    const request: RunIndependentReviewRequest = { ...BASE_REQUEST, kind: 'code-review', reservedScope: SCOPE };

    it('refuses a title list over five hundred entries from its length alone, before any title is looked at', async () => {
      // Every title is a valid short string, so only the length of the list can refuse.
      const titles = Array.from({ length: 501 }, (_unused, index) => `title ${index}`);
      const fixture = makeFixture({ answer: judged(titles) });
      const reads = vi.spyOn(Object, 'getOwnPropertyDescriptor');
      const keyReads = vi.spyOn(Reflect, 'ownKeys');
      try {
        const { prompt, result } = await runReview(fixture, request);
        expect(reads.mock.calls.filter(([target, key]) => target === titles && key !== 'length')).toEqual([]);
        expect(keyReads.mock.calls.filter(([target]) => target === titles)).toEqual([]);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(prompt).not.toContain('Passes without the change:');
        expect(result.result).toBe('pass');
      } finally {
        reads.mockRestore();
        keyReads.mockRestore();
      }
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

    it('refuses an answer that is no object, a serialised one included, with the typed not-judged result', async () => {
      for (const answer of [
        async () => 'not an object',
        async () => JSON.stringify({ state: 'judged', passing: ['pins the base behaviour'] }),
        async () => ['judged'],
        async () => 7,
        async () => undefined,
      ]) {
        const fixture = makeFixture({ answer });
        const { prompt, result } = await runReview(fixture, request);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(result.result).toBe('pass');
      }
    });

    it('refuses a missing field, a null, a wrong type and an overlong reason with the typed not-judged result', async () => {
      for (const answer of [
        async () => ({ state: 'judged' }),
        async () => ({ state: 'not-judged' }),
        async () => null,
        async () => ({ state: 'judged', passing: 'no array' }),
        async () => ({ passing: ['pins the base behaviour'] }),
        async () => ({ state: 'judged', passing: [7] }),
        async () => ({ state: 'done', passing: [] }),
        async () => ({ state: 'not-judged', reason: 'x'.repeat(65) }),
        async () => ({ state: 'judged', passing: [], reason: 'unreadable' }),
        async () => ({ state: 'nothing-to-run', passing: [] }),
      ]) {
        const fixture = makeFixture({ answer });
        const { prompt, result } = await runReview(fixture, request);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(prompt).not.toContain('Passes without the change:');
        expect(result.result).toBe('pass');
      }
    });

    it('refuses an unknown key of the answer with the typed not-judged result', async () => {
      const fixture = makeFixture({ answer: async () => ({ state: 'judged', passing: [], extra: 'x' }) });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(result.result).toBe('pass');
    });

    it.each(['__proto__', 'constructor', 'prototype'])('refuses the reserved key %s of the answer with the typed not-judged result', async (key) => {
      // A computed key is an own field also for `__proto__`.
      const fixture = makeFixture({ answer: async () => ({ state: 'judged', passing: [], [key]: { polluted: true } }) });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(result.result).toBe('pass');
    });

    it.each(['__proto__', 'constructor', 'prototype'])('reports a title %s as plain text', async (title) => {
      const diff = DIFF.replace('follows the added rule', title);
      const fixture = makeFixture({ answer: judged([title]), readDiff: async () => diff });
      const { prompt } = await runReview(fixture, request);
      expect(prompt).toContain(`Passes without the change:\n- ${title}\n<<<END UNTRUSTED`);
    });

    it('refuses a proxy and a field behind an accessor, and runs neither a trap nor the accessor', async () => {
      let runs = 0;
      const count = (): undefined => {
        runs += 1;
        return undefined;
      };
      const traps: ProxyHandler<object> = {
        get: count,
        getOwnPropertyDescriptor: count,
        getPrototypeOf: () => {
          count();
          return null;
        },
      };
      const guarded = Object.defineProperty({ state: 'judged' }, 'passing', { enumerable: true, get: count });
      const answers = [
        guarded,
        { state: 'judged', passing: new Proxy(['pins the base behaviour'], traps) },
        // A promise reads `then` of what it resolves to, so a whole proxied answer has no `get` trap here.
        new Proxy({ state: 'judged', passing: [] }, { ...traps, get: undefined }),
      ];
      for (const answer of answers) {
        const { prompt, result } = await runReview(makeFixture({ answer: async () => answer }), request);
        expect(prompt).toContain('could not be judged: unreadable.');
        expect(result.result).toBe('pass');
      }
      expect(runs).toBe(0);
    });

    it('refuses an array-like where the array is declared with the typed not-judged result', async () => {
      const arrayLike = { length: 2, 0: 'pins the base behaviour', 1: 'follows the added rule' };
      const fixture = makeFixture({ answer: async () => ({ state: 'judged', passing: arrayLike }) });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain('could not be judged: unreadable.');
      expect(result.result).toBe('pass');
    });

    it('still judges an answer that carries the most and the longest titles the location can answer', async () => {
      const titles = Array.from({ length: 500 }, (_unused, index) => `title ${index} `.padEnd(16_384, 'x'));
      const diff = DIFF.replace('follows the added rule', titles[499] ?? '');
      const fixture = makeFixture({ answer: judged(titles), readDiff: readDiffAnsweringFirst(async () => diff) });
      const { prompt, result } = await runReview(fixture, request);
      expect(prompt).toContain(`Passes without the change:\n- ${(titles[499] ?? '').slice(0, 200)}\n<<<END UNTRUSTED`);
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
