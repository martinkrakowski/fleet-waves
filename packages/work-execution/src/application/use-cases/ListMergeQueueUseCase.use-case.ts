// @generated use-case scaffold — refined for lane DT4.
import type { MergeQueueRepositoryPort, MergeQueueListQuery } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type {
  MergeQueueView,
  ListMergeQueuePort,
  ListMergeQueueQuery,
} from '../ports/in/ListMergeQueuePort.in-port.js';
import {
  findMergeQueueHead,
  isMergeQueueEntryLive,
  orderMergeQueue,
  MERGE_QUEUE_ENTRY_V2_VERSION,
} from '../../domain/merge-queue-records.js';
import { DEFAULT_BASE_BRANCH, parseBaseBranch } from '../../domain/base-branch.js';
import type { MergeQueueEntryRecord, MergeQueueRepositoryRef } from '../../domain/merge-queue-records.js';
import { sameRepositoryRef } from '@fleet/shared';

/** Chain bases of live v2 entries, sorted lexicographically, each with its own ordered entries. */
function chainOrdered(live: readonly MergeQueueEntryRecord[]): readonly MergeQueueEntryRecord[] {
  const bases = new Set<string>();
  for (const entryRecord of live) {
    if (entryRecord.version !== MERGE_QUEUE_ENTRY_V2_VERSION) {
      continue;
    }
    const parsed = parseBaseBranch(entryRecord.baseBranch);
    if (parsed !== undefined && parsed !== DEFAULT_BASE_BRANCH) {
      bases.add(parsed);
    }
  }
  const sorted = [...bases].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted.flatMap((base) => orderMergeQueue(live, undefined, base));
}

/** List merge-queue entries live-first in queue order with a head per repository. */
export class ListMergeQueueUseCase implements ListMergeQueuePort {
  constructor(private readonly deps: { readonly queue: MergeQueueRepositoryPort }) {}

  async list(query: ListMergeQueueQuery): Promise<MergeQueueView> {
    // The repository adapter refuses a third own key on its list query, so
    // `allBases` never travels past this boundary.
    const repositoryQuery: MergeQueueListQuery = Object.hasOwn(query, 'allBases')
      ? query.repository === undefined
        ? { deadlineIso: query.deadlineIso }
        : { repository: query.repository, deadlineIso: query.deadlineIso }
      : query;
    const all = await this.deps.queue.listMergeEntries(repositoryQuery);
    const filtered =
      query.repository === undefined
        ? [...all]
        : all.filter((entry) => sameRepositoryRef(entry.repository, query.repository));
    const live = filtered.filter(isMergeQueueEntryLive);
    const mainOrdered = orderMergeQueue(live);
    const ordered = query.allBases === true ? [...mainOrdered, ...chainOrdered(live)] : mainOrdered;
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
