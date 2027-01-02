/**
 * Repository-name facts for the daemon tick. Both functions use exactly the one
 * rule of `@fleet/shared`: `sameRepositoryRef`, which knows the single declared
 * pair of names for this repository. Nothing is inferred from a forge answer,
 * and a missing or unreadable name is never a match.
 */

import { sameRepositoryRef } from '@fleet/shared';
import {
  isMergeQueueEntryLive,
  type MergeQueueEntryRecord,
  type MergeQueueRepositoryRef,
} from './merge-queue-records.js';

/** True when two elements of `repositories` name the same repository. */
export function hasRepositoryUnderTwoNames(
  repositories: readonly MergeQueueRepositoryRef[],
): boolean {
  for (let index = 0; index < repositories.length; index += 1) {
    for (let other = index + 1; other < repositories.length; other += 1) {
      if (sameRepositoryRef(repositories[index], repositories[other])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The live entries whose repository is the same as a configured one by
 * `sameRepositoryRef`, while no configured one has exactly their owner and repo.
 * The exact comparison includes letter case, as the repository digest does by which
 * a merge pass picks its rows. Input order is kept.
 */
export function entriesUnderAnotherName<T extends Pick<MergeQueueEntryRecord, 'repository' | 'state'>>(
  entries: readonly T[],
  repositories: readonly MergeQueueRepositoryRef[],
): readonly T[] {
  return entries.filter((entry) => {
    if (!isMergeQueueEntryLive(entry)) {
      return false;
    }
    const { repository } = entry;
    return (
      repositories.some((candidate) => sameRepositoryRef(repository, candidate)) &&
      !repositories.some(
        (candidate) => candidate.owner === repository.owner && candidate.repo === repository.repo,
      )
    );
  });
}
