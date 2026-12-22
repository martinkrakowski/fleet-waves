/**
 * The reading behind INV23: the operator's list of scheduled jobs, the state of each unit on each listed host, and
 * the memory of earlier readings in `<stateDir>/sentinel/scheduled-jobs.json`. Hosts are only read: `systemctl show`
 * and `list-units`, plus `journalctl` or `tail` for a job that has a skip text, each an argv array with a timeout.
 *
 * Fail closed: an unreadable or malformed list, memory or clock makes the whole reading unavailable, and a host whose
 * unit state or job output cannot be read is counted as unread. Neither ever reads as healthy. Nothing raw is returned.
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import {
  EMPTY_SCHEDULED_JOBS_MEMORY,
  SCHEDULED_JOB_SCOPES,
  judgeScheduledJobs,
  readScheduledJobList,
  readScheduledJobsMemory,
  settledFindings,
  type ScheduledHostReading,
  type ScheduledJob,
  type ScheduledJobHost,
  type ScheduledJobList,
  type ScheduledJobScope,
  type ScheduledJobsMemory,
  type ScheduledUnitState,
} from '../../domain/scheduled-jobs.js';
import { readBoundedStoreBytes, withFileLock, writeJsonAtomically } from './file-store.js';

export interface ScheduledJobsProbeDeps {
  /** Absolute path of the operator's list; absent means the check is not configured. */
  readonly listPath: string | undefined;
  readonly stateDir: string | undefined;
  readonly local: CommandExecutorPort;
  readonly remote: (sshDestination: string) => CommandExecutorPort;
  /** The environment of the local commands, so the user manager can be reached. */
  readonly localEnv?: Readonly<Record<string, string>>;
  readonly nowIso: () => string;
}

const UNAVAILABLE = Object.freeze({ unavailable: true as const });
const LIST_MAX_BYTES = 512 * 1024;
const COMMAND_TIMEOUT_MS = 15_000;
const COMMAND_MAX_BYTES = 1024 * 1024;
const LOCK_WAIT_MS = 2_000;
const FINDINGS_IN_READING = 64;
const PROPERTIES = 'Id,LoadState,ActiveState,SubState,UnitFileState,Result,InvocationID';
const INVOCATION = /^[0-9a-f]{32}$/;

const memoryPath = (stateDir: string): string => join(stateDir, 'sentinel', 'scheduled-jobs.json');

async function readJson(path: string): Promise<{ readonly found: boolean; readonly value?: unknown }> {
  const read = await readBoundedStoreBytes(path, LIST_MAX_BYTES);
  if (read.status === 'missing') return { found: false };
  if (read.status !== 'ok') throw new Error('not a readable plain file');
  return { found: true, value: JSON.parse(read.bytes.toString('utf8')) as unknown };
}

async function readMemory(stateDir: string): Promise<ScheduledJobsMemory> {
  const file = await readJson(memoryPath(stateDir));
  const memory = file.found ? readScheduledJobsMemory(file.value) : EMPTY_SCHEDULED_JOBS_MEMORY;
  if (memory === null) throw new Error('scheduled jobs memory is malformed');
  return memory;
}

const writeMemory = (stateDir: string, memory: ScheduledJobsMemory): Promise<void> =>
  writeJsonAtomically(memoryPath(stateDir), { version: 1, ...memory });

type Run = (argv: readonly string[]) => Promise<string>;

/** Runs one command and returns its output; anything but a clean exit throws. */
function runner(deps: ScheduledJobsProbeDeps, reach: string, endsAtMs: number): Run {
  const local = reach === 'local';
  const executor = local ? deps.local : deps.remote(reach);
  return async (argv) => {
    const timeoutMs = Math.min(COMMAND_TIMEOUT_MS, endsAtMs - Date.now());
    if (timeoutMs <= 0) throw new Error('no time left');
    const result = await executor.run(argv, {
      timeoutMs,
      maxBufferBytes: COMMAND_MAX_BYTES,
      ...(local && deps.localEnv !== undefined ? { env: deps.localEnv } : {}),
    });
    if (result.exitCode !== 0 || result.signal !== null || result.error !== undefined || result.errorCode !== undefined) {
      throw new Error('command failed');
    }
    return result.stdout;
  };
}

/** The unit states of `systemctl show` blocks; throws unless every asked unit has one complete block. */
function parseUnits(stdout: string, asked: readonly string[]): ReadonlyMap<string, ScheduledUnitState | null> {
  const states = new Map<string, ScheduledUnitState | null>();
  for (const block of stdout.split(/\n\s*\n/)) {
    const values = new Map(block.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));
    const id = values.get('Id');
    if (id === undefined) continue;
    if (!PROPERTIES.split(',').every((name) => values.has(name))) throw new Error('incomplete unit state');
    states.set(id, values.get('LoadState') === 'not-found' ? null : {
      active: values.get('ActiveState')!,
      sub: values.get('SubState')!,
      fileState: values.get('UnitFileState')!,
      result: values.get('Result')!,
      invocation: values.get('InvocationID')!,
    });
  }
  if (!asked.every((unit) => states.has(unit))) throw new Error('missing unit state');
  return states;
}

const manager = (command: string, scope: ScheduledJobScope): string[] => (scope === 'user' ? [command, '--user'] : [command]);

/** The lines of the job's newest output: its log's last line, or its last run's journal. None when there is no run to look at. */
async function newestLines(run: Run, job: ScheduledJob, log: string | null, service: ScheduledUnitState | undefined): Promise<readonly string[]> {
  let argv: readonly string[];
  if (log !== null) {
    argv = ['tail', '-n', '1', '--', log];
  } else {
    if (service === undefined || !INVOCATION.test(service.invocation) || service.active === 'activating') return [];
    argv = [...manager('journalctl', job.scope), '-q', '--no-pager', '-o', 'cat', '-n', '50', `_SYSTEMD_INVOCATION_ID=${service.invocation}`];
  }
  return (await run(argv)).split('\n').filter((line) => line.trim() !== '');
}

/**
 * Whether the job's newest output has its skip text, or undefined when it has no output to look at. A service that
 * runs all the time is judged by its last line, one timer run by all of its lines.
 */
async function readSkipping(run: Run, job: ScheduledJob, service: ScheduledUnitState | undefined): Promise<boolean | undefined> {
  if (job.skip === null) return undefined;
  const { text, log } = job.skip;
  const lines = await newestLines(run, job, log, service);
  if (lines.length === 0) return undefined;
  return (job.unit.endsWith('.timer') ? lines : lines.slice(-1)).some((line) => line.includes(text));
}

async function readHost(run: Run, host: ScheduledJobHost, jobs: readonly ScheduledJob[]): Promise<ScheduledHostReading> {
  const units = new Map<string, ScheduledUnitState>();
  const running: Record<ScheduledJobScope, readonly string[]> = { user: [], system: [] };
  for (const scope of SCHEDULED_JOB_SCOPES) {
    const asked = [...new Set(jobs.filter((job) => job.scope === scope && !job.unit.includes('*')).flatMap((job) => [job.unit, job.service]))];
    if (asked.length > 0) {
      const states = parseUnits(await run([...manager('systemctl', scope), 'show', '--no-pager', '-p', PROPERTIES, '--', ...asked]), asked);
      for (const [unit, state] of states) if (state !== null) units.set(`${scope}/${unit}`, state);
    }
    if (host.watch[scope].length > 0) {
      const listed = await run([
        ...manager('systemctl', scope), 'list-units', '--no-pager', '--plain', '--no-legend', '--full',
        '--type=service,timer', '--state=active,activating,reloading',
      ]);
      running[scope] = listed.split('\n').map((line) => line.trim().split(/\s+/)[0]!).filter((unit) => unit !== '');
    }
  }
  const skipping = new Map<string, boolean>();
  for (const job of jobs) {
    if (job.skip === null || units.get(`${job.scope}/${job.unit}`)?.active !== 'active') continue;
    const answer = await readSkipping(run, job, units.get(`${job.scope}/${job.service}`));
    if (answer !== undefined) skipping.set(job.id, answer);
  }
  return { units, running, skipping };
}

async function readHosts(deps: ScheduledJobsProbeDeps, list: ScheduledJobList, ms: number): Promise<ReadonlyMap<string, ScheduledHostReading | null>> {
  const endsAtMs = Date.now() + ms;
  const read = async (host: ScheduledJobHost): Promise<readonly [string, ScheduledHostReading | null]> => {
    try {
      return [host.name, await readHost(runner(deps, host.reach!, endsAtMs), host, list.jobs.filter((job) => job.host === host.name))];
    } catch {
      return [host.name, null];
    }
  };
  return new Map(await Promise.all(list.hosts.filter((host) => host.reach !== null).map(read)));
}

/** INV23's reading: counts and settled findings, or `{ unavailable: true }`. Never throws. */
export async function readScheduledJobs(deps: ScheduledJobsProbeDeps, ms: number): Promise<unknown> {
  try {
    const { listPath, stateDir } = deps;
    const nowIso = deps.nowIso();
    if (listPath === undefined || !listPath.startsWith('/') || stateDir === undefined || !isZonedIsoDateTime(nowIso)) return UNAVAILABLE;
    const file = await readJson(listPath);
    const list = file.found ? readScheduledJobList(file.value) : null;
    if (list === null) return UNAVAILABLE;
    const readings = await readHosts(deps, list, ms);
    await mkdir(dirname(memoryPath(stateDir)), { recursive: true, mode: 0o700 });
    return await withFileLock(`${memoryPath(stateDir)}.lock`, async () => {
      const { memory, findings, ...counts } = judgeScheduledJobs(list, readings, await readMemory(stateDir), nowIso);
      await writeMemory(stateDir, memory);
      return { ...counts, findingCount: findings.length, findings: findings.slice(0, FINDINGS_IN_READING) };
    }, { timeoutMs: LOCK_WAIT_MS });
  } catch {
    return UNAVAILABLE;
  }
}

/**
 * Calls `raise` once for each settled finding that has no attention item yet, and remembers the ones it raised. A
 * finding that goes away and comes back is raised again. Returns how many were raised and how many failed.
 */
export async function raiseScheduledJobItems(
  stateDir: string,
  nowIso: string,
  raise: (finding: string) => Promise<boolean>,
): Promise<{ readonly raised: number; readonly failed: number }> {
  return withFileLock(`${memoryPath(stateDir)}.lock`, async () => {
    const memory = await readMemory(stateDir);
    const findings = { ...memory.findings };
    const waiting = settledFindings(memory, nowIso).filter((key) => !findings[key]!.raised);
    let raised = 0;
    for (const key of waiting) {
      if (!(await raise(key))) continue;
      findings[key] = { ...findings[key]!, raised: true };
      raised += 1;
    }
    if (raised > 0) await writeMemory(stateDir, { jobs: memory.jobs, findings });
    return { raised, failed: waiting.length - raised };
  }, { timeoutMs: LOCK_WAIT_MS });
}
