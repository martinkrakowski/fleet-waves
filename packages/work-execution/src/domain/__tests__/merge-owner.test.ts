import { describe, expect, it } from 'vitest';

import {
  formatShellStopMark,
  isShellStopAcknowledged,
  mergeOwnerOf,
  parseShellStopMark,
  type MergeOwnerRecordRead,
  type ShellStopRead,
} from '../merge-owner.js';

function recordRead(
  state: 'shadow' | 'switched' | 'rolled-back' | 'retired',
  revision = 2,
): MergeOwnerRecordRead {
  return { status: 'ok', record: { state, revision } };
}

function stopReads(revision: number): ShellStopRead[] {
  return [
    { status: 'running', revision: null },
    { status: 'running', revision },
    { status: 'stopping', revision },
    { status: 'stopped', revision: revision - 1 },
    { status: 'stopped', revision },
    { status: 'stopped', revision: revision + 1 },
    { status: 'unreadable' },
  ];
}

describe('mergeOwnerOf', () => {
  it('the shell merges while the record is missing, shadow or rolled back', () => {
    const reads: MergeOwnerRecordRead[] = [
      { status: 'missing' },
      recordRead('shadow'),
      recordRead('rolled-back'),
    ];
    for (const read of reads) {
      for (const stop of stopReads(2)) {
        expect(
          mergeOwnerOf(read, stop),
          `read=${JSON.stringify(read)} stop=${JSON.stringify(stop)}`,
        ).toBe('shell');
      }
    }
  });

  it('the platform merges only after a switch that the shell has answered', () => {
    for (const switchRevision of [1, 2, 7]) {
      const stop = { status: 'stopped', revision: switchRevision } as const;
      expect(mergeOwnerOf(recordRead('shadow', switchRevision - 1), stop), 'before the record is saved').toBe('shell');
      expect(mergeOwnerOf(recordRead('switched', switchRevision), stop), 'switched').toBe('platform');
      expect(mergeOwnerOf(recordRead('retired', switchRevision + 1), stop), 'retired').toBe('platform');
    }
  });

  it('nobody merges on a switched record when the stop is of another revision, older or newer', () => {
    for (const revision of [1, 3, 5, 6]) {
      expect(mergeOwnerOf(recordRead('switched', 4), { status: 'stopped', revision }), String(revision)).toBe('none');
    }
  });

  it('nobody merges on a retired record when the stop is not exactly one revision below it', () => {
    for (const revision of [1, 3, 5, 6]) {
      expect(mergeOwnerOf(recordRead('retired', 5), { status: 'stopped', revision }), String(revision)).toBe('none');
    }
  });

  it('nobody merges on a switched or retired record while the shell has not stopped', () => {
    for (const read of [recordRead('switched', 4), recordRead('retired', 5)]) {
      for (const stop of [
        { status: 'running', revision: null },
        { status: 'running', revision: 4 },
        { status: 'stopping', revision: 4 },
        { status: 'unreadable' },
      ] as const) {
        expect(mergeOwnerOf(read, stop), `read=${JSON.stringify(read)} stop=${JSON.stringify(stop)}`).toBe('none');
      }
    }
  });

  it('names one owner at each step of a switch, a rollback, a second switch and a retire', () => {
    const missing: MergeOwnerRecordRead = { status: 'missing' };
    const steps: readonly (readonly [string, MergeOwnerRecordRead, ShellStopRead, 'shell' | 'platform'])[] = [
      ['nothing recorded', missing, { status: 'running', revision: null }, 'shell'],
      ['first switch asks the shell to stop', missing, { status: 'stopping', revision: 1 }, 'shell'],
      ['the shell has stopped, the record is not saved', missing, { status: 'stopped', revision: 1 }, 'shell'],
      ['first switch saved', recordRead('switched', 1), { status: 'stopped', revision: 1 }, 'platform'],
      ['rollback saved, the mark not lifted', recordRead('rolled-back', 2), { status: 'stopped', revision: 1 }, 'shell'],
      ['rollback done', recordRead('rolled-back', 2), { status: 'running', revision: 2 }, 'shell'],
      ['released for a new switch', recordRead('shadow', 3), { status: 'running', revision: 3 }, 'shell'],
      ['second switch asks the shell to stop', recordRead('shadow', 3), { status: 'stopping', revision: 4 }, 'shell'],
      ['second switch saved', recordRead('switched', 4), { status: 'stopped', revision: 4 }, 'platform'],
      // A retire writes no mark, so the mark stays at the revision of the switch.
      ['retired', recordRead('retired', 5), { status: 'stopped', revision: 4 }, 'platform'],
    ];
    expect(steps.map(([step, read, stop]) => [step, mergeOwnerOf(read, stop)])).toEqual(
      steps.map(([step, , , owner]) => [step, owner]),
    );
  });

  it('nobody merges on a record that cannot be read', () => {
    const reads: MergeOwnerRecordRead[] = [
      { status: 'unreadable' },
      { status: 'unknown-version' },
      { status: 'ok', record: { state: 'surprise' as never, revision: 2 } },
    ];
    for (const read of reads) {
      for (const stop of stopReads(2)) {
        expect(
          mergeOwnerOf(read, stop),
          `read=${JSON.stringify(read)} stop=${JSON.stringify(stop)}`,
        ).toBe('none');
      }
    }
  });
});

describe('mergeOwnerOf with an unknown read status', () => {
  it('names nobody, whatever the record and the stop say', () => {
    for (const state of ['shadow', 'switched', 'retired'] as const) {
      const read = { status: 'surprise', record: { state, revision: 2 } } as unknown as MergeOwnerRecordRead;
      for (const stop of stopReads(2)) {
        expect(
          mergeOwnerOf(read, stop),
          `read=${JSON.stringify(read)} stop=${JSON.stringify(stop)}`,
        ).toBe('none');
      }
    }
  });
});

describe('formatShellStopMark / parseShellStopMark', () => {
  it('writes no mark for an invalid revision or time', () => {
    const validTime = '2027-01-01T00:00:00.000Z';
    for (const revision of [0, -1, 1.5, Number.NaN, 1_000_000_001]) {
      expect(
        formatShellStopMark({ side: 'platform', revision, atIso: validTime }),
        `revision=${String(revision)}`,
      ).toBeNull();
    }
    for (const atIso of [
      '',
      'no time',
      '2027-02-30T00:00:00.000Z',
      '2027-01-01T00:00:00.000',
      '9999-12-31T23:59:59.999-00:01',
    ]) {
      expect(
        formatShellStopMark({ side: 'platform', revision: 1, atIso }),
        `atIso=${atIso}`,
      ).toBeNull();
    }
  });

  it('writes a valid time with an offset as the same instant in UTC', () => {
    const offset = formatShellStopMark({
      side: 'platform',
      revision: 3,
      atIso: '2027-01-01T01:00:00.000+01:00',
    });
    expect(offset).toBe('platform 3 2027-01-01T00:00:00.000Z\n');
  });

  it('reads back only the exact text it writes', () => {
    const valid = [
      'platform 1 2027-01-01T00:00:00.000Z\n',
      'platform 3 2027-06-15T12:34:56.789Z\n',
      'shell 1000000000 2027-12-31T23:59:59.999Z\n',
    ];
    for (const text of valid) {
      const parsed = parseShellStopMark(text);
      expect(parsed, text).not.toBeNull();
      expect(formatShellStopMark(parsed!), `roundtrip ${text}`).toBe(text);
    }

    const base = 'platform 3 2027-01-01T00:00:00.000Z\n';
    const nearMisses = [
      '',
      'platform 3 2027-01-01T00:00:00.000Z', // no line feed
      'platform 3 2027-01-01T00:00:00.000Z\n\n', // two lines
      'platform  3 2027-01-01T00:00:00.000Z\n', // extra space
      'platform 03 2027-01-01T00:00:00.000Z\n', // leading zero
      'unknown 3 2027-01-01T00:00:00.000Z\n', // unknown side
      'platform 3 2027-01-01T00:00:00.000Z\nx'.padEnd(129, 'x'), // over 128 chars
      'platform 3 2027-01-01T00:00:00.000Z\nx', // trailing bytes, far under 128 chars
      'x platform 3 2027-01-01T00:00:00.000Z\n', // leading bytes
      'platform 1000000001 2027-01-01T00:00:00.000Z\n', // revision too large
      'platform -1 2027-01-01T00:00:00.000Z\n',
      'shell 3 2027-01-01T00:00:00.000+00:00\n', // non-normalized / wrong format
    ];
    for (const text of nearMisses) {
      expect(parseShellStopMark(text), JSON.stringify(text)).toBeNull();
    }
    // sanity: base itself is valid
    expect(parseShellStopMark(base)).not.toBeNull();
  });
});

describe('isShellStopAcknowledged', () => {
  it('an answer to an older mark is not an answer', () => {
    const mark3 = 'platform 3 2027-01-01T00:00:00.000Z\n';
    const ack2 = 'platform 2 2027-01-01T00:00:00.000Z\n';
    expect(isShellStopAcknowledged(mark3, ack2)).toBe(false);
    expect(isShellStopAcknowledged(mark3, mark3)).toBe(true);

    const shellMark = 'shell 3 2027-01-01T00:00:00.000Z\n';
    expect(isShellStopAcknowledged(shellMark, shellMark)).toBe(false);
  });

  it('an answer with the same revision but a different side or time is not an answer', () => {
    const mark = 'platform 3 2027-01-01T00:00:00.000Z\n';
    const differentTime = 'platform 3 2027-01-02T00:00:00.000Z\n';
    const differentSide = 'shell 3 2027-01-01T00:00:00.000Z\n';
    expect(isShellStopAcknowledged(mark, differentTime), 'different time').toBe(false);
    expect(isShellStopAcknowledged(mark, differentSide), 'different side').toBe(false);
    expect(isShellStopAcknowledged(mark, mark), 'same mark').toBe(true);
  });

  it('an answer must be the exact mark text, not just the same revision', () => {
    const mark = 'platform 3 2027-01-01T00:00:00.000Z\n';
    const nearMisses = [
      'platform 3 2027-01-01T00:00:00.000Z', // no line feed
      'platform  3 2027-01-01T00:00:00.000Z\n', // extra space
      'platform 3 2027-02-30T00:00:00.000Z\n', // invalid time
      'platform 3 2027-01-01T00:00:00.000Z\nx', // trailing bytes
    ];
    for (const ack of nearMisses) {
      expect(isShellStopAcknowledged(mark, ack), JSON.stringify(ack)).toBe(false);
    }
    expect(isShellStopAcknowledged(mark, mark)).toBe(true);
  });
});
