// A gate wrapper that cannot start a command prints its own reason line directly before the fixed slot line and
// exits 75. These tests cover how that reason reaches the result detail, and every case where it must not. Git and
// the job poll are answered in memory; the first test runs a real stand-in slot program.

import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { GateJobRecord, GatePredicateResult } from '../../../application/ports/out/GatePredicatePort.out-port.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const SLOT_LINE = 'gate-slot: no slot within the wait limit';
const PLAIN_DETAIL = 'gate slot wait limit reached';
const EXHAUSTED_DETAIL = 'gate slot wait retries exhausted';
const BARE = 'gate view unavailable';
const T0 = 1_700_000_000;
const NOW = 5_000_000;

const ran = (exitCode: number, stderr = '', stdout = ''): CommandRunResult => ({ exitCode, signal: null, stdout, stderr });

function git(argv: readonly string[]): CommandRunResult {
  if (argv.includes('rev-parse')) return ran(0, '', HEAD + '\n');
  return ran(0, '', argv.includes('rev-list') ? '1\n' : '');
}

interface Setup {
  readonly worktreePath?: string;
  /** Absent uses a fixed path; `null` declares no gate slot. */
  readonly slotPath?: string | null;
  readonly detached?: boolean;
  /** What git answers in place of a clean worktree at the head. */
  readonly git?: (argv: readonly string[]) => CommandRunResult;
  /** The jobs an earlier pass recorded; a pass adds its own. */
  readonly jobs?: GateJobRecord[];
}

/** The result of the one gate command when every non-git call is answered by `answer`. */
async function commandResult(
  answer: (argv: readonly string[], input: string | undefined) => CommandRunResult,
  setup: Setup = {},
): Promise<GatePredicateResult> {
  const executor: CommandExecutorPort = {
    run: async (argv, options) => (argv.includes('git') ? (setup.git ?? git)(argv) : answer(argv, options?.input)),
  };
  const { slotPath = '/gate-slot', detached = false } = setup;
  let now = NOW;
  const adapter = new GatePredicateAdapter({
    executorForRecordedHost: () => ({
      ok: true,
      executor,
      hostSpec: {
        transport: 'local',
        runner: { kind: 'opencode', port: 4096, ...(slotPath === null ? {} : { gateSlot: { path: slotPath, slots: 1 } }) },
      },
    }),
    laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
    detachedGateJobs: detached,
    detachedGateJobOptions: { root: '/state' },
    nowMs: () => now,
    gateSleep: async (ms: number) => {
      now += ms;
    },
  });
  const result = await adapter.evaluateGatePredicates({
    attemptId: 'attempt-1',
    worktreePath: setup.worktreePath ?? '/wt',
    runner: null,
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', 'cmd.mjs'] }] },
    ...(detached ? { jobKey: 'run-1', knownJobs: [...(setup.jobs ?? [])], recordJob: async (job: GateJobRecord) => { setup.jobs?.push(job); } } : {}),
  });
  if (result.outcome !== 'evaluated') throw new Error('expected an evaluated gate, got ' + result.outcome);
  const command = result.results.find((entry) => entry.kind === 'command');
  if (command === undefined) throw new Error('expected a command result');
  return command;
}

const withStderr = (stderr: string, exitCode = 75, setup: Setup = {}): Promise<GatePredicateResult> =>
  commandResult(() => ran(exitCode, stderr), setup);

const refusal = (text: string): string => `gate-sandbox:${text}\n${SLOT_LINE}\n`;

/** A detached host where every job ends with exit 75 and the stderr that `stderrOf` gives for its role. */
async function detachedResult(stderrOf: (role: string) => string, setup: Setup = {}): Promise<{ starts: string[]; command: GatePredicateResult }> {
  const starts: string[] = [];
  const keys = new Map<string, string>();
  const roleOf = (jobRef: string): string => jobRef.slice(jobRef.lastIndexOf('-') + 1);
  const command = await commandResult(
    (argv, input) => {
      if (argv[0] === 'tail') {
        const path = argv.at(-1) ?? '';
        return ran(0, '', path.endsWith('/stderr') ? stderrOf(roleOf(path.split('/').at(-2) ?? '')) : '');
      }
      if (argv[3] !== 'fleet-gate-poll') return ran(0);
      const jobRef = argv[5] ?? '';
      if (argv[6] === 'start') {
        starts.push(roleOf(jobRef));
        keys.set(jobRef, (input ?? '').trim());
        return ran(0, '', `RUNNING ${T0} ${T0 + 60}\n`);
      }
      const ended = T0 + 5;
      const key = keys.get(jobRef) ?? setup.jobs?.find((job) => job.jobRef === jobRef)?.key ?? '';
      const mac = createHmac('sha256', key).update(`${jobRef}|75|${ended}`).digest('hex');
      return ran(0, '', `FINISHED ${T0} ${ended} 75 ${ended} ${mac}\n`);
    },
    { ...setup, detached: true },
  );
  return { starts, command };
}

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Runs the gate command for real through a slot program with this body. */
function throughSlotProgram(body: string): Promise<GatePredicateResult> {
  const folder = mkdtempSync(join(tmpdir(), 'gate-view-'));
  folders.push(folder);
  const slotPath = join(folder, 'slot');
  writeFileSync(slotPath, '#!/bin/sh\n' + body, { mode: 0o755 });
  return commandResult(
    (argv) => {
      const child = spawnSync(argv[0] ?? '', argv.slice(1), { encoding: 'utf8' });
      return { exitCode: child.status, signal: child.signal, stdout: child.stdout, stderr: child.stderr };
    },
    { worktreePath: folder, slotPath },
  );
}

describe('GatePredicateAdapter gate view start failure', () => {
  it('distinguishes sandbox start failure from slot wait limit via real stand-in slot program', async () => {
    const slotLine = `echo '${SLOT_LINE}' >&2\nexit 75\n`;
    const unavailable = await throughSlotProgram(`echo 'gate-sandbox: the trial start failed' >&2\n${slotLine}`);
    const full = await throughSlotProgram(slotLine);
    const shared = { verdict: 'unknown', exitCode: 75, cause: 'gate-slot-wait-limit' };
    expect(unavailable).toMatchObject({ ...shared, detail: `${BARE}: the trial start failed` });
    expect(full).toMatchObject({ ...shared, detail: PLAIN_DETAIL });
  });

  it('stops retrying sandbox start failures once the retry limit is reached', async () => {
    const { starts, command } = await detachedResult((role) => refusal(` reason of ${role}`));
    expect(starts).toEqual(['c0', 'c100', 'c200', 'c300']);
    expect(command).toMatchObject({
      verdict: 'unknown',
      exitCode: 75,
      cause: 'gate-slot-wait-limit',
      detail: `${BARE}: reason of c300`,
    });
  });

  it('takes the detail from the last attempt when the attempts differ', async () => {
    const { command } = await detachedResult((role) => (role === 'c300' ? SLOT_LINE + '\n' : refusal(' not ready')));
    expect(command).toMatchObject({ cause: 'gate-slot-wait-limit', detail: EXHAUSTED_DETAIL });
  });

  it('bounds and cleans hostile stderr and ignores the fixed line when not last', async () => {
    const noise = 'x y\n'.repeat(50_000);
    const long = await withStderr(noise + refusal(' ' + 'ab '.repeat(100_000)));
    expect(long.detail).toBe(`${BARE}: ${'ab '.repeat(40)}`.trimEnd());

    const cleaned: readonly (readonly [string, string])[] = [
      [' \u001b[31mthe\u0000 trial\u001b[0m \t  start\u0007 failed\u007f \r', `${BARE}: the trial start failed`],
      [' \u001b]0;title\u0007no folder', `${BARE}: no folder`],
      [' __proto__', `${BARE}: __proto__`],
      ['', BARE],
      [' \u001b[31m\u0000\t\u001b[0m ', BARE],
    ];
    for (const [text, detail] of cleaned) {
      expect(await withStderr(refusal(text))).toMatchObject({ verdict: 'unknown', cause: 'gate-slot-wait-limit', detail });
    }

    for (const after of ['later output\n', '\n']) {
      const middle = await withStderr(refusal(' not ready') + after);
      expect(middle).toMatchObject({ verdict: 'fail', detail: 'exit 75' });
      expect(middle).not.toHaveProperty('cause');
    }
  });

  it('keeps a command exit 75 or non-75 sandbox text as the command result', async () => {
    const own = [
      await withStderr('gate-sandbox: not ready\n'),
      await withStderr(refusal(' not ready'), 1),
      await withStderr(refusal(' not ready'), 75, { slotPath: null }),
    ];
    expect(own.map(({ verdict, exitCode, detail }) => [verdict, exitCode, detail])).toEqual([
      ['fail', 75, 'exit 75'],
      ['fail', 1, 'exit 1'],
      ['fail', 75, 'exit 75'],
    ]);
    for (const result of own) expect(result).not.toHaveProperty('cause');
    expect(await withStderr(refusal(' not ready'), 0)).toMatchObject({ verdict: 'pass', exitCode: 0 });

    const errored = await commandResult(() => ({ ...ran(75, refusal(' not ready')), error: 'timed out' }));
    expect(errored.verdict).toBe('unknown');
    expect(errored.detail).not.toContain(BARE);
    expect(errored).not.toHaveProperty('cause');
  });

  it('keeps the slot wait detail when the wrapper line is absent or not directly before the last line', async () => {
    const before = [
      '',
      '\n',
      'ssh: a warning\n',
      'gate-sandbox: not ready\nssh: a warning\n',
      'gate-sandbox: not ready\n\n',
      'note gate-sandbox: not ready\n',
      'gate-sandbox not ready\n',
    ];
    for (const text of before) {
      const result = await withStderr(text + SLOT_LINE + '\n');
      expect(result).toMatchObject({ verdict: 'unknown', cause: 'gate-slot-wait-limit', detail: PLAIN_DETAIL });
    }
  });

  it('never puts secret-shaped wrapper text into the detail', async () => {
    const [head, tail] = ['ghp' + '_' + 'A1b2C3d4E5', 'F6g7H8i9J0k1L2'];
    const prefix = 'bad value ' + 'word '.repeat(20);
    expect(prefix.length).toBe(110);
    expect(prefix.length + (head + tail).length).toBe(138);
    const shaped = [
      head + tail,
      `${head}\u001b[0m${tail}`,
      `${head}\u0000${tail}`,
      // Behind the length limit of the detail, and across it (first 10 chars of head inside the 120-char cut).
      'word '.repeat(60) + head + tail,
      'word '.repeat(20) + head + tail,
    ];
    for (const text of shaped) {
      expect((await withStderr(refusal(` bad value ${text} given`))).detail).toBe(BARE);
    }
    expect((await withStderr(refusal(' password=hunter22 refused'))).detail).toBe(`${BARE}: password=<withheld> refused`);
  });
});

describe('GatePredicateAdapter: the .git folder changed during a check', () => {
  const CHANGED_LINE = 'gate-sandbox: no result, look at the .git folder before the next check';
  const REASON = 'the .git folder of the worktree changed while the command ran';
  const changed = `some output\ngate-sandbox: ${REASON}\n${CHANGED_LINE}\n`;
  const RESULT = { verdict: 'unknown', exitCode: 75, cause: 'git-folder-changed', detail: REASON };

  it('is unknown with the line before the last one as its detail, direct through a real slot program', async () => {
    expect(await throughSlotProgram(`echo 'gate-sandbox: ${REASON}' >&2\necho '${CHANGED_LINE}' >&2\nexit 75\n`)).toMatchObject(RESULT);
  });

  it('is the same for a detached check, which is started once', async () => {
    const { starts, command } = await detachedResult(() => changed);
    expect(starts).toEqual(['c0']);
    expect(command).toMatchObject(RESULT);
  });

  it('has a fixed detail when the wrapper gives no reason line or one that is withheld', async () => {
    for (const before of ['', 'other text\n', `gate-sandbox: ghp_${'a'.repeat(36)}\n`]) {
      expect(await withStderr(before + CHANGED_LINE + '\n')).toMatchObject({ ...RESULT, detail: 'the .git folder of the worktree changed' });
    }
  });

  it('is the command\'s own failure with another exit code, with the line not last, or without a gate slot', async () => {
    for (const result of [
      await withStderr(changed, 1),
      await withStderr(changed + 'more\n'),
      await withStderr(changed, 75, { slotPath: null }),
    ]) {
      expect(result.verdict).toBe('fail');
      expect(result.cause).toBeUndefined();
    }
  });

  it('wins when the changed folder also fails the commit predicate of the pass that reads the job', async () => {
    const jobs: GateJobRecord[] = [];
    await detachedResult(() => changed, { jobs });
    expect(jobs).toHaveLength(1);
    const broken = { jobs, git: () => ran(128, 'fatal: not a git repository') };
    const { starts, command } = await detachedResult(() => changed, broken);
    expect(starts).toEqual([]);
    expect(command).toMatchObject(RESULT);
    // Any other end of the job leaves the commit predicate in charge.
    expect((await detachedResult(() => 'exit\n', broken)).command.verdict).toBe('skipped');
  });

  it('is told for the install before the command, which then does not start', async () => {
    const calls: string[] = [];
    const command = await commandResult((argv) => {
      if (argv.includes('/gate-slot')) {
        calls.push(argv.includes('install') ? 'install' : 'command');
        return ran(75, changed);
      }
      return ran(argv.some((part) => part.includes('.yarn-state.yml')) ? 1 : 0);
    });
    expect(calls).toEqual(['install']);
    expect(command).toMatchObject(RESULT);
  });
});
