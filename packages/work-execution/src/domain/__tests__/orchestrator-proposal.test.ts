import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH,
  MAX_ORCHESTRATOR_PROPOSAL_ITEMS,
  MAX_ORCHESTRATOR_REASONING_LENGTH,
  parseOrchestratorProposals,
  type OrchestratorProposal,
  type OrchestratorProposalJsonDecoder,
} from '../orchestrator-proposal.js';

const PREFIX = 'SHADOW-PROPOSALS ';
const RUN_ID = `run-${'A'.repeat(26)}`;
const WORK_ORDER_ID = 'wo-fleet-v2-parser-test';

/**
 * The boundary-injected decoder, exercised exactly as infrastructure would bind
 * it: the runtime JSON parser. Tests live outside the domain ban, so the parse
 * is performed here at the boundary, never inside the pure parser under test.
 */
const decodeJson: OrchestratorProposalJsonDecoder = (payload: string): unknown => JSON.parse(payload);
const isProxy = (value: unknown): boolean => types.isProxy(value);

function parse(text: unknown): ReturnType<typeof parseOrchestratorProposals> {
  return parseOrchestratorProposals(text, decodeJson, isProxy);
}

/** The prompt's object: every list key present, `[]` for nothing. */
function keyed(lists: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dispatch: [],
    stop: [],
    resume: [],
    close: [],
    acks: [],
    escalate_to_owner: [],
    ...lists,
    ...rest,
  };
}

function proposalLine(value: unknown): string {
  return PREFIX + JSON.stringify(value);
}

function answer(value: unknown): string {
  return `brief reasoning\n${proposalLine(value)}`;
}

function refused(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

describe('parseOrchestratorProposals', () => {
  it('parses each of the six proposal kinds from the final line', () => {
    const result = parse(answer(keyed({
      dispatch: [{ lane: 'lane-1', reason: 'dispatch the next unit' }],
      stop: [{ runId: RUN_ID, reason: 'stop the active run' }],
      resume: [{ runId: RUN_ID, reason: 'resume the parked run' }],
      close: [{ workOrderId: WORK_ORDER_ID, as: 'stopped', reason: 'close the work order' }],
      acks: [{ id: 'finding-17', reason: 'acknowledge the finding' }],
      escalate_to_owner: [{ text: 'owner decision required', reason: 'escalate safely' }],
    }, { watch_next: 'look at the queue first' })));

    const expected: readonly OrchestratorProposal[] = [
      { kind: 'dispatch', lane: 'lane-1', reason: 'dispatch the next unit' },
      { kind: 'stop', runId: RUN_ID, reason: 'stop the active run' },
      { kind: 'resume', runId: RUN_ID, reason: 'resume the parked run' },
      { kind: 'close', workOrderId: WORK_ORDER_ID, as: 'stopped', reason: 'close the work order' },
      { kind: 'ackFinding', id: 'finding-17', reason: 'acknowledge the finding' },
      { kind: 'escalateToOwner', text: 'owner decision required', reason: 'escalate safely' },
    ];
    expect(result).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: expected,
      reasoning: 'brief reasoning\n',
      watchNext: 'look at the queue first',
    });
  });

  it('takes the prompt example line literally, the all-empty answer included', () => {
    const literal = `${PREFIX}{"dispatch":[{"lane":"LANE1","reason":"one line"}],"stop":[{"runId":"${RUN_ID}","reason":"one line"}],`
      + `"resume":[{"runId":"${RUN_ID}","reason":"one line"}],"close":[{"workOrderId":"${WORK_ORDER_ID}","as":"stopped","reason":"one line"}],`
      + '"acks":[{"id":"2026-12-18 17:05 ET","reason":"one line"}],"escalate_to_owner":[{"text":"one line","reason":"one line"}],'
      + '"watch_next":"one line"}';
    const result = parse(literal);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.proposals.map((proposal) => proposal.kind)).toEqual([
        'dispatch', 'stop', 'resume', 'close', 'ackFinding', 'escalateToOwner',
      ]);
      expect(result.watchNext).toBe('one line');
    }

    expect(parse(`${PREFIX}{"dispatch":[],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[]}`)).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: [],
      reasoning: '',
      watchNext: null,
    });
  });

  it('accepts the shapes real model answers take: spacing, trailing blanks, one-lane answers', () => {
    // Shape 1: spaced JSON, empty lists, a final blank line (as a model writes it).
    const spaced = `Short state.\n\n**Watch next:** the queue.\n\n${PREFIX}{"dispatch": [], "stop": [], "resume": [], "close": [], `
      + '"acks": [], "escalate_to_owner": [], "watch_next": "next pass; two queued starts (unit-a, unit-b) launch"}\n\n';
    expect(parse(spaced)).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: [],
      reasoning: 'Short state.\n\n**Watch next:** the queue.\n\n',
      watchNext: 'next pass; two queued starts (unit-a, unit-b) launch',
    });

    // Shape 2: compact JSON, one dispatch, non-ASCII punctuation, trailing spaces and blank lines.
    const compact = `Reasoning.\n${PREFIX}{"dispatch":[{"lane":"UNIT1","reason":"gate queued for a slot — not a stall, halt clear"}],`
      + '"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[],"watch_next":"release done ≈14 min"}   \n  \n\n\n';
    const result = parse(compact);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.proposals).toEqual([
        { kind: 'dispatch', lane: 'UNIT1', reason: 'gate queued for a slot — not a stall, halt clear' },
      ]);
      expect(result.watchNext).toBe('release done ≈14 min');
    }

    // Shape 3: no trailing newline at all.
    expect(parse(proposalLine(keyed())).ok).toBe(true);
  });

  it('refuses a code-fenced proposal line, since real answers carry none', () => {
    expect(parse(`text\n\`\`\`\n${proposalLine(keyed())}\n\`\`\``)).toEqual(refused('no-proposal-line'));
  });

  it('parser refuses a missing, repeated, misplaced or malformed proposal line', () => {
    expect(parse('reasoning only')).toEqual(refused('no-proposal-line'));
    expect(parse(
      `${proposalLine(keyed())}\n${proposalLine(keyed())}`,
    )).toEqual(refused('multiple-proposal-lines'));
    expect(parse(`${proposalLine(keyed())}\nnot the final line`)).toEqual(refused('no-proposal-line'));
    expect(parse(`${PREFIX}{not-json`)).toEqual(refused('malformed-json'));
  });

  it('parser refuses a verb outside the six kinds', () => {
    expect(parse(proposalLine(keyed({ merge: [{ lane: 'lane-1', reason: 'not an allowed verb' }] })))).toEqual(
      refused('unknown-key'),
    );
    expect(parse(proposalLine(keyed({
      dispatch: [{ lane: 'lane-1', reason: 'has an extra field', admin: true }],
    })))).toEqual(refused('unknown-key'));
    expect(parse(proposalLine(keyed({
      dispatch: [{ kind: 'dispatch', lane: 'lane-1', reason: 'the item shape of the old format' }],
    })))).toEqual(refused('unknown-key'));
    expect(parse(
      `${PREFIX}{"dispatch":[],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[],"__proto__":{"polluted":true}}`,
    )).toEqual(refused('unknown-key'));
    expect(parse(proposalLine([{ kind: 'dispatch', lane: 'lane-1', reason: 'array of kinds' }]))).toEqual(
      refused('malformed-item'),
    );
  });

  it('refuses a missing list key, a non-array list and a missing item key as a whole', () => {
    const withoutStop = keyed();
    delete withoutStop['stop'];
    expect(parse(proposalLine(withoutStop))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({ stop: 'none' })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({ dispatch: { lane: 'lane-1', reason: 'not a list' } })))).toEqual(
      refused('malformed-item'),
    );
    expect(parse(proposalLine(keyed({ dispatch: [{ lane: 'lane-1' }] })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({ dispatch: ['lane-1'] })))).toEqual(refused('malformed-item'));
    // One bad item refuses the whole answer, not just that item.
    expect(parse(proposalLine(keyed({
      dispatch: [{ lane: 'lane-1', reason: 'fine' }, { lane: 'bad lane!', reason: 'bad' }],
    })))).toEqual(refused('malformed-item'));
  });

  it('refuses a malformed or over-long watch_next', () => {
    expect(parse(proposalLine(keyed({}, { watch_next: 7 })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({}, { watch_next: 'a\nb' })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({}, { watch_next: 'x'.repeat(301) })))).toEqual(refused('too-long'));
    expect(parse(proposalLine(keyed({}, { watch_next: 'a\u202Eb' })))).toEqual(refused('malformed-item'));
  });

  it('parser refuses a malformed id, an over-long reason and too many items', () => {
    const one = (kindKey: string, item: Record<string, unknown>): unknown => proposalLine(keyed({ [kindKey]: [item] }));
    expect(parse(one('dispatch', { lane: 'not a lane!', reason: 'bad lane' }) as string)).toEqual(
      refused('malformed-item'),
    );
    expect(parse(one('dispatch', { lane: 'lane-1', reason: 17 }) as string)).toEqual(refused('malformed-item'));
    expect(parse(one('stop', { runId: 'run-not-the-right-shape', reason: 'bad run id' }) as string)).toEqual(
      refused('malformed-item'),
    );
    expect(parse(one('close', { workOrderId: 'wo-other-parser-test', as: 'stopped', reason: 'bad work order id' }) as string))
      .toEqual(refused('malformed-item'));
    expect(parse(one('close', { workOrderId: WORK_ORDER_ID, as: 'merged', reason: 'merge is not a proposal' }) as string))
      .toEqual(refused('malformed-item'));
    expect(parse(one('dispatch', { lane: 'lane-1', reason: 'first line\nsecond line' }) as string)).toEqual(
      refused('malformed-item'),
    );
    expect(parse(one('dispatch', { lane: 'lane-1', reason: 'x'.repeat(201) }) as string)).toEqual(refused('too-long'));
    // An acknowledgement id that fails the finding id shape (here: too long) is dropped and counted, not a refusal.
    expect(parse(one('acks', { id: 'x'.repeat(257), reason: 'long id' }) as string)).toEqual({
      ok: true,
      droppedAcks: 1,
      proposals: [],
      reasoning: '',
      watchNext: null,
    });
    expect(parse(one('escalate_to_owner', { text: 'x'.repeat(201), reason: 'long text' }) as string)).toEqual(
      refused('too-long'),
    );

    const item = { lane: 'lane-1', reason: 'one too many' };
    // 51 items in one list, and 51 across several lists, both exceed the total.
    expect(parse(proposalLine(keyed({
      dispatch: Array.from({ length: MAX_ORCHESTRATOR_PROPOSAL_ITEMS + 1 }, () => item),
    })))).toEqual(refused('too-long'));
    expect(parse(proposalLine(keyed({
      dispatch: Array.from({ length: 26 }, () => item),
      stop: Array.from({ length: 25 }, () => ({ runId: RUN_ID, reason: 'many' })),
    })))).toEqual(refused('too-long'));
    const atLimit = parse(proposalLine(keyed({
      dispatch: Array.from({ length: 25 }, () => item),
      stop: Array.from({ length: 25 }, () => ({ runId: RUN_ID, reason: 'many' })),
    })));
    expect(atLimit.ok).toBe(true);
  });

  it('refuses control, format and default-ignorable characters in reason, text and watch_next except the C0 and C1 controls', () => {
    const hidden = [
      '\u202E', '\u202A', '\u2066', '\u2069', '\u200E', '\u061C', // bidi controls
      '\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF', // zero-width and joiners
      '\u034F', '\u115F', '\u17B4', '\u180E', '\uFE0F', '\u00AD', // default-ignorable and soft hyphen
      '\u0000', '\u001B', '\u007F', '\u0085', '\u009F', '\u2028', '\u2029', // controls and separators
    ];
    // The C0 and C1 controls are stripped from the watch note instead; the watch note test covers that.
    const controls = ['\u0000', '\u001B', '\u007F', '\u0085', '\u009F'];
    for (const mark of hidden) {
      expect(parse(proposalLine(keyed({ dispatch: [{ lane: 'lane-1', reason: `a${mark}b` }] })))).toEqual(
        refused('malformed-item'),
      );
      expect(parse(proposalLine(keyed({ escalate_to_owner: [{ text: `a${mark}b`, reason: 'fine' }] })))).toEqual(
        refused('malformed-item'),
      );
    }
    for (const mark of hidden.filter((candidate) => !controls.includes(candidate))) {
      expect(parse(proposalLine(keyed({}, { watch_next: `a${mark}b` })))).toEqual(refused('malformed-item'));
    }
    // Ordinary non-ASCII punctuation stays accepted.
    expect(parse(proposalLine(keyed({ dispatch: [{ lane: 'lane-1', reason: 'a — b ≈ c é' }] }))).ok).toBe(true);
  });

  it('accepts heading-style finding ids and drops and counts any other shape', () => {
    for (const id of ['2026-12-18 17:05 ET', 'finding-17', 'F_1.2']) {
      const kept = parse(proposalLine(keyed({ acks: [{ id, reason: 'handled' }] })));
      expect(kept).toEqual({
        ok: true,
        droppedAcks: 0,
        proposals: [{ kind: 'ackFinding', id, reason: 'handled' }],
        reasoning: '',
        watchNext: null,
      });
    }
    for (const id of [' leading', 'a\u034Fb', 'a\u202Eb', 'é', 'a\nb', 'a/b', '-x']) {
      const dropped = parse(proposalLine(keyed({ acks: [{ id, reason: 'handled' }] })));
      expect(dropped, JSON.stringify(id)).toEqual({
        ok: true,
        droppedAcks: 1,
        proposals: [],
        reasoning: '',
        watchNext: null,
      });
    }
  });

  it('drops an acknowledgement with a misshapen id and counts it', () => {
    const kept = { id: '2026-12-18 14:05 ET', reason: 'seen' };
    const misshapen = { id: 'header (with brackets) #1', reason: 'seen' };
    // A misshapen id is dropped, the other acknowledgement of the same answer is kept.
    expect(parse(proposalLine(keyed({ acks: [misshapen, kept, misshapen] })))).toEqual({
      ok: true,
      droppedAcks: 2,
      proposals: [{ kind: 'ackFinding', id: kept.id, reason: kept.reason }],
      reasoning: '',
      watchNext: null,
    });
    // An empty id and an over-long id are dropped as well.
    for (const id of ['', 'x'.repeat(257)]) {
      expect(parse(proposalLine(keyed({ acks: [{ id, reason: 'seen' }] })))).toEqual({
        ok: true,
        droppedAcks: 1,
        proposals: [],
        reasoning: '',
        watchNext: null,
      });
    }
    // The reason of a dropped acknowledgement is never read: a missing or malformed reason does not refuse the answer.
    expect(parse(proposalLine(keyed({ acks: [{ id: 'header (with brackets)' }] })))).toEqual({
      ok: true,
      droppedAcks: 1,
      proposals: [],
      reasoning: '',
      watchNext: null,
    });
    expect(parse(proposalLine(keyed({ acks: [{ id: 'header (with brackets)', reason: 'x'.repeat(201) }] })))).toEqual({
      ok: true,
      droppedAcks: 1,
      proposals: [],
      reasoning: '',
      watchNext: null,
    });
    // A kept acknowledgement with a malformed reason still refuses the whole answer.
    expect(parse(proposalLine(keyed({ acks: [{ id: kept.id, reason: '' }] })))).toEqual(refused('malformed-item'));
    // A dropped acknowledgement never counts toward the total of proposals.
    const atLimit = parse(proposalLine(keyed({
      acks: Array.from({ length: 30 }, () => misshapen),
      dispatch: Array.from({ length: 25 }, () => ({ lane: 'lane-1', reason: 'one line' })),
      stop: Array.from({ length: 25 }, () => ({ runId: RUN_ID, reason: 'one line' })),
    })));
    expect(atLimit).toEqual({
      ok: true,
      droppedAcks: 30,
      proposals: [
        ...Array.from({ length: 25 }, () => ({ kind: 'dispatch', lane: 'lane-1', reason: 'one line' })),
        ...Array.from({ length: 25 }, () => ({ kind: 'stop', runId: RUN_ID, reason: 'one line' })),
      ],
      reasoning: '',
      watchNext: null,
    });
    // No other kind is dropped: a bad run id in a stop still refuses the whole answer.
    expect(parse(proposalLine(keyed({ stop: [{ runId: 'not-a-run-id', reason: 'one line' }] })))).toEqual(
      refused('malformed-item'),
    );
  });

  it('strips control bytes from the watch note', () => {
    // A C0 or C1 control byte is removed from the note without a replacement.
    for (const mark of ['\u0000', '\u0009', '\u000B', '\u000C', '\u001B', '\u007F', '\u0085', '\u009F']) {
      expect(parse(proposalLine(keyed({}, { watch_next: `a${mark}b` })))).toEqual({
        ok: true,
        droppedAcks: 0,
        proposals: [],
        reasoning: '',
        watchNext: 'ab',
      });
    }
    // A line separator or a hidden format character still refuses the answer.
    for (const mark of ['\r', '\n', '\u2028', '\u2029', '\u202E', '\u200B', '\u034F']) {
      expect(parse(proposalLine(keyed({}, { watch_next: `a${mark}b` })))).toEqual(refused('malformed-item'));
    }
    // A hidden character that only forms once a control byte between its two halves is gone refuses it as well.
    for (const mark of ['\u{E0001}', '\u{E0061}', '\u{1D173}']) {
      expect(parse(proposalLine(keyed({}, { watch_next: `a${mark}b` })))).toEqual(refused('malformed-item'));
      expect(parse(proposalLine(keyed({}, { watch_next: `a${mark[0]}\u0000${mark[1]}b` })))).toEqual(
        refused('malformed-item'),
      );
    }
    // A note that is empty after cleaning is malformed.
    expect(parse(proposalLine(keyed({}, { watch_next: '\u0000' })))).toEqual(refused('malformed-item'));
    // The length is bounded after cleaning: 300 characters are accepted, 301 are too long.
    const atLimit = `a${'x'.repeat(299)}`;
    expect(parse(proposalLine(keyed({}, { watch_next: atLimit })))).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: [],
      reasoning: '',
      watchNext: atLimit,
    });
    expect(parse(proposalLine(keyed({}, { watch_next: `a${'x'.repeat(300)}` })))).toEqual(refused('too-long'));
    // A stripped control byte does not count toward the length.
    expect(parse(proposalLine(keyed({}, { watch_next: `a\u0000${'x'.repeat(299)}` })))).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: [],
      reasoning: '',
      watchNext: atLimit,
    });
  });

  it('still refuses an acknowledgement with a missing id', () => {
    expect(parse(proposalLine(keyed({ acks: [{ reason: 'seen' }] })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({ acks: [{ id: 7, reason: 'seen' }] })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({ acks: [{ id: null, reason: 'seen' }] })))).toEqual(refused('malformed-item'));
    // An acknowledgement item that is not a plain object refuses the answer too.
    for (const item of [null, 'text', 7, ['id']]) {
      expect(parse(proposalLine(keyed({ acks: [item] })))).toEqual(refused('malformed-item'));
    }
    // A list that is an array-like object instead of an array refuses the answer.
    const arrayLike = { 0: { id: '2026-12-18 14:05 ET', reason: 'seen' }, length: 1 };
    expect(parse(proposalLine(keyed({ acks: arrayLike })))).toEqual(refused('malformed-item'));
  });

  it('refuses any unknown key other than the watch note', () => {
    expect(parse(proposalLine(keyed({ merge: [] })))).toEqual(refused('unknown-key'));
    // An unknown key inside an acknowledgement refuses the answer, even when its id has no finding id shape.
    expect(parse(proposalLine(keyed({ acks: [{ id: 'header (with brackets)', reason: 'seen', extra: 1 }] })))).toEqual(
      refused('unknown-key'),
    );
    // The reserved keys are unknown keys as well.
    expect(parse(proposalLine(keyed({ constructor: [] })))).toEqual(refused('unknown-key'));
    expect(parse(proposalLine(keyed({ prototype: [] })))).toEqual(refused('unknown-key'));
    const reserved = `${PREFIX}{"dispatch":[],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[],"__proto__":{"polluted":true}}`;
    expect(parse(reserved)).toEqual(refused('unknown-key'));
    // The watch note is the one key outside the six lists that is accepted.
    expect(parse(proposalLine(keyed({}, { watch_next: 'allowed' })))).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: [],
      reasoning: '',
      watchNext: 'allowed',
    });
  });

  it('refuses a getter, Proxy or non-plain parser input', () => {
    let getterCalls = 0;
    const withGetter = Object.defineProperty({}, 'text', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return proposalLine(keyed());
      },
    });
    expect(parse(withGetter)).toEqual(refused('malformed-input'));
    expect(getterCalls).toBe(0);

    let proxyTraps = 0;
    const proxied = new Proxy<Record<string, unknown>>({}, {
      get: () => {
        proxyTraps += 1;
        return undefined;
      },
      getPrototypeOf: () => {
        proxyTraps += 1;
        return Object.prototype;
      },
      ownKeys: () => {
        proxyTraps += 1;
        return [];
      },
    });
    expect(parse(proxied)).toEqual(refused('malformed-input'));
    expect(proxyTraps).toBe(0);

    for (const wrongInput of [null, undefined, 7, true, [], { length: 1, 0: 'array-like' }, new Date(0)]) {
      expect(parse(wrongInput)).toEqual(refused('malformed-input'));
    }

    expect(parse('x'.repeat(MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH + 1))).toEqual(refused('too-long'));
  });

  it('caps reasoning at 64 KiB', () => {
    const longReasoning = 'r'.repeat(MAX_ORCHESTRATOR_REASONING_LENGTH + 100);
    const result = parse(`${longReasoning}\n${proposalLine(keyed({ dispatch: [{ lane: 'lane-1', reason: 'bounded' }] }))}`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.reasoning).toHaveLength(MAX_ORCHESTRATOR_REASONING_LENGTH);
      expect(result.proposals).toHaveLength(1);
    }
  });

  it('delegates the JSON decode to the injected boundary decoder and maps its throw to malformed-json', () => {
    let decodeCalls = 0;
    const throwingDecoder: OrchestratorProposalJsonDecoder = () => {
      decodeCalls += 1;
      throw new SyntaxError('not json');
    };
    expect(parseOrchestratorProposals(proposalLine(keyed()), throwingDecoder, isProxy)).toEqual(
      refused('malformed-json'),
    );
    expect(decodeCalls).toBe(1);
  });

  it('answers malformed-input for a Proxy returned by the decoder, running no trap', () => {
    let traps = 0;
    const count = (): never => {
      traps += 1;
      throw new Error('trap ran');
    };
    const hostile = (target: object): object => new Proxy(target, {
      get: count,
      has: count,
      ownKeys: count,
      getPrototypeOf: count,
      getOwnPropertyDescriptor: count,
      set: count,
      defineProperty: count,
      deleteProperty: count,
      isExtensible: count,
      preventExtensions: count,
      setPrototypeOf: count,
    });
    const line = proposalLine(keyed());
    const decoded: unknown[] = [
      hostile({}),
      hostile([]),
      keyed({ dispatch: [hostile({})] }),
      keyed({ dispatch: hostile([]) }),
      keyed({ stop: [{ runId: RUN_ID, reason: hostile({}) }] }),
    ];
    for (const value of decoded) {
      expect(parseOrchestratorProposals(line, () => value, isProxy)).toEqual(refused('malformed-input'));
    }
    expect(traps).toBe(0);
  });

  it('requires a real detector and a decoder, and refuses when the detector throws', () => {
    const line = proposalLine(keyed());
    const missing = undefined as unknown as typeof isProxy;
    expect(parseOrchestratorProposals(line, decodeJson, missing)).toEqual(refused('malformed-input'));
    const throwing = (): boolean => {
      throw new Error('detector failed');
    };
    expect(parseOrchestratorProposals(line, decodeJson, throwing).ok).toBe(false);
  });
});
