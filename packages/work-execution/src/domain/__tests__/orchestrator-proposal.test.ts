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

function proposalLine(value: unknown): string {
  return PREFIX + JSON.stringify(value);
}

function answer(value: unknown): string {
  return `brief reasoning\n${proposalLine(value)}`;
}

describe('parseOrchestratorProposals', () => {
  it('parses each of the six proposal kinds from the final line', () => {
    const result = parseOrchestratorProposals(answer([
      { kind: 'dispatch', lane: 'lane-1', reason: 'dispatch the next unit' },
      { kind: 'stop', runId: RUN_ID, reason: 'stop the active run' },
      { kind: 'resume', runId: RUN_ID, reason: 'resume the parked run' },
      { kind: 'close', workOrderId: WORK_ORDER_ID, as: 'stopped', reason: 'close the work order' },
      { kind: 'acks', id: 'finding-17', reason: 'acknowledge the finding' },
      { kind: 'escalate_to_owner', text: 'owner decision required', reason: 'escalate safely' },
    ]), decodeJson, isProxy);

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
      proposals: expected,
      reasoning: 'brief reasoning\n',
    });
  });

  it('parser refuses a missing, repeated, misplaced or malformed proposal line', () => {
    expect(parseOrchestratorProposals('reasoning only', decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'no-proposal-line',
    });
    expect(parseOrchestratorProposals(
      `${proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'first' })}\n${proposalLine({ kind: 'stop', runId: RUN_ID, reason: 'second' })}`,
      decodeJson,
      isProxy,
    )).toEqual({
      ok: false,
      reason: 'multiple-proposal-lines',
    });
    expect(parseOrchestratorProposals(
      `${proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'not final' })}\nnot the final line`,
      decodeJson,
      isProxy,
    )).toEqual({
      ok: false,
      reason: 'no-proposal-line',
    });
    expect(parseOrchestratorProposals(`${PREFIX}{not-json`, decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-json',
    });
  });

  it('parser refuses a verb outside the six kinds', () => {
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'merge',
      reason: 'not an allowed verb',
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'has an extra field',
      admin: true,
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
    expect(parseOrchestratorProposals(
      `${PREFIX}{"kind":"dispatch","lane":"lane-1","reason":"safe","__proto__":{"polluted":true}}`,
      decodeJson,
      isProxy,
    )).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
  });

  it('parser refuses a malformed id, an over-long reason and too many items', () => {
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'not a lane!',
      reason: 'bad lane',
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 17,
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'stop',
      runId: 'run-not-the-right-shape',
      reason: 'bad run id',
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'close',
      workOrderId: 'wo-other-parser-test',
      as: 'stopped',
      reason: 'bad work order id',
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'close',
      workOrderId: WORK_ORDER_ID,
      as: 'merged',
      reason: 'merge is not a proposal',
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'first line\nsecond line',
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'x'.repeat(201),
    }), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'too-long',
    });

    const tooMany = Array.from({ length: MAX_ORCHESTRATOR_PROPOSAL_ITEMS + 1 }, () => ({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'one too many',
    }));
    expect(parseOrchestratorProposals(proposalLine(tooMany), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
  });

  it('refuses a getter, Proxy or non-plain parser input', () => {
    let getterCalls = 0;
    const withGetter = Object.defineProperty({}, 'text', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'must not run' });
      },
    });
    expect(parseOrchestratorProposals(withGetter, decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-input',
    });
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
    expect(parseOrchestratorProposals(proxied, decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'malformed-input',
    });
    expect(proxyTraps).toBe(0);

    for (const wrongInput of [null, undefined, 7, true, [], { length: 1, 0: 'array-like' }, new Date(0)]) {
      expect(parseOrchestratorProposals(wrongInput, decodeJson, isProxy)).toEqual({
        ok: false,
        reason: 'malformed-input',
      });
    }

    expect(parseOrchestratorProposals('x'.repeat(MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH + 1), decodeJson, isProxy)).toEqual({
      ok: false,
      reason: 'too-long',
    });
  });

  it('caps reasoning at 64 KiB and accepts one proposal object or an empty list', () => {
    const longReasoning = 'r'.repeat(MAX_ORCHESTRATOR_REASONING_LENGTH + 100);
    const result = parseOrchestratorProposals(
      `${longReasoning}\n${proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'bounded' })}`,
      decodeJson,
      isProxy,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.reasoning).toHaveLength(MAX_ORCHESTRATOR_REASONING_LENGTH);
      expect(result.proposals).toHaveLength(1);
    }

    expect(parseOrchestratorProposals(proposalLine([]), decodeJson, isProxy)).toEqual({
      ok: true,
      proposals: [],
      reasoning: '',
    });
  });

  it('delegates the JSON decode to the injected boundary decoder and maps its throw to malformed-json', () => {
    let decodeCalls = 0;
    const throwingDecoder: OrchestratorProposalJsonDecoder = () => {
      decodeCalls += 1;
      throw new SyntaxError('not json');
    };
    expect(parseOrchestratorProposals(
      proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'will be decoded' }),
      throwingDecoder,
      isProxy,
    )).toEqual({
      ok: false,
      reason: 'malformed-json',
    });
    // The pure parser invokes the injected decoder exactly once and never calls
    // into the runtime JSON parser itself (it has no reachable JSON.parse).
    expect(decodeCalls).toBe(1);
  });

  it('refuses a Proxy returned by the decoder without running any trap', () => {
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
    const line = proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'proxy' });
    for (const decoded of [hostile({}), hostile([]), [hostile({})], { nested: hostile({}) }]) {
      expect(parseOrchestratorProposals(line, () => decoded, isProxy)).toEqual({
        ok: false,
        reason: 'malformed-item',
      });
    }
    expect(traps).toBe(0);
  });

  it('requires a real detector and a decoder, and maps a throwing detector to a refusal', () => {
    const line = proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'x' });
    const missing = undefined as unknown as typeof isProxy;
    expect(parseOrchestratorProposals(line, decodeJson, missing)).toEqual({
      ok: false,
      reason: 'malformed-input',
    });
    const throwing = (): boolean => {
      throw new Error('detector failed');
    };
    const result = parseOrchestratorProposals(line, decodeJson, throwing);
    expect(result.ok).toBe(false);
  });
});
