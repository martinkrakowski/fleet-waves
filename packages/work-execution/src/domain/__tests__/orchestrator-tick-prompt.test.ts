import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { ORCHESTRATOR_TICK_PROMPT } from '../orchestrator-tick-prompt.js';
import {
  parseOrchestratorProposals,
  type OrchestratorProposalJsonDecoder,
} from '../orchestrator-proposal.js';

const PROPOSAL_PREFIX = 'SHADOW-PROPOSALS ';
const EXPECTED_SHA256 = '6210e002443fd150d8f84bc9b7f6ac82d235e62471a4ba255e5210c90e458b4f';
const KEY_LINE = /^ {3}- `([a-z_]+)`: /gm;
const RUN_ID = `run-${'A'.repeat(26)}`;
const WORK_ORDER_ID = 'wo-fleet-v2-tick-example';
const FINDING_ID = '2026-12-18 17:05 ET';

const VALID_ITEMS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  dispatch: Object.freeze({ lane: 'LANE1', reason: 'one line reason' }),
  stop: Object.freeze({ runId: RUN_ID, reason: 'one line reason' }),
  resume: Object.freeze({ runId: RUN_ID, reason: 'one line reason' }),
  close: Object.freeze({ workOrderId: WORK_ORDER_ID, as: 'stopped', reason: 'one line reason' }),
  acks: Object.freeze({ id: FINDING_ID, reason: 'one line reason' }),
  escalate_to_owner: Object.freeze({ text: 'one line question', reason: 'one line reason' }),
});

const decodeJson: OrchestratorProposalJsonDecoder = (payload: string): unknown => JSON.parse(payload);
const isProxy = (value: unknown): boolean => types.isProxy(value);

function parse(text: unknown): ReturnType<typeof parseOrchestratorProposals> {
  return parseOrchestratorProposals(text, decodeJson, isProxy);
}

/** Key names come from the prompt's own answer specification, never from a hardcoded copy. */
function wireKeys(): string[] {
  return [...ORCHESTRATOR_TICK_PROMPT.matchAll(KEY_LINE)].map((match) => match[1] ?? '');
}

function emptyAnswer(keys: readonly string[]): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  for (const key of keys) {
    answer[key] = key === 'watch_next' ? 'watch the next tick' : [];
  }
  return answer;
}

function oneItemEach(keys: readonly string[]): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  for (const key of keys) {
    if (key === 'watch_next') {
      answer[key] = 'watch the next tick';
    } else {
      const item = VALID_ITEMS[key];
      expect(item).toBeDefined();
      answer[key] = [{ ...item }];
    }
  }
  return answer;
}

function answerText(value: unknown): string {
  return `brief reasoning\n${PROPOSAL_PREFIX}${JSON.stringify(value)}`;
}

describe('ORCHESTRATOR_TICK_PROMPT', () => {
  it("parses the prompt's own example answer through the real parser", () => {
    const keys = wireKeys();
    expect(keys).toHaveLength(7);

    const empty = parse(answerText(emptyAnswer(keys)));
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.proposals).toEqual([]);
      expect(empty.watchNext).toBe('watch the next tick');
      expect(empty.droppedAcks).toBe(0);
    }

    const oneDispatch = emptyAnswer(keys);
    oneDispatch['dispatch'] = [{ ...VALID_ITEMS['dispatch'] }];
    const dispatch = parse(answerText(oneDispatch));
    expect(dispatch.ok).toBe(true);
    if (dispatch.ok) {
      expect(dispatch.proposals).toEqual([
        { kind: 'dispatch', lane: 'LANE1', reason: 'one line reason' },
      ]);
      expect(dispatch.droppedAcks).toBe(0);
    }

    const everyKey = oneItemEach(keys);
    const full = parse(answerText(everyKey));
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.proposals.map((proposal) => proposal.kind)).toEqual([
        'dispatch', 'stop', 'resume', 'close', 'ackFinding', 'escalateToOwner',
      ]);
      expect(full.watchNext).toBe('watch the next tick');
      expect(full.droppedAcks).toBe(0);
    }

    const bracketed = oneItemEach(keys);
    bracketed['acks'] = [{ id: '[2026-12-18 17:05 ET]', reason: 'one line reason' }];
    const dropped = parse(answerText(bracketed));
    expect(dropped.ok).toBe(true);
    if (dropped.ok) {
      expect(dropped.proposals.map((proposal) => proposal.kind)).toEqual([
        'dispatch', 'stop', 'resume', 'close', 'escalateToOwner',
      ]);
      expect(dropped.droppedAcks).toBe(1);
    }

    const otherKeys = emptyAnswer(keys);
    delete otherKeys['stop'];
    otherKeys['stops'] = [];
    expect(parse(answerText(otherKeys))).toEqual({ ok: false, reason: 'unknown-key' });
  });

  it('carries the prompt text with its unknown-facts and well-over rules', () => {
    const digest = createHash('sha256').update(ORCHESTRATOR_TICK_PROMPT, 'utf8').digest('hex');
    expect(digest).toBe(EXPECTED_SHA256);
    expect(ORCHESTRATOR_TICK_PROMPT.endsWith('\n')).toBe(false);
    expect(ORCHESTRATOR_TICK_PROMPT).toContain('## Unknown facts');
    expect(ORCHESTRATOR_TICK_PROMPT).toContain('WELL-OVER');
    expect(ORCHESTRATOR_TICK_PROMPT).toContain(PROPOSAL_PREFIX);
  });

  it('names no host and no script in the prompt', () => {
    for (const forbidden of ['/home/', 'ssh ', '.sh', '.py']) {
      expect(ORCHESTRATOR_TICK_PROMPT).not.toContain(forbidden);
    }
  });

  it('asks acknowledgements by the id= value of a finding line', () => {
    expect(ORCHESTRATOR_TICK_PROMPT).toContain('id=');
    expect(ORCHESTRATOR_TICK_PROMPT).toContain('finding id=');

    const valid = parse(answerText(oneItemEach(wireKeys())));
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.proposals).toContainEqual({
        kind: 'ackFinding', id: FINDING_ID, reason: 'one line reason',
      });
      expect(valid.droppedAcks).toBe(0);
    }

    const invalid = oneItemEach(wireKeys());
    invalid['acks'] = [{ id: '[not a finding]', reason: 'one line reason' }];
    const dropped = parse(answerText(invalid));
    expect(dropped.ok).toBe(true);
    if (dropped.ok) {
      expect(dropped.proposals.some((proposal) => proposal.kind === 'ackFinding')).toBe(false);
      expect(dropped.droppedAcks).toBe(1);
    }
  });
});
