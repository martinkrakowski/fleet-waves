import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { judgeLock, lockHostTag, readLinuxBootId, type FileLockRefusalReason } from './file-store.js';
import { LOCK_CLEAR_REASON_TABLE } from './lock-clear.js';
import { stateCommand, STATE_HELP, type StateCliOptions } from './state.js';

const HEX = '0123456789abcdef';
const OLD_MS = 120_000;
const SOLE = ['--yes', '--sole-writer'];

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '0']);
  return child.pid;
}

describe('state lock-clear', () => {
  let dir: string;
  let outside: string;
  let lock: string;
  let out: string[];
  let err: string[];

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lock-clear-')));
    outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lock-clear-out-')));
    lock = path.join(dir, 'store.json.lock');
    out = [];
    err = [];
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  const run = (args: readonly string[], options: StateCliOptions = {}): Promise<number> =>
    stateCommand(['lock-clear', ...args], { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, {
      stateDir: dir,
      ...options,
    });
  const age = async (file: string, ms: number): Promise<void> => {
    const when = new Date(Date.now() - ms);
    await fs.utimes(file, when, when);
  };
  const exists = (file: string): Promise<boolean> => fs.lstat(file).then(() => true, () => false);
  const journal = async (file = lock): Promise<Record<string, unknown>[]> =>
    (await fs.readFile(`${file}.takeovers.jsonl`, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const legacy = (pid: number, host?: string, timeMs = Date.now() - OLD_MS): string =>
    `${pid}-${HEX}-${timeMs}${host === undefined ? '' : `-${host}`}`;
  const planted = async (file: string, bytes: string, ageMs = OLD_MS): Promise<void> => {
    await fs.writeFile(file, bytes);
    await age(file, ageMs);
  };

  describe('clears', () => {
    it.each([
      ['hostless legacy token', 'unattributed-legacy', () => legacy(deadPid()), 'lock'],
      ['empty lock', 'empty-lock', () => '', 'lock'],
      ['empty guard', 'stale-takeover-guard', () => '', 'guard'],
      ['unparseable guard', 'stale-takeover-guard', () => 'garbage', 'guard'],
      ['dead-pid guard', 'stale-takeover-guard', () => `${deadPid()}-${HEX}`, 'guard'],
    ])('%s', async (_name, reason, bytes, mode) => {
      const target = mode === 'lock' ? lock : `${lock}.takeover`;
      await planted(target, bytes());
      expect(await run([target, ...SOLE])).toBe(0);
      expect(await exists(target)).toBe(false);
      expect(out.join('')).toMatch(new RegExp(`^cleared ${reason} pid=`));
      const lines = await journal();
      expect(lines.map((line) => line['phase'])).toEqual(['intent', 'result']);
      expect(lines[0]).toMatchObject({ reason: `operator-cleared:${reason}`, target: mode });
      expect(lines[1]).toMatchObject({ outcome: 'cleared' });
      expect(await exists(`${lock}.lock-clear`)).toBe(false);
      expect(await exists(`${lock}.takeover`) && mode === 'lock').toBe(false);
      expect(JSON.stringify(lines)).not.toContain(HEX);
    });

    it('prompts when --yes is absent and honours a decline', async () => {
      await planted(lock, '');
      expect(await run([lock, '--sole-writer'], { confirm: async () => false })).toBe(1);
      expect(await exists(lock)).toBe(true);
      expect(await journal()).toEqual([]);
      expect(await run([lock, '--sole-writer'], { confirm: async () => true })).toBe(0);
      expect(await exists(lock)).toBe(false);
    });

    it('takes a journal over 64 KB and tightens its mode', async () => {
      await planted(lock, '');
      const journalPath = `${lock}.takeovers.jsonl`;
      await fs.writeFile(journalPath, `${'x'.repeat(70_000)}\n`, { mode: 0o644 });
      expect(await run([lock, ...SOLE])).toBe(0);
      expect((await journal()).length).toBe(2);
      expect((await fs.stat(journalPath)).mode & 0o777).toBe(0o600);
    });
  });

  describe('refuses with bytes unchanged and no journal', () => {
    const expectRefused = async (
      target: string,
      code: string,
      bytes: string,
      args: readonly string[] = SOLE,
      blockedBy?: string,
    ): Promise<void> => {
      err.length = 0;
      expect(await run([target, ...args])).toBe(1);
      expect(err.join('')).toBe(`refused ${code}${blockedBy === undefined ? '' : ` ${blockedBy}`}\n`);
      expect(await fs.readFile(target, 'utf8')).toBe(bytes);
      expect(await exists(`${lock}.takeovers.jsonl`)).toBe(false);
    };
    const json = (pid: number, host: string, bootId: string): string =>
      JSON.stringify({ pid, host, bootId, nonce: HEX, time: Date.now() - OLD_MS });

    it('a live pid in a hostless legacy token', async () => {
      const bytes = legacy(process.pid);
      await planted(lock, bytes);
      await expectRefused(lock, 'live-holder', bytes);
    });
    it('a live pid in a this-host JSON lock', async () => {
      const bytes = json(process.pid, lockHostTag(), (await readLinuxBootId()) ?? 'boot');
      await planted(lock, bytes);
      await expectRefused(lock, (await readLinuxBootId()) === null ? 'no-boot-identity' : 'live-holder', bytes);
    });
    it('a live pid in a guard', async () => {
      const bytes = `${process.pid}-${HEX}`;
      await planted(`${lock}.takeover`, bytes);
      await expectRefused(`${lock}.takeover`, 'live-holder', bytes);
    });
    it('young files', async () => {
      await planted(lock, '', 59_000);
      await expectRefused(lock, 'too-young', '');
      await fs.rm(lock);
      const guard = `${lock}.takeover`;
      await planted(guard, '', 59_000);
      await expectRefused(guard, 'too-young', '');
    });
    it('a future timestamp', async () => {
      const bytes = legacy(deadPid(), undefined, Date.now() + 3_600_000);
      await planted(lock, bytes);
      await expectRefused(lock, 'too-young', bytes);
    });
    it('another host', async () => {
      const a = legacy(deadPid(), 'elsewhere.example');
      await planted(lock, a);
      await expectRefused(lock, 'other-host', a);
      const b = json(deadPid(), 'elsewhere.example', 'b');
      await planted(lock, b);
      await expectRefused(lock, 'other-host', b);
    });
    it('a guard beside an other-host lock', async () => {
      const guard = `${lock}.takeover`;
      await planted(lock, legacy(deadPid(), 'elsewhere.example'));
      await planted(guard, '');
      await expectRefused(guard, 'other-host', '');
    });
    it('an attributed dead-pid lock', async () => {
      const boot = await readLinuxBootId();
      if (boot === null) return;
      const bytes = json(deadPid(), lockHostTag(), boot);
      await planted(lock, bytes);
      await expectRefused(lock, 'attributed-lock', bytes);
    });
    it('junk', async () => {
      await planted(lock, 'junk bytes');
      await expectRefused(lock, 'malformed-lock', 'junk bytes');
    });
    it('a missing assertion', async () => {
      await planted(lock, '');
      await expectRefused(lock, 'missing-assertion', '', ['--yes']);
    });
    it('a clear in progress', async () => {
      await planted(lock, '');
      await fs.writeFile(`${lock}.lock-clear`, 'x');
      await expectRefused(lock, 'clear-in-progress', '', SOLE, `${lock}.lock-clear`);
    });
    it('a guard beside a clearable lock', async () => {
      await planted(lock, '');
      await fs.writeFile(`${lock}.takeover`, 'x');
      await expectRefused(lock, 'guard-held', '', SOLE, `${lock}.takeover`);
    });
  });

  describe('path validation', () => {
    it('refuses a path outside the state dir', async () => {
      const foreign = path.join(outside, 'x.lock');
      await planted(foreign, '');
      expect(await run([foreign, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused not-in-state-dir\n');
      expect(await exists(foreign)).toBe(true);
    });
    it('refuses a directory symlink leading outside', async () => {
      await planted(path.join(outside, 'x.lock'), '');
      await fs.symlink(outside, path.join(dir, 'link'));
      expect(await run([path.join(dir, 'link', 'x.lock'), ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused not-in-state-dir\n');
      expect(await exists(path.join(outside, 'x.lock'))).toBe(true);
    });
    it('refuses a final element that is a symlink or a directory, and a bad name', async () => {
      await planted(path.join(dir, 'real'), '');
      await fs.symlink(path.join(dir, 'real'), lock);
      expect(await run([lock, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused not-a-lock\n');
      await fs.rm(lock);
      await fs.mkdir(lock);
      err.length = 0;
      expect(await run([lock, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused not-a-lock\n');
      err.length = 0;
      expect(await run([path.join(dir, 'real'), ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused not-a-lock\n');
      expect(await exists(path.join(dir, 'real'))).toBe(true);
    });
    it('refuses a symlinked or non-regular journal and leaves the link target alone', async () => {
      await planted(lock, '');
      const target = path.join(outside, 'victim');
      await fs.writeFile(target, 'keep');
      await fs.symlink(target, `${lock}.takeovers.jsonl`);
      expect(await run([lock, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused journal-unwritable\n');
      expect(await fs.readFile(target, 'utf8')).toBe('keep');
      expect(await exists(lock)).toBe(true);
    });
    it('refuses a directory in the journal place', async () => {
      await planted(lock, '');
      await fs.mkdir(`${lock}.takeovers.jsonl`);
      expect(await run([lock, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused journal-unwritable\n');
      expect(await exists(lock)).toBe(true);
    });
    it('resolves a relative path with dot-dot segments', async () => {
      await planted(lock, '');
      const relative = path.relative(process.cwd(), path.join(dir, 'sub', '..', 'store.json.lock'));
      await fs.mkdir(path.join(dir, 'sub'));
      expect(await run([relative, ...SOLE])).toBe(0);
      expect(await exists(lock)).toBe(false);
    });
  });

  describe('races', () => {
    it('keeps a lock whose bytes changed before the removal', async () => {
      await planted(lock, '');
      const code = await run([lock, ...SOLE], {
        lockClearHooks: { beforeRecheck: () => fs.writeFile(lock, 'new holder') },
      });
      expect(code).toBe(1);
      expect(err.join('')).toBe('refused changed\n');
      expect(await fs.readFile(lock, 'utf8')).toBe('new holder');
      expect((await journal()).map((line) => line['outcome'] ?? line['phase'])).toEqual(['intent', 'aborted:changed']);
      expect(await exists(`${lock}.takeover`)).toBe(false);
    });
    it('keeps a lock replaced by an identical file with a new inode', async () => {
      await planted(lock, '');
      const code = await run([lock, ...SOLE], {
        lockClearHooks: {
          beforeRecheck: async () => {
            await fs.writeFile(`${lock}.next`, '');
            await fs.rename(`${lock}.next`, lock);
          },
        },
      });
      expect(code).toBe(1);
      expect(err.join('')).toBe('refused changed\n');
      expect(await exists(lock)).toBe(true);
    });
    it('aborts as guard-held, with intent and aborted lines, when the guard appears after the checks', async () => {
      await planted(lock, '');
      const guard = `${lock}.takeover`;
      const code = await run([lock, ...SOLE], { lockClearHooks: { beforeGuard: () => fs.writeFile(guard, 'other') } });
      expect(code).toBe(1);
      expect(err.join('')).toBe(`refused guard-held ${guard}\n`);
      expect(await fs.readFile(guard, 'utf8')).toBe('other');
      expect(await exists(lock)).toBe(true);
      expect((await journal()).map((line) => line['outcome'] ?? line['phase'])).toEqual(['intent', 'aborted:guard-held']);
    });
    it('lets exactly one of two concurrent clears succeed', async () => {
      await planted(lock, '');
      const results = await Promise.all([run([lock, ...SOLE]), run([lock, ...SOLE])]);
      expect(results.filter((code) => code === 0)).toHaveLength(1);
      expect(await exists(lock)).toBe(false);
    });
  });

  describe('boot identity, unreadable and non-regular siblings', () => {
    const jsonLock = (pid: number): string =>
      JSON.stringify({ pid, host: lockHostTag(), bootId: 'some-boot', nonce: HEX, time: Date.now() - OLD_MS });
    const noBoot = { lockClearHooks: { readBootId: async (): Promise<null> => null } };
    const mkfifo = (file: string): void => {
      expect(spawnSync('mkfifo', [file]).status).toBe(0);
    };

    it.each([
      ['a dead pid', () => deadPid()],
      ['a live pid', () => process.pid],
    ])('refuses a this-host JSON lock with %s when no boot id is known', async (_name, pid) => {
      const bytes = jsonLock(pid());
      await planted(lock, bytes);
      expect(await run([lock, ...SOLE], noBoot)).toBe(1);
      expect(err.join('')).toBe('refused no-boot-identity\n');
      expect(await fs.readFile(lock, 'utf8')).toBe(bytes);
      expect(await exists(`${lock}.takeovers.jsonl`)).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)('refuses an unreadable lock with mode and bytes unchanged', async () => {
      await planted(lock, 'secret-ish');
      await fs.chmod(lock, 0o000);
      expect(await run([lock, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused unreadable-lock\n');
      expect((await fs.stat(lock)).mode & 0o777).toBe(0);
      await fs.chmod(lock, 0o600);
      expect(await fs.readFile(lock, 'utf8')).toBe('secret-ish');
      expect(await exists(`${lock}.takeovers.jsonl`)).toBe(false);
    });

    it('returns, and still clears, a guard whose sibling lock is a FIFO', async () => {
      const guard = `${lock}.takeover`;
      mkfifo(lock);
      await planted(guard, '');
      expect(await run([guard, ...SOLE])).toBe(0);
      expect(await exists(guard)).toBe(false);
    });

    it('returns when the journal is swapped for a FIFO before the recheck', async () => {
      await planted(lock, '');
      const code = await run([lock, ...SOLE], {
        lockClearHooks: {
          beforeRecheck: async () => {
            await fs.rm(`${lock}.takeovers.jsonl`);
            mkfifo(`${lock}.takeovers.jsonl`);
          },
        },
      });
      expect(code).toBe(0);
      expect(await exists(lock)).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)('refuses a 0400 journal and keeps the lock', async () => {
      await planted(lock, '');
      await fs.writeFile(`${lock}.takeovers.jsonl`, '', { mode: 0o400 });
      expect(await run([lock, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused journal-unwritable\n');
      expect(await exists(lock)).toBe(true);
    });

    it('refuses a symlinked guard beside a lock and leaves its target alone', async () => {
      await planted(lock, '');
      const victim = path.join(outside, 'victim');
      await fs.writeFile(victim, 'keep');
      await fs.symlink(victim, `${lock}.takeover`);
      expect(await run([lock, ...SOLE])).toBe(1);
      expect(err.join('')).toBe('refused not-a-lock\n');
      expect(await fs.readFile(victim, 'utf8')).toBe('keep');
      expect(await exists(lock)).toBe(true);
    });
  });

  describe('reason table and re-exports', () => {
    const ALL: readonly FileLockRefusalReason[] = [
      'live-holder',
      'other-host',
      'no-boot-identity',
      'unattributed-legacy',
      'empty-lock',
      'malformed-lock',
      'unreadable-lock',
      'stale-takeover-guard',
    ];
    it('maps every refusal reason to its exact action', () => {
      const expected: Record<FileLockRefusalReason, string> = {
        'live-holder': 'live-holder',
        'other-host': 'other-host',
        'no-boot-identity': 'no-boot-identity',
        'unattributed-legacy': 'clear',
        'empty-lock': 'clear',
        'malformed-lock': 'malformed-lock',
        'unreadable-lock': 'unreadable-lock',
        'stale-takeover-guard': 'clear',
      };
      expect(Object.keys(LOCK_CLEAR_REASON_TABLE).sort()).toEqual([...ALL].sort());
      for (const reason of ALL) {
        expect(LOCK_CLEAR_REASON_TABLE[reason], reason).toBe(expected[reason]);
      }
    });
    it('exposes the judgement the section defines', () => {
      expect(typeof judgeLock).toBe('function');
      expect(typeof lockHostTag()).toBe('string');
      const verdict = judgeLock('', 0, {
        hostTag: 'h',
        bootId: 'b',
        bootStartMs: 0,
        isPidAlive: () => true,
        onTakeover: undefined,
      });
      expect(verdict).toMatchObject({ dead: false, refusal: { reason: 'empty-lock' } });
    });
  });

  describe('dispatch', () => {
    it('exits 2 on usage errors and without a state dir', async () => {
      expect(await run([])).toBe(2);
      expect(await run(['a.lock', 'b.lock', ...SOLE])).toBe(2);
      expect(await run(['a.lock', '--nope'])).toBe(2);
      const code = await stateCommand(['lock-clear', 'a.lock'], { stdout: () => undefined, stderr: () => undefined }, {});
      expect(code).toBe(2);
    });
    it('is documented in the help text', () => {
      expect(STATE_HELP).toContain('state lock-clear');
    });
  });
});
