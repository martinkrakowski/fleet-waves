import { readFileSync } from 'node:fs';

/**
 * What the process table says about a recorded pid.
 *
 * - `alive`: the process is there and its arguments name the job directory.
 * - `gone`: no such process, a zombie, or another process that got the pid.
 * - `unknown`: a process is there, but its arguments cannot be told yet or at all. It is neither
 *   proof of life nor of death: nothing may be signalled on it and no end may be concluded from it.
 */
export type ProcessPresence = 'alive' | 'gone' | 'unknown';

/** The reads one presence check makes. Each throws the system error it met. */
export interface ProcessReader {
  /** Throws unless a process with this pid exists and may be signalled by this user. */
  probe(pid: number): void;
  /** The NUL-separated arguments, or `null` on a platform that does not offer them. */
  commandLine(pid: number): string | null;
  /** The text of the process's `stat` record. */
  stat(pid: number): string;
}

export const SYSTEM_PROCESS_READER: ProcessReader = {
  probe: (pid) => {
    process.kill(pid, 0);
  },
  commandLine: (pid) => (process.platform === 'linux' ? readFileSync(`/proc/${pid}/cmdline`, 'utf8') : null),
  stat: (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8'),
};

/** Zombie or dead: such a process has an empty command line for good. */
const ENDED_STATES: readonly string[] = ['Z', 'X', 'x'];

/** The kernel flag of a process that has forked but has not yet run a program of its own. */
const PF_FORKNOEXEC = 0x40;

/** A read that failed because the process has ended says `gone`; any other failure says nothing about it. */
function presenceAfterError(error: unknown): ProcessPresence {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
  return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown';
}

/** The fields of a `stat` record after the parenthesised name: the state letter comes first. */
function statFields(stat: string): string[] {
  const close = stat.lastIndexOf(')');
  if (close < 0) return [];
  return stat.slice(close + 1).trim().split(/\s+/).filter((field) => field !== '');
}

/** The state letter: the first field after the parenthesised name, which may itself hold `)` and spaces. */
function stateLetter(stat: string): string {
  return statFields(stat).at(0)?.charAt(0) ?? '';
}

/**
 * A process whose arguments do not name the job directory: either another program holds the pid, or
 * the job's own program has not run yet. A process that has forked but not yet run a program keeps
 * the arguments of its parent and says so in its flags, so it is `unknown`: no end is concluded from
 * it. A program that has run under other arguments is another program, and the pid was reused.
 */
function presenceOfOther(stat: string): ProcessPresence {
  const fields = statFields(stat);
  const state = fields.at(0)?.charAt(0) ?? '';
  if (state === '') return 'unknown';
  if (ENDED_STATES.includes(state)) return 'gone';
  const flags = fields.at(6);
  if (flags === undefined || !/^[0-9]+$/.test(flags)) return 'unknown';
  const value = Number(flags);
  if (!Number.isSafeInteger(value)) return 'unknown';
  return (value & PF_FORKNOEXEC) !== 0 ? 'unknown' : 'gone';
}

/**
 * Whether `pid` is still the process that was started with `jobDir` among its arguments.
 *
 * While a program is being started the kernel shows a live process with an empty command line until the
 * new arguments are in place, so an empty one is `unknown` unless the process has ended. A command line
 * that cannot be read (for example because this process has no free file descriptor) is `unknown` too:
 * the failure is the reader's and says nothing about the job. Only `ESRCH` and `ENOENT` are proof that
 * the process is gone: every other failure of a read says `unknown`, and nothing is concluded from it.
 */
export function processPresence(pid: number, jobDir: string, reader: ProcessReader = SYSTEM_PROCESS_READER): ProcessPresence {
  try {
    reader.probe(pid);
  } catch (error) {
    return presenceAfterError(error);
  }
  try {
    const commandLine = reader.commandLine(pid);
    if (commandLine === null) return 'alive';
    if (commandLine === '') return ENDED_STATES.includes(stateLetter(reader.stat(pid))) ? 'gone' : 'unknown';
    if (commandLine.split('\0').includes(jobDir)) return 'alive';
    return presenceOfOther(reader.stat(pid));
  } catch (error) {
    return presenceAfterError(error);
  }
}
