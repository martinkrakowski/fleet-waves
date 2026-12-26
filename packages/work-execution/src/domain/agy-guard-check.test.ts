import { describe, expect, it } from 'vitest';

import {
  AGY_GUARD_CHECK_CODES,
  agyGuardCheckText,
  agyGuardFailedChecks,
  readAgyGuardChecks,
  type AgyGuardCheckRecord,
} from './agy-guard-check.js';

const RECORD: AgyGuardCheckRecord = {
  callPoint: 'before-run',
  outcome: 'failed',
  hostName: 'lane-host',
  checkedAtIso: '2026-12-26T10:00:00.000Z',
  durationMs: 4200,
  exitCode: 1,
  checks: ['process-left'],
};

describe('agyGuardFailedChecks', () => {
  it('names each failed check once, in the fixed order, whatever the line order', () => {
    const text = [
      'lane PROCESS LEFT (pid, command): look',
      '    12 systemd',
      "HASHES DIFFER: agy's pinned binary changed",
      'lane PROCESS LEFT (pid, command): look',
    ].join('\n');
    expect(agyGuardFailedChecks(text)).toEqual(['pins-changed', 'process-left']);
  });

  it('reads no check from an indented listing, an unknown line or text inside a line', () => {
    for (const text of ['', '    changed: HASHES DIFFER: x', 'note: HASHES DIFFER: x', 'something else']) {
      expect(agyGuardFailedChecks(text)).toEqual(['unclassified']);
    }
  });

  it('reads at most a bounded part of the text', () => {
    expect(agyGuardFailedChecks(`${'x\n'.repeat(40_000)}HASHES DIFFER: x`)).toEqual(['unclassified']);
  });
});

describe('readAgyGuardChecks', () => {
  it('returns fresh copies that hold only the declared fields', () => {
    const read = readAgyGuardChecks([RECORD, { ...RECORD, callPoint: 'after-run', outcome: 'clean', exitCode: 0, checks: [] }]);
    expect(read).toHaveLength(2);
    expect(read?.[0]).toEqual(RECORD);
    expect(read?.[0]).not.toBe(RECORD);
  });

  it.each([
    ['an unknown key', { ...RECORD, output: 'text' }],
    ['an unknown call point', { ...RECORD, callPoint: 'later' }],
    ['an unknown outcome', { ...RECORD, outcome: 'ok' }],
    ['an unknown check', { ...RECORD, checks: ['/a/path'] }],
    ['an exit code out of range', { ...RECORD, exitCode: 256 }],
    ['a negative duration', { ...RECORD, durationMs: -1 }],
    ['a fractional duration', { ...RECORD, durationMs: 1.5 }],
    ['a duration past a day', { ...RECORD, durationMs: Number.MAX_SAFE_INTEGER }],
    ['a check named twice', { ...RECORD, checks: ['process-left', 'process-left'] }],
    ['a time that is no instant', { ...RECORD, checkedAtIso: '2026-02-31T10:00:00.000Z' }],
    ['a host that is no plain name', { ...RECORD, hostName: 'user@host:/path' }],
  ])('drops an entry with %s', (_name, entry) => {
    expect(readAgyGuardChecks([entry])).toBeUndefined();
    expect(readAgyGuardChecks([entry, RECORD])).toEqual([RECORD]);
  });

  it('reads anything but a short plain list as absent and runs no getter', () => {
    let ran = false;
    const hostile = Object.defineProperty({ ...RECORD }, 'exitCode', {
      enumerable: true,
      get: () => {
        ran = true;
        return 1;
      },
    });
    for (const value of [undefined, null, {}, 'x', [], Array.from({ length: 9 }, () => RECORD), [hostile]]) {
      expect(readAgyGuardChecks(value)).toBeUndefined();
    }
    expect(ran).toBe(false);
  });
});

describe('agyGuardCheckText', () => {
  it('names the exit code and the checks, and nothing else', () => {
    expect(agyGuardCheckText(RECORD)).toBe('exit 1; process-left');
    expect(agyGuardCheckText({ exitCode: null, checks: ['not-run'] })).toBe('no exit status; not-run');
    expect(agyGuardCheckText({ exitCode: 75, checks: [] })).toBe('exit 75');
    expect(agyGuardCheckText({ exitCode: 1, checks: AGY_GUARD_CHECK_CODES })).toHaveLength(
      'exit 1; '.length + AGY_GUARD_CHECK_CODES.join('+').length,
    );
  });
});
