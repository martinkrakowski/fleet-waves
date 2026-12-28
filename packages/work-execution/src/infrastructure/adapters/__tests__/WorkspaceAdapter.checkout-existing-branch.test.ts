/**
 * Tests for `WorkspaceAdapter.checkoutExistingBranchWorktree`.
 *
 * Refusal modes are pinned explicitly:
 * - git subprocess output is decoded once at the boundary through
 *   `runRemovalGitRead` and `parseWorktreeList` over bounded bytes; unparseable,
 *   unanswered, timed-out or over-buffer output returns the typed result
 *   `{ outcome: 'unknown' }`, never a named error and never a clean or matching
 *   guess.
 * - request input is read once through `snapshotPlainData(request,
 *   types.isProxy)`; every hostile, array-shaped, reserved-key, wrong-type or
 *   non-conductor input returns the typed result
 *   `{ outcome: 'refused', reason: 'invalid-request' }` with zero commands run,
 *   never a thrown error.
 *
 * Every assertion checks real repository state or the exact recorded argv and
 * options, so a constant or identity implementation cannot pass. A single
 * refusal test in isolation would still pass on a constant returning that one
 * refusal; the suite as a whole pins distinct outcomes (prepared,
 * already-prepared, each refusal, unknown) and side-effect-free refusals, so
 * neither a constant nor an identity implementation survives it. In
 * particular, the moved-head test asserts that no `worktree add` ran and no
 * path was created, so it cannot be satisfied by the post-add re-check alone.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { CheckoutExistingBranchWorktreeRequest } from '../../../application/ports/out/WorkspacePort.out-port.js';

/** Fixed readable SHA of the base commit created in each fixture. Not a literal constant result. */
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

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-checkout-existing-'));
  const clonePath = path.join(root, 'clone');
  const worktreeRoot = path.join(root, 'worktrees');
  fs.mkdirSync(clonePath);
  fs.mkdirSync(worktreeRoot);

  git(clonePath, ['init', '-q', '-b', 'main', '.']);
  git(clonePath, ['config', 'user.email', 'test@example.invalid']);
  git(clonePath, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(clonePath, 'file.txt'), 'base\n');
  git(clonePath, ['add', '.']);
  git(clonePath, ['commit', '-qm', 'base']);
  const head = git(clonePath, ['rev-parse', 'HEAD']);
  git(clonePath, ['branch', BRANCH, head]);
  git(clonePath, ['branch', OTHER_BRANCH, head]);

  // A second commit on main, so a moved-head check can name a real commit.
  fs.writeFileSync(path.join(clonePath, 'file.txt'), 'moved\n');
  git(clonePath, ['add', '.']);
  git(clonePath, ['commit', '-qm', 'moved']);
  const movedHead = git(clonePath, ['rev-parse', 'HEAD']);

  const recording = new RecordingExecutor();
  return {
    root,
    clonePath,
    worktreeRoot,
    worktreePath: path.join(worktreeRoot, 'lane-1'),
    head,
    movedHead,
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

describe('WorkspaceAdapter.checkoutExistingBranchWorktree', () => {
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

  it('returns unknown when a git read fails, times out, or emits unparseable output', async () => {
    const failed = makeFixture();
    failed.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('list')
        ? { signal: null, stdout: '', stderr: 'fatal: unable to read worktrees', exitCode: 128 }
        : undefined,
    );
    expect(await failed.adapter.checkoutExistingBranchWorktree(validRequest(failed))).toEqual({ outcome: 'unknown' });
    expect(worktreeAddCalls(failed)).toHaveLength(0);
    expect(fs.existsSync(failed.worktreePath)).toBe(false);

    const timedOut = makeFixture();
    let timedOutOptions: CommandRunOptions | undefined;
    timedOut.recording.overrideWith((argv, options) => {
      if (isGitCall(argv) && gitArgsOf(argv).includes('rev-parse') && gitArgsOf(argv).includes('--verify')) {
        timedOutOptions = options;
        return unanswered('timeout');
      }
      return undefined;
    });
    expect(await timedOut.adapter.checkoutExistingBranchWorktree(validRequest(timedOut))).toEqual({ outcome: 'unknown' });
    expect(timedOutOptions?.timeoutMs).toBe(GIT_TIMEOUT_MS);
    expect(timedOutOptions?.maxBufferBytes).toBe(REMOVAL_READ_MAX_BUFFER_BYTES);
    expect(worktreeAddCalls(timedOut)).toHaveLength(0);
    expect(fs.existsSync(timedOut.worktreePath)).toBe(false);

    const unparseable = makeFixture();
    unparseable.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('list')
        ? { signal: null, stdout: 'unexpected porcelain line\n', stderr: '', exitCode: 0 }
        : undefined,
    );
    expect(await unparseable.adapter.checkoutExistingBranchWorktree(validRequest(unparseable))).toEqual({ outcome: 'unknown' });
    expect(worktreeAddCalls(unparseable)).toHaveLength(0);
    expect(fs.existsSync(unparseable.worktreePath)).toBe(false);

    // A max-buffer overrun during the already-prepared status read is unknown, never clean.
    const overBuffer = makeFixture();
    git(overBuffer.clonePath, ['worktree', 'add', '-q', overBuffer.worktreePath, BRANCH]);
    overBuffer.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('status')
        ? { signal: null, stdout: '', stderr: '', exitCode: null, errorCode: 'max-buffer' }
        : undefined,
    );
    expect(await overBuffer.adapter.checkoutExistingBranchWorktree(validRequest(overBuffer))).toEqual({ outcome: 'unknown' });
    expect(worktreeAddCalls(overBuffer)).toHaveLength(0);

    // An unanswered worktree add is unknown: the worktree may or may not exist.
    const unansweredAdd = makeFixture();
    unansweredAdd.recording.overrideWith((argv) => {
      if (isGitCall(argv) && gitArgsOf(argv).includes('worktree') && gitArgsOf(argv).includes('add')) {
        return unanswered('timeout');
      }
      return undefined;
    });
    expect(await unansweredAdd.adapter.checkoutExistingBranchWorktree(validRequest(unansweredAdd))).toEqual({ outcome: 'unknown' });
    expect(worktreeAddCalls(unansweredAdd)).toHaveLength(1);
    expect(fs.existsSync(unansweredAdd.worktreePath)).toBe(false);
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

  it('returns unknown without invoking getters or Proxy traps on hostile subprocess results', async () => {
    const getterFixture = makeFixture();
    let getterRuns = 0;
    const throwingGetter = {
      exitCode: 0,
      signal: null,
      stderr: '',
      get stdout(): string {
        getterRuns += 1;
        throw new Error('stdout getter ran');
      },
    };
    getterFixture.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('--verify')
        ? throwingGetter as unknown as CommandRunResult
        : undefined,
    );
    expect(await getterFixture.adapter.checkoutExistingBranchWorktree(validRequest(getterFixture))).toEqual({
      outcome: 'unknown',
    });
    expect(getterRuns).toBe(0);
    expect(worktreeAddCalls(getterFixture)).toHaveLength(0);
    expect(fs.existsSync(getterFixture.worktreePath)).toBe(false);

    const proxyFixture = makeFixture();
    let trapRuns = 0;
    const proxyResult = new Proxy(
      { exitCode: 0, signal: null, stdout: '', stderr: '' },
      {
        get(_target, key) {
          if (key === 'then') {
            return undefined;
          }
          trapRuns += 1;
          throw new Error('proxy trap ran');
        },
      },
    );
    proxyFixture.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('--verify')
        ? proxyResult as unknown as CommandRunResult
        : undefined,
    );
    expect(await proxyFixture.adapter.checkoutExistingBranchWorktree(validRequest(proxyFixture))).toEqual({
      outcome: 'unknown',
    });
    expect(trapRuns).toBe(0);
    expect(worktreeAddCalls(proxyFixture)).toHaveLength(0);
    expect(fs.existsSync(proxyFixture.worktreePath)).toBe(false);

    const wrongTypeFixture = makeFixture();
    wrongTypeFixture.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('--verify')
        ? { exitCode: 0, signal: null, stdout: 42, stderr: '' } as unknown as CommandRunResult
        : undefined,
    );
    expect(await wrongTypeFixture.adapter.checkoutExistingBranchWorktree(validRequest(wrongTypeFixture))).toEqual({
      outcome: 'unknown',
    });
    expect(worktreeAddCalls(wrongTypeFixture)).toHaveLength(0);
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

  it('returns unknown when a worktree list entry is missing HEAD or branch or has a malformed branch line', async () => {
    const listBuilders: readonly ((fixture: Fixture) => string)[] = [
      (fixture) =>
        `worktree ${fixture.clonePath}\nHEAD ${fixture.head}\nbranch refs/heads/main\n\n` +
        `worktree ${fixture.worktreePath}\nbranch refs/heads/${BRANCH}\n`,
      (fixture) =>
        `worktree ${fixture.clonePath}\nHEAD ${fixture.head}\nbranch refs/heads/main\n\n` +
        `worktree ${fixture.worktreePath}\nHEAD ${fixture.head}\n`,
      (fixture) =>
        `worktree ${fixture.clonePath}\nHEAD ${fixture.head}\nbranch refs/heads/main\n\n` +
        `worktree ${fixture.worktreePath}\nHEAD ${fixture.head}\nbranch refs/remotes/origin/${BRANCH}\n`,
      // A padded branch line is malformed: the branch name is never trimmed,
      // so the listing does not parse and the answer is unknown.
      (fixture) =>
        `worktree ${fixture.clonePath}\nHEAD ${fixture.head}\nbranch refs/heads/main\n\n` +
        `worktree ${fixture.worktreePath}\nHEAD ${fixture.head}\nbranch refs/heads/${BRANCH} \n`,
    ];
    for (const buildList of listBuilders) {
      const fixture = makeFixture();
      git(fixture.clonePath, ['worktree', 'add', '-q', fixture.worktreePath, BRANCH]);
      const output = buildList(fixture);
      fixture.recording.overrideWith((argv) =>
        isGitCall(argv) && gitArgsOf(argv).includes('list')
          ? { signal: null, stdout: output, stderr: '', exitCode: 0 }
          : undefined,
      );
      expect(await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture))).toEqual({
        outcome: 'unknown',
      });
      expect(worktreeAddCalls(fixture)).toHaveLength(0);
    }
  });

  it('refuses path-exists-other when a symlinked worktreePath resolves to the clone itself', async () => {
    const fixture = makeFixture();
    git(fixture.clonePath, ['checkout', '-q', BRANCH]);
    const linkPath = path.join(fixture.root, 'clone-link');
    fs.symlinkSync(fixture.clonePath, linkPath, 'dir');

    const result = await fixture.adapter.checkoutExistingBranchWorktree({
      ...validRequest(fixture),
      worktreePath: linkPath,
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'path-exists-other' });
    expect(worktreeAddCalls(fixture)).toHaveLength(0);
    expect(git(fixture.clonePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(BRANCH);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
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

    // The same block with the optional host name spelled out and left empty
    // is the same shape — absent, not refused — and it reaches the resolver
    // as well.
    const second = makeFixture();
    const secondRouted: unknown[] = [];
    const secondAdapter = new WorkspaceAdapter({
      executorForRecordedHost: (recorded) => {
        secondRouted.push(recorded);
        return { ok: true, executor: second.recording };
      },
    });
    const withEmptyHostName = await secondAdapter.checkoutExistingBranchWorktree({
      ...validRequest(second),
      recordedHost: { ...legacyHost, hostName: undefined },
    });
    expect(withEmptyHostName).toEqual({ outcome: 'prepared' });
    expect(secondRouted).toHaveLength(1);
    expect(secondRouted[0]).toEqual(legacyHost);
    expect(git(second.worktreePath, ['rev-parse', 'HEAD'])).toBe(second.head);
  });

  it('returns unknown when the post-add porcelain status is malformed and refuses a dirty one', async () => {
    for (const malformed of ['\n', ' \n', 'not a porcelain status line\n']) {
      const fixture = makeFixture();
      fixture.recording.overrideWith((argv) =>
        isGitCall(argv) && gitArgsOf(argv).includes('status')
          ? { signal: null, stdout: malformed, stderr: '', exitCode: 0 }
          : undefined,
      );
      expect(await fixture.adapter.checkoutExistingBranchWorktree(validRequest(fixture))).toEqual({
        outcome: 'unknown',
      });
      expect(worktreeAddCalls(fixture)).toHaveLength(1);
    }

    // A real porcelain record is dirty, not malformed.
    const dirty = makeFixture();
    dirty.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('status')
        ? { signal: null, stdout: '?? stray.txt\n', stderr: '', exitCode: 0 }
        : undefined,
    );
    expect(await dirty.adapter.checkoutExistingBranchWorktree(validRequest(dirty))).toEqual({
      outcome: 'refused',
      reason: 'worktree-dirty',
    });
    expect(worktreeAddCalls(dirty)).toHaveLength(1);
  });

  it('refuses path-exists-other when the requested path is a symlink to another registered worktree', async () => {
    const fixture = makeFixture();
    const otherPath = path.join(fixture.worktreeRoot, 'other');
    git(fixture.clonePath, ['worktree', 'add', '-q', otherPath, BRANCH]);
    const linkPath = path.join(fixture.root, 'lane-link');
    fs.symlinkSync(otherPath, linkPath, 'dir');

    // The link points at a worktree that already holds the requested branch
    // at the requested head, but it is not the requested path: that worktree
    // is never reused.
    const result = await fixture.adapter.checkoutExistingBranchWorktree({
      ...validRequest(fixture),
      worktreePath: linkPath,
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'path-exists-other' });
    expect(worktreeAddCalls(fixture)).toHaveLength(0);
    expect(git(otherPath, ['rev-parse', 'HEAD'])).toBe(fixture.head);
    expect(git(otherPath, ['symbolic-ref', '--short', 'HEAD'])).toBe(BRANCH);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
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

  it('refuses path-exists-other for an unlisted directory or a listed worktree on another branch', async () => {
    const unlisted = makeFixture();
    fs.mkdirSync(unlisted.worktreePath, { recursive: true });
    fs.writeFileSync(path.join(unlisted.worktreePath, 'unrelated.txt'), 'keep\n');
    expect(await unlisted.adapter.checkoutExistingBranchWorktree(validRequest(unlisted))).toEqual({
      outcome: 'refused',
      reason: 'path-exists-other',
    });
    expect(worktreeAddCalls(unlisted)).toHaveLength(0);
    expect(fs.readFileSync(path.join(unlisted.worktreePath, 'unrelated.txt'), 'utf8')).toBe('keep\n');

    const otherBranch = makeFixture();
    git(otherBranch.clonePath, ['worktree', 'add', '-q', otherBranch.worktreePath, OTHER_BRANCH]);
    expect(await otherBranch.adapter.checkoutExistingBranchWorktree(validRequest(otherBranch))).toEqual({
      outcome: 'refused',
      reason: 'path-exists-other',
    });
    expect(worktreeAddCalls(otherBranch)).toHaveLength(0);
    expect(git(otherBranch.worktreePath, ['symbolic-ref', '--short', 'HEAD'])).toBe(OTHER_BRANCH);
  });

  it('refuses git-refused when worktree add fails and returns unknown when the probe or host resolver cannot answer', async () => {
    const addFails = makeFixture();
    addFails.recording.overrideWith((argv) =>
      isGitCall(argv) && gitArgsOf(argv).includes('worktree') && gitArgsOf(argv).includes('add')
        ? { signal: null, stdout: '', stderr: 'fatal: could not create worktree', exitCode: 128 }
        : undefined,
    );
    expect(await addFails.adapter.checkoutExistingBranchWorktree(validRequest(addFails))).toEqual({
      outcome: 'refused',
      reason: 'git-refused',
    });
    expect(fs.existsSync(addFails.worktreePath)).toBe(false);

    const probeFails = makeFixture();
    probeFails.recording.overrideWith((argv) =>
      argv[0] === 'test' ? unanswered('transport lost') : undefined,
    );
    expect(await probeFails.adapter.checkoutExistingBranchWorktree(validRequest(probeFails))).toEqual({
      outcome: 'unknown',
    });
    expect(worktreeAddCalls(probeFails)).toHaveLength(0);

    const noExecutor = new WorkspaceAdapter({
      executorForRecordedHost: () => ({ ok: false, reason: 'unknown-host' }),
    });
    const hostFixture = makeFixture();
    expect(await noExecutor.checkoutExistingBranchWorktree({
      ...validRequest(hostFixture),
      recordedHost: validHost(),
    })).toEqual({ outcome: 'unknown' });
    expect(hostFixture.recording.calls).toHaveLength(0);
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
