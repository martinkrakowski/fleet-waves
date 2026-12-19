import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  pinnedLocalGitArgv,
  pinnedRemoteGitArgv,
} from '../GitClonePinning.helper.js';
import {
  boundedReadArgv,
  createOrchestratorScratchWorktree,
  exclusiveWriteArgv,
  replaceFileArgv,
  writePrivateFile,
} from '../OrchestratorScratchWorktree.helper.js';

const CLONE_DIR = '/srv/project/repo';
const WORKTREE_ROOT = '/srv/project/worktrees';
const SEAT_ID = 'seat-a';
const PARENT_DIR = `${WORKTREE_ROOT}/orchestrator-scratch`;
const SCRATCH_DIR = `${PARENT_DIR}/${SEAT_ID}`;
const REPOSITORY = 'https://github.com/org/repo.git';
const COMMIT = 'a'.repeat(40);
const GIT_DIR = `${CLONE_DIR}/.git/worktrees/${SEAT_ID}`;
const MARKER_PATH = `${GIT_DIR}/orchestrator-scratch`;
const MARKER = `orchestrator-scratch v1 ${SEAT_ID}\n`;

interface RecordedCall {
  readonly argv: readonly string[];
  readonly input: string | undefined;
  readonly env: Readonly<Record<string, string>> | undefined;
}

type ScriptedResult = CommandRunResult | ((call: RecordedCall) => CommandRunResult | Promise<CommandRunResult>);

class FakeExecutor implements CommandExecutorPort {
  readonly calls: RecordedCall[] = [];
  private index = 0;

  constructor(private readonly script: readonly ScriptedResult[]) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const call: RecordedCall = {
      argv: [...argv],
      input: options?.input,
      env: options?.env,
    };
    this.calls.push(call);
    const response = this.script[this.index];
    this.index += 1;
    if (response === undefined) {
      throw new Error('unexpected command');
    }
    return typeof response === 'function' ? response(call) : response;
  }
}

function completed(stdout = ''): CommandRunResult {
  return { exitCode: 0, signal: null, stdout, stderr: '' };
}

function failed(exitCode = 1): CommandRunResult {
  return { exitCode, signal: null, stdout: '', stderr: '' };
}

function rootScript(): ScriptedResult[] {
  return [
    completed(),
    completed(),
    completed(`${CLONE_DIR}\n`),
    completed(`${WORKTREE_ROOT}\n`),
    completed(),
    completed(),
  ];
}

function trustedCloneScript(): ScriptedResult[] {
  return [completed(), completed(`${REPOSITORY}\0`)];
}

function freshScript(overrides: {
  readonly markerWrite?: ScriptedResult;
  readonly checkIgnore?: ScriptedResult;
  readonly remove?: ScriptedResult;
} = {}): ScriptedResult[] {
  return [
    ...rootScript(),
    ...trustedCloneScript(),
    completed(),
    completed(`${COMMIT}\n`),
    failed(),
    completed(),
    completed(`${MARKER_PATH}\n`),
    completed(`${GIT_DIR}\n`),
    overrides.markerWrite ?? completed(),
    ...(overrides.markerWrite === undefined ? [completed()] : []), // chmod 600 of the marker
    overrides.checkIgnore ?? completed(),
    ...(overrides.remove === undefined ? [] : [overrides.remove]),
  ];
}

function refreshScript(): ScriptedResult[] {
  return [
    ...rootScript(),
    ...trustedCloneScript(),
    completed(),
    completed(`${COMMIT}\n`),
    completed(),
    completed(),
    completed(`${SCRATCH_DIR}\n`),
    completed(`${CLONE_DIR}/.git\n`),
    completed(`${CLONE_DIR}/.git\n`),
    failed(),
    completed(`${MARKER_PATH}\n`),
    completed(`${GIT_DIR}\n`),
    completed(MARKER),
    completed(),
    completed(),
    completed(),
  ];
}

function ownershipProofScript(): ScriptedResult[] {
  return [
    completed(),                                // test ! -L scratchDir
    completed(`${SCRATCH_DIR}\n`),              // rev-parse --show-toplevel
    completed(`${CLONE_DIR}/.git\n`),           // rev-parse --git-common-dir (scratch)
    completed(`${CLONE_DIR}/.git\n`),           // rev-parse --git-common-dir (clone)
    failed(),                                   // symbolic-ref -q HEAD (exits 1 = detached)
    completed(`${MARKER_PATH}\n`),              // rev-parse --git-path
    completed(`${GIT_DIR}\n`),                  // rev-parse --git-dir
    completed(MARKER),                          // dd if=markerPath iflag=nofollow
  ];
}

function create(executor: CommandExecutorPort, expectedRepository: string | undefined = REPOSITORY) {
  return createOrchestratorScratchWorktree({
    cloneDir: CLONE_DIR,
    worktreeRoot: WORKTREE_ROOT,
    seatId: SEAT_ID,
    expectedRepository,
    executor,
  });
}

describe('OrchestratorScratchWorktree', () => {
  it('refuses a bad or nested scratch path before running any command', async () => {
    const invalidCases = [
      { cloneDir: 'relative/repo', worktreeRoot: WORKTREE_ROOT },
      { cloneDir: '/srv/project/repo/../repo', worktreeRoot: WORKTREE_ROOT },
      { cloneDir: CLONE_DIR, worktreeRoot: `${CLONE_DIR}/worktrees` },
      { cloneDir: CLONE_DIR, worktreeRoot: '/srv/project' },
      { cloneDir: CLONE_DIR, worktreeRoot: '/' },
      { cloneDir: '/', worktreeRoot: WORKTREE_ROOT },
    ];

    for (const invalid of invalidCases) {
      const executor = new FakeExecutor([]);
      const helper = createOrchestratorScratchWorktree({
        ...invalid,
        seatId: SEAT_ID,
        expectedRepository: REPOSITORY,
        executor,
      });
      const result = await helper.prepare();
      expect(result).toEqual({ ok: false, reason: 'invalid-path' });
      expect(executor.calls).toEqual([]);
    }
  });

  it('keeps the scratch worktree in its own subfolder, one level below the worktree root entry', () => {
    const helper = create(new FakeExecutor([]));

    expect(helper.scratchDir).toBe(`${WORKTREE_ROOT}/orchestrator-scratch/${SEAT_ID}`);
    expect(helper.scratchDir.slice(WORKTREE_ROOT.length + 1).split('/')).toEqual(['orchestrator-scratch', SEAT_ID]);
  });

  it('refuses a root whose scratch folder cannot be created or is a link, before any clone command', async () => {
    const cannotCreate = new FakeExecutor([
      completed(),
      completed(),
      completed(`${CLONE_DIR}\n`),
      completed(`${WORKTREE_ROOT}\n`),
      failed(),
    ]);
    expect(await create(cannotCreate).prepare()).toEqual({ ok: false, reason: 'invalid-path' });
    expect(cannotCreate.calls.map((call) => call.argv)).toEqual([
      ['test', '-d', WORKTREE_ROOT],
      ['test', '!', '-L', WORKTREE_ROOT],
      ['realpath', '-e', '--', CLONE_DIR],
      ['realpath', '-e', '--', WORKTREE_ROOT],
      ['mkdir', '-p', PARENT_DIR],
    ]);

    const isLink = new FakeExecutor([
      completed(),
      completed(),
      completed(`${CLONE_DIR}\n`),
      completed(`${WORKTREE_ROOT}\n`),
      completed(),
      failed(),
    ]);
    expect(await create(isLink).prepare()).toEqual({ ok: false, reason: 'invalid-path' });
    expect(isLink.calls).toHaveLength(6);
    expect(isLink.calls.some((call) => call.argv.includes('worktree'))).toBe(false);
  });

  it('refuses a clone or root path that is not its own real path before creating anything', async () => {
    const linkedClone = new FakeExecutor([completed(), completed(), completed('/elsewhere/repo\n')]);
    expect(await create(linkedClone).prepare()).toEqual({ ok: false, reason: 'invalid-path' });
    expect(linkedClone.calls.some((call) => call.argv[0] === 'mkdir')).toBe(false);

    const linkedRoot = new FakeExecutor([
      completed(),
      completed(),
      completed(`${CLONE_DIR}\n`),
      completed('/elsewhere/trees\n'),
    ]);
    expect(await create(linkedRoot).prepare()).toEqual({ ok: false, reason: 'invalid-path' });
    expect(linkedRoot.calls.some((call) => call.argv[0] === 'mkdir')).toBe(false);

    const unresolved = new FakeExecutor([completed(), completed(), failed()]);
    expect(await create(unresolved).prepare()).toEqual({ ok: false, reason: 'invalid-path' });
    expect(unresolved.calls.some((call) => call.argv[0] === 'mkdir')).toBe(false);
  });

  it('passes a clone path with spaces and shell characters as one argument and never builds a shell string', async () => {
    const odd = '/srv/project/my repo;$(touch x)';
    const executor = new FakeExecutor([
      completed(),
      completed(),
      completed(`${odd}\n`),
      completed(`${WORKTREE_ROOT}\n`),
      completed(),
      completed(),
      completed('core.hooksPath\0'),
    ]);
    const helper = createOrchestratorScratchWorktree({
      cloneDir: odd,
      worktreeRoot: WORKTREE_ROOT,
      seatId: SEAT_ID,
      expectedRepository: REPOSITORY,
      executor,
    });

    expect(await helper.prepare()).toEqual({ ok: false, reason: 'clone-untrusted' });
    expect(executor.calls[2]?.argv).toEqual(['realpath', '-e', '--', odd]);
    const git = executor.calls[6]?.argv ?? [];
    expect(git.filter((part) => part === odd)).toHaveLength(1);
    for (const call of executor.calls) {
      expect(['sh', 'bash', 'zsh', 'dash']).not.toContain(call.argv[0]);
    }
  });

  it('refuses an untrusted clone configuration before fetching', async () => {
    const executor = new FakeExecutor([
      ...rootScript(),
      completed('core.hooksPath\0'),
    ]);
    const result = await create(executor).prepare();

    expect(result).toEqual({ ok: false, reason: 'clone-untrusted' });
    expect(executor.calls.some((call) => call.argv.includes('fetch'))).toBe(false);
  });

  it('creates the scratch worktree detached at origin/main with pinned git, no force and an ownership marker', async () => {
    const executor = new FakeExecutor(freshScript());
    const helper = create(executor);

    const result = await helper.prepare();

    expect(result).toEqual({ ok: true, path: SCRATCH_DIR });
    expect(executor.calls.map((call) => call.argv)).toEqual([
      ['test', '-d', WORKTREE_ROOT],
      ['test', '!', '-L', WORKTREE_ROOT],
      ['realpath', '-e', '--', CLONE_DIR],
      ['realpath', '-e', '--', WORKTREE_ROOT],
      ['mkdir', '-p', PARENT_DIR],
      ['test', '!', '-L', PARENT_DIR],
      pinnedLocalGitArgv(CLONE_DIR, ['config', '-z', '--local', '--includes', '--name-only', '--list']),
      pinnedLocalGitArgv(CLONE_DIR, ['config', '-z', '--local', '--includes', '--get-all', 'remote.origin.url']),
      pinnedRemoteGitArgv(CLONE_DIR, 'fetch', ['origin', 'main']),
      pinnedLocalGitArgv(CLONE_DIR, ['rev-parse', '--verify', 'origin/main^{commit}']),
      ['test', '-e', SCRATCH_DIR],
      pinnedLocalGitArgv(CLONE_DIR, ['worktree', 'add', '--detach', SCRATCH_DIR, COMMIT]),
      pinnedLocalGitArgv(SCRATCH_DIR, ['rev-parse', '--git-path', 'orchestrator-scratch']),
      pinnedLocalGitArgv(SCRATCH_DIR, ['rev-parse', '--git-dir']),
      [...exclusiveWriteArgv(MARKER_PATH)],
      ['chmod', '600', '--', MARKER_PATH],
      pinnedLocalGitArgv(SCRATCH_DIR, ['check-ignore', '-q', '.lane/brief.md']),
    ]);
    const add = executor.calls[11];
    expect(add?.argv).not.toContain('--force');
    const marker = executor.calls[14];
    expect(marker?.input).toBe(MARKER);
    expect(marker?.argv).not.toContain(MARKER);
  });

  it('refreshes a marked scratch worktree and clears strays but keeps the lane directory', async () => {
    const executor = new FakeExecutor(refreshScript());

    const result = await create(executor).prepare();

    expect(result).toEqual({ ok: true, path: SCRATCH_DIR });
    const argv = executor.calls.map((call) => call.argv);
    const checkout = argv.findIndex((row) => row.includes('checkout'));
    const clean = argv.findIndex((row) => row.includes('clean'));
    const markerRead = argv.findIndex((row) => row.join(' ') === boundedReadArgv(MARKER_PATH).join(' '));
    expect(markerRead).toBeLessThan(checkout);
    expect(checkout).toBeLessThan(clean);
    expect(argv[checkout]).toEqual(pinnedLocalGitArgv(SCRATCH_DIR, ['checkout', '--detach', '--force', COMMIT]));
    expect(argv[clean]).toEqual(pinnedLocalGitArgv(SCRATCH_DIR, ['clean', '-fdx', '-e', '.lane']));
    expect(argv.some((row) => row.includes('info/exclude'))).toBe(false);
  });

  it('leaves a lane worktree at the scratch path untouched', async () => {
    const executor = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      completed(),
      completed(`${COMMIT}\n`),
      completed(),
      completed(),
      completed(`${SCRATCH_DIR}\n`),
      completed(`${CLONE_DIR}/.git\n`),
      completed(`${CLONE_DIR}/.git\n`),
      completed('refs/heads/fleet/lane\n'),
    ]);

    const result = await create(executor).prepare();

    expect(result).toEqual({ ok: false, reason: 'not-a-worktree' });
    const argv = executor.calls.map((call) => call.argv);
    expect(argv.some((row) => row.includes('checkout'))).toBe(false);
    expect(argv.some((row) => row.includes('clean'))).toBe(false);
    expect(argv.some((row) => row[0] === 'dd')).toBe(false);
    expect(argv.some((row) => row.includes('rm'))).toBe(false);
  });

  it('refuses a directory that has no ownership marker or a symbolic HEAD', async () => {
    const noMarker = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      completed(),
      completed(`${COMMIT}\n`),
      completed(),
      completed(),
      completed(`${SCRATCH_DIR}\n`),
      completed(`${CLONE_DIR}/.git\n`),
      completed(`${CLONE_DIR}/.git\n`),
      failed(),
      completed(`${MARKER_PATH}\n`),
      completed(`${GIT_DIR}\n`),
      failed(),
      failed(),
      completed(),
    ]);
    expect(await create(noMarker).prepare()).toEqual({ ok: false, reason: 'scratch-marker-missing' });

    const symbolic = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      completed(),
      completed(`${COMMIT}\n`),
      completed(),
      completed(),
      completed(`${SCRATCH_DIR}\n`),
      completed(`${CLONE_DIR}/.git\n`),
      completed(`${CLONE_DIR}/.git\n`),
      completed('refs/heads/fleet/lane\n'),
    ]);
    expect(await create(symbolic).prepare()).toEqual({ ok: false, reason: 'not-a-worktree' });
  });

  it('answers scratch-marker-missing for a worktree without its marker and writes, cleans and removes nothing', async () => {
    const executor = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      completed(),
      completed(`${COMMIT}\n`),
      completed(),
      completed(),
      completed(`${SCRATCH_DIR}\n`),
      completed(`${CLONE_DIR}/.git\n`),
      completed(`${CLONE_DIR}/.git\n`),
      failed(),
      completed(`${MARKER_PATH}\n`),
      completed(`${GIT_DIR}\n`),
      failed(),
      failed(),
      completed(),
    ]);

    expect(await create(executor).prepare()).toEqual({ ok: false, reason: 'scratch-marker-missing' });
    const last = executor.calls.length;
    expect(executor.calls.some((call) => call.argv[0] === 'dd' && call.argv[1]?.startsWith('of='))).toBe(false);
    expect(executor.calls.some((call) => ['checkout', 'clean', 'remove', '--force'].some((word) => call.argv.includes(word)))).toBe(false);
    expect(executor.calls[last - 1]?.argv).toEqual(['test', '!', '-e', MARKER_PATH]);
  });

  it('never reads or writes through a link at the marker path', async () => {
    // Existing worktree: a link at the marker path is refused before the marker is looked at.
    const existing = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      completed(),
      completed(`${COMMIT}\n`),
      completed(),
      completed(),
      completed(`${SCRATCH_DIR}\n`),
      completed(`${CLONE_DIR}/.git\n`),
      completed(`${CLONE_DIR}/.git\n`),
      failed(),
      completed(`${MARKER_PATH}\n`),
      completed(`${GIT_DIR}\n`),
      failed(),
      completed(),
    ]);
    expect(await create(existing).prepare()).toEqual({ ok: false, reason: 'not-a-worktree' });
    expect(existing.calls[existing.calls.length - 1]?.argv).toEqual(['test', '-L', MARKER_PATH]);
    expect(existing.calls.some((call) => call.argv[0] === 'dd' && call.argv[1]?.startsWith('of='))).toBe(false);

    // New worktree: a link at the marker path is never written through; only the worktree this call made is removed.
    const created = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      completed(),
      completed(`${COMMIT}\n`),
      failed(),
      completed(),
      completed(`${MARKER_PATH}\n`),
      completed(`${GIT_DIR}\n`),
      failed(),
      completed(),
    ]);
    expect(await create(created).prepare()).toEqual({ ok: false, reason: 'create-failed' });
    expect(created.calls.some((call) => call.argv.includes('--force'))).toBe(false);
    expect(created.calls[created.calls.length - 1]?.argv).toEqual(
      pinnedLocalGitArgv(CLONE_DIR, ['worktree', 'remove', SCRATCH_DIR]),
    );
  });

  it('allows no write after a later prepare fails, even though an earlier one succeeded', async () => {
    const executor = new FakeExecutor([
      ...freshScript(),
      ...rootScript(),
      ...trustedCloneScript(),
      failed(),
    ]);
    const helper = create(executor);

    expect(await helper.prepare()).toEqual({ ok: true, path: SCRATCH_DIR });
    expect(await helper.prepare()).toEqual({ ok: false, reason: 'fetch-failed' });
    const before = executor.calls.length;
    await expect(helper.writeSnapshot(SCRATCH_DIR, 'data')).rejects.toThrow('scratch-write');
    await expect(helper.writeBrief(SCRATCH_DIR, 'data')).rejects.toThrow('scratch-write');
    expect(executor.calls).toHaveLength(before);
  });

  it('holds a write that is asked for while a prepare is running until that prepare has finished', async () => {
    let release: (value: CommandRunResult) => void = () => undefined;
    const gate = new Promise<CommandRunResult>((resolve) => {
      release = resolve;
    });
    const executor = new FakeExecutor([
      ...freshScript(),
      ...rootScript(),
      ...trustedCloneScript(),
      () => gate,
    ]);
    const helper = create(executor);
    expect(await helper.prepare()).toEqual({ ok: true, path: SCRATCH_DIR });
    const before = executor.calls.length;

    const second = helper.prepare();
    const write = helper.writeSnapshot(SCRATCH_DIR, 'data');
    const settled = write.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'other'),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The second prepare is parked at its fetch; the write has run nothing.
    expect(executor.calls.slice(before).some((call) => call.argv.some((part) => part.includes('/.lane')))).toBe(false);
    release(failed());

    expect(await second).toEqual({ ok: false, reason: 'fetch-failed' });
    expect(await settled).toBe('scratch-write');
    expect(executor.calls.slice(before).some((call) => call.argv.some((part) => part.includes('/.lane')))).toBe(false);
  });

  it('writes the snapshot and the brief only inside the lane directory over stdin and refuses links and other paths', async () => {
    // Rejects a different directory before any executor call (scratch-path check comes first).
    const otherPath = new FakeExecutor([]);
    await expect(create(otherPath).writeSnapshot('/srv/project/worktrees/other', 'snapshot')).rejects.toThrow('scratch-path');
    expect(otherPath.calls).toEqual([]);

    // Rejects oversized text before any executor call.
    const oversized = new FakeExecutor([]);
    await expect(create(oversized).writeSnapshot(SCRATCH_DIR, 'x'.repeat(1_000_001))).rejects.toThrow('scratch-write');
    expect(oversized.calls).toEqual([]);

    // Rejects a symlinked .lane directory.
    const linkedLane = new FakeExecutor([
      ...freshScript(),             // prepare succeeds (includes one tee for the marker)
      ...ownershipProofScript(),    // ownership proof passes
      completed(),                  // mkdir
      completed(),                  // test -L laneDir → exit 0 → IS a link → rejected
    ]);
    const laneHelper = create(linkedLane);
    await laneHelper.prepare();
    const teeCallsBefore = linkedLane.calls.filter((call) => call.argv[0] === 'dd' && call.argv[1]?.startsWith('of=')).length;
    await expect(laneHelper.writeSnapshot(SCRATCH_DIR, 'snapshot')).rejects.toThrow('scratch-write');
    // No additional tee call was made during the write attempt.
    expect(linkedLane.calls.filter((call) => call.argv[0] === 'dd' && call.argv[1]?.startsWith('of=')).length).toBe(teeCallsBefore);

    // (A link at the target name is not checked: the rename replaces a link, see the real file system tests.)
    // Successful writes go through the executor with content on stdin, never on argv or env.
    const writer = new FakeExecutor([
      ...freshScript(),             // prepare succeeds
      // writeSnapshot:
      ...ownershipProofScript(),    // ownership proof passes
      completed(),                  // mkdir
      failed(),                     // test -L laneDir
      completed(),                  // test -d laneDir
      completed(),                  // test -O laneDir
      completed(),                  // chmod 700 laneDir
      completed(`${SCRATCH_DIR}/.lane/snapshot.md.tmp-ABCDEFGHIJ\n`), // mktemp
      completed(),                  // dd into the created file
      completed(),                  // mv -T
      // writeBrief:
      ...ownershipProofScript(),    // ownership proof passes
      completed(),                  // mkdir
      failed(),                     // test -L laneDir
      completed(),                  // test -d laneDir
      completed(),                  // test -O laneDir
      completed(),                  // chmod 700 laneDir
      completed(`${SCRATCH_DIR}/.lane/brief.md.tmp-ABCDEFGHIJ\n`), // mktemp
      completed(),                  // dd into the created file
      completed(),                  // mv -T
    ]);
    const helper = create(writer);
    await helper.prepare();
    await helper.writeSnapshot(SCRATCH_DIR, 'snapshot bytes');
    await helper.writeBrief(SCRATCH_DIR, 'brief bytes');

    const snapshotTee = writer.calls.find((call) => call.argv[0] === 'dd' && call.argv[1]?.startsWith('of=') && /\/snapshot\.md\.tmp-[A-Za-z0-9]{10}$/.test(call.argv[1] ?? ''));
    const briefTee = writer.calls.find((call) => call.argv[0] === 'dd' && call.argv[1]?.startsWith('of=') && /\/brief\.md\.tmp-[A-Za-z0-9]{10}$/.test(call.argv[1] ?? ''));
    expect(snapshotTee?.input).toBe('snapshot bytes');
    expect(briefTee?.input).toBe('brief bytes');
    expect(writer.calls.some((call) => call.argv.some((arg) => arg.includes('snapshot bytes') || arg.includes('brief bytes')))).toBe(false);
    expect(writer.calls.some((call) => Object.values(call.env ?? {}).some((value) => value.includes('snapshot bytes') || value.includes('brief bytes')))).toBe(false);
  });

  it('refuses writes when prepare has not succeeded', async () => {
    const executor = new FakeExecutor([]);
    const helper = create(executor);
    await expect(helper.writeSnapshot(SCRATCH_DIR, 'data')).rejects.toThrow('scratch-write');
    expect(executor.calls).toEqual([]);
  });

  it('refuses writes after a failed prepare', async () => {
    const executor = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      failed(), // fetch fails
    ]);
    const helper = create(executor);
    const result = await helper.prepare();
    expect(result).toEqual({ ok: false, reason: 'fetch-failed' });
    await expect(helper.writeSnapshot(SCRATCH_DIR, 'data')).rejects.toThrow('scratch-write');
    // The write attempt issues no executor calls.
    const callsBeforeWrite = executor.calls.length;
    await expect(helper.writeBrief(SCRATCH_DIR, 'data')).rejects.toThrow('scratch-write');
    expect(executor.calls.length).toBe(callsBeforeWrite);
  });

  it('proves ownership before every write', async () => {
    const executor = new FakeExecutor([
      ...freshScript(),             // prepare succeeds
      // First write: ownership proof fails on the common-dir check
      completed(),                  // test ! -L scratchDir
      completed(`${SCRATCH_DIR}\n`), // rev-parse --show-toplevel
      completed(`${CLONE_DIR}/.git\n`), // git-common-dir (scratch)
      completed('/other/.git\n'),   // git-common-dir (clone) — different → fails
    ]);
    const helper = create(executor);
    const result = await helper.prepare();
    expect(result).toEqual({ ok: true, path: SCRATCH_DIR });
    await expect(helper.writeSnapshot(SCRATCH_DIR, 'data')).rejects.toThrow('scratch-write');
    // No mkdir or tee was called.
    expect(executor.calls.some((call) => call.argv.includes('mkdir') && call.argv.some((part) => part.endsWith('/.lane')))).toBe(false);
  });

  it('runs every command through the host executor and never touches the local filesystem', async () => {
    const executor = new FakeExecutor(freshScript());
    await create(executor).prepare();

    expect(executor.calls.length).toBeGreaterThan(0);
    const source = readFileSync(
      new URL('../OrchestratorScratchWorktree.helper.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain('node:fs');
    expect(source).not.toMatch(/\bfrom ['"]fs['"]/);
  });

  it('prepare never throws and returns a fixed reason code', async () => {
    const executor = new FakeExecutor([
      () => {
        throw new Error('transport detail must not escape');
      },
    ]);

    const result = await create(executor).prepare();

    expect(result.ok).toBe(false);
    if (result.ok === false) {
      expect([
        'invalid-path',
        'clone-untrusted',
        'clone-unreadable',
        'fetch-failed',
        'create-failed',
        'refresh-failed',
        'not-a-worktree',
      ]).toContain(result.reason);
    }
  });

  it('fails a fetch without touching the scratch directory', async () => {
    const executor = new FakeExecutor([
      ...rootScript(),
      ...trustedCloneScript(),
      failed(),
    ]);

    expect(await create(executor).prepare()).toEqual({ ok: false, reason: 'fetch-failed' });
    expect(executor.calls.some((call) => call.argv.some((arg) => arg === SCRATCH_DIR))).toBe(false);
  });

  it('removes only a newly created worktree when its marker write fails', async () => {
    const executor = new FakeExecutor(freshScript({ markerWrite: failed(), remove: completed() }));

    expect(await create(executor).prepare()).toEqual({ ok: false, reason: 'create-failed' });
    const remove = executor.calls.find((call) => call.argv.includes('worktree') && call.argv.includes('remove'));
    expect(remove?.argv).toEqual(pinnedLocalGitArgv(CLONE_DIR, ['worktree', 'remove', SCRATCH_DIR]));
    expect(remove?.argv).not.toContain('--force');
  });

  it('fails a missing ignore rule without writing git excludes', async () => {
    const executor = new FakeExecutor(freshScript({ checkIgnore: failed() }));

    expect(await create(executor).prepare()).toEqual({ ok: false, reason: 'refresh-failed' });
    expect(executor.calls.some((call) => call.argv.some((arg) => arg.includes('info/exclude')))).toBe(false);
  });

  it('refuses an empty expected repository before fetching', async () => {
    const executor = new FakeExecutor(rootScript());

    expect(await create(executor, '').prepare()).toEqual({ ok: false, reason: 'clone-untrusted' });
    expect(executor.calls.some((call) => call.argv.includes('fetch'))).toBe(false);
  });
});

/** The commands the helper sends, run for real: a link at the path at the moment of the call is refused by the command. */
describe.skipIf(process.platform !== 'linux')('OrchestratorScratchWorktree one-command file access', () => {
  function run(argv: readonly string[], input?: string) {
    return spawnSync(argv[0] as string, argv.slice(1), { input, encoding: 'utf8' });
  }
  function sandbox(): string {
    return mkdtempSync(join(tmpdir(), 'scratch-fs-'));
  }

  it('creates a file only when nothing is at the path and never overwrites it', () => {
    const dir = sandbox();
    try {
      const path = join(dir, 'marker');
      expect(run(exclusiveWriteArgv(path), 'first').status).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe('first');
      expect(run(exclusiveWriteArgv(path), 'second').status).not.toBe(0);
      expect(readFileSync(path, 'utf8')).toBe('first');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to write through a link at the path, dangling or not, and leaves the link target alone', () => {
    const dir = sandbox();
    try {
      const outside = join(dir, 'outside');
      writeFileSync(outside, 'keep');
      const toFile = join(dir, 'to-file');
      symlinkSync(outside, toFile);
      expect(run(exclusiveWriteArgv(toFile), 'overwrite').status).not.toBe(0);
      expect(readFileSync(outside, 'utf8')).toBe('keep');
      expect(readlinkSync(toFile)).toBe(outside);

      const dangling = join(dir, 'dangling');
      const missing = join(dir, 'never-created');
      symlinkSync(missing, dangling);
      expect(run(exclusiveWriteArgv(dangling), 'x').status).not.toBe(0);
      expect(existsSync(missing)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads at most one block and refuses a link at the path', () => {
    const dir = sandbox();
    try {
      const path = join(dir, 'marker');
      writeFileSync(path, 'a'.repeat(5000));
      const read = run(boundedReadArgv(path));
      expect(read.status).toBe(0);
      expect(read.stdout).toHaveLength(4096);

      const link = join(dir, 'link');
      symlinkSync(path, link);
      const refused = run(boundedReadArgv(link));
      expect(refused.status).not.toBe(0);
      expect(refused.stdout).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renames over a link at the target name instead of following it, and refuses a directory', () => {
    const dir = sandbox();
    try {
      const outside = join(dir, 'outside');
      writeFileSync(outside, 'keep');
      const target = join(dir, 'snapshot.md');
      symlinkSync(outside, target);
      const temporary = join(dir, 'snapshot.md.tmp-0123456789abcdef');
      expect(run(exclusiveWriteArgv(temporary), 'fresh').status).toBe(0);

      expect(run(replaceFileArgv(temporary, target)).status).toBe(0);
      expect(lstatSync(target).isSymbolicLink()).toBe(false);
      expect(readFileSync(target, 'utf8')).toBe('fresh');
      expect(readFileSync(outside, 'utf8')).toBe('keep');
      expect(existsSync(temporary)).toBe(false);

      const directory = join(dir, 'a-directory');
      mkdirSync(directory);
      const second = join(dir, 'snapshot.md.tmp-fedcba9876543210');
      expect(run(exclusiveWriteArgv(second), 'x').status).toBe(0);
      expect(run(replaceFileArgv(second, directory)).status).not.toBe(0);
      expect(lstatSync(directory).isDirectory()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  function realExecutor(): CommandExecutorPort {
    return {
      run: async (argv, options) => {
        const result = spawnSync(argv[0] as string, argv.slice(1), { input: options?.input, encoding: 'utf8' });
        return { exitCode: result.status, signal: null, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
      },
    };
  }

  it('ends a lane file at mode 600 when the directory already exists at 755 under umask 022', async () => {
    const dir = sandbox();
    const previous = process.umask(0o022);
    try {
      const laneDir = join(dir, '.lane');
      mkdirSync(laneDir);
      chmodSync(laneDir, 0o755);

      await writePrivateFile(realExecutor(), laneDir, 'snapshot.md', 'private bytes');

      expect(lstatSync(join(laneDir, 'snapshot.md')).mode & 0o777).toBe(0o600);
      expect(lstatSync(laneDir).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(laneDir, 'snapshot.md'), 'utf8')).toBe('private bytes');
      // A second write replaces the file, again private, and leaves no temporary file behind.
      await writePrivateFile(realExecutor(), laneDir, 'snapshot.md', 'second');
      expect(readFileSync(join(laneDir, 'snapshot.md'), 'utf8')).toBe('second');
      expect(lstatSync(join(laneDir, 'snapshot.md')).mode & 0o777).toBe(0o600);
      expect(spawnSync('ls', ['-A', laneDir], { encoding: 'utf8' }).stdout.trim()).toBe('snapshot.md');
    } finally {
      process.umask(previous);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a lane directory that is a link and replaces a link at the target name', async () => {
    const dir = sandbox();
    try {
      const real = join(dir, 'real');
      mkdirSync(real);
      const linkedDir = join(dir, '.lane');
      symlinkSync(real, linkedDir);
      await expect(writePrivateFile(realExecutor(), linkedDir, 'snapshot.md', 'x')).rejects.toThrow('scratch-write');
      expect(existsSync(join(real, 'snapshot.md'))).toBe(false);

      const laneDir = join(dir, 'lane');
      mkdirSync(laneDir);
      const outside = join(dir, 'outside');
      writeFileSync(outside, 'keep');
      symlinkSync(outside, join(laneDir, 'brief.md'));
      await writePrivateFile(realExecutor(), laneDir, 'brief.md', 'fresh');
      expect(lstatSync(join(laneDir, 'brief.md')).isSymbolicLink()).toBe(false);
      expect(readFileSync(outside, 'utf8')).toBe('keep');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
