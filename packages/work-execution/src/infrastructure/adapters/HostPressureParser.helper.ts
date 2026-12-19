/**
 * Pure parsers for the host-pressure probe's output. Every parser takes text
 * and returns a value; none throws, none reads a file, and a missing or
 * malformed field is `'unknown'` for that field only, never `0` and never a
 * healthy default, so one bad section never poisons the others. Cost bound:
 * each parser is linear in the text it is given, which the adapter caps at
 * the executor's buffer limit.
 */

import type {
  BtrfsCommitStatsReading,
  GateSlotPressureReading,
  HostPressureReading,
  PressureValue,
  PsiSignalReading,
} from '../../domain/host-pressure-reading.js';

const UNKNOWN = 'unknown' as const;

/** Section headers the fixed probe prints, in order. */
const SECTION_NAMES = [
  'PSI_CPU',
  'PSI_MEMORY',
  'PSI_IO',
  'MEMINFO',
  'DF',
  'BTRFS',
  'GATE_SLOT',
] as const;

type SectionName = (typeof SECTION_NAMES)[number];

/** A non-negative safe integer from a decimal digit string, else unknown. */
function digitsToSafeInteger(text: string): PressureValue<number> {
  if (!/^\d{1,16}$/.test(text)) {
    return UNKNOWN;
  }
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : UNKNOWN;
}

/** The ten-second average (`avg10=`) of one `some` or `full` line. */
function psiAverage(text: string, kind: 'some' | 'full'): PressureValue<number> {
  const match = new RegExp(`^${kind}\\s+avg10=(\\d{1,3}(?:\\.\\d{1,6})?)(?:\\s|$)`, 'm').exec(text);
  if (match === null) {
    return UNKNOWN;
  }
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : UNKNOWN;
}

/**
 * The five-minute average (`avg300=`) of one `some` or `full` line. The
 * field follows the ten-second and the one-minute averages, so the search
 * stays inside the line it belongs to; a line without it (an older kernel
 * format) has no five-minute average and reads `'unknown'`. The value is
 * read exactly like the ten-second one: at most three digits and six
 * decimals, finite, between 0 and 100.
 */
function psiFiveMinuteAverage(text: string, kind: 'some' | 'full'): PressureValue<number> {
  const match = new RegExp(
    `^${kind}(?:[^\\S\\n]+\\w+=\\S*)*?[^\\S\\n]+avg300=(\\d{1,3}(?:\\.\\d{1,6})?)(?:[^\\S\\n]|$)`,
    'm',
  ).exec(text);
  if (match === null) {
    return UNKNOWN;
  }
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : UNKNOWN;
}

/**
 * `some` and `full` averages of one `/proc/pressure/*` file: the ten-second
 * one and the five-minute one. A caller value that is not text is unknown
 * for every field, never a crash.
 */
export function parsePsiSection(text: string): PsiSignalReading {
  const source = typeof text === 'string' ? text : '';
  return {
    someAvg10: psiAverage(source, 'some'),
    fullAvg10: psiAverage(source, 'full'),
    someAvg300: psiFiveMinuteAverage(source, 'some'),
    fullAvg300: psiFiveMinuteAverage(source, 'full'),
  };
}

/** `MemAvailable: <n> kB` of `/proc/meminfo`, in bytes. */
export function parseMemAvailableBytes(text: string): PressureValue<number> {
  const match = /^MemAvailable:\s+(\d{1,16})\s+kB\s*$/m.exec(text);
  if (match === null) {
    return UNKNOWN;
  }
  const kb = digitsToSafeInteger(match[1] ?? '');
  if (kb === UNKNOWN) {
    return UNKNOWN;
  }
  const bytes = kb * 1024;
  return Number.isSafeInteger(bytes) ? bytes : UNKNOWN;
}

/**
 * Free bytes of each requested path. The probe prints `DFPATH <path>` and
 * then that path's `df -B1 --output=avail` data line (no header): one bare
 * integer. A path with no line or any other shape is unknown. The result is keyed only by the requested paths.
 */
export function parseDfFreeBytes(
  text: string,
  requestedPaths: readonly string[],
): Readonly<Record<string, PressureValue<number>>> {
  const lines = text.split('\n');
  const result: Record<string, PressureValue<number>> = {};
  for (const path of requestedPaths) {
    result[path] = UNKNOWN;
    const at = lines.indexOf(`DFPATH ${path}`);
    if (at < 0) {
      continue;
    }
    const data = lines[at + 1];
    if (data === undefined || data.startsWith('DFPATH ')) {
      continue;
    }
    // `df --output=avail` prints one bare number, so a source name with a
    // space can never shift a column; anything but one integer is unknown.
    result[path] = digitsToSafeInteger(data.trim());
  }
  return result;
}

/** `commits`, `last_commit_ms`, `max_commit_ms` of `commit_stats` files, maximum across filesystems. */
export function parseBtrfsCommitStats(text: string): PressureValue<BtrfsCommitStatsReading> {
  const best: { commits: number | null; last: number | null; max: number | null } = {
    commits: null,
    last: null,
    max: null,
  };
  for (const line of text.split('\n')) {
    const match = /^(commits|last_commit_ms|max_commit_ms)\s+(\d{1,16})\s*$/.exec(line);
    if (match === null) {
      continue;
    }
    const value = digitsToSafeInteger(match[2] ?? '');
    if (value === UNKNOWN) {
      continue;
    }
    const key = match[1] === 'commits' ? 'commits' : match[1] === 'last_commit_ms' ? 'last' : 'max';
    const current = best[key];
    if (current === null || value > current) {
      best[key] = value;
    }
  }
  if (best.commits === null && best.last === null && best.max === null) {
    return UNKNOWN;
  }
  return {
    commits: best.commits ?? UNKNOWN,
    lastCommitMs: best.last ?? UNKNOWN,
    maxCommitMs: best.max ?? UNKNOWN,
  };
}

function statusField(text: string, key: string): PressureValue<number> {
  const match = new RegExp(`^${key}=(\\S*)\\s*$`, 'm').exec(text);
  return match === null ? UNKNOWN : digitsToSafeInteger(match[1] ?? '');
}

/** `held=`, `waiting=` and `oldest_wait_s=` lines printed by the probe. */
export function parseGateSlotStatus(text: string): GateSlotPressureReading {
  return {
    heldSlots: statusField(text, 'held'),
    queueDepth: statusField(text, 'waiting'),
    oldestWaitSeconds: statusField(text, 'oldest_wait_s'),
  };
}

/** Split the probe output on its fixed headers; an absent section is empty text. */
function splitSections(stdout: string): Readonly<Record<SectionName, string>> {
  const sections: Record<SectionName, string[]> = {
    PSI_CPU: [],
    PSI_MEMORY: [],
    PSI_IO: [],
    MEMINFO: [],
    DF: [],
    BTRFS: [],
    GATE_SLOT: [],
  };
  let current: SectionName | null = null;
  for (const line of stdout.split('\n')) {
    const header = /^===([A-Z_]+)===$/.exec(line);
    if (header !== null) {
      const name = SECTION_NAMES.find((candidate) => candidate === header[1]);
      current = name ?? null;
      continue;
    }
    if (current !== null) {
      sections[current].push(line);
    }
  }
  return {
    PSI_CPU: sections.PSI_CPU.join('\n'),
    PSI_MEMORY: sections.PSI_MEMORY.join('\n'),
    PSI_IO: sections.PSI_IO.join('\n'),
    MEMINFO: sections.MEMINFO.join('\n'),
    DF: sections.DF.join('\n'),
    BTRFS: sections.BTRFS.join('\n'),
    GATE_SLOT: sections.GATE_SLOT.join('\n'),
  };
}

/** Parse the whole probe output. Never throws. */
export function parseHostPressureOutput(
  stdout: string,
  requestedPaths: readonly string[],
): HostPressureReading {
  const text = typeof stdout === 'string' ? stdout : '';
  const sections = splitSections(text);
  return {
    psi: {
      cpu: parsePsiSection(sections.PSI_CPU),
      memory: parsePsiSection(sections.PSI_MEMORY),
      io: parsePsiSection(sections.PSI_IO),
    },
    memAvailableBytes: parseMemAvailableBytes(sections.MEMINFO),
    freeBytesByPath: parseDfFreeBytes(sections.DF, requestedPaths),
    btrfsCommitStats: parseBtrfsCommitStats(sections.BTRFS),
    gateSlot: parseGateSlotStatus(sections.GATE_SLOT),
  };
}
