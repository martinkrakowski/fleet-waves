// @generated use-case scaffold — refined for lane DT4.
import type { MergeQueueRepositoryPort, MergeQueueListQuery } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { MergeQueueView, ListMergeQueuePort } from '../ports/in/ListMergeQueuePort.in-port.js';
import {
  findMergeQueueHead,
  isMergeQueueEntryLive,
  orderMergeQueue,
} from '../../domain/merge-queue-records.js';
import type { MergeQueueRepositoryRef } from '../../domain/merge-queue-records.js';
import { sameRepositoryRef } from '@fleet/shared';

/** List merge-queue entries live-first in queue order with a head per repository. */
export class ListMergeQueueUseCase implements ListMergeQueuePort {
  constructor(private readonly deps: { readonly queue: MergeQueueRepositoryPort }) {}

  async list(query: MergeQueueListQuery): Promise<MergeQueueView> {
    const all = await this.deps.queue.listMergeEntries(query);
    const filtered =
      query.repository === undefined
        ? [...all]
        : all.filter((entry) => sameRepositoryRef(entry.repository, query.repository));
    const live = filtered.filter(isMergeQueueEntryLive);
    const ordered = orderMergeQueue(live);
    const heads: { readonly repository: MergeQueueRepositoryRef; readonly headEntryId: string | null }[] = [];
    // One group per repository: the renamed repository and its earlier name are
    // one, so entries stored under either name share a group and a head. The
    // group's repository is that of its first entry, as today.
    const grouped: MergeQueueRepositoryRef[] = [];
    let queryRepositoryListed = query.repository === undefined;
    for (const entry of ordered) {
      if (grouped.some((ref) => sameRepositoryRef(ref, entry.repository))) {
        continue;
      }
      grouped.push(entry.repository);
      if (query.repository !== undefined && sameRepositoryRef(entry.repository, query.repository)) {
        queryRepositoryListed = true;
      }
      const group = ordered.filter((candidate) => sameRepositoryRef(candidate.repository, entry.repository));
      const head = findMergeQueueHead(group);
      heads.push({
        repository: { owner: entry.repository.owner, repo: entry.repository.repo },
        headEntryId: head === null ? null : head.entryId,
      });
    }
    if (!queryRepositoryListed) {
      const repository = query.repository as { readonly owner: string; readonly repo: string };
      heads.push({
        repository: { owner: repository.owner, repo: repository.repo },
        headEntryId: null,
      });
    }
    return { entries: ordered, heads };
  }
}
