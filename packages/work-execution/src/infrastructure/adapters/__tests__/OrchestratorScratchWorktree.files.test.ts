import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { createOrchestratorScratchWorktree } from '../OrchestratorScratchWorktree.helper.js';

/**
 * The lane-file write through the public helper, with the file commands run for real on a real file system and the
 * git answers scripted: the file's mode and the handling of links are what the commands do, not what a fake says.
 */
const SEAT_ID = 'seat-a';
const REPOSITORY = 'https://github.com/org/repo.git';
const COMMIT = 'a'.repeat(40);
const MARKER = `orchestrator-scratch v1 ${SEAT_ID}\n`;

const completed = (stdout = ''): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (): CommandRunResult => ({ exitCode: 1, signal: null, stdout: '', stderr: '' });

interface Layout {
  readonly root: string;
  readonly cloneDir: string;
  readonly worktreeRoot: string;
  readonly parentDir: string;
  readonly scratchDir: string;
  readonly laneDir: string;
  readonly gitDir: string;
  readonly markerPath: string;
}

function layout(): Layout {
  const root = mkdtempSync(join(tmpdir(), 'scratch-files-'));
  const cloneDir = join(root, 'repo');
  const worktreeRoot = join(root, 'trees');
  const parentDir = join(worktreeRoot, 'orchestrator-scratch');
  const scratchDir = join(parentDir, SEAT_ID);
  mkdirSync(cloneDir);
  mkdirSync(scratchDir, { recursive: true });
  const gitDir = join(cloneDir, '.git', 'worktrees', SEAT_ID);
  return { root, cloneDir, worktreeRoot, parentDir, scratchDir, laneDir: join(scratchDir, '.lane'), gitDir, markerPath: join(gitDir, 'orchestrator-scratch') };
}

function ownershipProof(l: Layout): CommandRunResult[] {
  return [
    completed(), // test ! -L scratchDir
    completed(`${l.scratchDir}\n`),
    completed(`${l.cloneDir}/.git\n`),
    completed(`${l.cloneDir}/.git\n`),
    failed(), // symbolic-ref -q HEAD: detached
    completed(`${l.markerPath}\n`),
    completed(`${l.gitDir}\n`),
    completed(MARKER), // dd if=marker
  ];
}

function prepareScript(l: Layout): CommandRunResult[] {
  return [
    completed(), // test -d root
    completed(), // test ! -L root
    completed(`${l.cloneDir}\n`), // realpath clone
    completed(`${l.worktreeRoot}\n`), // realpath root
    completed(), // test ! -L parent (the mkdir runs for real)
    completed(),
    completed(`${REPOSITORY}\0`),
    completed(`${REPOSITORY}\n`), // remote get-url --all
    completed(`${REPOSITORY}\n`), // remote get-url --push --all
    completed(), // fetch
    completed(`${COMMIT}\n`),
    completed(), // test -e scratch: exists
    ...ownershipProof(l),
    completed(), // checkout
    completed(), // clean
    completed(), // check-ignore
  ];
}

/** File commands under the lane directory run for real; every git answer is the next scripted one. */
class HybridExecutor implements CommandExecutorPort {
  readonly scripted: CommandRunResult[];
  readonly real: string[][] = [];
  constructor(private readonly l: Layout, script: CommandRunResult[]) {
    this.scripted = [...script];
  }

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const underLane = argv.some((part) => part.includes(this.l.laneDir));
    const fileCommand = ['mkdir', 'chmod', 'mktemp', 'mv', 'rm'].includes(argv[0] as string) || argv[0] === 'dd' || argv[0] === 'test';
    const realCommand =
      (argv[0] === 'mkdir' && argv.includes(this.l.parentDir)) ||
      (fileCommand && underLane);
    if (realCommand) {
      this.real.push([...argv]);
      const result = spawnSync(argv[0] as string, argv.slice(1), { input: options?.input, encoding: 'utf8' });
      return { exitCode: result.status, signal: null, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    }
    const next = this.scripted.shift();
    if (next === undefined) {
      throw new Error('unexpected command');
    }
    return next;
  }
}

async function preparedHelper(l: Layout) {
  const executor = new HybridExecutor(l, prepareScript(l));
  const helper = createOrchestratorScratchWorktree({
    cloneDir: l.cloneDir,
    worktreeRoot: l.worktreeRoot,
    seatId: SEAT_ID,
    expectedRepository: REPOSITORY,
    executor,
  });
  expect(await helper.prepare()).toEqual({ ok: true, path: l.scratchDir });
  expect(executor.scripted).toEqual([]);
  return { helper, executor };
}

describe.skipIf(process.platform !== 'linux')('OrchestratorScratchWorktree lane files on a real file system', () => {
  it('ends a lane file at mode 600 when .lane already exists at 755 under umask 022, and leaves no temporary file', async () => {
    const l = layout();
    const previous = process.umask(0o022);
    try {
      mkdirSync(l.laneDir);
      chmodSync(l.laneDir, 0o755);
      const { helper, executor } = await preparedHelper(l);

      executor.scripted.push(...ownershipProof(l));
      await helper.writeSnapshot(l.scratchDir, 'private bytes');

      const file = join(l.laneDir, 'snapshot.md');
      expect(lstatSync(file).mode & 0o777).toBe(0o600);
      expect(lstatSync(l.laneDir).mode & 0o777).toBe(0o700);
      expect(readFileSync(file, 'utf8')).toBe('private bytes');

      executor.scripted.push(...ownershipProof(l));
      await helper.writeSnapshot(l.scratchDir, 'second');
      expect(readFileSync(file, 'utf8')).toBe('second');
      expect(lstatSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(l.laneDir)).toEqual(['snapshot.md']);
    } finally {
      process.umask(previous);
      rmSync(l.root, { recursive: true, force: true });
    }
  });

  it('replaces a link at the target name instead of following it', async () => {
    const l = layout();
    try {
      mkdirSync(l.laneDir);
      const outside = join(l.root, 'outside');
      writeFileSync(outside, 'keep');
      symlinkSync(outside, join(l.laneDir, 'brief.md'));
      const { helper, executor } = await preparedHelper(l);

      executor.scripted.push(...ownershipProof(l));
      await helper.writeBrief(l.scratchDir, 'fresh');

      expect(lstatSync(join(l.laneDir, 'brief.md')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(l.laneDir, 'brief.md'), 'utf8')).toBe('fresh');
      expect(readFileSync(outside, 'utf8')).toBe('keep');
    } finally {
      rmSync(l.root, { recursive: true, force: true });
    }
  });

  it('refuses a lane directory that is a link and writes nothing through it', async () => {
    const l = layout();
    try {
      const elsewhere = join(l.root, 'elsewhere');
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, l.laneDir);
      const { helper, executor } = await preparedHelper(l);

      executor.scripted.push(...ownershipProof(l));
      await expect(helper.writeSnapshot(l.scratchDir, 'x')).rejects.toThrow('scratch-write');
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(existsSync(join(elsewhere, 'snapshot.md'))).toBe(false);
    } finally {
      rmSync(l.root, { recursive: true, force: true });
    }
  });
});
