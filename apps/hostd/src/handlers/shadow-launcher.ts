import { probeWorktreePath } from '../paths.js';
import type { LaneDispatchLaunchOutcome, LaneDispatchLaunchRequest, LaneRunnerLauncher } from './lane-dispatch.js';

/** Reason of the refusal every shadow launch with a readable brief ends in. */
export const SHADOW_LAUNCH_REFUSAL_REASON = 'shadow-mode-not-launched';

const BRIEF_UNAVAILABLE_REASON = 'shadow-brief-unavailable';

const refused = (reason: string): LaneDispatchLaunchOutcome => ({ outcome: 'refused', sessionId: null, reason });

/**
 * A launcher that never launches: it confirms the brief is still inside the confined worktree and refuses.
 * No process is started and nothing is written; there is no path that answers `started`.
 */
export function createShadowLaneLauncher(): LaneRunnerLauncher {
  return {
    launch: async (request: LaneDispatchLaunchRequest): Promise<LaneDispatchLaunchOutcome> => {
      try {
        const probe = probeWorktreePath(request.worktree, request.briefRef);
        if (!probe.ok || !probe.exists) return refused(BRIEF_UNAVAILABLE_REASON);
        return refused(SHADOW_LAUNCH_REFUSAL_REASON);
      } catch {
        return refused(BRIEF_UNAVAILABLE_REASON);
      }
    },
  };
}
