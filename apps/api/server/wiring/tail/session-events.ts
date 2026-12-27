// The session-event source of the attempt tail: the adapter is chosen by the
// runner kind recorded on the attempt.
import type {
  LaneSessionEventPort,
  ReadLaneSessionEventsResult,
  RunnerKind,
} from '@fleet/work-execution';

export type SessionEventSources = Readonly<Record<RunnerKind, LaneSessionEventPort>>;

function unavailable(reason: string): ReadLaneSessionEventsResult {
  return { outcome: 'unavailable', reason, events: [], cursor: null };
}

export function composeSessionEvents({ opencode, agy }: SessionEventSources): LaneSessionEventPort {
  return {
    async readEvents(request) {
      try {
        const kind: unknown = request.attempt.runner?.kind;
        if (kind === 'opencode') {
          return await opencode.readEvents(request);
        }
        if (kind === 'agy') {
          return await agy.readEvents(request);
        }
        return unavailable('unsupported runner kind');
      } catch {
        return unavailable('session source failed');
      }
    },
  };
}
