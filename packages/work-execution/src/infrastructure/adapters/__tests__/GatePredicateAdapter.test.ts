// GatePredicateAdapter tests — plan S2b.
/**
 * Covers GatePredicateAdapter over a scripted CommandExecutorPort: the
 * commit predicate (head, ancestor, count, clean tree), the lane diff check
 * through an injected laneDiffCheckFor, and fixed argv commands with their
 * declared coverage. Output never leaks into results.
 */

import { createHash, createHmac } from 'node:crypto';
import { CLONE_GIT_CONFIG_PINS, RECORDED_OBJECTS_GIT_ENV_VARS } from '../GitClonePinning.helper.js';
import { describe, expect, it, vi } from 'vitest';

import {
  GatePredicateAdapter,
  boundedRedactedOutputTail,
  fixedNoExitCause,
  predicateCacheKey,
} from '../GatePredicateAdapter.adapter.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import { hardenedGitArgv } from '../LaneDiffCheckAdapter.adapter.js';
import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import type {
  GatePredicateAdapterOptions,
  GateRelayTrustedRoots,
} from '../GatePredicateAdapter.adapter.js';
import type {
  EvaluateGatePredicatesRequest,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  LaneDiffCheckPort,
  LaneDiffCheckRequest,
  LaneDiffCheckResult,
  LaneDiffFinding,
} from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';
import type { RunnerForAttemptHostSpec } from '../ConfirmRecordedHost.js';
import { GATE_COVERAGE_READER_UNIT_KINDS } from '../../../domain/value-objects/AcceptanceSpec.vo.js';
import { COVERAGE_READER_UNIT_KINDS } from '@fleet/evidence-and-acceptance';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const WORKTREE = '/lanes/w1';

const REQUEST: EvaluateGatePredicatesRequest = {
  attemptId: 'attempt-1',
  worktreePath: WORKTREE,
  runner: null,
  baseCommit: BASE,
  candidateHeadSha: HEAD,
  allowedPathPrefixes: ['src'],
  spec: {
    commitRequired: true,
    diffCheck: true,
    commands: [{ argv: ['corepack', 'yarn', 'build'] }],
  },
};

class ScriptedExecutor implements CommandExecutorPort {
  readonly argvRecords: string[][] = [];

  constructor(
    private readonly script: (argv: readonly string[]) => Partial<CommandRunResult>,
  ) {}

  async run(
    argv: readonly string[],
    _options?: CommandRunOptions,
  ): Promise<CommandRunResult> {
    this.argvRecords.push([...argv]);
    return {
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      ...this.script(argv),
    };
  }
}

class FakeLaneDiffCheck implements LaneDiffCheckPort {
  calls = 0;
  readonly requests: LaneDiffCheckRequest[] = [];

  constructor(private readonly result: LaneDiffCheckResult) {}

  async checkLaneDiff(request: LaneDiffCheckRequest): Promise<LaneDiffCheckResult> {
    this.calls += 1;
    this.requests.push(request);
    return this.result;
  }
}

function gitSubcommand(argv: readonly string[]): string | null {
  for (const sub of ['rev-parse', 'merge-base', 'rev-list', 'status']) {
    if (argv.includes(sub)) {
      return sub;
    }
  }
  return null;
}

function happyGit(argv: readonly string[]): Partial<CommandRunResult> {
  const sub = gitSubcommand(argv);
  if (sub === 'rev-parse') {
    return { stdout: HEAD + '\n' };
  }
  if (sub === 'merge-base') {
    return { exitCode: 0 };
  }
  if (sub === 'rev-list') {
    return { stdout: '2\n' };
  }
  if (sub === 'status') {
    return { stdout: '' };
  }
  return { exitCode: 0 };
}

function makeAdapter(
  script: (argv: readonly string[]) => Partial<CommandRunResult>,
  options: Partial<GatePredicateAdapterOptions> = {},
  diff: LaneDiffCheckResult = { outcome: 'clean' },
  hostSpec?: RunnerForAttemptHostSpec,
): { adapter: GatePredicateAdapter; executor: ScriptedExecutor; fakeDiff: FakeLaneDiffCheck } {
  const executor = new ScriptedExecutor(script);
  const fakeDiff = new FakeLaneDiffCheck(diff);
  let now = 0;
  const adapter = new GatePredicateAdapter({
    executorForRecordedHost: () =>
      hostSpec === undefined
        ? { ok: true, executor }
        : { ok: true, executor, hostSpec },
    laneDiffCheckFor: () => fakeDiff,
    nowMs: () => {
      now += 1;
      return now;
    },
    ...options,
  });
  return { adapter, executor, fakeDiff };
}

function evaluatedResults(
  result: Awaited<ReturnType<GatePredicateAdapter['evaluateGatePredicates']>>,
) {
  expect(result.outcome).toBe('evaluated');
  if (result.outcome !== 'evaluated') {
    throw new Error('expected evaluated');
  }
  return result.results;
}

const RELAY_BARE_PATH = "/srv/repos/fleet.git";
const RELAY_WORKTREE_ROOT = "/srv/gates";
const RELAY_HOST = "relay-solstice";
const RELAY_TRUSTED_ROOTS = {
  bareRoots: ["/srv/repos"],
  worktreeRoots: ["/srv/gates"],
};
const RELAY_RUNNER = {
  kind: "opencode",
  remotePort: 4096,
  host: RELAY_HOST,
  hostName: "relay",
  agent: null,
  model: null,
  variant: null,
};
const AGY_RUNNER = {
  kind: "agy",
  remotePort: null,
  host: "agy-container",
  hostName: "agy",
  agent: null,
  model: null,
  variant: null,
};

interface RelayScriptOptions {
  readonly addError?: boolean;
  readonly addExitCode?: number;
  readonly catFileError?: boolean;
  readonly catFileExitCode?: number;
  readonly exists?: boolean;
  readonly listOutput?: string;
  readonly probeError?: boolean;
  readonly probeExitCode?: number;
  readonly removeError?: boolean;
  readonly removeExitCode?: number;
  readonly revParseOutput?: string;
  readonly symbolicRefExitCode?: number;
  readonly symlink?: boolean;
  readonly pollFinished?: boolean;
}

interface RelayScriptState {
  detachedPath: string | undefined;
  exists: boolean;
  pollFinished: boolean;
  removed: boolean;
}

/** A relay fake that answers the worktree lifecycle and the ordinary gate commands. */
function relayHappyScript(options: RelayScriptOptions = {}): {
  readonly state: RelayScriptState;
  readonly script: (argv: readonly string[]) => Partial<CommandRunResult>;
} {
  const state: RelayScriptState = {
    detachedPath: undefined,
    exists: options.exists === true,
    pollFinished: options.pollFinished === true,
    removed: false,
  };
  const script = (argv: readonly string[]): Partial<CommandRunResult> => {
    if (argv[0] === "test") {
      if (argv.includes("-L")) {
        return { exitCode: options.symlink === true ? 0 : 1 };
      }
      if (argv.includes("-d")) {
        return { exitCode: 0 };
      }
      if (argv.includes("-e")) {
        if (options.probeError === true) {
          return { exitCode: null, error: "probe failed", errorCode: "spawn-error" };
        }
        return { exitCode: options.probeExitCode ?? (state.exists ? 0 : 1) };
      }
    }
    if (argv.includes("cat-file")) {
      if (options.catFileError === true) {
        return { exitCode: null, error: "cat-file failed", errorCode: "spawn-error" };
      }
      return { exitCode: options.catFileExitCode ?? 0 };
    }
    if (argv.includes("worktree")) {
      if (argv.includes("add")) {
        const detachIndex = argv.indexOf("--detach");
        state.detachedPath =
          detachIndex < 0 ? undefined : argv[detachIndex + 1];
        if ((options.addExitCode ?? 0) === 0 && options.addError !== true) {
          state.exists = true;
        }
        if (options.addError === true) {
          return { exitCode: null, error: "add failed", errorCode: "timeout" };
        }
        return { exitCode: options.addExitCode ?? 0 };
      }
      if (argv.includes("list")) {
        return {
          exitCode: 0,
          stdout:
            options.listOutput ??
            (state.detachedPath === undefined
              ? ""
              : `worktree ${state.detachedPath}\nHEAD ${HEAD}\ndetached\n\n`),
        };
      }
      if (argv.includes("remove")) {
        state.removed = true;
        if ((options.removeExitCode ?? 0) === 0 && options.removeError !== true) {
          state.exists = false;
        }
        if (options.removeError === true) {
          return { exitCode: null, error: "remove failed", errorCode: "timeout" };
        }
        return { exitCode: options.removeExitCode ?? 0 };
      }
    }
    if (argv.includes("rev-parse")) {
      return { exitCode: 0, stdout: options.revParseOutput ?? HEAD + "\n" };
    }
    if (argv.includes("symbolic-ref")) {
      return { exitCode: options.symbolicRefExitCode ?? 1 };
    }
    if (argv[0] === "sh" && argv[3] === "fleet-gate-status") {
      return { exitCode: 1 };
    }
    if (argv[0] === "sh" && argv[3] === "fleet-gate-poll") {
      const started = 1_700_000_000;
      if (!state.pollFinished) {
        return { exitCode: 0, stdout: `RUNNING ${started} ${started + 60}\n` };
      }
      const jobRef = argv[5] ?? "";
      const ended = started + 5;
      const mac = createHmac("sha256", "d".repeat(64))
        .update(`${jobRef}|0|${ended}`)
        .digest("hex");
      return {
        exitCode: 0,
        stdout: `FINISHED ${started} ${ended} 0 ${ended} ${mac}\n`,
      };
    }
    if (argv[0] === "tail") {
      return { exitCode: 0, stdout: "" };
    }
    return happyGit(argv);
  };
  return { state, script };
}

function relayRequest(
  extra: Record<string, unknown> = {},
): EvaluateGatePredicatesRequest {
  return {
    ...REQUEST,
    worktreePath: "/container/attempt",
    runner: AGY_RUNNER,
    relay: {
      runner: RELAY_RUNNER,
      barePath: RELAY_BARE_PATH,
      worktreeRoot: RELAY_WORKTREE_ROOT,
    },
    ...extra,
  } as unknown as EvaluateGatePredicatesRequest;
}

function expectedDetachedPath(request: EvaluateGatePredicatesRequest): string {
  const suffix = createHash("sha256")
    .update(
      request.attemptId +
        "\0" +
        request.candidateHeadSha +
        "\0" +
        String(request.jobKey ?? ""),
    )
    .digest("hex")
    .slice(0, 24);
  return `${RELAY_WORKTREE_ROOT}/pf-gate-${suffix}`;
}

interface RelayHarnessOptions {
  readonly detached?: boolean;
  readonly relayResolution?: "ok" | "refused";
  readonly trustedRoots?: GateRelayTrustedRoots;
}

function makeRelayHarness(
  script: (argv: readonly string[]) => Partial<CommandRunResult>,
  options: RelayHarnessOptions = {},
): {
  readonly adapter: GatePredicateAdapter;
  readonly agyExecutor: ScriptedExecutor;
  readonly executor: ScriptedExecutor;
  readonly fakeDiff: FakeLaneDiffCheck;
  readonly resolverCalls: unknown[];
} {
  const agyExecutor = new ScriptedExecutor(() => ({ exitCode: 0 }));
  const executor = new ScriptedExecutor(script);
  const fakeDiff = new FakeLaneDiffCheck({ outcome: "clean" });
  const resolverCalls: unknown[] = [];
  let now = 0;
  const wiring: GatePredicateAdapterOptions = {
    executorForRecordedHost: (runner) => {
      resolverCalls.push(runner);
      if (runner?.hostName === "agy") {
        return { ok: true, executor: agyExecutor };
      }
      if (runner?.hostName !== "relay") {
        return { ok: false, reason: "unknown relay host" };
      }
      if (options.relayResolution === "refused") {
        return { ok: false, reason: "relay host is unavailable" };
      }
      return {
        ok: true,
        executor,
        hostSpec: {
          transport: "ssh",
          runner: {
            kind: "opencode",
            port: 4096,
            gateSlot: { path: "/usr/local/bin/gate-slot", slots: 2 },
          },
        },
      };
    },
    laneDiffCheckFor: () => fakeDiff,
    nowMs: () => {
      now += 1;
      return now;
    },
    trustedRelayRoots: options.trustedRoots ?? RELAY_TRUSTED_ROOTS,
    ...(options.detached === true
      ? {
          detachedGateJobs: true,
          detachedGateJobOptions: { root: "/state/gate-jobs" },
          gateSettleMs: 0,
          gateSleep: async () => undefined,
        }
      : {}),
  };
  const adapter = new GatePredicateAdapter(wiring);
  return { adapter, agyExecutor, executor, fakeDiff, resolverCalls };
}

describe("GatePredicateAdapter", () => {
  it("passes when every predicate passes", async () => {
    const { adapter, executor, fakeDiff } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { exitCode: 0 };
      }
      return happyGit(argv);
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results).toEqual([
      {
        name: 'commit',
        kind: 'commit',
        verdict: 'pass',
        exitCode: null,
        durationMs: expect.any(Number),
        detail: 'head ' + HEAD + ', 2 commit(s) since the base',
      },
      {
        name: 'diff-check',
        kind: 'diff-check',
        verdict: 'pass',
        exitCode: null,
        durationMs: expect.any(Number),
        detail: 'clean',
      },
      {
        name: 'command 1: corepack yarn build',
        kind: 'command',
        verdict: 'pass',
        exitCode: 0,
        durationMs: expect.any(Number),
        detail: 'exit 0',
      },
    ]);
    expect(fakeDiff.calls).toBe(1);
    expect(executor.argvRecords.filter((argv) => argv[0] === 'sh')).toEqual([
      ['sh', '-c', 'cd -- "$1" && shift && exec "$@"', 'fleet-gate', WORKTREE, 'corepack', 'yarn', 'build'],
    ]);
    for (const argv of executor.argvRecords.filter((record) => record.includes('git'))) {
      expect(argv.slice(0, 1 + RECORDED_OBJECTS_GIT_ENV_VARS.length + 3 + CLONE_GIT_CONFIG_PINS.length)).toEqual([
        'env',
        ...RECORDED_OBJECTS_GIT_ENV_VARS,
        'git',
        '-C',
        WORKTREE,
        ...CLONE_GIT_CONFIG_PINS,
      ]);
    }
  });

  it('fails when the worktree head is not the candidate head and skips the rest', async () => {
    const { adapter, executor, fakeDiff } = makeAdapter((argv) => {
      if (gitSubcommand(argv) === 'rev-parse') {
        return { stdout: 'c'.repeat(40) + '\n' };
      }
      return { exitCode: 0 };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({
      name: 'commit',
      verdict: 'fail',
      detail: 'HEAD is not the candidate commit',
    });
    expect(results[1]).toEqual({
      name: 'diff-check',
      kind: 'diff-check',
      verdict: 'skipped',
      exitCode: null,
      durationMs: 0,
      detail: 'skipped (commit)',
    });
    expect(results[2]).toMatchObject({
      name: 'command 1: corepack yarn build',
      kind: 'command',
      verdict: 'skipped',
      detail: 'skipped (commit)',
    });
    expect(fakeDiff.calls).toBe(0);
    expect(executor.argvRecords.some((argv) => argv[0] === 'sh')).toBe(false);
  });

  it('fails when rev-parse prints the candidate commit id but exits 1', async () => {
    const { adapter } = makeAdapter((argv) => {
      if (gitSubcommand(argv) === 'rev-parse') {
        return { exitCode: 1, stdout: HEAD + '\n' };
      }
      return { exitCode: 0 };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({
      name: 'commit',
      verdict: 'fail',
      detail: 'HEAD is not the candidate commit',
    });
  });

  it('never includes rev-parse stdout in a HEAD mismatch detail', async () => {
    const sentinel = 'SENTINEL-REV-PARSE-STDOUT-789';
    const { adapter } = makeAdapter((argv) => {
      if (gitSubcommand(argv) === 'rev-parse') {
        return { exitCode: 0, stdout: sentinel + '\n' };
      }
      return { exitCode: 0 };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({
      name: 'commit',
      verdict: 'fail',
      detail: 'HEAD is not the candidate commit',
    });
    expect(results[0].detail).not.toContain(sentinel);
    for (const result of results) {
      expect(result.detail).not.toContain(sentinel);
    }
  });

  it('fails the commit predicate when there is no commit since the base', async () => {
    const { adapter } = makeAdapter((argv) => {
      const sub = gitSubcommand(argv);
      if (sub === 'rev-parse') {
        return { stdout: HEAD + '\n' };
      }
      if (sub === 'merge-base') {
        return { exitCode: 0 };
      }
      if (sub === 'rev-list') {
        return { stdout: '0\n' };
      }
      return { stdout: '' };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({ name: 'commit', verdict: 'fail', detail: 'no commit since the base' });
  });

  it('fails the commit predicate when the commit count has trailing text', async () => {
    const { adapter } = makeAdapter((argv) => {
      const sub = gitSubcommand(argv);
      if (sub === 'rev-parse') {
        return { stdout: HEAD + '\n' };
      }
      if (sub === 'merge-base') {
        return { exitCode: 0 };
      }
      if (sub === 'rev-list') {
        return { stdout: '1 unexpected\n' };
      }
      return { stdout: '' };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({ name: 'commit', verdict: 'fail', detail: 'no commit since the base' });
  });

  it('fails the commit predicate on uncommitted changes', async () => {
    const { adapter } = makeAdapter((argv) => {
      const sub = gitSubcommand(argv);
      if (sub === 'rev-parse') {
        return { stdout: HEAD + '\n' };
      }
      if (sub === 'merge-base') {
        return { exitCode: 0 };
      }
      if (sub === 'rev-list') {
        return { stdout: '2\n' };
      }
      if (sub === 'status') {
        return { stdout: ' M src/a.ts\n' };
      }
      return { exitCode: 0 };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({
      name: 'commit',
      verdict: 'fail',
      detail: 'uncommitted changes in the worktree',
    });
  });

  it('fails the commit predicate when the base is not an ancestor', async () => {
    const { adapter } = makeAdapter((argv) => {
      const sub = gitSubcommand(argv);
      if (sub === 'rev-parse') {
        return { stdout: HEAD + '\n' };
      }
      if (sub === 'merge-base') {
        return { exitCode: 1 };
      }
      return { exitCode: 0 };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({
      name: 'commit',
      verdict: 'fail',
      detail: 'base is not an ancestor of the candidate head',
    });
  });

  it('reports unknown when rev-parse fails to spawn', async () => {
    const { adapter } = makeAdapter((argv) => {
      if (gitSubcommand(argv) === 'rev-parse') {
        return { error: 'spawn failed' };
      }
      return { exitCode: 0 };
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[0]).toMatchObject({ name: 'commit', verdict: 'unknown', detail: 'git rev-parse did not complete' });
  });

  it('fails with invalid base or candidate commit and records nothing', async () => {
    const { adapter, executor } = makeAdapter(() => ({}));
    const request: EvaluateGatePredicatesRequest = { ...REQUEST, baseCommit: 'main' };

    const results = evaluatedResults(await adapter.evaluateGatePredicates(request));
    expect(results[0]).toMatchObject({
      name: 'commit',
      verdict: 'fail',
      detail: 'invalid base or candidate commit',
    });
    expect(executor.argvRecords).toHaveLength(0);
  });

  it('fails the diff check on findings and skips commands', async () => {
    const findings: readonly LaneDiffFinding[] = [
      { path: 'package.json', rule: 'protected-path' },
      { path: 'src/x.ts', line: 3, rule: 'secret:aws' },
    ];
    const { adapter, executor, fakeDiff } = makeAdapter(
      happyGit,
      {},
      { outcome: 'findings', findings },
    );

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[1]).toMatchObject({
      name: 'diff-check',
      verdict: 'fail',
      detail: '2 finding(s): package.json protected-path; src/x.ts:3 secret:aws',
    });
    expect(results[2]).toMatchObject({ kind: 'command', verdict: 'skipped' });
    expect(fakeDiff.calls).toBe(1);
    expect(executor.argvRecords.some((argv) => argv[0] === 'sh')).toBe(false);
  });

  it('encodes the entry separator inside a finding path so the detail stays unambiguous', async () => {
    const { adapter } = makeAdapter(
      happyGit,
      {},
      {
        outcome: 'findings',
        findings: [
          { path: 'outside; packages/owned/file.ts', line: 2, rule: 'outside-allowed-paths' },
        ],
      },
    );

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[1]).toMatchObject({
      verdict: 'fail',
      detail: '1 finding(s): outside%3B packages/owned/file.ts:2 outside-allowed-paths',
    });
  });

  it('marks every command skipped (diff-check) when diff-check fails', async () => {
    const request: EvaluateGatePredicatesRequest = {
      ...REQUEST,
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [{ argv: ['a'] }, { argv: ['b'] }],
      },
    };
    const { adapter, executor } = makeAdapter(
      happyGit,
      {},
      { outcome: 'findings', findings: [{ path: 'outside/file.ts', rule: 'outside-allowed-paths' }] },
    );

    const results = evaluatedResults(await adapter.evaluateGatePredicates(request));
    expect(results[1]).toMatchObject({
      kind: 'diff-check',
      verdict: 'fail',
      detail: '1 finding(s): outside/file.ts outside-allowed-paths',
    });
    expect(results.slice(2)).toEqual([
      { name: 'command 1: a', kind: 'command', verdict: 'skipped', exitCode: null, durationMs: 0, detail: 'skipped (diff-check)' },
      { name: 'command 2: b', kind: 'command', verdict: 'skipped', exitCode: null, durationMs: 0, detail: 'skipped (diff-check)' },
    ]);
    expect(executor.argvRecords.some((argv) => argv[0] === 'sh')).toBe(false);
  });

  it('reports unknown on a diff check error and skips commands', async () => {
    const { adapter } = makeAdapter(
      happyGit,
      {},
      { outcome: 'error', reason: 'unsupported-path-characters' },
    );

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[1]).toMatchObject({
      name: 'diff-check',
      verdict: 'unknown',
      detail: 'diff check error: unsupported-path-characters',
    });
    expect(results[2]).toMatchObject({ kind: 'command', verdict: 'skipped' });
  });

  it('runs two commands and skips the second after the first fails', async () => {
    const request: EvaluateGatePredicatesRequest = {
      ...REQUEST,
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [{ argv: ['a'] }, { argv: ['b'] }],
      },
    };
    const { adapter, executor } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { exitCode: argv.includes('a') ? 1 : 0 };
      }
      return happyGit(argv);
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(request));
    expect(results[2]).toMatchObject({ name: 'command 1: a', kind: 'command', verdict: 'fail', exitCode: 1 });
    expect(results[3]).toEqual({
      name: 'command 2: b',
      kind: 'command',
      verdict: 'skipped',
      exitCode: null,
      durationMs: 0,
      detail: 'skipped (earlier-command)',
    });
    expect(executor.argvRecords.filter((argv) => argv[0] === 'sh')).toHaveLength(1);
  });

  it('reports unknown when a command never reports an exit code', async () => {
    const { adapter } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { error: 'timed out', exitCode: null };
      }
      return happyGit(argv);
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: null,
      detail: 'no exit code: timed out',
    });
  });

  it('surfaces sanitised runner errors through GatePredicateAdapter detailForCommand and keeps bare no exit code when error is absent', async () => {
    const detailOf = async (error: string | undefined): Promise<string> => {
      const { adapter } = makeAdapter((argv) => {
        if (argv[0] === 'sh') {
          return { ...(error === undefined ? {} : { error }), exitCode: null };
        }
        return happyGit(argv);
      });
      const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
      expect(results[2]).toMatchObject({ verdict: 'unknown', exitCode: null });
      return results[2]!.detail;
    };

    expect(await detailOf(`spawn failed in ${REQUEST.worktreePath}/src/a.ts and\n/home/u/x`)).toBe(
      'no exit code: spawn failed in <worktree> and <path>',
    );
    const secret = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
    expect(await detailOf(`refused ${secret}`)).toBe('no exit code: detail withheld: secret-shaped text');
    expect(await detailOf(undefined)).toBe('no exit code');
  });

  it('replaces the worktree path in the detail of a command with declared coverage', async () => {
    const request: EvaluateGatePredicatesRequest = {
      ...REQUEST,
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [{ argv: ['vitest', 'run'], coverage: { reader: 'vitest-summary', unitKind: 'tests', minUnits: 1 } }],
      },
    };
    const { adapter } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { error: `cannot enter ${REQUEST.worktreePath}`, exitCode: null };
      }
      return happyGit(argv);
    });
    const results = evaluatedResults(await adapter.evaluateGatePredicates(request));
    expect(results[2]!.detail).toContain('no exit code: cannot enter <worktree>, coverage');
  });

  it('treats exit 255 as a transport failure only when remote', async () => {
    const { adapter } = makeAdapter(
      (argv) => {
        if (argv[0] === 'sh') {
          return { exitCode: 255 };
        }
        return happyGit(argv);
      },
      { isRemote: () => true },
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ kind: 'command', verdict: 'unknown' });

    const { adapter: localAdapter } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { exitCode: 255 };
      }
      return happyGit(argv);
    });
    const localResults = evaluatedResults(await localAdapter.evaluateGatePredicates(REQUEST));
    expect(localResults[2]).toMatchObject({ kind: 'command', verdict: 'fail' });
  });

  it('treats exit 255 as a transport failure for a host agent executor by default', async () => {
    const executor = new HostdExecutor({ host: 'runner' });
    const scripted = new ScriptedExecutor((argv) => (argv[0] === 'sh' ? { exitCode: 255 } : happyGit(argv)));
    vi.spyOn(HostdExecutor.prototype, 'run').mockImplementation((argv, options) => scripted.run(argv, options));
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor }),
      laneDiffCheckFor: () => new FakeLaneDiffCheck({ outcome: 'clean' }),
    });
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ kind: 'command', verdict: 'unknown' });
    vi.restoreAllMocks();
  });

  it('applies declared coverage to a passing command', async () => {
    const request: EvaluateGatePredicatesRequest = {
      ...REQUEST,
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [
          {
            argv: ['vitest', 'run'],
            coverage: { reader: 'vitest-summary', unitKind: 'tests', minUnits: 1 },
          },
        ],
      },
    };

    const { adapter } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { stdout: ' Test Files  1 skipped (1)\n      Tests  5 skipped (5)\n' };
      }
      return happyGit(argv);
    });
    const skippedResults = evaluatedResults(await adapter.evaluateGatePredicates(request));
    expect(skippedResults[2]).toMatchObject({
      verdict: 'unknown',
      coverage: { ran: true, unitKind: 'tests', units: 0 },
    });

    const { adapter: passedAdapter } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { stdout: ' Test Files  1 passed (1)\n      Tests  36 passed (36)\n' };
      }
      return happyGit(argv);
    });
    const passedResults = evaluatedResults(await passedAdapter.evaluateGatePredicates(request));
    expect(passedResults[2]).toMatchObject({
      verdict: 'pass',
      coverage: { ran: true, unitKind: 'tests', units: 36 },
    });
  });

  it('never upgrades a failing command with coverage', async () => {
    const request: EvaluateGatePredicatesRequest = {
      ...REQUEST,
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [
          {
            argv: ['vitest', 'run'],
            coverage: { reader: 'vitest-summary', unitKind: 'tests', minUnits: 1 },
          },
        ],
      },
    };
    const { adapter } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { exitCode: 1, stdout: ' Test Files  1 passed (1)\n      Tests  36 passed (36)\n' };
      }
      return happyGit(argv);
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(request));
    expect(results[2]).toMatchObject({ verdict: 'fail', coverage: { ran: true, units: 36 } });
  });

  it('never leaks command output into a result', async () => {
    const { adapter } = makeAdapter((argv) => {
      if (argv[0] === 'sh') {
        return { stdout: 'TOKEN-VALUE-123', stderr: 'TOKEN-VALUE-123' };
      }
      return happyGit(argv);
    });

    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    for (const result of results) {
      expect(result.name).not.toContain('TOKEN-VALUE-123');
      expect(result.detail).not.toContain('TOKEN-VALUE-123');
    }
  });

  it('returns unavailable when no executor resolves for the recorded host', async () => {
    const executor = new ScriptedExecutor(() => ({}));
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: false, reason: 'host gone' }),
      laneDiffCheckFor: () => new FakeLaneDiffCheck({ outcome: 'clean' }),
      nowMs: () => 1,
    });

    const result = await adapter.evaluateGatePredicates(REQUEST);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'host gone' });
    expect(executor.argvRecords).toHaveLength(0);
  });

  it('keeps the gate coverage readers in parity with evidence-and-acceptance', () => {
    expect(GATE_COVERAGE_READER_UNIT_KINDS).toEqual(COVERAGE_READER_UNIT_KINDS);
  });
});

// KF-30b: when the recorded host declares `runner.gateSlot`, every acceptance
// command is prefixed so it takes one of the host-wide flock slots through the
// trusted, host-installed wrapper — never the worktree's own `bin/gate-slot`.
describe('GatePredicateAdapter gate slot (KF-30b)', () => {
  const GATE_SLOT_PATH = '/usr/local/bin/gate-slot';
  const HOST_SPEC: RunnerForAttemptHostSpec = {
    transport: 'local',
    roles: ['lane-runner'],
    runner: { kind: 'opencode', port: 4096, gateSlot: { path: GATE_SLOT_PATH, slots: 8 } },
  };

  it('prefixes the command exactly when the host declares gateSlot', async () => {
    const { adapter, executor } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 0 } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'pass', exitCode: 0 });
    expect(executor.argvRecords.filter((argv) => argv[0] === 'sh')).toEqual([
      [
        'sh',
        '-c',
        'cd -- "$1" && shift && exec "$@"',
        'fleet-gate',
        WORKTREE,
        '/usr/bin/env',
        'FLEET_V2_GATE_SLOTS=8',
        // 30 min default budget / 3000 = 600, capped at 600.
        'FLEET_V2_GATE_WAIT_MAX_SECONDS=600',
        GATE_SLOT_PATH,
        'corepack',
        'yarn',
        'build',
      ],
    ]);
  });

  it('leaves the command unchanged when the host declares no gateSlot', async () => {
    const { adapter, executor } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 0 } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      { transport: 'local', roles: ['lane-runner'], runner: { kind: 'opencode', port: 4096 } },
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'pass', exitCode: 0 });
    expect(executor.argvRecords.filter((argv) => argv[0] === 'sh')).toEqual([
      ['sh', '-c', 'cd -- "$1" && shift && exec "$@"', 'fleet-gate', WORKTREE, 'corepack', 'yarn', 'build'],
    ]);
  });

  it('uses the declared host path, never the worktree own bin/gate-slot', async () => {
    const { adapter, executor } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 0 } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      { ...HOST_SPEC, runner: { kind: 'opencode', port: 4096, gateSlot: { path: GATE_SLOT_PATH, slots: 8 } } },
    );
    await adapter.evaluateGatePredicates(REQUEST);
    for (const argv of executor.argvRecords) {
      expect(argv).not.toContain(WORKTREE + '/bin/gate-slot');
      expect(argv).not.toContain('bin/gate-slot');
    }
    const prefixed = executor.argvRecords.find((argv) => argv.includes(GATE_SLOT_PATH));
    expect(prefixed).toBeDefined();
  });

  it('caps the slot wait at a third of the command budget', async () => {
    const { adapter, executor } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 0 } : happyGit(argv)),
      { commandTimeoutMs: 90_000 },
      { outcome: 'clean' },
      HOST_SPEC,
    );
    await adapter.evaluateGatePredicates(REQUEST);
    const prefixed = executor.argvRecords.find((argv) => argv.includes(GATE_SLOT_PATH));
    expect(prefixed).toBeDefined();
    expect(prefixed).toContain('FLEET_V2_GATE_WAIT_MAX_SECONDS=30');
  });

  it('caps the slot wait of the e2e command at a third of its own 15-minute budget', async () => {
    const { adapter, executor } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 0 } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const commands = [{ argv: ['yarn', 'test:bin'] }, { argv: ['yarn', 'test:e2e'] }];
    await adapter.evaluateGatePredicates({ ...REQUEST, spec: { ...REQUEST.spec, commands } });
    const waitOf = (script: string) =>
      executor.argvRecords
        .find((argv) => argv.includes(GATE_SLOT_PATH) && argv.includes(script))
        ?.find((entry) => entry.startsWith('FLEET_V2_GATE_WAIT_MAX_SECONDS='));
    expect([waitOf('test:bin'), waitOf('test:e2e')]).toEqual([
      'FLEET_V2_GATE_WAIT_MAX_SECONDS=600',
      'FLEET_V2_GATE_WAIT_MAX_SECONDS=300',
    ]);
  });

  it('maps exit 75 with the fixed stderr line to unknown, detail gate slot wait limit reached', async () => {
    const { adapter } = makeAdapter(
      (argv) =>
        argv[0] === 'sh'
          ? {
              exitCode: 75,
              stderr: 'gate-slot: no slot within the wait limit\n',
            }
          : happyGit(argv),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: 75,
      detail: 'gate slot wait limit reached',
      cause: 'gate-slot-wait-limit',
    });
  });

  it('keeps a bare exit 75 as the command own fail', async () => {
    const { adapter } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 75, stderr: 'my tool: fatal' } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'fail', exitCode: 75 });
    expect(results[2]).not.toHaveProperty('cause');
  });

  it('keeps exit 75 with another stderr line as the command own fail even with a slot declared', async () => {
    const { adapter } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 75, stderr: '' } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'fail', exitCode: 75 });
  });

  it('treats the fixed line as the last stderr line, ignoring ssh warnings before it', async () => {
    const { adapter } = makeAdapter(
      (argv) =>
        argv[0] === 'sh'
          ? {
              exitCode: 75,
              stderr:
                'ssh: Warning: Permanently added to the list of known hosts.\ngate-slot: no slot within the wait limit\n',
            }
          : happyGit(argv),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: 75,
      detail: 'gate slot wait limit reached',
      cause: 'gate-slot-wait-limit',
    });
  });

  it('keeps exit 75 with the fixed stderr line and an executor error as unknown without cause', async () => {
    const { adapter } = makeAdapter(
      (argv) =>
        argv[0] === 'sh'
          ? {
              exitCode: 75,
              stderr: 'gate-slot: no slot within the wait limit\n',
              error: 'timed out',
            }
          : happyGit(argv),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'unknown', exitCode: 75 });
    expect(results[2]).not.toHaveProperty('cause');
  });

  it('keeps exit 75 with the fixed stderr line as the command own fail without a declared gateSlot', async () => {
    const { adapter } = makeAdapter(
      (argv) =>
        argv[0] === 'sh'
          ? { exitCode: 75, stderr: 'gate-slot: no slot within the wait limit\n' }
          : happyGit(argv),
      {},
      { outcome: 'clean' },
      { transport: 'local', roles: ['lane-runner'], runner: { kind: 'opencode', port: 4096 } },
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'fail', exitCode: 75 });
  });

  it('does not set cause on an unknown from a thrown run', async () => {
    const { adapter } = makeAdapter(
      (argv) => {
        if (argv[0] === 'sh') {
          throw new Error('spawn failed');
        }
        return happyGit(argv);
      },
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: null,
      detail: 'command did not complete',
    });
    expect(results[2]).not.toHaveProperty('cause');
  });

  it('maps command exit 137 without executor error to unknown with cause resource-exhausted', async () => {
    const { adapter } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 137, signal: 'KILL' } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: 137,
      cause: 'resource-exhausted',
    });
    expect(results[2].kind === 'command' && results[2].detail).toContain('137');
  });

  it('maps command exit 143 without executor error to unknown with cause resource-exhausted', async () => {
    const { adapter } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 143, signal: 'TERM' } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: 143,
      cause: 'resource-exhausted',
    });
    expect(results[2].kind === 'command' && results[2].detail).toContain('143');
  });

  it('keeps command exit 137 or 143 with executor error as unknown without cause', async () => {
    for (const exitCode of [137, 143]) {
      const { adapter } = makeAdapter(
        (argv) => (argv[0] === 'sh' ? { exitCode, error: 'timed out' } : happyGit(argv)),
        {},
        { outcome: 'clean' },
        HOST_SPEC,
      );
      const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
      expect(results[2]).toMatchObject({ verdict: 'unknown', exitCode });
      expect(results[2]).not.toHaveProperty('cause');
    }
  });

  it('keeps other non-zero command exits such as 1 and 2 as fail without cause', async () => {
    for (const exitCode of [1, 2]) {
      const { adapter } = makeAdapter(
        (argv) => (argv[0] === 'sh' ? { exitCode } : happyGit(argv)),
        {},
        { outcome: 'clean' },
        HOST_SPEC,
      );
      const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
      expect(results[2]).toMatchObject({ verdict: 'fail', exitCode });
      expect(results[2]).not.toHaveProperty('cause');
    }
  });

  it('keeps command exit 0 as pass without cause', async () => {
    const { adapter } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 0 } : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'pass', exitCode: 0 });
    expect(results[2]).not.toHaveProperty('cause');
  });

  it('never passes a zero wait limit, whatever the command budget', async () => {
    const { adapter, executor } = makeAdapter(
      (argv) => (argv[0] === 'sh' ? { exitCode: 0 } : happyGit(argv)),
      { commandTimeoutMs: 2000 },
      { outcome: 'clean' },
      HOST_SPEC,
    );
    await adapter.evaluateGatePredicates(REQUEST);
    const prefixed = executor.argvRecords.find((argv) => argv.includes(GATE_SLOT_PATH));
    expect(prefixed).toBeDefined();
    expect(prefixed).toContain('FLEET_V2_GATE_WAIT_MAX_SECONDS=1');
  });
});

describe('GatePredicateAdapter failed output tail (GD2)', () => {
  const HOST_SPEC: RunnerForAttemptHostSpec = {
    transport: 'local',
    roles: ['lane-runner'],
    runner: { kind: 'opencode', port: 4096 },
  };

  function commandResults(script: (argv: readonly string[]) => Partial<CommandRunResult>) {
    const adapter = makeAdapter(
      (argv) => (argv[0] === 'sh' ? script(argv) : happyGit(argv)),
      {},
      { outcome: 'clean' },
      HOST_SPEC,
    );
    return adapter.adapter.evaluateGatePredicates(REQUEST).then(evaluatedResults);
  }

  it('attaches a bounded outputTail to a failing command with output', async () => {
    const results = await commandResults(() => ({ exitCode: 1, stdout: 'error: build failed\n' }));
    expect(results[2]).toMatchObject({ verdict: 'fail', exitCode: 1, outputTail: 'error: build failed' });
  });

  it('omits outputTail when both streams are empty or whitespace', async () => {
    for (const streams of [{}, { stdout: '', stderr: '' }, { stdout: '   \n\t', stderr: '' }]) {
      const results = await commandResults(() => ({ exitCode: 1, ...streams }));
      expect(results[2]).not.toHaveProperty('outputTail');
    }
  });

  it('omits outputTail on pass, skipped, timeout and congestion verdicts', async () => {
    const passing = await commandResults(() => ({ exitCode: 0, stdout: 'all good\n' }));
    expect(passing[2]).not.toHaveProperty('outputTail');
    const killed = await commandResults(() => ({ exitCode: 137, signal: 'KILL', stdout: 'out of memory\n' }));
    expect(killed[2]).toMatchObject({ verdict: 'unknown', cause: 'resource-exhausted' });
    expect(killed[2]).not.toHaveProperty('outputTail');
    const timedOut = await commandResults(() => ({ exitCode: 1, error: 'timed out', stdout: 'partial\n' }));
    expect(timedOut[2].verdict === 'unknown').toBe(true);
    expect(timedOut[2]).not.toHaveProperty('outputTail');
  });

  it('omits outputTail for the declared gate-slot wait-limit verdict (exit 75 unknown)', async () => {
    const slotSpec: RunnerForAttemptHostSpec = {
      transport: 'local',
      roles: ['lane-runner'],
      runner: { kind: 'opencode', port: 4096, gateSlot: { path: '/usr/local/bin/gate-slot', slots: 8 } },
    };
    const adapter = makeAdapter(
      (argv) =>
        argv[0] === 'sh'
          ? { exitCode: 75, stderr: 'gate-slot: no slot within the wait limit\n' }
          : happyGit(argv),
      {},
      { outcome: 'clean' },
      slotSpec,
    );
    const results = evaluatedResults(await adapter.adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'unknown', cause: 'gate-slot-wait-limit' });
    expect(results[2]).not.toHaveProperty('outputTail');
  });

  it('keeps the tail at most 200 lines and 32 KiB of combined output', async () => {
    const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n');
    const results = await commandResults(() => ({ exitCode: 1, stdout: long }));
    const tail = results[2].kind === 'command' && typeof results[2].outputTail === 'string' ? results[2].outputTail : '';
    expect(tail.length).toBeLessThanOrEqual(32 * 1024);
    expect(tail.startsWith('line ')).toBe(true);
    expect(tail).not.toContain('line 0\n');
    expect(tail.endsWith('line 399')).toBe(true);
  });

  it('redacts secret-shaped lines line by line', async () => {
    const results = await commandResults(() => ({
      exitCode: 1,
      stdout: 'starting build\ntoken: gh' + 'p_abc123def456ghi789jkl012mno345pqr678\nbuild failed\n',
    }));
    const tail = results[2].kind === 'command' && typeof results[2].outputTail === 'string' ? results[2].outputTail : '';
    expect(tail).toContain('starting build');
    expect(tail).toContain('[redacted: secret-shaped line]');
    expect(tail).not.toContain('gh' + 'p_');
  });

  it('never throws for non-string streams (boundedRedactedOutputTail is total)', () => {
    for (const [a, b] of [
      [undefined, undefined],
      [null as unknown, null as unknown],
      [{ length: 3 } as unknown, 42 as unknown],
    ]) {
      expect(() => boundedRedactedOutputTail(a, b)).not.toThrow();
      expect(boundedRedactedOutputTail(a, b)).toBeUndefined();
    }
    expect(boundedRedactedOutputTail('out\n', undefined)).toBe('out');
    expect(boundedRedactedOutputTail(undefined, 'err\n')).toBe('err');
  });

  it('strips ANSI escape sequences before bounding and redacting', async () => {
    const results = await commandResults(() => ({
      exitCode: 1,
      stdout: '[31merror: failed[0m\n',
    }));
    expect(results[2].kind === 'command' && results[2].outputTail).toBe('error: failed');
  });

  it('GD2 bounds the tail in UTF-8 bytes on a code-point boundary', () => {
    const emojiLine = '\u{1F600}'.repeat(10);
    const tail = boundedRedactedOutputTail(`${emojiLine}\n`.repeat(2000), undefined);
    expect(tail).toBeDefined();
    expect(Buffer.byteLength(tail as string, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    // The cut first line is partial and dropped: every kept line is whole.
    for (const line of (tail as string).split('\n')) {
      expect(line).toBe(emojiLine);
    }
    const cjkLine = '\u4e2d'.repeat(10);
    const cjk = boundedRedactedOutputTail(`${cjkLine}\n`.repeat(2000), undefined) as string;
    expect(Buffer.byteLength(cjk, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    for (const line of cjk.split('\n')) {
      expect(line).toBe(cjkLine);
    }
  });

  it('bounds the scan of an enormous stream to its last 200 lines and 32 KiB', () => {
    // A stream far past the bound (several MiB, 100k+ lines): the tail must
    // still be exactly the last 200 lines capped to 32 KiB, produced by
    // scanning only the end of the stream — a whole-stream join/strip/split
    // would allocate and scan every byte first.
    const long = Array.from({ length: 120000 }, (_, i) => `line ${i}: aaaa`).join('\n');
    const tail = boundedRedactedOutputTail(long, undefined);
    expect(tail).toBeDefined();
    const lines = (tail as string).split('\n');
    expect(lines.length).toBeLessThanOrEqual(200);
    expect((tail as string).length).toBeLessThanOrEqual(32 * 1024);
    expect(lines[0]).toBe('line 119800: aaaa');
    expect(lines[lines.length - 1]).toBe('line 119999: aaaa');
    const hugeLine = 'x'.repeat(10_000_000) + '\nlast words';
    const hugeTail = boundedRedactedOutputTail(hugeLine, undefined);
    expect(hugeTail).toBe('last words');
  });

  it('keeps the combined stdout+stderr scan within 32 KiB, never splitting more than the combined window (fix round 2, item 2)', () => {
    // Two streams whose individually retained slices add up to well over
    // 32 KiB: the helper must cut the raw COMBINED text to its last 32 KiB
    // before any strip or split, and apply the 200-line limit by locating the
    // boundary newline instead of splitting the whole window. The assertions
    // fail against the previous implementation, which joined both retained
    // 32 KiB slices and split the ~64 KiB result before limiting the lines.
    const stdout = Array.from({ length: 40000 }, (_, i) => `out ${i}`).join('\n');
    const stderr = Array.from({ length: 300 }, (_, i) => `err ${i}`).join('\n');
    expect(stdout.length + stderr.length).toBeGreaterThan(64 * 1024);
    const originalSplit = String.prototype.split;
    let longestSplit = 0;
    (String.prototype as { split: typeof String.prototype.split }).split = function trackedSplit(
      this: string,
      ...args: unknown[]
    ) {
      longestSplit = Math.max(longestSplit, this.length);
      return originalSplit.apply(this, args as Parameters<typeof originalSplit>);
    };
    try {
      const tail = boundedRedactedOutputTail(stdout, stderr);
      expect(tail).toBeDefined();
      const lines = (tail as string).split('\n');
      expect(lines.length).toBeLessThanOrEqual(200);
      // stderr is fully inside the combined last-32-KiB window, so the last
      // 200 lines of the combined text are exactly stderr's last 200 lines.
      expect(lines[0]).toBe('err 100');
      expect(lines[lines.length - 1]).toBe('err 299');
      expect((tail as string).length).toBeLessThanOrEqual(32 * 1024);
    } finally {
      String.prototype.split = originalSplit;
    }
    expect(longestSplit).toBeLessThanOrEqual(32 * 1024 + 1);
  });

  it('returns undefined when only the unscanned head carries non-whitespace content', () => {
    // A stream whose last 32 KiB is entirely blank: the bounded scan never
    // reads the non-whitespace head, so the tail is whitespace-only and
    // undefined — a whole-stream implementation would still emit a
    // whitespace-only tail string.
    const tail = boundedRedactedOutputTail('x\n' + ' '.repeat(50000), undefined);
    expect(tail).toBeUndefined();
  });
  it('GD2 redacts a whole PEM block, not only its BEGIN line', () => {
    const begin = '-----' + 'BEGIN ' + 'PRIVATE ' + 'KEY-----';
    const end = '-----' + 'END ' + 'PRIVATE ' + 'KEY-----';
    const body = ['Zm9vYmFyYmF6cXV4', 'quuxCORGEgraultGARPLY0123'].map((part) => part.repeat(4));
    const tail = boundedRedactedOutputTail(['before', begin, ...body, end, 'after'].join('\n'), undefined) as string;
    expect(tail).toContain('before');
    expect(tail).toContain('after');
    for (const hidden of [begin, end, ...body]) {
      expect(tail).not.toContain(hidden);
    }
  });

  it('GD2 redacts a PEM block with no END line to the end of the tail', () => {
    const begin = '-----' + 'BEGIN ' + 'RSA ' + 'PRIVATE ' + 'KEY-----';
    const tail = boundedRedactedOutputTail(['before', begin, 'bodyline-one', 'bodyline-two'].join('\n'), undefined) as string;
    expect(tail).toBe(['before', '[redacted: secret-shaped line]', '[redacted: secret-shaped line]', '[redacted: secret-shaped line]'].join('\n'));
  });

  it('GD2 redacts a long base64-ish run, but not a hex digest', () => {
    const blob = 'aB3k9xQkL7mZ2pR4tY6uW8eI0oA1sD5fG7hJ9' + 'kLzXcV';
    expect(blob.length).toBe(43);
    const digest = 'abcdef0123456789'.repeat(4);
    const tail = boundedRedactedOutputTail(`${blob}\ndigest ${digest}`, undefined) as string;
    expect(tail).not.toContain(blob);
    expect(tail).toContain(digest);
    const slashed = 'aB3k9xQkL7mZ2pR4tY6/uW8eI0oA1sD5fG7hJ9kLzXcV+=';
    expect(boundedRedactedOutputTail(slashed, undefined)).toBe('[redacted: secret-shaped line]');
  });

  it('GD2 keeps path-shaped error locations out of the base64 redaction', () => {
    const lines = [
      'packages/work-execution/src/infrastructure/adapters/GatePredicateAdapter.adapter.ts(12,3): error TS2322: bad',
      'src/infrastructure/Adapters2/GatePredicateAdapter2Handler.adapter.ts(12,3): error TS2322: bad',
      '    at file:///home/u/work/packages/work-execution/src/Gate2Adapter/GatePredicate.test.ts:12:5',
      '/home/u/packages/work-execution/src/infrastructure/Adapters2/Gate.ts  12:3  error  no-unused-vars',
      'at node_modules/@scope/pkg/dist/index.js:10:2 node_modules/@scope/pkg2/Dist/Index2Handler.js',
    ];
    expect(boundedRedactedOutputTail(lines.join('\n'), undefined)).toBe(lines.join('\n'));
  });

  it('GD2 does not leak a token split by the 32 KiB cut', () => {
    const token = 'gh' + 'p_abc123def456ghi789jkl012mno345pqr678';
    const total = 32 * 1024;
    // The window is the last 32 KiB: the token starts 15 characters before the cut,
    // so the surviving 15-character-shorter suffix must not be emitted unredacted.
    const restLength = total + 15 - token.length;
    const rest = `\n${'y'.repeat(restLength - 6)}\nlast`;
    expect(rest.length).toBe(restLength);
    const out = boundedRedactedOutputTail(`${'q'.repeat(10)}${token}${rest}`, undefined) as string;
    expect(out).not.toContain(token.slice(15));
    expect(out).toContain('last');
  });

  it('GD2 keeps the byte bound after redaction, even when markers are longer than the lines they replace', () => {
    const begin = '-----' + 'BEGIN ' + 'X-----';
    const end = '-----' + 'END ' + 'X-----';
    const pairs = `${begin}\n${end}\n`.repeat(99);
    const filler = 'y'.repeat(32 * 1024 - pairs.length);
    const raw = pairs + filler;
    expect(raw.length).toBe(32 * 1024);
    const out = boundedRedactedOutputTail(raw, undefined) as string;
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(out).not.toContain('BEGIN');
  });
});

/**
 * TP5A1: the typed host-side gate results. A `lint:arch` run is classified as
 * a timeout ONLY from the executor's typed `errorCode: 'timeout'` (never
 * free-text error output) and is `unknown` with a fixed detail and no cause
 * (retry, then park, never a fix round). `missing-generated-types`
 * classifies a failing `typecheck` ONLY from the host-side probe of
 * `apps/web/.next/types` (never from command output); it is still a hard
 * `fail` that never routes to the congestion retry path.
 */
describe('GatePredicateAdapter typed gate causes (TP5A1)', () => {
  /**
   * An executor returning raw values (no spread), so a run can be `null`,
   * carry an accessor property, or an invalid `errorCode` exactly as it would
   * arrive over an untrusted boundary.
   */
  class RawScriptedExecutor implements CommandExecutorPort {
    readonly argvRecords: string[][] = [];

    constructor(private readonly script: (argv: readonly string[]) => unknown) {}

    async run(argv: readonly string[]): Promise<CommandRunResult> {
      this.argvRecords.push([...argv]);
      const scripted = this.script(argv);
      if (scripted === null || typeof scripted !== 'object') {
        return scripted as CommandRunResult;
      }
      // A clean-run default, overlaid with the script's own data properties —
      // copied as property descriptors, so an accessor property (a getter the
      // adapter must never invoke) survives instead of being read here.
      const base: Record<string, unknown> = { exitCode: 0, signal: null, stdout: '', stderr: '' };
      for (const key of Object.keys(scripted)) {
        const descriptor = Object.getOwnPropertyDescriptor(scripted, key);
        if (descriptor !== undefined) {
          Object.defineProperty(base, key, descriptor);
        }
      }
      return base as unknown as CommandRunResult;
    }
  }

  function makeRawAdapter(script: (argv: readonly string[]) => unknown): {
    adapter: GatePredicateAdapter;
    executor: RawScriptedExecutor;
  } {
    const executor = new RawScriptedExecutor(script);
    const fakeDiff = new FakeLaneDiffCheck({ outcome: 'clean' });
    let now = 0;
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor }),
      laneDiffCheckFor: () => fakeDiff,
      nowMs: () => {
        now += 1;
        return now;
      },
    });
    return { adapter, executor };
  }

  function commandRequest(argv: readonly string[]): EvaluateGatePredicatesRequest {
    return {
      ...REQUEST,
      spec: { commitRequired: true, diffCheck: true, commands: [{ argv: [...argv] }] },
    };
  }

  const LINT_ARCH = ['corepack', 'yarn', 'lint:arch'];
  const LINT_ARCH_TIMEOUT_DETAIL = 'lint:arch timed out before it finished';
  const TYPECHECK = ['corepack', 'yarn', 'typecheck'];

  it('treats a typed lint:arch timeout as unknown with the fixed detail and no cause, only for lint:arch', async () => {
    // lint:arch with the typed timeout signal: unknown, fixed detail, no cause.
    const typed = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const typedResults = evaluatedResults(
      await typed.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(typedResults[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: null,
      detail: 'lint:arch timed out before it finished',
    });
    expect(typedResults[2]).not.toHaveProperty('cause');

    // The same free-text error without the typed code stays unknown, no cause.
    const freeText = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
          }
        : happyGit(argv),
    );
    const freeTextResults = evaluatedResults(
      await freeText.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(freeTextResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown' });
    expect(freeTextResults[2]).not.toHaveProperty('cause');
    expect((freeTextResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);

    // A non-lint:arch command with the typed timeout stays unknown, no cause.
    const otherCommand = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const otherResults = evaluatedResults(
      await otherCommand.adapter.evaluateGatePredicates(commandRequest(['corepack', 'yarn', 'build'])),
    );
    expect(otherResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown' });
    expect(otherResults[2]).not.toHaveProperty('cause');
    expect((otherResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);
  });

  it('treats a lint:arch exit 2 as unknown with no cause, exit 1 as fail, and another command exit 2 as fail', async () => {
    const withExit = (code: number) =>
      makeRawAdapter((argv) =>
        argv[0] === 'sh' ? { exitCode: code, signal: null, stdout: '', stderr: '' } : happyGit(argv),
      );
    const two = evaluatedResults(
      await withExit(2).adapter.evaluateGatePredicates(commandRequest(['yarn', 'lint:arch'])),
    );
    expect(two[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: 2,
      detail: 'linter could not run (exit 2)',
    });
    expect(two[2]).not.toHaveProperty('cause');
    expect((two[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);

    const one = evaluatedResults(
      await withExit(1).adapter.evaluateGatePredicates(commandRequest(['yarn', 'lint:arch'])),
    );
    expect(one[2]).toMatchObject({ kind: 'command', verdict: 'fail', exitCode: 1 });

    const other = evaluatedResults(
      await withExit(2).adapter.evaluateGatePredicates(commandRequest(['yarn', 'lint'])),
    );
    expect(other[2]).toMatchObject({ kind: 'command', verdict: 'fail', exitCode: 2 });
  });

  it('does not give the lint:arch timeout detail when lint:arch is only an argument of another command', async () => {
    // `node ./scripts/check.js lint:arch` carries lint:arch as a mere argument:
    // a typed timeout of that command is an ordinary unknown result, never
    // the fixed lint:arch timeout detail.
    const unrelated = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const unrelatedResults = evaluatedResults(
      await unrelated.adapter.evaluateGatePredicates(
        commandRequest(['node', './scripts/check.js', 'lint:arch']),
      ),
    );
    expect(unrelatedResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
    expect(unrelatedResults[2]).not.toHaveProperty('cause');
    expect((unrelatedResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);

    // The same argv invoking the script at the package-script position gets
    // the fixed lint:arch timeout detail, so the guard above is not a constant.
    const real = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const realResults = evaluatedResults(
      await real.adapter.evaluateGatePredicates(commandRequest(['yarn', 'run', 'lint:arch'])),
    );
    expect(realResults[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      detail: 'lint:arch timed out before it finished',
    });
    expect(realResults[2]).not.toHaveProperty('cause');

    // A runner token that is merely a later argv element (an argument of another command) is not the runner.
    const laterRunner = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const laterResults = evaluatedResults(
      await laterRunner.adapter.evaluateGatePredicates(
        commandRequest(['node', './scripts/check.js', 'yarn', 'lint:arch']),
      ),
    );
    expect(laterResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
    expect(laterResults[2]).not.toHaveProperty('cause');
    expect((laterResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);
  });

  it('does not treat the bare run token as a package runner while still matching lint:arch with trailing arguments', async () => {
    const timedOut = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );

    // `node ./scripts/check.js run lint:arch` carries a bare `run` token, not a
    // package runner: the typed timeout of that command is an ordinary unknown
    // result, never the fixed lint:arch timeout detail.
    const bareRunResults = evaluatedResults(
      await timedOut.adapter.evaluateGatePredicates(
        commandRequest(['node', './scripts/check.js', 'run', 'lint:arch']),
      ),
    );
    expect(bareRunResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
    expect(bareRunResults[2]).not.toHaveProperty('cause');
    expect((bareRunResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);

    // The same typed timeout on `yarn lint:arch --fix` — the script followed by
    // trailing script arguments — gets the fixed lint:arch timeout detail, so
    // the guard above is not a constant.
    const trailingArgsResults = evaluatedResults(
      await timedOut.adapter.evaluateGatePredicates(commandRequest(['yarn', 'lint:arch', '--fix'])),
    );
    expect(trailingArgsResults[2]).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      detail: 'lint:arch timed out before it finished',
    });
    expect(trailingArgsResults[2]).not.toHaveProperty('cause');
  });

  it('keeps a run that violates the port contract as a generic unknown, never a lint:arch timeout', async () => {
    // A run claiming exitCode 0 alongside the typed timeout code violates the
    // port contract (an executor error never yields an exit code): it is never
    // classified as a lint:arch timeout; the executor error keeps it unknown.
    const completed = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: 0,
            signal: null,
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const completedResults = evaluatedResults(
      await completed.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(completedResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: 0 });
    expect(completedResults[2]).not.toHaveProperty('cause');
    expect((completedResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);

    // A run with no exit code but no executor error is also out of contract:
    // unknown, no cause.
    const noError = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', errorCode: 'timeout' }
        : happyGit(argv),
    );
    const noErrorResults = evaluatedResults(
      await noError.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(noErrorResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
    expect(noErrorResults[2]).not.toHaveProperty('cause');
    expect((noErrorResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);
  });

  it('returns fail without the timeout detail when lint:arch exits 1 and unknown when exitCode is null', async () => {
    // Exit 1: the command's own hard failure, never the lint:arch timeout detail.
    const exited = makeRawAdapter((argv) =>
      argv[0] === 'sh' ? { exitCode: 1, signal: null, stdout: '', stderr: '' } : happyGit(argv),
    );
    const exitedResults = evaluatedResults(
      await exited.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(exitedResults[2]).toMatchObject({ kind: 'command', verdict: 'fail', exitCode: 1 });
    expect(exitedResults[2]).not.toHaveProperty('cause');
    expect((exitedResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);

    // Exit code null without the typed code: unknown, no cause.
    const noExit = makeRawAdapter((argv) =>
      argv[0] === 'sh' ? { exitCode: null, signal: null, stdout: '', stderr: '' } : happyGit(argv),
    );
    const noExitResults = evaluatedResults(
      await noExit.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(noExitResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
    expect(noExitResults[2]).not.toHaveProperty('cause');
    expect((noExitResults[2] as { detail?: string }).detail).not.toBe(LINT_ARCH_TIMEOUT_DETAIL);
  });

  it('returns unknown with the fixed detail, exitCode null, numeric durationMs and no cause key for a typed lint:arch timeout', async () => {
    const { adapter } = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const results = evaluatedResults(await adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)));
    const result = results[2];
    expect(result).toMatchObject({
      kind: 'command',
      verdict: 'unknown',
      exitCode: null,
      detail: 'lint:arch timed out before it finished',
    });
    expect(typeof (result as { durationMs: unknown }).durationMs).toBe('number');
    expect(Object.keys(result as object)).not.toContain('cause');
  });

  it('keeps a redacted outputTail on a typed lint:arch timeout when stderr has text, and omits outputTail when both streams are empty', async () => {
    const withText = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: 'linting packages slowly',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const textResults = evaluatedResults(
      await withText.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(textResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown' });
    expect(textResults[2]).not.toHaveProperty('cause');
    expect((textResults[2] as { outputTail?: string }).outputTail).toContain('linting packages slowly');

    const empty = makeRawAdapter((argv) =>
      argv[0] === 'sh'
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          }
        : happyGit(argv),
    );
    const emptyResults = evaluatedResults(
      await empty.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(emptyResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown' });
    expect(emptyResults[2]).not.toHaveProperty('cause');
    expect(emptyResults[2]).not.toHaveProperty('outputTail');
  });

  it('keeps lint:arch exits 137 and 143 as unknown with resource-exhausted', async () => {
    for (const exitCode of [137, 143]) {
      const { adapter } = makeRawAdapter((argv) =>
        argv[0] === 'sh' ? { exitCode, signal: null, stdout: '', stderr: '' } : happyGit(argv),
      );
      const results = evaluatedResults(await adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)));
      expect(results[2]).toMatchObject({
        kind: 'command',
        verdict: 'unknown',
        exitCode,
        cause: 'resource-exhausted',
      });
    }
  });

  it('emits missing-generated-types only when the host probe confirms apps/web/.next/types absent', async () => {
    const failingTypecheck = {
      exitCode: 2,
      signal: null,
      stdout: "error TS6053: Cannot find file '/lanes/w1/apps/web/.next/types'",
      stderr: '',
    };
    // Probe exit 0: tsconfig.json exists and .next/types is absent.
    const absent = makeRawAdapter((argv) => {
      if (argv[0] === 'test') return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      if (argv[0] === 'sh') return { ...failingTypecheck };
      return happyGit(argv);
    });
    const absentResults = evaluatedResults(
      await absent.adapter.evaluateGatePredicates(commandRequest(TYPECHECK)),
    );
    expect(absentResults[2]).toMatchObject({
      kind: 'command',
      verdict: 'fail',
      exitCode: 2,
      cause: 'missing-generated-types',
    });
    // The host probe ran (the `.next`-types probe among the test probes), and
    // the classification never came from the output.
    const probeCalls = absent.executor.argvRecords.filter((argv) => argv[0] === 'test');
    expect(
      probeCalls.filter((argv) => argv.some((arg) => arg.includes('.next'))),
    ).toHaveLength(1);

    // Probe exit 1 (.next/types present): the failure stays the command's own,
    // even with TS6053 and .next/types in the output.
    const present = makeRawAdapter((argv) => {
      if (argv[0] === 'test') return { exitCode: 1, signal: null, stdout: '', stderr: '' };
      if (argv[0] === 'sh') return { ...failingTypecheck };
      return happyGit(argv);
    });
    const presentResults = evaluatedResults(
      await present.adapter.evaluateGatePredicates(commandRequest(TYPECHECK)),
    );
    expect(presentResults[2]).toMatchObject({ kind: 'command', verdict: 'fail', exitCode: 2 });
    expect(presentResults[2]).not.toHaveProperty('cause');
  });

  it('does not emit missing-generated-types when host probe errors or throws', async () => {
    const failingTypecheck = { exitCode: 2, signal: null, stdout: '', stderr: '' };
    // Probe reports its own error: failing closed, no typed cause.
    const probeError = makeRawAdapter((argv) => {
      if (argv[0] === 'test')
        return { exitCode: 1, signal: null, stdout: '', stderr: '', error: 'probe failed' };
      if (argv[0] === 'sh') return { ...failingTypecheck };
      return happyGit(argv);
    });
    const probeErrorResults = evaluatedResults(
      await probeError.adapter.evaluateGatePredicates(commandRequest(TYPECHECK)),
    );
    expect(probeErrorResults[2]).toMatchObject({ kind: 'command', verdict: 'fail', exitCode: 2 });
    expect(probeErrorResults[2]).not.toHaveProperty('cause');

    // Probe throws: nextTypesAbsent catches and reads false, no typed cause.
    const probeThrows = makeRawAdapter((argv) => {
      if (argv[0] === 'test') throw new Error('probe exploded');
      if (argv[0] === 'sh') return { ...failingTypecheck };
      return happyGit(argv);
    });
    const probeThrowsResults = evaluatedResults(
      await probeThrows.adapter.evaluateGatePredicates(commandRequest(TYPECHECK)),
    );
    expect(probeThrowsResults[2]).toMatchObject({ kind: 'command', verdict: 'fail', exitCode: 2 });
    expect(probeThrowsResults[2]).not.toHaveProperty('cause');
  });

  it('refuses CommandRunResult with invalid or non-string errorCode as unknown', async () => {
    for (const errorCode of ['bogus', 7, true]) {
      const { adapter } = makeRawAdapter((argv) =>
        argv[0] === 'sh'
          ? { exitCode: 1, signal: null, stdout: '', stderr: '', errorCode }
          : happyGit(argv),
      );
      const results = evaluatedResults(await adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)));
      expect(results[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
      expect(results[2]).not.toHaveProperty('cause');
    }
  });

  it('refuses getter on errorCode without invoking it', async () => {
    let reads = 0;
    const run: CommandRunResult = { exitCode: 1, signal: null, stdout: '', stderr: '' };
    Object.defineProperty(run, 'errorCode', {
      enumerable: true,
      get() {
        reads += 1;
        return 'timeout';
      },
    });
    const { adapter } = makeRawAdapter((argv) => (argv[0] === 'sh' ? run : happyGit(argv)));
    const results = evaluatedResults(await adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)));
    expect(reads).toBe(0);
    expect(results[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
    expect(results[2]).not.toHaveProperty('cause');
  });

  it('accepts CommandRunResult when optional errorCode is omitted', async () => {
    // A legacy/scripted executor's clean run: classified normally, no cause.
    const passing = makeRawAdapter((argv) =>
      argv[0] === 'sh' ? { exitCode: 0, signal: null, stdout: '', stderr: '' } : happyGit(argv),
    );
    const passingResults = evaluatedResults(
      await passing.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(passingResults[2]).toMatchObject({ kind: 'command', verdict: 'pass', exitCode: 0 });
    expect(passingResults[2]).not.toHaveProperty('cause');

    const failing = makeRawAdapter((argv) =>
      argv[0] === 'sh' ? { exitCode: 1, signal: null, stdout: '', stderr: '' } : happyGit(argv),
    );
    const failingResults = evaluatedResults(
      await failing.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(failingResults[2]).toMatchObject({ kind: 'command', verdict: 'fail', exitCode: 1 });
    expect(failingResults[2]).not.toHaveProperty('cause');
  });

  it('refuses non-array spec commands as unavailable without executing anything', async () => {
    const { adapter, executor } = makeRawAdapter(() => {
      throw new Error('no command must run for a malformed spec');
    });
    const request = commandRequest(LINT_ARCH);
    const malformed = {
      ...request,
      spec: { ...request.spec, commands: 'not-an-array' },
    } as unknown as EvaluateGatePredicatesRequest;
    const result = await adapter.evaluateGatePredicates(malformed);
    expect(result.outcome).toBe('unavailable');
    expect(executor.argvRecords).toHaveLength(0);
  });

  it('returns unknown without cause when the executor returns a null run or null exitCode', async () => {
    // The executor itself returned null: the whole run is refused, unknown.
    const nullRun = makeRawAdapter((argv) => (argv[0] === 'sh' ? null : happyGit(argv)));
    const nullRunResults = evaluatedResults(
      await nullRun.adapter.evaluateGatePredicates(commandRequest(LINT_ARCH)),
    );
    expect(nullRunResults[2]).toMatchObject({ kind: 'command', verdict: 'unknown', exitCode: null });
    expect(nullRunResults[2]).not.toHaveProperty('cause');
  });
});

describe('GatePredicateAdapter owned paths and expected artifacts (OWN1b)', () => {
  const OWNED: EvaluateGatePredicatesRequest = {
    ...REQUEST,
    ownedPaths: ['src/'],
    expectedArtifacts: ['docs/out.md'],
  };

  it('forwards ownedPaths and expectedArtifacts to laneDiffCheck and fails when diff-check reports outside-owned-paths', async () => {
    const { adapter, executor, fakeDiff } = makeAdapter(
      happyGit,
      {},
      { outcome: 'findings', findings: [{ path: 'src/other.ts', rule: 'outside-owned-paths' }] },
    );

    const results = evaluatedResults(await adapter.evaluateGatePredicates(OWNED));

    expect(fakeDiff.requests).toEqual([
      {
        worktreePath: WORKTREE,
        baseCommit: BASE,
        allowedPathPrefixes: ['src'],
        ownedPaths: ['src/'],
        expectedArtifacts: ['docs/out.md'],
      },
    ]);
    expect(results[1]).toMatchObject({
      name: 'diff-check',
      verdict: 'fail',
      detail: '1 finding(s): src/other.ts outside-owned-paths',
    });
    expect(results[2]).toMatchObject({ kind: 'command', verdict: 'skipped' });
    expect(executor.argvRecords.some((argv) => argv[0] === 'sh')).toBe(false);
  });

  it('omits ownedPaths and expectedArtifacts from laneDiffCheck when they are undefined or absent', async () => {
    const { adapter, executor, fakeDiff } = makeAdapter(happyGit);

    await adapter.evaluateGatePredicates({ ...REQUEST, ownedPaths: undefined, expectedArtifacts: undefined });
    const afterUndefined = executor.argvRecords.filter((argv) => argv.includes('rev-list')).length;
    await adapter.evaluateGatePredicates(REQUEST);
    const afterAbsent = executor.argvRecords.filter((argv) => argv.includes('rev-list')).length;

    // The range scan still ran for each omitted-list request.
    expect(afterUndefined).toBeGreaterThan(0);
    expect(afterAbsent).toBe(afterUndefined * 2);
    expect(fakeDiff.requests).toHaveLength(2);
    for (const request of fakeDiff.requests) {
      expect(request).not.toHaveProperty('ownedPaths');
      expect(request).not.toHaveProperty('expectedArtifacts');
    }
  });

  it('keys the predicate cache on ownedPaths and expectedArtifacts, telling omitted apart from empty', () => {
    const key = (ownedPaths: readonly string[] | undefined, expectedArtifacts: readonly string[] | undefined) =>
      predicateCacheKey(REQUEST, { ownedPaths, expectedArtifacts });
    const keys = [
      key(undefined, undefined),
      key([], undefined),
      key(['src/'], undefined),
      key(['src/a.ts'], undefined),
      key(undefined, ['src/']),
      key(['src/'], ['src/']),
      key(['ab'], undefined),
      key(['a', 'b'], undefined),
    ];

    expect(new Set(keys).size).toBe(keys.length);
    expect(key(['src/'], undefined)).toBe(key(['src/'], undefined));
  });

  it('refuses malformed or getter-backed ownedPaths and expectedArtifacts as unavailable without running commands', async () => {
    const sparse: string[] = ['src/'];
    sparse.length = 2;
    const enormous: string[] = [];
    enormous.length = 5000;
    const overCap = Array.from({ length: 1025 }, () => 'src/');
    let getterRuns = 0;
    const revokedElement = new Proxy(['src/'], {
      getOwnPropertyDescriptor() {
        throw new Error('reflection refused');
      },
    });
    const malformedValues: readonly [string, unknown][] = [
      ['null', null],
      ['a string', 'src/'],
      ['an array-like object', { length: 1, 0: 'src/' }],
      ['a sparse array', sparse],
      ['an enormous-length array', enormous],
      ['an array over the cap', overCap],
      ['a non-string entry', [7]],
      ['a blank entry', ['']],
      ['a prototype-polluting entry', ['constructor']],
      ['a __proto__ entry', ['__proto__']],
      ['a proxy whose reflection throws', revokedElement],
    ];

    for (const field of ['ownedPaths', 'expectedArtifacts'] as const) {
      for (const [label, value] of malformedValues) {
        const { adapter, executor, fakeDiff } = makeAdapter(happyGit);
        const result = await adapter.evaluateGatePredicates({ ...REQUEST, [field]: value } as unknown as EvaluateGatePredicatesRequest);
        expect(result, `${field} as ${label}`).toEqual({
          outcome: 'unavailable',
          reason: 'gate predicate request is malformed',
        });
        expect(executor.argvRecords, `${field} as ${label}`).toHaveLength(0);
        expect(fakeDiff.requests, `${field} as ${label}`).toHaveLength(0);
      }

      const getterRequest = Object.defineProperty({ ...REQUEST }, field, {
        enumerable: true,
        get() {
          getterRuns += 1;
          return ['src/'];
        },
      }) as EvaluateGatePredicatesRequest;
      const { adapter, executor } = makeAdapter(happyGit);
      expect(await adapter.evaluateGatePredicates(getterRequest), `${field} as a getter`).toEqual({
        outcome: 'unavailable',
        reason: 'gate predicate request is malformed',
      });
      expect(executor.argvRecords, `${field} as a getter`).toHaveLength(0);
    }

    expect(getterRuns).toBe(0);
  });

  it('accepts a 1024-entry owned or expected list and refuses 1025 entries', async () => {
    for (const field of ['ownedPaths', 'expectedArtifacts'] as const) {
      const ok = makeAdapter(happyGit);
      const accepted = await ok.adapter.evaluateGatePredicates({
        ...REQUEST,
        [field]: Array.from({ length: 1024 }, () => 'src/'),
      } as unknown as EvaluateGatePredicatesRequest);
      expect(accepted.outcome, `${field} at the cap`).toBe('evaluated');
      expect(ok.fakeDiff.requests, `${field} at the cap`).toHaveLength(1);

      const over = makeAdapter(happyGit);
      expect(
        await over.adapter.evaluateGatePredicates({
          ...REQUEST,
          [field]: Array.from({ length: 1025 }, () => 'src/'),
        } as unknown as EvaluateGatePredicatesRequest),
        `${field} over the cap`,
      ).toEqual({ outcome: 'unavailable', reason: 'gate predicate request is malformed' });
    }
  });

  it('still accepts, as before, an expected artifact of 16384 characters and refuses one of 16385', async () => {
    for (const [length, outcome] of [[16_384, 'evaluated'], [16_385, 'unavailable']] as const) {
      const { adapter } = makeAdapter(happyGit);
      const result = await adapter.evaluateGatePredicates({ ...REQUEST, expectedArtifacts: ['d'.repeat(length)] });
      expect(result.outcome, String(length)).toBe(outcome);
    }
  });

  it('refuses a request Proxy that hides ownedPaths or expectedArtifacts, and runs no scan', async () => {
    for (const hidden of ['ownedPaths', 'expectedArtifacts'] as const) {
      const { adapter, executor, fakeDiff } = makeAdapter(happyGit);
      const target = { ...REQUEST, [hidden]: ['src/'] };
      const hiding = new Proxy(target, {
        getOwnPropertyDescriptor: (t, key) => (key === hidden ? undefined : Reflect.getOwnPropertyDescriptor(t, key)),
      });
      expect(await adapter.evaluateGatePredicates(hiding as unknown as EvaluateGatePredicatesRequest), hidden).toEqual({
        outcome: 'unavailable',
        reason: 'gate predicate request is malformed',
      });
      expect(fakeDiff.requests, hidden).toHaveLength(0);
      expect(executor.argvRecords.filter((argv) => argv.includes('rev-list')), hidden).toHaveLength(0);
    }
  });

  it('refuses a Proxy-controlled ownedPaths as malformed without running any of its traps', async () => {
    let trapRuns = 0;
    const counted = (): void => {
      trapRuns += 1;
    };
    const proxied = new Proxy(['src/'], {
      get(target, property, receiver) {
        counted();
        return Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        counted();
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
      ownKeys(target) {
        counted();
        return Reflect.ownKeys(target);
      },
    });
    const { adapter, executor, fakeDiff } = makeAdapter(happyGit);

    const result = await adapter.evaluateGatePredicates({ ...REQUEST, ownedPaths: proxied } as unknown as EvaluateGatePredicatesRequest);

    expect(result).toEqual({ outcome: 'unavailable', reason: 'gate predicate request is malformed' });
    expect(trapRuns).toBe(0);
    expect(executor.argvRecords).toHaveLength(0);
    expect(fakeDiff.requests).toHaveLength(0);
  });

  it("refuses agy attempt without a relay target when its own host holds the worktree", async () => {
    const executor = new ScriptedExecutor(() => ({ exitCode: 0 }));
    let resolverCalls = 0;
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => {
        resolverCalls += 1;
        return { ok: true, executor };
      },
    });
    const request = {
      ...REQUEST,
      runner: AGY_RUNNER,
    } as unknown as EvaluateGatePredicatesRequest;

    expect(await adapter.evaluateGatePredicates(request)).toEqual({
      outcome: "unavailable",
      reason: "agy gate requires a relay target",
    });
    expect(resolverCalls).toBe(1);
    expect(executor.argvRecords).toHaveLength(0);
  });

  it("evaluates relay gate from a detached worktree on the relay host and reaps it after completion", async () => {
    const { state, script } = relayHappyScript();
    const { adapter, agyExecutor, executor, fakeDiff, resolverCalls } =
      makeRelayHarness(script);

    const results = evaluatedResults(
      await adapter.evaluateGatePredicates(relayRequest()),
    );

    expect(results.map((result) => result.verdict)).toEqual([
      "pass",
      "pass",
      "pass",
    ]);
    expect(agyExecutor.argvRecords).toHaveLength(0);
    expect(resolverCalls).toHaveLength(1);
    expect((resolverCalls[0] as { readonly hostName?: string }).hostName).toBe(
      "relay",
    );
    const detachedWorktreePath = state.detachedPath;
    expect(detachedWorktreePath).toMatch(
      /^\/srv\/gates\/pf-gate-[0-9a-f]{24}$/,
    );
    if (detachedWorktreePath === undefined) {
      throw new Error("expected a detached relay worktree path");
    }
    expect(executor.argvRecords).toContainEqual(
      hardenedGitArgv(RELAY_BARE_PATH, ["cat-file", "-e", `${HEAD}^{commit}`]),
    );
    expect(executor.argvRecords).toContainEqual([
      "test",
      "-e",
      detachedWorktreePath,
    ]);
    expect(executor.argvRecords).toContainEqual(
      hardenedGitArgv(RELAY_BARE_PATH, [
        "worktree",
        "add",
        "--detach",
        detachedWorktreePath,
        HEAD,
      ]),
    );
    expect(fakeDiff.requests[0]?.worktreePath).toBe(detachedWorktreePath);
    expect(
      executor.argvRecords.some(
        (argv) =>
          argv.includes("git") &&
          argv[argv.indexOf("-C") + 1] === detachedWorktreePath &&
          argv.includes("rev-parse") &&
          argv.includes("HEAD"),
      ),
    ).toBe(true);
    expect(
      executor.argvRecords.some(
        (argv) =>
          argv.includes("git") &&
          argv[argv.indexOf("-C") + 1] === detachedWorktreePath &&
          argv.includes("merge-base"),
      ),
    ).toBe(true);
    const command = executor.argvRecords.find(
      (argv) => argv[0] === "sh" && argv.includes("/usr/local/bin/gate-slot"),
    );
    expect(command).toContain(detachedWorktreePath);
    expect(command).toContain("FLEET_V2_GATE_SLOTS=2");
    const remove = executor.argvRecords.find(
      (argv) => argv.includes("worktree") && argv.includes("remove"),
    );
    const commandIndex = executor.argvRecords.indexOf(command as string[]);
    const removeIndex = executor.argvRecords.indexOf(remove as string[]);
    expect(remove).toEqual(
      hardenedGitArgv(RELAY_BARE_PATH, [
        "worktree",
        "remove",
        "--force",
        detachedWorktreePath,
      ]),
    );
    expect(removeIndex).toBeGreaterThan(commandIndex);
    expect(executor.argvRecords.some((argv) => argv[0] === "rm")).toBe(false);

    const failedReap = relayHappyScript({ removeExitCode: 1 });
    const failedHarness = makeRelayHarness(failedReap.script);
    const failedResult =
      await failedHarness.adapter.evaluateGatePredicates(relayRequest());
    expect(failedResult).toEqual({
      outcome: "unavailable",
      reason: "could not remove relay gate worktree",
    });
    expect(
      failedHarness.executor.argvRecords.some((argv) => argv[0] === "rm"),
    ).toBe(false);
    expect(
      failedHarness.executor.argvRecords.some((argv) => argv.includes("prune")),
    ).toBe(false);

    const failedReapError = relayHappyScript({ removeError: true });
    const failedReapErrorHarness = makeRelayHarness(failedReapError.script);
    expect(
      await failedReapErrorHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "could not remove relay gate worktree",
    });
    expect(
      failedReapErrorHarness.executor.argvRecords.some((argv) => argv[0] === "rm"),
    ).toBe(false);
    expect(
      failedReapErrorHarness.executor.argvRecords.some((argv) =>
        argv.includes("prune"),
      ),
    ).toBe(false);
  });

  it("relay gate keeps detached worktree while pending and reaps it once evaluated", async () => {
    const { state, script } = relayHappyScript();
    const { adapter, executor } = makeRelayHarness(script, { detached: true });
    const jobKey = "relay-job";
    const jobRef = gateJobKeyHash(jobKey) + "-c0";
    const request = relayRequest({
      jobKey,
      knownJobs: [
        {
          jobRef,
          host: RELAY_HOST,
          startedAtIso: "2026-12-18T00:00:00.000Z",
          deadlineIso: "2099-12-18T00:00:00.000Z",
          key: "d".repeat(64),
        },
      ],
    });

    const first = await adapter.evaluateGatePredicates(request);
    expect(first.outcome).toBe("pending");
    expect(
      executor.argvRecords.filter(
        (argv) => argv.includes("worktree") && argv.includes("add"),
      ),
    ).toHaveLength(1);
    expect(
      executor.argvRecords.filter(
        (argv) => argv.includes("worktree") && argv.includes("remove"),
      ),
    ).toHaveLength(0);

    state.pollFinished = true;
    const second = await adapter.evaluateGatePredicates(request);
    expect(second.outcome).toBe("evaluated");
    expect(
      executor.argvRecords.filter(
        (argv) => argv.includes("worktree") && argv.includes("add"),
      ),
    ).toHaveLength(1);
    expect(
      executor.argvRecords.filter(
        (argv) => argv.includes("worktree") && argv.includes("remove"),
      ),
    ).toHaveLength(1);
    expect(
      executor.argvRecords.filter(
        (argv) => argv.includes("worktree") && argv.includes("list"),
      ),
    ).toHaveLength(1);
    expect(
      executor.argvRecords.filter(
        (argv) => argv.includes("--verify") && argv.includes("HEAD"),
      ),
    ).toHaveLength(1);
    expect(
      executor.argvRecords.filter((argv) => argv.includes("symbolic-ref")),
    ).toHaveLength(1);
    const existenceProbes = executor.argvRecords.filter(
      (argv) => argv[0] === "test" && argv.includes("-e"),
    );
    expect(existenceProbes).toHaveLength(2);
    expect(new Set(existenceProbes.map((argv) => argv[2]))).toEqual(
      new Set([state.detachedPath]),
    );
  });

  it("relay gate refuses malformed, getter-backed, or Proxy relay inputs before any command runs", async () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const validRelay = {
      runner: RELAY_RUNNER,
      barePath: RELAY_BARE_PATH,
      worktreeRoot: RELAY_WORKTREE_ROOT,
    };
    const getterRelayRequest = relayRequest();
    Object.defineProperty(getterRelayRequest, "relay", {
      enumerable: true,
      get() {
        getterRuns += 1;
        return validRelay;
      },
    });
    const runnerGetterRequest = relayRequest();
    Object.defineProperty(runnerGetterRequest, "runner", {
      enumerable: true,
      get() {
        getterRuns += 1;
        return AGY_RUNNER;
      },
    });
    const relayRunnerGetter = {
      barePath: RELAY_BARE_PATH,
      worktreeRoot: RELAY_WORKTREE_ROOT,
    };
    Object.defineProperty(relayRunnerGetter, "runner", {
      enumerable: true,
      get() {
        getterRuns += 1;
        return RELAY_RUNNER;
      },
    });
    const proxiedRelay = new Proxy(validRelay, {
      get(target, property, receiver) {
        trapRuns += 1;
        return Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        trapRuns += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
      ownKeys(target) {
        trapRuns += 1;
        return Reflect.ownKeys(target);
      },
    });
    const pollutedRelay = { ...validRelay };
    Object.defineProperty(pollutedRelay, "__proto__", {
      value: {},
      enumerable: true,
    });
    const nonPlainRelay = Object.assign(
      Object.create({ inherited: true }) as object,
      validRelay,
    );
    const nonPlainRelayRunner = Object.assign(
      Object.create({ inherited: true }) as object,
      RELAY_RUNNER,
    );
    const cases: [string, EvaluateGatePredicatesRequest][] = [
      ["a getter-backed relay", getterRelayRequest],
      ["a getter-backed request runner", runnerGetterRequest],
      [
        "a getter-backed relay runner",
        relayRequest({ relay: relayRunnerGetter }),
      ],
      ["a Proxy relay", relayRequest({ relay: proxiedRelay })],
      [
        "a Proxy request runner",
        relayRequest({
          runner: new Proxy(AGY_RUNNER, {
            get(target, property, receiver) {
              trapRuns += 1;
              return Reflect.get(target, property, receiver);
            },
          }),
        }),
      ],
      ["a primitive request runner", relayRequest({ runner: "agy" })],
      ["an array request runner", relayRequest({ runner: [] })],
      [
        "an invalid request runner kind",
        relayRequest({ runner: { ...AGY_RUNNER, kind: "other" } }),
      ],
      [
        "a polluted request runner",
        relayRequest({ runner: { ...AGY_RUNNER, constructor: "bad" } }),
      ],
      [
        "a non-plain request runner",
        relayRequest({
          runner: Object.assign(
            Object.create({ inherited: true }) as object,
            AGY_RUNNER,
          ),
        }),
      ],
      ["a null relay", relayRequest({ relay: null })],
      ["a primitive relay", relayRequest({ relay: "relay" })],
      ["an array relay", relayRequest({ relay: [] })],
      [
        "a null relay runner",
        relayRequest({ relay: { ...validRelay, runner: null } }),
      ],
      [
        "a primitive relay runner",
        relayRequest({ relay: { ...validRelay, runner: "relay" } }),
      ],
      [
        "an invalid relay runner port",
        relayRequest({
          relay: {
            ...validRelay,
            runner: { ...RELAY_RUNNER, remotePort: 1.5 },
          },
        }),
      ],
      ["a polluted relay", relayRequest({ relay: pollutedRelay })],
      ["a non-plain relay", relayRequest({ relay: nonPlainRelay })],
      [
        "a non-plain relay runner",
        relayRequest({ relay: { ...validRelay, runner: nonPlainRelayRunner } }),
      ],
      [
        "an agy relay runner",
        relayRequest({
          relay: {
            ...validRelay,
            runner: { ...RELAY_RUNNER, kind: "agy" },
          },
        }),
      ],
      [
        "a relay runner without a host",
        relayRequest({
          relay: {
            ...validRelay,
            runner: { ...RELAY_RUNNER, host: null, hostName: null },
          },
        }),
      ],
      [
        "a lone surrogate in the relay host",
        relayRequest({
          relay: {
            ...validRelay,
            runner: { ...RELAY_RUNNER, host: "relay\ud800" },
          },
        }),
      ],
    ];
    for (const [label, path] of [
      ["a relative bare path", "repos/fleet.git"],
      ["the filesystem root", "/"],
      ["a trailing slash", "/srv/repos/"],
      ["a doubled separator", "/srv//repos"],
      ["a parent segment", "/srv/repos/../escape"],
      ["a NUL byte", "/srv/repos/\0escape"],
      ["an overlong path", "/x".repeat(300)],
    ] as const) {
      cases.push([
        label,
        relayRequest({ relay: { ...validRelay, barePath: path } }),
      ]);
      cases.push([
        `an unsafe ${label.replace("bare ", "")}`,
        relayRequest({ relay: { ...validRelay, worktreeRoot: path } }),
      ]);
    }
    cases.push([
      "equal relay paths",
      relayRequest({
        relay: {
          ...validRelay,
          barePath: "/srv/relay",
          worktreeRoot: "/srv/relay",
        },
      }),
    ]);
    cases.push([
      "nested relay paths",
      relayRequest({
        relay: {
          ...validRelay,
          barePath: "/srv/repos/nested",
          worktreeRoot: "/srv/repos",
        },
      }),
    ]);

    for (const [label, request] of cases) {
      const { adapter, executor, resolverCalls } = makeRelayHarness(happyGit);
      expect(await adapter.evaluateGatePredicates(request), label).toEqual({
        outcome: "unavailable",
        reason: "gate predicate request is malformed",
      });
      expect(resolverCalls, label).toHaveLength(0);
      expect(executor.argvRecords, label).toHaveLength(0);
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);

    const untrusted = makeRelayHarness(happyGit, {
      trustedRoots: { bareRoots: ["/other"], worktreeRoots: ["/other"] },
    });
    expect(
      await untrusted.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "relay target is not trusted",
    });
    expect(untrusted.resolverCalls).toHaveLength(0);
    expect(untrusted.executor.argvRecords).toHaveLength(0);

    const symlinked = relayHappyScript({ symlink: true });
    const symlinkHarness = makeRelayHarness(symlinked.script);
    expect(
      await symlinkHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "relay target is not trusted",
    });
    expect(
      symlinkHarness.executor.argvRecords.some(
        (argv) => argv.includes("worktree") && argv.includes("add"),
      ),
    ).toBe(false);
  });

  it("relay gate refuses missing relayed commit, conflicting existing worktree, or failed worktree add", async () => {
    const invalid = makeRelayHarness(happyGit);
    const invalidResult = evaluatedResults(
      await invalid.adapter.evaluateGatePredicates(
        relayRequest({ candidateHeadSha: "not-a-sha" }),
      ),
    );
    expect(invalidResult[0]).toMatchObject({
      name: "commit",
      verdict: "fail",
      detail: "invalid base or candidate commit",
    });
    expect(invalidResult[1]).toMatchObject({
      name: "diff-check",
      verdict: "skipped",
    });
    expect(invalidResult[2]).toMatchObject({
      kind: "command",
      verdict: "skipped",
    });
    expect(invalid.executor.argvRecords).toHaveLength(0);
    expect(invalid.resolverCalls).toHaveLength(0);

    const missing = relayHappyScript({ catFileExitCode: 1 });
    const missingHarness = makeRelayHarness(missing.script);
    expect(
      await missingHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "relayed commit is not present in the bare relay",
    });
    expect(
      missingHarness.executor.argvRecords.some(
        (argv) => argv.includes("worktree") && argv.includes("add"),
      ),
    ).toBe(false);
    expect(
      missingHarness.executor.argvRecords.some((argv) => argv[0] === "rm"),
    ).toBe(false);

    const catFileError = relayHappyScript({ catFileError: true });
    const catFileErrorHarness = makeRelayHarness(catFileError.script);
    expect(
      await catFileErrorHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "relayed commit is not present in the bare relay",
    });
    expect(
      catFileErrorHarness.executor.argvRecords.some(
        (argv) => argv.includes("worktree") && argv.includes("add"),
      ),
    ).toBe(false);

    const probe = relayHappyScript({ probeExitCode: 2 });
    const probeHarness = makeRelayHarness(probe.script);
    expect(
      await probeHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "relay worktree probe did not complete",
    });
    expect(
      probeHarness.executor.argvRecords.some(
        (argv) => argv.includes("worktree") && argv.includes("add"),
      ),
    ).toBe(false);

    const probeError = relayHappyScript({ probeError: true });
    const probeErrorHarness = makeRelayHarness(probeError.script);
    expect(
      await probeErrorHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "relay worktree probe did not complete",
    });
    expect(
      probeErrorHarness.executor.argvRecords.some(
        (argv) => argv.includes("worktree") && argv.includes("add"),
      ),
    ).toBe(false);

    const conflictRequest = relayRequest();
    const conflictPath = expectedDetachedPath(conflictRequest);
    const conflicts = [
      relayHappyScript({ exists: true, listOutput: "" }),
      relayHappyScript({
        exists: true,
        listOutput: `worktree ${conflictPath}\nbranch refs/heads/main\n\n`,
      }),
      relayHappyScript({
        exists: true,
        listOutput: `worktree ${conflictPath}\nHEAD ${HEAD}\ndetached\n\n`,
        revParseOutput: "c".repeat(40) + "\n",
      }),
      relayHappyScript({
        exists: true,
        listOutput: `worktree ${conflictPath}\nHEAD ${HEAD}\ndetached\n\n`,
        symbolicRefExitCode: 0,
      }),
    ];
    for (const conflict of conflicts) {
      const harness = makeRelayHarness(conflict.script);
      expect(
        await harness.adapter.evaluateGatePredicates(conflictRequest),
      ).toEqual({
        outcome: "unavailable",
        reason: "relay gate worktree path conflict",
      });
      expect(
        harness.executor.argvRecords.some(
          (argv) => argv.includes("worktree") && argv.includes("remove"),
        ),
      ).toBe(false);
      expect(
        harness.executor.argvRecords.some((argv) => argv[0] === "rm"),
      ).toBe(false);
    }

    const failedAdd = relayHappyScript({ addExitCode: 1 });
    const failedAddHarness = makeRelayHarness(failedAdd.script);
    expect(
      await failedAddHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "could not create relay gate worktree",
    });
    expect(
      failedAddHarness.executor.argvRecords.some(
        (argv) => argv.includes("worktree") && argv.includes("remove"),
      ),
    ).toBe(false);
    expect(
      failedAddHarness.executor.argvRecords.some((argv) =>
        argv.includes("prune"),
      ),
    ).toBe(false);
    expect(
      failedAddHarness.executor.argvRecords.some((argv) => argv[0] === "rm"),
    ).toBe(false);

    const addError = relayHappyScript({ addError: true });
    const addErrorHarness = makeRelayHarness(addError.script);
    expect(
      await addErrorHarness.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "could not create relay gate worktree",
    });
    expect(
      addErrorHarness.executor.argvRecords.some(
        (argv) => argv.includes("worktree") && argv.includes("remove"),
      ),
    ).toBe(false);
    expect(
      addErrorHarness.executor.argvRecords.some((argv) => argv[0] === "rm"),
    ).toBe(false);

    const refused = makeRelayHarness(happyGit, { relayResolution: "refused" });
    expect(
      await refused.adapter.evaluateGatePredicates(relayRequest()),
    ).toEqual({
      outcome: "unavailable",
      reason: "relay host is unavailable",
    });
    expect(refused.executor.argvRecords).toHaveLength(0);
  });
});

describe('fixedNoExitCause', () => {
  const run = (over: Partial<CommandRunResult>): CommandRunResult => ({
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    ...over,
  });

  it('fixedNoExitCause maps each fixed cause code and returns null for any other run', () => {
    expect(fixedNoExitCause(run({ errorCode: 'spawn-error', error: 'gate job result is not authenticated' }))).toBe(
      'job-unauthenticated',
    );
    expect(fixedNoExitCause(run({ errorCode: 'max-buffer' }))).toBe('job-output-overrun');
    expect(fixedNoExitCause(run({ errorCode: 'spawn-error', error: 'gate job output exceeded its cap' }))).toBe(
      'job-output-overrun',
    );
    expect(fixedNoExitCause(run({ errorCode: 'spawn-error', error: 'gate job record is gone from the host' }))).toBe(
      'job-lost',
    );
    expect(fixedNoExitCause(run({ errorCode: 'timeout' }))).toBe('job-timeout');
    expect(fixedNoExitCause(run({ errorCode: 'spawn-error', error: 'gate job exceeded its deadline' }))).toBe(
      'job-timeout',
    );
    expect(fixedNoExitCause(run({ errorCode: 'spawn-error', error: 'gate job ended without an exit code' }))).toBe(
      'job-died-no-exit',
    );

    expect(fixedNoExitCause(run({ errorCode: 'spawn-error', error: 'ENOENT: some free text with /secret/path' }))).toBeNull();
    expect(fixedNoExitCause(run({ errorCode: 'spawn-error' }))).toBeNull();
    expect(fixedNoExitCause(run({ error: 'arbitrary free text' }))).toBeNull();
    expect(fixedNoExitCause(run({}))).toBeNull();
  });
});

describe('regression: already passing before this change', () => {
  it('keeps a typed timeout on yarn lint (not lint:arch) as unknown without the lint:arch timeout detail', async () => {
    const executor = {
      async run(argv: readonly string[]): Promise<CommandRunResult> {
        if (argv[0] === 'sh') {
          return {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: 'command exceeded its 1000ms timeout and its process tree was killed',
            errorCode: 'timeout',
          } as unknown as CommandRunResult;
        }
        return { exitCode: 0, signal: null, stdout: '', stderr: '', ...happyGit(argv) } as CommandRunResult;
      },
    } as CommandExecutorPort;
    let now = 0;
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor }),
      laneDiffCheckFor: () => new FakeLaneDiffCheck({ outcome: 'clean' }),
      nowMs: () => {
        now += 1;
        return now;
      },
    });
    const results = evaluatedResults(
      await adapter.evaluateGatePredicates({
        ...REQUEST,
        spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'lint'] }] },
      }),
    );
    expect(results[2]).toMatchObject({ kind: 'command', verdict: 'unknown' });
    expect(results[2]).not.toHaveProperty('cause');
    expect((results[2] as { detail?: string }).detail).not.toBe('lint:arch timed out before it finished');
  });
});

describe("GatePredicateAdapter with a worktreeHost", () => {
  const HOME: RunnerForAttemptHostSpec = {
    transport: "ssh",
    sshAlias: "home.example",
    roles: ["lane-runner"],
    runner: { kind: "opencode", port: 4096, gateSlot: { path: "/usr/local/bin/gate-slot", slots: 2 } },
  };
  function homedRequest(): EvaluateGatePredicatesRequest {
    return {
      ...REQUEST,
      runner: { ...AGY_RUNNER, host: "copy.example", hostName: "copy" },
    } as unknown as EvaluateGatePredicatesRequest;
  }

  it("evaluates a homed record on the named host with its gate slot", async () => {
    const executor = new ScriptedExecutor((argv) => (argv[0] === "sh" ? { exitCode: 0 } : happyGit(argv)));
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor, hostSpec: HOME, worktreeHostName: "home" }),
      laneDiffCheckFor: () => new FakeLaneDiffCheck({ outcome: "clean" }),
      nowMs: () => 1,
    });
    const results = evaluatedResults(await adapter.evaluateGatePredicates(homedRequest()));
    expect(results.map((result) => result.verdict)).toEqual(["pass", "pass", "pass"]);
    expect(executor.argvRecords.find((argv) => argv[0] === "sh")).toContain("FLEET_V2_GATE_SLOTS=2");
  });

  it("refuses an agy record that names no worktree host, whatever host it resolves to", async () => {
    const executor = new ScriptedExecutor(() => ({ exitCode: 0 }));
    const resolved: unknown[] = [];
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: (runner) => {
        resolved.push(runner);
        return { ok: true, executor, hostSpec: HOME };
      },
    });
    expect(await adapter.evaluateGatePredicates(homedRequest())).toEqual({
      outcome: "unavailable",
      reason: "agy gate requires a relay target",
    });
    expect(resolved).toHaveLength(1);
    expect(executor.argvRecords).toHaveLength(0);
  });

  it("shares one slot budget between a homed record and the named host own records", async () => {
    let running = 0;
    let peak = 0;
    class SlowExecutor extends ScriptedExecutor {
      override async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
        if (argv[0] !== "sh") {
          return super.run(argv, options);
        }
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((done) => setTimeout(done, 20));
        running -= 1;
        return super.run(argv, options);
      }
    }
    const executor = new SlowExecutor((argv) => (argv[0] === "sh" ? { exitCode: 0 } : happyGit(argv)));
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: (runner) => ({
        ok: true,
        executor,
        hostSpec: { ...HOME, runner: { ...HOME.runner, gateSlot: { path: "/usr/local/bin/gate-slot", slots: 1 } } },
        ...(runner?.hostName === "copy" ? { worktreeHostName: "home" } : {}),
      }),
      laneDiffCheckFor: () => new FakeLaneDiffCheck({ outcome: "clean" }),
      nowMs: () => 1,
    });
    const own = {
      ...REQUEST,
      runner: { ...AGY_RUNNER, kind: "opencode", remotePort: 4096, host: "home.example", hostName: "home" },
    } as unknown as EvaluateGatePredicatesRequest;
    const outcomes = await Promise.all([
      adapter.evaluateGatePredicates(homedRequest()),
      adapter.evaluateGatePredicates(own),
    ]);
    expect(outcomes.map((outcome) => outcome.outcome)).toEqual(["evaluated", "evaluated"]);
    expect(peak).toBe(1);
  });
});

// REPLAY-1: the stored detail of a turbo command states how many tasks came from the cache.
// Information only: the verdict, the exit code and every other field keep the value they had.
describe('GatePredicateAdapter turbo cache count in the detail', () => {
  const TURBO_SUMMARY = ' Tasks:    12 successful, 12 total\nCached:    10 cached, 12 total\n  Time:    4.2s \n';

  function scriptFor(buildResult: Partial<CommandRunResult>): (argv: readonly string[]) => Partial<CommandRunResult> {
    return (argv) => {
      if (argv.includes('build')) {
        return buildResult;
      }
      return happyGit(argv);
    };
  }

  it('stores the count behind the exit code and keeps the verdict', async () => {
    const { adapter } = makeAdapter(scriptFor({ exitCode: 0, stdout: TURBO_SUMMARY }));
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'pass', exitCode: 0, detail: 'exit 0, 10 of 12 tasks from the cache' });
  });

  it('keeps exit 1 in front when the command failed', async () => {
    const { adapter } = makeAdapter(scriptFor({ exitCode: 1, stdout: TURBO_SUMMARY }));
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ verdict: 'fail', exitCode: 1, detail: 'exit 1, 10 of 12 tasks from the cache' });
  });

  it('keeps the detail as it was when there is no summary', async () => {
    const { adapter } = makeAdapter(scriptFor({ exitCode: 0, stdout: 'a:build: built a\n' }));
    const results = evaluatedResults(await adapter.evaluateGatePredicates(REQUEST));
    expect(results[2]).toMatchObject({ detail: 'exit 0' });
    expect((results[2] as { detail: string }).detail).toBe('exit 0');
  });
});
