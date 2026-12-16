/**
 * Tests for PB1: peer message record, validators, depth cap, routing, and
 * idempotency digest.
 *
 * Like `secret-patterns.test.ts`, every secret-shaped summary here is
 * assembled at runtime from harmless fragments, so this test file itself
 * matches no `LANE_DIFF_SECRET_PATTERNS` rule.
 */
import { describe, expect, it, vi } from 'vitest';
import { types } from 'node:util';
import type { IsProxy } from '@fleet/shared';
import { LANE_DIFF_SECRET_PATTERNS, type NamedSecretPattern } from '@fleet/shared';
import {
  PEER_MESSAGE_BINDINGS,
  PEER_MESSAGE_KINDS,
  PEER_MESSAGE_SENDER_ROLES,
  PEER_MESSAGE_TARGET_ROLES,
  PEER_MESSAGE_TRIGGERS,
  PEER_MESSAGE_URGENCIES,
  acceptPeerMessagePost,
  decidePeerIdempotency,
  parsePeerMessageRecord,
  peerMessageContentDigest,
  raisePeerReplyDepth,
  routePeerMessage,
  type PeerMessagePostResult,
  type PeerMessageRecordResult,
} from './peer-message-records.js';

const isProxy: IsProxy = types.isProxy;

/** Asserts the result is an acceptance and returns the frozen message. */
function acceptedMessage(result: PeerMessagePostResult | PeerMessageRecordResult) {
  expect(result.ok).toBe(true);
  if (result.ok !== true) {
    throw new Error('expected an acceptance');
  }
  return result.message;
}

/** Asserts the result is a refusal and returns its code. */
function refusedCode(result: { readonly ok: true } | { readonly ok: false; readonly code: string }): string {
  expect(result.ok).toBe(false);
  if (result.ok !== false) {
    throw new Error('expected a refusal');
  }
  return result.code;
}

/** Asserts the argument is a parsed record and returns its digest. */
function digestOf(message: unknown): string {
  const digest = peerMessageContentDigest(message);
  expect(digest.ok).toBe(true);
  if (digest.ok !== true) {
    throw new Error('expected a digest');
  }
  return digest.digest;
}

/** A valid owner note post; override any field per test. */
function ownerNotePost(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    messageId: 'm1',
    correlationId: null,
    depth: 0,
    sender: { kind: 'owner', actor: 'owner' },
    senderBinding: 'session-token',
    target: { kind: 'role', role: 'shadow' },
    kind: 'note',
    trigger: null,
    urgency: 'ambient',
    subject: { runId: 'run1' },
    summary: 'A note about run run1.',
    ...overrides,
  };
}

/** A valid orchestrator note post at depth 0. */
function orchestratorNotePost(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return ownerNotePost({
    sender: { kind: 'orchestrator', orchestratorId: 'm1', role: 'primary' },
    target: { kind: 'role', role: 'primary' },
    summary: 'handoff note',
    ...overrides,
  });
}

/** A valid system-trigger post at depth 0 with an empty summary. */
function systemTriggerPost(trigger: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return ownerNotePost({
    sender: { kind: 'system', source: 'publisher' },
    kind: 'system-trigger',
    trigger,
    summary: '',
    ...overrides,
  });
}

describe('peer-message-records', () => {
  it('a frozen owner note at depth 0 is accepted', () => {
    const message = acceptedMessage(acceptPeerMessagePost(ownerNotePost(), isProxy));
    expect(Object.isFrozen(message)).toBe(true);
    expect(Object.isFrozen(message.sender)).toBe(true);
    expect(Object.isFrozen(message.target)).toBe(true);
    expect(Object.isFrozen(message.subject)).toBe(true);
    expect(Object.isFrozen(PEER_MESSAGE_KINDS)).toBe(true);
    expect(Object.isFrozen(PEER_MESSAGE_TRIGGERS)).toBe(true);
    expect(Object.isFrozen(PEER_MESSAGE_SENDER_ROLES)).toBe(true);
    expect(Object.isFrozen(PEER_MESSAGE_TARGET_ROLES)).toBe(true);
    expect(Object.isFrozen(PEER_MESSAGE_URGENCIES)).toBe(true);
    expect(Object.isFrozen(PEER_MESSAGE_BINDINGS)).toBe(true);
    const long = acceptedMessage(
      acceptPeerMessagePost({ ...ownerNotePost(), summary: 'a'.repeat(4096) }, isProxy),
    );
    expect(long.summary).toHaveLength(4096);
  });

  it('illegal depth is refused with peer-depth-exceeded or invalid-depth', () => {
    for (const depth of [3, -1]) {
      const result = acceptPeerMessagePost({ ...orchestratorNotePost(), depth }, isProxy);
      expect(result).toEqual({ ok: false, code: 'peer-depth-exceeded' });
    }
    for (const depth of [1.5, true, '1']) {
      const result = acceptPeerMessagePost({ ...ownerNotePost(), depth }, isProxy);
      expect(result).toEqual({ ok: false, code: 'invalid-depth' });
    }
    const ownerAtDepth = acceptPeerMessagePost({ ...ownerNotePost(), depth: 1 }, isProxy);
    expect(ownerAtDepth).toEqual({ ok: false, code: 'peer-depth-exceeded' });
    const systemAtDepth = acceptPeerMessagePost(
      { ...systemTriggerPost('gate-failed'), depth: 1 },
      isProxy,
    );
    expect(systemAtDepth).toEqual({ ok: false, code: 'peer-depth-exceeded' });
    const consultReplyAtZero = acceptPeerMessagePost(
      { ...orchestratorNotePost({ kind: 'consult-reply', correlationId: 'c1' }), depth: 0 },
      isProxy,
    );
    expect(consultReplyAtZero).toEqual({ ok: false, code: 'peer-depth-exceeded' });
  });

  it('raisePeerReplyDepth stops after 2', () => {
    const first = acceptedMessage(acceptPeerMessagePost(orchestratorNotePost(), isProxy));
    expect(first.depth).toBe(0);
    const step1 = raisePeerReplyDepth(first);
    expect(step1.ok).toBe(true);
    if (step1.ok !== true) throw new Error('expected acceptance');
    expect(step1.message.depth).toBe(1);
    const step2 = raisePeerReplyDepth(step1.message);
    expect(step2.ok).toBe(true);
    if (step2.ok !== true) throw new Error('expected acceptance');
    expect(step2.message.depth).toBe(2);
    expect(first.depth).toBe(0);
    const step3 = raisePeerReplyDepth(step2.message);
    expect(step3).toEqual({ ok: false, code: 'peer-depth-exceeded' });
    const ownerRaised = raisePeerReplyDepth(acceptedMessage(acceptPeerMessagePost(ownerNotePost(), isProxy)));
    expect(ownerRaised).toEqual({ ok: false, code: 'peer-depth-exceeded' });
    const systemRaised = raisePeerReplyDepth(
      acceptedMessage(acceptPeerMessagePost(systemTriggerPost('gate-failed'), isProxy)),
    );
    expect(systemRaised).toEqual({ ok: false, code: 'peer-depth-exceeded' });
  });

  it('system-trigger is accepted only from a system sender with an empty summary and a closed trigger', () => {
    const triggers: readonly string[] = [
      'gate-failed',
      'review-dissent',
      'run-parked',
      'merge-veto',
      'attempt-blocked',
      'advisory-open',
      'advisory-escalated',
      'advisory-recovered',
    ];
    for (const trigger of triggers) {
      const subject = trigger.startsWith('advisory-')
        ? { invariantId: 'inv1', advisoryId: 'adv1' }
        : { runId: 'run1' };
      const accepted = acceptPeerMessagePost(systemTriggerPost(trigger, { subject }), isProxy);
      expect(accepted.ok).toBe(true);
    }
    const missingBoth = acceptPeerMessagePost(systemTriggerPost('advisory-open'), isProxy);
    expect(missingBoth).toEqual({ ok: false, code: 'invalid-subject' });
    const missingOne = acceptPeerMessagePost(
      systemTriggerPost('advisory-escalated', { subject: { invariantId: 'inv1' } }),
      isProxy,
    );
    expect(missingOne).toEqual({ ok: false, code: 'invalid-subject' });
    const fromOrchestrator = acceptPeerMessagePost(
      orchestratorNotePost({ kind: 'system-trigger', trigger: 'gate-failed', summary: '' }),
      isProxy,
    );
    expect(fromOrchestrator).toEqual({ ok: false, code: 'system-trigger-refused' });
    const fromSystemAsNote = acceptPeerMessagePost(
      systemTriggerPost('gate-failed', { kind: 'note', trigger: null, summary: '' }),
      isProxy,
    );
    expect(fromSystemAsNote).toEqual({ ok: false, code: 'system-trigger-refused' });
    const withProse = acceptPeerMessagePost(systemTriggerPost('gate-failed', { summary: 'unexpected' }), isProxy);
    expect(withProse).toEqual({ ok: false, code: 'invalid-summary' });
    const withoutTrigger = acceptPeerMessagePost(systemTriggerPost('gate-failed', { trigger: null }), isProxy);
    expect(withoutTrigger).toEqual({ ok: false, code: 'invalid-trigger' });
    const noteWithTrigger = acceptPeerMessagePost(ownerNotePost({ trigger: 'gate-failed' }), isProxy);
    expect(noteWithTrigger).toEqual({ ok: false, code: 'invalid-trigger' });
  });

  it('idempotency is replay, mismatch, or distinct and mismatch is not success', () => {
    const stored = acceptedMessage(parsePeerMessageRecord(ownerNotePost({ seq: 1 }), isProxy));
    const replay = acceptedMessage(parsePeerMessageRecord(ownerNotePost({ seq: 4 }), isProxy));
    expect(digestOf(stored)).toBe(digestOf(replay));
    expect(decidePeerIdempotency(stored, replay)).toEqual({ ok: true, outcome: 'replay' });
    const changed = acceptedMessage(
      parsePeerMessageRecord(ownerNotePost({ seq: 1, summary: 'A different note entirely.' }), isProxy),
    );
    expect(decidePeerIdempotency(stored, changed)).toEqual({ ok: false, code: 'idempotency-mismatch' });
    const distinct = acceptedMessage(parsePeerMessageRecord(ownerNotePost({ seq: 1, messageId: 'm2' }), isProxy));
    expect(decidePeerIdempotency(stored, distinct)).toEqual({ ok: true, outcome: 'distinct' });
  });

  it('a secret-shaped summary is refused and the result text is only the code', () => {
    // Each summary is assembled from fragments, so this file matches nothing.
    const secretSummaries: Record<string, string> = {
      'aws-access-key': ['AK', 'IA', 'B2C3D4F5G6H7J8K9'].join(''),
      'github-token': ['gh', 'p_', 'a1B2c3D4'.repeat(3)].join(''),
      'github-fine-grained-token': ['github', '_pat_', 'A1b2C3d4_'.repeat(3)].join(''),
      'private-key-block': ['BEGIN ', 'RSA', ' PRIVATE KEY'].join(''),
      'google-oauth-access-token': ['ya29.', 'aZ9-_'.repeat(5)].join(''),
      'google-api-key': ['AIza', '0aZ9-_'.repeat(6)].join(''),
      'openai-style-key': ['sk', '-', 'x9y8z7'.repeat(4)].join(''),
      'openrouter-key': ['sk-or-v1-', 'a1b2c3d4e5'.repeat(2)].join(''),
      'slack-token': ['xox', 'b-', 'abcdefghij'].join(''),
      jwt: ['note: ey', 'J', 'a'.repeat(20), '.', 'b'.repeat(10), '.', 'c'.repeat(10)].join(''),
      'ssh-public-key-material': ['ssh-', 'ed25519', ' AAAA', 'a'.repeat(18), '+/'].join(''),
      'opencode-server-password': ['OPENCODE', '_SERVER_PASSWORD', ' = ', 'hunter2'].join(''),
      'agy-oauth-file': ['antigravity', '-oauth-token'].join(''),
      'home-credential-path': ['/home/', 'sam', '/.', 'ssh'].join(''),
      'password-assignment': ['Password', ': "', 'hunter22', '"'].join(''),
      'token-assignment': ['Token', ': "', 'A1b2C3d4E5f6G7h8', '"'].join(''),
      'basic-auth-url': ['https', '://', 'user', ':', 'secret1', '@host'].join(''),
    };
    for (const name of LANE_DIFF_SECRET_PATTERNS.map((pattern) => pattern.name)) {
      expect(secretSummaries).toHaveProperty(name);
      const summary = secretSummaries[name];
      const result = acceptPeerMessagePost({ ...ownerNotePost(), summary }, isProxy);
      expect(result).toEqual({ ok: false, code: 'secret-shape' });
      expect(JSON.stringify(result)).toBe('{"ok":false,"code":"secret-shape"}');
    }
    const prose = acceptPeerMessagePost(
      { ...ownerNotePost(), summary: 'The shadow left a note about run r1.' },
      isProxy,
    );
    expect(prose.ok).toBe(true);
  });

  it('mutating the shared LANE_DIFF_SECRET_PATTERNS registry does not bypass secret-shape', () => {
    const shared = LANE_DIFF_SECRET_PATTERNS as NamedSecretPattern[];
    const saved = shared.slice();
    const secret = ['gh', 'p_', 'a1B2c3D4'.repeat(3)].join('');
    try {
      shared.splice(0, shared.length);
      expect(shared).toHaveLength(0);
      expect(acceptPeerMessagePost({ ...ownerNotePost(), summary: secret }, isProxy)).toEqual({
        ok: false,
        code: 'secret-shape',
      });
      shared.push({ name: 'never-matches', regex: /^$/ });
      expect(acceptPeerMessagePost({ ...ownerNotePost(), summary: secret }, isProxy)).toEqual({
        ok: false,
        code: 'secret-shape',
      });
    } finally {
      shared.splice(0, shared.length, ...saved);
    }
    expect(shared).toHaveLength(saved.length);
  });

  it('a registry emptied before this module loads refuses every non-empty summary', async () => {
    const secret = ['gh', 'p_', 'a1B2c3D4'.repeat(3)].join('');
    try {
      vi.resetModules();
      const freshShared = await import('@fleet/shared');
      (freshShared.LANE_DIFF_SECRET_PATTERNS as NamedSecretPattern[]).splice(0);
      const fresh = await import('./peer-message-records.js');
      expect(fresh.acceptPeerMessagePost({ ...ownerNotePost(), summary: secret }, isProxy)).toEqual({
        ok: false,
        code: 'secret-shape',
      });
      expect(
        fresh.acceptPeerMessagePost({ ...ownerNotePost(), summary: 'An ordinary note.' }, isProxy),
      ).toEqual({ ok: false, code: 'secret-shape' });
    } finally {
      vi.resetModules();
    }
    expect(LANE_DIFF_SECRET_PATTERNS.length).toBeGreaterThanOrEqual(17);
  });

  it('a registry with a rule replaced by a non-matching one before load refuses every non-empty summary', async () => {
    const secret = ['gh', 'p_', 'a1B2c3D4'.repeat(3)].join('');
    try {
      vi.resetModules();
      const freshShared = await import('@fleet/shared');
      const registry = freshShared.LANE_DIFF_SECRET_PATTERNS as NamedSecretPattern[];
      const count = registry.length;
      registry[1] = { name: registry[1]!.name, regex: /^$/ };
      expect(registry).toHaveLength(count);
      const fresh = await import('./peer-message-records.js');
      expect(fresh.acceptPeerMessagePost({ ...ownerNotePost(), summary: secret }, isProxy)).toEqual({
        ok: false,
        code: 'secret-shape',
      });
      expect(
        fresh.acceptPeerMessagePost({ ...ownerNotePost(), summary: 'An ordinary note.' }, isProxy),
      ).toEqual({ ok: false, code: 'secret-shape' });
    } finally {
      vi.resetModules();
    }
  });

  it('the digest changes when any single field changes and ignores seq', () => {
    const baseFields = { seq: 1, correlationId: 'c1', subject: { runId: 'run1' } };
    const base = acceptedMessage(parsePeerMessageRecord(orchestratorNotePost(baseFields), isProxy));
    const baseDigest = digestOf(base);
    const variants: Record<string, Record<string, unknown>> = {
      messageId: { messageId: 'm9' },
      correlationId: { correlationId: 'c2' },
      depth: { depth: 1 },
      senderKind: { sender: { kind: 'owner', actor: 'm1' } },
      senderId: { sender: { kind: 'orchestrator', orchestratorId: 'm7', role: 'primary' } },
      senderRole: { sender: { kind: 'orchestrator', orchestratorId: 'm1', role: 'shadow' } },
      targetKind: { target: { kind: 'session', orchestratorId: 'primary' } },
      targetRole: { target: { kind: 'role', role: 'shadow' } },
      kind: { kind: 'hypothesis' },
      urgency: { urgency: 'interrupt' },
      senderBinding: { senderBinding: 'shared-token' },
      summary: { summary: 'another summary' },
      workOrderId: { subject: { runId: 'run1', workOrderId: 'wo1' } },
      runId: { subject: { runId: 'run2' } },
      attemptId: { subject: { runId: 'run1', attemptId: 'at1' } },
      headSha: { subject: { runId: 'run1', headSha: 'abcdef0' } },
      checkCode: { subject: { runId: 'run1', checkCode: 'ck1' } },
      invariantId: { subject: { runId: 'run1', invariantId: 'inv1' } },
      advisoryId: { subject: { runId: 'run1', advisoryId: 'adv1' } },
    };
    for (const [field, change] of Object.entries(variants)) {
      const changed = acceptedMessage(
        parsePeerMessageRecord(orchestratorNotePost({ ...baseFields, ...change }), isProxy),
      );
      expect(digestOf(changed), field).not.toBe(baseDigest);
    }
    const triggerA = acceptedMessage(acceptPeerMessagePost(systemTriggerPost('gate-failed'), isProxy));
    const triggerB = acceptedMessage(acceptPeerMessagePost(systemTriggerPost('run-parked'), isProxy));
    expect(digestOf(triggerA), 'trigger').not.toBe(digestOf(triggerB));
    const otherSeq = acceptedMessage(
      parsePeerMessageRecord(orchestratorNotePost({ ...baseFields, seq: 9 }), isProxy),
    );
    expect(digestOf(otherSeq)).toBe(baseDigest);
    const newline = acceptedMessage(
      parsePeerMessageRecord(ownerNotePost({ seq: 1, summary: 'a\nS:1:b' }), isProxy),
    );
    const plain = acceptedMessage(parsePeerMessageRecord(ownerNotePost({ seq: 1, summary: 'a' }), isProxy));
    expect(digestOf(newline)).not.toBe(digestOf(plain));
    expect(digestOf(plain).split('\n')[0]).toBe('D:1');
  });

  it('invalid-seq is reported before the summary size and secret checks', () => {
    const secret = ['gh', 'p_', 'a1B2c3D4'.repeat(3)].join('');
    expect(refusedCode(parsePeerMessageRecord({ ...ownerNotePost(), seq: 0, summary: secret }, isProxy))).toBe(
      'invalid-seq',
    );
    expect(
      refusedCode(parsePeerMessageRecord({ ...ownerNotePost(), seq: 1.5, summary: 'é'.repeat(3000) }, isProxy)),
    ).toBe('invalid-seq');
    expect(refusedCode(parsePeerMessageRecord({ ...ownerNotePost(), seq: 1, summary: secret }, isProxy))).toBe(
      'secret-shape',
    );
  });

  it('routing is by role or one session id and an unknown audience is refused', () => {
    const audience = { orchestratorId: 'm1', role: 'primary' };
    const toAll = acceptedMessage(
      acceptPeerMessagePost(orchestratorNotePost({ target: { kind: 'role', role: 'all' } }), isProxy),
    );
    const observer = { orchestratorId: 'm2', role: 'observer' };
    const shadow = { orchestratorId: 'm3', role: 'shadow' };
    expect(routePeerMessage(toAll, audience, isProxy)).toEqual({ ok: true, reaches: true });
    expect(routePeerMessage(toAll, shadow, isProxy)).toEqual({ ok: true, reaches: true });
    expect(routePeerMessage(toAll, observer, isProxy)).toEqual({ ok: true, reaches: true });
    const toPrimary = acceptedMessage(acceptPeerMessagePost(orchestratorNotePost(), isProxy));
    expect(routePeerMessage(toPrimary, audience, isProxy)).toEqual({ ok: true, reaches: true });
    expect(routePeerMessage(toPrimary, shadow, isProxy)).toEqual({ ok: true, reaches: false });
    expect(routePeerMessage(toPrimary, observer, isProxy)).toEqual({ ok: true, reaches: false });
    const toSession = acceptedMessage(
      acceptPeerMessagePost(
        orchestratorNotePost({ target: { kind: 'session', orchestratorId: 'peer9' } }),
        isProxy,
      ),
    );
    expect(routePeerMessage(toSession, { orchestratorId: 'peer9', role: 'shadow' }, isProxy)).toEqual({
      ok: true,
      reaches: true,
    });
    expect(routePeerMessage(toSession, audience, isProxy)).toEqual({ ok: true, reaches: false });
    expect(refusedCode(routePeerMessage(toPrimary, null, isProxy))).toBe('invalid-target');
    expect(refusedCode(routePeerMessage(toPrimary, { role: 'primary' }, isProxy))).toBe('invalid-target');
    expect(
      refusedCode(routePeerMessage(toPrimary, { orchestratorId: 'm1', role: 'nobody' }, isProxy)),
    ).toBe('invalid-target');
    let audienceReads = 0;
    const throwingAudience: Record<string, unknown> = { orchestratorId: 'm1' };
    Object.defineProperty(throwingAudience, 'role', {
      enumerable: true,
      get() {
        audienceReads += 1;
        throw new Error('audience getter');
      },
    });
    expect(refusedCode(routePeerMessage(toPrimary, throwingAudience, isProxy))).toBe('invalid-target');
    expect(audienceReads).toBe(0);
  });

  it('null undefined and wrong primitives are refused', () => {
    const wrongInputs: readonly unknown[] = [
      null,
      undefined,
      1,
      true,
      'm1',
      () => 'a function',
      1n,
      Symbol('a symbol'),
    ];
    for (const raw of wrongInputs) {
      const postResult = acceptPeerMessagePost(raw, isProxy);
      expect(postResult.ok).toBe(false);
      if (postResult.ok !== false) throw new Error('expected a refusal');
      expect(['not-a-record', 'hostile-input']).toContain(postResult.code);
      const recordResult = parsePeerMessageRecord(raw, isProxy);
      expect(recordResult.ok).toBe(false);
      if (recordResult.ok !== false) throw new Error('expected a refusal');
      expect(['not-a-record', 'hostile-input']).toContain(recordResult.code);
    }
  });

  it('an array hole and a lying length are refused before elements are read', () => {
    const sparse: unknown[] = new Array(2);
    sparse[1] = 'x';
    expect(refusedCode(acceptPeerMessagePost(sparse, isProxy))).toBe('too-large');
    expect(refusedCode(acceptPeerMessagePost(new Array(1_000_000), isProxy))).toBe('too-large');
    let lengthReads = 0;
    const lyingLength = Object.defineProperties(
      {},
      {
        length: {
          enumerable: true,
          get() {
            lengthReads += 1;
            return 1;
          },
        },
      },
    );
    expect(refusedCode(acceptPeerMessagePost(lyingLength, isProxy))).toBe('hostile-input');
    expect(lengthReads).toBe(0);
  });

  it('a hostile getter, a proxy, and a throwing detector are refused and nothing escapes', () => {
    let getterRuns = 0;
    const hostileSummary = ownerNotePost();
    Object.defineProperty(hostileSummary, 'summary', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('summary getter');
      },
    });
    expect(refusedCode(acceptPeerMessagePost(hostileSummary, isProxy))).toBe('hostile-input');
    expect(getterRuns).toBe(0);
    let trapRuns = 0;
    const proxied = new Proxy(ownerNotePost() as Record<string, unknown>, {
      get() {
        trapRuns += 1;
        return undefined;
      },
    });
    expect(refusedCode(acceptPeerMessagePost(proxied, isProxy))).toBe('hostile-input');
    expect(trapRuns).toBe(0);
    const revocable = Proxy.revocable(ownerNotePost() as Record<string, unknown>, {
      get() {
        trapRuns += 1;
        return undefined;
      },
    });
    revocable.revoke();
    expect(refusedCode(acceptPeerMessagePost(revocable.proxy, isProxy))).toBe('hostile-input');
    expect(trapRuns).toBe(0);
    const throwingDetector: IsProxy = () => {
      throw new Error('detector down');
    };
    expect(refusedCode(acceptPeerMessagePost(ownerNotePost(), throwingDetector))).toBe('hostile-input');
    expect(refusedCode(acceptPeerMessagePost(ownerNotePost(), undefined as unknown as IsProxy))).toBe(
      'hostile-input',
    );
  });

  it('a non-plain object, a symbol key, a non-enumerable key, and a cycle are hostile-input', () => {
    class Grown { }
    expect(refusedCode(acceptPeerMessagePost(new Grown(), isProxy))).toBe('hostile-input');
    const symbolKeyed = ownerNotePost();
    Object.defineProperty(symbolKeyed, Symbol('marker'), { value: 1, enumerable: true });
    expect(refusedCode(acceptPeerMessagePost(symbolKeyed, isProxy))).toBe('hostile-input');
    const hiddenKey = ownerNotePost();
    Object.defineProperty(hiddenKey, 'hidden', { value: 1, enumerable: false });
    expect(refusedCode(acceptPeerMessagePost(hiddenKey, isProxy))).toBe('hostile-input');
    const cyclic = ownerNotePost();
    cyclic.self = cyclic;
    expect(refusedCode(acceptPeerMessagePost(cyclic, isProxy))).toBe('hostile-input');
  });

  it('a prototype-polluting key is refused', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const pollutedRoot = ownerNotePost();
      Object.defineProperty(pollutedRoot, key, {
        value: {},
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expect(refusedCode(acceptPeerMessagePost(pollutedRoot, isProxy))).toBe('prototype-polluting-key');
    }
    const pollutedSubject = ownerNotePost();
    Object.defineProperty(pollutedSubject.subject as Record<string, unknown>, '__proto__', {
      value: {},
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(refusedCode(acceptPeerMessagePost(pollutedSubject, isProxy))).toBe('prototype-polluting-key');
  });

  it('oversized input is refused with too-large or summary-too-large', () => {
    const wide = ownerNotePost();
    for (let index = 0; index < 5; index += 1) {
      wide[`extra${index}`] = index;
    }
    expect(Object.keys(wide)).toHaveLength(17);
    expect(refusedCode(acceptPeerMessagePost(wide, isProxy))).toBe('too-large');
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), summary: 'a'.repeat(4097) }, isProxy))).toBe(
      'too-large',
    );
    expect(
      refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), summary: 'é'.repeat(3000) }, isProxy)),
    ).toBe('summary-too-large');
  });

  it('closed fields that are the wrong shape are refused with their field code', () => {
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), messageId: 'bad id' }, isProxy))).toBe(
      'invalid-message-id',
    );
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), correlationId: 'nope!' }, isProxy))).toBe(
      'invalid-correlation',
    );
    expect(
      refusedCode(
        acceptPeerMessagePost(
          { ...orchestratorNotePost({ kind: 'consult-request' }), correlationId: null },
          isProxy,
        ),
      ),
    ).toBe('invalid-correlation');
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), sender: { kind: 'ghost' } }, isProxy))).toBe(
      'invalid-sender',
    );
    expect(
      refusedCode(
        acceptPeerMessagePost(
          { ...ownerNotePost(), sender: { kind: 'orchestrator', orchestratorId: 'm1' } },
          isProxy,
        ),
      ),
    ).toBe('invalid-sender');
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), senderBinding: 'shared-token' }, isProxy))).toBe(
      'invalid-sender-binding',
    );
    expect(
      refusedCode(acceptPeerMessagePost(systemTriggerPost('gate-failed', { senderBinding: 'shared-token' }), isProxy)),
    ).toBe('invalid-sender-binding');
    expect(
      acceptPeerMessagePost({ ...orchestratorNotePost(), senderBinding: 'session-token' }, isProxy).ok,
    ).toBe(true);
    expect(
      acceptPeerMessagePost({ ...orchestratorNotePost(), senderBinding: 'shared-token' }, isProxy).ok,
    ).toBe(true);
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), target: { kind: 'role', role: 'nobody' } }, isProxy))).toBe(
      'invalid-target',
    );
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), target: { kind: 'broadcast' } }, isProxy))).toBe(
      'invalid-target',
    );
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), kind: 'shout' }, isProxy))).toBe('invalid-kind');
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), urgency: 'urgent' }, isProxy))).toBe(
      'invalid-urgency',
    );
    expect(
      refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), subject: { runId: 'run1', extra: 'x' } }, isProxy)),
    ).toBe('invalid-subject');
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), subject: { headSha: 'XYZ' } }, isProxy))).toBe(
      'invalid-subject',
    );
    expect(
      acceptPeerMessagePost({ ...ownerNotePost(), subject: { runId: 'run1', headSha: 'abcdef0123' } }, isProxy).ok,
    ).toBe(true);
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), summary: '' }, isProxy))).toBe('invalid-summary');
    expect(refusedCode(parsePeerMessageRecord({ ...ownerNotePost(), seq: 0 }, isProxy))).toBe('invalid-seq');
    expect(refusedCode(parsePeerMessageRecord({ ...ownerNotePost(), seq: 1.5 }, isProxy))).toBe('invalid-seq');
    const missingMessageId = ownerNotePost();
    delete missingMessageId.messageId;
    expect(refusedCode(acceptPeerMessagePost(missingMessageId, isProxy))).toBe('missing-field');
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), extra: 1 }, isProxy))).toBe('invalid-keys');
  });

  it('a caller-supplied seq on a post is refused and an unknown schema version is refused', () => {
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), seq: 1 }, isProxy))).toBe(
      'seq-not-caller-assigned',
    );
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), schemaVersion: 2 }, isProxy))).toBe(
      'unknown-schema-version',
    );
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), schemaVersion: '1' }, isProxy))).toBe(
      'unknown-schema-version',
    );
    expect(refusedCode(parsePeerMessageRecord(ownerNotePost(), isProxy))).toBe('missing-field');
    expect(refusedCode(acceptPeerMessagePost({ ...ownerNotePost(), seq: 3 }, isProxy))).toBe(
      'seq-not-caller-assigned',
    );
  });

  it('a value that did not come from the parser is invalid-record', () => {
    const handBuilt = ownerNotePost();
    for (const foreign of [handBuilt, null, new Proxy({}, {})]) {
      expect(refusedCode(peerMessageContentDigest(foreign))).toBe('invalid-record');
      expect(refusedCode(decidePeerIdempotency(foreign, foreign))).toBe('invalid-record');
      expect(
        refusedCode(routePeerMessage(foreign, { orchestratorId: 'm1', role: 'primary' }, isProxy)),
      ).toBe('invalid-record');
      expect(refusedCode(raisePeerReplyDepth(foreign))).toBe('invalid-record');
    }
  });
});
