import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';

/** What the process table shows of one process: its arguments (`null`: not readable) and its state letter. */
export interface ShownProcess {
  readonly args: readonly string[] | null;
  readonly state: string;
}

/**
 * An executor whose scripts read `<base>/proc` instead of `/proc`, so a test decides what a process shows. Only
 * the paths in the script text are changed.
 */
export function withProcessTable(inner: CommandExecutorPort, base: string, pid: number, shown: ShownProcess): CommandExecutorPort {
  const dir = join(base, 'proc', String(pid));
  mkdirSync(dir, { recursive: true });
  if (shown.args !== null) writeFileSync(join(dir, 'cmdline'), shown.args.map((arg) => `${arg}\0`).join(''));
  writeFileSync(join(dir, 'stat'), `${pid} (a) R (b) ${shown.state} 1 ${pid} ${pid} 0 -1 4194304\n`);
  return {
    run: (argv, options) =>
      inner.run(argv.map((part, at) => (at === 2 ? part.replaceAll('"/proc/$', `"${base}/proc/$`) : part)), options),
  };
}
