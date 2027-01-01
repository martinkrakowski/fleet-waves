// The whole way of a parked lane, with real git in a temporary clone: archive, release, resume. Only the stores, the
// remote (a local bare repository) and the dependency install are stand-ins. What a resume finds must be what the
// archive saved, and every way a release can be cut short must end with the edits back or the removal recorded.
import { execFile } from 'node:child_process';
import { promises as fs, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify, types } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { ReleaseParkedWorktreesUseCase } from '../../../application/use-cases/ReleaseParkedWorktreesUseCase.use-case.js';
import { recreateReleasedWorktree } from '../../../application/use-cases/resume-recreate-worktree.js';
import type { ActionJournalEntryRecord } from '../../../domain/execution-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { LaneArchiveAdapter } from '../LaneArchiveAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { WorktreeRecreateAdapter } from '../WorktreeRecreateAdapter.adapter.js';

const execFileAsync = promisify(execFile);
const HOST = { kind: 'opencode' as const, remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: null, model: null, variant: null };
const RUN = 'run-01JB000000000000000000000A';
const ATTEMPT = 'attempt-1';
const BRANCH = `fleet/${RUN}`;
const PARKED_AT = '2026-12-21T00:00:00.000Z';
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

type Tamper = (argv: readonly string[]) => Promise<'fail' | void>;

async function parkedLane(maxArchiveBytes?: number, withArchive = true) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lane-round-trip-')));
  dirs.push(root);
  const git = async (cwd: string, ...args: string[]) =>
    (
      await execFileAsync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      })
    ).stdout;
  const clone = path.join(root, 'pool', 'clone');
  const worktreeRoot = path.join(root, 'pool', 'worktrees');
  const wt = path.join(worktreeRoot, 'lane');
  const origin = path.join(root, 'origin.git');
  await fs.mkdir(clone, { recursive: true });
  await fs.mkdir(worktreeRoot);
  await git(clone, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(clone, '.gitignore'), 'node_modules\n*.log\n');
  await fs.writeFile(path.join(clone, 'kept.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(clone, 'gone.txt'), 'to be deleted\n');
  await fs.writeFile(path.join(clone, 'image.bin'), Buffer.from([0, 1, 2, 3, 255]));
  await git(clone, 'add', '.');
  await git(clone, 'commit', '-qm', 'base');
  await git(root, 'init', '-q', '--bare', origin);
  await git(origin, 'config', 'receive.autogc', 'false');
  await git(clone, 'push', '-q', origin, 'main');
  await git(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await git(clone, 'worktree', 'add', '-q', '-b', BRANCH, wt);
  const write = async (name: string, content: string | Buffer) => {
    await fs.mkdir(path.dirname(path.join(wt, name)), { recursive: true });
    await fs.writeFile(path.join(wt, name), content);
  };
  await write('committed.txt', 'from a commit\n');
  await git(wt, 'add', '.');
  await git(wt, 'commit', '-qm', 'lane work');
  const head = (await git(wt, 'rev-parse', 'HEAD')).trim();

  /** Every tracked and untracked (not ignored) file with its mode and content, so two states compare whole. */
  const state = async (): Promise<Record<string, string>> => {
    const names = (await git(wt, 'ls-files', '-z', '--cached', '--others', '--exclude-standard')).split('\0').filter((name) => name !== '');
    const out: Record<string, string> = {};
    for (const name of names) {
      const full = path.join(wt, name);
      const stat = await fs.lstat(full).catch(() => null);
      out[name] =
        stat === null ? 'absent' : stat.isSymbolicLink() ? `link ${await fs.readlink(full)}` : `${(stat.mode & 0o111) !== 0 ? 'x' : '-'} ${(await fs.readFile(full)).toString('hex')}`;
    }
    return out;
  };

  const journal: ActionJournalEntryRecord[] = [];
  let tamper: Tamper = async () => undefined;
  let appendFails: (entry: ActionJournalEntryRecord) => boolean = () => false;
  const local = new LocalExecutor();
  const executor: CommandExecutorPort = {
    run: async (argv, options) => {
      if ((await tamper(argv)) === 'fail') {
        return { stdout: '', stderr: '', exitCode: null, error: 'timed out' } as never;
      }
      if (argv.includes('fleet-install')) {
        return { stdout: '', stderr: '', exitCode: 0 } as never;
      }
      // As the harness git, the adapters read no system configuration: a host may set up a filter driver there.
      return local.run(['env', 'GIT_CONFIG_NOSYSTEM=1', ...argv], options);
    },
  };
  const executorForRecordedHost = () => ({ ok: true as const, executor });
  const workspace = new WorkspaceAdapter({ executorForRecordedHost } as never);
  const archive = new LaneArchiveAdapter({ archiveRoot: path.join(root, 'archive'), executorForRecordedHost, workspace, ...(maxArchiveBytes === undefined ? {} : { maxArchiveBytes }) });
  const recreate = new WorktreeRecreateAdapter({ executorForRecordedHost });
  const executionJournal = {
    listActiveReservations: async () => [],
    listJournalEntriesForAttempt: async () => [...journal],
    appendJournalEntry: async (entry: ActionJournalEntryRecord) => {
      if (appendFails(entry)) {
        throw new Error('store');
      }
      journal.push(entry);
    },
  };
  const attempt = {
    id: ATTEMPT, workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: wt, baseCommit: head,
    state: 'ended', outcome: null, briefDigest: 'b'.repeat(64), briefPackagePath: '.lane/brief', sessionId: null, completionReceipt: null,
    artifacts: null, runner: HOST, createdAtIso: PARKED_AT, updatedAtIso: PARKED_AT,
  };
  const run = {
    version: 1, runId: RUN, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'c'.repeat(64), cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0, attemptIds: [ATTEMPT], prNumber: null, parked: { reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'gating', questionId: null },
    parkCount: 1, lease: null, revision: 1, runPolicyRevision: 'policy-1',
  };
  const stores = {
    attemptRepo: { listAttemptsByWorkOrder: async () => [attempt], findAttemptById: async () => attempt },
    workOrderRepo: { findWorkOrderById: async () => ({ id: 'wo-1', projectId: 'project-a' }) },
    profileRead: { readProjectProfile: async () => ({ projectId: 'project-a', clones: { 'lane-host': { path: clone, worktreeRoot } } }) },
    executionJournal,
  };
  const release = async (nowIso: string) =>
    new ReleaseParkedWorktreesUseCase({
      ...stores,
      runRepo: { list: async () => [run], get: async () => run },
      runJournal: { listForRun: async () => [laneRunConductEntry('01JB0000000000000000000002', RUN, 'parked', PARKED_AT)] },
      workspace,
      remote: {
        pushBranch: async () => {
          await git(clone, 'push', '-q', origin, BRANCH);
          return { outcome: 'pushed' };
        },
        readRemoteBranchHead: async () => ({ outcome: 'read', headSha: (await git(origin, 'rev-parse', BRANCH)).trim() }),
      },
      laneArchive: withArchive ? archive : null,
      savedEdits: recreate,
      isProxy: types.isProxy,
      storeCallTimeoutMs: 60_000,
    } as never).releaseParkedWorktrees({ dryRun: false, nowIso });
  const resume = (nowIso?: string) =>
    recreateReleasedWorktree(
      { ...stores, workspace: recreate, isProxy: types.isProxy, workspaceCallTimeoutMs: 60_000 } as never,
      { runId: RUN, workOrderId: 'wo-1', attemptIds: [ATTEMPT] },
      nowIso ?? new Date().toISOString(),
    );
  return {
    root, clone, wt, head, git, write, state, journal, archive, release, resume,
    exists: () => fs.lstat(wt).then(() => true, () => false),
    tamperWith: (next: Tamper) => { tamper = next; },
    failAppends: (next: typeof appendFails) => { appendFails = next; },
  };
}

type Lane = Awaited<ReturnType<typeof parkedLane>>;

async function dirty(l: Lane) {
  await l.write('kept.txt', 'one\nTWO\nthree\n');
  await fs.rm(path.join(l.wt, 'gone.txt'));
  await l.write('new dir/ünïcode name.txt', 'untracked\n');
  await l.write('image.bin', Buffer.from([9, 8, 7, 0, 255, 254]));
  await l.write('new.bin', Buffer.from([0, 255, 0, 1]));
  await l.write('empty', '');
  await l.write('run.sh', '#!/bin/sh\n');
  await fs.chmod(path.join(l.wt, 'run.sh'), 0o755);
  await fs.symlink('kept.txt', path.join(l.wt, 'link'));
  await l.write('staged.txt', 'added, not committed\n');
  await l.git(l.wt, 'add', 'staged.txt');
}

const FIRST = '2026-12-21T03:00:00.000Z';
const SECOND = '2026-12-21T04:00:00.000Z';
const reasonOf = (result: unknown) => (result as { refused: { reason: string }[] }).refused[0]?.reason;
/** One git subcommand of a pinned argv, for example `worktree remove`. */
const runs = (argv: readonly string[], ...words: string[]) => argv.includes('git') && words.every((word) => argv.includes(word));

// Real git, dozens of processes a case: the default five seconds are too short on a busy host.
describe('a parked lane, archived, released and resumed', { timeout: 30_000 }, () => {
  it('a resume finds every edited, deleted, new, binary, executable and linked file as it was, and the archive names that state', async () => {
    const l = await parkedLane();
    await dirty(l);
    const before = await l.state();
    expect(await l.release(FIRST)).toMatchObject({ outcome: 'completed', released: [{ runId: RUN }], refused: [] });
    expect(await l.exists()).toBe(false);
    expect(await l.resume()).toMatchObject({ kind: 'recreated' });
    expect(await l.state()).toEqual(before);
    expect((await l.git(l.wt, 'rev-parse', 'HEAD')).trim()).toBe(l.head);
    expect((await l.git(l.wt, 'symbolic-ref', 'HEAD')).trim()).toBe(`refs/heads/${BRANCH}`);
    // The archive on its own names the same tree, and is measured.
    await l.git(l.wt, 'add', '-A');
    const tree = (await l.git(l.wt, 'write-tree')).trim();
    expect(await fs.readdir(path.join(l.root, 'archive', RUN))).toEqual([
      expect.stringMatching(new RegExp(`^${l.head.slice(0, 12)}-${tree.slice(0, 12)}-[0-9a-f]{12}$`)),
    ]);
    const usage = await l.archive.laneArchiveUsage(HOST);
    expect(usage).toMatchObject({ outcome: 'measured', archives: 1 });
    expect((usage as { bytes: number }).bytes).toBeGreaterThan(100);
    // A second release and resume of the same run works from the new facts.
    expect(await l.release(SECOND)).toMatchObject({ released: [{ runId: RUN }], refused: [] });
    expect(await l.resume()).toMatchObject({ kind: 'recreated' });
    expect(Object.keys(await l.state()).sort()).toEqual(Object.keys(before).sort());
  });

  it('a clean lane is released and resumed from HEAD alone', async () => {
    const l = await parkedLane();
    expect(await l.release(FIRST)).toMatchObject({ released: [{ patchPath: null }] });
    expect(await l.resume()).toMatchObject({ kind: 'recreated' });
    expect((await l.git(l.wt, 'status', '--porcelain')).trim()).toBe('');
  });

  const FORCED = `- ${Buffer.from('on purpose\n').toString('hex')}`;
  const force = async (l: Lane) => {
    await l.write('forced.log', 'on purpose\n');
    await l.git(l.wt, 'add', '-f', 'forced.log');
  };

  it.each([
    ['with a lane archive', true],
    ['without a lane archive', false],
  ])('brings back an ignored file added by force after a release and a resume, %s', async (_label, withArchive) => {
    const l = await parkedLane(undefined, withArchive);
    // Without an archive, new files that are not staged keep the worktree, so only staged and tracked edits are made.
    await l.write('kept.txt', 'one\nTWO\nthree\n');
    await force(l);
    const before = await l.state();
    for (const at of [FIRST, SECOND]) {
      expect(await l.release(at)).toMatchObject({ released: [{ runId: RUN }], refused: [] });
      expect(await l.exists()).toBe(false);
      expect(await l.resume()).toMatchObject({ kind: 'recreated' });
      expect(await l.state()).toEqual(before);
    }
    await l.git(l.wt, 'add', '-A');
    await l.git(l.wt, 'commit', '-qm', 'after the resume');
    expect(await l.git(l.wt, 'show', 'HEAD:forced.log')).toBe('on purpose\n');
  });

  const stagedFolder = async (l: Lane) => {
    await l.write('s', 'staged\n');
    await l.git(l.wt, 'add', 's');
    await fs.rm(path.join(l.wt, 's'));
    await l.write('s/in.txt', 'in\n');
  };

  const THIRD = '2026-12-21T05:00:00.000Z';
  const patchesOf = async (l: Lane) => (await fs.readdir(path.dirname(l.wt))).filter((name) => name.endsWith('.park.patch'));
  /** Every file below the worktree with its content, ignored ones included. */
  const onDisk = async (l: Lane) => {
    const out: Record<string, string> = {};
    for (const entry of await fs.readdir(l.wt, { recursive: true, withFileTypes: true })) {
      const full = path.join(entry.parentPath, entry.name);
      if (entry.isFile() && entry.name !== '.git') out[path.relative(l.wt, full)] = (await fs.readFile(full)).toString('hex');
    }
    return out;
  };
  /** Three sweeps answer `patch-failed`, with no file changed, no patch written and no journal entry. */
  const keptThreeTimes = async (l: Lane) => {
    const before = await onDisk(l);
    const status = await l.git(l.wt, 'status', '--porcelain');
    const index = await l.git(l.wt, 'ls-files', '-s');
    for (const at of [FIRST, SECOND, THIRD]) {
      expect(reasonOf(await l.release(at))).toBe('patch-failed');
    }
    expect(await onDisk(l)).toEqual(before);
    expect(await l.git(l.wt, 'status', '--porcelain')).toBe(status);
    expect(await l.git(l.wt, 'ls-files', '-s')).toBe(index);
    expect(await patchesOf(l)).toEqual([]);
    expect(l.journal).toEqual([]);
  };

  it('keeps a lane whose staged file became a folder', async () => {
    const l = await parkedLane();
    await stagedFolder(l);
    await keptThreeTimes(l);
  });

  it('keeps a lane whose staged file became a folder that holds an ignored file', async () => {
    const l = await parkedLane();
    await stagedFolder(l);
    await l.write('s/never.log', 'never added\n');
    await keptThreeTimes(l);
  });

  it.each([
    ['with a lane archive', true],
    ['without a lane archive', false],
  ])('keeps a lane whose committed file became a folder, and writes no patch and no journal entry, %s', async (_label, withArchive) => {
    const l = await parkedLane(undefined, withArchive);
    await l.write('committed.txt', 'edited\n');
    await fs.rm(path.join(l.wt, 'kept.txt'));
    await l.write('kept.txt/in.log', 'never added\n');
    await keptThreeTimes(l);
  });

  const REPLACED: [string, (l: Lane) => Promise<unknown>][] = [
    ['with a repository of its own', (l) => l.git(l.wt, 'init', '-q', 'dir.log')],
    [
      'replaced by a link to a folder with the same names',
      async (l) => {
        await fs.rm(path.join(l.wt, 'dir.log'), { recursive: true });
        await fs.symlink('twin', path.join(l.wt, 'dir.log'));
      },
    ],
  ];

  describe.each([
    ['with a lane archive', true],
    ['without a lane archive', false],
  ])('a committed folder that changed, %s', (_setting, withArchive) => {
    it.each(REPLACED)('keeps a lane whose committed folder is now %s', async (_label, change) => {
      const l = await parkedLane(undefined, withArchive);
      await l.write('dir.log/kept.txt', 'kept\n');
      await l.write('twin/kept.txt', 'kept\n');
      await l.git(l.wt, 'add', '-f', 'dir.log', 'twin');
      await l.git(l.wt, 'commit', '-qm', 'folders');
      await l.write('kept.txt', 'one\nTWO\nthree\n');
      await change(l);
      await keptThreeTimes(l);
    });
  });

  const commitForced = async (l: Lane) => {
    await l.write('k.log', 'committed\n');
    await l.git(l.wt, 'add', '-f', 'k.log');
    await l.git(l.wt, 'commit', '-qm', 'ignored and committed');
  };

  it.each([
    ['an ignored file, with a lane archive', 'k.log', true],
    ['an ignored file, without a lane archive', 'k.log', false],
    ['a file, with a lane archive', 'committed.txt', true],
    ['a file, without a lane archive', 'committed.txt', false],
  ])('keeps a lane with a staged removal of a path that is still there: %s', async (_label, name, withArchive) => {
    const l = await parkedLane(undefined, withArchive);
    await commitForced(l);
    await l.write('kept.txt', 'one\nTWO\nthree\n');
    await l.git(l.wt, 'rm', '-q', '--cached', name);
    await keptThreeTimes(l);
  });

  it.each([
    ['with a lane archive', true],
    ['without a lane archive', false],
  ])('releases and resumes a lane with a staged deletion again and again, %s', async (_label, withArchive) => {
    const l = await parkedLane(undefined, withArchive);
    await commitForced(l);
    await l.git(l.wt, 'rm', '-q', 'k.log', 'committed.txt');
    for (const at of [FIRST, SECOND]) {
      // A refused removal puts the edits back first; the next sweep releases what was put back.
      l.tamperWith(async (argv) => (runs(argv, 'worktree', 'remove') ? 'fail' : undefined));
      expect(reasonOf(await l.release(at))).toBe('remove-unknown');
      l.tamperWith(async () => undefined);
      expect(reasonOf(await l.release(at))).toBe('release-put-back');
      expect(await l.release(at)).toMatchObject({ released: [{ runId: RUN }], refused: [] });
      expect(await l.resume()).toMatchObject({ kind: 'recreated' });
      expect((await l.git(l.wt, 'diff', '--cached', '--name-only', 'HEAD')).trim()).toBe('');
      expect((await l.git(l.wt, 'status', '--porcelain')).trim().split('\n').map((line) => line.trim())).toEqual(['D committed.txt', 'D k.log']);
    }
    // Two whole rounds with a refusal in each: about two thousand processes, the longest case of this file by far.
  }, 120_000);

  /** A lane with a committed file of twelve lines, its second line edited, and tracked edits of two other files. */
  async function editedLane(withArchive: boolean) {
    const l = await parkedLane(undefined, withArchive);
    const long = (changed: Record<number, string> = {}) => Array.from({ length: 12 }, (_, at) => `${changed[at] ?? `line ${String(at)}`}\n`).join('');
    await l.write('long.txt', long());
    await l.git(l.wt, 'add', 'long.txt');
    await l.git(l.wt, 'commit', '-qm', 'twelve lines');
    await l.write('long.txt', long({ 1: 'saved' }));
    await l.write('kept.txt', 'one\nTWO\nthree\n');
    await fs.rm(path.join(l.wt, 'gone.txt'));
    return { l, long };
  }

  /** Run `edit` once, after the last comparison of the patch and before the reverse patch is applied. */
  const afterLastCheck = (l: Lane, edit: () => Promise<unknown>) => {
    let asked = 0;
    l.tamperWith(async (argv) => {
      // The committed paths are read before the save and again by the reverse patch.
      if (runs(argv, 'ls-tree', '-t') && argv.at(-1) === 'HEAD' && (asked += 1) === 2) await edit();
    });
  };

  const LATE: [string, (l: Lane, long: (changed?: Record<number, string>) => string) => Promise<unknown>][] = [
    ['another line of the same file', (l, long) => l.write('long.txt', long({ 1: 'saved', 10: 'later' }))],
    ['another file', (l) => l.write('committed.txt', 'later\n')],
    ['a new file', (l) => l.write('late.txt', 'later\n')],
    ['an edit that is then staged', async (l) => { await l.write('committed.txt', 'later\n'); await l.git(l.wt, 'add', 'committed.txt'); }],
  ];

  describe.each([
    ['with a lane archive', true],
    ['without a lane archive', false],
  ])('an edit written after the last check, %s', (_setting, withArchive) => {
    it.each(LATE)('is kept beside the saved edits: %s', async (_label, later) => {
      const { l, long } = await editedLane(withArchive);
      await later(l, long);
      const expected = await onDisk(l);
      const late = await editedLane(withArchive);
      afterLastCheck(late.l, () => later(late.l, late.long));
      expect(reasonOf(await late.l.release(FIRST))).toBe('state-changed');
      expect(await onDisk(late.l)).toEqual(expected);
      expect(late.l.journal.map((entry) => entry.detail?.split(' ')[0])).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });

    it('of the same line keeps every file as it is', async () => {
      const { l, long } = await editedLane(withArchive);
      let expected: Record<string, string> = {};
      afterLastCheck(l, async () => {
        await l.write('long.txt', long({ 1: 'later' }));
        expected = await onDisk(l);
      });
      expect(reasonOf(await l.release(FIRST))).toBe('state-changed');
      expect(await onDisk(l)).toEqual(expected);
      expect(l.journal.map((entry) => entry.detail?.split(' ')[0])).toEqual(['worktree-release-intent/v1', 'worktree-release-undone/v1']);
    });
  });

  // A folder without write permission does not stop root.
  it.skipIf(process.getuid?.() === 0)('leaves the release open when the reverse patch fails part way, with the patch whole', async () => {
    const l = await parkedLane(undefined, false);
    await l.write('locked/in.txt', 'committed\n');
    await l.git(l.wt, 'add', '.');
    await l.git(l.wt, 'commit', '-qm', 'in a folder');
    await l.write('kept.txt', 'one\nTWO\nthree\n');
    await l.write('locked/in.txt', 'edited\n');
    const saved = await l.git(l.wt, 'diff', 'HEAD', '--binary');
    const locked = path.join(l.wt, 'locked');
    await fs.chmod(locked, 0o555);
    try {
      expect(reasonOf(await l.release(FIRST))).toBe('reset-failed');
      expect(reasonOf(await l.release(SECOND))).toBe('release-unfinished');
    } finally {
      await fs.chmod(locked, 0o755);
    }
    const patches = await patchesOf(l);
    expect(patches).toHaveLength(1);
    expect(await fs.readFile(path.join(path.dirname(l.wt), patches[0]!), 'utf8')).toBe(saved);
    expect(l.journal.map((entry) => entry.detail?.split(' ')[0])).toEqual(['worktree-release-intent/v1']);
  });

  it('a resume cut short before the forced files are registered is finished by the next one', async () => {
    const l = await parkedLane(undefined, false);
    await force(l);
    await l.write('kept.txt', 'one\nTWO\nthree\n');
    const before = await l.state();
    expect(await l.release(FIRST)).toMatchObject({ released: [{ runId: RUN }], refused: [] });
    expect(await l.exists()).toBe(false);
    // Registering the ignored forced file fails once, leaving the intent open and the applied edits in place.
    let dead = false;
    l.tamperWith(async (argv) => {
      dead ||= runs(argv, 'add', '-f', '-N');
      return dead ? 'fail' : undefined;
    });
    expect(await l.resume('2026-12-21T03:30:00.000Z')).toEqual({ kind: 'refused', reason: 'patch-apply-failed' });
    expect(l.journal.map((entry) => entry.detail?.split(' ')[0])).toEqual([
      'worktree-release-intent/v1',
      'worktree-released/v1',
      'worktree-recreate/v1',
    ]);
    expect(await fs.readFile(path.join(l.wt, 'forced.log'), 'utf8')).toBe('on purpose\n');

    l.tamperWith(async () => undefined);
    expect(await l.resume('2026-12-21T04:31:00.000Z')).toMatchObject({ kind: 'recreated' });
    expect(await l.state()).toEqual(before);
    expect((await l.git(l.wt, 'ls-files', '--', 'forced.log')).trim()).toBe('forced.log');
    expect(l.journal.map((entry) => entry.detail?.split(' ')[0])).toEqual([
      'worktree-release-intent/v1',
      'worktree-released/v1',
      'worktree-recreate/v1',
      'worktree-recreate-finish/v1',
      'worktree-recreate/v1',
    ]);
    expect(l.journal.filter((entry) => entry.detail?.startsWith('worktree-recreate/v1 ')).map((entry) => entry.detail)).toEqual([
      expect.stringContaining('phase=intent'),
      expect.stringContaining('phase=completed'),
    ]);
  });

  it('registers on a later sweep a forced file that was applied but not registered', async () => {
    const l = await parkedLane(undefined, false);
    await force(l);
    let dead = false;
    l.tamperWith(async (argv) => {
      dead ||= runs(argv, 'worktree', 'remove');
      return dead ? 'fail' : undefined;
    });
    expect(reasonOf(await l.release(FIRST))).toBe('remove-unknown');
    // The next sweep applies the patch and gets no answer while registering.
    l.tamperWith(async (argv) => (argv.includes('--numstat') ? 'fail' : undefined));
    expect(reasonOf(await l.release(SECOND))).toBe('release-unfinished');
    expect(await fs.readFile(path.join(l.wt, 'forced.log'), 'utf8')).toBe('on purpose\n');
    l.tamperWith(async () => undefined);
    expect(reasonOf(await l.release('2026-12-21T05:00:00.000Z'))).toBe('release-put-back');
    expect((await l.state())['forced.log']).toBe(FORCED);
  });

  it('touches nothing in a lane that is too large to archive', async () => {
    const l = await parkedLane(4096);
    await dirty(l);
    await l.write('large.bin', Buffer.alloc(8192, 7));
    const before = await l.state();
    const status = await l.git(l.wt, 'status', '--porcelain');
    for (const at of [FIRST, SECOND]) {
      expect(reasonOf(await l.release(at))).toBe('lane-archive-refused');
    }
    // The second sweep took the first one's patch again instead of using up another name.
    expect((await fs.readdir(path.dirname(l.wt))).filter((name) => name.endsWith('.park.patch'))).toHaveLength(1);
    expect(await l.state()).toEqual(before);
    expect(await l.git(l.wt, 'status', '--porcelain')).toBe(status);
    expect(l.journal).toEqual([]);
    expect(await l.resume()).toEqual({ kind: 'not-released' });
  });

  it('keeps a lane with an edit git was told to overlook, which HEAD alone would not bring back', async () => {
    const l = await parkedLane();
    await l.git(l.wt, 'update-index', '--assume-unchanged', 'kept.txt');
    await l.write('kept.txt', 'hidden edit\n');
    expect(reasonOf(await l.release(FIRST))).toBe('lane-archive-refused');
    expect(await fs.readFile(path.join(l.wt, 'kept.txt'), 'utf8')).toBe('hidden edit\n');
  });

  it('puts every edit back when the removal is refused, and the next sweep releases the lane', async () => {
    const l = await parkedLane();
    await dirty(l);
    const before = await l.state();
    // A file that appears after the edits were taken out: it is not in the patch, so it must survive and keep the folder.
    let once = true;
    l.tamperWith(async (argv) => {
      if (once && runs(argv, 'reset', '--mixed')) {
        once = false;
        await l.write('late.txt', 'written in between\n');
      }
    });
    expect(reasonOf(await l.release(FIRST))).toBe('state-changed');
    expect(await l.state()).toEqual({ ...before, 'late.txt': `- ${Buffer.from('written in between\n').toString('hex')}` });
    expect(await l.resume()).toEqual({ kind: 'not-released' });
    expect(await l.release(SECOND)).toMatchObject({ released: [{ runId: RUN }] });
  });

  it('takes nothing out when a file changed after the archive', async () => {
    const l = await parkedLane();
    await dirty(l);
    l.failAppends((entry) => {
      // The intent is the last thing written before the edits go: change a saved line right then.
      if (entry.detail?.startsWith('worktree-release-intent/') === true) {
        writeFileSync(path.join(l.wt, 'kept.txt'), 'one\nLATER\nthree\n');
      }
      return false;
    });
    const result = await l.release(FIRST);
    expect(reasonOf(result)).toBe('state-changed');
    expect(await fs.readFile(path.join(l.wt, 'kept.txt'), 'utf8')).toBe('one\nLATER\nthree\n');
    expect(await fs.readFile(path.join(l.wt, 'staged.txt'), 'utf8')).toBe('added, not committed\n');
    expect(await l.resume()).toEqual({ kind: 'not-released' });
  });

  it('cut short after the edits were taken out: no resume runs on the bare folder, and the next sweep puts them back', async () => {
    const l = await parkedLane();
    await dirty(l);
    const before = await l.state();
    // Everything after the reverse patch stops answering, as when the process or the connection dies.
    let dead = false;
    l.tamperWith(async (argv) => {
      if (dead) {
        return 'fail';
      }
      if (runs(argv, 'worktree', 'remove')) {
        dead = true;
        return 'fail';
      }
      return undefined;
    });
    expect(reasonOf(await l.release(FIRST))).toBe('remove-unknown');
    l.tamperWith(async () => undefined);
    expect((await l.git(l.wt, 'status', '--porcelain')).trim()).toBe('');
    expect(await l.resume()).toEqual({ kind: 'refused', reason: 'release-unfinished' });
    expect(reasonOf(await l.release(SECOND))).toBe('release-put-back');
    expect(await l.state()).toEqual(before);
    expect(await l.resume()).toEqual({ kind: 'not-released' });
    expect(await l.release('2026-12-21T05:00:00.000Z')).toMatchObject({ released: [{ runId: RUN }] });
  });

  it('cut short after the removal: the next sweep records it, and the resume brings the state back', async () => {
    const l = await parkedLane();
    await dirty(l);
    const before = await l.state();
    l.failAppends((entry) => entry.detail?.startsWith('worktree-released/') === true);
    expect(reasonOf(await l.release(FIRST))).toBe('journal-failed');
    l.failAppends(() => false);
    expect(await l.exists()).toBe(false);
    expect(await l.resume()).toEqual({ kind: 'refused', reason: 'release-unfinished' });
    expect(await l.release(SECOND)).toMatchObject({ released: [{ runId: RUN, releasedAtIso: FIRST }] });
    expect(await l.resume()).toMatchObject({ kind: 'recreated' });
    expect(await l.state()).toEqual(before);
  });

  it('touches nothing when the intent cannot be journalled', async () => {
    const l = await parkedLane();
    await dirty(l);
    const before = await l.state();
    l.failAppends(() => true);
    expect(reasonOf(await l.release(FIRST))).toBe('release-unrecorded');
    expect(await l.state()).toEqual(before);
  });

  /** The stand-in for a large-file driver: clean stores the content and writes its id, smudge gives the content back. */
  async function largeFileLane(withArchive: boolean) {
    const l = await parkedLane(undefined, withArchive);
    const store = path.join(l.root, 'store');
    await fs.mkdir(store);
    const script = async (name: string, body: string) => {
      const file = path.join(l.root, name);
      await fs.writeFile(file, `#!/bin/sh\nt=$(mktemp ${store}/t.XXXXXX); cat >"$t"\n${body}\nrm -f "$t"\n`, { mode: 0o755 });
      return file;
    };
    const clean = await script('clean', `if head -c 4 "$t" | grep -q '^ptr:'; then cat "$t"; else h=$(git hash-object --no-filters "$t"); cp "$t" ${store}/$h; echo ptr:$h; fi`);
    const smudge = await script('smudge', `if head -c 4 "$t" | grep -q '^ptr:'; then cat ${store}/$(cut -c5- "$t"); else cat "$t"; fi`);
    const home = path.join(l.root, 'home');
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, '.gitconfig'), `[filter "lfs"]\n\tclean = ${clean}\n\tsmudge = ${smudge}\n\trequired = true\n`);
    // The harness git reads no user configuration, so the driver is named for the commit itself.
    const filtering = ['-c', `filter.lfs.clean=${clean}`, '-c', `filter.lfs.smudge=${smudge}`];
    await l.write('.gitattributes', '*.big filter=lfs\n');
    await l.write('x.big', 'large x\n');
    await l.write('y.big', 'large y\n');
    await l.git(l.wt, ...filtering, 'add', '.gitattributes', 'x.big', 'y.big');
    await l.git(l.wt, 'commit', '-qm', 'large files');
    const pointer = (name: string) => l.git(l.wt, 'cat-file', '-p', `HEAD:${name}`);
    const before = process.env['HOME'];
    process.env['HOME'] = home;
    const restore = () => {
      process.env['HOME'] = before;
    };
    return { l, pointer, restore };
  }

  describe.each([
    ['with a lane archive', true],
    ['without a lane archive', false],
  ])('a lane of a repository with a filter driver, %s', (_setting, withArchive) => {
    it.each<[string, (l: Lane, pointer: (name: string) => Promise<string>) => Promise<unknown>]>([
      ['an edit of another file only', (l) => l.write('kept.txt', 'one\nTWO\nthree\n')],
      ['an edited filtered file', (l) => l.write('x.big', 'large x, edited\n')],
      ['a new filtered file', (l) => l.write('new.big', 'new large\n')],
      ['a filtered file replaced by the pointer of other content', async (l, pointer) => l.write('x.big', await pointer('y.big'))],
    ])('is kept with every file as it was: %s', async (_label, edit) => {
      const { l, pointer, restore } = await largeFileLane(withArchive);
      try {
        await edit(l, pointer);
        await keptThreeTimes(l);
      } finally {
        restore();
      }
    });

    it('with pointers on disk and an edit of another file is released and resumed', async () => {
      const { l, pointer, restore } = await largeFileLane(withArchive);
      try {
        await l.write('x.big', await pointer('x.big'));
        await l.write('y.big', await pointer('y.big'));
        // As after a checkout that wrote the pointers: the index describes the files as they are on disk.
        await l.git(l.wt, 'add', 'x.big', 'y.big');
        expect((await l.git(l.wt, 'status', '--porcelain')).trim()).toBe('');
        await l.write('kept.txt', 'one\nTWO\nthree\n');
        expect(await l.release(FIRST)).toMatchObject({ released: [{ runId: RUN }], refused: [] });
        expect(await l.resume()).toMatchObject({ kind: 'recreated' });
        expect(await fs.readFile(path.join(l.wt, 'kept.txt'), 'utf8')).toBe('one\nTWO\nthree\n');
        // A new checkout writes the content of each filtered file.
        expect(await fs.readFile(path.join(l.wt, 'x.big'), 'utf8')).toBe('large x\n');
        expect(await fs.readFile(path.join(l.wt, 'y.big'), 'utf8')).toBe('large y\n');
      } finally {
        restore();
      }
    });
  });

  const CRLF = '*.t text eol=crlf\n';
  /** A lane that committed `q.t` with LF lines, and the files given. */
  async function attributesLane(withArchive: boolean, committed: Record<string, string>) {
    const l = await parkedLane(undefined, withArchive);
    for (const [name, content] of Object.entries({ 'q.t': 'one\ntwo\n', 'sub/q.t': 'one\ntwo\n', ...committed })) {
      await l.write(name, content);
    }
    await l.git(l.wt, 'add', '.');
    await l.git(l.wt, 'commit', '-qm', 'attributes');
    return l;
  }
  const edit = (l: Lane, name = 'q.t') => l.write(name, 'one\nTWO\n');
  const staged = async (l: Lane, name: string, content = CRLF) => {
    await l.write(name, content);
    await l.git(l.wt, 'add', '-f', name);
  };
  const RULED = { '.gitattributes': '*.x -text\n' };
  const SELF = { '.gitattributes': '* text eol=crlf\n' };

  describe.each([
    ['with a lane archive', true],
    ['without a lane archive', false],
  ])('a changed or new attributes file, %s', (_setting, withArchive) => {
    it.each<[string, Record<string, string>, (l: Lane) => Promise<unknown>]>([
      ['added and staged', {}, async (l) => { await staged(l, '.gitattributes'); await edit(l); }],
      ['modified', RULED, async (l) => { await l.write('.gitattributes', CRLF); await edit(l); }],
      ['in a folder', {}, async (l) => { await staged(l, 'sub/.gitattributes'); await edit(l, 'sub/q.t'); }],
      ['deleted', RULED, async (l) => { await fs.rm(path.join(l.wt, '.gitattributes')); await edit(l); }],
      ['added with intent to add', {}, async (l) => { await l.write('.gitattributes', CRLF); await l.git(l.wt, 'add', '-N', '.gitattributes'); await edit(l); }],
      ['ignored and added by force', {}, async (l) => { await fs.appendFile(path.join(l.clone, '.git/info/exclude'), '.gitattributes\n'); await staged(l, '.gitattributes'); await edit(l); }],
      ['untracked beside a tracked edit', {}, async (l) => { await l.write('.gitattributes', CRLF); await edit(l); }],
      ['modified beside only a new untracked file', RULED, async (l) => { await l.write('.gitattributes', CRLF); await l.write('new.txt', 'new\n'); }],
      ['changed alone, with a rule for itself', RULED, (l) => l.write('.gitattributes', '* text eol=crlf\n')],
      ['deleted alone, where its rule was for itself', SELF, (l) => fs.rm(path.join(l.wt, '.gitattributes'))],
    ])('keeps the lane: %s', async (_label, committed, change) => {
      const l = await attributesLane(withArchive, committed);
      await change(l);
      await keptThreeTimes(l);
    });
  });

  it('releases and resumes a lane with a plain untracked file beside a tracked edit, with a lane archive', async () => {
    const l = await attributesLane(true, RULED);
    await edit(l);
    await l.write('new.txt', 'new\n');
    expect(await l.release(FIRST)).toMatchObject({ released: [{ runId: RUN }], refused: [] });
    expect(await l.resume()).toMatchObject({ kind: 'recreated' });
    expect(await fs.readFile(path.join(l.wt, 'new.txt'), 'utf8')).toBe('new\n');
    expect(await fs.readFile(path.join(l.wt, 'q.t'), 'utf8')).toBe('one\nTWO\n');
  });
});
