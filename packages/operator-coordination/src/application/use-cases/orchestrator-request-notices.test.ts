/**
 * Lane O10 unit tests for the orchestrator request notice emitters and the
 * optional notice wiring in ReconcileOrchestratorRequestUseCase.
 *
 * Every test uses the real NotifyOwnerUseCase and RecordAttentionItemUseCase
 * behind their ports (with injected fakes for delivery, the attention store,
 * the clock and the id source) and passes `types.isProxy` from `node:util`,
 * so the emitters are exercised exactly as a composition root would wire
 * them. Untrusted records are hostile shapes: getters, proxies, array holes,
 * oversized values — each refused with a typed result, never a throw.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  AttentionItemRepositoryAdapter,
  NotifyOwnerUseCase,
  OrchestratorRequest,
  OrchestratorRequestJournalAdapter,
  hashOrchestratorRequestDigest,
  RecordAttentionItemUseCase,
  REQUEST_NOTICE_LIMITS,
  REQUEST_NOTICE_SNAPSHOT_LIMITS,
  REQUEST_STALLED_ATTENTION_ACTOR,
  REQUEST_STALLED_ATTENTION_KIND,
  buildRequestStalledAttentionBody,
  emitOrchestratorRequestTransitionNotices,
} from '@fleet/operator-coordination';
import {
  emitSavedRequestTransitionNotices,
  ReconcileOrchestratorRequestUseCase,
  requestNotificationTriggerForState,
} from '@fleet/operator-coordination/use-cases';
import type {
  AttentionItemRepositoryPort,
  OrchestratorCliKind,
  OrchestratorRequestKind,
  OrchestratorRequestRecord,
  OrchestratorRequestRepositoryPort,
  OrchestratorSessionRecord,
  OrchestratorSessionRepositoryPort,
  OwnerNotificationDeliveryPort,
  OwnerNotificationPort,
  OwnerNotificationRequest,
  ProjectProfileRecord,
  ProjectProfileRepositoryPort,
  RecordAttentionItemPort,
  StoredAttentionItem,
} from '@fleet/operator-coordination';

const NOW_ISO = '2026-10-27T10:00:00.000Z';
const REQUEST_ID = '01JB0000000000000000000000';
const PROJECT = 'example-project';
const ORCH = 'orch-example-1';
const SESSION = 'session-example-1';
const HOST = 'example-host';

/** A delivery stub that records every message it is handed. */
function recordingDelivery(): { delivery: OwnerNotificationDeliveryPort; messages: { title: string; body: string }[] } {
  const messages: { title: string; body: string }[] = [];
  return {
    messages,
    delivery: {
      async deliverOwnerNotification(message) {
        messages.push(message);
        return { outcome: 'delivered' };
      },
    },
  };
}

/** A real NotifyOwnerUseCase over a recording delivery, plus the messages. */
function realNotifier(): { port: OwnerNotificationPort; messages: { title: string; body: string }[] } {
  const { delivery, messages } = recordingDelivery();
  return {
    port: new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true }),
    messages,
  };
}

/** A real RecordAttentionItemUseCase over an in-memory store, plus the store. */
function realAttentionRecorder(): { port: RecordAttentionItemPort; repo: AttentionItemRepositoryPort } {
  const repo = new AttentionItemRepositoryAdapter();
  let counter = 0;
  return {
    port: new RecordAttentionItemUseCase({
      itemRepo: repo,
      clock: { nowIso: () => NOW_ISO },
      ids: { newItemId: () => `att-example-${(counter += 1)}` },
    }),
    repo,
  };
}

/** A record for one request in a given state, with one of the three targets. */
function record(
  state: OrchestratorRequestRecord['state'],
  overrides: Partial<OrchestratorRequestRecord> = {},
): OrchestratorRequestRecord {
  const base = {
    requestId: REQUEST_ID,
    revision: 2,
    kind: 'prepare-fix' as OrchestratorRequestKind,
    projectId: PROJECT,
    target: { attemptId: 'attempt-example-1' },
    requestedBy: { via: 'web' as const, sessionId: SESSION },
    createdAtIso: NOW_ISO,
    expiresAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
    state,
    fence: 1,
    claimCount: state === 'stalled' ? 2 : 1,
    claim: null,
    deferredUntilIso: null,
    reason: null,
    linked: null,
  };
  return Object.freeze({ ...base, ...overrides });
}

/** Both real ports wired together, for the combined tests. */
function bothPorts(): {
  deps: { ownerNotification: OwnerNotificationPort; recordAttentionItem: RecordAttentionItemPort };
  messages: { title: string; body: string }[];
  repo: AttentionItemRepositoryPort;
} {
  const { port, messages } = realNotifier();
  const attention = realAttentionRecorder();
  return {
    deps: { ownerNotification: port, recordAttentionItem: attention.port },
    messages,
    repo: attention.repo,
  };
}

async function storedItems(repo: AttentionItemRepositoryPort): Promise<readonly StoredAttentionItem[]> {
  return repo.list({ projectId: PROJECT });
}

describe('requestNotificationTriggerForState (O10)', () => {
  it('returns null for an inherited object property name rather than a function', () => {
    for (const inherited of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect(requestNotificationTriggerForState(inherited as never)).toBeNull();
    }
  });

  it('maps each notifying state to its fixed trigger and every other state to null', () => {
    expect(requestNotificationTriggerForState('claimed')).toBe('request-claimed');
    expect(requestNotificationTriggerForState('dispatched')).toBe('request-dispatched');
    expect(requestNotificationTriggerForState('refused')).toBe('request-refused');
    expect(requestNotificationTriggerForState('deferred')).toBe('request-deferred');
    expect(requestNotificationTriggerForState('stalled')).toBe('request-stalled');
    for (const quiet of ['queued', 'cancel-requested', 'expired', 'cancelled'] as const) {
      expect(requestNotificationTriggerForState(quiet)).toBeNull();
    }
  });
});

const build = (value: unknown) => buildRequestStalledAttentionBody(value, types.isProxy);

describe('buildRequestStalledAttentionBody (O10)', () => {
  it('maps each of the three target shapes to its subject kind and work-order linkage', () => {
    const attempt = build(record('stalled'));
    expect(attempt).toEqual({
      kind: 'request-stalled',
      projectId: PROJECT,
      subject: { kind: 'attempt', ref: 'attempt-example-1' },
      workOrderId: null,
      summary: `Orchestrator request ${REQUEST_ID} (prepare-fix) stalled after two expired claims.`,
    });
    const workOrder = build(
      record('stalled', { kind: 'start-lane-run', target: { workOrderId: 'wo-example-1' } }),
    );
    expect(workOrder?.subject).toEqual({ kind: 'work-order', ref: 'wo-example-1' });
    expect(workOrder?.workOrderId).toBe('wo-example-1');
    const run = build(
      record('stalled', { kind: 'resume-run', target: { runId: 'run-example-1' } }),
    );
    expect(run?.subject).toEqual({ kind: 'run', ref: 'run-example-1' });
    expect(run?.workOrderId).toBeNull();
  });

  it('returns null for a malformed record or a target naming none or more than one key', () => {
    expect(build(null as never)).toBeNull();
    expect(build('record' as never)).toBeNull();
    expect(build(record('stalled', { target: {} as never }))).toBeNull();
    expect(
      build(
        record('stalled', { target: { attemptId: 'a', runId: 'r' } as never }),
      ),
    ).toBeNull();
    expect(build(record('stalled', { requestId: 'a/b' }))).toBeNull();
    expect(
      build(
        record('stalled', { target: { attemptId: 'not a slug' } as never }),
      ),
    ).toBeNull();
  });

  it('never invokes a getter on the record or on the target', () => {
    let getterRuns = 0;
    const getterRecord: Record<string, unknown> = { ...record('stalled') };
    Object.defineProperty(getterRecord, 'requestId', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return REQUEST_ID;
      },
    });
    const getterTarget: Record<string, unknown> = {};
    Object.defineProperty(getterTarget, 'attemptId', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return 'attempt-example-1';
      },
    });
    expect(build(getterRecord)).toBeNull();
    expect(build(record('stalled', { target: getterTarget as never }))).toBeNull();
    expect(getterRuns).toBe(0);
  });

  it('returns null for a target key that is not the one the request kind names', () => {
    expect(build(record('stalled', { kind: 'prepare-fix', target: { runId: 'run-example-1' } as never }))).toBeNull();
    expect(build(record('stalled', { kind: 'resume-run', target: { attemptId: 'attempt-example-1' } as never }))).toBeNull();
    expect(build(record('stalled', { kind: 'start-lane-run', target: { attemptId: 'attempt-example-1' } as never }))).toBeNull();
  });

  it('returns null without throwing for a throwing getter or a throwing Proxy trap (item 1)', () => {
    // A record whose requestId is a throwing accessor: the getter is never
    // run; the field read fails closed and the body is refused with null.
    const getterRecord: Record<string, unknown> = {
      projectId: PROJECT,
      kind: 'prepare-fix',
      target: { attemptId: 'attempt-example-1' },
    };
    Object.defineProperty(getterRecord, 'requestId', {
      enumerable: true,
      get() {
        throw new Error('getter refused');
      },
    });
    expect(() => build(getterRecord as never)).not.toThrow();
    expect(build(getterRecord as never)).toBeNull();

    // A target whose ref is a throwing accessor: the getter is never run.
    const getterTarget: Record<string, unknown> = {};
    Object.defineProperty(getterTarget, 'attemptId', {
      enumerable: true,
      get() {
        throw new Error('getter refused');
      },
    });
    expect(() =>
      build(record('stalled', { target: getterTarget as never })),
    ).not.toThrow();
    expect(build(record('stalled', { target: getterTarget as never }))).toBeNull();

    // A Proxy target whose ownKeys trap throws: the enumeration fails closed.
    const throwingProxyTarget = new Proxy({ attemptId: 'attempt-example-1' }, {
      ownKeys() {
        throw new Error('trap refused');
      },
    });
    expect(() =>
      build(record('stalled', { target: throwingProxyTarget as never })),
    ).not.toThrow();
    expect(
      build(record('stalled', { target: throwingProxyTarget as never })),
    ).toBeNull();
  });

  it('returns null for a transparent Proxy record and for a Proxy target, without running a trap', () => {
    let trapRuns = 0;
    const handler: ProxyHandler<object> = {
      get(target, key) {
        trapRuns += 1;
        return Reflect.get(target, key);
      },
      getOwnPropertyDescriptor(target, key) {
        trapRuns += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      ownKeys(target) {
        trapRuns += 1;
        return Reflect.ownKeys(target);
      },
    };
    expect(build(new Proxy({ ...record('stalled') }, handler))).toBeNull();
    expect(build(record('stalled', { target: new Proxy({ attemptId: 'attempt-example-1' }, handler) as never }))).toBeNull();
    expect(trapRuns).toBe(0);
  });

  it('returns null for an array-like target and for a target carrying a prototype-polluting own key', () => {
    const polluted: Record<string, unknown> = { attemptId: 'attempt-example-1' };
    Object.defineProperty(polluted, '__proto__', { enumerable: true, value: 'x', configurable: true, writable: true });
    expect(build(record('stalled', { target: { 0: 'attempt-example-1', length: 1 } as never }))).toBeNull();
    expect(build(record('stalled', { target: polluted as never }))).toBeNull();
    expect(build(record('stalled', { target: ['attempt-example-1'] as never }))).toBeNull();
  });
});

describe('emitOrchestratorRequestTransitionNotices through the real ports (O10)', () => {
  it('notifies the owner for each of the five notifying states via the real NotifyOwnerUseCase', async () => {
    const notifying: Array<[OrchestratorRequestRecord['state'], string]> = [
      ['claimed', 'request-claimed'],
      ['dispatched', 'request-dispatched'],
      ['refused', 'request-refused'],
      ['deferred', 'request-deferred'],
      ['stalled', 'request-stalled'],
    ];
    for (const [state, trigger] of notifying) {
      const { port, messages } = realNotifier();
      const result = await emitOrchestratorRequestTransitionNotices(record(state), types.isProxy, {
        ownerNotification: port,
      });
      expect(result.notification).toEqual({ status: 'notified', trigger });
      expect(messages).toHaveLength(1);
      // The rendered text is the fixed template with the id and nothing else.
      expect(messages[0].body).not.toContain('/');
    }
  });

  it('raises the stalled attention item through the real RecordAttentionItemUseCase and refreshes idempotently', async () => {
    const { deps, repo } = bothPorts();
    const first = await emitOrchestratorRequestTransitionNotices(record('stalled'), types.isProxy, deps);
    expect(first.attention).toMatchObject({ status: 'recorded', outcome: 'raised' });
    const storedAfterFirst = await storedItems(repo);
    expect(storedAfterFirst).toHaveLength(1);
    expect(storedAfterFirst[0]?.item.kind).toBe(REQUEST_STALLED_ATTENTION_KIND);
    expect(storedAfterFirst[0]?.item.raisedBy).toBe(REQUEST_STALLED_ATTENTION_ACTOR);

    const second = await emitOrchestratorRequestTransitionNotices(record('stalled'), types.isProxy, deps);
    expect(second.attention).toMatchObject({ status: 'recorded', outcome: 'refreshed' });
    expect(await storedItems(repo)).toHaveLength(1);
  });

  it('raises the stalled item for each target shape with the matching subject and work-order id', async () => {
    const cases: Array<[OrchestratorRequestRecord['target'], OrchestratorRequestKind, string, string | null]> = [
      [{ attemptId: 'attempt-example-1' }, 'prepare-fix', 'attempt', null],
      [{ workOrderId: 'wo-example-1' }, 'start-lane-run', 'work-order', 'wo-example-1'],
      [{ runId: 'run-example-1' }, 'resume-run', 'run', null],
    ];
    for (const [target, kind, subjectKind, workOrderId] of cases) {
      const attention = realAttentionRecorder();
      const result = await emitOrchestratorRequestTransitionNotices(
        record('stalled', { kind, target }),
        types.isProxy,
        { recordAttentionItem: attention.port },
      );
      expect(result.attention).toMatchObject({ status: 'recorded', outcome: 'raised' });
      const items = await storedItems(attention.repo);
      expect(items).toHaveLength(1);
      const ref =
        subjectKind === 'attempt'
          ? (target as { attemptId: string }).attemptId
          : subjectKind === 'work-order'
            ? (target as { workOrderId: string }).workOrderId
            : (target as { runId: string }).runId;
      expect(items[0]?.item.subject).toEqual({ kind: subjectKind, ref });
      expect(items[0]?.item.workOrderId).toBe(workOrderId);
    }
  });

  it('emits neither notification nor attention item for a non-notifying state', async () => {
    const { deps, messages, repo } = bothPorts();
    for (const state of ['queued', 'cancel-requested', 'expired', 'cancelled'] as const) {
      const result = await emitOrchestratorRequestTransitionNotices(record(state), types.isProxy, deps);
      expect(result).toEqual({ notification: { status: 'skipped' }, attention: { status: 'skipped' } });
    }
    expect(messages).toHaveLength(0);
    expect(await storedItems(repo)).toHaveLength(0);
  });

  it('the limits are the frozen, declared bounds this unit reads through', () => {
    expect(REQUEST_NOTICE_LIMITS).toEqual({ idMaxLength: 128, summaryMaxChars: 1024 });
    expect(REQUEST_NOTICE_SNAPSHOT_LIMITS).toEqual({
      maxDepth: 4,
      maxKeys: 32,
      maxArrayLength: 16,
      maxNodes: 128,
      maxStringLength: 1024,
    });
    expect(Object.isFrozen(REQUEST_NOTICE_LIMITS)).toBe(true);
    expect(Object.isFrozen(REQUEST_NOTICE_SNAPSHOT_LIMITS)).toBe(true);
  });
});

describe('emitOrchestratorRequestTransitionNotices refusals (O10)', () => {
  const invalidRecord = {
    notification: { status: 'refused', reason: 'invalid-request-record' },
    attention: { status: 'skipped' },
  };

  it('refuses hostile or malformed request records without throwing', async () => {
    const sparse: unknown[] = [];
    sparse[2] = 1;
    const getterRecord: Record<string, unknown> = {};
    Object.defineProperty(getterRecord, 'requestId', {
      enumerable: true,
      get() {
        throw new Error('getter refused');
      },
    });
    const protoKey: Record<string, unknown> = {};
    Object.defineProperty(protoKey, '__proto__', {
      enumerable: true,
      value: 'polluted',
      writable: true,
      configurable: true,
    });
    protoKey['requestId'] = REQUEST_ID;
    protoKey['projectId'] = PROJECT;
    protoKey['kind'] = 'prepare-fix';
    protoKey['state'] = 'claimed';
    protoKey['target'] = { attemptId: 'attempt-example-1' };
    const stalledPollutedTarget: Record<string, unknown> = { attemptId: 'attempt-example-1' };
    Object.defineProperty(stalledPollutedTarget, '__proto__', {
      enumerable: true,
      value: 'polluted',
      writable: true,
      configurable: true,
    });
    const cases: unknown[] = [
      null,
      undefined,
      5,
      'record',
      sparse,
      new Proxy({ requestId: REQUEST_ID }, {}),
      getterRecord,
      { 0: 'record', length: 1 },
      { requestId: 'x'.repeat(4096) },
      protoKey,
      record('claimed', { requestId: 'a/b' }),
      record('claimed', { state: 'nonsense' as never }),
      record('claimed', { kind: 'unknown-kind' as never }),
      record('claimed', { projectId: '' }),
      record('stalled', { target: stalledPollutedTarget as never }),
      // Item 2: a malformed target is no longer refused at validation (only
      // its presence as a plain object is checked there); the full shape is
      // decided by buildRequestStalledAttentionBody, so the stalled case is
      // covered by the invalid-target test below.
    ];
    for (const value of cases) {
      const result = await emitOrchestratorRequestTransitionNotices(value, types.isProxy, bothPorts().deps);
      expect(result).toEqual(invalidRecord);
    }
  });

  it('reports port-missing when ownerNotification is omitted on a notifying state', async () => {
    const result = await emitOrchestratorRequestTransitionNotices(record('claimed'), types.isProxy);
    expect(result.notification).toEqual({ status: 'port-missing' });
    expect(result.attention).toEqual({ status: 'skipped' });
  });

  it('preserves suppressed notification reason without throwing', async () => {
    const port: OwnerNotificationPort = {
      async notifyOwner() {
        return { outcome: 'suppressed', reason: 'rate-limited' };
      },
    };
    const result = await emitOrchestratorRequestTransitionNotices(record('claimed'), types.isProxy, {
      ownerNotification: port,
    });
    expect(result.notification).toEqual({ status: 'suppressed', reason: 'rate-limited' });
  });

  it('preserves refused notification reason', async () => {
    const port: OwnerNotificationPort = {
      async notifyOwner() {
        return { outcome: 'refused', reason: 'the notification id is not an id slug' };
      },
    };
    const result = await emitOrchestratorRequestTransitionNotices(record('dispatched'), types.isProxy, {
      ownerNotification: port,
    });
    expect(result.notification).toEqual({ status: 'refused', reason: 'the notification id is not an id slug' });
  });

  it('catches thrown errors from ownerNotification port', async () => {
    const port: OwnerNotificationPort = {
      async notifyOwner(_request: OwnerNotificationRequest): Promise<never> {
        throw new Error('delivery exploded');
      },
    };
    const result = await emitOrchestratorRequestTransitionNotices(record('claimed'), types.isProxy, {
      ownerNotification: port,
    });
    expect(result.notification).toEqual({ status: 'failed' });
  });

  it('reports port-missing when recordAttentionItem is omitted on stalled', async () => {
    const { port } = realNotifier();
    const result = await emitOrchestratorRequestTransitionNotices(record('stalled'), types.isProxy, {
      ownerNotification: port,
    });
    expect(result.attention).toEqual({ status: 'port-missing' });
  });

  it('refuses a stalled request with a malformed target as invalid-target', async () => {
    // Item 2: validation checks only the target's presence as a plain
    // object, so a stalled record with a malformed target reaches the
    // attention-item step and is refused there with the specified
    // `{ status: 'refused', reason: 'invalid-target' }`; no item is stored.
    const malformedTargets: unknown[] = [
      {},
      { attemptId: 'a', runId: 'r' },
      { attemptId: 'not a slug' },
      { unknownKey: 'attempt-example-1' },
    ];
    for (const target of malformedTargets) {
      const attention = realAttentionRecorder();
      const result = await emitOrchestratorRequestTransitionNotices(
        record('stalled', { target: target as never }),
        types.isProxy,
        { recordAttentionItem: attention.port },
      );
      expect(result.attention).toEqual({ status: 'refused', reason: 'invalid-target' });
      expect(await storedItems(attention.repo)).toHaveLength(0);
    }
  });

  it('refuses a non-stalled record with a malformed target as an invalid record and sends no notification', async () => {
    const polluted: Record<string, unknown> = { attemptId: 'attempt-example-1' };
    Object.defineProperty(polluted, '__proto__', { enumerable: true, value: 'x', configurable: true, writable: true });
    const badTargets: unknown[] = [
      {},
      { attemptId: 'a', runId: 'r' },
      { attemptId: 'not a slug' },
      { 0: 'attempt-example-1', length: 1 },
      ['attempt-example-1'],
      polluted,
      { runId: 'run-example-1' },
    ];
    for (const target of badTargets) {
      const { port, messages } = realNotifier();
      const result = await emitOrchestratorRequestTransitionNotices(
        record('claimed', { target: target as never }),
        types.isProxy,
        { ownerNotification: port },
      );
      expect(result).toEqual(invalidRecord);
      expect(messages).toHaveLength(0);
    }
  });

  it('never reports an unknown attention outcome as recorded', async () => {
    const unknownOutcomes: unknown[] = [
      { outcome: 'mystery', item: { itemId: 'item-1' } },
      { outcome: 'raised' },
      { outcome: 'raised', item: { itemId: 5 } },
    ];
    for (const value of unknownOutcomes) {
      const port: RecordAttentionItemPort = {
        async recordAttentionItem() {
          return value as never;
        },
      };
      const result = await emitOrchestratorRequestTransitionNotices(record('stalled'), types.isProxy, {
        recordAttentionItem: port,
      });
      expect(result.attention).toEqual({ status: 'failed' });
    }
  });

  it('never reports an unknown owner-notification outcome as notified or refused', async () => {
    const port: OwnerNotificationPort = {
      async notifyOwner() {
        return { outcome: 'mystery' } as never;
      },
    };
    const result = await emitOrchestratorRequestTransitionNotices(record('claimed'), types.isProxy, {
      ownerNotification: port,
    });
    expect(result.notification).toEqual({ status: 'failed' });
  });

  it('preserves refused attention item code on store failure', async () => {
    const port: RecordAttentionItemPort = {
      async recordAttentionItem() {
        return { outcome: 'refused', code: 'store-unreadable', reason: 'the store could not be read' };
      },
    };
    const result = await emitOrchestratorRequestTransitionNotices(record('stalled'), types.isProxy, {
      recordAttentionItem: port,
    });
    expect(result.attention).toEqual({ status: 'refused', code: 'store-unreadable' });
  });

  it('catches thrown errors from recordAttentionItem port', async () => {
    const port: RecordAttentionItemPort = {
      async recordAttentionItem(): Promise<never> {
        throw new Error('store exploded');
      },
    };
    const result = await emitOrchestratorRequestTransitionNotices(record('stalled'), types.isProxy, {
      recordAttentionItem: port,
    });
    expect(result.attention).toEqual({ status: 'failed' });
  });

  it('emitSavedRequestTransitionNotices is reachable from the use-cases subpath and notifies a valid record', async () => {
    const { port, messages } = realNotifier();
    const result = await emitSavedRequestTransitionNotices(record('claimed'), types.isProxy, { ownerNotification: port });
    expect(result.notification).toEqual({ status: 'notified', trigger: 'request-claimed' });
    expect(messages).toHaveLength(1);
  });

  it('emitSavedRequestTransitionNotices refuses a malformed record and sends nothing', async () => {
    const { port, messages } = realNotifier();
    for (const bad of [null, 'record', record('claimed', { requestId: 'a/b' })]) {
      const result = await emitSavedRequestTransitionNotices(bad as never, types.isProxy, { ownerNotification: port });
      expect(result).toEqual({
        notification: { status: 'refused', reason: 'invalid-request-record' },
        attention: { status: 'skipped' },
      });
    }
    expect(messages).toHaveLength(0);
  });
});

/*
 * The ReconcileOrchestratorRequestUseCase wiring: an in-memory request store,
 * fake session/profile stores and a fake journal delegate — exactly the
 * seams the composition root injects — plus a real or hostile owner
 * notification, to prove a notice never moves the reconcile outcome.
 */

class InMemoryRequestRepo implements OrchestratorRequestRepositoryPort {
  readonly stored = new Map<string, OrchestratorRequestRecord>();

  async save(
    next: OrchestratorRequestRecord,
    expectedRevision: number,
  ): Promise<{ outcome: 'saved'; request: OrchestratorRequestRecord }> {
    const current = this.stored.get(next.requestId);
    const currentRevision = current === undefined ? 0 : current.revision;
    if (expectedRevision !== currentRevision) {
      throw new Error(`revision conflict: expected ${expectedRevision}, stored ${currentRevision}`);
    }
    this.stored.set(next.requestId, next);
    return { outcome: 'saved', request: next };
  }

  async get(requestId: string): Promise<{ outcome: 'found'; request: OrchestratorRequestRecord } | { outcome: 'missing' }> {
    const record = this.stored.get(requestId);
    return record === undefined ? { outcome: 'missing' } : { outcome: 'found', request: record };
  }

  async list(): Promise<{ outcome: 'ok'; requests: readonly OrchestratorRequestRecord[]; truncated: boolean }> {
    return { outcome: 'ok', requests: [...this.stored.values()], truncated: false };
  }
}

class FakeSessionRepo implements OrchestratorSessionRepositoryPort {
  readonly sessions = new Map<string, OrchestratorSessionRecord>();

  set(session: OrchestratorSessionRecord): void {
    this.sessions.set(session.orchestratorId, session);
  }

  async get(orchestratorId: string): Promise<{ revision: number; session: OrchestratorSessionRecord } | null> {
    const session = this.sessions.get(orchestratorId);
    return session === undefined ? null : { revision: 1, session };
  }

  async registerOrAdoptSession(): Promise<never> {
    throw new Error('not used');
  }

  async save(): Promise<never> {
    throw new Error('not used');
  }

  async list(): Promise<never> {
    throw new Error('not used');
  }
}

class FakeProfileRepo implements ProjectProfileRepositoryPort {
  profile: ProjectProfileRecord | null = null;

  async findProfileById(): Promise<ProjectProfileRecord | null> {
    return this.profile;
  }

  async saveProfile(): Promise<never> {
    throw new Error('not used');
  }

  async listProfiles(): Promise<never> {
    throw new Error('not used');
  }
}

class FakeJournalDelegate {
  readonly entries: Array<Record<string, unknown>> = [];

  async append(
    entry: Record<string, unknown>,
  ): Promise<{ outcome: 'appended'; entry: unknown } | { outcome: 'refused'; reason: string; detail: string | null }> {
    const key = entry.key as string;
    if (entry.kind === 'intent') {
      if (this.entries.some((stored) => stored.key === key && stored.kind === 'intent')) {
        return { outcome: 'refused', reason: 'duplicate-key', detail: null };
      }
    } else if (entry.kind === 'result') {
      if (!this.entries.some((stored) => stored.key === key && stored.kind === 'intent')) {
        return { outcome: 'refused', reason: 'result-without-intent', detail: null };
      }
      if (
        this.entries.some(
          (stored) => stored.key === key && stored.kind === 'result' && stored.outcome !== 'not-started',
        )
      ) {
        return { outcome: 'refused', reason: 'result-after-final', detail: null };
      }
    }
    this.entries.push({ ...entry });
    return { outcome: 'appended', entry: { ...entry } };
  }

  async listForKey(key: string): Promise<readonly unknown[]> {
    return this.entries.filter((stored) => stored.key === key).map((stored) => ({ ...stored }));
  }
}

function reconcileProfile(): ProjectProfileRecord {
  return {
    projectId: PROJECT,
    displayName: 'Example',
    repository: 'example/example',
    designatedDispatcherHost: HOST,
    policyRevision: 'policy@rev-1',
    maxConcurrentLanes: 2,
    runnerCapabilities: {},
    revision: 1,
    updatedAtIso: NOW_ISO,
    status: 'active',
    defaultBranch: null,
    clones: {},
    gateProcedures: [],
    defaultAllowedPathPrefixes: [],
    lastProbe: null,
  };
}

function reconcileRequest(): OrchestratorRequestRecord {
  const created = OrchestratorRequest.open(
    {
      requestId: REQUEST_ID,
      kind: 'prepare-fix',
      projectId: PROJECT,
      target: { attemptId: 'attempt-example-1' },
    },
    { via: 'web', sessionId: SESSION },
    NOW_ISO,
  );
  if (!created.success) {
    throw new Error(created.error.message);
  }
  return created.value.toRecord();
}

function reconcileUseCase(
  notifier: OwnerNotificationPort,
  withProxyDetector = true,
): {
  useCase: ReconcileOrchestratorRequestUseCase;
  repo: InMemoryRequestRepo;
} {
  const sessions = new FakeSessionRepo();
  const session: OrchestratorSessionRecord = {
    orchestratorId: ORCH,
    cliKind: 'conductor' as OrchestratorCliKind,
    model: null,
    host: HOST,
    projects: [PROJECT],
    claims: ['prepare-fix'],
    scopes: ['orchestrate'],
    registeredByTokenId: 'shared-bearer',
    startedAtIso: NOW_ISO,
    lastHeartbeatIso: NOW_ISO,
    leaseUntilIso: '2026-10-27T10:05:00.000Z',
    lastPolledRequestsAtIso: null,
    status: 'active',
  };
  sessions.set(session);
  const profiles = new FakeProfileRepo();
  profiles.profile = reconcileProfile();
  const repo = new InMemoryRequestRepo();
  const useCase = new ReconcileOrchestratorRequestUseCase({
    requestRepo: repo,
    sessionRepo: sessions,
    profileRepo: profiles,
    journal: new OrchestratorRequestJournalAdapter(new FakeJournalDelegate()),
    clock: { nowIso: () => NOW_ISO },
    hashDigest: hashOrchestratorRequestDigest,
    mintEntryId: (() => {
      let counter = 0;
      return () => `01JC${String(counter++).padStart(22, '0')}`;
    })(),
    ownerNotification: notifier,
    ...(withProxyDetector ? { isProxy: types.isProxy } : {}),
  });
  return { useCase, repo };
}

describe('ReconcileOrchestratorRequestUseCase notice wiring (O10)', () => {
  it('emits the claimed notice on a saved transition through the real NotifyOwnerUseCase', async () => {
    const { port, messages } = realNotifier();
    const { useCase, repo } = reconcileUseCase(port);
    await repo.save(reconcileRequest(), 0);
    const claimed = await useCase.execute('claim', {
      requestId: REQUEST_ID,
      orchestratorId: ORCH,
      expectedRevision: 1,
    });
    expect(claimed).toEqual({ outcome: 'claimed', requestId: REQUEST_ID, revision: 2, fence: 1 });
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toBe(`Request ${REQUEST_ID} claimed: an orchestrator is handling it`);
  });

  it('sends no notice, and still saves, when no proxy detector is wired', async () => {
    const { port, messages } = realNotifier();
    const { useCase, repo } = reconcileUseCase(port, false);
    await repo.save(reconcileRequest(), 0);
    const claimed = await useCase.execute('claim', {
      requestId: REQUEST_ID,
      orchestratorId: ORCH,
      expectedRevision: 1,
    });
    expect(claimed).toEqual({ outcome: 'claimed', requestId: REQUEST_ID, revision: 2, fence: 1 });
    expect(messages).toHaveLength(0);
  });

  it('ignores a throwing ownerNotification and still returns the saved reconcile outcome', async () => {
    let attempts = 0;
    const hostile: OwnerNotificationPort = {
      async notifyOwner(): Promise<never> {
        attempts += 1;
        throw new Error('delivery exploded');
      },
    };
    const { useCase, repo } = reconcileUseCase(hostile);
    await repo.save(reconcileRequest(), 0);
    const claimed = await useCase.execute('claim', {
      requestId: REQUEST_ID,
      orchestratorId: ORCH,
      expectedRevision: 1,
    });
    expect(claimed).toEqual({ outcome: 'claimed', requestId: REQUEST_ID, revision: 2, fence: 1 });
    expect(attempts).toBe(1);
  });

  it('ignores a suppressed and a refused ownerNotification and still returns the saved outcome', async () => {
    const suppressed: OwnerNotificationPort = {
      async notifyOwner() {
        return { outcome: 'suppressed', reason: 'notifications-disabled' as const };
      },
    };
    const refusedPort: OwnerNotificationPort = {
      async notifyOwner() {
        return { outcome: 'refused', reason: 'no delivery configured' };
      },
    };
    for (const port of [suppressed, refusedPort]) {
      const { useCase, repo } = reconcileUseCase(port);
      await repo.save(reconcileRequest(), 0);
      const claimed = await useCase.execute('claim', {
        requestId: REQUEST_ID,
        orchestratorId: ORCH,
        expectedRevision: 1,
      });
      expect(claimed).toEqual({ outcome: 'claimed', requestId: REQUEST_ID, revision: 2, fence: 1 });
    }
  });

  it('emits the refused notice when a recorded result refuses the request', async () => {
    const { port, messages } = realNotifier();
    const { useCase, repo } = reconcileUseCase(port);
    await repo.save(reconcileRequest(), 0);
    await useCase.execute('claim', { requestId: REQUEST_ID, orchestratorId: ORCH, expectedRevision: 1 });
    await useCase.execute('record-intent', {
      requestId: REQUEST_ID,
      orchestratorId: ORCH,
      expectedRevision: 2,
      fence: 1,
    });
    const result = await useCase.execute('record-result', {
      requestId: REQUEST_ID,
      orchestratorId: ORCH,
      expectedRevision: 2,
      fence: 1,
      outcome: 'refused',
      reasonCode: 'seat-unavailable',
      reasonKind: 'capacity',
      linkedId: null,
    });
    expect(result).toEqual({ outcome: 'result-recorded', requestId: REQUEST_ID });
    const bodies = messages.map((message) => message.body);
    expect(bodies).toContain(`Request ${REQUEST_ID} claimed: an orchestrator is handling it`);
    expect(bodies).toContain(`Request ${REQUEST_ID} refused: orchestrator declined`);
  });
});
