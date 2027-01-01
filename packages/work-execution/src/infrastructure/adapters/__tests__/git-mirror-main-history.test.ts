import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { GitMirrorMainHistoryAdapter } from '../GitMirrorMainHistoryAdapter.adapter.js';
import { pinnedGitFolderArgv } from '../GitClonePinning.helper.js';
import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';

const DIGEST = '0123456789ab';
const DIGEST_B = 'fedcba987654';
const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
}

async function write(dir: string, file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), content);
}


async function makeStateDir(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'main-history-'));
  roots.push(root);
  const stateDir = path.join(root, 'state');
  await fs.mkdir(path.join(stateDir, 'mirrors'), { recursive: true });
  return stateDir;
}

async function setFetchHead(mirror: string, mainSha: string, mtimeIso: string, extraLines: string[] = []): Promise<void> {
  const line = `${mainSha}\t\tbranch 'main' of https://example.invalid/repo.git`;
  const content = [line, ...extraLines].join('\n') + '\n';
  await fs.writeFile(path.join(mirror, 'FETCH_HEAD'), content);
  const mtime = new Date(mtimeIso);
  await fs.utimes(path.join(mirror, 'FETCH_HEAD'), mtime, mtime);
}

interface DayFixture {
  readonly stateDir: string;
  readonly mirror: string;
  readonly beforeDay: string;
  readonly atStart: string;
  readonly sideHead: string;
  readonly mergeInDay: string;
  readonly atEnd: string;
  readonly dayStartIso: string;
  readonly dayEndIso: string;
}

async function dayFixture(): Promise<DayFixture> {
  const stateDir = await makeStateDir();
  const root = path.dirname(stateDir);
  const work = path.join(root, 'work');
  await fs.mkdir(work);
  git(work, 'init', '-q', '-b', 'main');
  const dayStartIso = '2026-06-15T00:00:00Z';
  const dayEndIso = '2026-06-16T00:00:00Z';

  // C0: one second before the day
  await write(work, 'f.txt', 'c0\n');
  git(work, 'add', '-A');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'c0', '--date', '2026-06-14T23:59:59Z'], {
    cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_DATE: '2026-06-14T23:59:59Z', GIT_COMMITTER_DATE: '2026-06-14T23:59:59Z' },
  });
  const beforeDay = git(work, 'rev-parse', 'HEAD');

  // C1: at start (direct commit)
  await write(work, 'f.txt', 'c1\n');
  git(work, 'add', '-A');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'c1', '--date', dayStartIso], {
    cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_DATE: dayStartIso, GIT_COMMITTER_DATE: dayStartIso },
  });
  const atStart = git(work, 'rev-parse', 'HEAD');

  // side branch from C1
  git(work, 'checkout', '-q', '-b', 'side');
  await write(work, 'side.txt', 'side\n');
  git(work, 'add', '-A');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'side', '--date', '2026-06-15T06:00:00Z'], {
    cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_DATE: '2026-06-15T06:00:00Z', GIT_COMMITTER_DATE: '2026-06-15T06:00:00Z' },
  });
  const sideHead = git(work, 'rev-parse', 'HEAD');

  // merge side into main at 12:00
  git(work, 'checkout', '-q', 'main');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'merge', '-q', '--no-ff', '-m', 'merge side', 'side'], {
    cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_DATE: '2026-06-15T12:00:00Z', GIT_COMMITTER_DATE: '2026-06-15T12:00:00Z' },
  });
  const mergeInDay = git(work, 'rev-parse', 'HEAD');

  // C3: at end (out)
  await write(work, 'f.txt', 'c3\n');
  git(work, 'add', '-A');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'c3', '--date', dayEndIso], {
    cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_DATE: dayEndIso, GIT_COMMITTER_DATE: dayEndIso },
  });
  const atEnd = git(work, 'rev-parse', 'HEAD');

  const mirror = path.join(stateDir, 'mirrors', `${DIGEST}.git`);
  git(root, 'clone', '-q', '--mirror', work, mirror);
  // Ensure FETCH_HEAD is fresh (10 minutes after day end)
  await setFetchHead(mirror, atEnd, '2026-06-16T00:10:00Z');

  return { stateDir, mirror, beforeDay, atStart, sideHead, mergeInDay, atEnd, dayStartIso, dayEndIso };
}

function commitEnv(iso: string): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso };
}
function gitCommit(cwd: string, message: string, iso: string): string {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message, '--date', iso], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: commitEnv(iso),
  });
  return git(cwd, 'rev-parse', 'HEAD');
}

afterEach(async () => {
  while (roots.length > 0) {
    await fs.rm(roots.pop() as string, { recursive: true, force: true });
  }
});

const DEADLINE = (): string => new Date(Date.now() + 60_000).toISOString();
describe('GitMirrorMainHistoryAdapter', () => {
  it('reads the commits of the day with the heads they merged', async () => {
    const f = await dayFixture();
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    const result = await adapter.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso: f.dayStartIso,
      dayEndIso: f.dayEndIso,
      deadlineIso: DEADLINE(),
    });
    expect(result).toEqual({
      outcome: 'read',
      commits: [
        { sha: f.atStart, mergedHeadOid: f.atStart, committedAtIso: '2026-06-15T00:00:00.000Z' },
        { sha: f.mergeInDay, mergedHeadOid: f.sideHead, committedAtIso: '2026-06-15T12:00:00.000Z' },
      ],
    });

    await setFetchHead(f.mirror, f.atEnd, '2026-06-17T00:10:00Z');
    const nextDay = await adapter.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso: f.dayEndIso,
      dayEndIso: '2026-06-17T00:00:00Z',
      deadlineIso: DEADLINE(),
    });
    expect(nextDay).toEqual({
      outcome: 'read',
      commits: [
        { sha: f.atEnd, mergedHeadOid: f.atEnd, committedAtIso: '2026-06-16T00:00:00.000Z' },
      ],
    });
  });

  it('takes the time of a commit from the ones before it', async () => {
    const stateDir = await makeStateDir();
    const root = path.dirname(stateDir);
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    git(work, 'init', '-q', '-b', 'main');
    const dayStartIso = '2026-06-15T00:00:00Z';
    const dayEndIso = '2026-06-16T00:00:00Z';

    await write(work, 'f.txt', 'base\n');
    git(work, 'add', '-A');
    gitCommit(work, 'base', '2026-06-14T12:00:00Z');

    await write(work, 'f.txt', 'prev\n');
    git(work, 'add', '-A');
    const prev = gitCommit(work, 'prev', '2026-06-15T10:00:00Z');

    await write(work, 'f.txt', 'weird\n');
    git(work, 'add', '-A');
    const weird = gitCommit(work, 'weird', '2026-06-13T10:00:00Z'); // own date two days back

    const mirror = path.join(stateDir, 'mirrors', `${DIGEST}.git`);
    git(root, 'clone', '-q', '--mirror', work, mirror);
    await setFetchHead(mirror, weird, '2026-06-16T00:10:00Z');

    const adapter = new GitMirrorMainHistoryAdapter({ stateDir });
    const result = await adapter.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso,
      dayEndIso,
      deadlineIso: DEADLINE(),
    });
    expect(result).toEqual({
      outcome: 'read',
      commits: [
        { sha: prev, mergedHeadOid: prev, committedAtIso: '2026-06-15T10:00:00.000Z' },
        { sha: weird, mergedHeadOid: weird, committedAtIso: '2026-06-15T10:00:00.000Z' },
      ],
    });
  });

  it('answers unknown for a time after the fetch', async () => {
    const stateDir = await makeStateDir();
    const root = path.dirname(stateDir);
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    git(work, 'init', '-q', '-b', 'main');
    const dayStartIso = '2026-06-15T00:00:00Z';
    const dayEndIso = '2026-06-16T00:00:00Z';

    await write(work, 'f.txt', 'base\n');
    git(work, 'add', '-A');
    gitCommit(work, 'base', '2026-06-14T12:00:00Z');

    await write(work, 'f.txt', 'noon\n');
    git(work, 'add', '-A');
    const noon = gitCommit(work, 'noon', '2026-06-15T12:00:00Z');

    await write(work, 'f.txt', 'future\n');
    git(work, 'add', '-A');
    const future = gitCommit(work, 'future', '2026-06-16T01:00:00Z'); // later than fetch

    const mirror = path.join(stateDir, 'mirrors', `${DIGEST}.git`);
    git(root, 'clone', '-q', '--mirror', work, mirror);
    // fetch mtime is fresh for day end but before the future-dated commit
    await setFetchHead(mirror, future, '2026-06-16T00:10:00Z');

    const adapter = new GitMirrorMainHistoryAdapter({ stateDir });
    const stale = await adapter.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso,
      dayEndIso,
      deadlineIso: DEADLINE(),
    });
    expect(stale).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });

    // control: fetch at that later time
    await setFetchHead(mirror, future, '2026-06-16T01:00:00Z');
    const read = await adapter.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso,
      dayEndIso,
      deadlineIso: DEADLINE(),
    });
    expect(read).toEqual({
      outcome: 'read',
      commits: [
        { sha: noon, mergedHeadOid: noon, committedAtIso: '2026-06-15T12:00:00.000Z' },
      ],
    });
  });

  it('does not read a folder that is a link, no bare repository or cut short', async () => {
    const f = await dayFixture();
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    const base = { dayStartIso: f.dayStartIso, dayEndIso: f.dayEndIso, deadlineIso: DEADLINE() };

    // first read
    const first = await adapter.readMainCommits({ repositoryDigests: [DIGEST], ...base });
    expect(first.outcome).toBe('read');

    // a link to the same mirror, with a second digest in the list
    const linkPath = path.join(f.stateDir, 'mirrors', `${DIGEST_B}.git`);
    await fs.symlink(f.mirror, linkPath);
    const linked = await adapter.readMainCommits({ repositoryDigests: [DIGEST_B, DIGEST], ...base });
    expect(linked).toEqual({ outcome: 'unknown', reason: 'git-unread' });

    // an empty folder
    const emptyDigest = 'aaaaaaaaaaaa';
    await fs.mkdir(path.join(f.stateDir, 'mirrors', `${emptyDigest}.git`), { recursive: true });
    const empty = await adapter.readMainCommits({ repositoryDigests: [emptyDigest], ...base });
    expect(empty).toEqual({ outcome: 'unknown', reason: 'git-unread' });

    // a real shallow clone (--depth=1 over file://) of two commits of the day
    const shallowDigest = 'bbbbbbbbbbbb';
    const root = path.dirname(f.stateDir);
    const work = path.join(root, 'work-shallow');
    await fs.mkdir(work);
    git(work, 'init', '-q', '-b', 'main');
    await write(work, 'f.txt', 'one\n');
    git(work, 'add', '-A');
    gitCommit(work, 'one', '2026-06-15T10:00:00Z');
    await write(work, 'f.txt', 'two\n');
    git(work, 'add', '-A');
    const tip = gitCommit(work, 'two', '2026-06-15T11:00:00Z');
    const shallowMirror = path.join(f.stateDir, 'mirrors', `${shallowDigest}.git`);
    // shallow clone over file://
    execFileSync('git', ['clone', '-q', '--depth=1', '--no-local', `file://${work}`, shallowMirror], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    // make it bare-like? --depth=1 clone is not bare. But the brief says "a real shallow clone..." 
    // Step 4 checks: "A link, a file, a folder that is not bare, and a shallow one: `git-unread`"
    // So a shallow non-bare clone would fail on "not bare" check. But brief says "shallow one" too.
    // Also "a real shallow clone (--depth=1 over file://) of two commits of the day" - maybe make it bare? 
    // git clone --mirror --depth=1 is sometimes problematic; but --bare --depth=1 may work.
    // Let's make a bare shallow mirror.
    await fs.rm(shallowMirror, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--bare', '--depth=1', '--no-local', `file://${work}`, shallowMirror], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    await setFetchHead(shallowMirror, tip, '2026-06-16T00:10:00Z');
    const shallow = await adapter.readMainCommits({ repositoryDigests: [shallowDigest], ...base });
    expect(shallow).toEqual({ outcome: 'unknown', reason: 'git-unread' });
  });

  it('bounds the output of every call and asks for at most 2000 commits', async () => {
    const f = await dayFixture();
    const mirrorReal = await fs.realpath(f.mirror);
    const calls: Array<{ argv: readonly string[]; options: { maxBufferBytes?: number; timeoutMs?: number; cwd?: string } | undefined }> = [];
    const realExec = (await import('../LocalExecutor.adapter.js')).LocalExecutor;
    const inner = new realExec();
    const executor: CommandExecutorPort = {
      async run(argv, options) {
        calls.push({ argv: [...argv], options: options ? { ...options } : undefined });
        return inner.run(argv, options);
      },
    };
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir, executor });
    const result = await adapter.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso: f.dayStartIso,
      dayEndIso: f.dayEndIso,
      deadlineIso: DEADLINE(),
    });
    expect(result.outcome).toBe('read');
    expect(calls.length > 0).toBe(true);
    for (const call of calls) {
      expect(call.options?.maxBufferBytes).toBe(32 * 1024 * 1024);
      const prefix = pinnedGitFolderArgv(mirrorReal, []);
      expect(call.argv.slice(0, prefix.length)).toEqual(prefix);
    }
    const revListCall = calls.find((c) => c.argv.includes('rev-list'));
    expect(revListCall).toBeDefined();
    expect(revListCall?.argv).toContain('--max-count=2000');
    expect(revListCall?.argv).toContain('--first-parent');
    expect(revListCall?.argv).toContain('--parents');
    expect(revListCall?.argv).toContain('--timestamp');
  });

  it('uses the first repository name that has a mirror', async () => {
    const f = await dayFixture();
    // create a second mirror with different commits
    const root = path.dirname(f.stateDir);
    const work2 = path.join(root, 'work2');
    await fs.mkdir(work2);
    git(work2, 'init', '-q', '-b', 'main');
    await write(work2, 'other.txt', 'other\n');
    git(work2, 'add', '-A');
    const other = gitCommit(work2, 'other', '2026-06-15T08:00:00Z');
    const mirrorB = path.join(f.stateDir, 'mirrors', `${DIGEST_B}.git`);
    git(root, 'clone', '-q', '--mirror', work2, mirrorB);
    await setFetchHead(mirrorB, other, '2026-06-16T00:10:00Z');

    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    const base = { dayStartIso: f.dayStartIso, dayEndIso: f.dayEndIso, deadlineIso: DEADLINE() };

    // only the second digest has one: read
    const onlySecond = await adapter.readMainCommits({ repositoryDigests: ['cccccccccccc', DIGEST], ...base });
    expect(onlySecond.outcome).toBe('read');
    if (onlySecond.outcome === 'read') {
      expect(onlySecond.commits.map((c) => c.sha)).toEqual([f.atStart, f.mergeInDay]);
    }

    // both have one with different commits: those of the first
    const both = await adapter.readMainCommits({ repositoryDigests: [DIGEST, DIGEST_B], ...base });
    expect(both.outcome).toBe('read');
    if (both.outcome === 'read') {
      expect(both.commits.map((c) => c.sha)).toEqual([f.atStart, f.mergeInDay]);
    }

    // none: no-mirror
    const none = await adapter.readMainCommits({ repositoryDigests: ['dddddddddddd', 'eeeeeeeeeeee'], ...base });
    expect(none).toEqual({ outcome: 'unknown', reason: 'no-mirror' });
  });

  it('answers unknown until the mirror was fetched after the day', async () => {
    const f = await dayFixture();
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    const req = { repositoryDigests: [DIGEST], dayStartIso: f.dayStartIso, dayEndIso: f.dayEndIso, deadlineIso: DEADLINE() };

    await setFetchHead(f.mirror, f.atEnd, '2026-06-16T00:09:59Z');
    const tooSoon = await adapter.readMainCommits(req);
    expect(tooSoon).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });

    await setFetchHead(f.mirror, f.atEnd, '2026-06-16T00:10:00Z');
    const ok = await adapter.readMainCommits(req);
    expect(ok.outcome).toBe('read');
  });

  it('answers unknown for a fetch that did not finish', async () => {
    const f = await dayFixture();
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    const req = { repositoryDigests: [DIGEST], dayStartIso: f.dayStartIso, dayEndIso: f.dayEndIso, deadlineIso: DEADLINE() };
    const fresh = '2026-06-16T00:10:00Z';

    // empty
    await fs.writeFile(path.join(f.mirror, 'FETCH_HEAD'), '');
    await fs.utimes(path.join(f.mirror, 'FETCH_HEAD'), new Date(fresh), new Date(fresh));
    expect(await adapter.readMainCommits(req)).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });

    // missing
    await fs.rm(path.join(f.mirror, 'FETCH_HEAD'));
    expect(await adapter.readMainCommits(req)).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });

    // without a line for `main`
    await fs.writeFile(path.join(f.mirror, 'FETCH_HEAD'), `${f.atEnd}\t\tbranch 'other' of https://example.invalid/repo.git\n`);
    await fs.utimes(path.join(f.mirror, 'FETCH_HEAD'), new Date(fresh), new Date(fresh));
    expect(await adapter.readMainCommits(req)).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });

    // with two
    const mainLine = `${f.atEnd}\t\tbranch 'main' of https://example.invalid/repo.git`;
    await fs.writeFile(path.join(f.mirror, 'FETCH_HEAD'), `${mainLine}\n${mainLine}\n`);
    await fs.utimes(path.join(f.mirror, 'FETCH_HEAD'), new Date(fresh), new Date(fresh));
    expect(await adapter.readMainCommits(req)).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });

    // with another sha
    await fs.writeFile(path.join(f.mirror, 'FETCH_HEAD'), `${f.beforeDay}\t\tbranch 'main' of https://example.invalid/repo.git\n`);
    await fs.utimes(path.join(f.mirror, 'FETCH_HEAD'), new Date(fresh), new Date(fresh));
    expect(await adapter.readMainCommits(req)).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });

    // control: a line of a second branch beside that of `main`
    await fs.writeFile(path.join(f.mirror, 'FETCH_HEAD'), `${mainLine}\n${f.beforeDay}\t\tbranch 'other' of https://example.invalid/repo.git\n`);
    await fs.utimes(path.join(f.mirror, 'FETCH_HEAD'), new Date(fresh), new Date(fresh));
    const ok = await adapter.readMainCommits(req);
    expect(ok.outcome).toBe('read');
  });

  it('answers unknown when main moves during the read', async () => {
    const f = await dayFixture();
    const realExec = (await import('../LocalExecutor.adapter.js')).LocalExecutor;
    const inner = new realExec();
    let revParseMainCount = 0;
    const executor: CommandExecutorPort = {
      async run(argv, options) {
        const args = [...argv];
        const isRevParseMain = args.includes('rev-parse') && args.includes('refs/heads/main');
        if (isRevParseMain) {
          revParseMainCount += 1;
          if (revParseMainCount === 2) {
            // simulate main moving: return a different sha
            return { exitCode: 0, signal: null, stdout: f.beforeDay + '\n', stderr: '' };
          }
        }
        return inner.run(argv, options);
      },
    };
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir, executor });
    const result = await adapter.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso: f.dayStartIso,
      dayEndIso: f.dayEndIso,
      deadlineIso: DEADLINE(),
    });
    expect(result).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });
    expect(revParseMainCount).toBe(2);
  });

  it('answers unknown when git fails or has no time left', async () => {
    const f = await dayFixture();
    const req = { repositoryDigests: [DIGEST], dayStartIso: f.dayStartIso, dayEndIso: f.dayEndIso };

    // git fails
    const failing: CommandExecutorPort = {
      async run() {
        return { exitCode: 128, signal: null, stdout: '', stderr: 'fatal' };
      },
    };
    const adapterFail = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir, executor: failing });
    expect(await adapterFail.readMainCommits({ ...req, deadlineIso: DEADLINE() })).toEqual({ outcome: 'unknown', reason: 'git-unread' });

    // has no time left
    const adapterReal = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    expect(await adapterReal.readMainCommits({ ...req, deadlineIso: new Date(Date.now() - 1000).toISOString() })).toEqual({ outcome: 'unknown', reason: 'git-unread' });
  });

  it('answers unknown when the history does not reach back before the day', async () => {
    const stateDir = await makeStateDir();
    const root = path.dirname(stateDir);
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    git(work, 'init', '-q', '-b', 'main');
    // two commits both in the day, but we need the oldest to NOT reach before day start and NOT be a root?
    // "The list must hold a commit from before `dayStartIso`, or end at a commit without a parent; else `history-incomplete`."
    // Control: "a whole history whose first commit lies in the day is `read`" - root commit in day => ends at commit without parent => read.
    // So for the failure case: oldest commit in list is in day but HAS a parent (meaning history was cut / didn't reach root) - we can simulate with a shallow-ish scenario or by constructing so that first commit is after day start and has parent.
    await write(work, 'f.txt', 'base\n');
    git(work, 'add', '-A');
    gitCommit(work, 'base', '2026-06-14T12:00:00Z'); // before day (root)
    await write(work, 'f.txt', 'in-day\n');
    git(work, 'add', '-A');
    const inDay = gitCommit(work, 'in-day', '2026-06-15T10:00:00Z');
    const mirror = path.join(stateDir, 'mirrors', `${DIGEST}.git`);
    git(root, 'clone', '-q', '--mirror', work, mirror);
    await setFetchHead(mirror, inDay, '2026-06-16T00:10:00Z');

    // Failure: commits exist before the oldest returned but we didn't see a commit before dayStartIso and oldest has a parent.
    // Easiest: use a stand-in executor to return a history that doesn't reach back and doesn't end at root.

    // control: whole history whose first commit lies in the day is read
    const stateDir2 = await makeStateDir();
    const root2 = path.dirname(stateDir2);
    const work2 = path.join(root2, 'work2');
    await fs.mkdir(work2);
    git(work2, 'init', '-q', '-b', 'main');
    await write(work2, 'f.txt', 'only\n');
    git(work2, 'add', '-A');
    const only = gitCommit(work2, 'only', '2026-06-15T10:00:00Z');
    const mirror2 = path.join(stateDir2, 'mirrors', `${DIGEST}.git`);
    git(root2, 'clone', '-q', '--mirror', work2, mirror2);
    await setFetchHead(mirror2, only, '2026-06-16T00:10:00Z');
    const adapter2 = new GitMirrorMainHistoryAdapter({ stateDir: stateDir2 });
    const control = await adapter2.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso: '2026-06-15T00:00:00Z',
      dayEndIso: '2026-06-16T00:00:00Z',
      deadlineIso: DEADLINE(),
    });
    expect(control).toEqual({
      outcome: 'read',
      commits: [{ sha: only, mergedHeadOid: only, committedAtIso: '2026-06-15T10:00:00.000Z' }],
    });

    // failure case via stand-in: history doesn't reach back before day and oldest has a parent
    const realExec = (await import('../LocalExecutor.adapter.js')).LocalExecutor;
    const inner = new realExec();
    const executor: CommandExecutorPort = {
      async run(argv, options) {
        const args = [...argv];
        if (args.includes('rev-list')) {
          // return one commit in the day that has a parent (so not root) and no earlier commit before day start
          const fake = `1781517600 ${inDay} ${'1'.repeat(40)}\n`; // 2026-06-15T10:00:00Z, has parent
          return { exitCode: 0, signal: null, stdout: fake, stderr: '' };
        }
        return inner.run(argv, options);
      },
    };
    const adapterFake = new GitMirrorMainHistoryAdapter({ stateDir, executor });
    const incomplete = await adapterFake.readMainCommits({
      repositoryDigests: [DIGEST],
      dayStartIso: '2026-06-15T00:00:00Z',
      dayEndIso: '2026-06-16T00:00:00Z',
      deadlineIso: DEADLINE(),
    });
    expect(incomplete).toEqual({ outcome: 'unknown', reason: 'history-incomplete' });
  });

  it('reads the files of a commit and null for a missing one', async () => {
    const stateDir = await makeStateDir();
    const root = path.dirname(stateDir);
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    git(work, 'init', '-q', '-b', 'main');

    await write(work, 'file.txt', 'old\n');
    git(work, 'add', '-A');
    const older = gitCommit(work, 'older', '2026-06-15T09:00:00Z');

    await write(work, 'file.txt', 'new\n');
    await write(work, 'newline.txt', 'hello\n');
    await write(work, 'nonewline.txt', 'hello');
    await write(work, 'multi.txt', 'caf\u00e9\n'); // multibyte
    await write(work, 'after.txt', 'after\n');
    await write(work, 'empty.txt', '');
    await write(work, 'constructor', 'ctor\n');
    await write(work, '__proto__', 'proto\n');
    git(work, 'add', '-A');
    const tip = gitCommit(work, 'tip', '2026-06-15T10:00:00Z');

    const mirror = path.join(stateDir, 'mirrors', `${DIGEST}.git`);
    git(root, 'clone', '-q', '--mirror', work, mirror);
    await setFetchHead(mirror, tip, '2026-06-16T00:10:00Z');

    const adapter = new GitMirrorMainHistoryAdapter({ stateDir });
    const result = await adapter.readFilesAt({
      repositoryDigests: [DIGEST],
      commit: tip,
      paths: ['newline.txt', 'nonewline.txt', 'multi.txt', 'after.txt', 'missing.txt', 'empty.txt', 'constructor', '__proto__'],
      deadlineIso: DEADLINE(),
    });
    expect(result).toEqual({
      outcome: 'read',
      files: new Map<string, string | null>([
        ['newline.txt', 'hello\n'],
        ['nonewline.txt', 'hello'],
        ['multi.txt', 'caf\u00e9\n'],
        ['after.txt', 'after\n'],
        ['missing.txt', null],
        ['empty.txt', ''],
        ['constructor', 'ctor\n'],
        ['__proto__', 'proto\n'],
      ]),
    });

    // older commit gives the older text
    const olderResult = await adapter.readFilesAt({
      repositoryDigests: [DIGEST],
      commit: older,
      paths: ['file.txt'],
      deadlineIso: DEADLINE(),
    });
    expect(olderResult).toEqual({
      outcome: 'read',
      files: new Map<string, string | null>([['file.txt', 'old\n']]),
    });
  });

  it('tells a missing commit from a missing file', async () => {
    const f = await dayFixture();
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    const missingCommit = await adapter.readFilesAt({
      repositoryDigests: [DIGEST],
      commit: '0000000000000000000000000000000000000000',
      paths: ['f.txt'],
      deadlineIso: DEADLINE(),
    });
    expect(missingCommit).toEqual({ outcome: 'unknown', reason: 'commit-missing' });

    const missingFile = await adapter.readFilesAt({
      repositoryDigests: [DIGEST],
      commit: f.atEnd,
      paths: ['nope.txt'],
      deadlineIso: DEADLINE(),
    });
    expect(missingFile).toEqual({
      outcome: 'read',
      files: new Map<string, string | null>([['nope.txt', null]]),
    });
  });

  it('refuses a folder in place of a file', async () => {
    const stateDir = await makeStateDir();
    const root = path.dirname(stateDir);
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    git(work, 'init', '-q', '-b', 'main');
    await write(work, 'adir/file.txt', 'inside\n');
    git(work, 'add', '-A');
    const tip = gitCommit(work, 'tip', '2026-06-15T10:00:00Z');
    const mirror = path.join(stateDir, 'mirrors', `${DIGEST}.git`);
    git(root, 'clone', '-q', '--mirror', work, mirror);
    await setFetchHead(mirror, tip, '2026-06-16T00:10:00Z');

    const adapter = new GitMirrorMainHistoryAdapter({ stateDir });
    const result = await adapter.readFilesAt({
      repositoryDigests: [DIGEST],
      commit: tip,
      paths: ['adir'],
      deadlineIso: DEADLINE(),
    });
    expect(result).toEqual({ outcome: 'unknown', reason: 'git-unread' });
  });

  it('refuses a request of a wrong form before any call', async () => {
    let calls = 0;
    const executor: CommandExecutorPort = {
      async run() {
        calls += 1;
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const adapter = new GitMirrorMainHistoryAdapter({ stateDir: '/tmp/nope', executor });
    const goodDay = { dayStartIso: '2026-06-15T00:00:00Z', dayEndIso: '2026-06-16T00:00:00Z', deadlineIso: DEADLINE() };
    const goodFiles = { commit: 'a'.repeat(40), deadlineIso: DEADLINE() };

    const badCommits = [
      { repositoryDigests: [], ...goodDay },
      { repositoryDigests: [DIGEST, DIGEST, DIGEST, DIGEST, DIGEST], ...goodDay },
      { repositoryDigests: ['not-a-digest'], ...goodDay },
      { repositoryDigests: [DIGEST], dayStartIso: 'nope', dayEndIso: goodDay.dayEndIso, deadlineIso: goodDay.deadlineIso },
      { repositoryDigests: [DIGEST], dayStartIso: goodDay.dayStartIso, dayEndIso: 'nope', deadlineIso: goodDay.deadlineIso },
      { repositoryDigests: [DIGEST], dayStartIso: goodDay.dayEndIso, dayEndIso: goodDay.dayStartIso, deadlineIso: goodDay.deadlineIso },
      { repositoryDigests: [DIGEST], dayStartIso: goodDay.dayStartIso, dayEndIso: goodDay.dayStartIso, deadlineIso: goodDay.deadlineIso },
      { repositoryDigests: [DIGEST], dayStartIso: goodDay.dayStartIso, dayEndIso: '2026-06-16T00:00:01Z', deadlineIso: goodDay.deadlineIso },
      { repositoryDigests: [DIGEST], ...goodDay, deadlineIso: 'nope' },
    ];
    for (const req of badCommits) {
      const result = await adapter.readMainCommits(req as never);
      expect(result).toEqual({ outcome: 'unknown', reason: 'bad-request' });
    }

    const badFiles = [
      { repositoryDigests: [], ...goodFiles, paths: ['a.txt'] },
      { repositoryDigests: ['bad'], ...goodFiles, paths: ['a.txt'] },
      { repositoryDigests: [DIGEST], commit: 'bad', deadlineIso: DEADLINE(), paths: ['a.txt'] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: { 0: 'a.txt', length: 1 } as unknown as string[] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: [] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: Array.from({ length: 201 }, (_, i) => `f${i}.txt`) },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: [''] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: ['/abs.txt'] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: ['../x.txt'] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: ['a\\b.txt'] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: ['a\nb.txt'] },
      { repositoryDigests: [DIGEST], ...goodFiles, paths: ['a.txt', 'a.txt'] },
      { repositoryDigests: [DIGEST], commit: 'A'.repeat(40), deadlineIso: DEADLINE(), paths: ['a.txt'] },
    ];
    for (const req of badFiles) {
      const result = await adapter.readFilesAt(req as never);
      expect(result).toEqual({ outcome: 'unknown', reason: 'bad-request' });
    }

    expect(calls).toBe(0);
  });

  it('answers unknown for damaged output of git', async () => {
    const f = await dayFixture();
    const base = { repositoryDigests: [DIGEST], dayStartIso: f.dayStartIso, dayEndIso: f.dayEndIso, deadlineIso: DEADLINE() };

    const mainSha = f.atEnd;

    function makeExecutor(overrides: { revListStdout?: string; revListResult?: CommandRunResult; catFileStdout?: string; catFileResult?: CommandRunResult; revParseVerifyResult?: CommandRunResult }): CommandExecutorPort {
      return {
        async run(argv): Promise<CommandRunResult> {
          const args = [...argv];
          if (args.includes('--is-bare-repository')) {
            return { exitCode: 0, signal: null, stdout: 'true\nfalse\n', stderr: '' };
          }
          if (args.includes('rev-parse') && args.includes('refs/heads/main')) {
            return { exitCode: 0, signal: null, stdout: mainSha + '\n', stderr: '' };
          }
          if (args.includes('rev-list')) {
            if (overrides.revListResult) return overrides.revListResult;
            const stdout = overrides.revListStdout ?? `1718409600 ${f.atStart} ${f.beforeDay}\n1718452800 ${f.mergeInDay} ${f.atStart} ${f.sideHead}\n1718496000 ${f.atEnd} ${f.mergeInDay}\n1718409599 ${f.beforeDay}\n`;
            return { exitCode: 0, signal: null, stdout, stderr: '' };
          }
          if (args.includes('--verify')) {
            if (overrides.revParseVerifyResult) return overrides.revParseVerifyResult;
            return { exitCode: 0, signal: null, stdout: mainSha + '\n', stderr: '' };
          }
          if (args.includes('--batch')) {
            if (overrides.catFileResult) return overrides.catFileResult;
            const stdout = overrides.catFileStdout ?? '';
            return { exitCode: 0, signal: null, stdout, stderr: '' };
          }
          return { exitCode: 1, signal: null, stdout: '', stderr: 'unexpected' };
        },
      };
    }

    // FETCH_HEAD over 4 MiB
    const big = 'x'.repeat(4 * 1024 * 1024 + 1);
    await fs.writeFile(path.join(f.mirror, 'FETCH_HEAD'), big);
    await fs.utimes(path.join(f.mirror, 'FETCH_HEAD'), new Date('2026-06-16T00:10:00Z'), new Date('2026-06-16T00:10:00Z'));
    const adapterReal = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir });
    expect(await adapterReal.readMainCommits(base)).toEqual({ outcome: 'unknown', reason: 'mirror-stale' });
    // restore
    await setFetchHead(f.mirror, mainSha, '2026-06-16T00:10:00Z');

    // history over 2000 commits that does not reach back before the day
    const many: string[] = [];
    for (let i = 0; i < 2001; i += 1) {
      const sec = 1781481600 + i; // all in/after day start (2026-06-15T00:00:00Z)
      const sha = String(i).padStart(40, '0');
      const parent = String(i + 1).padStart(40, '0');
      many.push(`${sec} ${sha} ${parent}`);
    }
    const manyStdout = many.join('\n') + '\n';
    const adapterMany = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir, executor: makeExecutor({ revListStdout: manyStdout }) });
    expect(await adapterMany.readMainCommits(base)).toEqual({ outcome: 'unknown', reason: 'history-incomplete' });

    // file output over 32 MiB (executor error / max-buffer) -> unknown
    const adapterBuf = new GitMirrorMainHistoryAdapter({
      stateDir: f.stateDir,
      executor: makeExecutor({ catFileResult: { exitCode: null, signal: null, stdout: '', stderr: '', error: 'maxBuffer exceeded', errorCode: 'max-buffer' } }),
    });
    expect(await adapterBuf.readFilesAt({ repositoryDigests: [DIGEST], commit: f.atEnd, paths: ['f.txt'], deadlineIso: DEADLINE() })).toEqual({ outcome: 'unknown', reason: 'git-unread' });

    // Schema validation cases on rev-list output
    const badRevLists: string[] = [
      '', // empty text
      'garbage\n', // does not parse
      `1781517600\n`, // missing field in a history line
      `1781517600 null ${f.beforeDay}\n`, // word null for a sha
      `notanumber ${f.atStart} ${f.beforeDay}\n`, // wrong type (time not a number)
      `1781517600 ${f.atStart} ${f.beforeDay}`, // last line without a newline
      // line that is not the first parent of the line before it
      `1781524800 ${f.mergeInDay} ${f.atStart} ${f.sideHead}\n1781481599 ${f.beforeDay}\n`,
    ];
    for (const bad of badRevLists) {
      const adapterBad = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir, executor: makeExecutor({ revListStdout: bad }) });
      expect(await adapterBad.readMainCommits(base)).toEqual({ outcome: 'unknown', reason: 'git-unread' });
    }

    // fifth word of a history line (more than two parents) is not an error
    const octopus = `1781524800 ${f.mergeInDay} ${f.atStart} ${f.sideHead} ${'b'.repeat(40)}\n1781481600 ${f.atStart} ${f.beforeDay}\n1781481599 ${f.beforeDay}\n`;
    const adapterOctopus = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir, executor: makeExecutor({ revListStdout: octopus }) });
    const octopusResult = await adapterOctopus.readMainCommits(base);
    expect(octopusResult).toEqual({
      outcome: 'read',
      commits: [
        { sha: f.atStart, mergedHeadOid: f.atStart, committedAtIso: '2026-06-15T00:00:00.000Z' },
        { sha: f.mergeInDay, mergedHeadOid: f.mergeInDay, committedAtIso: '2026-06-15T12:00:00.000Z' },
      ],
    });

    // cat-file bad cases: unknown form header, kind tree
    const sha = 'a'.repeat(40);
    const badCatFiles: string[] = [
      `${sha} weird 5\nhello\n`, // unknown form/kind
      `${sha} tree 4\ntree\n`, // kind tree
      `short\n`, // malformed
    ];
    for (const bad of badCatFiles) {
      const adapterBad = new GitMirrorMainHistoryAdapter({ stateDir: f.stateDir, executor: makeExecutor({ catFileStdout: bad }) });
      const r = await adapterBad.readFilesAt({ repositoryDigests: [DIGEST], commit: f.atEnd, paths: ['f.txt'], deadlineIso: DEADLINE() });
      expect(r).toEqual({ outcome: 'unknown', reason: 'git-unread' });
    }
  });
});
