// Lane CO17: AuthorBriefUseCase tests.
import { describe, expect, it } from 'vitest';

import type { AuthorBriefRequest, AuthorBriefResult } from '../../ports/in/AuthorBriefPort.in-port.js';
import type { BuildFactPackPort, BuildFactPackResult } from '../../ports/in/BuildFactPackPort.in-port.js';
import type {
  PrepareBriefPackagePort,
  PrepareBriefPackageRequest,
  PrepareBriefPackageResult,
} from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type {
  BriefAuthoringPort,
  BriefAuthorSessionRequest,
  BriefAuthorSessionResult,
} from '../../ports/out/BriefAuthoringPort.out-port.js';
import { AuthorBriefUseCase } from '../AuthorBriefUseCase.use-case.js';

const COMMIT = 'a'.repeat(40);
const NOTES_TEXT = 'NOTES-SENTINEL candidate note about the repository';
const DISPATCH = [
  '# Lane brief',
  '## File list',
  '- src/a.ts',
  '## Commands',
  '- yarn test',
  '## Tier',
  'Tier 1',
  '## Size',
  'Size: about 30 minutes',
  '## Commit',
  'Commit: one commit',
  '## Validity',
  'Valid at the base commit; the facts in this brief were read from that commit and no later one.',
  '## Hard to undo',
  'Nothing.',
  '## Assumptions',
  'The repository is at the base commit and the listed file is the only one the lane needs to change.',
  'The commands in the list run from the repository root and need no network access.',
  '## Challenge this',
  'The file list.',
].join('\n');

function answerOf(dispatch: string, notes = NOTES_TEXT): string {
  return ['===NOTES===', notes, '===DISPATCH===', dispatch].join('\n');
}

interface Harness {
  readonly useCase: AuthorBriefUseCase;
  readonly packCalls: unknown[];
  readonly sessionCalls: BriefAuthorSessionRequest[];
  readonly prepareCalls: PrepareBriefPackageRequest[];
}

type SessionResult = BriefAuthorSessionResult & { readonly sessionKey?: string };

function harness(options: {
  pack?: BuildFactPackResult | 'throw';
  session?: SessionResult | 'throw' | 'absent' | readonly (SessionResult | 'throw')[];
  prepare?: PrepareBriefPackageResult | 'throw';
} = {}): Harness {
  const packCalls: unknown[] = [];
  const sessionCalls: BriefAuthorSessionRequest[] = [];
  const prepareCalls: PrepareBriefPackageRequest[] = [];
  const factPack: BuildFactPackPort = {
    async buildFactPack(request) {
      packCalls.push(request);
      if (options.pack === 'throw') {
        throw new Error('fact pack exploded at /secret/path');
      }
      return options.pack ?? { outcome: 'built', prompt: 'FACT-PACK-PROMPT', factCount: 1 };
    },
  };
  const briefAuthoring: BriefAuthoringPort = {
    async authorBrief() {
      return { outcome: 'unavailable', reason: 'unused' };
    },
    ...(options.session === 'absent' ? {} : {
      async authorBriefSession(request: BriefAuthorSessionRequest): Promise<BriefAuthorSessionResult> {
        sessionCalls.push(request);
        const scripted = options.session;
        if (scripted !== undefined && scripted !== 'throw' && scripted !== 'absent' && 'length' in scripted) {
          const step = scripted[Math.min(sessionCalls.length - 1, scripted.length - 1)];
          if (step === 'throw') {
            throw new Error('seat exploded at /secret/path');
          }
          return step;
        }
        if (scripted === 'throw') {
          throw new Error('seat exploded at /secret/path');
        }
        return scripted === undefined || scripted === 'absent'
          ? { outcome: 'answered', answer: answerOf(DISPATCH) }
          : scripted;
      },
    }),
  };
  const prepareBriefPackage = {
    async prepareBriefPackage(request: PrepareBriefPackageRequest) {
      prepareCalls.push(request);
      if (options.prepare === 'throw') {
        throw new Error('prepare exploded at /secret/path');
      }
      return options.prepare ?? {
        outcome: 'prepared',
        prepared: {
          attemptId: 'attempt-1', briefDigest: 'digest-1', prosePath: '/p/brief.md',
          manifestPath: '/p/manifest.json', selectedKnowledgeVersions: [],
        },
      };
    },
  } as unknown as PrepareBriefPackagePort;
  return {
    useCase: new AuthorBriefUseCase({ factPack, briefAuthoring, prepareBriefPackage }),
    packCalls, sessionCalls, prepareCalls,
  };
}

function validRequest(): AuthorBriefRequest {
  return {
    workOrderId: 'wo-1',
    laneId: 'lane-1',
    prepare: { workOrderId: 'wo-1', laneId: 'lane-1', baseCommit: COMMIT } as unknown as AuthorBriefRequest['prepare'],
    factPack: {
      repositoryPath: '/repo',
      commit: COMMIT,
      facts: [{ kind: 'file-list', label: 'Sources', pathPrefix: 'src' }],
    },
    seat: { model: 'author-model', variant: 'high' },
    checkoutPath: '/checkout',
    briefsDir: '/briefs',
  };
}

function withRequest(mutate: (request: Record<string, unknown>) => void): unknown {
  const request = validRequest() as unknown as Record<string, unknown>;
  mutate(request);
  return request;
}

async function author(h: Harness, request: unknown): Promise<AuthorBriefResult> {
  return h.useCase.authorBrief(request as AuthorBriefRequest);
}

async function expectInvalid(request: unknown): Promise<void> {
  const h = harness();
  expect(await author(h, request)).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
  expect(h.packCalls).toHaveLength(0);
  expect(h.sessionCalls).toHaveLength(0);
  expect(h.prepareCalls).toHaveLength(0);
}

describe('AuthorBriefUseCase', () => {
  it('authors a brief: builds the fact pack, runs one session, parses, lints and freezes only the dispatch text', async () => {
    const h = harness();
    const result = await author(h, validRequest());
    expect(result).toEqual({
      outcome: 'authored',
      attemptId: 'attempt-1',
      briefDigest: 'digest-1',
      sessionKey: `brief-author/wo-1/lane-1@${COMMIT.slice(0, 12)}`,
    });
    expect(h.packCalls).toEqual([{
      laneId: 'lane-1', repositoryPath: '/repo', commit: COMMIT,
      facts: [{ kind: 'file-list', label: 'Sources', pathPrefix: 'src' }],
    }]);
    expect(h.sessionCalls).toHaveLength(1);
    expect(h.sessionCalls[0]).toEqual({
      sessionKey: `brief-author/wo-1/lane-1@${COMMIT.slice(0, 12)}`,
      workOrderId: 'wo-1', laneId: 'lane-1', baseCommit: COMMIT,
      checkoutPath: '/checkout', briefsDir: '/briefs',
      prompt: 'FACT-PACK-PROMPT', model: 'author-model', variant: 'high',
    });
    expect(h.prepareCalls).toHaveLength(1);
    expect(h.prepareCalls[0]?.proseMarkdown).toBe(DISPATCH);
  });

  it('the frozen prose contains no notes text', async () => {
    const h = harness();
    const result = await author(h, validRequest());
    expect(result.outcome).toBe('authored');
    expect(h.prepareCalls[0]?.proseMarkdown).not.toContain('NOTES-SENTINEL');
    expect(h.prepareCalls[0]?.proseMarkdown).not.toContain('===NOTES===');
    expect(JSON.stringify(result)).not.toContain('NOTES-SENTINEL');
    expect(JSON.stringify(h.prepareCalls)).not.toContain('NOTES-SENTINEL');
  });

  it('refuses with invalid-request for a null request', async () => {
    await expectInvalid(null);
  });

  it('refuses with invalid-request for a non-object request', async () => {
    await expectInvalid('a string');
    await expectInvalid(42);
    await expectInvalid(undefined);
  });

  it('refuses with invalid-request for an array or prototype-polluted request', async () => {
    await expectInvalid([]);
    await expectInvalid(Object.create(validRequest()));
  });

  it('refuses with invalid-request for a missing field', async () => {
    for (const field of ['workOrderId', 'laneId', 'prepare', 'factPack', 'seat', 'checkoutPath', 'briefsDir']) {
      await expectInvalid(withRequest((request) => { delete request[field]; }));
    }
    await expectInvalid(withRequest((request) => { delete (request.factPack as Record<string, unknown>).commit; }));
    await expectInvalid(withRequest((request) => { delete (request.seat as Record<string, unknown>).model; }));
  });

  it('refuses with invalid-request for a wrong-typed field', async () => {
    await expectInvalid(withRequest((request) => { request.workOrderId = 7; }));
    await expectInvalid(withRequest((request) => { request.laneId = ''; }));
    await expectInvalid(withRequest((request) => { request.prepare = 'nope'; }));
    await expectInvalid(withRequest((request) => { request.briefsDir = null; }));
    await expectInvalid(withRequest((request) => { (request.factPack as Record<string, unknown>).commit = 'ABC'; }));
    await expectInvalid(withRequest((request) => { (request.factPack as Record<string, unknown>).facts = 'x'; }));
    await expectInvalid(withRequest((request) => { (request.seat as Record<string, unknown>).variant = 3; }));
    await expectInvalid(withRequest((request) => {
      ((request.factPack as Record<string, unknown>).facts as Record<string, unknown>[])[0].label = 5;
    }));
    await expectInvalid(withRequest((request) => {
      ((request.factPack as Record<string, unknown>).facts as Record<string, unknown>[])[0].label = '';
    }));
  });

  it('refuses with invalid-request for a sparse facts array', async () => {
    // eslint-disable-next-line no-sparse-arrays
    await expectInvalid(withRequest((request) => { (request.factPack as Record<string, unknown>).facts = [, undefined]; }));
  });

  it('refuses with invalid-request for a fact array with an inherited element', async () => {
    const inherited = Object.create({ 0: { kind: 'file-list', label: 'Sources', pathPrefix: 'src' } });
    inherited.length = 1;
    await expectInvalid(withRequest((request) => {
      (request.factPack as Record<string, unknown>).facts = inherited;
    }));
  });

  it('refuses with invalid-request for an unknown fact kind', async () => {
    await expectInvalid(withRequest((request) => {
      (request.factPack as Record<string, unknown>).facts = [{ kind: 'shell-command', label: 'x' }];
    }));
  });

  it('refuses with invalid-request for a throwing getter', async () => {
    await expectInvalid(withRequest((request) => {
      Object.defineProperty(request, 'seat', { get() { throw new Error('boom'); }, enumerable: true });
    }));
    await expectInvalid(withRequest((request) => {
      Object.defineProperty(request.factPack, 'facts', { get() { throw new Error('boom'); }, enumerable: true });
    }));
    const proxy = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('boom');
      },
    });
    await expectInvalid(proxy);
  });

  it('refuses with invalid-request for an array-like facts object with a lying length', async () => {
    await expectInvalid(withRequest((request) => {
      (request.factPack as Record<string, unknown>).facts = {
        length: 1,
        0: { kind: 'file-list', label: 'Sources', pathPrefix: 'src' },
      };
    }));
  });

  it('refuses with invalid-request for more than 1024 facts', async () => {
    await expectInvalid(withRequest((request) => {
      (request.factPack as Record<string, unknown>).facts = Array.from(
        { length: 1025 },
        () => ({ kind: 'file-list', label: 'Sources', pathPrefix: 'src' }),
      );
    }));
  });

  it('refuses with invalid-request when the prepare ids or base commit disagree', async () => {
    await expectInvalid(withRequest((request) => { (request.prepare as Record<string, unknown>).workOrderId = 'other'; }));
    await expectInvalid(withRequest((request) => { (request.prepare as Record<string, unknown>).laneId = 'other'; }));
    await expectInvalid(withRequest((request) => { (request.prepare as Record<string, unknown>).baseCommit = 'b'.repeat(40); }));
  });

  it('refuses with fact-pack-refused when the fact pack refuses', async () => {
    const h = harness({
      pack: { outcome: 'refused', refusal: { reason: 'fact-absent', label: 'Secret Label /x', rule: null } },
    });
    expect(await author(h, validRequest())).toEqual({ outcome: 'refused', reason: 'fact-pack-refused', detail: 'fact-absent' });
    expect(h.sessionCalls).toHaveLength(0);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('refuses with fact-pack-refused when buildFactPack throws', async () => {
    const h = harness({ pack: 'throw' });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'fact-pack-refused', detail: 'invalid-request' });
    expect(JSON.stringify(result)).not.toContain('/secret/path');
    expect(h.sessionCalls).toHaveLength(0);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('refuses with seat-unavailable when the seat answers nothing', async () => {
    for (const answer of ['', '  \n\t']) {
      const h = harness({ session: { outcome: 'answered', answer } });
      expect(await author(h, validRequest())).toEqual({ outcome: 'refused', reason: 'seat-unavailable', detail: 'session-empty' });
      expect(h.prepareCalls).toHaveLength(0);
    }
    const unavailable = harness({ session: { outcome: 'unavailable', reason: 'session-timeout' } });
    expect(await author(unavailable, validRequest())).toEqual({ outcome: 'refused', reason: 'seat-unavailable', detail: 'session-timeout' });
    expect(unavailable.prepareCalls).toHaveLength(0);
  });

  it('refuses with seat-unavailable when the port has no seat session', async () => {
    const h = harness({ session: 'absent' });
    expect(await author(h, validRequest())).toEqual({ outcome: 'refused', reason: 'seat-unavailable', detail: 'session-not-supported' });
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('refuses with seat-unavailable when an answered session carries a mismatched sessionKey, and accepts a matching sessionKey', async () => {
    const canonical = `brief-author/wo-1/lane-1@${COMMIT.slice(0, 12)}`;
    const mismatched = harness({
      session: { outcome: 'answered', answer: answerOf(DISPATCH), sessionKey: 'brief-author/other@wrong' },
    });
    expect(await author(mismatched, validRequest())).toEqual({
      outcome: 'refused', reason: 'seat-unavailable', detail: 'session-failed',
    });
    expect(mismatched.prepareCalls).toHaveLength(0);

    const matching = harness({
      session: { outcome: 'answered', answer: answerOf(DISPATCH), sessionKey: canonical },
    });
    expect(await author(matching, validRequest())).toEqual({
      outcome: 'authored', attemptId: 'attempt-1', briefDigest: 'digest-1', sessionKey: canonical,
    });
    expect(matching.prepareCalls).toHaveLength(1);
  });

  it('refuses with parse-violation when the answer has no dispatch marker', async () => {
    const h = harness({ session: { outcome: 'answered', answer: `===NOTES===\n${NOTES_TEXT}\n` } });
    expect(await author(h, validRequest())).toEqual({ outcome: 'refused', reason: 'parse-violation', detail: 'missing-dispatch-marker' });
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('authors a concise but lint-clean dispatch without a character-count floor', async () => {
    const concise = [
      '# Fix the typo in README.md',
      'Tier 1. Size: about 10 minutes, one commit.',
      '## File list',
      '- README.md',
      '## Commands',
      '- yarn lint',
      '## Validity',
      'Valid at the base commit.',
      '## Hard to undo',
      'None.',
      '## Assumptions',
      'Only README.md changes.',
      '## Challenge this',
      'The one-line fix.',
    ].join('\n');
    const h = harness({ session: { outcome: 'answered', answer: answerOf(concise) } });
    const result = await author(h, validRequest());
    expect(result.outcome).toBe('authored');
    expect(h.sessionCalls).toHaveLength(1);
    expect(h.prepareCalls).toHaveLength(1);
    expect(h.prepareCalls[0]?.proseMarkdown).toBe(concise);
  });

  it('refuses with lint-violation when the dispatch misses a required section', async () => {
    const dispatch = DISPATCH.replace('## Challenge this\nThe file list.', '');
    const h = harness({ session: { outcome: 'answered', answer: answerOf(dispatch) } });
    expect(await author(h, validRequest())).toEqual({ outcome: 'refused', reason: 'lint-violation', detail: 'missing-challenge-this' });
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('refuses with secret-shaped when the answer carries a secret shape', async () => {
    const secret = `AKIA${'ABCDEFGHIJKLMNOP'}`;
    const h = harness({ session: { outcome: 'answered', answer: answerOf(DISPATCH, `note ${secret}`) } });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'secret-shaped', detail: null });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('refuses with freeze-rejected when the prepare refuses', async () => {
    const plain = harness({ prepare: { outcome: 'rejected', reason: 'cannot place /private/path/brief.md' } });
    expect(await author(plain, validRequest())).toEqual({ outcome: 'refused', reason: 'freeze-rejected', detail: null });
    const classed = harness({
      prepare: { outcome: 'rejected', reason: 'shell at /private/path', reasonClass: 'acceptance-spec-shell' },
    });
    expect(await author(classed, validRequest())).toEqual({
      outcome: 'refused', reason: 'freeze-rejected', detail: 'acceptance-spec-shell',
    });
  });

  it('refuses with freeze-rejected and null detail when prepareBriefPackage returns an unknown reasonClass', async () => {
    const h = harness({
      prepare: {
        outcome: 'rejected',
        reason: 'bad /private/path',
        reasonClass: 'bad /private/path' as unknown as 'acceptance-spec-shell',
      },
    });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'freeze-rejected', detail: null });
    expect(JSON.stringify(result)).not.toContain('/private/path');
  });

  it('returns unknown with session-outcome-unknown when prepareBriefPackage throws', async () => {
    const h = harness({ prepare: 'throw' });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'session-outcome-unknown' });
    expect(JSON.stringify(result)).not.toContain('/secret/path');
  });

  it('never echoes a path or free text in a refusal', async () => {
    const results = await Promise.all([
      author(harness({ pack: { outcome: 'refused', refusal: { reason: 'secret-shaped', label: '/etc/label', rule: 'rule text' } } }), validRequest()),
      author(harness({ session: { outcome: 'unavailable', reason: 'checkout-unavailable' } }), validRequest()),
      author(harness({ prepare: { outcome: 'rejected', reason: 'bad /private/path' } }), validRequest()),
      author(harness({ pack: { outcome: 'refused', refusal: { reason: 'bad /private/path' as never, label: null, rule: null } } }), validRequest()),
      author(harness({ session: { outcome: 'unavailable', reason: 'bad /private/path' as never } }), validRequest()),
      author(harness({ prepare: { outcome: 'rejected', reason: 'bad /private/path', reasonClass: 'bad /private/path' as unknown as 'acceptance-spec-shell' } }), validRequest()),
      author(harness({ session: { outcome: 'answered', answer: answerOf(DISPATCH.replace('## Tier\nTier 1\n', '')) } }), validRequest()),
      author(harness(), null),
    ]);
    for (const result of results) {
      const text = JSON.stringify(result);
      for (const leaked of ['/etc', '/private', '/repo', '/checkout', '/briefs', 'rule text', 'NOTES-SENTINEL', 'Sources']) {
        expect(text).not.toContain(leaked);
      }
      if (result.outcome === 'refused') {
        expect(result.detail === null || /^[a-z0-9-]+$/.test(result.detail)).toBe(true);
      }
    }
  });

  it('returns unknown when the seat call throws', async () => {
    const h = harness({ session: 'throw' });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'seat-call-failed' });
    expect(JSON.stringify(result)).not.toContain('/secret/path');
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('returns unknown with seat-call-failed when the seat returns a non-plain object', async () => {
    const h = harness({ session: null as unknown as SessionResult });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'seat-call-failed' });
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('returns unknown with seat-call-failed when the seat returns an unknown outcome', async () => {
    const h = harness({ session: { outcome: 'unknown' } as unknown as SessionResult });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'seat-call-failed' });
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('returns unknown with session-outcome-unknown when the prepare result is malformed', async () => {
    const malformed = harness({
      prepare: {
        outcome: 'prepared',
        prepared: { attemptId: '', briefDigest: 'digest-1' },
      } as unknown as PrepareBriefPackageResult,
    });
    expect(await author(malformed, validRequest())).toEqual({
      outcome: 'unknown', reason: 'session-outcome-unknown',
    });
  });

  it('refuses with fact-pack-refused and null detail when the fact pack result is malformed', async () => {
    const malformed = harness({
      pack: { outcome: 'built', prompt: '', factCount: 0 } as unknown as BuildFactPackResult,
    });
    expect(await author(malformed, validRequest())).toEqual({
      outcome: 'refused', reason: 'fact-pack-refused', detail: null,
    });
  });

  it('reads a built fact-pack prompt once and uses the validated value', async () => {
    let promptReads = 0;
    const h = harness({
      pack: {
        outcome: 'built',
        get prompt() {
          promptReads += 1;
          return promptReads === 1 ? 'VALID-PROMPT' : 'CHANGED-PROMPT';
        },
        factCount: 1,
      },
    });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'authored', attemptId: 'attempt-1', briefDigest: 'digest-1',
      sessionKey: `brief-author/wo-1/lane-1@${COMMIT.slice(0, 12)}`,
    });
    expect(promptReads).toBe(1);
    expect(h.sessionCalls[0]?.prompt).toBe('VALID-PROMPT');
  });

  it('does not reject when a built fact-pack prompt would throw on a second read', async () => {
    let promptReads = 0;
    const h = harness({
      pack: {
        outcome: 'built',
        get prompt() {
          promptReads += 1;
          if (promptReads === 1) {
            return 'VALID-PROMPT';
          }
          throw new Error('second prompt read');
        },
        factCount: 1,
      },
    });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'authored', attemptId: 'attempt-1', briefDigest: 'digest-1',
      sessionKey: `brief-author/wo-1/lane-1@${COMMIT.slice(0, 12)}`,
    });
    expect(promptReads).toBe(1);
    expect(h.sessionCalls[0]?.prompt).toBe('VALID-PROMPT');
  });

  it('returns unknown with session-outcome-unknown when the prepare result has an unknown outcome', async () => {
    const malformed = harness({
      prepare: { outcome: 'unknown' } as unknown as PrepareBriefPackageResult,
    });
    expect(await author(malformed, validRequest())).toEqual({
      outcome: 'unknown', reason: 'session-outcome-unknown',
    });
  });

  const NARRATED = `Here is the brief you asked for.\n${answerOf(DISPATCH)}`;

  it('retries once when the first answer has text before ===NOTES=== and authors from the retry', async () => {
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'answered', answer: answerOf(DISPATCH) }] });
    const result = await author(h, validRequest());
    const canonical = `brief-author/wo-1/lane-1@${COMMIT.slice(0, 12)}`;
    expect(result).toEqual({
      outcome: 'authored', attemptId: 'attempt-1', briefDigest: 'digest-1',
      sessionKey: canonical, failedAttempts: ['text-before-notes-marker'],
    });
    expect(h.sessionCalls).toHaveLength(2);
    const [first, second] = h.sessionCalls as [BriefAuthorSessionRequest, BriefAuthorSessionRequest];
    expect(first.sessionKey).toBe(canonical);
    expect('retry' in first).toBe(false);
    expect(first.prompt).toBe('FACT-PACK-PROMPT');
    expect(second.sessionKey).toBe(`${canonical}/retry`);
    expect(second.retry).toBe(true);
    expect(second.prompt).toBe(`FACT-PACK-PROMPT\nBegin your answer with the ===NOTES=== marker line and put no text before it.`);
    const strip = (call: BriefAuthorSessionRequest): Record<string, unknown> => {
      const copy: Record<string, unknown> = { ...call };
      delete copy.sessionKey;
      delete copy.prompt;
      delete copy.retry;
      return copy;
    };
    expect(strip(second)).toEqual(strip(first));
    expect(h.prepareCalls).toHaveLength(1);
    expect(h.prepareCalls[0]?.proseMarkdown).toBe(DISPATCH);
  });

  it('a first-attempt success carries no failedAttempts and makes one seat call', async () => {
    const h = harness();
    const result = await author(h, validRequest());
    expect('failedAttempts' in result).toBe(false);
    expect(h.sessionCalls).toHaveLength(1);
    expect(result.outcome === 'authored' && result.sessionKey.endsWith('/retry')).toBe(false);
  });

  it('refuses with parse-violation after exactly one retry when both answers have text before ===NOTES===', async () => {
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'answered', answer: NARRATED }] });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'refused', reason: 'parse-violation', detail: 'text-before-notes-marker',
      failedAttempts: ['text-before-notes-marker', 'text-before-notes-marker'],
    });
    expect(h.sessionCalls).toHaveLength(2);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('returns the second failure when the retry answer is different malformed', async () => {
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'answered', answer: '===NOTES===\nn\n' }] });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'refused', reason: 'parse-violation', detail: 'missing-dispatch-marker',
      failedAttempts: ['text-before-notes-marker', 'missing-dispatch-marker'],
    });
    expect(h.sessionCalls).toHaveLength(2);
  });

  it('does not retry an empty first answer', async () => {
    const h = harness({ session: { outcome: 'answered', answer: '' } });
    expect(await author(h, validRequest())).toEqual({ outcome: 'refused', reason: 'seat-unavailable', detail: 'session-empty' });
    expect(h.sessionCalls).toHaveLength(1);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('does not retry a first answer missing the dispatch marker', async () => {
    const h = harness({ session: { outcome: 'answered', answer: `===NOTES===\n${NOTES_TEXT}\n` } });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'parse-violation', detail: 'missing-dispatch-marker' });
    expect(h.sessionCalls).toHaveLength(1);
    expect('failedAttempts' in result).toBe(false);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('does not retry a secret-shaped first answer', async () => {
    const secret = `AKIA${'ABCDEFGHIJKLMNOP'}`;
    const h = harness({ session: { outcome: 'answered', answer: answerOf(DISPATCH, `note ${secret}`) } });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'secret-shaped', detail: null });
    expect(h.sessionCalls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('does not retry when the first seat call is unavailable', async () => {
    const h = harness({ session: { outcome: 'unavailable', reason: 'session-timeout' } });
    const result = await author(h, validRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'seat-unavailable', detail: 'session-timeout' });
    expect(h.sessionCalls).toHaveLength(1);
    expect('failedAttempts' in result).toBe(false);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('does not retry when the first seat call throws', async () => {
    const h = harness({ session: 'throw' });
    expect(await author(h, validRequest())).toEqual({ outcome: 'unknown', reason: 'seat-call-failed' });
    expect(h.sessionCalls).toHaveLength(1);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it('a retry that is unavailable is returned as the typed second failure', async () => {
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'unavailable', reason: 'session-timeout' }] });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'refused', reason: 'seat-unavailable', detail: 'session-timeout',
      failedAttempts: ['text-before-notes-marker', 'session-timeout'],
    });
  });

  it('a retry that throws is returned as unknown with both attempts', async () => {
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }, 'throw'] });
    const result = await author(h, validRequest());
    expect(result).toEqual({
      outcome: 'unknown', reason: 'seat-call-failed',
      failedAttempts: ['text-before-notes-marker', 'seat-call-failed'],
    });
    expect(JSON.stringify(result)).not.toContain('/secret/path');
  });

  it('a retry that is empty is returned as session-empty with both attempts', async () => {
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'answered', answer: '  ' }] });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'refused', reason: 'seat-unavailable', detail: 'session-empty',
      failedAttempts: ['text-before-notes-marker', 'session-empty'],
    });
  });

  it('a secret-shaped retry answer is refused and carries both attempts', async () => {
    const h = harness({
      session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'answered', answer: answerOf(DISPATCH, `note ${`AKIA${'ABCDEFGHIJKLMNOP'}`}`) }],
    });
    const result = await author(h, validRequest());
    expect(result).toEqual({
      outcome: 'refused', reason: 'secret-shaped', detail: null,
      failedAttempts: ['text-before-notes-marker', 'secret-shaped'],
    });
    expect(JSON.stringify(result)).not.toContain('AKIA');
  });

  it('a lint violation after a successful retry carries the failed attempt', async () => {
    const dispatch = DISPATCH.replace('## Challenge this\nThe file list.', '');
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'answered', answer: answerOf(dispatch) }] });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'refused', reason: 'lint-violation', detail: 'missing-challenge-this',
      failedAttempts: ['text-before-notes-marker'],
    });
  });

  it('a freeze refusal after a successful retry carries the failed attempt', async () => {
    const h = harness({
      session: [{ outcome: 'answered', answer: NARRATED }, { outcome: 'answered', answer: answerOf(DISPATCH) }],
      prepare: { outcome: 'rejected', reason: 'cannot place /private/path/brief.md' },
    });
    expect(await author(h, validRequest())).toEqual({
      outcome: 'refused', reason: 'freeze-rejected', detail: null,
      failedAttempts: ['text-before-notes-marker'],
    });
    expect(h.sessionCalls).toHaveLength(2);
  });

  it('retries once when the first answer opens with ===DISPATCH===', async () => {
    const first = ['===DISPATCH===', DISPATCH, '===NOTES===', NOTES_TEXT].join('\n');
    const h = harness({ session: [{ outcome: 'answered', answer: first }, { outcome: 'answered', answer: answerOf(DISPATCH) }] });
    const result = await author(h, validRequest());
    expect(result.outcome).toBe('authored');
    expect(h.sessionCalls).toHaveLength(2);
    expect(result.outcome === 'authored' && result.failedAttempts).toEqual(['text-before-notes-marker']);
  });

  it('never retries more than once however the seat answers', async () => {
    const h = harness({ session: [{ outcome: 'answered', answer: NARRATED }] });
    await author(h, validRequest());
    expect(h.sessionCalls).toHaveLength(2);
  });
});
