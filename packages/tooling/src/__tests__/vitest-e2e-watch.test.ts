// The e2e time limits (`vitest.config.e2e-watch.ts`), proved on real vitest runs over scenario
// files written for each test. The modules lie outside this package's `rootDir`, so they are named
// by URL and imported through a variable specifier.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
const vitestBin = join(repositoryRoot, 'node_modules/vitest/vitest.mjs');
const inRoot = (name: string): string => join(repositoryRoot, name);
const watchUrl = pathToFileURL(inRoot('vitest.config.e2e-watch.ts')).href;

interface Limits {
  readonly graceMs: number;
  readonly betweenMs: number;
  readonly runMs: number;
}
interface WatchModule {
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
  console.log('the last thing it said');
  execFileSync('sleep', ['7002']);
`;

async function runScenarios(files: Record<string, string>, limits: Limits): Promise<{ code: number; output: string }> {
  await writeFile(
    join(directory, 'watch.ts'),
    `import { startScenarioWatch } from ${JSON.stringify(watchUrl)};\nexport default () => startScenarioWatch(${JSON.stringify(limits)});\n`,
  );
  await writeFile(
    join(directory, 'vitest.config.mjs'),
    `export default ${JSON.stringify({
      test: {
        globals: true,
        include: ['*.scenario.ts'],
        globalSetup: [inRoot('vitest.global-tmp.ts'), './watch.ts'],
        setupFiles: [inRoot('vitest.config.e2e-record.ts')],
      },
    })};\n`,
  );
  for (const [name, body] of Object.entries(files)) await writeFile(join(directory, `${name}.scenario.ts`), body);
  // CI colours the output, which would split the texts looked for below.
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  return await new Promise((done) => {
    execFile(process.execPath, [vitestBin, 'run'], { cwd: directory, env, timeout: 100_000 }, (error, stdout, stderr) => {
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
const startedPids = (): number[] => readFileSync(join(directory, 'pids'), 'utf8').split(' ').map(Number);

describe.skipIf(!existsSync('/proc/self/stat'))('the e2e time limits', () => {
  it(
    'a scenario that never ends is named with its last line and its processes, which are ended, and the run fails',
    async () => {
      const { code, output } = await runScenarios(
        {
          blocked: `it('waits for ever', async () => {${blocks}}, 500);`,
          healthy: `it('is not disturbed', () => { expect(1).toBe(1); });`,
        },
        { graceMs: 1_000, betweenMs: NEVER_MS, runMs: NEVER_MS },
      );
      expect(code).toBe(1);
      expect(output).toContain('e2e time limit: waits for ever\n  file: blocked.scenario.ts');
      expect(output).toContain('limit reached: 1.5 s for the scenario');
      expect(output).toContain('    the last thing it said\n');
      expect(output).toMatch(/pid \d+ ppid \d+ state \w sleep 7001/);
      expect(output).toMatch(/pid \d+ ppid \d+ state \w sleep 7002/);
      expect(startedPids().filter(isRunning)).toEqual([]);
      expect(output).toMatch(/Tests +1 passed \(2\)/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a file that blocks before its first scenario is named too',
    async () => {
      const { code, output } = await runScenarios(
        { early: `${blocks}\nit('is never reached', () => {});` },
        { graceMs: NEVER_MS, betweenMs: 5_000, runMs: NEVER_MS },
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
