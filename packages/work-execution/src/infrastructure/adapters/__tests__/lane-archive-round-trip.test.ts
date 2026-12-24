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
      return local.run(argv, options);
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
  const resume = () =>
    recreateReleasedWorktree(
      { ...stores, workspace: recreate, isProxy: types.isProxy, workspaceCallTimeoutMs: 60_000 } as never,
      { runId: RUN, workOrderId: 'wo-1', attemptIds: [ATTEMPT] },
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

  it('releases a lane whose staged file became a folder, and resumes it', async () => {
    const l = await parkedLane();
    await stagedFolder(l);
    expect(await l.release(FIRST)).toMatchObject({ released: [{ runId: RUN }], refused: [] });
    expect(await l.resume()).toMatchObject({ kind: 'recreated' });
    expect(await fs.readFile(path.join(l.wt, 's/in.txt'), 'utf8')).toBe('in\n');
  });

  it('keeps a lane whose staged file became a folder that holds an ignored file', async () => {
    const l = await parkedLane();
    await stagedFolder(l);
    await l.write('s/never.log', 'never added\n');
    expect(reasonOf(await l.release(FIRST))).toBe('lane-archive-refused');
    expect(await fs.readFile(path.join(l.wt, 's/in.txt'), 'utf8')).toBe('in\n');
    expect(await fs.readFile(path.join(l.wt, 's/never.log'), 'utf8')).toBe('never added\n');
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
    // Everything after the reset stops answering, as when the process or the connection dies.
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
});
