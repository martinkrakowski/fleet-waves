import { describe, expect, it } from 'vitest';

import { gitFolderChangeDetail, isGitFolderChangeDetail } from '../git-folder-change.js';
import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN } from '../lane-run-journal.js';

const FOLDER = 'the .git folder of the worktree ';

describe('gitFolderChangeDetail', () => {
  it('makes a journal token of the words of the wrapper line, cut to the bound of the journal', () => {
    expect(gitFolderChangeDetail(FOLDER + 'changed before the command')).toBe('git-folder-changed-before-the-command');
    expect(gitFolderChangeDetail(FOLDER + 'could not be compared, it was not read within 5 seconds'))
      .toBe('git-folder-could-not-be-compared-it-was-not-read-within-5-second');
    const long = gitFolderChangeDetail(FOLDER + 'changed while the command ran, it holds a file that has a second name');
    expect(long).toMatch(LANE_RUN_JOURNAL_REASON_CODE_PATTERN);
    expect(isGitFolderChangeDetail(long)).toBe(true);
  });

  it('copies no other text', () => {
    for (const text of ['', 'anything else', FOLDER + 'is gone', FOLDER + 'changed /some/path', 'x ' + FOLDER + 'changed']) {
      expect(gitFolderChangeDetail(text)).toBe('git-folder-changed');
    }
  });
});
