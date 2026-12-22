import { describe, expect, it, vi } from 'vitest';

import type {
  OwnerQuestionAnswerRecord,
  OwnerQuestionRecordInput,
} from '../owner-question-records.js';
import { OWNER_QUESTION_RECORD_VERSION } from '../owner-question-records.js';
import { OwnerQuestion, sameOwnerQuestionAsk } from '../entities/OwnerQuestion.js';

/** A parked run's question: two-way, unlinked and carrying a stop option. */
function parkedRecord(
  overrides: Partial<OwnerQuestionRecordInput> = {},
): OwnerQuestionRecordInput {
  return {
    questionId: 'park-question:q-1',
    revision: 1,
    askedBy: 'orchestrator',
    title: 'The parked run waits for a decision',
    body: 'Nobody answered yet; say what happens at expiry.',
    options: [
      { id: 'stop', label: 'Stop', consequence: 'The run stays parked.' },
      { id: 'resume', label: 'Resume', consequence: 'The run continues.' },
    ],
    recommendation: { optionId: 'stop', because: 'Stopping is reversible.' },
    doorKind: 'two-way',
    linkedRequestId: null,
    blocks: [{ kind: 'lane', ref: 'lane-7' }],
    state: 'open',
    askedAt: '2026-10-16T10:00:00.000Z',
    expiresAt: null,
    answer: null,
    acknowledgement: null,
    ...overrides,
  };
}

function defaultAnswerRecord(
  overrides: Partial<OwnerQuestionAnswerRecord> = {},
): OwnerQuestionAnswerRecord {
  return {
    shape: 'answer',
    optionId: 'stop',
    text: null,
    reason: null,
    questionRevision: 1,
    answeredVia: 'default',
    answeredAt: '2026-10-16T11:00:00.000Z',
    sessionId: null,
    actor: 'default-rule',
    ...overrides,
  };
}

/** A parked question already answered by applying its own default answer. */
function answeredWithDefault(
  overrides: Partial<OwnerQuestionRecordInput> = {},
): OwnerQuestionRecordInput {
  return parkedRecord({
    state: 'answered',
    expiresAt: '2026-10-16T10:30:00.000Z',
    defaultAnswer: { optionId: 'stop', atExpiry: 'apply' },
    answer: defaultAnswerRecord(),
    ...overrides,
  });
}

describe('OwnerQuestion default answer', () => {
  it('reads and writes back a record without a default answer unchanged', () => {
    const input = parkedRecord();
    const record = OwnerQuestion.fromRecord(input).toRecord();

    expect(record.defaultAnswer).toBeUndefined();
    expect(record).toStrictEqual({
      ...input,
      schemaVersion: OWNER_QUESTION_RECORD_VERSION,
      audience: 'owner-only',
    });
  });

  it('accepts an applied default only for stopping a parked run', () => {
    const accepted = OwnerQuestion.fromRecord(
      parkedRecord({ defaultAnswer: { optionId: 'stop', atExpiry: 'apply' } }),
    );
    expect(accepted.toRecord().defaultAnswer).toStrictEqual({
      optionId: 'stop',
      atExpiry: 'apply',
    });

    const notParked = parkedRecord({
      questionId: 'q-1',
      defaultAnswer: { optionId: 'stop', atExpiry: 'apply' },
    });
    expect(() => OwnerQuestion.fromRecord(notParked)).toThrow(
      /apply is allowed only for stopping a parked run/,
    );

    const otherOption = parkedRecord({
      defaultAnswer: { optionId: 'resume', atExpiry: 'apply' },
    });
    expect(() => OwnerQuestion.fromRecord(otherOption)).toThrow(
      /apply is allowed only for stopping a parked run/,
    );

    const escalated = OwnerQuestion.fromRecord(
      parkedRecord({ defaultAnswer: { optionId: 'resume', atExpiry: 'escalate' } }),
    );
    expect(escalated.toRecord().defaultAnswer).toStrictEqual({
      optionId: 'resume',
      atExpiry: 'escalate',
    });
  });

  it('refuses an applied default on a one-way or linked question', () => {
    const oneWay = parkedRecord({
      doorKind: 'one-way',
      linkedRequestId: 'request-9',
      defaultAnswer: { optionId: 'stop', atExpiry: 'apply' },
    });
    expect(() => OwnerQuestion.fromRecord(oneWay)).toThrow(
      /apply is allowed only for stopping a parked run/,
    );

    const linkedTwoWay = parkedRecord({
      linkedRequestId: 'request-9',
      defaultAnswer: { optionId: 'stop', atExpiry: 'apply' },
    });
    expect(() => OwnerQuestion.fromRecord(linkedTwoWay)).toThrow(
      /two-way must not carry a linkedRequestId/,
    );
  });

  it('refuses a default answer that names no option of the question', () => {
    const unknownOption = parkedRecord({
      defaultAnswer: { optionId: 'missing', atExpiry: 'escalate' },
    });
    expect(() => OwnerQuestion.fromRecord(unknownOption)).toThrow(
      /defaultAnswer names an option that is not one of the options/,
    );
  });

  it('refuses a malformed default answer without running its getter', () => {
    const getter = vi.fn(() => 'stop');
    const accessor = {
      ...parkedRecord(),
      defaultAnswer: {
        get optionId() {
          return getter();
        },
        atExpiry: 'escalate',
      },
    } as unknown as OwnerQuestionRecordInput;
    expect(() => OwnerQuestion.fromRecord(accessor)).toThrow(/defaultAnswer must be an object/);
    expect(getter).not.toHaveBeenCalled();

    const extraKey = {
      ...parkedRecord(),
      defaultAnswer: { optionId: 'stop', atExpiry: 'escalate', extra: true },
    } as unknown as OwnerQuestionRecordInput;
    expect(() => OwnerQuestion.fromRecord(extraKey)).toThrow(/defaultAnswer must be an object/);

    const unknownExpiry = {
      ...parkedRecord(),
      defaultAnswer: { optionId: 'stop', atExpiry: 'later' },
    } as unknown as OwnerQuestionRecordInput;
    expect(() => OwnerQuestion.fromRecord(unknownExpiry)).toThrow(/atExpiry is not one of/);

    const notAnObject = {
      ...parkedRecord(),
      defaultAnswer: ['stop', 'escalate'],
    } as unknown as OwnerQuestionRecordInput;
    expect(() => OwnerQuestion.fromRecord(notAnObject)).toThrow(/defaultAnswer must be an object/);
  });

  it('records an applied default with its own actor and never as the owner', () => {
    const entity = OwnerQuestion.fromRecord(answeredWithDefault());
    expect(entity.toRecord().answer?.actor).toBe('default-rule');

    const asOwner = answeredWithDefault({ answer: defaultAnswerRecord({ actor: 'owner' }) });
    expect(() => OwnerQuestion.fromRecord(asOwner)).toThrow(
      /default answer requires actor default-rule/,
    );

    const asAgent = answeredWithDefault({
      answer: defaultAnswerRecord({ actor: 'agent:helper' }),
    });
    expect(() => OwnerQuestion.fromRecord(asAgent)).toThrow(
      /default answer requires actor default-rule/,
    );

    const asNobody = answeredWithDefault({ answer: defaultAnswerRecord({ actor: undefined }) });
    expect(() => OwnerQuestion.fromRecord(asNobody)).toThrow(
      /default answer requires actor default-rule/,
    );

    const defaultRuleElsewhere = answeredWithDefault({
      answer: defaultAnswerRecord({ answeredVia: 'web' }),
    });
    expect(() => OwnerQuestion.fromRecord(defaultRuleElsewhere)).toThrow(
      /default-rule requires answeredVia default/,
    );
  });

  it('refuses a default answer that could not have fired at expiry', () => {
    const noExpiry = answeredWithDefault({ expiresAt: null });
    expect(() => OwnerQuestion.fromRecord(noExpiry)).toThrow(
      /via default requires expiresAt at or before answer answeredAt/,
    );

    const answeredBeforeExpiry = answeredWithDefault({
      expiresAt: '2026-10-16T11:30:00.000Z',
    });
    expect(() => OwnerQuestion.fromRecord(answeredBeforeExpiry)).toThrow(
      /via default requires expiresAt at or before answer answeredAt/,
    );

    const answeredAtExpiry = answeredWithDefault({
      expiresAt: '2026-10-16T11:00:00.000Z',
    });
    expect(OwnerQuestion.fromRecord(answeredAtExpiry).toRecord().answer?.answeredVia).toBe(
      'default',
    );
  });

  it('refuses the default route when the record escalates at expiry', () => {
    const escalated = answeredWithDefault({
      defaultAnswer: { optionId: 'stop', atExpiry: 'escalate' },
    });
    expect(() => OwnerQuestion.fromRecord(escalated)).toThrow(
      /via default requires a defaultAnswer applied at expiry/,
    );

    const absent = answeredWithDefault({ defaultAnswer: undefined });
    expect(() => OwnerQuestion.fromRecord(absent)).toThrow(
      /via default requires a defaultAnswer applied at expiry/,
    );
  });

  it('finds a stored question again when only the default answer differs', () => {
    const stored = OwnerQuestion.fromRecord(parkedRecord()).toRecord();
    const withEscalate = OwnerQuestion.fromRecord(
      parkedRecord({ defaultAnswer: { optionId: 'resume', atExpiry: 'escalate' } }),
    ).toRecord();
    const withApply = OwnerQuestion.fromRecord(
      parkedRecord({ defaultAnswer: { optionId: 'stop', atExpiry: 'apply' } }),
    ).toRecord();

    expect(sameOwnerQuestionAsk(stored, withEscalate)).toBe(true);
    expect(sameOwnerQuestionAsk(stored, withApply)).toBe(true);
    expect(sameOwnerQuestionAsk(withEscalate, withApply)).toBe(true);

    const otherAsk = OwnerQuestion.fromRecord(
      parkedRecord({ title: 'Another question' }),
    ).toRecord();
    expect(sameOwnerQuestionAsk(stored, otherAsk)).toBe(false);
  });
});
