/**
 * AA2 fixture tests for the pure host-pressure parsers: valid text, partial
 * or missing sections, and malformed, negative, NaN or out-of-range records.
 * A bad field is `'unknown'` for that field only, never `0`.
 */

import { describe, expect, it } from 'vitest';

import {
  parseBtrfsCommitStats,
  parseDfFreeBytes,
  parseGateSlotStatus,
  parseHostPressureOutput,
  parseMemAvailableBytes,
  parsePsiSection,
} from '../HostPressureParser.helper.js';

const PSI = [
  'some avg10=12.50 avg60=3.00 avg300=1.00 total=123456',
  'full avg10=4.25 avg60=1.00 avg300=0.50 total=1234',
].join('\n');

const FULL_OUTPUT = [
  '===PSI_CPU===',
  'some avg10=1.00 avg60=0.00 avg300=0.00 total=1',
  '===PSI_MEMORY===',
  PSI,
  '===PSI_IO===',
  'some avg10=7.00 avg60=0.00 avg300=0.00 total=1',
  'full avg10=2.00 avg60=0.00 avg300=0.00 total=1',
  '===MEMINFO===',
  'MemAvailable:   2048 kB',
  '===DF===',
  'DFPATH /mnt/pool',
  '600000000',
  'DFPATH /',
  '300',
  '===BTRFS===',
  'commits 10',
  'last_commit_ms 20',
  'max_commit_ms 300',
  'total_commit_ms 9999',
  '===GATE_SLOT===',
  'held=3',
  'waiting=2',
  'oldest_wait_s=45',
  '',
].join('\n');

describe('parsePsiSection', () => {
  it('reads some and full avg10 from a pressure file', () => {
    expect(parsePsiSection(PSI)).toMatchObject({ someAvg10: 12.5, fullAvg10: 4.25 });
  });

  it('reads the five-minute average of the some and full lines', () => {
    expect(parsePsiSection(PSI)).toEqual({
      someAvg10: 12.5,
      fullAvg10: 4.25,
      someAvg300: 1,
      fullAvg300: 0.5,
    });
  });

  it('reads an out-of-range or malformed five-minute value as unknown', () => {
    for (const text of [
      'some avg10=1.00 avg60=0.00 avg300=101.00 total=0',
      'some avg10=1.00 avg60=0.00 avg300=1000.00 total=0',
      'some avg10=1.00 avg60=0.00 avg300=1.1234567 total=0',
      'some avg10=1.00 avg60=0.00 avg300=-1.00 total=0',
      'some avg10=1.00 avg60=0.00 avg300=abc total=0',
      'some avg10=1.00 avg60=0.00 avg300= total=0',
    ]) {
      const reading = parsePsiSection(text);
      expect(reading.someAvg300).toBe('unknown');
      // A five-minute value that could not be read never touches the ten-second one.
      expect(reading.someAvg10).toBe(1);
    }
    expect(parsePsiSection('full avg10=1.00 avg60=0.00 avg300=100.5 total=0').fullAvg300).toBe('unknown');
  });

  it('reads a line without a five-minute field as unknown and keeps the ten-second value', () => {
    expect(parsePsiSection('some avg10=12.50 avg60=3.00 total=123456')).toEqual({
      someAvg10: 12.5,
      fullAvg10: 'unknown',
      someAvg300: 'unknown',
      fullAvg300: 'unknown',
    });
  });

  it('reads a five-minute field only from its own line and only as a whole field name', () => {
    expect(parsePsiSection('some avg10=1.00 avg60=2.00 total=0\nfull avg10=1.00 avg300=5.00 total=0')).toEqual({
      someAvg10: 1,
      fullAvg10: 1,
      someAvg300: 'unknown',
      fullAvg300: 5,
    });
    expect(parsePsiSection('some avg10=1.00 xavg300=5.00 total=0').someAvg300).toBe('unknown');
    expect(parsePsiSection('some avg10=1.00 note avg300=5.00 total=0').someAvg300).toBe('unknown');
  });

  it('reads a caller value that is not text as unknown for every field', () => {
    expect(parsePsiSection(Symbol('psi') as unknown as string)).toEqual({
      someAvg10: 'unknown',
      fullAvg10: 'unknown',
      someAvg300: 'unknown',
      fullAvg300: 'unknown',
    });
  });

  it('reports a missing full line as unknown for that field only', () => {
    expect(parsePsiSection('some avg10=3.00 avg60=0 avg300=0 total=0')).toEqual({
      someAvg10: 3,
      fullAvg10: 'unknown',
      someAvg300: 0,
      fullAvg300: 'unknown',
    });
  });

  it('returns unknown for empty text, negative, NaN, over-100 and malformed averages', () => {
    for (const text of [
      '',
      'some avg10=-1.00 avg60=0',
      'some avg10=NaN avg60=0',
      'some avg10=101.00 avg60=0',
      'some avg10=abc',
      'some avg10=',
      'garbage',
    ]) {
      expect(parsePsiSection(text).someAvg10).toBe('unknown');
    }
  });

  it('accepts the boundary values 0 and 100', () => {
    expect(parsePsiSection('some avg10=0.00 avg60=0\nfull avg10=100.00 avg60=0')).toEqual({
      someAvg10: 0,
      fullAvg10: 100,
      someAvg300: 'unknown',
      fullAvg300: 'unknown',
    });
  });
});

describe('parseMemAvailableBytes', () => {
  it('converts kB to bytes', () => {
    expect(parseMemAvailableBytes('MemAvailable:   2048 kB')).toBe(2048 * 1024);
  });

  it('returns unknown for missing, non-integer, negative and overflowing values', () => {
    for (const text of [
      '',
      'MemFree: 100 kB',
      'MemAvailable: 1.5 kB',
      'MemAvailable: -5 kB',
      'MemAvailable: abc kB',
      'MemAvailable: 99999999999999999999 kB',
      'MemAvailable: 9007199254740991 kB',
    ]) {
      expect(parseMemAvailableBytes(text)).toBe('unknown');
    }
  });
});

describe('parseDfFreeBytes', () => {
  it('maps each requested path to the Available column of its own line', () => {
    const text = [
      'DFPATH /mnt/pool',
      '600',
      'DFPATH /',
      '300',
    ].join('\n');
    expect(parseDfFreeBytes(text, ['/mnt/pool', '/'])).toEqual({ '/mnt/pool': 600, '/': 300 });
  });

  it('marks a path with no data line, a short line, a negative or non-integer value as unknown', () => {
    const text = [
      'DFPATH /a',
      'DFPATH /b',
      '-3',
      'DFPATH /c',
      '3.5',
      'DFPATH /d',
      '/dev/my disk 1 2 77 4% /d',
    ].join('\n');
    expect(parseDfFreeBytes(text, ['/a', '/b', '/c', '/d', '/missing'])).toEqual({
      '/a': 'unknown',
      '/b': 'unknown',
      '/c': 'unknown',
      '/d': 'unknown',
      '/missing': 'unknown',
    });
  });

  it('returns unknown for every path on empty text and keys only the requested paths', () => {
    expect(parseDfFreeBytes('', ['/a'])).toEqual({ '/a': 'unknown' });
    expect(parseDfFreeBytes('DFPATH /other\n5', ['/a'])).toEqual({ '/a': 'unknown' });
  });
});

describe('parseBtrfsCommitStats', () => {
  it('takes the maximum of each statistic across filesystems', () => {
    const text = 'commits 5\nlast_commit_ms 10\nmax_commit_ms 100\ncommits 9\nlast_commit_ms 4\nmax_commit_ms 50\n';
    expect(parseBtrfsCommitStats(text)).toEqual({ commits: 9, lastCommitMs: 10, maxCommitMs: 100 });
  });

  it('returns unknown for empty, absent or wholly corrupt text and unknown per missing field', () => {
    expect(parseBtrfsCommitStats('')).toBe('unknown');
    expect(parseBtrfsCommitStats('commits abc\nlast_commit_ms -1\nmax_commit_ms 1.5')).toBe('unknown');
    expect(parseBtrfsCommitStats('max_commit_ms 70')).toEqual({
      commits: 'unknown',
      lastCommitMs: 'unknown',
      maxCommitMs: 70,
    });
  });
});

describe('parseGateSlotStatus', () => {
  it('reads held, waiting and oldest_wait_s', () => {
    expect(parseGateSlotStatus('held=3\nwaiting=2\noldest_wait_s=45\n')).toEqual({
      heldSlots: 3,
      queueDepth: 2,
      oldestWaitSeconds: 45,
    });
  });

  it('returns unknown, never 0, for an empty section and for negative, fractional or garbage fields', () => {
    const unknown = { heldSlots: 'unknown', queueDepth: 'unknown', oldestWaitSeconds: 'unknown' };
    expect(parseGateSlotStatus('')).toEqual(unknown);
    expect(parseGateSlotStatus('held=-1\nwaiting=1.5\noldest_wait_s=abc')).toEqual(unknown);
    expect(parseGateSlotStatus('held=2')).toEqual({ ...unknown, heldSlots: 2 });
  });
});

describe('parseHostPressureOutput', () => {
  it('splits the fixed sections and delegates to each parser', () => {
    const reading = parseHostPressureOutput(FULL_OUTPUT, ['/mnt/pool', '/']);
    expect(reading).toEqual({
      psi: {
        cpu: { someAvg10: 1, fullAvg10: 'unknown', someAvg300: 0, fullAvg300: 'unknown' },
        memory: { someAvg10: 12.5, fullAvg10: 4.25, someAvg300: 1, fullAvg300: 0.5 },
        io: { someAvg10: 7, fullAvg10: 2, someAvg300: 0, fullAvg300: 0 },
      },
      memAvailableBytes: 2048 * 1024,
      freeBytesByPath: { '/mnt/pool': 600000000, '/': 300 },
      btrfsCommitStats: { commits: 10, lastCommitMs: 20, maxCommitMs: 300 },
      gateSlot: { heldSlots: 3, queueDepth: 2, oldestWaitSeconds: 45 },
    });
  });

  it('keeps the ten-second values and every other parsed field unchanged', () => {
    const tenSeconds = {
      cpu: { someAvg10: 1, fullAvg10: 'unknown' },
      memory: { someAvg10: 12.5, fullAvg10: 4.25 },
      io: { someAvg10: 7, fullAvg10: 2 },
    };
    const withFiveMinute = parseHostPressureOutput(FULL_OUTPUT, ['/mnt/pool', '/']);
    const withoutFiveMinute = parseHostPressureOutput(
      FULL_OUTPUT.replace(/ avg300=\S+/g, ''),
      ['/mnt/pool', '/'],
    );
    expect(withFiveMinute.psi).toMatchObject(tenSeconds);
    expect(withoutFiveMinute.psi).toMatchObject(tenSeconds);
    expect(withFiveMinute.memAvailableBytes).toBe(withoutFiveMinute.memAvailableBytes);
    expect(withFiveMinute.freeBytesByPath).toEqual(withoutFiveMinute.freeBytesByPath);
    expect(withFiveMinute.btrfsCommitStats).toEqual(withoutFiveMinute.btrfsCommitStats);
    expect(withFiveMinute.gateSlot).toEqual(withoutFiveMinute.gateSlot);
  });

  it('returns unknown for missing or unreadable sections without poisoning other fields', () => {
    const partial = FULL_OUTPUT.replace(/===PSI_IO===[\s\S]*?(?====MEMINFO===)/, '').replace(
      /===GATE_SLOT===[\s\S]*$/,
      '===GATE_SLOT===\n',
    );
    const reading = parseHostPressureOutput(partial, ['/mnt/pool', '/']);
    expect(reading.psi.io).toEqual({
      someAvg10: 'unknown',
      fullAvg10: 'unknown',
      someAvg300: 'unknown',
      fullAvg300: 'unknown',
    });
    expect(reading.gateSlot).toEqual({ heldSlots: 'unknown', queueDepth: 'unknown', oldestWaitSeconds: 'unknown' });
    expect(reading.psi.memory.someAvg10).toBe(12.5);
    expect(reading.memAvailableBytes).toBe(2048 * 1024);
    expect(reading.freeBytesByPath['/mnt/pool']).toBe(600000000);
  });

  it('never throws on empty, non-string or garbage output and reports everything unknown', () => {
    for (const input of ['', 'garbage\n===UNKNOWN===\nx', undefined as unknown as string, 7 as unknown as string]) {
      const reading = parseHostPressureOutput(input, ['/a']);
      expect(reading.psi.cpu.someAvg10).toBe('unknown');
      expect(reading.memAvailableBytes).toBe('unknown');
      expect(reading.freeBytesByPath).toEqual({ '/a': 'unknown' });
      expect(reading.btrfsCommitStats).toBe('unknown');
      expect(reading.gateSlot.heldSlots).toBe('unknown');
    }
  });

  it('does not let a line inside one section pose as another section header', () => {
    const reading = parseHostPressureOutput('===PSI_CPU===\nsome avg10=5.00 avg60=0\n===NOPE===\nsome avg10=99.00', []);
    expect(reading.psi.cpu.someAvg10).toBe(5);
  });
});
