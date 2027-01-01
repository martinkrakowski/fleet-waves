import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdvisoryStoreAdapter } from '@fleet/work-execution';
import type { AdvisoryCondition } from '@fleet/work-execution';

import {
  ADVISORIES_HELP_LINES,
  advisoriesCommand,
  advisoriesHelpRequested,
  advisoryCommand,
} from '../sentinel-advisories.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-18T12:00:00.000Z';
const LATER = '2026-12-18T13:00:00.000Z';
const MATERIAL = 'aaaaaaaaaaaaaaaa';
const ASKED = 'bbbbbbbbbbbbbbbb';
const PLAYBOOK = 'playbook-do-not-print';
const ITEM_KEYS = [
  'acknowledgedAtIso',
  'askCount',
  'consecutiveFails',
  'consecutiveOk',
  'id',
  'invariantId',
  'lastAskedAtIso',
  'lastFailAtIso',
  'lastVerdictAtIso',
  'openedAtIso',
  'projectId',
  'state',
];

function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

function usage(io: CliIo): number {
  io.stderr('Invalid sentinel arguments\n');
  return 2;
}

function condition(over: Partial<AdvisoryCondition> = {}): AdvisoryCondition {
  return {
    projectId: 'fleet-v2',
    invariantId: 'INV1',
    state: 'open',
    openedAtIso: NOW,
    lastVerdictAtIso: NOW,
    lastFailAtIso: NOW,
    consecutiveFails: 3,
    consecutiveOk: 0,
    materialSignature: MATERIAL,
    lastAskedAtIso: null,
    lastAskedSignature: null,
    askCount: 0,
    acknowledgedAtIso: null,
    actingAtIso: null,
    lastPlaybookResult: null,
    playbookResultAtIso: null,
    recoveredAtIso: null,
    staleAtIso: null,
    ...over,
  };
}

function storeFile(stateDir: string): string {
  return join(stateDir, 'sentinel', 'advisories.json');
}

async function seed(stateDir: string, records: readonly AdvisoryCondition[]): Promise<void> {
  expect(await new AdvisoryStoreAdapter({ stateDir }).save(records, 'absent')).toEqual({ outcome: 'saved', revision: 1 });
}

function readEnvelope(stateDir: string): { schemaVersion: number; revision: number; records: AdvisoryCondition[] } {
  return JSON.parse(readFileSync(storeFile(stateDir), 'utf8')) as {
    schemaVersion: number;
    revision: number;
    records: AdvisoryCondition[];
  };
}

/** Records the `readOnly` option of every store instance used by the command under test. */
function spyReadOptions(): unknown[] {
  const seen: unknown[] = [];
  const original = AdvisoryStoreAdapter.prototype.load;
  vi.spyOn(AdvisoryStoreAdapter.prototype, 'load').mockImplementation(function (this: AdvisoryStoreAdapter) {
    seen.push((this as unknown as { readOnly?: unknown }).readOnly);
    return original.call(this);
  });
  return seen;
}

describe('fleet-v2 sentinel advisories and advisory ack', () => {
  const dirs: string[] = [];

  function dir(): string {
    const value = mkdtempSync(join(tmpdir(), 'sentinel-advisories-'));
    dirs.push(value);
    return value;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const value of dirs.splice(0)) rmSync(value, { recursive: true, force: true });
  });

  it('advisories lists active advisories first, with a fixed field set in text and in --json', async () => {
    const stateDir = dir();
    await seed(stateDir, [
      condition({
        projectId: 'fleet-v2',
        invariantId: 'INV1',
        state: 'open',
        openedAtIso: '2026-12-18T09:00:00.000Z',
        lastVerdictAtIso: '2026-12-18T10:00:00.000Z',
        lastFailAtIso: '2026-12-18T10:00:00.000Z',
        consecutiveFails: 3,
        askCount: 2,
        lastAskedAtIso: '2026-12-18T09:30:00.000Z',
        lastAskedSignature: ASKED,
        lastPlaybookResult: PLAYBOOK,
      }),
      condition({
        projectId: 'alpha',
        invariantId: 'INV2',
        state: 'open',
        openedAtIso: '2026-12-18T08:00:00.000Z',
        lastVerdictAtIso: '2026-12-18T11:00:00.000Z',
        lastFailAtIso: '2026-12-18T11:00:00.000Z',
        askCount: 1,
      }),
      condition({
        projectId: 'beta',
        invariantId: 'INV3',
        state: 'acknowledged',
        openedAtIso: '2026-12-18T07:00:00.000Z',
        lastVerdictAtIso: '2026-12-18T12:00:00.000Z',
        acknowledgedAtIso: '2026-12-18T11:30:00.000Z',
        consecutiveFails: 4,
      }),
      condition({
        projectId: 'gamma',
        invariantId: 'INV4',
        state: 'acting',
        openedAtIso: '2026-12-18T06:00:00.000Z',
        lastVerdictAtIso: '2026-12-18T06:30:00.000Z',
        lastPlaybookResult: PLAYBOOK,
      }),
      condition({
        projectId: 'delta',
        invariantId: 'INV5',
        state: 'recovered',
        openedAtIso: '2026-12-18T05:00:00.000Z',
        lastVerdictAtIso: '2026-12-18T06:00:00.000Z',
        consecutiveFails: 0,
        consecutiveOk: 3,
      }),
      condition({
        projectId: 'epsilon',
        invariantId: 'INV6',
        state: 'stale',
        openedAtIso: '2026-12-18T04:00:00.000Z',
        lastVerdictAtIso: '2026-12-18T05:00:00.000Z',
      }),
    ]);

    const text = capture();
    expect(await advisoriesCommand([], text.io, { stateDir }, usage)).toBe(0);
    expect(text.out.join('')).toBe(
      [
        'advisory alpha:INV2 open opened=2026-12-18T08:00:00.000Z last=2026-12-18T11:00:00.000Z fails=3 asked=1',
        'advisory fleet-v2:INV1 open opened=2026-12-18T09:00:00.000Z last=2026-12-18T10:00:00.000Z fails=3 asked=2',
        'advisory beta:INV3 acknowledged opened=2026-12-18T07:00:00.000Z last=2026-12-18T12:00:00.000Z fails=4 asked=0',
        'advisory gamma:INV4 acting opened=2026-12-18T06:00:00.000Z last=2026-12-18T06:30:00.000Z fails=3 asked=0',
        'advisory delta:INV5 recovered opened=2026-12-18T05:00:00.000Z last=2026-12-18T06:00:00.000Z fails=0 asked=0',
        'advisory epsilon:INV6 stale opened=2026-12-18T04:00:00.000Z last=2026-12-18T05:00:00.000Z fails=3 asked=0',
        'advisories shown=6 total=6',
        '',
      ].join('\n'),
    );
    expect(text.err.join('')).toBe('');

    const json = capture();
    expect(await advisoriesCommand(['--json'], json.io, { stateDir }, usage)).toBe(0);
    expect(json.out).toHaveLength(1);
    expect(json.err.join('')).toBe('');
    const body = JSON.parse(json.out[0] ?? '') as {
      outcome: string;
      exitCode: number;
      advisories: Record<string, unknown>[];
      total: number;
    };
    expect(body.outcome).toBe('listed');
    expect(body.exitCode).toBe(0);
    expect(body.total).toBe(6);
    expect(body.advisories.map((item) => item.id)).toEqual([
      'alpha:INV2',
      'fleet-v2:INV1',
      'beta:INV3',
      'gamma:INV4',
      'delta:INV5',
      'epsilon:INV6',
    ]);
    for (const item of body.advisories) {
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    }
    expect(body.advisories[1]).toMatchObject({
      projectId: 'fleet-v2',
      invariantId: 'INV1',
      state: 'open',
      openedAtIso: '2026-12-18T09:00:00.000Z',
      lastVerdictAtIso: '2026-12-18T10:00:00.000Z',
      lastFailAtIso: '2026-12-18T10:00:00.000Z',
      consecutiveFails: 3,
      consecutiveOk: 0,
      askCount: 2,
      lastAskedAtIso: '2026-12-18T09:30:00.000Z',
      acknowledgedAtIso: null,
    });
    expect(text.out.join('') + json.out.join('')).not.toContain(MATERIAL);
    expect(text.out.join('') + json.out.join('')).not.toContain(ASKED);
    expect(text.out.join('') + json.out.join('')).not.toContain(PLAYBOOK);
  });

  it('advisories shows at most 200 items and reports the full total', async () => {
    const stateDir = dir();
    const records: AdvisoryCondition[] = [];
    for (let index = 0; index < 205; index += 1) {
      const letter = String.fromCharCode(97 + Math.floor(index / 26));
      const digit = index % 26;
      records.push(
        condition({
          projectId: `${letter}${digit}`,
          invariantId: 'INV1',
          lastVerdictAtIso: `2026-12-18T${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00.000Z`,
        }),
      );
    }
    await seed(stateDir, records);

    const c = capture();
    expect(await advisoriesCommand(['--json'], c.io, { stateDir }, usage)).toBe(0);
    const body = JSON.parse(c.out.join('')) as { advisories: { id: string }[]; total: number };
    expect(body.total).toBe(205);
    expect(body.advisories).toHaveLength(200);
    expect(body.advisories[0]?.id).toBe('h22:INV1');
  });

  it('advisories answers an absent store with shown=0 and creates nothing', async () => {
    const stateDir = dir();
    const text = capture();
    expect(await advisoriesCommand([], text.io, { stateDir }, usage)).toBe(0);
    expect(text.out.join('')).toBe('advisories shown=0 total=0\n');

    const json = capture();
    expect(await advisoriesCommand(['--json'], json.io, { stateDir }, usage)).toBe(0);
    expect(json.out.join('')).toBe('{"outcome":"listed","exitCode":0,"advisories":[],"total":0}\n');
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it('advisories leaves every file as it is and does not wait for a held doctor.lock', async () => {
    const stateDir = dir();
    await seed(stateDir, [condition(), condition({ invariantId: 'INV2', state: 'acting' })]);
    mkdirSync(join(stateDir, 'sentinel'), { recursive: true });
    const lock = join(stateDir, 'sentinel', 'doctor.lock');
    writeFileSync(lock, 'held');
    const before = readFileSync(storeFile(stateDir));
    const seenOptions = spyReadOptions();
    const saveSpy = vi.spyOn(AdvisoryStoreAdapter.prototype, 'save');

    // Every wait for a held lock sleeps on a timer between two tries.
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const text = capture();
    expect(await advisoriesCommand([], text.io, { stateDir }, usage)).toBe(0);
    const json = capture();
    expect(await advisoriesCommand(['--json'], json.io, { stateDir }, usage)).toBe(0);
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();

    expect(seenOptions).toEqual([true, true]);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(readFileSync(storeFile(stateDir)).equals(before)).toBe(true);
    expect(readdirSync(join(stateDir, 'sentinel')).sort()).toEqual(['advisories.json', 'doctor.lock']);
    expect(text.out.join('')).toContain('advisories shown=2 total=2');
  });

  it('ack acknowledges one open advisory and leaves the other records as they were', async () => {
    const stateDir = dir();
    const first = condition({ projectId: 'alpha', invariantId: 'INV1', state: 'open' });
    const second = condition({ projectId: 'zeta', invariantId: 'INV2', state: 'acknowledged', acknowledgedAtIso: NOW });
    const third = condition({ projectId: 'beta', invariantId: 'INV3', state: 'acting' });
    const fourth = condition({ projectId: 'omega', invariantId: 'INV4', state: 'open' });
    await seed(stateDir, [first, second, third, fourth]);
    const before = readEnvelope(stateDir);

    const text = capture();
    expect(await advisoryCommand(['ack', 'alpha:INV1'], text.io, { stateDir, now: () => LATER }, usage)).toBe(0);
    expect(text.out.join('')).toBe('advisory acknowledged alpha:INV1\n');
    expect(text.err.join('')).toBe('');

    const after = readEnvelope(stateDir);
    expect(after.schemaVersion).toBe(1);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.records).toHaveLength(4);
    expect(after.records[0]).toEqual({ ...first, state: 'acknowledged', acknowledgedAtIso: LATER });
    expect(after.records[1]).toEqual(second);
    expect(after.records[2]).toEqual(third);
    expect(after.records[3]).toEqual(fourth);
    expect(after.records.map((r) => `${r.projectId}:${r.invariantId}`)).toEqual([
      'alpha:INV1',
      'zeta:INV2',
      'beta:INV3',
      'omega:INV4',
    ]);
    expect(readdirSync(join(stateDir, 'sentinel'))).toEqual(['advisories.json']);

    const json = capture();
    expect(await advisoryCommand(['ack', 'omega:INV4', '--json'], json.io, { stateDir, now: () => LATER }, usage)).toBe(0);
    expect(json.out.join('')).toBe('{"outcome":"acknowledged","exitCode":0,"id":"omega:INV4","state":"acknowledged"}\n');
    const again = readEnvelope(stateDir);
    expect(again.records[0]).toEqual(after.records[0]);
    expect(again.records[1]).toEqual(second);
    expect(again.records[2]).toEqual(third);
    expect(again.records[3]).toEqual({ ...fourth, state: 'acknowledged', acknowledgedAtIso: LATER });
  });

  it('ack refuses an unknown id and an advisory that is not open, and writes nothing', async () => {
    const stateDir = dir();
    await seed(stateDir, [
      condition({ invariantId: 'INV1', state: 'open' }),
      condition({ invariantId: 'INV2', state: 'acknowledged', acknowledgedAtIso: NOW }),
    ]);
    const before = readFileSync(storeFile(stateDir));

    const unknown = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV19'], unknown.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(unknown.out.join('')).toBe('advisory refused not-found\n');
    const unknownJson = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV19', '--json'], unknownJson.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(unknownJson.out.join('')).toBe('{"outcome":"refused","exitCode":1,"reasonCode":"not-found"}\n');

    const notOpen = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV2'], notOpen.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(notOpen.out.join('')).toBe('advisory refused invalid-transition\n');
    const notOpenJson = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV2', '--json'], notOpenJson.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(notOpenJson.out.join('')).toBe('{"outcome":"refused","exitCode":1,"reasonCode":"invalid-transition"}\n');

    const early = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], early.io, { stateDir, now: () => '2026-12-18T11:00:00.000Z' }, usage)).toBe(1);
    expect(early.out.join('')).toBe('advisory refused invalid-timestamp\n');
    expect(readFileSync(storeFile(stateDir)).equals(before)).toBe(true);

    const absent = dir();
    const absentRun = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], absentRun.io, { stateDir: absent, now: () => LATER }, usage)).toBe(1);
    expect(absentRun.out.join('')).toBe('advisory refused not-found\n');
    expect(readdirSync(absent)).toEqual([]);
  });

  it('ack answers doctor-busy while doctor.lock is held and leaves the store as it is', async () => {
    const stateDir = dir();
    await seed(stateDir, [condition()]);
    mkdirSync(join(stateDir, 'sentinel'), { recursive: true });
    writeFileSync(join(stateDir, 'sentinel', 'doctor.lock'), 'held');
    const before = readFileSync(storeFile(stateDir));

    const text = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], text.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(text.out.join('')).toBe('advisory refused doctor-busy\n');
    expect(text.err.join('')).toBe('');

    const json = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1', '--json'], json.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(json.out.join('')).toBe('{"outcome":"refused","exitCode":1,"reasonCode":"doctor-busy"}\n');
    expect(readFileSync(storeFile(stateDir)).equals(before)).toBe(true);
  });

  it('ack answers advisories-changed on a revision conflict and does not retry', async () => {
    const stateDir = dir();
    await seed(stateDir, [condition()]);
    const before = readFileSync(storeFile(stateDir));
    const saveSpy = vi.spyOn(AdvisoryStoreAdapter.prototype, 'save').mockResolvedValueOnce({ outcome: 'conflict' });

    const c = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], c.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(c.out.join('')).toBe('advisory refused advisories-changed\n');
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(readFileSync(storeFile(stateDir)).equals(before)).toBe(true);
  });

  it('a corrupt or unknown-version store is reported by its code and never read as empty', async () => {
    const stateDir = dir();
    await seed(stateDir, [condition()]);
    const corrupt = '{not json';
    writeFileSync(storeFile(stateDir), corrupt);

    const listed = capture();
    expect(await advisoriesCommand([], listed.io, { stateDir }, usage)).toBe(1);
    expect(listed.out.join('')).toBe('advisories unreadable malformed-json\n');
    const listedJson = capture();
    expect(await advisoriesCommand(['--json'], listedJson.io, { stateDir }, usage)).toBe(1);
    expect(listedJson.out.join('')).toBe('{"outcome":"unreadable","exitCode":1,"reasonCode":"malformed-json"}\n');
    const acked = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], acked.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(acked.out.join('')).toBe('advisory refused malformed-json\n');
    const ackedJson = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1', '--json'], ackedJson.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(ackedJson.out.join('')).toBe('{"outcome":"refused","exitCode":1,"reasonCode":"malformed-json"}\n');
    expect(readFileSync(storeFile(stateDir), 'utf8')).toBe(corrupt);

    const unknownVersion = '{"schemaVersion":99,"revision":1,"records":[]}';
    writeFileSync(storeFile(stateDir), unknownVersion);
    const version = capture();
    expect(await advisoriesCommand([], version.io, { stateDir }, usage)).toBe(1);
    expect(version.out.join('')).toBe('advisories unreadable unknown-schema-version\n');
    const versionAck = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], versionAck.io, { stateDir, now: () => LATER }, usage)).toBe(1);
    expect(versionAck.out.join('')).toBe('advisory refused unknown-schema-version\n');
    expect(readFileSync(storeFile(stateDir), 'utf8')).toBe(unknownVersion);
  });

  it('a missing state directory or a bad clock is refused with exit 1 and creates nothing', async () => {
    const missing = capture();
    expect(await advisoriesCommand([], missing.io, {}, usage)).toBe(1);
    expect(missing.out.join('')).toBe('advisories refused state-dir-missing\n');
    const missingJson = capture();
    expect(await advisoriesCommand(['--json'], missingJson.io, { stateDir: '   ' }, usage)).toBe(1);
    expect(missingJson.out.join('')).toBe('{"outcome":"refused","exitCode":1,"reasonCode":"state-dir-missing"}\n');
    const missingAck = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], missingAck.io, {}, usage)).toBe(1);
    expect(missingAck.out.join('')).toBe('advisory refused state-dir-missing\n');

    const stateDir = dir();
    const badClock = capture();
    expect(await advisoryCommand(['ack', 'fleet-v2:INV1'], badClock.io, { stateDir, now: () => 'not-an-iso' }, usage)).toBe(1);
    expect(badClock.out.join('')).toBe('advisory refused invalid-clock\n');
    const throwingClock = capture();
    expect(
      await advisoryCommand(
        ['ack', 'fleet-v2:INV1', '--json'],
        throwingClock.io,
        { stateDir, now: () => { throw new Error('clock exploded'); } },
        usage,
      ),
    ).toBe(1);
    expect(throwingClock.out.join('')).toBe('{"outcome":"refused","exitCode":1,"reasonCode":"invalid-clock"}\n');
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it('both commands refuse unknown arguments and malformed ids with exit 2 and never print them', async () => {
    const stateDir = dir();
    await seed(stateDir, [condition()]);
    const listBad: readonly (readonly string[])[] = [
      ['--help'],
      ['--json', '--json'],
      ['--unknown-flag-XYZ'],
      ['extra-positional-ABC'],
      ['--json', 'extra-positional-ABC'],
    ];
    for (const rest of listBad) {
      const c = capture();
      expect(await advisoriesCommand(rest, c.io, { stateDir }, usage)).toBe(2);
      expect(c.err.join('')).toBe('Invalid sentinel arguments\n');
      expect(c.out.join('')).toBe('');
      expect(c.out.join('') + c.err.join('')).not.toContain(rest[0] ?? '');
    }

    const ackBad: readonly (readonly string[])[] = [
      [],
      ['ack'],
      ['ack', 'fleet-v2:INV1', '--json', 'extra-positional-ABC'],
      ['open', 'fleet-v2:INV1'],
      ['ack', 'fleet-v2:INV1', '--unknown-flag-XYZ'],
      ['ack', '__proto__:INV1'],
      ['ack', 'constructor'],
      ['ack', 'fleet-v2:INV0'],
      ['ack', 'fleet-v2:INV1000'],
      ['ack', ':INV1'],
      ['ack', 'fleet-v2:INV1:extra'],
      ['ack', 'fleet-v2:inv1'],
      ['ack', `${'a'.repeat(129)}:INV1`],
      ['ack', 'fleet-v2:INV1\n'],
    ];
    for (const rest of ackBad) {
      const c = capture();
      expect(await advisoryCommand(rest, c.io, { stateDir, now: () => LATER }, usage)).toBe(2);
      expect(c.err.join('')).toBe('Invalid sentinel arguments\n');
      expect(c.out.join('')).toBe('');
      const rejected = rest[rest.length - 1] ?? 'ack';
      expect(c.out.join('') + c.err.join('')).not.toContain(rejected);
    }
    expect(readEnvelope(stateDir).revision).toBe(1);
  });

  it('help is asked for only by the exact two-item forms', () => {
    expect(ADVISORIES_HELP_LINES).toHaveLength(2);
    expect(ADVISORIES_HELP_LINES[0]).toContain('sentinel advisories [--json]');
    expect(ADVISORIES_HELP_LINES[1]).toContain('sentinel advisory ack <id> [--json]');

    expect(advisoriesHelpRequested(['advisories', '--help'])).toBe(true);
    expect(advisoriesHelpRequested(['advisory', '-h'])).toBe(true);
    expect(advisoriesHelpRequested(['advisories', '-h'])).toBe(true);
    expect(advisoriesHelpRequested(['advisory', '--help'])).toBe(true);

    const noHelp: readonly (readonly unknown[])[] = [
      [],
      ['--help'],
      ['help'],
      ['advisories'],
      ['advisory'],
      ['advisories', 'help'],
      ['invariants', '--help'],
      ['advisories', '--help', 'extra'],
      ['advisories', '-h', '--json'],
      ['advisory', 'ack', '--help'],
      ['advisories', '--json'],
      Array(2),
    ];
    for (const argv of noHelp) {
      expect(advisoriesHelpRequested(argv as readonly string[])).toBe(false);
    }
  });
});
