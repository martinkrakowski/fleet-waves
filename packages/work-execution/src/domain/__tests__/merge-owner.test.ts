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
    for (const state of ['switched', 'retired'] as const) {
      for (const revision of [2, 3]) {
        const stop = { status: 'stopped', revision } as const;
        expect(
          mergeOwnerOf(recordRead(state, revision), stop),
          `state=${state} revision=${revision} stop=${JSON.stringify(stop)}`,
        ).toBe('platform');
      }
    }
  });

  it('nobody merges when the shell answered an older switch revision', () => {
    for (const state of ['switched', 'retired'] as const) {
      for (const revision of [2, 3]) {
        const stop = { status: 'stopped', revision: revision - 1 } as const;
        expect(
          mergeOwnerOf(recordRead(state, revision), stop),
          `state=${state} revision=${revision} stop=${JSON.stringify(stop)}`,
        ).toBe('none');
      }
    }
  });

  it('nobody merges on a switched record without the matching stop', () => {
    for (const state of ['switched', 'retired'] as const) {
      for (const stop of [
        { status: 'running', revision: null },
        { status: 'running', revision: 2 },
        { status: 'stopping', revision: 2 },
        { status: 'unreadable' },
        { status: 'stopped', revision: 3 },
      ] as const) {
        expect(
          mergeOwnerOf(recordRead(state, 2), stop),
          `state=${state} stop=${JSON.stringify(stop)}`,
        ).toBe('none');
      }
    }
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
