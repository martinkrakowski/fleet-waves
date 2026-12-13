// @generated use-case scaffold — refined for lane DT4.
import type { MergeQueueRepositoryPort, MergeQueueListQuery } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { MergeQueueView, ListMergeQueuePort } from '../ports/in/ListMergeQueuePort.in-port.js';
import {
  findMergeQueueHead,
  isMergeQueueEntryLive,
  orderMergeQueue,
} from '../../domain/merge-queue-records.js';
import type { MergeQueueRepositoryRef } from '../../domain/merge-queue-records.js';
import { canonicalRepositorySlug, sameRepository } from '@fleet/shared';

/** List merge-queue entries live-first in queue order with a head per repository. */
export class ListMergeQueueUseCase implements ListMergeQueuePort {
  constructor(private readonly deps: { readonly queue: MergeQueueRepositoryPort }) {}

  async list(query: MergeQueueListQuery): Promise<MergeQueueView> {
    const all = await this.deps.queue.listMergeEntries(query);
    const filtered =
      query.repository === undefined
        ? [...all]
        : all.filter(
            (entry) => sameRepository(entry.repository, query.repository!),
          );
    const live = filtered.filter(isMergeQueueEntryLive);
    const ordered = orderMergeQueue(live);
    const heads: { readonly repository: MergeQueueRepositoryRef; readonly headEntryId: string | null }[] = [];
    const seen = new Set<string>();
    for (const entry of ordered) {
      const key = canonicalRepositorySlug(`${entry.repository.owner}/${entry.repository.repo}`);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const group = ordered.filter(
        (candidate) => sameRepository(candidate.repository, entry.repository),
      );
      const head = findMergeQueueHead(group);
      heads.push({
        repository: { owner: entry.repository.owner, repo: entry.repository.repo },
        headEntryId: head === null ? null : head.entryId,
      });
    }
    if (query.repository !== undefined && !seen.has(canonicalRepositorySlug(`${query.repository.owner}/${query.repository.repo}`))) {
      heads.push({
        repository: { owner: query.repository.owner, repo: query.repository.repo },
        headEntryId: null,
      });
    }
    return { entries: ordered, heads };
  }
}
