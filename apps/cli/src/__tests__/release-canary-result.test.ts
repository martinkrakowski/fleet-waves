import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readStoredResult, recordCanaryProcess, reusedDocument, settleResult } from '../release-canary-result.js';
import type { CanaryRunResult } from '../release-canary.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { openSync, readFileSync, readSync, rmSync } = actual;
  return { ...actual, openSync: vi.fn(openSync), readFileSync: vi.fn(readFileSync), readSync: vi.fn(readSync), rmSync: vi.fn(rmSync) };
});

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_BOOT = '00000000-1111-2222-3333-444444444444';
const TOKEN_FILES = ['api-token', 'state/web-login-code.json'];

let workDir = '';
let runFolder = '';

beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'release-canary-result-')));
  runFolder = join(workDir, `${SHA}-20261227t120000`);
  mkdirSync(runFolder);
});

afterEach(() => {
  vi.mocked(rmSync).mockRestore();
  vi.mocked(openSync).mockRestore();
  vi.mocked(readFileSync).mockRestore();
  rmSync(workDir, { recursive: true, force: true });
});

/** What a run says, a pass unless told otherwise. */
function runResult(changes: Partial<CanaryRunResult> = {}): CanaryRunResult {
  const pass = { result: 'pass', reason: null, review: 'pass', sha: SHA, seconds: 61, laneCostUsd: 0.25 } as const;
  return { ...pass, runFolder, leftBehind: [], signalExitCode: null, leftovers: [], ...changes };
}

const unable = (changes: Partial<CanaryRunResult> = {}): CanaryRunResult =>
  runResult({ result: 'unable', reason: 'no-free-slot', review: 'none', laneCostUsd: null, ...changes });
const fail = (changes: Partial<CanaryRunResult> = {}): CanaryRunResult =>
  runResult({ result: 'fail', reason: 'gate-failed', ...changes });

const storedPath = (sha = SHA): string => join(workDir, `result-${sha}.json`);
const temporaryPath = (): string => `${storedPath()}.${String(process.pid)}.tmp`;
const settle = (result: CanaryRunResult) => settleResult(result, readStoredResult(workDir, result.sha));

/** What a stored pass holds. */
function storedPass(): Record<string, unknown> {
  const { sha, result, reason, review, seconds, laneCostUsd, leftBehind } = runResult();
  return { version: 1, sha, result, reason, review, seconds, laneCostUsd, runFolder, leftBehind, unables: 0 };
}

/** An earlier run folder with both token files, a file of its own and, unless told otherwise, two ended processes. */
function leftFolder(stamp: string, processes: string | null): string {
  const folder = join(workDir, `${OTHER_SHA}-${stamp}`);
  mkdirSync(join(folder, 'state'), { recursive: true });
  for (const name of TOKEN_FILES) writeFileSync(join(folder, name), 'sample');
  writeFileSync(join(folder, 'state', 'kept.json'), '{}');
  if (processes !== null) writeFileSync(join(folder, 'processes'), processes);
  return folder;
}

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const tokenFilesIn = (folder: string): string[] => TOKEN_FILES.filter((name) => isThere(join(folder, name)));

/** The line that is recorded for a living process, or for one whose end was seen after the record. */
async function recordedLine(role: 'canary' | 'api', end: 'living' | 'ended'): Promise<string> {
  const folder = mkdtempSync(join(workDir, 'record-'));
  if (end === 'living') {
    recordCanaryProcess(folder, role, process.pid);
  } else {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = once(child, 'exit');
    recordCanaryProcess(folder, role, child.pid ?? 0);
    child.stdin.end();
    await exited;
  }
  return readFileSync(join(folder, 'processes'), 'utf8');
}

describe('the stored result of a release', () => {
  it('opens nothing for a malformed sha', () => {
    const malformed = ['', SHA.slice(1), `${SHA}0`, SHA.toUpperCase(), `../${SHA.slice(3)}`, `${SHA}\n`, `${SHA.slice(1)}g`];
    for (const sha of malformed) {
      if (!sha.includes('/')) writeFileSync(storedPath(sha), JSON.stringify({ ...storedPass(), sha }));
    }
    vi.mocked(openSync).mockClear();
    for (const sha of malformed) expect(readStoredResult(workDir, sha), JSON.stringify(sha)).toBeNull();
    expect(openSync).not.toHaveBeenCalled();
    // The same count sees the file of a good sha.
    expect(readStoredResult(workDir, SHA)).toBeNull();
    expect(openSync).toHaveBeenCalledOnce();
  });

  it('gives each result its one outcome, with the review shown beside it', () => {
    const run = { sha: SHA, seconds: 61, runFolder, laneCostUsd: 0.25, leftBehind: [], signalExitCode: null };
    const shared = { ...run, reused: false, stored: true, unables: 0, leftoverCount: 0, tokensKept: [] };
    const pass = { outcome: 'completed', result: 'pass', reason: null, review: 'pass' };
    expect(settle(runResult())).toEqual({ ...shared, ...pass });
    // A review that passed does not change what a failure is.
    const failed = { outcome: 'rejected', result: 'fail', reason: 'gate-failed', review: 'pass' };
    const ended = { signalExitCode: 143, leftBehind: ['api'] };
    expect(settle(fail(ended))).toEqual({ ...shared, ...failed, ...ended });
    const notRun = { outcome: 'unavailable', result: 'unable', reason: 'no-free-slot', review: 'unknown' };
    expect(settle(unable({ review: 'unknown' }))).toEqual({ ...shared, ...notRun, laneCostUsd: null, unables: 1 });
  });

  it('answers from the stored result of the same sha only, and runs again after unable at most twice', () => {
    expect(reusedDocument(readStoredResult(workDir, SHA))).toBeNull();
    for (const tries of [1, 2]) {
      expect(settle(unable()).unables).toBe(tries);
      expect(reusedDocument(readStoredResult(workDir, SHA))).toBeNull();
    }
    expect(settle(unable()).unables).toBe(3);
    const last = reusedDocument(readStoredResult(workDir, SHA));
    expect(last).toMatchObject({ outcome: 'unavailable', reason: 'no-free-slot', unables: 3, reused: true });
    // A run that is asked for all the same does not count past the third.
    expect(settle(unable()).unables).toBe(3);

    expect(settle(fail({ signalExitCode: 130 })).unables).toBe(0);
    expect(reusedDocument(readStoredResult(workDir, SHA))).toMatchObject({ outcome: 'rejected', signalExitCode: null });
    expect(settle(unable()).unables).toBe(1);

    settle(runResult({ leftovers: [join(workDir, `${OTHER_SHA}-20261226t120000`)] }));
    expect(readdirSync(workDir).filter((name) => name.startsWith('result-'))).toEqual([basename(storedPath())]);
    expect(lstatSync(storedPath()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(storedPath(), 'utf8'))).toEqual(storedPass());
    const kept = { ...storedPass(), version: undefined };
    const document = { outcome: 'completed', ...kept, signalExitCode: null, reused: true, stored: true, leftoverCount: 0 };
    expect(reusedDocument(readStoredResult(workDir, SHA))).toEqual(document);
    expect(readStoredResult(workDir, OTHER_SHA)).toBeNull();
  });

  it('does not store an interrupted run, does not count it and leaves the older result', () => {
    const interrupted = unable({ reason: 'interrupted', signalExitCode: 143 });
    expect(settle(interrupted)).toMatchObject({ outcome: 'unavailable', signalExitCode: 143, stored: false, unables: 0 });
    expect(existsSync(storedPath())).toBe(false);

    settle(unable());
    settle(unable());
    const before = readFileSync(storedPath(), 'utf8');
    expect(settle(interrupted)).toMatchObject({ reason: 'interrupted', stored: false, unables: 2 });
    expect(readFileSync(storedPath(), 'utf8')).toBe(before);
    // Another reason is stored although a signal came later.
    expect(settle(unable({ signalExitCode: 143 }))).toMatchObject({ stored: true, unables: 3, signalExitCode: 143 });
  });

  it('stores nothing and removes nothing when a guard refused', async () => {
    const gone = (await recordedLine('canary', 'ended')) + (await recordedLine('api', 'ended'));
    const folder = leftFolder('20261226t120000', gone);
    settle(unable());
    const before = readFileSync(storedPath(), 'utf8');
    const refused = unable({ reason: 'state-dir-refused', runFolder: null, leftovers: [folder] });
    const document = { outcome: 'unavailable', reason: 'state-dir-refused', runFolder: null, stored: false, unables: 1 };
    expect(settle(refused)).toMatchObject({ ...document, leftoverCount: 1 });
    expect(readFileSync(storedPath(), 'utf8')).toBe(before);
    expect(tokenFilesIn(folder)).toEqual(TOKEN_FILES);
    // The same folder is cleared once a guard has accepted the work folder.
    settle(unable({ leftovers: [folder] }));
    expect(tokenFilesIn(folder)).toEqual([]);
  });

  it('reads a stored result that is broken, too large, a link or of another sha as none', () => {
    const good = storedPass();
    const text = JSON.stringify(good);
    const without = (key: string): string => JSON.stringify(Object.fromEntries(Object.entries(good).filter(([name]) => name !== key)));
    const changed = (changes: Record<string, unknown>): string => JSON.stringify({ ...good, ...changes });
    const failed = { result: 'fail', reason: 'gate-failed' };
    const notRun = { result: 'unable', reason: 'no-free-slot', unables: 1 };
    const readAs = (content: string) => {
      writeFileSync(storedPath(), content);
      return readStoredResult(workDir, SHA);
    };

    for (const content of [text, changed(failed), changed(notRun), changed({ ...notRun, unables: 3 }), text.padEnd(64 * 1024)]) {
      expect(readAs(content), content.slice(0, 200)).toEqual(JSON.parse(content));
    }

    const broken: Record<string, string> = {
      'no text': '',
      'cut off': text.slice(0, -1),
      'too large': text.padEnd(64 * 1024 + 1),
      'null as the root': 'null',
      'an array as the root': `[${text}]`,
      'an unknown key': changed({ extra: 1 }),
      // A computed key: a plain one would set the prototype of this table instead of adding a case to it.
      ['__proto__']: text.replace('{', '{"__proto__":{},'),
      'constructor': changed({ constructor: 1 }),
      'prototype': changed({ prototype: 1 }),
      'an array-like object': changed({ ...failed, leftBehind: { 0: 'api', length: 1 } }),
      'too many items': changed({ ...failed, leftBehind: Array.from({ length: 129 }, () => 'api') }),
      'another version': changed({ version: 2 }),
      'a version as text': changed({ version: '1' }),
      'another sha': changed({ sha: OTHER_SHA }),
      'an unknown result': changed({ result: 'good' }),
      'an unknown reason': changed({ result: 'fail', reason: 'other' }),
      'seconds as text': changed({ seconds: '61' }),
      'a pass with a reason': changed({ reason: 'gate-failed' }),
      'a pass without a passed review': changed({ review: 'none' }),
      'a pass that left something': changed({ leftBehind: ['api'] }),
      'a pass with a count': changed({ unables: 1 }),
      'a failure without a reason': changed({ ...failed, reason: null }),
      'a failure with a count': changed({ ...failed, unables: 1 }),
      'unable without a reason': changed({ ...notRun, reason: null }),
      'unable without a count': changed({ ...notRun, unables: 0 }),
      'unable with a count over three': changed({ ...notRun, unables: 4 }),
      'unable for a signal': changed({ ...notRun, reason: 'interrupted' }),
    };
    for (const key of Object.keys(good)) broken[`no ${key}`] = without(key);
    for (const key of Object.keys(good).filter((name) => name !== 'reason' && name !== 'laneCostUsd')) {
      broken[`null as ${key}`] = changed({ [key]: null });
    }
    expect(Object.keys(broken)).toContain('__proto__');
    const accepted = Object.entries(broken).filter(([, content]) => readAs(content) !== null);
    expect(accepted.map(([name]) => name)).toEqual([]);

    const elsewhere = join(workDir, 'elsewhere.json');
    writeFileSync(elsewhere, text);
    rmSync(storedPath());
    symlinkSync(elsewhere, storedPath());
    expect(readStoredResult(workDir, SHA)).toBeNull();
    rmSync(storedPath());
    mkdirSync(storedPath());
    expect(readStoredResult(workDir, SHA)).toBeNull();
  });

  it('leaves no older result to answer when the new one cannot be stored', () => {
    settle(runResult());
    writeFileSync(temporaryPath(), 'in the way');
    expect(settle(fail())).toMatchObject({ outcome: 'rejected', reason: 'gate-failed', stored: false, unables: 0 });
    expect(readdirSync(workDir)).toEqual([basename(runFolder)]);
    // Neither is one that would read as none: it is not said to be stored.
    settle(runResult());
    expect(settle(fail({ leftBehind: Array.from({ length: 129 }, () => 'api') }))).toMatchObject({ stored: false });
    expect(readdirSync(workDir)).toEqual([basename(runFolder)]);
    // What was in the way is gone, so the next result is stored again.
    expect(settle(runResult())).toMatchObject({ stored: true });

    // An older result that cannot be removed does not answer either.
    writeFileSync(temporaryPath(), 'in the way');
    vi.mocked(rmSync).mockImplementation(() => {
      throw new Error('refused');
    });
    expect(settle(unable())).toMatchObject({ outcome: 'unavailable', stored: false, unables: 0 });
    expect(readStoredResult(workDir, SHA)).toBeNull();
  });

  it('returns none when a failed store cannot remove or empty the previous file or the void marker is a symlink, and reads the next successful store', () => {
    const markerPath = `${storedPath()}.void`;
    const realOpen = vi.mocked(openSync).getMockImplementation() as typeof openSync | undefined;
    try {
      expect(settle(runResult())).toMatchObject({ stored: true });
      expect(reusedDocument(readStoredResult(workDir, SHA))).toMatchObject({ outcome: 'completed', reused: true, result: 'pass' });
      const before = readFileSync(storedPath(), 'utf8');

      writeFileSync(temporaryPath(), 'in the way');
      vi.mocked(rmSync).mockImplementation(() => {
        throw new Error('refused');
      });
      vi.mocked(openSync).mockImplementation(((...args: Parameters<typeof openSync>) => {
        const flags = args[1];
        if (typeof flags === 'number' && (flags & constants.O_TRUNC) !== 0) throw new Error('refused');
        return realOpen?.(...args);
      }) as typeof openSync);

      expect(settle(fail())).toMatchObject({ outcome: 'rejected', reason: 'gate-failed', stored: false, unables: 0 });
      expect(readFileSync(storedPath(), 'utf8')).toBe(before);
      const marker = lstatSync(markerPath);
      expect(marker.isFile()).toBe(true);
      expect(marker.isSymbolicLink()).toBe(false);
      expect(marker.mode & 0o777).toBe(0o600);
      vi.mocked(openSync).mockClear();
      expect(readStoredResult(workDir, SHA)).toBeNull();
      expect(openSync).not.toHaveBeenCalled();
      expect(reusedDocument(readStoredResult(workDir, SHA))).toBeNull();
    } finally {
      vi.mocked(rmSync).mockRestore();
      vi.mocked(openSync).mockRestore();
      if (existsSync(temporaryPath())) rmSync(temporaryPath());
    }

    expect(settle(runResult())).toMatchObject({ stored: true });
    expect(isThere(markerPath)).toBe(false);
    expect(readStoredResult(workDir, SHA)).toMatchObject({ result: 'pass', unables: 0 });
    expect(reusedDocument(readStoredResult(workDir, SHA))).not.toBeNull();
    const before = readFileSync(storedPath(), 'utf8');

    // A marker that was only emptied still hides the new result, and the new bytes stay.
    writeFileSync(markerPath, '');
    const realRm = vi.mocked(rmSync).getMockImplementation() as typeof rmSync | undefined;
    vi.mocked(rmSync).mockImplementation(((...args: Parameters<typeof rmSync>) => {
      if (args[0] === markerPath) throw new Error('refused');
      return realRm?.(...args);
    }) as typeof rmSync);
    try {
      expect(settle(runResult())).toMatchObject({ stored: false });
      expect(readStoredResult(workDir, SHA)).toBeNull();
      expect(readFileSync(markerPath, 'utf8')).toBe('');
      expect(readFileSync(storedPath(), 'utf8')).toBe(before);
    } finally {
      vi.mocked(rmSync).mockRestore();
    }
    rmSync(markerPath);

    // A symlink marker hides the result without opening the result file.
    const elsewhere = join(workDir, 'elsewhere.json');
    writeFileSync(elsewhere, before);
    symlinkSync(elsewhere, markerPath);
    vi.mocked(openSync).mockClear();
    expect(readStoredResult(workDir, SHA)).toBeNull();
    expect(readFileSync(storedPath(), 'utf8')).toBe(before);
    expect(vi.mocked(openSync).mock.calls.some(([path]) => path === storedPath())).toBe(false);
  });

  it('does not reuse a result that is marked void while it is read', () => {
    const markerPath = `${storedPath()}.void`;
    expect(settle(runResult())).toMatchObject({ stored: true });
    const before = readFileSync(storedPath(), 'utf8');
    const realOpen = vi.mocked(openSync).getMockImplementation() as typeof openSync | undefined;
    vi.mocked(openSync).mockImplementation(((...args: Parameters<typeof openSync>) => {
      // Another process marks the failed replacement between the check and the open of the result file.
      if (String(args[0]) === storedPath()) writeFileSync(markerPath, '');
      return realOpen?.(...args);
    }) as typeof openSync);
    try {
      expect(readStoredResult(workDir, SHA)).toBeNull();
      expect(reusedDocument(readStoredResult(workDir, SHA))).toBeNull();
    } finally {
      vi.mocked(openSync).mockRestore();
    }
    expect(readFileSync(storedPath(), 'utf8')).toBe(before);
    expect(isThere(markerPath)).toBe(true);
    // The marker alone keeps the result from being read again.
    expect(readStoredResult(workDir, SHA)).toBeNull();
  });
});

describe('the token files of earlier runs', () => {
  it('removes only the two token files of a sibling folder whose processes are gone', async () => {
    const gone = (await recordedLine('canary', 'ended')) + (await recordedLine('api', 'ended'));
    const boot = (await recordedLine('canary', 'living')).split(' ')[1] ?? '';
    const living = (await recordedLine('canary', 'living')) + (await recordedLine('api', 'living'));
    const folders = [
      leftFolder('20261226t120000', gone),
      leftFolder('20261226t120001', living.replaceAll(boot, OTHER_BOOT)),
      leftFolder('20261226t120002', living.replaceAll(/\d+\n/g, '1\n')),
    ];
    const clean = join(workDir, `${OTHER_SHA}-20261226t120003`);
    mkdirSync(clean);

    const document = settle(runResult({ leftovers: [...folders, clean] }));

    expect(document).toMatchObject({ outcome: 'completed', leftoverCount: 4, tokensKept: [] });
    for (const folder of folders) {
      expect(tokenFilesIn(folder)).toEqual([]);
      expect(readdirSync(folder).sort()).toEqual(['processes', 'state']);
      expect(readdirSync(join(folder, 'state'))).toEqual(['kept.json']);
    }
    expect(isThere(clean)).toBe(true);
  });

  it('keeps the token files of a folder whose run may still be alive and names it', async () => {
    const canary = { living: await recordedLine('canary', 'living'), ended: await recordedLine('canary', 'ended') };
    const api = { living: await recordedLine('api', 'living'), ended: await recordedLine('api', 'ended') };
    const gone = canary.ended + api.ended;
    const doubts: Record<string, string | null> = {
      'a living canary': canary.living + api.ended,
      'a living api': canary.ended + api.living,
      'no processes': null,
      'no api line': canary.ended,
      'no canary line': api.ended,
      'a role twice': canary.ended + canary.ended,
      'a line too many': gone + api.ended,
      'an unknown role': canary.ended + api.ended.replace('api', 'other'),
      'a line that is cut off': gone.slice(0, -1),
      'a field too many': gone.replace('\n', ' 1\n'),
    };
    const folders = Object.values(doubts).map((processes, index) => leftFolder(`20261226t1200${String(index + 10)}`, processes));
    const started = leftFolder('20261226t130000', gone);
    writeFileSync(join(started, 'brief-request.json'), '{}');
    const linked = leftFolder('20261226t130001', null);
    symlinkSync(join(started, 'processes'), join(linked, 'processes'));
    const all = [...folders, started, linked];

    const document = settle(runResult({ leftovers: all }));

    expect(document).toMatchObject({ outcome: 'completed', stored: true });
    expect(document.tokensKept).toEqual(all.map((folder) => basename(folder)));
    [...Object.keys(doubts), 'a request', 'a link'].forEach((name, index) => {
      expect(tokenFilesIn(all[index] ?? ''), name).toEqual(TOKEN_FILES);
    });

    // One byte over the limit is refused before anything is read; the limit itself is read.
    for (const [size, reads] of [[4096, true], [4097, false]] as const) {
      const folder = leftFolder(`20261224t12${String(size)}`, gone.padEnd(size));
      vi.mocked(readSync).mockClear();
      expect(settleResult(runResult({ leftovers: [folder] }), null).tokensKept).toEqual([basename(folder)]);
      expect(vi.mocked(readSync).mock.calls.length > 0, String(size)).toBe(reads);
    }

    const many = Array.from({ length: 25 }, (_, index) => leftFolder(`20261225t1200${String(index + 10)}`, null));
    expect(settle(runResult({ leftovers: many })).tokensKept).toEqual(many.slice(0, 20).map((folder) => basename(folder)));
  });

  it('keeps the token files when the host does not say whether the processes are gone', async () => {
    const gone = (await recordedLine('canary', 'ended')) + (await recordedLine('api', 'ended'));
    const folder = leftFolder('20261226t120000', gone);
    const read = vi.mocked(readFileSync).getMockImplementation();
    // An entry that cannot be read, one that went away while it was read, and a host without `/proc`.
    for (const [path, code] of [[/^\/proc\/\d+\/stat$/, 'EACCES'], [/^\/proc\/\d+\/stat$/, 'ESRCH'], [/^\/proc\//, 'ENOENT']] as const) {
      vi.mocked(readFileSync).mockImplementation(((...args: Parameters<typeof readFileSync>) => {
        if (path.test(String(args[0]))) throw Object.assign(new Error('refused'), { code });
        return read?.(...args);
      }) as typeof readFileSync);
      expect(settle(runResult({ leftovers: [folder] })).tokensKept, code).toEqual([basename(folder)]);
      expect(tokenFilesIn(folder), code).toEqual(TOKEN_FILES);
    }
    vi.mocked(readFileSync).mockRestore();
    expect(settle(runResult({ leftovers: [folder] })).tokensKept).toEqual([]);
  });

  it('never follows or removes a link and leaves a folder with another name alone', async () => {
    const gone = (await recordedLine('canary', 'ended')) + (await recordedLine('api', 'ended'));
    const outside = join(workDir, 'outside');
    mkdirSync(outside);
    const target = leftFolder('20261226t120000', gone);

    const linkedFolder = join(workDir, `${OTHER_SHA}-20261226t120001`);
    symlinkSync(target, linkedFolder);
    const linkedState = leftFolder('20261226t120002', gone);
    rmSync(join(linkedState, 'state'), { recursive: true });
    symlinkSync(join(target, 'state'), join(linkedState, 'state'));
    const linkedToken = leftFolder('20261226t120003', gone);
    rmSync(join(linkedToken, 'api-token'));
    symlinkSync(join(target, 'api-token'), join(linkedToken, 'api-token'));

    const otherName = join(workDir, `${OTHER_SHA}-20261226t120004-copy`);
    const elsewhere = join(outside, `${OTHER_SHA}-20261226t120005`);
    for (const folder of [otherName, elsewhere, runFolder]) {
      mkdirSync(join(folder, 'state'), { recursive: true });
      for (const name of TOKEN_FILES) writeFileSync(join(folder, name), 'sample');
      writeFileSync(join(folder, 'processes'), gone);
    }

    settle(runResult({ leftovers: [linkedFolder, linkedState, linkedToken, otherName, elsewhere, runFolder] }));

    for (const folder of [target, linkedState, otherName, elsewhere, runFolder]) {
      expect(tokenFilesIn(folder), basename(folder)).toEqual(TOKEN_FILES);
    }
    for (const link of [linkedFolder, join(linkedState, 'state'), join(linkedToken, 'api-token')]) {
      expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
    }
    // The control: without a link in the way the same folder is cleared.
    expect(settle(runResult({ leftovers: [target] })).tokensKept).toEqual([]);
    expect(tokenFilesIn(target)).toEqual([]);
  });

  it('records nothing and does not throw for a process that does not exist', async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(child, 'exit');
    const folder = leftFolder('20261226t120000', null);
    for (const pid of [child.pid ?? 0, 0, -1, Number.NaN]) {
      expect(() => recordCanaryProcess(folder, 'canary', pid)).not.toThrow();
    }
    expect(() => recordCanaryProcess(join(workDir, 'missing'), 'canary', process.pid)).not.toThrow();
    expect(isThere(join(folder, 'processes'))).toBe(false);
    expect(settle(runResult({ leftovers: [folder] })).tokensKept).toEqual([basename(folder)]);
    expect(tokenFilesIn(folder)).toEqual(TOKEN_FILES);

    // Nothing is written through a link, and a living process gets its line.
    symlinkSync(join(workDir, 'through'), join(folder, 'processes'));
    recordCanaryProcess(folder, 'canary', process.pid);
    expect(isThere(join(workDir, 'through'))).toBe(false);
    rmSync(join(folder, 'processes'));
    recordCanaryProcess(folder, 'canary', process.pid);
    recordCanaryProcess(folder, 'api', process.pid);
    const stat = readFileSync(`/proc/${String(process.pid)}/stat`, 'utf8');
    const startTime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const line = `${boot} ${String(process.pid)} ${startTime}\n`;
    expect(readFileSync(join(folder, 'processes'), 'utf8')).toBe(`canary ${line}api ${line}`);
    expect(lstatSync(join(folder, 'processes')).mode & 0o777).toBe(0o600);
  });
});
