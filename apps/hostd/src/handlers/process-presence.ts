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

/** A read that failed because the process has ended says `gone`; any other failure says nothing about it. */
function presenceAfterError(error: unknown): ProcessPresence {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
  return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown';
}

/** The state letter: the first field after the parenthesised name, which may itself hold `)` and spaces. */
function stateLetter(stat: string): string {
  return stat.slice(stat.lastIndexOf(')') + 1).trimStart().charAt(0);
}

/**
 * Whether `pid` is still the process that was started with `jobDir` among its arguments.
 *
 * While a program is being started the kernel shows a live process with an empty command line until the
 * new arguments are in place, so an empty one is `unknown` unless the process has ended. A command line
 * that cannot be read (for example because this process has no free file descriptor) is `unknown` too:
 * the failure is the reader's and says nothing about the job.
 */
export function processPresence(pid: number, jobDir: string, reader: ProcessReader = SYSTEM_PROCESS_READER): ProcessPresence {
  try {
    reader.probe(pid);
  } catch {
    return 'gone';
  }
  try {
    const commandLine = reader.commandLine(pid);
    if (commandLine === null) return 'alive';
    if (commandLine !== '') return commandLine.split('\0').includes(jobDir) ? 'alive' : 'gone';
    return ENDED_STATES.includes(stateLetter(reader.stat(pid))) ? 'gone' : 'unknown';
  } catch (error) {
    return presenceAfterError(error);
  }
}
