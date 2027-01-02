// @generated adapter stub — refined for the merge queue notices.
/**
 * MergeNotificationAdapter implements MergeNotificationPort over operator coordination: one attention
 * item for each pull request, raised while its newest queue entry needs somebody and resolved when not.
 *
 * The stored queue entries are the truth; each call reads them again under the lock of the memory file
 * `<stateDir>/daemon/merge-notices-<repoDigest>.json`, so a late call never brings back an older state.
 * The memory lists every item that may be open. An item is saved as `unsettled` before the attention
 * store is asked and as `told`, or taken out, only after it has answered. So at every moment, also after
 * a crash, a failed write or a spent deadline, an open item can be found and closed again, and an
 * unfinished change is repeated by the next catch-up. A damaged memory is never written: until a person
 * has removed it, notices are still told, but without that guarantee.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import type {
  MergeNotificationCatchUpRequest,
  MergeNotificationCatchUpResult,
  MergeNotificationOutcome,
  MergeNotificationPort,
  MergeNotificationRequest,
} from '../../application/ports/out/MergeNotificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../application/ports/out/MergeQueueRepositoryPort.out-port.js';
import {
  MERGE_NOTICE_ITEM_STATES,
  MERGE_NOTICE_KINDS,
  dueMergeNotification,
  firstMergeNoticeItems,
  isNewestEntryOfPull,
  mergeNotice,
  mergeNoticeItemId,
  mergeNoticeRef,
  mergeNoticeSteps,
  type MergeNoticeItem,
  type MergeNoticeItemState,
  type MergeNoticeKind,
  type MergeNoticeStep,
} from '../../domain/merge-notices.js';
import { MERGE_NOTIFICATION_EVENTS, mergeNotificationKey } from '../../domain/merge-pass-transitions.js';
import { isMergeHex12 } from '../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord, MergeQueueRepositoryRef } from '../../domain/merge-queue-records.js';
import { readExactPlainRecord } from '../../domain/plain-record-reads.js';
import { readBoundedStoreBytes, withFileLock, writeJsonAtomically } from './file-store.js';

export const MERGE_NOTICE_ACTOR = 'merge-queue';
/** The most notices one catch-up tells. */
export const MERGE_NOTICE_CATCH_UP_LIMIT = 20;

/** A notice is not started with less time than this left. */
const MIN_REMAINING_MS = 2_000;
const LOCK_TIMEOUT_MS = 2_000;
/** Room for one item of the longest names for each of the 5000 entries the queue keeps. */
const MEMORY_MAX_BYTES = 4 * 1024 * 1024;
const KEY_PATTERN = new RegExp(`^(?:${MERGE_NOTIFICATION_EVENTS.join('|')}):[0-9A-Z]{26}$`);
const REF_PATTERN = /^[\w.-]{1,100}\/[\w.-]{1,100}#[1-9]\d{0,15}$/;
/** The attention store takes printable ASCII only; another work order id is left out. */
const ID_PATTERN = /^[\x21-\x7e]{1,256}$/;
const RAISED: readonly unknown[] = ['raised', 'refreshed', 'reopened'];
const RESOLVED: readonly unknown[] = ['cleared', 'unchanged', 'not-found'];
const UNAVAILABLE: MergeNotificationOutcome = { outcome: 'unavailable', reason: 'store-unavailable' };

export interface MergeNotificationAdapterOptions {
  readonly stateDir?: string;
  readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<unknown>;
  readonly clearAttentionItem?: (request: unknown, via: 'machine', actor: string) => Promise<unknown>;
  readonly listMergeEntries?: MergeQueueRepositoryPort['listMergeEntries'];
  readonly projectIdFor?: (repository: MergeQueueRepositoryRef) => string | null;
  readonly nowIso?: () => string;
}

type Bound = Required<MergeNotificationAdapterOptions>;
/** `store-down`: the store itself does not work, so the next notice would fail as well. */
type Told = 'told' | 'not-taken' | 'store-down';
type MemoryRead =
  | { readonly status: 'ok'; readonly items: readonly MergeNoticeItem[] }
  | { readonly status: 'missing' | 'unreadable' };

/** The items that may be open, by their id; `save` writes the memory file, and does nothing for a damaged one. */
interface Memory {
  readonly items: Map<string, MergeNoticeItem>;
  readonly save: () => Promise<void>;
}

function bind(options: MergeNotificationAdapterOptions): Bound | null {
  const { stateDir, recordAttentionItem, clearAttentionItem, listMergeEntries, projectIdFor } = options;
  if (
    stateDir === undefined ||
    stateDir.trim().length === 0 ||
    recordAttentionItem === undefined ||
    clearAttentionItem === undefined ||
    listMergeEntries === undefined ||
    projectIdFor === undefined
  ) {
    return null;
  }
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  return { stateDir, recordAttentionItem, clearAttentionItem, listMergeEntries, projectIdFor, nowIso };
}

function memoryPath(bound: Bound, repoDigest: string): string {
  return join(bound.stateDir, 'daemon', `merge-notices-${repoDigest}.json`);
}

function readItem(value: unknown): MergeNoticeItem | null {
  const record = readExactPlainRecord(value, ['projectId', 'ref', 'key', 'state']);
  if (record === null) {
    return null;
  }
  const { projectId, ref, key, state } = record;
  const matches = (text: unknown, pattern: RegExp): text is string => typeof text === 'string' && pattern.test(text);
  return matches(projectId, ID_PATTERN) &&
    matches(ref, REF_PATTERN) &&
    matches(key, KEY_PATTERN) &&
    MERGE_NOTICE_ITEM_STATES.includes(state as MergeNoticeItemState)
    ? { projectId, ref, key, state: state as MergeNoticeItemState }
    : null;
}

async function readMemory(path: string): Promise<MemoryRead> {
  try {
    const read = await readBoundedStoreBytes(path, MEMORY_MAX_BYTES);
    if (read.status !== 'ok') {
      return { status: read.status === 'missing' ? 'missing' : 'unreadable' };
    }
    const record = readExactPlainRecord(JSON.parse(read.bytes.toString('utf8')), ['version', 'items']);
    if (record?.version !== 1 || !Array.isArray(record.items)) {
      return { status: 'unreadable' };
    }
    const items = record.items.map(readItem).filter((item) => item !== null);
    const complete = items.length === record.items.length && new Set(items.map(mergeNoticeItemId)).size === items.length;
    return complete ? { status: 'ok', items } : { status: 'unreadable' };
  } catch {
    return { status: 'unreadable' };
  }
}

function memoryOf(path: string, known: readonly MergeNoticeItem[]): Memory {
  const items = new Map(known.map((item) => [mergeNoticeItemId(item), item]));
  const save = async (): Promise<void> => {
    const sorted = [...items].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, item]) => item);
    await writeJsonAtomically(path, { version: 1, items: sorted });
  };
  return { items, save };
}

function projectOf(bound: Bound, repository: MergeQueueRepositoryRef): string | null {
  const projectId = bound.projectIdFor(repository);
  return projectId !== null && ID_PATTERN.test(projectId) ? projectId : null;
}

function timeLeft(bound: Bound, deadlineIso: string): boolean {
  return Date.parse(deadlineIso) - Date.parse(bound.nowIso()) >= MIN_REMAINING_MS;
}

export class MergeNotificationAdapter implements MergeNotificationPort {
  private readonly bound: Bound | null;

  constructor(options: MergeNotificationAdapterOptions = {}) {
    this.bound = bind(options);
  }

  async notifyMergeEvent(request: MergeNotificationRequest): Promise<MergeNotificationOutcome> {
    const bound = this.bound;
    if (bound === null) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const { event, id, key, deadlineIso } = request;
    if (key !== mergeNotificationKey(event, id) || !KEY_PATTERN.test(key)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    try {
      const found = (await bound.listMergeEntries({ deadlineIso })).find((entry) => entry.entryId === id);
      if (found === undefined || !isMergeHex12(found.repoDigest)) {
        return { outcome: 'refused', reason: 'unknown-entry' };
      }
      const path = memoryPath(bound, found.repoDigest);
      return await withFileLock(`${path}.lock`, () => this.notify(bound, request, found.repository, path), {
        timeoutMs: LOCK_TIMEOUT_MS,
      });
    } catch {
      return UNAVAILABLE;
    }
  }

  async catchUpMergeNotifications(request: MergeNotificationCatchUpRequest): Promise<MergeNotificationCatchUpResult> {
    const bound = this.bound;
    if (bound === null || !isMergeHex12(request.repoDigest)) {
      return { outcome: 'unavailable', told: 0 };
    }
    const path = memoryPath(bound, request.repoDigest);
    const count = { told: 0 };
    try {
      // Without a live policy nothing is touched, not even the lock, unless a live pass has told something.
      if (!request.live && (await readMemory(path)).status === 'missing') {
        return { outcome: 'completed', told: 0 };
      }
      const complete = await withFileLock(
        `${path}.lock`,
        () => (request.live ? this.catchUp(bound, request, path, count) : this.withdraw(bound, request, path)),
        { timeoutMs: LOCK_TIMEOUT_MS },
      );
      return { outcome: complete ? 'completed' : 'unavailable', told: count.told };
    } catch {
      return { outcome: 'unavailable', told: count.told };
    }
  }

  /** Tell one entry. Runs under the lock. */
  private async notify(
    bound: Bound,
    request: MergeNotificationRequest,
    repository: MergeQueueRepositoryRef,
    path: string,
  ): Promise<MergeNotificationOutcome> {
    const entries = await bound.listMergeEntries({ repository, deadlineIso: request.deadlineIso });
    const entry = entries.find((candidate) => candidate.entryId === request.id);
    if (entry === undefined || dueMergeNotification(entry) !== request.event || !isNewestEntryOfPull(entry, entries)) {
      return { outcome: 'suppressed', reason: 'not-due' };
    }
    const projectId = projectOf(bound, repository);
    if (projectId === null || !timeLeft(bound, request.deadlineIso)) {
      return UNAVAILABLE;
    }
    const target = { projectId, ref: mergeNoticeRef(entry) };
    const memory = await this.openMemory(path, entries, projectId, entry);
    const step = mergeNoticeSteps(entries, [...memory.items.values()], projectId).find(
      ({ item }) => mergeNoticeItemId(item) === mergeNoticeItemId(target),
    );
    if (step === undefined && mergeNotice(entry).action === 'raise') {
      return { outcome: 'duplicate' };
    }
    // Nothing is remembered for an ended entry, but an item told under a damaged memory may still be open.
    const answer = await (step === undefined ? this.clear(bound, target) : this.take(bound, memory, step));
    return answer === 'told' ? { outcome: 'notified' } : UNAVAILABLE;
  }

  /** The memory for one notice. Without a file it starts as the first live pass would, but for `entry` itself. */
  private async openMemory(
    path: string,
    entries: readonly MergeQueueEntryRecord[],
    projectId: string,
    entry: MergeQueueEntryRecord,
  ): Promise<Memory> {
    const read = await readMemory(path);
    if (read.status === 'unreadable') {
      return { items: new Map(), save: async () => undefined };
    }
    if (read.status === 'ok') {
      return memoryOf(path, read.items);
    }
    const memory = memoryOf(path, firstMergeNoticeItems(entries, projectId));
    memory.items.delete(mergeNoticeItemId({ projectId, ref: mergeNoticeRef(entry) }));
    return memory;
  }

  /** True when nothing is left that this call should have told. Runs under the lock. */
  private async catchUp(
    bound: Bound,
    request: MergeNotificationCatchUpRequest,
    path: string,
    count: { told: number },
  ): Promise<boolean> {
    // The list holds the entries under every name of the repository, and all of them belong to this pass.
    const entries = await bound.listMergeEntries({ repository: request.repository, deadlineIso: request.deadlineIso });
    const projectId = projectOf(bound, request.repository);
    const read = await readMemory(path);
    if (projectId === null || read.status === 'unreadable') {
      return false;
    }
    const memory = memoryOf(path, read.status === 'ok' ? read.items : firstMergeNoticeItems(entries, projectId));
    if (read.status === 'missing') {
      await memory.save();
    }
    let complete = true;
    for (const step of mergeNoticeSteps(entries, [...memory.items.values()], projectId)) {
      if (count.told >= MERGE_NOTICE_CATCH_UP_LIMIT || !timeLeft(bound, request.deadlineIso)) {
        return false;
      }
      const answer = await this.take(bound, memory, step);
      if (answer === 'store-down') {
        return false;
      }
      if (answer === 'told') {
        count.told += 1;
      } else {
        complete = false;
      }
    }
    return complete;
  }

  /** Another merger has taken over: no item may stay open that only a live pass would close. */
  private async withdraw(bound: Bound, request: MergeNotificationCatchUpRequest, path: string): Promise<boolean> {
    const read = await readMemory(path);
    if (read.status !== 'ok') {
      return read.status === 'missing';
    }
    const memory = memoryOf(path, read.items);
    let complete = true;
    for (const item of read.items.filter(({ state }) => state !== 'seen')) {
      const answer = timeLeft(bound, request.deadlineIso)
        ? await this.take(bound, memory, { action: 'close', item })
        : 'store-down';
      if (answer === 'store-down') {
        return false;
      }
      complete = complete && answer === 'told';
    }
    if (complete) {
      await fs.rm(path, { force: true });
    }
    return complete;
  }

  /** One step, with the memory saved before the attention store is asked and again after it has answered. */
  private async take(bound: Bound, memory: Memory, step: MergeNoticeStep): Promise<Told> {
    const id = mergeNoticeItemId(step.item);
    if (step.item.state !== 'seen') {
      // Written each time, also when it says so already: a memory that cannot be written stops the raise.
      memory.items.set(id, { ...step.item, state: 'unsettled' });
      await memory.save();
      const answer = await (step.action === 'raise' ? this.raise(bound, step) : this.clear(bound, step.item));
      if (answer !== 'told') {
        return answer;
      }
    }
    if (step.action === 'raise') {
      memory.items.set(id, step.item);
    } else {
      memory.items.delete(id);
    }
    await memory.save();
    return 'told';
  }

  private async raise(bound: Bound, step: Extract<MergeNoticeStep, { action: 'raise' }>): Promise<Told> {
    const { item, kind, summary, workOrderId } = step;
    // One open item for each pull request: what the other kind said is over. It is closed first, so an open
    // item is not raised again and again for a close that fails. A close that is refused does not hold the
    // notice back: the item is closed with the pull request, as every close asks for both kinds.
    const closed = await this.clear(bound, item, MERGE_NOTICE_KINDS.filter((other) => other !== kind));
    if (closed === 'store-down') {
      return closed;
    }
    return this.ask(RAISED, () =>
      bound.recordAttentionItem(
        {
          projectId: item.projectId,
          kind,
          subject: { kind: 'pr', ref: item.ref },
          workOrderId: workOrderId !== null && ID_PATTERN.test(workOrderId) ? workOrderId : null,
          summary,
        },
        MERGE_NOTICE_ACTOR,
      ),
    );
  }

  private async clear(
    bound: Bound,
    item: Pick<MergeNoticeItem, 'projectId' | 'ref'>,
    kinds: readonly MergeNoticeKind[] = MERGE_NOTICE_KINDS,
  ): Promise<Told> {
    let refused = false;
    for (const kind of kinds) {
      const subject = { kind: 'pr', ref: item.ref };
      const request = { action: 'resolve', projectId: item.projectId, kind, subject, reason: 'resolved' };
      const answer = await this.ask(RESOLVED, () => bound.clearAttentionItem(request, 'machine', MERGE_NOTICE_ACTOR));
      if (answer === 'store-down') {
        return answer;
      }
      // A refused kind does not keep the other one open.
      refused ||= answer === 'not-taken';
    }
    return refused ? 'not-taken' : 'told';
  }

  private async ask(accepted: readonly unknown[], call: () => Promise<unknown>): Promise<Told> {
    try {
      const answer = (await call()) as { readonly outcome?: unknown; readonly code?: unknown } | null | undefined;
      if (accepted.includes(answer?.outcome)) {
        return 'told';
      }
      return answer?.outcome === 'refused' && answer.code !== 'store-unreadable' ? 'not-taken' : 'store-down';
    } catch {
      return 'store-down';
    }
  }
}
