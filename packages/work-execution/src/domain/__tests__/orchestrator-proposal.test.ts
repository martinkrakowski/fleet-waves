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
    ]), decodeJson);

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
    expect(parseOrchestratorProposals('reasoning only', decodeJson)).toEqual({
      ok: false,
      reason: 'no-proposal-line',
    });
    expect(parseOrchestratorProposals(
      `${proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'first' })}\n${proposalLine({ kind: 'stop', runId: RUN_ID, reason: 'second' })}`,
      decodeJson,
    )).toEqual({
      ok: false,
      reason: 'multiple-proposal-lines',
    });
    expect(parseOrchestratorProposals(
      `${proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'not final' })}\nnot the final line`,
      decodeJson,
    )).toEqual({
      ok: false,
      reason: 'no-proposal-line',
    });
    expect(parseOrchestratorProposals(`${PREFIX}{not-json`, decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-json',
    });
  });

  it('parser refuses a verb outside the six kinds', () => {
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'merge',
      reason: 'not an allowed verb',
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'has an extra field',
      admin: true,
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
    expect(parseOrchestratorProposals(
      `${PREFIX}{"kind":"dispatch","lane":"lane-1","reason":"safe","__proto__":{"polluted":true}}`,
      decodeJson,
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
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 17,
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'stop',
      runId: 'run-not-the-right-shape',
      reason: 'bad run id',
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'close',
      workOrderId: 'wo-other-parser-test',
      as: 'stopped',
      reason: 'bad work order id',
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'close',
      workOrderId: WORK_ORDER_ID,
      as: 'merged',
      reason: 'merge is not a proposal',
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'first line\nsecond line',
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-item',
    });
    expect(parseOrchestratorProposals(proposalLine({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'x'.repeat(201),
    }), decodeJson)).toEqual({
      ok: false,
      reason: 'too-long',
    });

    const tooMany = Array.from({ length: MAX_ORCHESTRATOR_PROPOSAL_ITEMS + 1 }, () => ({
      kind: 'dispatch',
      lane: 'lane-1',
      reason: 'one too many',
    }));
    expect(parseOrchestratorProposals(proposalLine(tooMany), decodeJson)).toEqual({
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
    expect(parseOrchestratorProposals(withGetter, decodeJson)).toEqual({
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
    expect(parseOrchestratorProposals(proxied, decodeJson)).toEqual({
      ok: false,
      reason: 'malformed-input',
    });
    expect(proxyTraps).toBe(0);

    for (const wrongInput of [null, undefined, 7, true, [], { length: 1, 0: 'array-like' }, new Date(0)]) {
      expect(parseOrchestratorProposals(wrongInput, decodeJson)).toEqual({
        ok: false,
        reason: 'malformed-input',
      });
    }

    expect(parseOrchestratorProposals('x'.repeat(MAX_ORCHESTRATOR_PROPOSAL_INPUT_LENGTH + 1), decodeJson)).toEqual({
      ok: false,
      reason: 'too-long',
    });
  });

  it('caps reasoning at 64 KiB and accepts one proposal object or an empty list', () => {
    const longReasoning = 'r'.repeat(MAX_ORCHESTRATOR_REASONING_LENGTH + 100);
    const result = parseOrchestratorProposals(
      `${longReasoning}\n${proposalLine({ kind: 'dispatch', lane: 'lane-1', reason: 'bounded' })}`,
      decodeJson,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.reasoning).toHaveLength(MAX_ORCHESTRATOR_REASONING_LENGTH);
      expect(result.proposals).toHaveLength(1);
    }

    expect(parseOrchestratorProposals(proposalLine([]), decodeJson)).toEqual({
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
    )).toEqual({
      ok: false,
      reason: 'malformed-json',
    });
    // The pure parser invokes the injected decoder exactly once and never calls
    // into the runtime JSON parser itself (it has no reachable JSON.parse).
    expect(decodeCalls).toBe(1);
  });
});