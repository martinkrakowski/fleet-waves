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
import { redactOrchestratorText } from '../orchestrator-redaction.js';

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
    // An acknowledgement id that fails the shape (here: too long) is dropped and counted, not a refusal.
    expect(parse(one('acks', { id: 'x'.repeat(257), reason: 'long id' }) as string)).toEqual({
      ok: true,
      proposals: [],
      reasoning: '',
      watchNext: null,
      droppedAcks: 1,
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

  it('refuses control, format and default-ignorable characters in reason, text and watch_next', () => {
    const hidden = [
      '\u202E', '\u202A', '\u2066', '\u2069', '\u200E', '\u061C', // bidi controls
      '\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF', // zero-width and joiners
      '\u034F', '\u115F', '\u17B4', '\u180E', '\uFE0F', '\u00AD', // default-ignorable and soft hyphen
      '\u0000', '\u001B', '\u007F', '\u0085', '\u009F', '\u2028', '\u2029', // controls and separators
    ];
    for (const mark of hidden) {
      expect(parse(proposalLine(keyed({ dispatch: [{ lane: 'lane-1', reason: `a${mark}b` }] })))).toEqual(
        refused('malformed-item'),
      );
      expect(parse(proposalLine(keyed({ escalate_to_owner: [{ text: `a${mark}b`, reason: 'fine' }] })))).toEqual(
        refused('malformed-item'),
      );
    }
    for (const mark of ['\u0000', '\u000B', '\u000C', '\u001B', '\u007F', '\u0085', '\u009F']) {
      const result = parse(proposalLine(keyed({}, { watch_next: `a${mark}b` })));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.watchNext).toBe('ab');
      }
    }
    for (const mark of ['\u202E', '\u200B', '\u034F', '\u2028', '\u2029']) {
      expect(parse(proposalLine(keyed({}, { watch_next: `a${mark}b` })))).toEqual(refused('malformed-item'));
    }
    // Ordinary non-ASCII punctuation stays accepted.
    expect(parse(proposalLine(keyed({ dispatch: [{ lane: 'lane-1', reason: 'a — b ≈ c é' }] }))).ok).toBe(true);
  });

  it('accepts heading-style finding ids and drops and counts any other shape', () => {
    for (const id of ['2026-12-18 17:05 ET', 'finding-17', 'F_1.2']) {
      expect(parse(proposalLine(keyed({ acks: [{ id, reason: 'handled' }] }))).ok).toBe(true);
    }
    for (const id of [' leading', 'a\u034Fb', 'a\u202Eb', 'é', 'a\nb', 'a/b', '-x']) {
      const dropped = parse(proposalLine(keyed({ acks: [{ id, reason: 'handled' }] })));
      expect(dropped.ok && dropped.proposals.length === 0 && dropped.droppedAcks === 1, JSON.stringify(id)).toBe(true);
    }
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

  it('parses an optional one-line watch note from the proposal line', () => {
    const nul = String.fromCharCode(0);
    const note = `look${nul} at the queue first`;
    const result = parse(proposalLine(keyed({}, { watch_next: note })));

    expect(result).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: [],
      reasoning: '',
      watchNext: 'look at the queue first',
    });

    const credential = `sk${'-'}${'A'.repeat(24)}`;
    const withCredential = parse(proposalLine(keyed({}, { watch_next: `inspect ${credential}` })));
    expect(withCredential.ok).toBe(true);
    if (withCredential.ok) {
      expect(withCredential.watchNext).toBe(`inspect ${credential}`);
      const redacted = redactOrchestratorText(withCredential.watchNext ?? '', 4096);
      expect(redacted.text).not.toContain(credential);
    }

    expect(parse(proposalLine(keyed({}, { watch_next: 7 })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({}, { watch_next: 'first\nsecond' })))).toEqual(refused('malformed-item'));

  });

  it('parses the object keyed by kind that the prompt asks for, with empty lists and with one dispatch, through the real parser and decoder', () => {
    const empty = parse(`${PREFIX}{"dispatch":[],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[]}`);
    expect(empty).toEqual({
      ok: true,
      droppedAcks: 0,
      proposals: [],
      reasoning: '',
      watchNext: null,
    });

    const one = parse(`${PREFIX}{"dispatch":[{"lane":"LANE1","reason":"one line"}],"stop":[],"resume":[],"close":[],`
      + '"acks":[],"escalate_to_owner":[]}');
    expect(one.ok).toBe(true);
    if (one.ok) {
      expect(one.proposals).toEqual([
        { kind: 'dispatch', lane: 'LANE1', reason: 'one line' },
      ]);
      expect(one.watchNext).toBeNull();
    }
  });

  it('refuses any unknown key other than the watch note', () => {
    expect(parse(proposalLine(keyed({ merge: [] })))).toEqual(refused('unknown-key'));
    expect(parse(proposalLine(keyed({}, { watch_next: 'allowed' }))).ok).toBe(true);
  });

  it('parses recorded real model answers, spaced and compact, with every list and the watch note', () => {
    // Answers recorded from the tuned prompt (free text of the two largest replaced by neutral text; shapes and keys kept).
    const answers = {
      multiList: String.raw`SHADOW-PROPOSALS {"dispatch": [], "stop": [{"runId": "run-01MA2X26DBQ62VYGA4TVW9FW4H", "reason": "reason text 1"}], "resume": [{"runId": "run-01MA2DW01223MG59XFSG8HF3AE", "reason": "reason text 2"}, {"runId": "run-01MA2XJ40EFST0ND7HNQYRR4V2", "reason": "reason text 3"}, {"runId": "run-01MA4DS2EXFDR6V5B96ZFDHWZV", "reason": "reason text 4"}], "close": [], "acks": [{"id": "2026-12-18 14:05 ET (claude-shadow)", "reason": "reason text 5"}], "escalate_to_owner": [{"text": "owner question 6", "reason": "reason text 7"}, {"text": "owner question 8", "reason": "reason text 9"}, {"text": "owner question 10", "reason": "reason text 11"}]}`,
      eightStops: String.raw`SHADOW-PROPOSALS {"dispatch": [], "stop": [{"runId": "run-01MA589S3CPE45ATQ8KRGTJC0M", "reason": "reason text 1"}, {"runId": "run-01MA5KFAYPD06MM0XT0ZAAZYHH", "reason": "reason text 2"}, {"runId": "run-01MA5P0Y2DZ3FCZ6XN0MQBKNWR", "reason": "reason text 3"}, {"runId": "run-01MA5P1BJF00ZXXADCETFCGBAN", "reason": "reason text 4"}, {"runId": "run-01MA5P1QX1A1SP4DJ0SV1PK2JD", "reason": "reason text 5"}, {"runId": "run-01MA5Q5DVT8WCQFTP32W314ZWA", "reason": "reason text 6"}, {"runId": "run-01MA5QJZM2FNRDHTVFVGHK051Q", "reason": "reason text 7"}, {"runId": "run-01MA5RS87XB6BNB9E9M7W1GS4W", "reason": "reason text 8"}], "resume": [], "close": [], "acks": [{"id": "2026-12-18 19:05 ET", "reason": "reason text 9"}, {"id": "2026-12-18 18:05 ET", "reason": "reason text 10"}], "escalate_to_owner": [{"text": "owner question 11", "reason": "reason text 12"}, {"text": "owner question 13", "reason": "reason text 14"}]}`,
      watchOnly: String.raw`SHADOW-PROPOSALS {"dispatch":[],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[],"watch_next":"Release cycle recovery (next attempt ~03:24Z) and queued graceful stop on run-01MA60ZPNWPGR9XDJGSYJY46CM"}`,
      dispatchAndWatch: String.raw`SHADOW-PROPOSALS {"dispatch":[{"lane":"INV1S","reason":"sentinel fix: gate queued for host slot not an INV1 stall; paths free; uses one lane"}],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[],"watch_next":"5 gating runs, 4 merging runs with unread merge-enqueue intents, 2 approved orders without runs (agyseat-3, ot-domain-2), 2 held starts"}`,
      threeDispatches: String.raw`SHADOW-PROPOSALS {"dispatch":[{"lane":"AB-CB9H","reason":"work-execution fix for fixingWalkStep try/catch; conductor reliability, paths free, solstice capacity 14/18"},{"lane":"BA1","reason":"work-execution fix for brief-author refusal detail codes; conductor path, no deps, paths free"},{"lane":"BL02gfix","reason":"operator-coordination fix reading non-shadow auth requests; conductor-adjacent, no deps, paths free"}],"stop":[],"resume":[],"close":[],"acks":[],"escalate_to_owner":[],"watch_next":"run-01MA6DADA9D (ot-domain-2) at 88/135 min; two held starts; wo-fleet-v2-agyseat-3-1218x (113 min approved, no run); #2295 merge just entered merging"}`,
    };
    const run = (name: keyof typeof answers) => parse(`short reasoning line\n${answers[name]}`);

    // The recorded answer's one acknowledgement id is a header line with brackets: it is dropped and counted, and
    // the rest of the answer parses.
    const multi = run('multiList');
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.proposals.map((proposal) => proposal.kind)).toEqual([
        'stop', 'resume', 'resume', 'resume', 'escalateToOwner', 'escalateToOwner', 'escalateToOwner',
      ]);
      expect(multi.droppedAcks).toBe(1);
      expect(multi.watchNext).toBeNull();
    }

    const stops = run('eightStops');
    expect(stops.ok).toBe(true);
    if (stops.ok) {
      expect(stops.proposals.filter((proposal) => proposal.kind === 'stop')).toHaveLength(8);
      expect(stops.proposals).toHaveLength(12);
    }

    const watch = run('watchOnly');
    expect(watch.ok && watch.proposals.length === 0 && typeof watch.watchNext === 'string').toBe(true);

    const mixed = run('dispatchAndWatch');
    expect(mixed.ok && mixed.proposals.length === 1 && mixed.proposals[0]?.kind === 'dispatch').toBe(true);

    const three = run('threeDispatches');
    expect(three.ok && three.proposals.length === 3 && three.watchNext !== null).toBe(true);
  });

  it('drops only an acknowledgement whose id fails the shape and still refuses every other fault', () => {
    const good = { id: '2026-12-18 14:05 ET', reason: 'seen' };
    const bad = { id: 'header (with brackets) #1', reason: 'seen' };
    const mixed = parse(proposalLine(keyed({ acks: [bad, good, bad] })));
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.proposals).toEqual([{ kind: 'ackFinding', id: good.id, reason: good.reason }]);
      expect(mixed.droppedAcks).toBe(2);
    }
    // No other kind is dropped: a bad run id in a stop still refuses the answer.
    expect(parse(proposalLine(keyed({ stop: [{ runId: 'nope', reason: 'x' }] })))).toEqual(refused('malformed-item'));
    // An acknowledgement without an id, with a non-string id or with a bad reason still refuses the answer.
    expect(parse(proposalLine(keyed({ acks: [{ reason: 'x' }] })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({ acks: [{ id: 7, reason: 'x' }] })))).toEqual(refused('malformed-item'));
    expect(parse(proposalLine(keyed({ acks: [{ id: good.id, reason: '' }] })))).toEqual(refused('malformed-item'));
    // A dropped acknowledgement does not count toward the total.
    const many = Array.from({ length: 50 }, () => bad);
    const dropped = parse(proposalLine(keyed({ acks: many })));
    expect(dropped.ok && dropped.droppedAcks === 50 && dropped.proposals.length === 0).toBe(true);
  });

  it('drops and counts an acknowledgement with a misshapen id even when its reason is empty too, and refuses a non-object item', () => {
    const both = parse(proposalLine(keyed({ acks: [{ id: 'header (with brackets)', reason: '' }] })));
    expect(both.ok && both.proposals.length === 0 && both.droppedAcks === 1).toBe(true);
    const noReason = parse(proposalLine(keyed({ acks: [{ id: 'header (with brackets)' }] })));
    expect(noReason.ok && noReason.droppedAcks === 1).toBe(true);
    for (const item of [null, 'text', 7, ['id']]) {
      expect(parse(proposalLine(keyed({ acks: [item] })))).toEqual(refused('malformed-item'));
    }
  });
});
