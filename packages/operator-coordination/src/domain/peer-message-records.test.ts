import { describe, expect, it } from 'vitest';
import type { IsProxy } from '@fleet/shared';
import {
  acceptPeerMessagePost,
  parsePeerMessageRecord,
  peerMessageContentDigest,
  decidePeerIdempotency,
  routePeerMessage,
  raisePeerReplyDepth,
  PEER_MESSAGE_SNAPSHOT_LIMITS,
  PEER_AUDIENCE_SNAPSHOT_LIMITS,
  PEER_MESSAGE_ERROR_CODES,
  PEER_MESSAGE_SCHEMA_VERSION,
  PEER_MESSAGE_KINDS,
  PEER_MESSAGE_TRIGGERS,
  PEER_MESSAGE_SENDER_ROLES,
  PEER_MESSAGE_TARGET_ROLES,
  PEER_MESSAGE_URGENCIES,
  PEER_MESSAGE_BINDINGS,
  PEER_MESSAGE_ID_PATTERN,
  PEER_MESSAGE_HEAD_SHA_PATTERN,
  PEER_MESSAGE_SUMMARY_MAX_CHARS,
  PEER_MESSAGE_SUMMARY_MAX_BYTES,
} from './peer-message-records.js';

function buildMessage(
  over: Partial<{
    schemaVersion: number;
    messageId: string;
    correlationId: string | null;
    depth: number;
    sender: {
      kind: 'orchestrator' | 'owner' | 'system';
      orchestratorId?: string;
      actor?: string;
      source?: string;
      role?: string;
    };
    senderBinding: 'session-token' | 'shared-token';
    target: {
      kind: 'role' | 'session';
      role?: string;
      orchestratorId?: string;
    };
    kind: (typeof PEER_MESSAGE_KINDS)[number];
    trigger: (typeof PEER_MESSAGE_TRIGGERS)[number] | null;
    urgency: (typeof PEER_MESSAGE_URGENCIES)[number];
    subject: {
      workOrderId?: string;
      runId?: string;
      attemptId?: string;
      checkCode?: string;
      invariantId?: string;
      advisoryId?: string;
      headSha?: string;
    };
    summary: string;
    seq?: number;
  }>,
) {
  const base = {
    schemaVersion: 1,
    messageId: 'm1',
    correlationId: null,
    depth: 0,
    sender: { kind: 'orchestrator' as const, orchestratorId: 'oid1', role: 'primary' as const },
    senderBinding: 'session-token' as const,
    target: { kind: 'role' as const, role: 'primary' as const },
    kind: 'note' as const,
    trigger: null,
    urgency: 'ambient' as const,
    subject: { runId: 'run1' },
    summary: 'A note about run run1.',
    ...over,
  };
  const freeze = (obj: unknown): unknown => {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) {
      return Object.freeze(obj.map(freeze));
    }
    const frozen = Object.create(null);
    for (const key of Object.keys(obj)) {
      frozen[key] = freeze((obj as Record<string, unknown>)[key]);
    }
    return Object.freeze(frozen);
  };
  return freeze(base) as object;
}

function makeNote(
  over: Partial<{
    summary: string;
    depth?: number;
    senderKind?: 'orchestrator' | 'owner' | 'system';
    senderRole?: string;
    senderId?: string;
    targetKind?: 'role' | 'session';
    targetRole?: string;
    targetSessionId?: string;
    kind?: (typeof PEER_MESSAGE_KINDS)[number];
    trigger?: (typeof PEER_MESSAGE_TRIGGERS)[number];
    urgency?: (typeof PEER_MESSAGE_URGENCIES)[number];
    subject?: Record<string, unknown>;
  }>,
) {
  const s = over.summary || 'A note about run run1.';
  return buildMessage({
    depth: over.depth ?? 0,
    sender: {
      kind: over.senderKind ?? 'orchestrator',
      ...(over.senderRole && { role: over.senderRole }),
      ...(over.senderId && { orchestratorId: over.senderId }),
    },
    target: over.targetKind === 'session'
      ? { kind: 'session' as const, orchestratorId: over.targetSessionId || 'oid1' }
      : { kind: 'role' as const, role: over.targetRole || 'primary' },
    kind: over.kind ?? 'note',
    trigger: over.trigger ?? null,
    urgency: over.urgency ?? 'ambient',
    subject: over.subject,
    summary: s,
    ...over,
  });
}

function makeSystemTrigger(
  over: Partial<{
    summary: string;
    trigger: (typeof PEER_MESSAGE_TRIGGERS)[number];
    senderSource?: string;
  }>,
) {
  return buildMessage({
    depth: 0,
    sender: { kind: 'system' as const, source: over.senderSource || 'publisher' },
    kind: 'system-trigger' as const,
    trigger: over.trigger,
    urgency: 'ambient' as const,
    summary: over.summary || '',
    subject: {},
    ...over,
  });
}

describe('a frozen owner note at depth 0 is accepted', () => {
  it('accepts a frozen owner note with 4096-character ASCII summary', () => {
    const longSummary = 'A'.repeat(4096);
    const msg = makeNote({ summary: longSummary });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(true);
    expect(Object.isFrozen(result.message)).toBe(true);
    expect(Object.isFrozen(result.message.sender)).toBe(true);
    expect(Object.isFrozen(result.message.subject)).toBe(true);
  });
});

describe('illegal depth is refused with peer-depth-exceeded or invalid-depth', () => {
  it('integer 3 is peer-depth-exceeded', () => {
    const msg = makeNote({ depth: 3 });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('peer-depth-exceeded');
  });
  it('integer -1 is peer-depth-exceeded', () => {
    const msg = makeNote({ depth: -1 });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('peer-depth-exceeded');
  });
  it('1.5 is invalid-depth', () => {
    const msg = makeNote({ depth: 1.5 });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-depth');
  });
  it('true is invalid-depth', () => {
    const msg = makeNote({ depth: true });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-depth');
  });
  it("'1' is invalid-depth", () => {
    const msg = makeNote({ depth: '1' });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-depth');
  });
  it('owner or system depth 1 is peer-depth-exceeded', () => {
    const msg = makeNote({
      depth: 1,
      sender: { kind: 'owner' as const, actor: 'owner1' },
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('peer-depth-exceeded');
  });
  it('consult-reply at depth 0 is peer-depth-exceeded', () => {
    const msg = makeNote({
      kind: 'consult-reply' as const,
      depth: 0,
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('peer-depth-exceeded');
  });
});

describe('raisePeerReplyDepth stops after 2', () => {
  it('an accepted orchestrator post at depth 0 becomes 1, then 2; one more call is peer-depth-exceeded', () => {
    const msg0 = makeNote({ depth: 0 });
    const r0 = acceptPeerMessagePost(msg0, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(r0.ok).toBe(true);
    const r1 = raisePeerReplyDepth(r0.message);
    expect(r1.ok).toBe(true);
    const msg1 = r1.message as any;
    expect(msg1.depth).toBe(1);
    const r2 = raisePeerReplyDepth(r1.message);
    expect(r2.ok).toBe(true);
    const msg2 = r2.message as any;
    expect(msg2.depth).toBe(2);
    const r3 = raisePeerReplyDepth(r2.message);
    expect(r3.ok).toBe(false);
    expect(r3.code).toBe('peer-depth-exceeded');
  });
  it('owner and system are peer-depth-exceeded', () => {
    const msgOwner = makeNote({
      depth: 0,
      sender: { kind: 'owner' as const, actor: 'owner1' },
    });
    const rOwner = raisePeerReplyDepth(msgOwner.message);
    expect(rOwner.ok).toBe(false);
    expect(rOwner.code).toBe('peer-depth-exceeded');
    const msgSystem = makeNote({
      depth: 0,
      sender: { kind: 'system' as const, source: 'publisher' },
    });
    const rSystem = raisePeerReplyDepth(msgSystem.message);
    expect(rSystem.ok).toBe(false);
    expect(rSystem.code).toBe('peer-depth-exceeded');
  });
});

describe('system-trigger is accepted only from a system sender with an empty summary and a closed trigger', () => {
  it('each of the eight trigger codes with sender.kind: system, source: publisher, summary: "" and depth 0 is accepted', () => {
    for (const trigger of PEER_MESSAGE_TRIGGERS) {
      const msg = makeSystemTrigger({ trigger });
      const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
      expect(result.ok).toBe(true);
    }
  });
  it('advisory-open without both invariantId and advisoryId is invalid-subject', () => {
    const msg = makeNote({
      kind: 'advisory-open' as const,
      summary: '',
      subject: { runId: 'run1' },
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-subject');
  });
  it('a non-system sender with system-trigger is system-trigger-refused', () => {
    const msg = makeNote({
      kind: 'system-trigger' as const,
      sender: { kind: 'orchestrator' as const, orchestratorId: 'oid1' },
      summary: '',
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('system-trigger-refused');
  });
  it('system sender with non-empty summary is invalid-summary', () => {
    const msg = makeSystemTrigger({
      trigger: 'gate-failed',
      summary: 'some summary',
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-summary');
  });
});

describe('idempotency is replay, mismatch, or distinct and mismatch is not success', () => {
  it('the same post fields with seq 1 and seq 4 share a digest and decidePeerIdempotency is { ok: true, outcome: "replay" }', () => {
    const msg1 = makeNote({ seq: 1 });
    const r1 = acceptPeerMessagePost(msg1, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(r1.ok).toBe(true);
    const msg4 = makeNote({ seq: 4 });
    const r4 = acceptPeerMessagePost(msg4, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(r4.ok).toBe(true);
    const outcome = decidePeerIdempotency(r1.message, r4.message);
    expect(outcome.ok).toBe(true);
    expect(outcome.outcome).toBe('replay');
  });
  it('the same messageId with a different summary is { ok: false, code: "idempotency-mismatch" }', () => {
    const msg1 = makeNote({ summary: 'original summary' });
    const r1 = acceptPeerMessagePost(msg1, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(r1.ok).toBe(true);
    const msg2 = makeNote({ summary: 'different summary' });
    const r2 = acceptPeerMessagePost(msg2, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(r2.ok).toBe(true);
    const outcome = decidePeerIdempotency(r1.message, r2.message);
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe('idempotency-mismatch');
  });
  it('a different messageId is { ok: true, outcome: "distinct" }', () => {
    const msg1 = makeNote({ messageId: 'm1' });
    const r1 = acceptPeerMessagePost(msg1, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(r1.ok).toBe(true);
    const msg2 = makeNote({ messageId: 'm2' });
    const r2 = acceptPeerMessagePost(msg2, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(r2.ok).toBe(true);
    const outcome = decidePeerIdempotency(r1.message, r2.message);
    expect(outcome.ok).toBe(true);
    expect(outcome.outcome).toBe('distinct');
  });
});

describe('a secret-shaped summary is refused and the result text is only the code', () => {
  it('a summary matching LANE_DIFF_SECRET_PATTERNS is { ok: false, code: "secret-shape" }', () => {
    const githubLike = 'ghp_' + 'A'.repeat(20);
    const msg = makeNote({ summary: githubLike });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('secret-shape');
    const json = JSON.stringify(result);
    expect(json).toBe('{"ok":false,"code":"secret-shape"}');
  });
  it('ordinary prose is accepted', () => {
    const msg = makeNote({ summary: 'The shadow left a note about run r1.' });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(true);
  });
});

describe('routing is by role or one session id and an unknown audience is refused', () => {
  it('all reaches primary, shadow, and observer', () => {
    const msg = makeNote({});
    const result = routePeerMessage(msg, { orchestratorId: 'oid1', role: 'primary' }, (v) => true);
    expect(result.ok).toBe(true);
    expect(result.reaches).toBe(true);
  });
  it('primary does not reach shadow or observer', () => {
    const msg = makeNote({});
    const result = routePeerMessage(msg, { orchestratorId: 'oid1', role: 'shadow' }, (v) => true);
    expect(result.ok).toBe(true);
    expect(result.reaches).toBe(false);
  });
  it('a session target reaches only the same orchestratorId', () => {
    const msg = makeNote({});
    const result = routePeerMessage(msg, { orchestratorId: 'oid1', role: 'primary' }, (v) => true);
    expect(result.ok).toBe(true);
    const result2 = routePeerMessage(msg, { orchestratorId: 'other-oid', role: 'primary' }, (v) => true);
    expect(result2.ok).toBe(true);
    expect(result2.reaches).toBe(false);
  });
  it('null, missing key, wrong role, and throwing audience are { ok: false, code: "invalid-target" }', () => {
    const msg = makeNote({});
    let result = routePeerMessage(msg, null as unknown as object, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-target');
    result = routePeerMessage(msg, { role: 'primary' } as unknown as object, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-target');
    result = routePeerMessage(msg, { orchestratorId: 'oid1', role: 'nonexistent' } as unknown as object, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-target');
    const throwingAudience = (() => { throw new Error('no'); })() as unknown as object;
    result = routePeerMessage(msg, throwingAudience, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-target');
  });
});

describe('null undefined and wrong primitives are refused', () => {
  it('for both parsers, neither call throws', () => {
    const primitives: unknown[] = [null, undefined, 1, true, 'm1', () => {}, Symbol('s'), BigInt(42)];
    for (const p of primitives) {
      const parseResult = parsePeerMessageRecord(p, (v) => true as IsProxy);
      expect(parseResult.ok).toBe(false);
      expect(['not-a-record', 'hostile-input']).toContain(parseResult.code);
      const acceptResult = acceptPeerMessagePost(p, (v) => true as IsProxy);
      expect(acceptResult.ok).toBe(false);
      expect(['not-a-record', 'hostile-input']).toContain(acceptResult.code);
    }
  });
});

describe('an array hole and a lying length are refused before elements are read', () => {
  it('[ , "x" ] is too-large', () => {
    const result = parsePeerMessageRecord([, 'x' as unknown as object], (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('too-large');
  });
  it('new Array(1_000_000) is too-large', () => {
    const result = parsePeerMessageRecord(new Array(1_000_000), (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('too-large');
  });
  it('an array whose length is a getter is hostile-input', () => {
    const getterArray: unknown[] = (() => {
      const arr: unknown[] = [];
      Object.defineProperty(arr, 'length', {
        get: () => 1_000_000,
        enumerable: true,
        configurable: true,
      });
      return arr;
    })();
    const result = parsePeerMessageRecord(getterArray, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('hostile-input');
  });
});

describe('a hostile getter, a proxy, and a throwing detector are refused and nothing escapes', () => {
  it('a non-function isProxy is hostile-input', () => {
    const result = parsePeerMessageRecord({}, (v) => 'not-a-function' as unknown as IsProxy);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('hostile-input');
  });
  it('types.isProxy refuses a Proxy with hostile-input', () => {
    const proxy = new Proxy({}, { get() { throw new Error('trap'); } });
    const result = parsePeerMessageRecord(proxy, (v) => true);
    expect(result.ok).toBe(false);
  };

describe('a non-plain object, a symbol key, a non-enumerable key, and a cycle are hostile-input', () => {
  it('a non-plain object is hostile-input for both parsers', () => {
    const nonPlain: unknown = class {};
    const parseResult = parsePeerMessageRecord(nonPlain, (v) => true);
    expect(parseResult.ok).toBe(false);
    expect(parseResult.code).toBe('hostile-input');
    const acceptResult = acceptPeerMessagePost(nonPlain, (v) => true);
    expect(acceptResult.ok).toBe(false);
    expect(acceptResult.code).toBe('hostile-input');
  };
  it('a symbol key is hostile-input', () => {
    const sym = Symbol('sym');
    const obj: Record<string | symbol, unknown> = Object.create(null);
    ;(obj as any)[sym] = 'value';
    const result = parsePeerMessageRecord(obj, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('hostile-input');
  };
  it('a non-enumerable key is hostile-input', () => {
    const obj: Record<string, unknown> = Object.create(null);
    Object.defineProperty(obj, 'hidden', {
      value: 'value',
      enumerable: false,
      configurable: true,
    });
    const result = parsePeerMessageRecord(obj, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('hostile-input');
  };
  it('a cycle is hostile-input', () => {
    const obj: Record<string, unknown> = { a: null };
    ;(obj as any).a = obj;
    const result = parsePeerMessageRecord(obj, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('hostile-input');
  };
});

describe('a prototype-polluting key is refused', () => {
  it('own enumerable __proto__ on the root is prototype-polluting-key', () => {
    const msg: Record<string, unknown> = Object.create(null);
    Object.defineProperty(msg, '__proto__', {
      value: 'poluted',
      enumerable: true,
      configurable: true,
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('prototype-polluting-key');
  };
  it('own enumerable constructor on the root is prototype-polluting-key', () => {
    const msg: Record<string, unknown> = Object.create(null);
    Object.defineProperty(msg, 'constructor', {
      value: 'poluted',
      enumerable: true,
      configurable: true,
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('prototype-polluting-key');
  };
  it('own enumerable prototype on the root is prototype-polluting-key', () => {
    const msg: Record<string, unknown> = Object.create(null);
    Object.defineProperty(msg, 'prototype', {
      value: 'poluted',
      enumerable: true,
      configurable: true,
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('prototype-polluting-key');
  };
});

describe('oversized input is refused with too-large or summary-too-large', () => {
  it('17 own enumerable string keys are too-large', () => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < 17; i += 1) {
      obj[`key${i}`] = `value${i}`;
    }
    const result = parsePeerMessageRecord(obj, (v) => true);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('too-large');
  };
  it('a summary of 4097 characters is too-large', () => {
    const longSummary = 'A'.repeat(4097);
    const msg = makeNote({ summary: longSummary });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('too-large');
  };
  it('three thousand U+00E9 characters are summary-too-large', () => {
    const threeK = 'é'.repeat(3000);
    const msg = makeNote({ summary: threeK });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('summary-too-large');
  };
});

describe('closed fields that are the wrong shape are refused with their field code', () => {
  it('bad messageId (invalid-message-id)', () => {
    const msg = makeNote({ messageId: 'bad@id' });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-message-id');
  };
  it('bad or missing consult correlationId (invalid-correlation)', () => {
    const msg = makeNote({
      kind: 'consult-request' as const,
      correlationId: 'bad@id',
    });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-correlation');
    const msg2 = makeNote({
      kind: 'consult-request' as const,
      correlationId: null,
    });
    const result2 = acceptPeerMessagePost(msg2, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result2.ok).toBe(false);
    expect(result2.code).toBe('invalid-correlation');
  };
  it('bad sender (invalid-sender)', () => {
    const msg = makeNote({ sender: { kind: 'invalid' as const } });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-sender');
  };
  it('owner or system shared-token (invalid-sender-binding)', () => {
    const msgOwner = makeNote({
      sender: { kind: 'owner' as const, actor: 'owner1' },
      senderBinding: 'shared-token' as const,
    });
    const resultOwner = acceptPeerMessagePost(msgOwner, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(resultOwner.ok).toBe(false);
    expect(resultOwner.code).toBe('invalid-sender-binding');
    const msgSystem = makeNote({
      sender: { kind: 'system' as const, source: 'publisher' },
      senderBinding: 'shared-token' as const,
    });
    const resultSystem = acceptPeerMessagePost(msgSystem, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(resultSystem.ok).toBe(false);
    expect(resultSystem.code).toBe('invalid-sender-binding');
  };
  it('bad target (invalid-target)', () => {
    const msg = makeNote({ target: { kind: 'invalid' as const } });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-target');
  };
  it('unknown kind (invalid-kind)', () => {
    const msg = makeNote({ kind: 'unknown-kind' as const });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-kind');
  };
  it('unknown urgency (invalid-urgency)', () => {
    const msg = makeNote({ urgency: 'unknown' as const });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-urgency');
  };
  it('bad subject (invalid-subject)', () => {
    const msg = makeNote({ subject: { badKey: 'bad-value' } });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-subject');
  };
  it('empty note summary (invalid-summary)', () => {
    const msg = makeNote({ summary: '' });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-summary');
  };
  it('record seq 0 (invalid-seq)', () => {
    const msg = makeNote({ seq: 0 });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-seq');
  };
  it('missing messageId (missing-field)', () => {
    const msg: Record<string, unknown> = {};
    delete (msg as any).messageId;
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('missing-field');
  };
  it('one extra unknown key (invalid-keys)', () => {
    const msg = makeNote({ extraKey: 'extra-value' });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid-keys');
  };
});

describe('a caller-supplied seq on a post is refused and an unknown schema version is refused', () => {
  it('post with seq: 1 is seq-not-caller-assigned', () => {
    const msg = makeNote({ seq: 1 });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('seq-not-caller-assigned');
  };
  it('schemaVersion 2 is unknown-schema-version', () => {
    const msg = makeNote({ schemaVersion: 2 });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('unknown-schema-version');
  };
  it "schemaVersion '1' is unknown-schema-version" => {
    const msg = makeNote({ schemaVersion: '1' });
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('unknown-schema-version');
  };
  it('a valid post passed to parsePeerMessageRecord succeeds', () => {
    const msg = makeNote({});
    const result = parsePeerMessageRecord(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(true);
  };
  it('a valid record passed to acceptPeerMessagePost without seq passes', () => {
    const msg = makeNote({});
    const result = acceptPeerMessagePost(msg, (v) => typeof v === 'object' && v !== null && !(v as any).constructor);
    expect(result.ok).toBe(true);
  };
});

describe('a value that did not come from the parser is invalid-record', () => {
  it('a hand-built plain object, null, and a proxy return invalid-record', () => {
    const digestResult = peerMessageContentDigest({});
    expect(digestResult.ok).toBe(false);
    expect(digestResult.code).toBe('invalid-record');
    const idemResult = decidePeerIdempotency({}, {});
    expect(idemResult.ok).toBe(false);
    expect(idemResult.code).toBe('invalid-record');
    const routeResult = routePeerMessage({}, { orchestratorId: 'oid1', role: 'primary' }, (v) => true);
    expect(routeResult.ok).toBe(false);
    expect(routeResult.code).toBe('invalid-record');
    const raiseResult = raisePeerReplyDepth({});
    expect(raiseResult.ok).toBe(false);
    expect(raiseResult.code).toBe('invalid-record');
  };
});