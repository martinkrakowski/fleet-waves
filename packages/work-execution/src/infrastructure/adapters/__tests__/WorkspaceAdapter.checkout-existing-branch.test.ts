/**
 * Tests for `WorkspaceAdapter.checkoutExistingBranchWorktree`.
 *
 * Refusal modes, pinned explicitly (the function never throws):
 * - a request `snapshotPlainData` or the field checks do not accept answers
 *   `refused / invalid-request` with zero commands run;
 * - an unanswered, over-buffer, cut-short or unparseable answer is `unknown`;
 * - one table lists every state of the target path and of the git output with
 *   its answer. Each row also compares the files, worktrees and branches before
 *   and after, so a constant answer or a removed path cannot pass.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { CheckoutExistingBranchWorktreeRequest } from '../../../application/ports/out/WorkspacePort.out-port.js';

const BRANCH = 'fleet/run-01MAXEVSYPXA34XVWZNRPV3MEY';
const OTHER_BRANCH = 'fleet/run-01MAXEVSYPXA34XVWZNRPV3MEZ';
const MISSING_BRANCH = 'fleet/run-01MAXEVSYPXA34XVWZNRPV3MEY-missing';
const GIT_TIMEOUT_MS = 60 * 1000;
const REMOVAL_READ_MAX_BUFFER_BYTES = 1_048_576;
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

interface RecordedCall {
  readonly argv: readonly string[];
  readonly options: CommandRunOptions | undefined;
}

type Override = (
  argv: readonly string[],
  options: CommandRunOptions | undefined,
) => CommandRunResult | undefined;

/** Wraps the local executor to record every call and optionally answer selected calls. */
class RecordingExecutor implements CommandExecutorPort {
  readonly calls: RecordedCall[] = [];
  private override: Override | undefined;

  constructor(private readonly inner: CommandExecutorPort = new LocalExecutor()) {}

  overrideWith(fn: Override): void {
    this.override = fn;
  }

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv: [...argv], options });
    const answer = this.override?.(argv, options);
    if (answer !== undefined) {
      return answer;
    }
    return this.inner.run(argv, options);
  }
}

interface Fixture {
  readonly root: string;
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly worktreePath: string;
  readonly head: string;
  readonly movedHead: string;
  readonly recording: RecordingExecutor;
  readonly adapter: WorkspaceAdapter;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
}

/** The git arguments after `git -C <path>` and its fixed `-c` pins. */
function gitArgsOf(argv: readonly string[]): string[] {
  let index = argv.indexOf('git') + 3;
  while (argv[index] === '-c') {
    index += 2;
  }
  return argv.slice(index);
}

function isGitCall(argv: readonly string[]): boolean {
  return argv[0] === 'env' && argv.includes('git');
}

function worktreeAddCalls(fixture: Fixture): readonly RecordedCall[] {
  return fixture.recording.calls.filter((call) =>
    isGitCall(call.argv) && gitArgsOf(call.argv).includes('add') && gitArgsOf(call.argv).includes('worktree'),
  );
}

const roots: string[] = [];
let template = '';

function makeRoot(): string {
  // The physical temporary directory: a symlinked parent is a refusal of its own.
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fleet-checkout-existing-'));
}

beforeAll(() => {
  template = makeRoot();
  git(template, ['init', '-q', '-b', 'main', '.']);
  git(template, ['config', 'user.email', 'test@example.invalid']);
  git(template, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(template, 'file.txt'), 'base\n');
  git(template, ['add', '.']);
  git(template, ['commit', '-qm', 'base']);
  git(template, ['branch', BRANCH]);
  git(template, ['branch', OTHER_BRANCH]);
  // A second commit on main, so a moved-head check can name a real commit.
  fs.writeFileSync(path.join(template, 'file.txt'), 'moved\n');
  git(template, ['commit', '-qam', 'moved']);
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

afterAll(() => {
  fs.rmSync(template, { recursive: true, force: true });
});

function makeFixture(): Fixture {
  const root = makeRoot();
  roots.push(root);
  const clonePath = path.join(root, 'clone');
  const worktreeRoot = path.join(root, 'worktrees');
  fs.cpSync(template, clonePath, { recursive: true });
  fs.mkdirSync(worktreeRoot);
  const recording = new RecordingExecutor();
  return {
    root,
    clonePath,
    worktreeRoot,
    worktreePath: path.join(worktreeRoot, 'lane-1'),
    head: git(clonePath, ['rev-parse', BRANCH]),
    movedHead: git(clonePath, ['rev-parse', 'main']),
    recording,
    adapter: new WorkspaceAdapter({ executor: recording }),
  };
}

function validRequest(fixture: Fixture): CheckoutExistingBranchWorktreeRequest {
  return {
    clonePath: fixture.clonePath,
    worktreePath: fixture.worktreePath,
    branch: BRANCH,
    expectedHead: fixture.head,
  };
}

function unanswered(error: string): CommandRunResult {
  return { signal: null, stdout: '', stderr: '', exitCode: null, error };
}

function revoked(target: object): unknown {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

type Step =
  | 'config' | 'tip' | 'list' | 'clone' | 'target' | 'parent'
  | 'exists' | 'link' | 'add' | 'placed' | 'head' | 'status';

/** Which question one recorded command asks; `placed` is the target path asked again after the add. */
function stepOf(fixture: Fixture, argv: readonly string[]): Step {
  if (argv[0] === 'test') {
    return argv[1] === '-e' ? 'exists' : 'link';
  }
  if (argv[0] === 'sh') {
    const asked = argv.at(-1);
    if (asked === fixture.clonePath) return 'clone';
    if (asked === fixture.worktreeRoot) return 'parent';
    return worktreeAddCalls(fixture).length > 0 ? 'placed' : 'target';
  }
  const args = gitArgsOf(argv);
  if (args.includes('worktree')) return args.includes('add') ? 'add' : 'list';
  if (args.includes('rev-parse')) return args.includes('--verify') ? 'tip' : 'head';
  return args.includes('status') ? 'status' : 'config';
}

/** Answers one step with `answer`, or runs `answer` before the real command when it returns nothing. */
function at(step: Step, answer: (fixture: Fixture) => CommandRunResult | undefined | void) {
  return (fixture: Fixture): void => {
    fixture.recording.overrideWith((argv) =>
      stepOf(fixture, argv) === step ? answer(fixture) ?? undefined : undefined,
    );
  };
}

function exits(exitCode: number, stdout = ''): CommandRunResult {
  return { exitCode, signal: null, stdout, stderr: '' };
}

function link(target: string, linkPath: string): void {
  fs.symlinkSync(target, linkPath, 'dir');
}

function addWorktree(fixture: Fixture, worktreePath: string, ...rest: string[]): void {
  git(fixture.clonePath, ['worktree', 'add', '-q', worktreePath, ...rest]);
}

/** Moves the worktree root away and puts a symlink to `target` in its place. */
function swapParent(fixture: Fixture, target: string): void {
  fs.renameSync(fixture.worktreeRoot, path.join(fixture.root, 'moved-away'));
  link(target, fixture.worktreeRoot);
}

/** Everything below the root outside a `.git` directory, plus the clone's branches and worktrees. */
function stateOf(fixture: Fixture): Record<string, string> {
  const state: Record<string, string> = {
    refs: git(fixture.clonePath, ['for-each-ref']),
    worktrees: git(fixture.clonePath, ['worktree', 'list', '--porcelain']),
  };
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        state[full] = `link ${fs.readlinkSync(full)}`;
      } else if (entry.isDirectory()) {
        state[full] = 'directory';
        if (entry.name !== '.git') walk(full);
      } else {
        state[full] = fs.readFileSync(full, 'utf8');
      }
    }
  };
  walk(fixture.root);
  return state;
}

type Answer =
  | 'prepared' | 'already-prepared' | 'unknown'
  | 'head-mismatch' | 'worktree-dirty' | 'branch-checked-out' | 'path-exists-other' | 'git-refused';

interface Row {
  readonly name: string;
  readonly answer: Answer;
  readonly arrange: (fixture: Fixture) => Partial<CheckoutExistingBranchWorktreeRequest> | void;
  /** Whether the one `worktree add` ran; without it nothing on disk may differ. */
  readonly adds?: boolean;
  readonly after?: (fixture: Fixture) => void;
}

const targetRows: readonly Row[] = [
  { name: 'missing with a normal parent', answer: 'prepared', adds: true, arrange: () => undefined },
  { name: 'the right worktree', answer: 'already-prepared', arrange: (f) => addWorktree(f, f.worktreePath, BRANCH) },
  {
    name: 'the right worktree reached through a symlinked parent', answer: 'already-prepared',
    arrange: (f) => {
      addWorktree(f, f.worktreePath, BRANCH);
      link(f.worktreeRoot, path.join(f.root, 'alias'));
      return { worktreePath: path.join(f.root, 'alias', 'lane-1') };
    },
  },
  {
    name: 'the right worktree with a changed file', answer: 'worktree-dirty',
    arrange: (f) => {
      addWorktree(f, f.worktreePath, BRANCH);
      fs.writeFileSync(path.join(f.worktreePath, 'file.txt'), 'edited\n');
    },
  },
  { name: 'a worktree on another branch', answer: 'path-exists-other', arrange: (f) => addWorktree(f, f.worktreePath, OTHER_BRANCH) },
  { name: 'a detached worktree', answer: 'path-exists-other', arrange: (f) => addWorktree(f, f.worktreePath, '--detach', BRANCH) },
  {
    name: 'a plain folder with a file', answer: 'path-exists-other',
    arrange: (f) => {
      fs.mkdirSync(f.worktreePath);
      fs.writeFileSync(path.join(f.worktreePath, 'keep.txt'), 'keep\n');
    },
  },
  { name: 'an empty folder', answer: 'path-exists-other', arrange: (f) => fs.mkdirSync(f.worktreePath) },
  { name: 'a file', answer: 'path-exists-other', arrange: (f) => fs.writeFileSync(f.worktreePath, 'keep\n') },
  { name: 'a symlink to an empty folder', answer: 'path-exists-other', arrange: (f) => {
    fs.mkdirSync(path.join(f.root, 'empty'));
    link(path.join(f.root, 'empty'), f.worktreePath);
  } },
  { name: 'a symlink to nothing', answer: 'path-exists-other', arrange: (f) => link(path.join(f.root, 'nothing'), f.worktreePath) },
  { name: 'a symlink to the clone on the branch', answer: 'path-exists-other', arrange: (f) => {
    git(f.clonePath, ['checkout', '-q', BRANCH]);
    link(f.clonePath, f.worktreePath);
  } },
  { name: 'a symlink to the worktree that holds the branch', answer: 'path-exists-other', arrange: (f) => {
    addWorktree(f, path.join(f.root, 'other'), BRANCH);
    link(path.join(f.root, 'other'), f.worktreePath);
  } },
  { name: 'a registered path replaced by a symlink to another worktree at the same commit', answer: 'path-exists-other', arrange: (f) => {
    addWorktree(f, f.worktreePath, BRANCH);
    addWorktree(f, path.join(f.root, 'other'), '--detach', BRANCH);
    fs.renameSync(f.worktreePath, path.join(f.root, 'moved-away'));
    link(path.join(f.root, 'other'), f.worktreePath);
  } },
  { name: 'a registered path whose folder is gone', answer: 'unknown', arrange: (f) => {
    addWorktree(f, f.worktreePath, BRANCH);
    fs.renameSync(f.worktreePath, path.join(f.root, 'moved-away'));
  } },
  { name: 'missing below a missing parent', answer: 'path-exists-other', arrange: (f) => ({ worktreePath: path.join(f.worktreeRoot, 'none', 'lane-1') }) },
  { name: 'missing below a file', answer: 'path-exists-other', arrange: (f) => {
    fs.writeFileSync(path.join(f.worktreeRoot, 'file'), 'keep\n');
    return { worktreePath: path.join(f.worktreeRoot, 'file', 'lane-1') };
  } },
  { name: 'missing below a symlinked parent into the clone', answer: 'path-exists-other', arrange: (f) => {
    fs.mkdirSync(path.join(f.clonePath, 'inside'));
    link(path.join(f.clonePath, 'inside'), path.join(f.root, 'alias'));
    return { worktreePath: path.join(f.root, 'alias', 'lane-1') };
  } },
  { name: 'missing below a symlinked parent within the worktree folder', answer: 'path-exists-other', arrange: (f) => {
    fs.mkdirSync(path.join(f.worktreeRoot, 'real'));
    link(path.join(f.worktreeRoot, 'real'), path.join(f.worktreeRoot, 'alias'));
    return { worktreePath: path.join(f.worktreeRoot, 'alias', 'lane-1') };
  } },
  { name: 'missing below a symlinked parent to an outside folder', answer: 'path-exists-other', arrange: (f) => {
    fs.mkdirSync(path.join(f.root, 'outside'));
    link(path.join(f.root, 'outside'), path.join(f.worktreeRoot, 'alias'));
    return { worktreePath: path.join(f.worktreeRoot, 'alias', 'lane-1') };
  } },
  { name: 'missing inside a clone that is named through a symlink', answer: 'path-exists-other', arrange: (f) => {
    link(f.clonePath, path.join(f.root, 'clone-alias'));
    return { clonePath: path.join(f.root, 'clone-alias'), worktreePath: path.join(f.clonePath, 'lane-1') };
  } },
  { name: 'the clone itself on the branch, with the clone named through a symlink', answer: 'path-exists-other', arrange: (f) => {
    git(f.clonePath, ['checkout', '-q', BRANCH]);
    link(f.clonePath, path.join(f.root, 'clone-alias'));
    return { clonePath: path.join(f.root, 'clone-alias'), worktreePath: f.clonePath };
  } },
  { name: 'missing inside another registered worktree', answer: 'path-exists-other', arrange: (f) => {
    addWorktree(f, path.join(f.root, 'other'), OTHER_BRANCH);
    return { worktreePath: path.join(f.root, 'other', 'lane-1') };
  } },
];

/** The state changes between the last check and the write; the real git then runs. */
const swapRows: readonly Row[] = [
  {
    name: 'parent swapped for a symlink to an outside folder: git writes there', answer: 'unknown', adds: true,
    arrange: at('add', (f) => {
      fs.mkdirSync(path.join(f.root, 'outside'));
      swapParent(f, path.join(f.root, 'outside'));
    }),
    after: (f) => expect(fs.readFileSync(path.join(f.root, 'outside', 'lane-1', 'file.txt'), 'utf8')).toBe('base\n'),
  },
  {
    name: 'parent swapped for a symlink into the clone: git writes there', answer: 'unknown', adds: true,
    arrange: at('add', (f) => swapParent(f, f.clonePath)),
    after: (f) => expect(fs.existsSync(path.join(f.clonePath, 'lane-1', 'file.txt'))).toBe(true),
  },
  {
    name: 'target becomes a symlink to an empty folder: git follows it', answer: 'unknown', adds: true,
    arrange: at('add', (f) => {
      fs.mkdirSync(path.join(f.root, 'empty'));
      link(path.join(f.root, 'empty'), f.worktreePath);
    }),
    after: (f) => expect(fs.existsSync(path.join(f.root, 'empty', 'file.txt'))).toBe(true),
  },
  {
    name: 'target becomes a folder with a file: git refuses', answer: 'git-refused', adds: true,
    arrange: at('add', (f) => {
      fs.mkdirSync(f.worktreePath);
      fs.writeFileSync(path.join(f.worktreePath, 'keep.txt'), 'keep\n');
    }),
    after: (f) => expect(fs.readdirSync(f.worktreePath)).toEqual(['keep.txt']),
  },
  {
    name: 'branch taken by another worktree: git refuses', answer: 'git-refused', adds: true,
    arrange: at('add', (f) => addWorktree(f, path.join(f.root, 'other'), BRANCH)),
    after: (f) => expect(fs.existsSync(f.worktreePath)).toBe(false),
  },
  {
    name: 'branch deleted: git refuses', answer: 'git-refused', adds: true,
    arrange: at('add', (f) => void git(f.clonePath, ['branch', '-qD', BRANCH])),
    after: (f) => expect(fs.existsSync(f.worktreePath)).toBe(false),
  },
  {
    name: 'branch moved: git checks out the new tip', answer: 'head-mismatch', adds: true,
    arrange: at('add', (f) => void git(f.clonePath, ['update-ref', `refs/heads/${BRANCH}`, f.movedHead])),
    after: (f) => expect(git(f.worktreePath, ['rev-parse', 'HEAD'])).toBe(f.movedHead),
  },
  {
    name: 'a stray file appears in the new worktree', answer: 'worktree-dirty', adds: true,
    arrange: at('status', (f) => fs.writeFileSync(path.join(f.worktreePath, 'stray.txt'), 'stray\n')),
    after: (f) => expect(fs.existsSync(path.join(f.worktreePath, 'stray.txt'))).toBe(true),
  },
];

/** Steps asked before the write, and after it. */
const STEPS_BEFORE: readonly Step[] = ['config', 'tip', 'list', 'clone', 'target', 'parent', 'exists', 'link'];
const STEPS_AFTER: readonly Step[] = ['placed', 'head', 'status'];

const unansweredRows: readonly Row[] = [...STEPS_BEFORE, 'add' as const, ...STEPS_AFTER].flatMap((step) => {
  const failures: Record<string, () => CommandRunResult> = {
    'throws': () => { throw new Error('transport lost'); },
    'times out': () => ({ ...unanswered('timeout'), errorCode: 'timeout' }),
    'is killed by a signal': () => ({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '' }),
    'reports a code beside an exit 0': () => ({ ...exits(0), errorCode: 'timeout' }),
  };
  return Object.entries(failures).map(([failure, answer]): Row => ({
    name: `${step} ${failure}`, answer: 'unknown', adds: !STEPS_BEFORE.includes(step), arrange: at(step, answer),
  }));
});

function exitRow(step: Step, exitCode: number, answer: Answer): Row {
  return {
    name: `${step} exits ${String(exitCode)}`, answer, adds: !STEPS_BEFORE.includes(step),
    arrange: at(step, () => exits(exitCode)),
  };
}

const exitRows: readonly Row[] = [
  exitRow('config', 128, 'unknown'),
  exitRow('tip', 1, 'head-mismatch'),
  exitRow('list', 128, 'unknown'),
  exitRow('clone', 2, 'unknown'),
  exitRow('target', 255, 'unknown'),
  exitRow('parent', 255, 'unknown'),
  exitRow('exists', 255, 'unknown'),
  exitRow('link', 255, 'unknown'),
  exitRow('add', 128, 'git-refused'),
  exitRow('placed', 2, 'unknown'),
  exitRow('head', 128, 'unknown'),
  exitRow('status', 128, 'unknown'),
];

function textRow(step: Step, what: string, text: (fixture: Fixture) => string, answer: Answer = 'unknown'): Row {
  return {
    name: `${step} answers ${what}`, answer, adds: !STEPS_BEFORE.includes(step),
    arrange: at(step, (f) => exits(0, text(f))),
  };
}

/** A listing whose second entry is the right worktree with `lines` in place of its attributes. */
function listing(fixture: Fixture, lines: string): string {
  return `worktree ${fixture.clonePath}\nHEAD ${fixture.movedHead}\nbranch refs/heads/main\n\n`
    + `worktree ${fixture.worktreePath}\n${lines}`;
}

const textRows: readonly Row[] = [
  ...(['tip', 'head'] as const).flatMap((step) => [
    textRow(step, 'nothing', () => ''),
    textRow(step, 'a commit cut short', (f) => f.head.slice(0, 20)),
    textRow(step, 'a commit without its line end', (f) => f.head),
    textRow(step, 'a padded commit', (f) => ` ${f.head}\n`),
    textRow(step, 'another commit', (f) => `${f.movedHead}\n`, 'head-mismatch'),
  ]),
  ...(['clone', 'target', 'parent', 'placed'] as const).flatMap((step) => [
    textRow(step, 'nothing', () => ''),
    textRow(step, 'a relative path', () => 'lane-1\n'),
    textRow(step, 'a path cut short', (f) => f.root),
    textRow(step, 'two lines', (f) => `${f.worktreePath}\n${f.worktreePath}\n`),
  ]),
  textRow('list', 'nothing', () => ''),
  textRow('list', 'no porcelain', () => 'unexpected line\n\n'),
  textRow('list', 'an entry without HEAD', (f) => listing(f, `branch refs/heads/${BRANCH}\n\n`)),
  textRow('list', 'an entry without a branch', (f) => listing(f, `HEAD ${f.head}\n\n`)),
  textRow('list', 'a remote ref as the branch', (f) => listing(f, `HEAD ${f.head}\nbranch refs/remotes/origin/${BRANCH}\n\n`)),
  textRow('list', 'a padded branch', (f) => listing(f, `HEAD ${f.head}\nbranch refs/heads/${BRANCH} \n\n`)),
  textRow('list', 'a branch with a carriage return', (f) => listing(f, `HEAD ${f.head}\nbranch refs/heads/${BRANCH}\r\n\n`)),
  textRow('list', 'a branch cut short', (f) => listing(f, `HEAD ${f.head}\nbranch refs/heads/${BRANCH.slice(0, 12)}`)),
  textRow('status', 'an empty line', () => '\n'),
  textRow('status', 'a blank line', () => ' \n'),
  textRow('status', 'no porcelain', () => 'not a status line\n'),
  textRow('status', 'a line cut short', () => '?? stray'),
  textRow('status', 'a carriage return', () => '?? .lane/brief.md\r\n'),
  textRow('status', 'an untracked file', () => '?? stray.txt\n', 'worktree-dirty'),
  {
    name: 'status over the buffer for the right worktree', answer: 'unknown',
    arrange: (f) => {
      addWorktree(f, f.worktreePath, BRANCH);
      at('status', () => ({ ...unanswered('over'), errorCode: 'max-buffer' }))(f);
    },
  },
  {
    name: 'another commit as HEAD of the right worktree', answer: 'head-mismatch',
    arrange: (f) => {
      addWorktree(f, f.worktreePath, BRANCH);
      at('head', () => exits(0, `${f.movedHead}\n`))(f);
    },
  },
  {
    name: 'the branch checked out in the clone itself', answer: 'branch-checked-out',
    arrange: (f) => void git(f.clonePath, ['checkout', '-q', BRANCH]),
  },
];

function resultOf(answer: Answer): unknown {
  return answer === 'prepared' || answer === 'already-prepared' || answer === 'unknown'
    ? { outcome: answer }
    : { outcome: 'refused', reason: answer };
}

describe('WorkspaceAdapter.checkoutExistingBranchWorktree', () => {
  const rows = [...targetRows, ...swapRows, ...unansweredRows, ...exitRows, ...textRows];
  it.each(rows.map((row) => [row.answer, row.name, row] as const))(
    'answers %s: %s',
    async (answer, _name, { arrange, adds = false, after }) => {
      const fixture = makeFixture();
      const request = { ...validRequest(fixture), ...arrange(fixture) };
      const before = stateOf(fixture);

      expect(await fixture.adapter.checkoutExistingBranchWorktree(request)).toEqual(resultOf(answer));

      expect(worktreeAddCalls(fixture)).toHaveLength(adds ? 1 : 0);
      if (!adds) {
        expect(stateOf(fixture)).toEqual(before);
      }
      after?.(fixture);
    },
  );

  it('returns unknown when a git read fails, times out, or emits unparseable output', async () => {
    const answers: Record<string, CommandRunResult> = {
      fails: exits(128), 'times out': unanswered('timeout'), 'is unparseable': exits(0, 'unexpected porcelain line\n'),
    };
    for (const [name, answer] of Object.entries(answers)) {
      const fixture = makeFixture();
      at('list', () => answer)(fixture);
      expect(await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture)), name).toEqual({ outcome: 'unknown' });
      expect(worktreeAddCalls(fixture), name).toHaveLength(0);
      expect(fs.existsSync(fixture.worktreePath), name).toBe(false);
    }
  });

  it('checks out an existing conductor branch at exact head in a real git repo and treats retry as already-prepared', async () => {
    const fixture = makeFixture();
    const request = validRequest(fixture);

    const first = await fixture.adapter.checkoutExistingBranchWorktree(request);
    expect(first).toEqual({ outcome: 'prepared' });
    expect(fs.readFileSync(path.join(fixture.worktreePath, 'file.txt'), 'utf8')).toBe('base\n');
    expect(git(fixture.worktreePath, ['rev-parse', 'HEAD'])).toBe(fixture.head);
    expect(git(fixture.worktreePath, ['symbolic-ref', '--short', 'HEAD'])).toBe(BRANCH);
    expect(git(fixture.clonePath, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(fixture.head);
    expect(git(fixture.clonePath, ['worktree', 'list', '--porcelain'])).toContain(fixture.worktreePath);
    expect(worktreeAddCalls(fixture)).toHaveLength(1);

    // Untracked lane artifacts left by a resumed run are ignored on retry.
    fs.mkdirSync(path.join(fixture.worktreePath, '.lane'));
    fs.writeFileSync(path.join(fixture.worktreePath, '.lane', 'brief.md'), 'brief\n');
    fs.writeFileSync(path.join(fixture.worktreePath, '.lane', 'brief-manifest.json'), '{}\n');
    const retry = await fixture.adapter.checkoutExistingBranchWorktree(request);
    expect(retry).toEqual({ outcome: 'already-prepared' });
    expect(worktreeAddCalls(fixture)).toHaveLength(1);

    // A single other untracked file is not ignored.
    fs.writeFileSync(path.join(fixture.worktreePath, 'stray.txt'), 'stray\n');
    const dirtyRetry = await fixture.adapter.checkoutExistingBranchWorktree(request);
    expect(dirtyRetry).toEqual({ outcome: 'refused', reason: 'worktree-dirty' });
    expect(fs.readFileSync(path.join(fixture.worktreePath, 'stray.txt'), 'utf8')).toBe('stray\n');

    fs.unlinkSync(path.join(fixture.worktreePath, 'stray.txt'));
    const cleanRetry = await fixture.adapter.checkoutExistingBranchWorktree(request);
    expect(cleanRetry).toEqual({ outcome: 'already-prepared' });
    expect(worktreeAddCalls(fixture)).toHaveLength(1);
  });

  it('refuses head-mismatch when branch tip differs from expectedHead', async () => {
    const fixture = makeFixture();
    const request = { ...validRequest(fixture), expectedHead: fixture.movedHead };

    const moved = await fixture.adapter.checkoutExistingBranchWorktree(request);
    expect(moved).toEqual({ outcome: 'refused', reason: 'head-mismatch' });
    expect(worktreeAddCalls(fixture)).toHaveLength(0);
    expect(fs.existsSync(fixture.worktreePath)).toBe(false);
    expect(git(fixture.clonePath, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(fixture.head);

    // A missing local branch is also head-mismatch, not a new checkout.
    const missing = await fixture.adapter.checkoutExistingBranchWorktree({
      ...validRequest(fixture),
      branch: MISSING_BRANCH,
    });
    expect(missing).toEqual({ outcome: 'refused', reason: 'head-mismatch' });
    expect(worktreeAddCalls(fixture)).toHaveLength(0);
    expect(git(fixture.clonePath, ['for-each-ref', '--format=%(objectname)', `refs/heads/${MISSING_BRANCH}`])).toBe('');
  });

  it('refuses worktree-dirty when another worktree on the branch has dirty files', async () => {
    const fixture = makeFixture();
    const otherPath = path.join(fixture.worktreeRoot, 'other');
    git(fixture.clonePath, ['worktree', 'add', '-q', otherPath, BRANCH]);
    fs.writeFileSync(path.join(otherPath, 'file.txt'), 'modified\n');
    fs.writeFileSync(path.join(otherPath, 'untracked.txt'), 'untracked\n');

    const result = await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture));
    expect(result).toEqual({ outcome: 'refused', reason: 'worktree-dirty' });
    expect(worktreeAddCalls(fixture)).toHaveLength(0);
    expect(fs.existsSync(fixture.worktreePath)).toBe(false);
    expect(fs.readFileSync(path.join(otherPath, 'file.txt'), 'utf8')).toBe('modified\n');
    expect(fs.readFileSync(path.join(otherPath, 'untracked.txt'), 'utf8')).toBe('untracked\n');
    expect(git(fixture.clonePath, ['worktree', 'list', '--porcelain'])).toContain(otherPath);
  });

  it('refuses branch-checked-out when another clean worktree holds the branch', async () => {
    const fixture = makeFixture();
    const otherPath = path.join(fixture.worktreeRoot, 'other');
    git(fixture.clonePath, ['worktree', 'add', '-q', otherPath, BRANCH]);

    const result = await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture));
    expect(result).toEqual({ outcome: 'refused', reason: 'branch-checked-out' });
    expect(worktreeAddCalls(fixture)).toHaveLength(0);
    expect(fs.existsSync(fixture.worktreePath)).toBe(false);
    expect(git(otherPath, ['rev-parse', 'HEAD'])).toBe(fixture.head);
    expect(git(otherPath, ['symbolic-ref', '--short', 'HEAD'])).toBe(BRANCH);
    expect(git(otherPath, ['status', '--porcelain'])).toBe('');
  });

  it('refuses hostile, Proxy, throwing-getter, and non-conductor requests without running commands', async () => {
    const fixture = makeFixture();
    const base = validRequest(fixture);

    function withThrowingGetter(): unknown {
      const request = { ...base };
      Object.defineProperty(request, 'clonePath', {
        enumerable: true,
        get(): string {
          throw new Error('getter ran');
        },
      });
      return request;
    }
    function withReservedKey(name: '__proto__' | 'constructor' | 'prototype'): unknown {
      const request = { ...base };
      Object.defineProperty(request, name, { value: 'x', enumerable: true, configurable: true });
      return request;
    }
    const sparse = new Array<string>(3);
    sparse[0] = base.clonePath;
    sparse[2] = base.worktreePath;
    const lyingLength = { length: 1_000_000_000, 0: base.clonePath };

    const hostile: readonly { readonly name: string; readonly input: unknown }[] = [
      { name: 'null input', input: null },
      { name: 'undefined input', input: undefined },
      { name: 'primitive input', input: 42 },
      { name: 'array input', input: [base] },
      { name: 'throwing getter', input: withThrowingGetter() },
      { name: 'Proxy', input: new Proxy(base, { get() { throw new Error('trap ran'); } }) },
      { name: 'unknown key', input: { ...base, extra: true } },
      { name: '__proto__ key', input: withReservedKey('__proto__') },
      { name: 'constructor key', input: withReservedKey('constructor') },
      { name: 'prototype key', input: withReservedKey('prototype') },
      { name: 'number where string declared', input: { ...base, clonePath: 123 } },
      { name: 'string where number declared', input: { ...base, recordedHost: { ...validHost(), remotePort: '22' } } },
      { name: 'non-iterable where array declared', input: { ...base, recordedHost: { length: 1 } } },
      { name: 'sparse array inside array field', input: { ...base, recordedHost: sparse } },
      { name: 'array-like object with lying length', input: { ...base, clonePath: lyingLength } },
      { name: 'array-like object with enormous length', input: { ...base, recordedHost: { length: 2 ** 31 } } },
      { name: 'revoked Proxy', input: revoked(base) },
      { name: 'revoked Proxy as recordedHost', input: { ...base, recordedHost: revoked(validHost()) } },
      { name: 'revoked array Proxy as recordedHost', input: { ...base, recordedHost: revoked([]) } },
      { name: 'explicit undefined hostName', input: { ...base, recordedHost: { ...validHost(), hostName: undefined } } },
      { name: 'parent segment in worktreePath', input: { ...base, worktreePath: `${fixture.worktreeRoot}/../lane-1` } },
      { name: 'relative worktreePath', input: { ...base, worktreePath: 'lane-1' } },
      { name: 'worktreePath equal to the clone', input: { ...base, worktreePath: base.clonePath } },
      { name: 'worktreePath inside the clone', input: { ...base, worktreePath: `${base.clonePath}/lane-1` } },
      { name: 'explicit undefined recordedHost', input: { ...base, recordedHost: undefined } },
      { name: 'non-conductor branch main', input: { ...base, branch: 'main' } },
      { name: 'non-conductor branch feature/topic-1', input: { ...base, branch: 'feature/topic-1' } },
      { name: 'traversal branch', input: { ...base, branch: 'fleet/../evil' } },
      { name: 'uppercase expectedHead', input: { ...base, expectedHead: fixture.head.toUpperCase() } },
      { name: 'over-long path', input: { ...base, clonePath: `/${'a'.repeat(4096)}` } },
      { name: 'over-long branch', input: { ...base, branch: `fleet/${'a'.repeat(200)}` } },
    ];

    for (const entry of hostile) {
      const result = await fixture.adapter.checkoutExistingBranchWorktree(entry.input as never);
      expect(result, entry.name).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(fixture.recording.calls, entry.name).toHaveLength(0);
    }
    expect(fs.existsSync(fixture.worktreePath)).toBe(false);
  });

  it('refuses a request with too many keys without listing its keys', async () => {
    const fixture = makeFixture();
    const wide: Record<string, unknown> = { ...validRequest(fixture) };
    const wideHost: Record<string, unknown> = { ...validHost() };
    for (let index = 0; index < 100_000; index += 1) {
      wide[`key${String(index)}`] = index;
      wideHost[`key${String(index)}`] = index;
    }
    const listed = [
      vi.spyOn(Reflect, 'ownKeys'), vi.spyOn(Object, 'keys'), vi.spyOn(Object, 'getOwnPropertyNames'),
    ];
    let results: unknown[];
    let listedWide: boolean;
    try {
      results = [
        await fixture.adapter.checkoutExistingBranchWorktree(wide as never),
        await fixture.adapter.checkoutExistingBranchWorktree({
          ...validRequest(fixture),
          recordedHost: wideHost as never,
        }),
      ];
      listedWide = listed.some((spy) => spy.mock.calls.some(([value]) => value === wide || value === wideHost));
    } finally {
      listed.forEach((spy) => spy.mockRestore());
    }
    expect(results).toEqual([
      { outcome: 'refused', reason: 'invalid-request' },
      { outcome: 'refused', reason: 'invalid-request' },
    ]);
    expect(listedWide).toBe(false);
    expect(fixture.recording.calls).toHaveLength(0);
  });

  it('returns unknown without invoking getters or Proxy traps on hostile subprocess results', async () => {
    let observed = 0;
    const plain = { exitCode: 0, signal: null, stdout: '', stderr: '' };
    const withGetter = Object.defineProperty({ ...plain }, 'stdout', {
      enumerable: true,
      get() {
        observed += 1;
        throw new Error('getter ran');
      },
    });
    const proxied = new Proxy(plain, {
      get(_target, key) {
        // Awaiting any value asks for `then`; nothing else may be read.
        if (key === 'then') return undefined;
        observed += 1;
        throw new Error('trap ran');
      },
    });
    const hostile: Record<string, unknown> = {
      getter: withGetter, proxy: proxied, 'wrong type': { ...plain, stdout: 42 }, 'unknown key': { ...plain, extra: 1 },
    };
    for (const [name, result] of Object.entries(hostile)) {
      const fixture = makeFixture();
      let answered = false;
      at('tip', () => {
        answered = true;
        return result as CommandRunResult;
      })(fixture);
      expect(await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture)), name)
        .toEqual({ outcome: 'unknown' });
      expect(answered, name).toBe(true);
      expect(worktreeAddCalls(fixture), name).toHaveLength(0);
    }
    expect(observed).toBe(0);
  });

  it('refuses recordedHost missing required AttemptRunnerRecord fields before routing', async () => {
    const fixture = makeFixture();
    const routed: unknown[] = [];
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: (recorded) => {
        routed.push(recorded);
        return { ok: true, executor: fixture.recording };
      },
    });
    const malformedHosts: readonly unknown[] = [
      { kind: 'opencode' },
      { kind: 'agy', remotePort: null, host: null, agent: null, model: null },
      { kind: 'opencode', remotePort: 4099, host: 'lane-host', agent: 'lane', model: 'test-model' },
    ];
    for (const recordedHost of malformedHosts) {
      expect(await adapter.checkoutExistingBranchWorktree({
        ...validRequest(fixture),
        recordedHost: recordedHost as never,
      })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(routed).toHaveLength(0);
    expect(fixture.recording.calls).toHaveLength(0);
  });

  it('accepts a legacy alias runner block without a host name and routes it to the host resolver', async () => {
    const fixture = makeFixture();
    const routed: unknown[] = [];
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: (recorded) => {
        routed.push(recorded);
        return { ok: true, executor: fixture.recording };
      },
    });
    // `hostName` is optional: a legacy alias record names the host in `host`
    // alone, and resolving that alias is the host resolver's work.
    const legacyHost = {
      kind: 'opencode' as const,
      remotePort: 4099,
      host: 'lane-host',
      agent: 'lane',
      model: 'test-model',
      variant: null,
    };
    const withoutHostName = await adapter.checkoutExistingBranchWorktree({
      ...validRequest(fixture),
      recordedHost: legacyHost,
    });
    expect(withoutHostName).toEqual({ outcome: 'prepared' });
    expect(routed).toHaveLength(1);
    expect(routed[0]).toEqual(legacyHost);
    expect(git(fixture.worktreePath, ['rev-parse', 'HEAD'])).toBe(fixture.head);

    // A null host name is the same legacy shape and reaches the resolver as well.
    const nullHostName = { ...legacyHost, hostName: null };
    expect(await adapter.checkoutExistingBranchWorktree({
      ...validRequest(fixture),
      recordedHost: nullHostName,
    })).toEqual({ outcome: 'already-prepared' });
    expect(routed[1]).toEqual(nullHostName);
  });

  it('refuses an untrusted clone configuration before any other command', async () => {
    const fixture = makeFixture();
    git(fixture.clonePath, ['config', '--local', 'core.hooksPath', '/some/hooks']);

    const result = await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture));
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'clone-config-untrusted',
      keys: ['core.hookspath'],
    });
    expect(fixture.recording.calls).toHaveLength(1);
    expect(gitArgsOf(fixture.recording.calls[0]!.argv)).toEqual([
      'config', '-z', '--local', '--includes', '--name-only', '--list',
    ]);
    expect(fs.existsSync(fixture.worktreePath)).toBe(false);
  });

  it('runs every resume git read and worktree add with network, hooks, and fsmonitor disabled', async () => {
    const fixture = makeFixture();
    const result = await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture));
    expect(result).toEqual({ outcome: 'prepared' });

    const gitCalls = fixture.recording.calls.filter((call) => isGitCall(call.argv));
    expect(gitCalls.length).toBeGreaterThanOrEqual(5);
    for (const call of gitCalls) {
      expect(call.argv).toContain('GIT_ALLOW_PROTOCOL=none');
      expect(call.argv).toContain('GIT_NO_LAZY_FETCH=1');
      expect(call.argv).toContain('GIT_TERMINAL_PROMPT=0');
      expect(call.argv).toContain('core.hooksPath=/dev/null');
      expect(call.argv).toContain('core.fsmonitor=false');
      expect(call.options?.timeoutMs).toBe(GIT_TIMEOUT_MS);
      expect(call.options?.maxBufferBytes).toBe(REMOVAL_READ_MAX_BUFFER_BYTES);
    }
    for (const call of gitCalls.filter((call) => !gitArgsOf(call.argv).includes('config'))) {
      expect(call.argv).toContain('protocol.allow=never');
    }
    const readCalls = gitCalls.filter((call) =>
      !gitArgsOf(call.argv).includes('config') && !gitArgsOf(call.argv).includes('add'),
    );
    expect(readCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of readCalls) {
      expect(call.argv).toContain('--no-optional-locks');
    }

    const add = worktreeAddCalls(fixture);
    expect(add).toHaveLength(1);
    const addArgs = gitArgsOf(add[0]!.argv);
    expect(addArgs).toEqual(['worktree', 'add', fixture.worktreePath, BRANCH]);
    expect(add[0]!.argv).toContain('protocol.allow=never');
    expect(addArgs).not.toContain('-b');
    expect(addArgs).not.toContain('--force');

    const statusCalls = gitCalls.filter((call) => gitArgsOf(call.argv).includes('status'));
    expect(statusCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of statusCalls) {
      expect(gitArgsOf(call.argv)).toContain('--ignore-submodules=dirty');
      expect(gitArgsOf(call.argv)).toContain('--untracked-files=all');
    }
  });

  it('records the recordedHost route and accepts null recordedHost', async () => {
    const fixture = makeFixture();
    const routed: string[] = [];
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: (recorded) => {
        routed.push(recorded?.host ?? 'none');
        return { ok: true, executor: fixture.recording };
      },
    });
    const request = { ...validRequest(fixture), recordedHost: validHost() };
    expect(await adapter.checkoutExistingBranchWorktree(request)).toEqual({ outcome: 'prepared' });
    expect(routed).toHaveLength(1);
    expect(routed[0]).toContain('lane-host');
    expect(git(fixture.worktreePath, ['rev-parse', 'HEAD'])).toBe(fixture.head);

    const withNull = makeFixture();
    const nullHost = new WorkspaceAdapter({
      executor: withNull.recording,
      executorForRecordedHost: () => ({ ok: false, reason: 'unexpected' }),
    });
    expect(await nullHost.checkoutExistingBranchWorktree({
      ...validRequest(withNull),
      recordedHost: null,
    })).toEqual({ outcome: 'prepared' });
    expect(git(withNull.worktreePath, ['rev-parse', 'HEAD'])).toBe(withNull.head);

    // The same resolver refusing a named host leaves the question unanswered.
    const callsBefore = withNull.recording.calls.length;
    expect(await nullHost.checkoutExistingBranchWorktree({
      ...validRequest(withNull),
      recordedHost: validHost(),
    })).toEqual({ outcome: 'unknown' });
    expect(withNull.recording.calls).toHaveLength(callsBefore);
  });
});

function validHost() {
  return {
    kind: 'opencode' as const,
    remotePort: 4099,
    host: 'lane-host',
    hostName: 'lane-host',
    agent: 'lane',
    model: 'test-model',
    variant: null,
  };
}
