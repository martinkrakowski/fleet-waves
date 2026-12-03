/**
 * WorktreeExistenceAdapter implements WorktreeExistencePort (PF2): one existence
 * round per host over the shared worktree-probe record codec, never one command
 * per run. Requests are grouped by the executor their recorded runner resolves
 * to; each group runs as one or more fixed `sh -c` scripts (at most
 * `EXISTENCE_ROUND_MAX_PATHS` paths each) with every path as a positional
 * argument, so no path is ever interpolated into script text.
 *
 * Fail closed: a runner that resolves to no executor, a path the round will not
 * carry, a failed or timed-out command, a malformed stream or a stream whose
 * record count differs from the request count answers `unknown` for the whole
 * group affected. `absent` only ever comes from a well-formed record whose
 * remote check proved the path missing under a readable parent.
 *
 * Hostile-input rule: requests are read once through own data properties; a
 * request that is not a plain record reads as `unknown`. Never throws.
 *
 * Cost bound: one command per host per 64 paths, each under
 * `EXISTENCE_ROUND_TIMEOUT_MS`.
 */

import { types } from 'node:util';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import type { WorktreeExistence } from '../../domain/phantom-run-guard.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  WorktreeExistencePort,
  WorktreeExistenceRequest,
} from '../../application/ports/out/WorktreeExistencePort.out-port.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import {
  EXISTENCE_ROUND_MAX_PATHS,
  EXISTENCE_ROUND_TAGS,
  EXISTENCE_ROUND_TIMEOUT_MS,
  existenceRoundArgv,
  isProbeablePath,
  runProbeRound,
} from './WorktreeProbeBatch.helper.js';

export interface WorktreeExistenceAdapterOptions {
  /** The composition root passes `ExecutorForHost.executorForRecordedHost`. */
  readonly executorForRecordedHost: (runner: AttemptRunnerRecord | null) => ExecutorForRecordedHostResult;
  readonly timeoutMs?: number;
}

function own(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || types.isProxy(record)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

export class WorktreeExistenceAdapter implements WorktreeExistencePort {
  private readonly executorForRecordedHost: WorktreeExistenceAdapterOptions['executorForRecordedHost'];
  private readonly timeoutMs: number;

  constructor(options: WorktreeExistenceAdapterOptions) {
    this.executorForRecordedHost = options.executorForRecordedHost;
    const timeout = options.timeoutMs;
    this.timeoutMs = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? timeout : EXISTENCE_ROUND_TIMEOUT_MS;
  }

  async probeExistence(requests: readonly WorktreeExistenceRequest[]): Promise<readonly WorktreeExistence[]> {
    const answers: WorktreeExistence[] = [];
    try {
      if (!Array.isArray(requests) || types.isProxy(requests)) return [];
      const list: readonly unknown[] = requests;
      for (let i = 0; i < list.length; i += 1) answers.push('unknown');
      // Group by resolved executor: one batch per host.
      const groups = new Map<CommandExecutorPort, { readonly index: number; readonly path: string }[]>();
      for (let index = 0; index < list.length; index += 1) {
        const request = Object.getOwnPropertyDescriptor(list, index)?.value as unknown;
        const runner = own(request, 'runner');
        const path = own(request, 'worktreePath');
        if (typeof runner !== 'object' || runner === null || !isProbeablePath(path)) continue;
        let resolved: ExecutorForRecordedHostResult;
        try {
          resolved = this.executorForRecordedHost(runner as AttemptRunnerRecord);
        } catch {
          continue;
        }
        if (!resolved.ok) continue;
        const group = groups.get(resolved.executor) ?? [];
        group.push({ index, path });
        groups.set(resolved.executor, group);
      }
      for (const [executor, group] of groups) {
        for (let start = 0; start < group.length; start += EXISTENCE_ROUND_MAX_PATHS) {
          const chunk = group.slice(start, start + EXISTENCE_ROUND_MAX_PATHS);
          const argv = existenceRoundArgv(chunk.map((entry) => entry.path));
          if (argv === null) continue;
          const records = await runProbeRound(executor, argv, EXISTENCE_ROUND_TAGS, this.timeoutMs);
          const found = records?.get('WX');
          if (found === undefined || found.length !== chunk.length) continue;
          for (let i = 0; i < chunk.length; i += 1) {
            const rc = found[i]?.rc;
            answers[chunk[i]!.index] = rc === 0 ? 'present' : rc === 1 ? 'absent' : 'unknown';
          }
        }
      }
      return answers;
    } catch {
      return answers.map(() => 'unknown' as const);
    }
  }
}
