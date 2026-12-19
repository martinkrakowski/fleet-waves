import { readFileSync } from 'node:fs';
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
import { createOrchestratorScratchWorktree } from '../OrchestratorScratchWorktree.helper.js';

const CLONE_DIR = '/srv/project/repo';
const WORKTREE_ROOT = '/srv/project/worktrees';
const SCRATCH_ROOT = `${WORKTREE_ROOT}/orchestrator-scratch`;
const SEAT_ID = 'seat-a';
const SCRATCH_DIR = `${SCRATCH_ROOT}/${SEAT_ID}`;
const REPOSITORY = 'https://github.com/org/repo.git';
const COMMIT = 'a'.repeat(40);
const GIT_DIR = `${CLONE_DIR}/.git/worktrees/orchestrator-scratch-seat-a`;
const MARKER_PATH = `${GIT_DIR}/orchestrator-scratch`;
const MARKER = `orchestrator-scratch v1 ${SEAT_ID}\n`;

interface RecordedCall {
  readonly argv: readonly string[];
  readonly input: string | undefined;
  readonly env: Readonly<Record<string, string>> | undefined;
}

type ScriptedResult = CommandRunResult | ((call: RecordedCall) => CommandRunResult);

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
  return [completed(), completed(), completed()];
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
    completed(),
    completed(MARKER),
    completed(),
    completed(),
    completed(),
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
      ['mkdir', '-p', SCRATCH_ROOT],
      pinnedLocalGitArgv(CLONE_DIR, ['config', '-z', '--local', '--includes', '--name-only', '--list']),
      pinnedLocalGitArgv(CLONE_DIR, ['config', '-z', '--local', '--includes', '--get-all', 'remote.origin.url']),
      pinnedRemoteGitArgv(CLONE_DIR, 'fetch', ['origin', 'main']),
      pinnedLocalGitArgv(CLONE_DIR, ['rev-parse', '--verify', 'origin/main^{commit}']),
      ['test', '-e', SCRATCH_DIR],
      pinnedLocalGitArgv(CLONE_DIR, ['worktree', 'add', '--detach', SCRATCH_DIR, COMMIT]),
      pinnedLocalGitArgv(SCRATCH_DIR, ['rev-parse', '--git-path', 'orchestrator-scratch']),
      pinnedLocalGitArgv(SCRATCH_DIR, ['rev-parse', '--git-dir']),
      ['tee', MARKER_PATH],
      pinnedLocalGitArgv(SCRATCH_DIR, ['check-ignore', '-q', '.lane/brief.md']),
    ]);
    const add = executor.calls[8];
    expect(add?.argv).not.toContain('--force');
    const marker = executor.calls[11];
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
    const markerRead = argv.findIndex((row) => row.includes('cat'));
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
    expect(argv.some((row) => row.includes('tee'))).toBe(false);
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
    ]);
    expect(await create(noMarker).prepare()).toEqual({ ok: false, reason: 'not-a-worktree' });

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

  it('writes the snapshot and the brief only inside the lane directory over stdin and refuses links and other paths', async () => {
    const otherPath = new FakeExecutor([]);
    await expect(create(otherPath).writeSnapshot('/srv/project/worktrees/other', 'snapshot')).rejects.toThrow('scratch-path');
    expect(otherPath.calls).toEqual([]);

    const oversized = new FakeExecutor([]);
    await expect(create(oversized).writeSnapshot(SCRATCH_DIR, 'x'.repeat(1_000_001))).rejects.toThrow('scratch-write');
    expect(oversized.calls).toEqual([]);

    const linkedLane = new FakeExecutor([
      completed(),
      completed(),
      completed(),
      failed(),
      completed(),
      completed(),
      completed(),
      completed(),
    ]);
    await expect(create(linkedLane).writeSnapshot(SCRATCH_DIR, 'snapshot')).rejects.toThrow('scratch-write');
    expect(linkedLane.calls.some((call) => call.argv.includes('tee'))).toBe(false);

    const linkedTarget = new FakeExecutor([
      completed(),
      failed(),
      completed(),
      completed(),
      completed(),
      completed(),
      completed(),
      completed(),
    ]);
    await expect(create(linkedTarget).writeBrief(SCRATCH_DIR, 'brief')).rejects.toThrow('scratch-write');
    expect(linkedTarget.calls.some((call) => call.argv.includes('tee'))).toBe(false);

    const writer = new FakeExecutor([
      completed(),
      failed(),
      completed(),
      failed(),
      completed(),
      completed(),
      completed(),
      completed(),
      completed(),
      failed(),
      completed(),
      failed(),
      completed(),
      completed(),
      completed(),
      completed(),
    ]);
    const helper = create(writer);
    await helper.writeSnapshot(SCRATCH_DIR, 'snapshot bytes');
    await helper.writeBrief(SCRATCH_DIR, 'brief bytes');

    const snapshotTee = writer.calls.find((call) => call.argv[0] === 'tee' && call.argv[1]?.endsWith('/snapshot.md.tmp'));
    const briefTee = writer.calls.find((call) => call.argv[0] === 'tee' && call.argv[1]?.endsWith('/brief.md.tmp'));
    expect(snapshotTee?.input).toBe('snapshot bytes');
    expect(briefTee?.input).toBe('brief bytes');
    expect(writer.calls.some((call) => call.argv.some((arg) => arg.includes('snapshot bytes') || arg.includes('brief bytes')))).toBe(false);
    expect(writer.calls.some((call) => Object.values(call.env ?? {}).some((value) => value.includes('snapshot bytes') || value.includes('brief bytes')))).toBe(false);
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
