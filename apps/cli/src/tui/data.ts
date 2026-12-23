/**
 * The in-process data layer behind the TUI shell: it adapts the runtime's
 * read-only lane-run listing into the rows the shell frames. A source that
 * cannot be read is reported as not read — never invented rows or a fake
 * value.
 */
import type { ListLaneRunsResult } from '@fleet/work-execution';

import { scheduleText } from '../conductor.js';

export type TuiListRuns = (nowIso: string) => Promise<ListLaneRunsResult>;

/** `ok: false` means the listing was not read; `rows` then says so. */
export interface TuiRunsRead {
  readonly ok: boolean;
  readonly rows: readonly string[];
}

export interface TuiDataSource {
  readonly listRuns: (nowIso: string) => Promise<TuiRunsRead>;
}

export function createTuiDataSource(listRuns: TuiListRuns): TuiDataSource {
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
  };
}
