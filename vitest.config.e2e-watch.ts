// Time limits for the e2e scenarios, enforced from vitest's main process.
//
// Vitest's own timeout is a timer inside the worker, so it never fires while the worker is blocked
// (a synchronous child process call, a busy loop), and no timer at all covers a file between its
// scenarios. This watch reads the record each worker keeps (`vitest.config.e2e-record.ts`). When a
// limit passes it prints the scenario, its last lines and the processes still running, ends exactly
// those processes, and makes the run fail; the other files go on. A limit on the whole run, below
// the CI job's own, does the same for everything still running and then exits.
//
// The name starts with `vitest.config.` so that lane-diff-check protects it like the config itself.
import { mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// The source, not the built package: the config is loaded before anything is built.
import { LANE_DIFF_SECRET_PATTERNS, SECRET_PATTERNS } from './packages/shared/src/secret-patterns.ts';
import { removeRunTmpDir } from './vitest.global-tmp.ts';

export interface ScenarioLimits {
  /** Added to a scenario's own vitest timeout: its hooks, and time for vitest to report first. */
  readonly graceMs: number;
  /** For a file outside its scenarios: its imports, beforeAll, afterAll. */
  readonly betweenMs: number;
  /** For the whole run. */
  readonly runMs: number;
}

/** The e2e job allows 15 minutes, takes about 3 before the scenarios start, and the run about 3.5. */
export const E2E_LIMITS: ScenarioLimits = { graceMs: 45_000, betweenMs: 150_000, runMs: 540_000 };

const POLL_MS = 500;
const LAST_LINES = 20;
const MAX_LINE = 300;
const MAX_SCANNED_LINE = 4096;
const KILL_ROUNDS = 20;

/** What a worker writes about itself; `timeoutMs` is null outside a scenario. */
export interface ScenarioRecord {
  readonly pid: number;
  readonly file: string;
  readonly scenario: string;
  readonly timeoutMs: number | null;
  readonly sinceMs: number;
  readonly dirs: readonly string[];
}

export const recordDirectory = (): string => join(tmpdir(), 'e2e-watch');

/** Only a run that names the e2e directory is watched: FLEET_E2E_SSH alone may be a whole suite. */
export function watchesE2eScenarios(
  env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[],
): boolean {
  return env.FLEET_E2E_SSH === '1' && argv.some((argument) => argument.includes('src/__tests__/e2e'));
}

export interface RunningProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly startTime: string;
}

function readProcess(pid: number): RunningProcess | null {
  try {
    // The command name may hold spaces and parentheses; the fields start after the last one.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const [state = '?', ppid = '0'] = fields;
    return state === 'Z' ? null : { pid, ppid: Number(ppid), startTime: fields[19] ?? '' };
  } catch {
    return null;
  }
}

function readProcFile(pid: number, name: 'cmdline' | 'environ'): string {
  try {
    return readFileSync(`/proc/${pid}/${name}`, 'utf8');
  } catch {
    return '';
  }
}

function runningProcesses(): RunningProcess[] {
  try {
    return readdirSync('/proc')
      .filter((entry) => /^\d+$/.test(entry))
      .map((entry) => readProcess(Number(entry)))
      .filter((found) => found !== null);
  } catch {
    return [];
  }
}

/**
 * The processes of one worker: the worker, everything that carries its record path in the
 * environment or one of its fixture directories in the arguments (a daemon has left the process
 * tree), everything already known, and all their descendants.
 */
function processesOf(record: ScenarioRecord, recordPath: string, known: readonly RunningProcess[]): RunningProcess[] {
  const all = runningProcesses().filter((entry) => entry.pid !== process.pid);
  const isKnown = (entry: RunningProcess): boolean =>
    known.some((before) => before.pid === entry.pid && before.startTime === entry.startTime);
  const isMarked = (entry: RunningProcess): boolean => {
    if (readProcFile(entry.pid, 'environ').split('\0').includes(`FLEET_E2E_RECORD=${recordPath}`)) return true;
    const argv = readProcFile(entry.pid, 'cmdline');
    return record.dirs.some((dir) => argv.includes(`${dir}/`));
  };
  const workerIsNew = known.length === 0;
  const owned = new Map(
    all
      .filter((entry) => (workerIsNew && entry.pid === record.pid) || isKnown(entry) || isMarked(entry))
      .map((entry) => [entry.pid, entry]),
  );
  for (let before = -1; before !== owned.size; ) {
    before = owned.size;
    for (const entry of all) if (owned.has(entry.ppid)) owned.set(entry.pid, entry);
  }
  return [...owned.values()];
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ends the process only while its pid still belongs to it: the start time is read again right before
 * the signal. A pid that changes hands between that read and the signal is not noticed; Node offers
 * no signal bound to one process, and the window is a few microseconds.
 */
export function killSameProcess(entry: RunningProcess): boolean {
  if (readProcess(entry.pid)?.startTime !== entry.startTime) return false;
  try {
    process.kill(entry.pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

async function endProcesses(record: ScenarioRecord, recordPath: string, first: readonly RunningProcess[]): Promise<void> {
  // Without /proc nothing is found and nothing is signalled; the limit on the whole run still ends it.
  let left = first;
  for (let round = 0; round < KILL_ROUNDS && left.length > 0; round += 1) {
    for (const entry of left) killSameProcess(entry);
    await pause(50);
    left = processesOf(record, recordPath, left);
  }
}

// Spellings of a credential that the shared registry leaves to its callers.
const NAMED_VALUE = /(?:authorization|bearer|password|passwd|secret|token|api[_-]?key|credential)[\w-]*["']?\s*[:= ]\s*\S{6}/i;
const WITHHELD = '[line withheld]';

/** The log is public: a line that looks like it holds a credential is left out whole. */
export function publicLines(text: string): string[] {
  let inKeyBlock = false;
  return text
    .trimEnd()
    .split('\n')
    .map((line) => {
      const scanned = line.slice(0, MAX_SCANNED_LINE);
      const starts = /BEGIN [A-Z ]{0,256}PRIVATE KEY/.test(scanned);
      const withheld =
        inKeyBlock ||
        starts ||
        NAMED_VALUE.test(scanned) ||
        SECRET_PATTERNS.some((pattern) => pattern.test(scanned)) ||
        LANE_DIFF_SECRET_PATTERNS.some(({ regex }) => regex.test(scanned));
      if (/END [A-Z ]{0,256}PRIVATE KEY/.test(scanned)) inKeyBlock = false;
      else if (starts) inKeyBlock = true;
      if (withheld) return WITHHELD;
      return scanned.length > MAX_LINE ? `${scanned.slice(0, MAX_LINE)}...` : scanned;
    })
    .slice(-LAST_LINES);
}

function lastLines(recordPath: string): string[] {
  try {
    return publicLines(readFileSync(`${recordPath}.log`, 'utf8'));
  } catch {
    return [];
  }
}

function programOf(pid: number): string {
  try {
    return basename(readlinkSync(`/proc/${pid}/exe`));
  } catch {
    return 'unknown program';
  }
}

/** Node options whose value is an argument of its own, so that it is not taken for the script. */
const NODE_OPTIONS_WITH_VALUE = new Set(['-r', '--require', '--import', '--loader', '-C', '--conditions']);

/** Only a plain file name with a script's extension is shown; anything else may be an argument. */
function nodeScriptOf(pid: number): string {
  const argv = readProcFile(pid, 'cmdline').split('\0').slice(1);
  const script = argv.find((argument, index) => !argument.startsWith('-') && !NODE_OPTIONS_WITH_VALUE.has(argv[index - 1] ?? ''));
  const name = basename(script ?? '');
  return /^[\w.-]{1,80}\.[cm]?[jt]s$/.test(name) ? ` ${name}` : '';
}

/** `/proc` counts start times in hundredths of a second since boot. */
function ageOf(entry: RunningProcess): string {
  try {
    const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    return `${Math.max(0, Math.round(uptime - Number(entry.startTime) / 100))} s`;
  } catch {
    return 'unknown';
  }
}

/** Never the arguments or the environment: the log is public. */
function describeProcess(entry: RunningProcess): string {
  const program = programOf(entry.pid);
  return `pid ${entry.pid} age ${ageOf(entry)} ${program}${program === 'node' ? nodeScriptOf(entry.pid) : ''}`;
}

function report(record: ScenarioRecord, recordPath: string, running: readonly RunningProcess[], limit: string): string {
  const lines = lastLines(recordPath);
  const seconds = Math.round((Date.now() - record.sinceMs) / 1000);
  return [
    `e2e time limit: ${record.scenario}`,
    `  file: ${record.file}`,
    `  running for ${seconds} s; limit reached: ${limit}`,
    `  last lines (${lines.length}):`,
    ...lines.map((line) => `    ${line}`),
    `  processes still running (${running.length}), now ended:`,
    ...running.map((entry) => `    ${describeProcess(entry)}`),
    '',
  ].join('\n');
}

function readRecords(directory: string): { path: string; record: ScenarioRecord }[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const path = join(directory, name);
      return { path, record: JSON.parse(readFileSync(path, 'utf8')) as ScenarioRecord };
    });
}

/** Starts the watch; the returned function stops it. `globalSetup` of the e2e run calls it. */
export function startScenarioWatch(limits: ScenarioLimits): () => void {
  const directory = recordDirectory();
  mkdirSync(directory, { recursive: true });
  const runEndsMs = Date.now() + limits.runMs;

  const expire = async (path: string, record: ScenarioRecord, limit: string): Promise<void> => {
    const running = processesOf(record, path, []);
    process.exitCode = 1;
    process.stderr.write(report(record, path, running, limit));
    await endProcesses(record, path, running);
    rmSync(path, { force: true });
  };

  const check = async (): Promise<void> => {
    const runIsOver = Date.now() >= runEndsMs;
    for (const { path, record } of readRecords(directory)) {
      if (readProcess(record.pid) === null && runningProcesses().length > 0) {
        rmSync(path, { force: true });
        continue;
      }
      const limitMs = record.timeoutMs === null ? limits.betweenMs : record.timeoutMs + limits.graceMs;
      if (runIsOver) {
        await expire(path, record, `${limits.runMs / 1000} s for the whole run`);
      } else if (Date.now() - record.sinceMs >= limitMs) {
        await expire(path, record, `${limitMs / 1000} s for ${record.timeoutMs === null ? 'this part of the file' : 'the scenario'}`);
      }
    }
    if (runIsOver) {
      process.stderr.write(`e2e time limit: the whole run took longer than ${limits.runMs / 1000} s\n`);
      const runDirectory = dirname(directory);
      if (basename(runDirectory).startsWith('fleet-vitest-')) removeRunTmpDir(runDirectory, dirname(runDirectory));
      process.exit(1);
    }
  };

  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const next = (): void => {
    timer = setTimeout(() => {
      check()
        .catch((error: unknown) => {
          // A watch that stops watching must not look like a passing run.
          process.exitCode = 1;
          process.stderr.write(`e2e time limit: check failed: ${String(error)}\n`);
        })
        .finally(() => {
          if (!stopped) next();
        });
    }, POLL_MS);
    timer.unref();
  };
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export default function globalSetup(): () => void {
  return startScenarioWatch(E2E_LIMITS);
}
