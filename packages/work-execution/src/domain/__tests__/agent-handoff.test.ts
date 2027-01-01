/**
 * Behaviour and hostile-input tests for the pure agent handoff domain module.
 *
 * Every request is untrusted: the reader never throws, every refusal is a typed
 * reason token that names no rejected value, and the admission and append
 * decisions are pure functions of their arguments (no clock, no store, no count
 * of their own).
 *
 * Strength notes (a test that a constant or an identity function would also
 * pass proves nothing, so each one names the behaviour it pins):
 * - the refusal tests are paired with the accepted case: a reader that refused
 *   everything would pass them, so `accepts a valid request and returns it
 *   frozen` must also hold;
 * - the key test asserts the exact key text and a round trip, not only that
 *   something came back;
 * - the admission test asserts one distinct reason per cap and the order the
 *   caps are checked in;
 * - the append test asserts the exact refusal reason, digest and detail of
 *   every branch.
 *
 * Hostile input: the reader answers every case below with a typed refusal
 * (`handoff-invalid-request` or `handoff-payload-oversized`) and never throws
 * a named error, so a thrown error fails the test that pins the case:
 * - a null or an undefined input, and every other non-object root:
 *   `refuses a null or non-object request without throwing`;
 * - an array hole, an unknown kind and a throwing getter (the getter never
 *   runs): `refuses a sparse array, an unknown kind and a throwing getter`;
 * - a secret-shaped id, subject id or text (the refusal names no value):
 *   `refuses a secret-shaped id and never echoes it`;
 * - a proxy, a prototype-polluting key, a wrong primitive type in either
 *   direction and a non-iterable where an array is declared:
 *   `refuses a Proxy, a prototype-polluting key and a wrong primitive type`;
 * - an array-like subject-id field with a lying length, and a real array of
 *   17 subject ids: `refuses an array-like subject-id field and an over-long
 *   subject-id list`;
 * - an over-sized text and an over-long id:
 *   `refuses an over-sized text and an over-long id`;
 * - an over-wide record, whose values are never read:
 *   `refuses an over-wide record before any of its values is read`;
 * - a missing or throwing detector:
 *   `refuses a request when the proxy detector is missing or throws`.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  AGENT_HANDOFF_ENTRY_VERSION,
  AGENT_HANDOFF_KINDS,
  AGENT_HANDOFF_LIMITS,
  AGENT_HANDOFF_REFUSALS,
  agentHandoffKey,
  decideAgentHandoffAppend,
  evaluateAgentHandoffAdmission,
  parseAgentHandoffKey,
  readAgentHandoffRequest,
  type AgentHandoffAdmissionFacts,
  type AgentHandoffEntryRecord,
  type AgentHandoffRequest,
} from '../agent-handoff.js';

const IS_PROXY = types.isProxy;

/** A valid lane run id: `run-` plus a Crockford base32 ULID. */
const RUN_ID = 'run-01MB7GN8RYTEYDCTCY7PTHCCNP';

/** A credential-shaped id, assembled at run time so no secret shape is written down. */
const SECRET_ID = ['gh', 'p', '_', 'A'.repeat(24)].join('');

/** A credential-shaped text, assembled at run time from fragments. */
const SECRET_TEXT = ['sk', '-', 'A'.repeat(24)].join('');

/** A request digest: 64 lowercase hex characters. */
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

/** A valid payload; `overrides` replace single fields. */
function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    senderId: 'agent-1',
    targetId: 'agent-2',
    subjectIds: ['subject-1'],
    text: 'the gate failed on the fixture check',
    ...overrides,
  };
}

/** A valid request; `overrides` replace single fields of the request. */
function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'handoff',
    runId: RUN_ID,
    depth: 0,
    payload: validPayload(),
    ...overrides,
  };
}

/** The accepted request of a valid input, or a thrown error when it is refused. */
function acceptedRequest(overrides: Record<string, unknown> = {}): AgentHandoffRequest {
  const read = readAgentHandoffRequest(validRequest(overrides), IS_PROXY);
  expect(read.ok).toBe(true);
  if (!read.ok) {
    throw new Error(`expected an accepted request, got ${read.reason}`);
  }
  return read.request;
}

/** The admission facts of a lane that is idle and under every cap. */
function facts(overrides: Partial<AgentHandoffAdmissionFacts> = {}): AgentHandoffAdmissionFacts {
  return {
    messagesInRun: 0,
    messagesInWindow: 0,
    targetBusy: false,
    ...overrides,
  };
}

/** A journal entry; `overrides` replace single fields. */
function entry(overrides: Partial<AgentHandoffEntryRecord> = {}): AgentHandoffEntryRecord {
  return {
    version: AGENT_HANDOFF_ENTRY_VERSION,
    entryId: '01MB7GN8RYTEYDCTCY7PTHCCNP',
    kind: 'intent',
    key: `${RUN_ID}/handoff/1`,
    runId: RUN_ID,
    recordedAtIso: '2026-12-31T08:30:00Z',
    mode: 'handoff',
    depth: 0,
    payload: null,
    outcome: null,
    reasonCode: null,
    requestDigest: null,
    ...overrides,
  };
}

describe('readAgentHandoffRequest', () => {
  it('refuses a null or non-object request without throwing', () => {
    const inputs: unknown[] = [
      null,
      undefined,
      0,
      7,
      'handoff',
      true,
      Symbol('handoff'),
      () => 1,
      [],
      [validRequest()],
    ];
    for (const input of inputs) {
      const read = readAgentHandoffRequest(input, IS_PROXY);
      expect(read).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    }
  });

  it('refuses a sparse array, an unknown kind and a throwing getter', () => {
    // A hole inside the subject-id array: the kernel refuses the sparse array.
    const sparse: unknown[] = new Array<unknown>(2);
    sparse[1] = 'subject-2';
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ subjectIds: sparse }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });

    // A kind outside the three declared modes.
    for (const kind of ['broadcast', 'Handoff', '', 'assign ', 'inbox ']) {
      expect(readAgentHandoffRequest(validRequest({ kind }), IS_PROXY)).toEqual({
        ok: false,
        reason: 'handoff-invalid-request',
      });
    }

    // A throwing getter: the kernel reads the descriptor, so the getter never runs.
    let getterRuns = 0;
    const hostile = validRequest();
    Object.defineProperty(hostile, 'kind', {
      get() {
        getterRuns += 1;
        throw new Error('the getter must never run');
      },
      enumerable: true,
      configurable: true,
    });
    expect(readAgentHandoffRequest(hostile, IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    expect(getterRuns).toBe(0);
  });

  it('refuses a secret-shaped id and never echoes it', () => {
    const read = readAgentHandoffRequest(
      validRequest({ payload: validPayload({ senderId: SECRET_ID }) }),
      IS_PROXY,
    );
    expect(read).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    // The refusal carries the reason token only: no rejected value, no field
    // name, no path and no detail.
    expect(Object.keys(read)).toEqual(['ok', 'reason']);
    expect(JSON.stringify(read)).not.toContain(SECRET_ID);
    expect(JSON.stringify(read)).not.toContain('senderId');

    // A secret-shaped subject id and a secret-shaped text are refused the same way.
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ subjectIds: [SECRET_ID] }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    const textRead = readAgentHandoffRequest(
      validRequest({ payload: validPayload({ text: SECRET_TEXT }) }),
      IS_PROXY,
    );
    expect(textRead).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    expect(JSON.stringify(textRead)).not.toContain(SECRET_TEXT);
  });

  it('accepts a valid request and returns it frozen', () => {
    const input = validRequest();
    const read = readAgentHandoffRequest(input, IS_PROXY);
    expect(read).toEqual({
      ok: true,
      request: {
        kind: 'handoff',
        runId: RUN_ID,
        depth: 0,
        payload: {
          senderId: 'agent-1',
          targetId: 'agent-2',
          subjectIds: ['subject-1'],
          text: 'the gate failed on the fixture check',
        },
      },
    });
    if (!read.ok) {
      throw new Error('expected an accepted request');
    }
    expect(Object.isFrozen(read.request)).toBe(true);
    expect(Object.isFrozen(read.request.payload)).toBe(true);
    expect(Object.isFrozen(read.request.payload.subjectIds)).toBe(true);
    // The returned values are new: the caller's objects are never handed back.
    expect(read.request).not.toBe(input);
    expect(read.request.payload).not.toBe(input['payload']);
    expect(read.request.payload.subjectIds).not.toBe(
      (input['payload'] as Record<string, unknown>)['subjectIds'],
    );
    // Every declared mode is accepted.
    for (const kind of AGENT_HANDOFF_KINDS) {
      expect(readAgentHandoffRequest(validRequest({ kind }), IS_PROXY).ok).toBe(true);
    }
  });

  it('refuses a Proxy, a prototype-polluting key and a wrong primitive type', () => {
    // A Proxy wrapping a valid-looking record.
    expect(readAgentHandoffRequest(new Proxy(validRequest(), {}), IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    // Prototype-polluting keys.
    const polluted = validRequest();
    Object.defineProperty(polluted, '__proto__', {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(readAgentHandoffRequest(polluted, IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    expect(readAgentHandoffRequest({ ...validRequest(), constructor: 'x' }, IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    expect(readAgentHandoffRequest({ ...validRequest(), prototype: 'x' }, IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    // A wrong primitive type in either direction: a number where a string is
    // declared, a string where a number is declared, a string where an array
    // is declared and a non-iterable where an array is declared.
    expect(readAgentHandoffRequest(validRequest({ runId: 7 }), IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    expect(readAgentHandoffRequest(validRequest({ depth: '0' }), IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ senderId: 7 }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ text: 7 }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ subjectIds: 'subject-1' }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ subjectIds: 42 }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ subjectIds: {} }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
  });

  it('refuses an array-like subject-id field and an over-long subject-id list', () => {
    // An array-like object with a lying length is not an array.
    expect(
      readAgentHandoffRequest(
        validRequest({ payload: validPayload({ subjectIds: { length: 2, 0: 'subject-1' } }) }),
        IS_PROXY,
      ),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    // An array-like object with an enormous length is refused without reading it.
    expect(
      readAgentHandoffRequest(
        validRequest({ payload: validPayload({ subjectIds: { length: 1_000_000 } }) }),
        IS_PROXY,
      ),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    // A real array of 17 subject ids is over the cap.
    const many = Array.from({ length: 17 }, (_unused, index) => `subject-${index}`);
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ subjectIds: many }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-payload-oversized' });
    // Exactly the cap is accepted.
    const sixteen = Array.from({ length: 16 }, (_unused, index) => `subject-${index}`);
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ subjectIds: sixteen }) }), IS_PROXY).ok,
    ).toBe(true);
  });

  it('refuses an over-sized text and an over-long id', () => {
    // A text over the byte cap is over-sized.
    const longText = 'a'.repeat(AGENT_HANDOFF_LIMITS.maxTextBytes + 1);
    expect(readAgentHandoffRequest(validRequest({ payload: validPayload({ text: longText }) }), IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-payload-oversized',
    });
    // A text under the character cap but over the byte cap is over-sized too.
    const multiByteText = 'ä'.repeat(AGENT_HANDOFF_LIMITS.maxTextBytes);
    expect(
      readAgentHandoffRequest(validRequest({ payload: validPayload({ text: multiByteText }) }), IS_PROXY),
    ).toEqual({ ok: false, reason: 'handoff-payload-oversized' });
    // An id of 129 characters is refused as invalid, not as over-sized.
    expect(
      readAgentHandoffRequest(
        validRequest({ payload: validPayload({ senderId: 'a'.repeat(129) }) }),
        IS_PROXY,
      ),
    ).toEqual({ ok: false, reason: 'handoff-invalid-request' });
    // An id of exactly 128 characters is accepted.
    expect(
      readAgentHandoffRequest(
        validRequest({ payload: validPayload({ senderId: 'a'.repeat(128) }) }),
        IS_PROXY,
      ).ok,
    ).toBe(true);
  });

  it('refuses an over-wide record before any of its values is read', () => {
    let getterRuns = 0;
    const wide = validRequest();
    for (let index = 0; index < 20; index += 1) {
      Object.defineProperty(wide, `extra-${index}`, {
        get() {
          getterRuns += 1;
          return 'x';
        },
        enumerable: true,
        configurable: true,
      });
    }
    expect(readAgentHandoffRequest(wide, IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    expect(getterRuns).toBe(0);
  });

  it('refuses a request when the proxy detector is missing or throws', () => {
    // The detector is a required argument: there is no default and no fallback.
    expect(readAgentHandoffRequest(validRequest(), undefined as unknown as typeof IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    const throwing = (): boolean => {
      throw new Error('the detector must never decide the outcome');
    };
    expect(readAgentHandoffRequest(validRequest(), throwing as unknown as typeof IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
  });

  it('reads a depth above the cap and leaves the refusal to the admission', () => {
    // The read accepts depth 3; the admission refuses it.
    const deep = acceptedRequest({ depth: 3 });
    expect(deep.depth).toBe(3);
    // A negative or fractional depth is refused by the read.
    expect(readAgentHandoffRequest(validRequest({ depth: -1 }), IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
    expect(readAgentHandoffRequest(validRequest({ depth: 1.5 }), IS_PROXY)).toEqual({
      ok: false,
      reason: 'handoff-invalid-request',
    });
  });
});

describe('agentHandoffKey and parseAgentHandoffKey', () => {
  it('builds and parses the handoff key and refuses a malformed one', () => {
    const built = agentHandoffKey(RUN_ID, 1);
    expect(built).toEqual({ ok: true, key: `${RUN_ID}/handoff/1` });
    expect(parseAgentHandoffKey(`${RUN_ID}/handoff/1`)).toEqual({ runId: RUN_ID, ordinal: 1 });
    expect(parseAgentHandoffKey(`${RUN_ID}/handoff/42`)).toEqual({ runId: RUN_ID, ordinal: 42 });
    // Every built key parses back to the same run id and ordinal.
    for (const ordinal of [1, 2, 63, 1000]) {
      const key = agentHandoffKey(RUN_ID, ordinal);
      expect(key.ok).toBe(true);
      if (!key.ok) {
        throw new Error('expected a built key');
      }
      expect(parseAgentHandoffKey(key.key)).toEqual({ runId: RUN_ID, ordinal });
    }
    // A malformed key is null: a wrong run id, a missing segment, a leading-zero
    // ordinal, a non-numeric ordinal and an over-long key.
    for (const key of [
      `${RUN_ID}/handoff/0`,
      `${RUN_ID}/handoff/01`,
      `${RUN_ID}/handoff/x`,
      `${RUN_ID}/handoff/1.0`,
      `${RUN_ID}/handoff`,
      `${RUN_ID}/handoff/1/2`,
      `${RUN_ID}/inbox/1`,
      'run-not-a-ulid/handoff/1',
      '/handoff/1',
      `${RUN_ID}//1`,
      `${RUN_ID}/handoff/-1`,
      'x'.repeat(257),
    ]) {
      expect(parseAgentHandoffKey(key)).toBeNull();
    }
    // A key that is not a string is null too.
    expect(parseAgentHandoffKey(undefined)).toBeNull();
    expect(parseAgentHandoffKey(7)).toBeNull();
    // The builder refuses a wrong run id and a wrong ordinal with one fixed
    // message that names no value.
    const refused = [
      agentHandoffKey('run-not-a-ulid', 1),
      agentHandoffKey(RUN_ID, 0),
      agentHandoffKey(RUN_ID, -1),
      agentHandoffKey(RUN_ID, 1.5),
    ];
    const messages = new Set(refused.map((result) => (result.ok ? 'built' : result.error)));
    expect(messages.size).toBe(1);
    for (const result of refused) {
      expect(result.ok).toBe(false);
      if (result.ok) {
        throw new Error('expected a refused key');
      }
      expect(result.error).not.toContain('run-not-a-ulid');
      expect(result.error).not.toContain(RUN_ID);
    }
  });
});

describe('evaluateAgentHandoffAdmission', () => {
  it('refuses each admission cap with its own reason', () => {
    const request = acceptedRequest();
    expect(evaluateAgentHandoffAdmission(request, facts())).toEqual({ ok: true });
    // The per-run message cap.
    expect(evaluateAgentHandoffAdmission(request, facts({ messagesInRun: 63 }))).toEqual({ ok: true });
    expect(evaluateAgentHandoffAdmission(request, facts({ messagesInRun: 64 }))).toEqual({
      ok: false,
      reason: 'handoff-cap-exceeded',
    });
    // The rate window cap.
    expect(evaluateAgentHandoffAdmission(request, facts({ messagesInWindow: 7 }))).toEqual({ ok: true });
    expect(evaluateAgentHandoffAdmission(request, facts({ messagesInWindow: 8 }))).toEqual({
      ok: false,
      reason: 'handoff-rate-limited',
    });
    // A busy target.
    expect(evaluateAgentHandoffAdmission(request, facts({ targetBusy: true }))).toEqual({
      ok: false,
      reason: 'handoff-target-busy',
    });
    // The depth cap: the read accepts depth 3, the admission refuses it.
    const deep = acceptedRequest({ depth: 3 });
    expect(deep.depth).toBe(3);
    expect(evaluateAgentHandoffAdmission(deep, facts())).toEqual({
      ok: false,
      reason: 'handoff-depth-exceeded',
    });
    // The order the caps are checked in: depth, the run cap, the rate window,
    // then a busy target.
    expect(
      evaluateAgentHandoffAdmission(
        deep,
        facts({ messagesInRun: 64, messagesInWindow: 8, targetBusy: true }),
      ),
    ).toEqual({ ok: false, reason: 'handoff-depth-exceeded' });
    expect(
      evaluateAgentHandoffAdmission(request, facts({ messagesInRun: 64, messagesInWindow: 8, targetBusy: true })),
    ).toEqual({ ok: false, reason: 'handoff-cap-exceeded' });
    expect(evaluateAgentHandoffAdmission(request, facts({ messagesInWindow: 8, targetBusy: true }))).toEqual({
      ok: false,
      reason: 'handoff-rate-limited',
    });
  });
});

describe('decideAgentHandoffAppend', () => {
  it('refuses a duplicate intent, a changed digest and a result without its intent', () => {
    const key = `${RUN_ID}/handoff/1`;
    const intent = entry({ kind: 'intent', key, requestDigest: DIGEST });
    const replay = entry({ kind: 'intent', key, requestDigest: DIGEST });
    const changed = entry({ kind: 'intent', key, requestDigest: OTHER_DIGEST });
    const result = entry({ kind: 'result', key, outcome: 'completed' });
    // The first intent is legal.
    expect(decideAgentHandoffAppend([], intent)).toEqual({ ok: true, entry: intent });
    // The same intent again is a duplicate key: the caller replays the outcome.
    expect(decideAgentHandoffAppend([intent], replay)).toEqual({
      ok: false,
      reason: 'handoff-duplicate-key',
      detail: null,
    });
    // The same key with another digest is refused before anything is written.
    expect(decideAgentHandoffAppend([intent], changed)).toEqual({
      ok: false,
      reason: 'handoff-digest-mismatch',
      detail: null,
    });
    // A result without its intent is refused.
    expect(decideAgentHandoffAppend([], result)).toEqual({
      ok: false,
      reason: 'handoff-result-without-intent',
      detail: null,
    });
    // A result after its intent is legal.
    expect(decideAgentHandoffAppend([intent], result)).toEqual({ ok: true, entry: result });
    // A result after a final result is refused.
    expect(decideAgentHandoffAppend([intent, result], result)).toEqual({
      ok: false,
      reason: 'handoff-result-after-final',
      detail: null,
    });
    // An ambiguous result is not final: a later result may follow it.
    const ambiguous = entry({ kind: 'result', key, outcome: 'ambiguous' });
    expect(decideAgentHandoffAppend([intent, ambiguous], result)).toEqual({ ok: true, entry: result });
    // A null digest on either side is a mismatch, never a duplicate.
    const withoutDigest = entry({ kind: 'intent', key, requestDigest: null });
    expect(decideAgentHandoffAppend([intent], withoutDigest)).toEqual({
      ok: false,
      reason: 'handoff-digest-mismatch',
      detail: null,
    });
    // Another key is not a duplicate.
    const otherKey = entry({ kind: 'intent', key: `${RUN_ID}/handoff/2`, requestDigest: DIGEST });
    expect(decideAgentHandoffAppend([intent], otherKey)).toEqual({ ok: true, entry: otherKey });
  });
});

describe('the declared constants', () => {
  it('declares the three modes, the refusal reasons and the caps', () => {
    expect(AGENT_HANDOFF_KINDS).toEqual(['handoff', 'assign', 'inbox']);
    expect(AGENT_HANDOFF_REFUSALS).toEqual([
      'handoff-invalid-request',
      'handoff-payload-oversized',
      'handoff-depth-exceeded',
      'handoff-cap-exceeded',
      'handoff-rate-limited',
      'handoff-target-busy',
      'handoff-timeout',
      'handoff-duplicate-key',
      'handoff-result-without-intent',
      'handoff-result-after-final',
      'handoff-digest-mismatch',
    ]);
    expect(AGENT_HANDOFF_LIMITS).toEqual({
      maxDepth: 2,
      maxTextBytes: 8_192,
      maxSubjectIds: 16,
      maxIdBytes: 128,
      maxMessagesPerRun: 64,
      maxMessagesPerWindow: 8,
      rateWindowMs: 60_000,
      syncTimeoutMs: 600_000,
    });
    expect(Object.isFrozen(AGENT_HANDOFF_LIMITS)).toBe(true);
    expect(AGENT_HANDOFF_ENTRY_VERSION).toBe(1);
  });
});
