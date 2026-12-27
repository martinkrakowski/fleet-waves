// The sweep over a root with thousands of job directories: it finishes inside the call budget, a run that
// ends early reports `capped` and the next one carries on after it, and doubt still keeps a directory.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const RUN = 'run-own';
const LIVE = 'f'.repeat(24);
const DEAD_PID = String(spawnSync('true').pid);
const ref = (n: number): string => `${n.toString(16).padStart(24, '0')}-c1`;

describe('DetachedGateJobs.sweepFinished over a large root', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gate-sweep-scale-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function job(name: string, ageDays: number, extra: { noExit?: boolean; pid?: string; meta?: string } = {}): string {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'meta'), extra.meta ?? `${NOW - ageDays * DAY - 60} ${NOW - ageDays * DAY} ${RUN}\n`);
    if (extra.pid !== undefined) writeFileSync(join(dir, 'pid'), extra.pid);
    if (extra.noExit !== true) {
      writeFileSync(join(dir, 'exit'), '0 5 mac\n');
      utimesSync(join(dir, 'exit'), NOW - ageDays * DAY, NOW - ageDays * DAY);
    }
    return dir;
  }
  const present = (): number => readdirSync(root).filter((name) => name !== '.sweep-cursor').length;

  /** Ends every host pass after one entry, as an exhausted time budget does. */
  const oneEntryPerRun = (): CommandExecutorPort => {
    const local = new LocalExecutor();
    return {
      run: (argv, options) =>
        local.run(['sh', '-c', (argv[2] as string).replace(/\d+ "\$@"/, '0 "$@"'), ...argv.slice(3)], options),
    };
  };
  const sweep = (over: { maxRemovals?: number; dryRun?: boolean; timeoutMs?: number } = {}, executor: CommandExecutorPort = new LocalExecutor()) =>
    new DetachedGateJobs(executor, { root }).sweepFinished({
      retentionSeconds: 3 * DAY, maxRemovals: 100, dryRun: false, liveKeyHashes: [LIVE], knownRunIds: [RUN], ...over,
    });

  // The limit is generous because the host may be busy; a pass that lists the root again for every entry, or starts a
  // process for each, still runs past it and answers `capped` early.
  it('gets through eighteen thousand directories in one run', async () => {
    for (let n = 0; n < 17_700; n += 1) job(ref(n), 1); // young, kept: what a run has to get past
    for (let n = 17_700; n < 18_000; n += 1) job(ref(n), 10);
    const result = await sweep({ maxRemovals: 200, timeoutMs: 240_000 });
    expect(result).toMatchObject({ ok: true, examined: 17_901, removed: 200, keptYoung: 17_700, capped: true });
    expect(present()).toBe(17_800);
    expect(await sweep({ maxRemovals: 200, timeoutMs: 240_000 })).toMatchObject({ ok: true, removed: 100, capped: false });
    expect(present()).toBe(17_700);
  }, 600_000);

  it('keeps live and undecidable jobs through repeated early-ending runs', async () => {
    const running = job(ref(1), 30, { noExit: true, pid: `${process.pid}\n` });
    const damagedPid = job(ref(2), 30, { noExit: true, pid: 'x\n' });
    const escaped = job(ref(3), 30, { meta: `1 2 ${RUN.slice(0, 3)}\\-own\n` });
    const unreadable = job(ref(4), 30);
    chmodSync(join(unreadable, 'meta'), 0o000);
    const liveRun = job(`${LIVE}-c1`, 30);
    // A first line longer than the bounded read: cut there, its run id would read as this installation's.
    const cut = job(ref(6), 30, { meta: `1 2${' '.repeat(4096 - 3 - RUN.length)}${RUN}-of-another\n` });
    const gone = job(ref(5), 30, { noExit: true, pid: `${DEAD_PID}\n` });
    for (let run = 0; run < 10; run += 1) expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true });
    // root reads a mode-000 file, so that case only proves something for an ordinary user.
    const kept = process.getuid?.() === 0 ? [running, damagedPid, escaped, liveRun, cut] : [running, damagedPid, escaped, unreadable, liveRun, cut];
    for (const dir of kept) expect(existsSync(dir), dir).toBe(true);
    expect(existsSync(gone)).toBe(false);
  });

  it('continues after the last handled name, so kept directories never hold the rest back', async () => {
    job(ref(1), 1);
    job(ref(2), 1);
    const old = job(ref(3), 10);
    for (let run = 0; run < 2; run += 1) {
      expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true, examined: 1, keptYoung: 1, removed: 0, capped: true });
    }
    expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true, examined: 1, removed: 1 });
    expect(existsSync(old)).toBe(false);
    // The pass wrapped around: the next run starts at the first name again.
    expect(await sweep()).toMatchObject({ ok: true, examined: 2, capped: false });
    expect(existsSync(join(root, '.sweep-cursor'))).toBe(false);
  });

  it('a dry run writes no record, and a record that is a link is neither followed nor trusted', async () => {
    job(ref(1), 10);
    job(ref(2), 1);
    await sweep({ dryRun: true }, oneEntryPerRun());
    expect(existsSync(join(root, '.sweep-cursor'))).toBe(false);
    const target = join(root, 'elsewhere');
    writeFileSync(target, `${ref(1)}\n`);
    symlinkSync(target, join(root, '.sweep-cursor'));
    // A followed link would start after the first name; the pass starts at it.
    expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true, examined: 1, removed: 1 });
    expect(existsSync(target)).toBe(true);
  });

  const cursor = (): string => readFileSync(join(root, '.sweep-cursor'), 'utf8').trim();

  /** The sweep program with one piece of its text replaced; the replaced piece must be there. */
  const changed = (from: string, to: string): CommandExecutorPort => {
    const local = new LocalExecutor();
    return {
      run: (argv, options) => {
        expect(argv[2]).toContain(from);
        return local.run(['sh', '-c', (argv[2] as string).replace(from, () => to), ...argv.slice(3)], options);
      },
    };
  };

  it.each(['2147483648', '9999999999'])('keeps a job whose pid %s no process can have, and gets past it', async (pid) => {
    const first = job(ref(1), 10);
    const odd = job(ref(2), 10, { noExit: true, pid: `${pid}\n` });
    const last = job(ref(3), 10);
    expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true, removed: 1 });
    expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true, removed: 0, refused: 1, capped: true });
    expect(cursor()).toBe(ref(2));
    expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true, removed: 1 });
    expect([first, odd, last].map((dir) => existsSync(dir))).toEqual([false, true, false]);
  });

  it('refuses one directory that fails in an unforeseen way and goes on to the rest', async () => {
    const dirs = [job(ref(1), 10), job(ref(2), 10), job(ref(3), 10)];
    const failing = changed('shutil.rmtree(path)', 'shutil.rmtree(None if name == "' + ref(2) + '" else path)');
    expect(await sweep({}, failing)).toMatchObject({ ok: true, removed: 2, refused: 1, capped: false });
    expect(dirs.map((dir) => existsSync(dir))).toEqual([false, true, false]);
  });

  it('keeps a job whose exit entry is there but is not a regular file', async () => {
    const dir = job(ref(1), 30, { noExit: true, pid: `${DEAD_PID}\n` });
    mkdirSync(join(dir, 'exit'));
    expect(await sweep()).toMatchObject({ ok: true, removed: 0, refused: 1 });
    expect(existsSync(dir)).toBe(true);
  });

  it('says so when the resume record cannot be written, and still reaches what lies behind kept directories', async () => {
    job(ref(1), 1);
    const old = job(ref(2), 10);
    mkdirSync(join(root, '.sweep-cursor'));
    // Each pass handles one entry from a random start, so the old one is reached without a record.
    for (let run = 0; run < 60 && existsSync(old); run += 1) {
      expect(await sweep({}, oneEntryPerRun())).toMatchObject({ ok: true, cursorUnsaved: true });
    }
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('.sweep-cursor.'))).toEqual([]);
  }, 60_000);

  it('reports a record that could not be written at the start even when the end of the pass succeeds', async () => {
    job(ref(1), 1);
    const failingProbe = changed('not save(after):', 'not (save(after) and False):');
    expect(await sweep({}, failingProbe)).toMatchObject({ ok: true, capped: false, cursorUnsaved: true });
  });

  it('a complete pass with a usable record reports nothing about it', async () => {
    job(ref(1), 1);
    expect(await sweep()).not.toHaveProperty('cursorUnsaved');
  });
});
