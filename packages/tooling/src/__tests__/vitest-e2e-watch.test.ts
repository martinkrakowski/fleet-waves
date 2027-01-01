// The e2e time limits (`vitest.config.e2e-watch.ts`), proved on real vitest runs over scenario
// files written for each test. The modules lie outside this package's `rootDir`, so they are named
// by URL and imported through a variable specifier.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
const vitestBin = join(repositoryRoot, 'node_modules/vitest/vitest.mjs');
const inRoot = (name: string): string => join(repositoryRoot, name);
const watchUrl = pathToFileURL(inRoot('vitest.config.e2e-watch.ts')).href;

interface Limits {
  readonly graceMs: number;
  readonly betweenMs: number;
  readonly runMs: number;
}
interface RunningProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly startTime: string;
}
interface WatchModule {
  readonly killSameProcess: (entry: RunningProcess) => boolean;
  readonly E2E_LIMITS: Limits;
  readonly watchesE2eScenarios: (env: Record<string, string | undefined>, argv: readonly string[]) => boolean;
}
const loadWatch = (): Promise<WatchModule> => import(/* @vite-ignore */ watchUrl) as Promise<WatchModule>;

/** Far beyond the time any of these runs needs, so only the limit under test can pass. */
const NEVER_MS = 600_000;
const TEST_TIMEOUT_MS = 120_000;

let directory = '';

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'e2e-watch-test-')));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** Blocks its worker for good, with one child in the process tree and one that has left it. */
const blocks = `
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const left = execFileSync('sh', ['-c', 'sleep 7001 > /dev/null 2>&1 & echo $!'], { encoding: 'utf8' });
  writeFileSync(${'`${import.meta.dirname}/pids`'}, process.pid + ' ' + left.trim());
  // The shell becomes the sleep, so the pid it adds is the sleep's own.
  execFileSync('sh', ['-c', 'printf " %s" $$ >> "$0"; exec sleep 7002', ${'`${import.meta.dirname}/pids`'}]);
`;

/**
 * The watch's clock stands still until the scenario has started its processes, so that on a busy host no limit
 * passes before there is anything to find. Each child must have become its program: until then it is a copy of its
 * parent. `programs` are those of the pids after the worker's own in the file `pids`.
 */
const holdClock = (programs: readonly string[]): string => `
  import { readFileSync, readlinkSync } from 'node:fs';
  import { basename } from 'node:path';
  const programs = ${JSON.stringify(programs)};
  const isStarted = () => {
    try {
      const pids = readFileSync(${'`${import.meta.dirname}/pids`'}, 'utf8').split(' ').slice(1);
      return pids.length === programs.length && programs.every((name, at) => basename(readlinkSync('/proc/' + pids[at] + '/exe')) === name);
    } catch {
      return false;
    }
  };
  const realNow = Date.now;
  const heldAt = realNow();
  Date.now = () => {
    if (!isStarted()) return heldAt;
    Date.now = realNow;
    return realNow();
  };
`;
const BLOCKS_PROGRAMS = ['sleep', 'sleep'];

interface RunOptions {
  /** The programs the scenario starts, when a limit may only pass once they run. */
  readonly programs?: readonly string[];
  /** Where the run's files go; its own temp root is left out when the test gives it a shared one. */
  readonly folder?: string;
  readonly sharedTmp?: string;
}

async function runScenarios(
  files: Record<string, string>,
  limits: Limits,
  { folder = directory, sharedTmp, programs }: RunOptions = {},
): Promise<{ code: number; output: string }> {
  await writeFile(
    join(folder, 'watch.ts'),
    `import { startScenarioWatch } from ${JSON.stringify(watchUrl)};\n${programs === undefined ? '' : holdClock(programs)}\nexport default () => startScenarioWatch(${JSON.stringify(limits)});\n`,
  );
  await writeFile(
    join(folder, 'vitest.config.mjs'),
    `export default ${JSON.stringify({
      test: {
        globals: true,
        include: ['*.scenario.ts'],
        globalSetup: sharedTmp === undefined ? [inRoot('vitest.global-tmp.ts'), './watch.ts'] : ['./watch.ts'],
        setupFiles: [inRoot('vitest.config.e2e-record.ts')],
      },
    })};\n`,
  );
  for (const [name, body] of Object.entries(files)) await writeFile(join(folder, `${name}.scenario.ts`), body);
  // CI colours the output, which would split the texts looked for below.
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined, ...(sharedTmp === undefined ? {} : { TMPDIR: sharedTmp }) };
  return await new Promise((done) => {
    execFile(process.execPath, [vitestBin, 'run'], { cwd: folder, env, timeout: 100_000 }, (error, stdout, stderr) => {
      done({ code: error === null ? 0 : Number(error.code ?? -1), output: `${stdout}\n${stderr}` });
    });
  });
}

const isRunning = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2) !== 'Z';
  } catch {
    return false;
  }
};
/** The worker, the child that left the process tree, and the child in it. */
const startedPids = (folder = directory): number[] => {
  const pids = readFileSync(join(folder, 'pids'), 'utf8').split(' ').map(Number);
  expect(pids).toHaveLength(3);
  return pids;
};

describe.skipIf(!existsSync('/proc/self/stat'))('the e2e time limits', () => {
  it(
    'a scenario that never ends is named with its processes, which are ended, and the run fails',
    async () => {
      const { code, output } = await runScenarios(
        {
          blocked: `it('waits for ever', async () => {${blocks}}, 500);`,
          healthy: `it('is not disturbed', () => { expect(1).toBe(1); });`,
        },
        { graceMs: 1_000, betweenMs: NEVER_MS, runMs: NEVER_MS },
        { programs: BLOCKS_PROGRAMS },
      );
      expect(code).toBe(1);
      expect(output).toContain('e2e time limit: waits for ever\n  file: blocked.scenario.ts');
      expect(output).toContain('limit reached: 1.5 s for the scenario');
      const [worker, left, inTree] = startedPids();
      expect(output).toMatch(new RegExp(`pid ${worker} age \\d+ s node forks\\.js\n`));
      expect(output).toMatch(new RegExp(`pid ${left} age \\d+ s sleep\n`));
      expect(output).toMatch(new RegExp(`pid ${inTree} age \\d+ s sleep\n`));
      expect(output).toContain('processes still running (3), now ended:');
      expect(startedPids().filter(isRunning)).toEqual([]);
      expect(output).toMatch(/Tests +1 passed \(2\)/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'neither what a scenario printed nor the arguments of its processes are in the report',
    async () => {
      // Put together here so that no scan of this repository reads them as real.
      const printed = ['ghp', 'A1b2C3d4'.repeat(4)].join('_');
      const passed = ['made', 'up', 'value', '7003'].join('-');
      const { code, output } = await runScenarios(
        {
          blocked: `it('waits for ever', async () => {
            const { execFileSync } = await import('node:child_process');
            console.log('using ' + ${JSON.stringify(printed)});
            const started = 'require("node:fs").writeFileSync("pids", process.ppid + " " + process.pid); setInterval(() => {}, 1000)';
            execFileSync(process.execPath, ['-e', started, '--', '--token=' + ${JSON.stringify(passed)}]);
          }, 500);`,
        },
        { graceMs: 1_000, betweenMs: NEVER_MS, runMs: NEVER_MS },
        { programs: ['node'] },
      );
      expect(code).toBe(1);
      // Vitest prints the scenario's console itself; only the report is judged here.
      const report = /e2e time limit: waits for ever\n(?: {2}.*\n)+/.exec(output)?.[0] ?? '';
      expect(report).toMatch(/processes still running \(2\), now ended:\n(?: {4}pid .*\n){2}$/);
      // The processes are listed in no promised order: a child's pid may sort before its parent's.
      const programs = [...report.matchAll(/^ {4}pid \d+ age \d+ s (.*)$/gm)].map((line) => line[1]);
      expect(programs.sort()).toEqual(['node', 'node forks.js']);
      expect(report).not.toContain(printed);
      expect(report).not.toContain(passed);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'two runs that share a temp folder watch only their own workers',
    async () => {
      const folderOf = async (name: string): Promise<string> => {
        const folder = join(directory, name);
        await mkdir(folder);
        return folder;
      };
      const sharedTmp = await folderOf('tmp');
      const waiting = await folderOf('waiting');
      const blocked = await folderOf('blocked');
      const release = join(waiting, 'release');
      const ready = join(waiting, 'ready');
      // Waits before its first scenario: longer than the other run allows, not longer than its own.
      const patient = runScenarios(
        {
          waits: `
            const { existsSync, renameSync, writeFileSync } = await import('node:fs');
            writeFileSync(${JSON.stringify(`${ready}.new`)}, String(process.pid));
            renameSync(${JSON.stringify(`${ready}.new`)}, ${JSON.stringify(ready)});
            while (!existsSync(${JSON.stringify(release)})) await new Promise((next) => setTimeout(next, 50));
            it('goes on', () => {});`,
        },
        { graceMs: NEVER_MS, betweenMs: NEVER_MS, runMs: NEVER_MS },
        { folder: waiting, sharedTmp },
      );
      try {
        await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 60_000, interval: 50 });
        const expired = await runScenarios(
          { early: `${blocks}\nit('is never reached', () => {});` },
          { graceMs: NEVER_MS, betweenMs: 5_000, runMs: NEVER_MS },
          { folder: blocked, sharedTmp, programs: BLOCKS_PROGRAMS },
        );
        expect(expired.code).toBe(1);
        expect(expired.output).toContain('file: early.scenario.ts');
        expect(expired.output).not.toContain('waits.scenario.ts');
        expect(startedPids(blocked).filter(isRunning)).toEqual([]);
        const pid = readFileSync(ready, 'utf8');
        expect(isRunning(Number(pid))).toBe(true);
        const left = readdirSync(sharedTmp, { recursive: true, encoding: 'utf8' });
        expect(left.filter((path) => path.endsWith(`/${pid}.json`))).toHaveLength(1);
      } finally {
        await writeFile(release, '');
      }
      const { code, output } = await patient;
      expect(code).toBe(0);
      expect(output).not.toContain('e2e time limit');
    },
    TEST_TIMEOUT_MS,
  );

  it('a process whose start time differs from the recorded one is not signalled', async () => {
    const { killSameProcess } = await loadWatch();
    const child = spawn('sleep', ['7004'], { stdio: 'ignore' });
    const exited = new Promise((done) => child.once('exit', (_code, signal) => done(signal)));
    try {
      const pid = child.pid ?? 0;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const startTime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
      expect(killSameProcess({ pid, ppid: process.pid, startTime: `${startTime}0` })).toBe(false);
      expect(isRunning(pid)).toBe(true);
      expect(killSameProcess({ pid, ppid: process.pid, startTime })).toBe(true);
      expect(await exited).toBe('SIGKILL');
    } finally {
      child.kill('SIGKILL');
    }
  });

  it(
    'a file that blocks before its first scenario is named too',
    async () => {
      const { code, output } = await runScenarios(
        { early: `${blocks}\nit('is never reached', () => {});` },
        { graceMs: NEVER_MS, betweenMs: 5_000, runMs: NEVER_MS },
        { programs: BLOCKS_PROGRAMS },
      );
      expect(code).toBe(1);
      expect(output).toContain('e2e time limit: (before the first scenario)\n  file: early.scenario.ts');
      expect(startedPids().filter(isRunning)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the limit on the whole run names the scenario that is still running and ends the run',
    async () => {
      const { code, output } = await runScenarios(
        { blocked: `it('waits for ever', async () => {${blocks}}, 500);` },
        { graceMs: NEVER_MS, betweenMs: NEVER_MS, runMs: 20_000 },
        { programs: BLOCKS_PROGRAMS },
      );
      expect(code).toBe(1);
      expect(output).toContain('e2e time limit: waits for ever');
      expect(output).toContain('limit reached: 20 s for the whole run');
      expect(output).toContain('the whole run took longer than 20 s');
      expect(startedPids().filter(isRunning)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a run within its limits passes and prints nothing about them',
    async () => {
      const { code, output } = await runScenarios(
        { healthy: `it('ends', () => { console.log('a line'); });` },
        { graceMs: NEVER_MS, betweenMs: NEVER_MS, runMs: NEVER_MS },
      );
      expect(code).toBe(0);
      expect(output).not.toContain('e2e time limit');
    },
    TEST_TIMEOUT_MS,
  );
});

describe('which run is limited, and by how much', () => {
  it('only a run of the e2e directory with FLEET_E2E_SSH=1 is watched', async () => {
    const { watchesE2eScenarios } = await loadWatch();
    const e2e = ['node', 'vitest', 'run', 'src/__tests__/e2e/'];
    expect(watchesE2eScenarios({ FLEET_E2E_SSH: '1' }, e2e)).toBe(true);
    expect(watchesE2eScenarios({}, e2e)).toBe(false);
    expect(watchesE2eScenarios({ FLEET_E2E_SSH: '1' }, ['node', 'vitest', 'run'])).toBe(false);
  });

  it('the limit on the whole run leaves the e2e job at least four minutes for its other steps', async () => {
    const { E2E_LIMITS } = await loadWatch();
    const workflow = readFileSync(inRoot('.github/workflows/gate.yml'), 'utf8');
    const minutes = /\n {2}e2e:\n(?: {4}.*\n)*? {4}timeout-minutes: (\d+)\n/.exec(workflow)?.[1];
    expect(Number(minutes) * 60_000 - E2E_LIMITS.runMs).toBeGreaterThanOrEqual(240_000);
  });
});
