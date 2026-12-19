// Gate sequence start: the real supervisor script on a local shell. Commands run in order, each as its own job with
// its own authenticated exit file; the supervisor advances only on its own wait status, ends on any non-zero status
// and never reads stderr or an `exit` file. The start refuses with one typed word and starts nothing.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, gateResultMacValid } from '../DetachedGateJobs.helper.js';
import {
  CLEANED_NAMES,
  parseSequenceStartLine,
  SEQUENCE_START_SCRIPT,
  SEQUENCE_SUPERVISOR_SCRIPT,
  SEQUENCE_WRAPPER_SCRIPT,
  sequenceStartArgs,
  sequenceSupervisorRef,
  type SequenceCommand,
  type SequenceStartRequest,
} from '../GateSequence.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const HASH = 'a1'.repeat(12);
const RUN_ID = 'c3'.repeat(32);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (): string => randomBytes(32).toString('hex');

describe('GateSequence start', () => {
  let base: string;
  let root: string;
  let ptrace: string;
  let worktree: string;
  let head: string;
  let jobs: DetachedGateJobs;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-seq-'));
    root = join(base, 'state');
    ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
    worktree = join(base, 'work tree');
    mkdirSync(worktree);
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'a');
    head = git('rev-parse', 'HEAD').trim();
    jobs = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace });
  });

  afterEach(() => {
    try {
      chmodSync(root, 0o700);
    } catch {
      // the root may not exist
    }
    rmSync(base, { recursive: true, force: true });
  });

  const git = (...args: string[]): string => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' });
  const dirOf = (index: number): string => join(root, `${HASH}-c${String(index)}`);
  const supervisorDir = (): string => join(root, sequenceSupervisorRef(HASH));
  const command = (index: number, script: string, seconds = 30): SequenceCommand => ({
    ref: `${HASH}-c${String(index)}`,
    timeoutSeconds: seconds,
    argv: ['sh', '-c', script],
    key: hex(),
  });
  const request = (commands: SequenceCommand[], over: Partial<SequenceStartRequest> = {}): SequenceStartRequest => ({
    keyHash: HASH,
    runId: RUN_ID,
    headSha: head,
    worktree,
    commands,
    ...over,
  });
  const waitEnded = async (): Promise<string> => {
    const marker = join(supervisorDir(), 'ended');
    for (let i = 0; i < 200; i += 1) {
      if (existsSync(marker)) {
        return readFileSync(marker, 'utf8').trim();
      }
      await sleep(100);
    }
    throw new Error('the sequence did not end');
  };
  const waitFor = async (path: string): Promise<void> => {
    for (let i = 0; i < 100; i += 1) {
      if (existsSync(path)) {
        return;
      }
      await sleep(100);
    }
    throw new Error('missing ' + path);
  };
  const exitOf = (index: number): { code: number; ended: number; mac: string } => {
    const [code, ended, mac] = readFileSync(join(dirOf(index), 'exit'), 'utf8').trim().split(' ');
    return { code: Number(code), ended: Number(ended), mac: mac ?? '' };
  };

  it('runs the commands in order and starts the next the moment the previous exits 0', async () => {
    const t0 = join(base, 't0');
    const t1 = join(base, 't1');
    const commands = [
      command(0, `date +%s%N > "${t0}"; sleep 1`),
      command(1, `date +%s%N > "${t1}"`),
      command(2, 'true'),
    ];
    const started = await jobs.startSequence(request(commands));
    expect(started.ok).toBe(true);
    expect(await waitEnded()).toMatch(/^done \d+ 3$/);
    const gapMs = (Number(readFileSync(t1, 'utf8')) - Number(readFileSync(t0, 'utf8'))) / 1e6;
    expect(gapMs).toBeGreaterThan(900);
    expect(gapMs).toBeLessThan(2500);
    commands.forEach((c, index) => {
      const result = exitOf(index);
      expect(result.code).toBe(0);
      expect(gateResultMacValid(c.key, c.ref, result.code, result.ended, result.mac)).toBe(true);
    });
  }, 20_000);

  it('advances on its own wait status and ignores a forged exit file', async () => {
    const marker = join(base, 'ran-c1');
    const forged = `echo "0 1 ${'0'.repeat(64)}" > "${dirOf(0)}/exit"; mkdir "${dirOf(0)}/exit.tmp"`;
    await jobs.startSequence(request([command(0, forged), command(1, `touch "${marker}"`)]));
    expect(await waitEnded()).toMatch(/^failed \d+ 0 70$/);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(dirOf(1))).toBe(false);
  }, 20_000);

  it('ends the sequence when the exit file cannot be written because the wrapper then exits non-zero', async () => {
    await jobs.startSequence(request([command(0, `mkdir "${dirOf(0)}/exit.tmp"`), command(1, 'true')]));
    expect(await waitEnded()).toMatch(/^failed \d+ 0 70$/);
    expect(existsSync(join(dirOf(0), 'exit'))).toBe(false);
    expect(existsSync(dirOf(1))).toBe(false);
  }, 20_000);

  it('ends the sequence on any non-zero status without reading stderr', async () => {
    const c0 = command(0, 'echo "gate-slot: no slot within the wait limit" >&2; exit 75');
    await jobs.startSequence(request([c0, command(1, 'true')]));
    expect(await waitEnded()).toMatch(/^failed \d+ 0 75$/);
    const result = exitOf(0);
    expect(result.code).toBe(75);
    expect(gateResultMacValid(c0.key, c0.ref, result.code, result.ended, result.mac)).toBe(true);
    expect(existsSync(dirOf(1))).toBe(false);
  }, 20_000);

  it('ends the sequence when the next job directory already exists', async () => {
    const marker = join(base, 'ran-c1');
    mkdirSync(dirOf(1), { recursive: true });
    await jobs.startSequence(request([command(0, 'true'), command(1, `touch "${marker}"`)]));
    expect(await waitEnded()).toMatch(/^refused \d+ 1$/);
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(dirOf(1))).toEqual([]);
  }, 20_000);

  it('ends the sequence on a timed-out command and leaves no directory for the rest', async () => {
    await jobs.startSequence(request([command(0, 'sleep 5', 1), command(1, 'true')]));
    expect(await waitEnded()).toMatch(/^failed \d+ 0 137$/);
    expect(existsSync(join(dirOf(0), 'timed-out'))).toBe(true);
    expect(existsSync(dirOf(1))).toBe(false);
  }, 20_000);

  it('ends the sequence when the worktree head moved before a command', async () => {
    const marker = join(base, 'ran-c1');
    const move = `git -C "${worktree}" -c user.name=t -c user.email=t@t commit --allow-empty -q -m b`;
    await jobs.startSequence(request([command(0, move), command(1, `touch "${marker}"`)]));
    expect(await waitEnded()).toMatch(/^head-moved \d+ 1$/);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  it('ends the sequence when the root becomes unwritable in the middle', async () => {
    await jobs.startSequence(request([command(0, `chmod a-w "${root}"`), command(1, 'true')]));
    expect(await waitEnded()).toMatch(/^refused \d+ 1$/);
    expect(existsSync(dirOf(1))).toBe(false);
  }, 20_000);

  it('starts from a clean set of variables', async () => {
    const names = [...CLEANED_NAMES, ...Array.from({ length: 21 }, (_, i) => `k${String(i)}`)];
    const placeholder = 'PLACEHOLDER-' + hex();
    const seen = join(base, 'env');
    const commands = [command(0, `tr '\\000' '\\n' < /proc/$$/environ > "${seen}"`), command(1, 'true')];
    // The start process itself runs with every one of these names exported.
    const inherited: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    for (const name of names) {
      inherited[name] = placeholder;
    }
    const inner = new LocalExecutor();
    const exporting = new DetachedGateJobs(
      { run: (argv: readonly string[], options?: object) => inner.run(argv, { ...options, env: inherited }) } as unknown as CommandExecutorPort,
      { root, ptraceScopeFile: ptrace },
    );
    await exporting.startSequence(request(commands));
    expect(await waitEnded()).toMatch(/^done \d+ 2$/);
    const text = readFileSync(seen, 'utf8');
    expect(text.length).toBeGreaterThan(10);
    expect(text.includes(placeholder)).toBe(false);
    for (const name of names) {
      expect(text.split('\n').some((line) => line.startsWith(`${name}=`)), name).toBe(false);
    }
    expect(text.includes(commands[0]?.key ?? 'x')).toBe(false);
  }, 30_000);

  it('lists every name the scripts assign', () => {
    const assigned = new Set<string>();
    for (const script of [SEQUENCE_WRAPPER_SCRIPT, SEQUENCE_SUPERVISOR_SCRIPT, SEQUENCE_START_SCRIPT]) {
      for (const line of script.split('\n')) {
        if (line.trimStart().startsWith('#')) {
          continue;
        }
        for (const match of line.matchAll(/(?:^|[\s;&|({"])([A-Za-z_][A-Za-z0-9_]*)=(?!=)/g)) {
          assigned.add(match[1] ?? '');
        }
        for (const match of line.matchAll(/\bread\s+(?:-r\s+)?([A-Za-z_]\w*)/g)) {
          assigned.add(match[1] ?? '');
        }
        for (const match of line.matchAll(/\bfor\s+(\w+)\s+in\b/g)) {
          assigned.add(match[1] ?? '');
        }
      }
    }
    // IFS is the one assigned name that is left out of the list.
    assigned.delete('IFS');
    const missing = [...assigned].filter((name) => !CLEANED_NAMES.includes(name)).sort();
    expect(missing).toEqual([]);
    for (const name of [SEQUENCE_WRAPPER_SCRIPT, SEQUENCE_SUPERVISOR_SCRIPT, SEQUENCE_START_SCRIPT]) {
      expect(name.startsWith(`unset ${CLEANED_NAMES.join(' ')}\nset +a\n`)).toBe(true);
    }
  });

  // Runs the command wrapper text on its own with the given shell and environment; returns the command's environment.
  const runWrapper = (shell: string, env: Record<string, string>, key: string): string => {
    const dir = join(base, 'wrapper-job');
    mkdirSync(dir, { recursive: true });
    const seen = join(base, 'wrapper-env');
    execFileSync(
      shell,
      ['-c', SEQUENCE_WRAPPER_SCRIPT, 'fleet-gate-job', dir, '30', String(Math.floor(Date.now() / 1000) + 30), `${HASH}-c0`, ptrace, 'print(1)', '/usr/bin/python3', '/usr/bin/timeout', 'sh', '-c', `tr '\\000' '\\n' < /proc/$$/environ > "${seen}"`],
      { env, input: `${key}\n`, timeout: 20_000 },
    );
    return readFileSync(seen, 'utf8');
  };

  it('starts the command wrapper from a clean set of variables', () => {
    const key = hex();
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    for (const name of CLEANED_NAMES) {
      env[name] = 'x';
    }
    const text = runWrapper('sh', env, key);
    expect(text.length).toBeGreaterThan(10);
    expect(text.includes(key)).toBe(false);
    for (const name of CLEANED_NAMES) {
      expect(text.split('\n').some((line) => line.startsWith(`${name}=`)), name).toBe(false);
    }
  });

  it('switches the shell export-all option off in every script', () => {
    const text = runWrapper('bash', { PATH: process.env['PATH'] ?? '/usr/bin:/bin', SHELLOPTS: 'allexport' }, hex());
    expect(text.split('\n').some((line) => line.startsWith('key='))).toBe(false);
    for (const script of [SEQUENCE_WRAPPER_SCRIPT, SEQUENCE_SUPERVISOR_SCRIPT, SEQUENCE_START_SCRIPT]) {
      expect(script.startsWith(`unset ${CLEANED_NAMES.join(' ')}\nset +a\n`)).toBe(true);
    }
  });

  it('refuses a start answer whose deadline is not after its start', () => {
    expect(parseSequenceStartLine('RUNNING 100 160')).toMatchObject({ kind: 'RUNNING' });
    expect(parseSequenceStartLine('ENDED 100 160')).toMatchObject({ kind: 'ENDED' });
    for (const line of ['RUNNING 100 100', 'RUNNING 100 50', 'ENDED 100 100', 'ENDED 100 99']) {
      expect(parseSequenceStartLine(line), line).toBeNull();
    }
  });

  it('keeps every key off argv, the environment, the files, the process listing and every descriptor a command can read', async () => {
    const seen = join(base, 'seen');
    // From inside a real command: read the command's own environment and the command lines of every process, list and
    // try to read every descriptor above 2 of the command, of its parent and of the supervisor, and the supervisor's
    // environment. Reads of a pipe are bounded by `timeout`; whatever a read yields is recorded.
    const capture = [
      `mkdir "${seen}"`,
      `tr '\\000' '\\n' < /proc/$$/environ > "${seen}/environ"`,
      `cat /proc/[0-9]*/cmdline > "${seen}/argv" 2>/dev/null`,
      `SUP=$(cat "${supervisorDir()}/pid")`,
      `tr '\\000' '\\n' < /proc/$SUP/environ >> "${seen}/environ" 2>/dev/null`,
      `echo "PIDS $$ $PPID $SUP" >> "${seen}/links"`,
      `for f in /proc/$$/fd/* /proc/$PPID/fd/* /proc/$SUP/fd/*; do n=$(basename "$f"); echo "$f $(readlink "$f")" >> "${seen}/links"; timeout 1 head -c 200 "$f" >> "${seen}/read" 2>/dev/null; done`,
      `timeout 1 head -c 200 >> "${seen}/read" 2>/dev/null`,
      'sleep 1',
    ].join('; ');
    const commands = [command(0, capture), command(1, 'sleep 2')];
    await jobs.startSequence(request(commands));
    await waitFor(join(seen, 'read'));
    await sleep(1500);
    const keys = commands.map((c) => c.key);
    for (const name of ['environ', 'argv', 'read', 'links']) {
      const text = readFileSync(join(seen, name), 'utf8');
      for (const key of keys) {
        expect(text.includes(key), name).toBe(false);
      }
    }
    // Neither the command's parent nor the supervisor holds any descriptor above 2 (the command's own `$(...)`
    // pipe is its own and is not a key stream), and the supervisor's stdin is closed. Honest limit: a host whose
    // /proc hides another process's descriptor list from the command (some container runners do) lists nothing
    // here; then only the reads above (no key in anything readable) are asserted, and this part is skipped.
    const links = readFileSync(join(seen, 'links'), 'utf8').split('\n');
    const pids = (links.find((line) => line.startsWith('PIDS ')) ?? '').split(' ');
    const [, , parentPid, supervisorOfCommand] = pids;
    for (const pid of [parentPid, supervisorOfCommand]) {
      const own = links.filter((line) => line.startsWith(`/proc/${String(pid)}/fd/`));
      expect(own.filter((line) => !/\/fd\/[012] /.test(line)), links.join(' | ')).toEqual([]);
    }
    const supervisorPid = readFileSync(join(supervisorDir(), 'pid'), 'utf8').trim();
    const supervisorStdin = links.find((line) => line.startsWith(`/proc/${supervisorPid}/fd/0 `));
    if (supervisorStdin !== undefined) {
      expect(supervisorStdin).toContain('/dev/null');
    }
    const environ = readFileSync(`/proc/${supervisorPid}/environ`, 'utf8');
    const processes = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
    for (const pid of processes) {
      let cmdline = '';
      try {
        cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      } catch {
        continue;
      }
      for (const key of keys) {
        expect(cmdline.includes(key)).toBe(false);
        expect(environ.includes(key)).toBe(false);
      }
    }
    await waitEnded();
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : [path];
      });
    for (const file of files(root)) {
      const text = readFileSync(file, 'utf8');
      for (const key of keys) {
        expect(text.includes(key), file).toBe(false);
      }
    }
  }, 30_000);

  it('keeps meta at the three fields every job has and writes n and the worktree to the plan file, worktree last', async () => {
    await jobs.startSequence(request([command(0, 'sleep 1'), command(1, 'true'), command(2, 'true')]));
    const meta = readFileSync(join(supervisorDir(), 'meta'), 'utf8').trim();
    expect(meta).toMatch(/^\d+ \d+ [0-9a-f]{64}$/);
    expect(meta.split(' ')[2]).toBe(RUN_ID);
    const plan = readFileSync(join(supervisorDir(), 'plan'), 'utf8').trim();
    expect(plan).toBe(`3 ${head} ${RUN_ID} ${worktree}`);
    expect(worktree).toContain(' ');
    await waitEnded();
  }, 20_000);

  it('is listed by the unchanged job listing together with its commands', async () => {
    await jobs.startSequence(request([command(0, 'true'), command(1, 'sleep 1'), command(2, 'true')]));
    await sleep(500);
    const listing = await jobs.listJobs();
    expect(listing.ok).toBe(true);
    if (listing.ok) {
      const refs = listing.jobs.map((job) => job.jobRef).sort();
      expect(refs).toContain(sequenceSupervisorRef(HASH));
      expect(refs).toContain(`${HASH}-c0`);
    }
    await waitEnded();
  }, 20_000);

  it('reads a command that exits 71 as failed, never as refused', async () => {
    await jobs.startSequence(request([command(0, 'exit 71'), command(1, 'true')]));
    expect(await waitEnded()).toMatch(/^failed \d+ 0 71$/);
  }, 20_000);

  it('re-attaches the same run id after a lost start answer without starting twice', async () => {
    const counter = join(base, 'count');
    const commands = [command(0, `echo x >> "${counter}"; sleep 2`), command(1, 'true')];
    const first = await jobs.startSequence(request(commands));
    const second = await jobs.startSequence(request(commands));
    const foreign = await jobs.startSequence(request(commands, { runId: 'd4'.repeat(32) }));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(foreign).toEqual({ ok: false, reason: 'sequence-exists-other-run' });
    await waitEnded();
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 20_000);

  it('refuses a short, empty, malformed or too long key stream before it creates anything, and a retry then starts cleanly', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const [k0, k1] = commands.map((c) => c.key);
    const executor = new LocalExecutor();
    const bad = ['', `${k0}\n`, `${k0}\n${'z'.repeat(64)}\n`, `${k0}\n${k1.slice(0, 63)}\n`, `${k0}\n${k1}\n${k1}\n`, `${k0}\n${k1}\nextra`];
    for (const input of bad) {
      const { argv } = sequenceStartArgs(request(commands), root, ptrace);
      const answer = await executor.run(argv, { timeoutMs: 20_000, maxBufferBytes: 4096, input });
      expect(answer.stdout.trim(), JSON.stringify(input)).toBe('KEYS');
      expect(existsSync(supervisorDir())).toBe(false);
    }
    expect((await jobs.startSequence(request(commands))).ok).toBe(true);
    expect(await waitEnded()).toMatch(/^done \d+ 2$/);
  }, 60_000);

  it('reads keys without trimming, leaves a missing root missing and refuses a stream that stays open', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const [k0, k1] = commands.map((c) => c.key);
    const executor = new LocalExecutor();
    for (const input of [` ${k0}\n${k1}\n`, `${k0}\n${k1} \n`, `${k0}\n\\${k1.slice(1)}\n`, `${k0}\n\t${k1}\n`]) {
      const { argv } = sequenceStartArgs(request(commands), root, ptrace);
      const answer = await executor.run(argv, { timeoutMs: 20_000, maxBufferBytes: 4096, input });
      expect(answer.stdout.trim(), JSON.stringify(input)).toBe('KEYS');
      expect(existsSync(root)).toBe(false);
    }
    // A NUL byte after the keys is more data, not nothing.
    const { argv: nulArgv } = sequenceStartArgs(request(commands), root, ptrace);
    const nul = await executor.run(nulArgv, { timeoutMs: 30_000, maxBufferBytes: 4096, input: `${k0}\n${k1}\n\0` });
    expect(nul.stdout.trim()).toBe('KEYS');
    expect(existsSync(root)).toBe(false);
    // The right keys, but the stream is held open past the limit: refused, nothing created.
    const startOver = (closeAfterMs: number | null): Promise<string> => {
      const { argv } = sequenceStartArgs(request(commands), root, ptrace);
      const child = spawn(argv[0] as string, argv.slice(1) as string[], { stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.stdin.write(`${k0}\n${k1}\n`);
      if (closeAfterMs !== null) {
        setTimeout(() => child.stdin.end(), closeAfterMs);
      }
      return new Promise<string>((resolve) => child.on('close', () => resolve(out.trim())));
    };
    expect(await startOver(null)).toBe('KEYS');
    expect(existsSync(root)).toBe(false);
    expect(existsSync(supervisorDir())).toBe(false);
    // A caller that closes its end of the stream after 3 s (a loaded host) is still accepted.
    expect(await startOver(3000)).toMatch(/^RUNNING \d+ \d+$/);
    expect(await waitEnded()).toMatch(/^done \d+ 2$/);
  }, 90_000);

  it('refuses a linked supervisor directory before it reads any marker in it', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const target = join(base, 'elsewhere');
    mkdirSync(target);
    writeFileSync(join(target, 'meta'), `1 2 ${RUN_ID}\n`);
    mkdirSync(root, { recursive: true });
    symlinkSync(target, supervisorDir());
    expect(await jobs.startSequence(request(commands))).toEqual({ ok: false, reason: 'sequence-exists-other-run' });
    expect(readdirSync(target)).toEqual(['meta']);
  }, 20_000);

  it('answers sequence-invalid and never throws on a malformed request', async () => {
    const withHole = <T,>(list: T[], index: number): T[] => {
      delete list[index];
      return list;
    };
    const good = request([command(0, 'true'), command(1, 'true'), command(2, 'true')]);
    const [c0, c1, c2] = good.commands as [SequenceCommand, SequenceCommand, SequenceCommand];
    let getterCalls = 0;
    let trapCalls = 0;
    const counted = <T,>(value: T): T => {
      getterCalls += 1;
      return value;
    };
    const changing = {
      ...good,
      get keyHash(): string {
        getterCalls += 1;
        return getterCalls === 1 ? good.keyHash : '../../escape';
      },
    };
    const mapped = [c0, c1, c2];
    Object.defineProperty(mapped, 'map', { value: () => counted([]), enumerable: true });
    const proxied = new Proxy(good, {
      get: (target, key, receiver) => {
        trapCalls += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
      ownKeys: (target) => {
        trapCalls += 1;
        return Reflect.ownKeys(target);
      },
    });
    const bad: unknown[] = [
      {},
      null,
      undefined,
      'text',
      { ...good, commands: 'x' },
      { ...good, commands: [null, null] },
      { ...good, commands: [{}, {}] },
      { ...good, keyHash: 7 },
      { ...good, extra: 1 },
      { ...good, [Symbol('s')]: 1 },
      { ...good, commands: [{ ...c0, argv: 'x' }, c1] },
      // A hole with an otherwise VALID entry behind it: only the hole can be the reason.
      { ...good, commands: withHole([c0, c1, c2], 1) },
      { ...good, commands: [{ ...c0, argv: withHole(['sh', '-c', 'x'], 1) }, c1] },
      // A getter that answers differently the second time, an own `map` on the array, a Proxy.
      changing,
      { ...good, commands: mapped },
      proxied,
      {
        ...good,
        commands: [
          {
            ...c0,
            get argv(): string[] {
              getterCalls += 1;
              throw new Error('boom');
            },
          },
          c1,
        ],
      },
      {
        ...good,
        get commands(): unknown[] {
          getterCalls += 1;
          throw new Error('boom');
        },
      },
    ];
    for (const [position, input] of bad.entries()) {
      expect(await jobs.startSequence(input as SequenceStartRequest), `case ${String(position)}`).toEqual({
        ok: false,
        reason: 'sequence-invalid',
      });
    }
    // No getter ran and no Proxy trap ran: the request was refused without being read through them.
    expect(getterCalls).toBe(0);
    expect(trapCalls).toBe(0);
    expect(existsSync(root)).toBe(false);
  });

  it('passes each command exactly its own arguments whatever the later commands have', async () => {
    const out = join(base, 'argv');
    const record = (index: number, extra: string[]): SequenceCommand => ({
      ref: `${HASH}-c${String(index)}`,
      timeoutSeconds: 30,
      argv: ['sh', '-c', `echo "$#:$0 $1 $2" >> "${out}"`, ...extra],
      key: hex(),
    });
    await jobs.startSequence(request([record(0, ['a']), record(1, ['b', 'c']), record(2, [])]));
    expect(await waitEnded()).toMatch(/^done \d+ 3$/);
    expect(readFileSync(out, 'utf8').trim().split('\n')).toEqual(['0:a  ', '1:b c ', '0:sh']);
  }, 30_000);

  it('answers not-running, never running, for a directory of this run with nothing alive behind it', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const dir = supervisorDir();
    const old = Math.floor(Date.now() / 1000) - 60;
    const goodPlan = `2 ${head} ${RUN_ID} ${worktree}\n`;
    // Only a meta of this run.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta'), `${String(old)} ${String(old + 600)} ${RUN_ID}\n`);
    expect(await jobs.startSequence(request(commands))).toEqual({ ok: false, reason: 'sequence-exists-other-run' });
    // A plan of this run and a dead supervisor.
    writeFileSync(join(dir, 'plan'), goodPlan);
    writeFileSync(join(dir, 'pid'), '999999\n');
    expect(await jobs.startSequence(request(commands))).toEqual({ ok: false, reason: 'sequence-not-running' });
    // A plan that differs in any field is not this start's plan, whatever else is there.
    const otherHead = 'ab'.repeat(20);
    const plans = [
      `5 ${head} ${RUN_ID} ${worktree}\n`,
      `2 ${head} ${RUN_ID} ${worktree}-other\n`,
      `2 ${otherHead} ${RUN_ID} ${worktree}\n`,
    ];
    const fresh = Math.floor(Date.now() / 1000) - 1;
    writeFileSync(join(dir, 'meta'), `${String(fresh)} ${String(fresh + 600)} ${RUN_ID}\n`);
    rmSync(join(dir, 'pid'));
    for (const plan of plans) {
      writeFileSync(join(dir, 'plan'), plan);
      expect(await jobs.startSequence(request(commands)), plan).toEqual({ ok: false, reason: 'sequence-not-running' });
    }
    // A plan that breaks the grammar or names another run id is bad, never a not-running answer.
    for (const plan of [`2 ${head} ${'d4'.repeat(32)} ${worktree}\n`, `2 ${worktree}\n`]) {
      writeFileSync(join(dir, 'plan'), plan);
      expect(await jobs.startSequence(request(commands)), plan).toEqual({ ok: false, reason: 'sequence-exists-other-run' });
    }
    // Nothing was started beside the leftovers.
    expect(existsSync(join(root, `${HASH}-c0`))).toBe(false);
  }, 30_000);

  it('answers running inside the grace of a fresh start, measured from the meta start time', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const dir = supervisorDir();
    mkdirSync(dir, { recursive: true });
    const fresh = Math.floor(Date.now() / 1000) - 2;
    writeFileSync(join(dir, 'meta'), `${String(fresh)} ${String(fresh + 600)} ${RUN_ID}\n`);
    writeFileSync(join(dir, 'plan'), `2 ${head} ${RUN_ID} ${worktree}\n`);
    expect(await jobs.startSequence(request(commands))).toMatchObject({ ok: true });
    // The same directory once the grace is over, with no pid, is not running.
    const stale = Math.floor(Date.now() / 1000) - 30;
    writeFileSync(join(dir, 'meta'), `${String(stale)} ${String(stale + 600)} ${RUN_ID}\n`);
    expect(await jobs.startSequence(request(commands))).toEqual({ ok: false, reason: 'sequence-not-running' });
  }, 30_000);

  it('gives no grace to a start time in the future, and one second ahead is still inside the clock tolerance', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const dir = supervisorDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plan'), `2 ${head} ${RUN_ID} ${worktree}\n`);
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(join(dir, 'meta'), `${String(now + 3600)} ${String(now + 4200)} ${RUN_ID}\n`);
    expect(await jobs.startSequence(request(commands)), 'far ahead').toEqual({ ok: false, reason: 'sequence-not-running' });
    writeFileSync(join(dir, 'meta'), `${String(now + 30)} ${String(now + 630)} ${RUN_ID}\n`);
    expect(await jobs.startSequence(request(commands)), '30 s ahead').toEqual({ ok: false, reason: 'sequence-not-running' });
    writeFileSync(join(dir, 'meta'), `${String(now + 1)} ${String(now + 601)} ${RUN_ID}\n`);
    expect(await jobs.startSequence(request(commands)), '1 s ahead').toMatchObject({ ok: true });
  }, 30_000);

  it('reads a marker only as one line with one newline: extra newlines in the plan or the pid are not a match', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const dir = supervisorDir();
    mkdirSync(dir, { recursive: true });
    const fresh = Math.floor(Date.now() / 1000) - 2;
    writeFileSync(join(dir, 'meta'), `${String(fresh)} ${String(fresh + 600)} ${RUN_ID}\n`);
    writeFileSync(join(dir, 'plan'), `2 ${head} ${RUN_ID} ${worktree}\n`);
    expect(await jobs.startSequence(request(commands))).toMatchObject({ ok: true });
    writeFileSync(join(dir, 'meta'), `${String(fresh)} ${String(fresh + 600)} ${RUN_ID}\n\n`);
    expect(await jobs.startSequence(request(commands)), 'meta').toEqual({ ok: false, reason: 'sequence-exists-other-run' });
  }, 30_000);

  it('does not answer running when the key stream is held open past the grace of a fresh directory', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const dir = supervisorDir();
    mkdirSync(dir, { recursive: true });
    const fresh = Math.floor(Date.now() / 1000);
    writeFileSync(join(dir, 'meta'), `${String(fresh)} ${String(fresh + 600)} ${RUN_ID}\n`);
    writeFileSync(join(dir, 'plan'), `2 ${head} ${RUN_ID} ${worktree}\n`);
    const { argv } = sequenceStartArgs(request(commands), root, ptrace);
    const child = spawn(argv[0] as string, argv.slice(1) as string[], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stdin.write(`${commands[0]?.key}\n${commands[1]?.key}\n`);
    setTimeout(() => child.stdin.end(), 12_000);
    await new Promise<void>((resolve) => child.on('close', () => resolve()));
    expect(out.trim()).toMatch(/^NOTRUNNING \d+ \d+$/);
  }, 40_000);

  it('compares the plan before it answers ended, and compares it byte for byte', async () => {
    const commands = [command(0, 'true'), command(1, 'true')];
    const dir = supervisorDir();
    mkdirSync(dir, { recursive: true });
    const old = Math.floor(Date.now() / 1000) - 60;
    writeFileSync(join(dir, 'meta'), `${String(old)} ${String(old + 600)} ${RUN_ID}\n`);
    writeFileSync(join(dir, 'ended'), `done ${String(old + 30)} 2\n`);
    const plan = `2 ${head} ${RUN_ID} ${worktree}`;
    // An ended marker beside a missing plan, a different plan, or a plan that differs by a newline is not this
    // request's ended sequence.
    expect(await jobs.startSequence(request(commands)), 'missing plan').toEqual({ ok: false, reason: 'sequence-exists-other-run' });
    for (const [label, content, reason] of [
      ['another head', `2 ${'ab'.repeat(20)} ${RUN_ID} ${worktree}\n`, 'sequence-not-running'],
      ['trailing space', `${plan} \n`, 'sequence-not-running'],
      ['extra newline', `${plan}\n\n`, 'sequence-exists-other-run'],
      ['no newline', plan, 'sequence-exists-other-run'],
    ] as const) {
      writeFileSync(join(dir, 'plan'), content);
      expect(await jobs.startSequence(request(commands)), label).toEqual({ ok: false, reason });
    }
    // The exact plan gives the ended answer.
    writeFileSync(join(dir, 'plan'), `${plan}\n`);
    expect(await jobs.startSequence(request(commands))).toEqual({ ok: false, reason: 'sequence-ended' });
    // A meta with a fourth field is not this run's meta.
    writeFileSync(join(dir, 'meta'), `${String(old)} ${String(old + 600)} ${RUN_ID} extra\n`);
    expect(await jobs.startSequence(request(commands))).toEqual({ ok: false, reason: 'sequence-exists-other-run' });
  }, 30_000);

  it('answers ended on a repeated start of a sequence that already ended', async () => {
    const commands = [command(0, 'exit 3'), command(1, 'true')];
    expect((await jobs.startSequence(request(commands))).ok).toBe(true);
    await waitEnded();
    expect(await jobs.startSequence(request(commands))).toEqual({ ok: false, reason: 'sequence-ended' });
  }, 20_000);

  it('refuses with a typed word and writes nothing on a missing tool, a low ptrace scope, an unwritable root or a foreign directory', async () => {
    const toolless = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace, sequenceToolDirs: [join(base, 'no-tools')] });
    expect(await toolless.startSequence(request([command(0, 'true'), command(1, 'true')]))).toEqual({
      ok: false,
      reason: 'no-trusted-tools',
    });
    expect(existsSync(root)).toBe(false);

    writeFileSync(ptrace, '0\n');
    expect(await jobs.startSequence(request([command(0, 'true'), command(1, 'true')]))).toEqual({
      ok: false,
      reason: 'ptrace-scope',
    });
    expect(existsSync(root)).toBe(false);
    writeFileSync(ptrace, '1\n');

    const blocker = join(base, 'blocker');
    writeFileSync(blocker, 'file');
    const blocked = new DetachedGateJobs(new LocalExecutor(), { root: join(blocker, 'state'), ptraceScopeFile: ptrace });
    expect(await blocked.startSequence(request([command(0, 'true'), command(1, 'true')]))).toEqual({
      ok: false,
      reason: 'state-root-unwritable',
    });

    mkdirSync(supervisorDir(), { recursive: true });
    writeFileSync(join(supervisorDir(), 'meta'), `1 2 ${'e5'.repeat(32)} 2 /x\n`);
    expect(await jobs.startSequence(request([command(0, 'true'), command(1, 'true')]))).toEqual({
      ok: false,
      reason: 'sequence-exists-other-run',
    });
    expect(readdirSync(root)).toEqual([sequenceSupervisorRef(HASH)]);

    expect(await jobs.startSequence(request([command(0, 'true')]))).toEqual({ ok: false, reason: 'sequence-invalid' });
  }, 20_000);
});
