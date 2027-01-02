import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AttentionItemRepositoryAdapter,
  ClearAttentionItemUseCase,
  RecordAttentionItemUseCase,
} from '@fleet/operator-coordination';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MergeNotificationAdapter, type MergeNotificationAdapterOptions } from './MergeNotificationAdapter.adapter.js';
import { dueMergeNotification } from '../../domain/merge-notices.js';
import { mergeNotificationKey } from '../../domain/merge-pass-transitions.js';
import type { MergeQueueEntryRecord } from '../../domain/merge-queue-records.js';

/** Every write, to the memory and to the attention store, goes through `hook.run`, so a test can cut at each. */
const hook = vi.hoisted(() => ({ run: async <T>(write: () => Promise<T>): Promise<T> => write() }));
vi.mock('./file-store.js', async (original) => {
  const real = await original<typeof import('./file-store.js')>();
  return { ...real, writeJsonAtomically: (path: string, data: unknown) => hook.run(() => real.writeJsonAtomically(path, data)) };
});
const uncut = hook.run;

const DIGEST = '0123456789ab';
const REPOSITORY = { owner: 'acme', repo: 'app' };
const NOW = '2027-01-01T12:00:00.000Z';
const DEADLINE = '2027-01-01T12:10:00.000Z';

const byText = (left: string, right: string): number => (left < right ? -1 : 1);

function ulid(n: number): string {
  return `01JC${String(n).padStart(22, '0')}`;
}

function entry(n: number, changes: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: 1, entryId: ulid(n), repository: REPOSITORY, repoDigest: DIGEST, pullRequest: n,
    headOid: '0123456789abcdef0123456789abcdef01234567', state: 'parked', reason: 'checks', attempt: 1,
    notBeforeIso: null, enqueuedAtIso: '2027-01-01T10:00:00.000Z', enqueuedBy: 'cli', supersedes: null,
    runId: null, attemptId: null, workOrderId: null, tier: 1, verifiedHeadOid: null, verifiedBy: null,
    policyRevision: null, premergeReceiptHeadOid: null, veto: null, mergeCommitOid: null, mergedAtIso: null,
    revision: 1, ...changes,
  };
}

describe('MergeNotificationAdapter', () => {
  let stateDir: string;
  let memory: string;
  let items: AttentionItemRepositoryAdapter;
  let entries: MergeQueueEntryRecord[];
  let minted: number;
  let calls: string[];

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(join(tmpdir(), 'merge-notices-'));
    memory = join(stateDir, 'daemon', `merge-notices-${DIGEST}.json`);
    items = new AttentionItemRepositoryAdapter({ stateDir });
    entries = [];
    minted = 0;
    calls = [];
  });

  afterEach(async () => {
    hook.run = uncut;
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  function adapter(changes: MergeNotificationAdapterOptions = {}): MergeNotificationAdapter {
    const clock = { nowIso: () => NOW };
    const record = new RecordAttentionItemUseCase({
      itemRepo: items, clock, ids: { newItemId: () => `item-${++minted}` },
    });
    const clear = new ClearAttentionItemUseCase({ itemRepo: items, clock });
    return new MergeNotificationAdapter({
      stateDir,
      recordAttentionItem: (body, actor) => {
        calls.push(`raise ${(body as { subject: { ref: string } }).subject.ref}`);
        return hook.run(() => record.recordAttentionItem(body, actor));
      },
      clearAttentionItem: (request, via, actor) => {
        const { kind, subject } = request as { kind: string; subject: { ref: string } };
        if (kind === 'merge-entry') calls.push(`resolve ${subject.ref}`);
        return hook.run(() => clear.clearAttentionItem(request, via, actor));
      },
      listMergeEntries: async () => entries,
      projectIdFor: () => 'proj-1',
      nowIso: () => NOW,
      ...changes,
    });
  }

  function notify(target: MergeNotificationAdapter, stored: MergeQueueEntryRecord) {
    const event = dueMergeNotification(stored)!;
    return target.notifyMergeEvent({
      event, id: stored.entryId, key: mergeNotificationKey(event, stored.entryId), deadlineIso: DEADLINE,
    });
  }

  function catchUp(target: MergeNotificationAdapter, live = true) {
    return target.catchUpMergeNotifications({ repository: REPOSITORY, repoDigest: DIGEST, deadlineIso: DEADLINE, live });
  }

  async function openItems(): Promise<readonly string[]> {
    const stored = await items.list({});
    return stored.map(({ item }) => `${item.subject.ref} ${item.kind} ${item.state} ${item.raisedCount}`).sort(byText);
  }

  /** The remembered items as `<ref> <key> <state>`. */
  async function told(): Promise<readonly string[]> {
    const { items: known } = JSON.parse(await fs.readFile(memory, 'utf8')) as { items: Record<string, string>[] };
    return known.map(({ ref, key, state }) => `${ref} ${key} ${state}`);
  }

  it('raises one item for a parked entry and tells it once', async () => {
    entries = [];
    await catchUp(adapter());
    entries = [entry(1, { workOrderId: 'order 1' }), entry(2, { workOrderId: 'order-2', runId: 'run-2' })];

    expect(await notify(adapter(), entries[0])).toEqual({ outcome: 'notified' });
    expect(await notify(adapter(), entries[1])).toEqual({ outcome: 'notified' });
    expect(await notify(adapter(), entries[0])).toEqual({ outcome: 'duplicate' });

    expect(await openItems()).toEqual(['acme/app#1 merge-entry open 1', 'acme/app#2 merge-entry open 1']);
    const [first, second] = [...(await items.list({}))].sort((l, r) => (l.item.subject.ref < r.item.subject.ref ? -1 : 1));
    expect(first.item).toMatchObject({ kind: 'merge-entry', raisedBy: 'merge-queue', workOrderId: null, projectId: 'proj-1' });
    expect(second.item.workOrderId).toBe('order-2');
    expect(await told()).toEqual([`acme/app#1 parked:${ulid(1)} told`, `acme/app#2 parked:${ulid(2)} told`]);
  });

  it('a merge resolves the item and raises none', async () => {
    entries = [entry(1)];
    await catchUp(adapter());
    entries = [entry(1, { state: 'merged', reason: null }), entry(2, { state: 'merged', reason: null })];

    expect(await notify(adapter(), entries[0])).toEqual({ outcome: 'notified' });
    expect(await notify(adapter(), entries[1])).toEqual({ outcome: 'notified' });

    expect(await openItems()).toEqual(['acme/app#1 merge-entry cleared 1']);
  });

  it('a drop is told only when no run owns the entry', async () => {
    await catchUp(adapter());
    entries = [entry(1, { state: 'dropped', runId: 'run-1' }), entry(2, { state: 'dropped' })];

    await notify(adapter(), entries[0]);
    await notify(adapter(), entries[1]);

    expect(await openItems()).toEqual(['acme/app#2 merge-entry open 1']);
  });

  it('a late notice never brings back an item that a merge has resolved', async () => {
    entries = [entry(1)];
    const late = entries[0];
    const target = adapter({
      listMergeEntries: async () => {
        const answer = entries;
        // The merge is recorded and told between the first read and the lock of the late notice.
        if (answer[0] === late) {
          entries = [entry(1, { state: 'merged', reason: null })];
          await notify(adapter(), entries[0]);
        }
        return answer;
      },
    });

    expect(await notify(target, late)).toEqual({ outcome: 'suppressed', reason: 'not-due' });

    expect(calls).toEqual(['resolve acme/app#1']);
    expect(await openItems()).toEqual([]);
  });

  it('two notices at once raise the item once', async () => {
    await catchUp(adapter());
    entries = [entry(1)];

    const answers = await Promise.all([notify(adapter(), entries[0]), notify(adapter(), entries[0])]);

    expect(answers.map(({ outcome }) => outcome).sort()).toEqual(['duplicate', 'notified']);
    expect(await openItems()).toEqual(['acme/app#1 merge-entry open 1']);
  });

  it('an older entry of the same pull request says nothing', async () => {
    await catchUp(adapter());
    entries = [
      entry(1, { pullRequest: 5, state: 'dropped', reason: 'closed' }),
      entry(2, { pullRequest: 5 }),
      entry(3, { pullRequest: 6, state: 'dropped' }),
      entry(4, { pullRequest: 6, state: 'merged', reason: null }),
    ];

    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 1 });
    expect(await notify(adapter(), entries[0])).toEqual({ outcome: 'suppressed', reason: 'not-due' });
    expect(await notify(adapter(), entries[2])).toEqual({ outcome: 'suppressed', reason: 'not-due' });

    expect(await openItems()).toEqual(['acme/app#5 merge-entry open 1']);
  });

  it('catches up a missed notice once', async () => {
    await catchUp(adapter());
    entries = [entry(1)];

    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 1 });
    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 0 });

    expect(await openItems()).toEqual(['acme/app#1 merge-entry open 1']);
  });

  it('does not announce what was there before', async () => {
    entries = [entry(1, { state: 'merged', reason: null }), entry(2, { state: 'dropped' }), entry(3)];

    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 1 });
    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 0 });

    expect(calls).toEqual(['raise acme/app#3']);
  });

  it('sends at most 20 in one call and the rest in the next', async () => {
    entries = Array.from({ length: 25 }, (_, index) => entry(index + 1));

    expect(await catchUp(adapter())).toEqual({ outcome: 'unavailable', told: 20 });
    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 5 });
    expect(new Set(calls).size).toBe(25);
  });

  it('a store that fails leaves the notice due', async () => {
    await catchUp(adapter());
    entries = [entry(1), entry(2)];
    let asked = 0;
    for (const answer of [
      async () => Promise.reject(new Error('down')),
      async () => ({ outcome: 'refused', code: 'store-unreadable' }),
      async () => undefined,
    ]) {
      const broken = adapter({ recordAttentionItem: () => ((asked += 1), answer()) });
      expect(await notify(broken, entries[0])).toEqual({ outcome: 'unavailable', reason: 'store-unavailable' });
      expect(await catchUp(broken)).toEqual({ outcome: 'unavailable', told: 0 });
    }
    expect(asked).toBe(6); // a catch-up ends at the first failure of the store

    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 2 });
  });

  it('a notice that is refused for ever does not hold back the others', async () => {
    await catchUp(adapter());
    entries = Array.from({ length: 22 }, (_, index) => entry(index + 1));
    const good = adapter();
    const picky = adapter({
      projectIdFor: () => 'proj-1',
      recordAttentionItem: async (body) =>
        (body as { subject: { ref: string } }).subject.ref === 'acme/app#1'
          ? { outcome: 'raised' }
          : { outcome: 'refused', code: 'request' },
    });

    expect(await catchUp(picky)).toEqual({ outcome: 'unavailable', told: 1 });
    expect((await told()).filter((line) => line.endsWith(' told'))).toEqual([`acme/app#1 parked:${ulid(1)} told`]);
    expect(await catchUp(adapter({ projectIdFor: () => null }))).toEqual({ outcome: 'unavailable', told: 0 });
    expect(await catchUp(good)).toMatchObject({ told: 20 });
  });

  it('does not raise a hold again at each pass while the item of the other kind cannot be closed', async () => {
    for (const answer of [{ outcome: 'refused', code: 'request' }, { outcome: 'refused', code: 'store-unreadable' }]) {
      await fs.rm(stateDir, { recursive: true, force: true });
      items = new AttentionItemRepositoryAdapter({ stateDir });
      entries = [entry(1)];
      await catchUp(adapter());
      entries = [entry(1, { reason: 'veto-hold' })];
      const stuck = adapter({ clearAttentionItem: async () => answer });
      for (let pass = 0; pass < 3; pass += 1) await catchUp(stuck);
      const held = (await openItems()).filter((line) => line.includes('merge-held'));
      expect(held).toEqual(answer.code === 'request' ? ['acme/app#1 merge-held open 1'] : []);

      await catchUp(adapter());
      expect(await openItems()).toContain('acme/app#1 merge-held open 1');
      entries = [entry(1, { state: 'merged', reason: null })];
      await catchUp(adapter());
      expect((await openItems()).every((line) => line.includes(' cleared '))).toBe(true);
    }
  });

  it('closes the item of each kind although the other one is refused for good', async () => {
    const refusing = (refusedKind: string) => {
      const real = new ClearAttentionItemUseCase({ itemRepo: items, clock: { nowIso: () => NOW } });
      return adapter({
        clearAttentionItem: async (request, via, actor) =>
          (request as { kind: string }).kind === refusedKind
            ? { outcome: 'refused', code: 'request' }
            : real.clearAttentionItem(request, via, actor),
      });
    };
    for (const [refusedKind, reason, open] of [['merge-entry', 'veto-hold', 'merge-held'], ['merge-held', 'checks', 'merge-entry']] as const) {
      await fs.rm(stateDir, { recursive: true, force: true });
      items = new AttentionItemRepositoryAdapter({ stateDir });
      entries = [entry(1, { reason })];
      await catchUp(refusing(refusedKind));
      expect(await openItems()).toEqual([`acme/app#1 ${open} open 1`]);

      entries = [entry(1, { state: 'merged', reason: null })];
      expect(await catchUp(refusing(refusedKind))).toEqual({ outcome: 'unavailable', told: 0 }); // the refused kind stays due
      expect(await openItems()).toEqual([`acme/app#1 ${open} cleared 1`]);
    }
  });

  it('raises nothing while the memory cannot be written', async () => {
    await catchUp(adapter());
    entries = [entry(1)];
    await notify(adapter({ recordAttentionItem: async () => undefined }), entries[0]); // left unsettled
    let raised = 0;
    const working = adapter({
      recordAttentionItem: async () => ((raised += 1), { outcome: 'raised' }),
      clearAttentionItem: async () => ({ outcome: 'not-found' }),
    });
    hook.run = async () => Promise.reject(new Error('read-only')); // the memory alone: both answers above bypass it

    for (let pass = 0; pass < 2; pass += 1) {
      expect(await catchUp(working)).toEqual({ outcome: 'unavailable', told: 0 });
    }
    expect(raised).toBe(0);

    hook.run = uncut;
    expect(await catchUp(working)).toEqual({ outcome: 'completed', told: 1 });
    expect(raised).toBe(1);
  });

  it('a repeat after a crash keeps one item', async () => {
    await catchUp(adapter());
    entries = [entry(1)];
    const before = await fs.readFile(memory);
    await notify(adapter(), entries[0]);
    await fs.writeFile(memory, before); // the crash came before the key was written

    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 1 });

    expect(await openItems()).toEqual(['acme/app#1 merge-entry open 2']);
  });

  it('a damaged memory is left alone and does not silence a new notice', async () => {
    await fs.mkdir(join(stateDir, 'daemon'));
    for (const text of ['{', '{"version":2,"items":[]}', '{"version":1,"items":["../x"]}', '{"version":1,"items":[],"more":1}']) {
      await fs.writeFile(memory, text);
      entries = [entry(1)];
      calls = [];
      expect(await notify(adapter(), entries[0])).toEqual({ outcome: 'notified' });
      expect(await catchUp(adapter())).toEqual({ outcome: 'unavailable', told: 0 });
      expect(calls).toEqual(['raise acme/app#1']);
      expect(await fs.readFile(memory, 'utf8')).toBe(text);
    }
  });

  it('tells a second hold of the same entry', async () => {
    const held = entry(1, { reason: 'veto-hold' });
    entries = [held];
    await catchUp(adapter());
    entries = [entry(1, { state: 'queued', reason: null })];
    await catchUp(adapter());
    expect(await openItems()).toEqual(['acme/app#1 merge-held cleared 1']);
    entries = [held];

    expect(await notify(adapter(), held)).toEqual({ outcome: 'notified' });

    expect(await openItems()).toEqual(['acme/app#1 merge-held open 2']);
  });

  it('a pull request has one open item, of the kind that fits now', async () => {
    entries = [entry(1)];
    await catchUp(adapter());
    entries = [entry(1, { reason: 'veto-hold' })];
    await notify(adapter(), entries[0]);
    entries = [entry(1)];

    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 1 });

    expect(await openItems()).toEqual(['acme/app#1 merge-entry open 2', 'acme/app#1 merge-held cleared 1']);
  });

  it('without a live policy it closes what a live pass opened and starts afresh at the next switch', async () => {
    entries = [entry(1), entry(2, { reason: 'veto-hold' }), entry(3)];
    expect(await catchUp(adapter(), false)).toEqual({ outcome: 'completed', told: 0 });
    await expect(fs.readdir(join(stateDir, 'daemon'))).rejects.toMatchObject({ code: 'ENOENT' });
    await catchUp(adapter());
    entries = [entry(1, { state: 'dropped', reason: 'checks' }), entries[1], entry(3, { state: 'merged', reason: null })];
    const down = adapter({ clearAttentionItem: async () => ({ outcome: 'refused', code: 'store-unreadable' }) });
    expect(await catchUp(down, false)).toEqual({ outcome: 'unavailable', told: 0 });

    expect(await catchUp(adapter(), false)).toEqual({ outcome: 'completed', told: 0 });

    expect(await openItems()).toEqual([
      'acme/app#1 merge-entry cleared 1', 'acme/app#2 merge-held cleared 1', 'acme/app#3 merge-entry cleared 1',
    ]);
    await expect(fs.access(memory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 1 });
    expect(await openItems()).toEqual([
      'acme/app#1 merge-entry cleared 1', 'acme/app#2 merge-held open 2', 'acme/app#3 merge-entry cleared 1',
    ]);
  });

  it('starts no notice with less than two seconds left and forgets entries that are gone', async () => {
    entries = [entry(1)];
    await catchUp(adapter());
    entries = [entry(2)];

    expect(await catchUp(adapter({ nowIso: () => '2027-01-01T12:09:58.001Z' }))).toEqual({ outcome: 'unavailable', told: 0 });

    expect(calls).toEqual(['raise acme/app#1']);
    expect(await told()).toEqual([`acme/app#1 parked:${ulid(1)} told`]);
    expect(await notify(adapter({ nowIso: () => '2027-01-01T12:09:58.001Z' }), entries[0])).toMatchObject({ outcome: 'unavailable' });

    expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 2 });
    expect(await openItems()).toEqual(['acme/app#1 merge-entry cleared 1', 'acme/app#2 merge-entry open 1']);
    expect(await told()).toEqual([`acme/app#2 parked:${ulid(2)} told`]);
  });

  it('tells a second park after a release, also after a hold in between', async () => {
    const released = entry(1, { state: 'queued', reason: null });
    entries = [entry(1)];
    await catchUp(adapter());
    for (const between of [[released], [entry(1, { reason: 'veto-hold' }), released]]) {
      for (const step of between) {
        entries = [step];
        await catchUp(adapter());
      }
      expect((await openItems())[0]).toMatch(/^acme\/app#1 merge-entry cleared/);
      entries = [entry(1)];
      expect(await notify(adapter(), entries[0])).toEqual({ outcome: 'notified' });
      expect((await openItems())[0]).toMatch(/^acme\/app#1 merge-entry open/);
    }
  });

  it('a first notice remembers nothing of another repository', async () => {
    const other = entry(2, { state: 'dropped', repository: { owner: 'acme', repo: 'web' }, repoDigest: 'ba9876543210' });
    entries = [entry(1), other, entry(3, { state: 'dropped' })];
    const listMergeEntries: MergeNotificationAdapterOptions['listMergeEntries'] = async ({ repository }) =>
      entries.filter((stored) => repository === undefined || stored.repository.repo === repository.repo);

    expect(await notify(adapter({ listMergeEntries }), entries[0])).toEqual({ outcome: 'notified' });

    expect(await told()).toEqual([`acme/app#1 parked:${ulid(1)} told`, `acme/app#3 dropped:${ulid(3)} seen`]);
  });

  it('catches up an entry that is stored under an earlier name of the repository', async () => {
    await catchUp(adapter());
    const earlier = { owner: 'acme', repo: 'old' };
    entries = [entry(1, { repository: earlier, repoDigest: 'ba9876543210' })];
    const projectIdFor = ({ repo }: { readonly repo: string }) => (repo === 'app' ? 'proj-1' : null);

    expect(await catchUp(adapter({ projectIdFor }))).toEqual({ outcome: 'completed', told: 1 });
    expect(await openItems()).toEqual(['acme/old#1 merge-entry open 1']);
    await catchUp(adapter({ projectIdFor }), false);
    expect(await openItems()).toEqual(['acme/old#1 merge-entry cleared 1']);
  });

  it('makes progress in every call when many items are to be closed', async () => {
    entries = Array.from({ length: 6 }, (_, index) => entry(index + 1));
    await catchUp(adapter());
    entries = [entry(7)];
    calls = [];
    const answers: unknown[] = [];
    for (let call = 0; call < 7; call += 1) {
      let asked = 0;
      // The time is used up after the first step of each call.
      const nowIso = () => ((asked += 1) === 1 ? NOW : DEADLINE);
      answers.push(await catchUp(adapter({ nowIso })));
    }
    expect(answers).toEqual([...Array(6).fill({ outcome: 'unavailable', told: 1 }), { outcome: 'completed', told: 1 }]);
    expect(calls[0]).toBe('raise acme/app#7');
    expect((await openItems()).filter((line) => line.includes(' open '))).toEqual(['acme/app#7 merge-entry open 1']);
  });

  it('keeps an item that could not be closed and closes it later', async () => {
    const refusing = adapter({ clearAttentionItem: async () => ({ outcome: 'refused', code: 'conflict' }) });
    for (const live of [true, false]) {
      entries = [entry(1)];
      await catchUp(adapter());
      entries = live ? [entry(1, { state: 'merged', reason: null })] : entries;
      expect(await catchUp(refusing, live)).toEqual({ outcome: 'unavailable', told: 0 });
      expect((await openItems())[0]).toContain(' open ');
      expect(await catchUp(adapter(), live)).toMatchObject({ outcome: 'completed' });
      expect((await openItems())[0]).toContain(' cleared ');
    }
  });

  describe('a cut at any write', () => {
    const held = entry(1, { reason: 'veto-hold' });
    const merged = entry(1, { state: 'merged', reason: null });
    const queued = entry(1, { state: 'queued', reason: null });
    const old = entry(2, { state: 'dropped' });
    const isOpen = (line: string): boolean => line.includes(' open ');

    /** An open item that the memory does not name could never be closed again. */
    async function expectEveryOpenItemRemembered(): Promise<void> {
      const open = (await openItems()).filter(isOpen).map((line) => line.split(' ')[0]);
      const known = await told().catch(() => []);
      const remembered = known.filter((line) => !line.endsWith(' seen')).map((line) => line.split(' ')[0]);
      expect(remembered).toEqual(expect.arrayContaining(open));
    }

    /** Cut write number `at`: it is lost or done; then the process is gone, or only this write failed, or the time is up. */
    function cutAt(at: number, done: boolean, kind: 'crash' | 'failure' | 'deadline') {
      const state = { writes: 0, spent: false };
      hook.run = async (write) => {
        state.writes += 1;
        if (kind === 'deadline') {
          state.spent ||= state.writes >= at;
          return write();
        }
        if (state.writes < at || (state.writes > at && kind === 'failure')) {
          return write();
        }
        if (state.writes === at && done) {
          await write();
        }
        throw new Error('cut');
      };
      return { state, nowIso: () => (state.spent ? DEADLINE : NOW) };
    }

    it.each([
      { title: 'the first park', before: null, now: [entry(1), old], after: [entry(1), old], open: ['merge-entry'] },
      { title: 'a park', before: [], now: [entry(1)], after: [entry(1)], open: ['merge-entry'] },
      { title: 'a merge', before: [entry(1)], now: [merged], after: [merged], open: [] },
      { title: 'a hold after a park', before: [entry(1)], now: [held], after: [held], open: ['merge-held'] },
      { title: 'a lifted hold that is held again', before: [held], now: [queued], after: [held], open: ['merge-held'] },
      { title: 'an entry that is gone', before: [entry(1)], now: [], after: [], open: [] },
    ])('is repaired by the next call: $title', async ({ before, now, after, open }) => {
      for (const { kind, done } of [
        { kind: 'crash', done: false }, { kind: 'crash', done: true }, { kind: 'failure', done: false }, { kind: 'deadline', done: true },
      ] as const) {
        for (const through of ['catch-up', 'notice', 'withdrawal'] as const) {
          for (let at = 1, reached = true; reached; at += 1) {
            await fs.rm(stateDir, { recursive: true, force: true });
            items = new AttentionItemRepositoryAdapter({ stateDir });
            if (before !== null) {
              entries = before;
              await catchUp(adapter());
            }
            entries = now;
            const { state, nowIso } = cutAt(at, done, kind);
            if (through === 'notice' && now.length > 0 && dueMergeNotification(now[0]) !== null) {
              await notify(adapter({ nowIso }), now[0]);
            } else {
              await catchUp(adapter({ nowIso }), through !== 'withdrawal');
            }
            hook.run = uncut;
            reached = state.writes >= at;
            await expectEveryOpenItemRemembered();

            entries = after;
            expect(await catchUp(adapter())).toMatchObject({ outcome: 'completed' });
            const lines = (await openItems()).filter(isOpen).map((line) => line.split(' ').slice(0, 2).join(' '));
            expect(lines).toEqual(open.map((itemKind) => `acme/app#1 ${itemKind}`));
            expect(await catchUp(adapter())).toEqual({ outcome: 'completed', told: 0 });
            expect(await catchUp(adapter(), false)).toEqual({ outcome: 'completed', told: 0 });
            expect((await openItems()).filter(isOpen)).toEqual([]);
          }
        }
      }
    }, 120_000);
  });

  it('refuses a request with a foreign key', async () => {
    entries = [entry(1)];
    const answer = await adapter().notifyMergeEvent({ event: 'parked', id: ulid(1), key: `merged:${ulid(1)}`, deadlineIso: DEADLINE });
    expect(answer).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await notify(adapter(), entry(9))).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
    expect(calls).toEqual([]);
  });

  it('refuses without a store', async () => {
    for (const missing of ['stateDir', 'recordAttentionItem', 'clearAttentionItem', 'listMergeEntries', 'projectIdFor']) {
      const target = adapter({ [missing]: undefined });
      expect(await notify(target, entry(1))).toEqual({ outcome: 'refused', reason: 'not-configured' });
      expect(await catchUp(target)).toEqual({ outcome: 'unavailable', told: 0 });
    }
  });
});
