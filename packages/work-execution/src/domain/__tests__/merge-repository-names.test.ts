import { describe, expect, it } from 'vitest';

import { entriesUnderAnotherName, hasRepositoryUnderTwoNames } from '../merge-repository-names.js';
import type {
  MergeQueueEntryRecord,
  MergeQueueEntryState,
  MergeQueueRepositoryRef,
} from '../merge-queue-records.js';

const EARLIER: MergeQueueRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const CURRENT: MergeQueueRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const FORK: MergeQueueRepositoryRef = { owner: 'someone', repo: 'fleet-waves-2' };
const OTHER_OWNER: MergeQueueRepositoryRef = { owner: 'someone', repo: 'fleet-v2' };
const OTHER_NAME: MergeQueueRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-waves-2' };

function row(
  id: string,
  repository: MergeQueueRepositoryRef,
  state: MergeQueueEntryState = 'queued',
): Pick<MergeQueueEntryRecord, 'entryId' | 'repository' | 'state'> {
  return { entryId: id, repository, state };
}

describe('merge repository names', () => {
  it('finds live rows under the other name of a configured repository', () => {
    const rows = [
      row('1', EARLIER, 'queued'),
      row('2', CURRENT, 'ready'),
      row('3', EARLIER, 'merged'),
      row('4', EARLIER, 'parked'),
      row('5', EARLIER, 'dropped'),
      row('6', FORK, 'queued'),
      row('7', EARLIER, 'ready'),
      row('8', EARLIER, 'superseded'),
      row('9', CURRENT, 'queued'),
    ];

    expect(entriesUnderAnotherName(rows, [CURRENT])).toEqual([rows[0], rows[3], rows[6]]);
    expect(entriesUnderAnotherName(rows, [EARLIER])).toEqual([rows[1], rows[8]]);
  });

  it('finds none when both names are configured', () => {
    const rows = [
      row('1', EARLIER, 'queued'),
      row('2', CURRENT, 'parked'),
      row('3', FORK, 'ready'),
    ];
    expect(hasRepositoryUnderTwoNames([EARLIER, CURRENT])).toBe(true);
    expect(hasRepositoryUnderTwoNames([CURRENT, EARLIER])).toBe(true);
    expect(entriesUnderAnotherName(rows, [EARLIER, CURRENT])).toEqual([]);
  });

  it('a row whose name differs in letter case is under another name', () => {
    const upper = row('1', { owner: 'martinkrakowski', repo: 'Fleet-Waves' });
    const rows = [upper, row('2', CURRENT)];
    expect(entriesUnderAnotherName(rows, [CURRENT])).toEqual([upper]);
    expect(entriesUnderAnotherName(rows, [CURRENT, upper.repository])).toEqual([]);
  });

  it('both functions accept an empty list', () => {
    expect(hasRepositoryUnderTwoNames([])).toBe(false);
    expect(hasRepositoryUnderTwoNames([CURRENT])).toBe(false);
    expect(entriesUnderAnotherName([], [CURRENT])).toEqual([]);
    expect(entriesUnderAnotherName([row('1', EARLIER)], [])).toEqual([]);

    // Positive controls keep the empty-list answers from passing for constant answers.
    const otherNameRow = row('2', EARLIER, 'queued');
    expect(hasRepositoryUnderTwoNames([EARLIER, CURRENT])).toBe(true);
    expect(entriesUnderAnotherName([otherNameRow], [CURRENT])).toEqual([otherNameRow]);
  });

  it('a fork or a look-alike repository is another one', () => {
    const rows = [
      row('1', FORK, 'queued'),
      row('2', OTHER_OWNER, 'ready'),
      row('3', OTHER_NAME, 'parked'),
    ];
    expect(hasRepositoryUnderTwoNames([CURRENT, FORK])).toBe(false);
    expect(hasRepositoryUnderTwoNames([EARLIER, OTHER_OWNER])).toBe(false);
    expect(hasRepositoryUnderTwoNames([CURRENT, OTHER_NAME])).toBe(false);
    expect(entriesUnderAnotherName(rows, [CURRENT])).toEqual([]);
    expect(entriesUnderAnotherName(rows, [EARLIER])).toEqual([]);

    const otherNameRow = row('4', EARLIER, 'queued');
    expect(hasRepositoryUnderTwoNames([CURRENT, EARLIER])).toBe(true);
    expect(entriesUnderAnotherName([otherNameRow, ...rows], [CURRENT])).toEqual([otherNameRow]);
  });
});
