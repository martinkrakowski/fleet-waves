/**
 * The in-process data layer behind the TUI shell: it adapts the runtime's
 * read-only lane-run listing into the rows the shell frames. A source that
 * cannot be read is reported as not read — never invented rows or a fake
 * value.
 */
import type { ListLaneRunsResult, ReadOwnerTodoResult, WatchLaneRunPort } from '@fleet/work-execution';

import { scheduleText } from '../conductor.js';
import type { TuiWatchResult } from './api.js';
import { printable } from './input.js';
import { todoText } from './todo.js';

export type TuiListRuns = (nowIso: string) => Promise<ListLaneRunsResult>;
export type TuiListTodo = (nowIso: string) => Promise<ReadOwnerTodoResult>;

/** A read-only read of a lane run's output, as the shell asks for it. */
export type TuiWatchRun = (runId: string, cursor?: number) => Promise<TuiWatchResult>;

/** `ok: false` means the listing was not read; `rows` then says so. */
export interface TuiRunsRead {
  readonly ok: boolean;
  readonly rows: readonly string[];
}

/** `ok: false` means the to-do list was not read; `rows` then says so. */
export interface TuiTodoRead {
  readonly ok: boolean;
  readonly rows: readonly string[];
}

export interface TuiDataSource {
  readonly listRuns: (nowIso: string) => Promise<TuiRunsRead>;
  readonly listTodo: (nowIso: string) => Promise<TuiTodoRead>;
  readonly watchRun: TuiWatchRun;
}

export function createTuiDataSource(
  listRuns: TuiListRuns,
  readTodo?: TuiListTodo,
  watchLaneRun?: WatchLaneRunPort['watchLaneRun'],
): TuiDataSource {
  return {
    listRuns: async (nowIso: string) => {
      try {
        const result = await listRuns(nowIso);
        if (result.outcome === 'listed') {
          return { ok: true, rows: scheduleText(result) };
        }
        return { ok: false, rows: [`lane runs not read: ${result.reason}`] };
      } catch {
        // A source that cannot be read is reported as not read.
        return { ok: false, rows: ['lane runs not read'] };
      }
    },
    listTodo: async (nowIso: string) => {
      if (readTodo === undefined) {
        return { ok: false, rows: ['to-do not read: source not wired'] };
      }
      try {
        const result = await readTodo(nowIso);
        if (result.outcome === 'read') {
          return { ok: true, rows: todoText(result.todo).split('\n') };
        }
        return { ok: false, rows: ['to-do not read'] };
      } catch {
        // A refused or thrown read fails closed and never throws.
        return { ok: false, rows: ['to-do not read'] };
      }
    },
    watchRun: async (runId: string, cursor?: number): Promise<TuiWatchResult> => {
      if (watchLaneRun === undefined) {
        return { ok: false, reason: 'source-not-wired' };
      }
      try {
        const result = await watchLaneRun(cursor === undefined ? { runId } : { runId, cursor });
        if (result.outcome === 'ok') {
          // Stream lines reach the screen through `printable`: a line that
          // carries terminal control never drives the terminal.
          return {
            ok: true,
            lines: result.lines.map((line) => printable(line)),
            nextCursor: result.nextCursor,
            eof: result.eof,
            redactedCount: result.redactedCount,
          };
        }
        if (result.outcome === 'cursor-expired') {
          return { ok: false, reason: 'cursor-expired', earliestCursor: result.earliestCursor };
        }
        // Every other outcome is its own refusal: a failed read is never an
        // empty line list that reads as success.
        return { ok: false, reason: result.outcome };
      } catch {
        // A read that throws is a failed read, never a thrown error.
        return { ok: false, reason: 'unavailable' };
      }
    },
  };
}
