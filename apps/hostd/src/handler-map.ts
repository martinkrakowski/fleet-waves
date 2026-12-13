import type { JsonObject } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from './config.js';
import { createGateListHandler, createGatePollHandler } from './handlers/gate-read.js';
import { createGateStartHandler } from './handlers/gate-start.js';
import { createHostProbeHandler } from './handlers/host-probe.js';
import { createWorktreeInspectHandler } from './handlers/worktree-inspect.js';
import type { VerbHandler, VerbHandlerOutcome } from './session.js';

export const AGENT_VERSION = '0.1.0';

function liftHostProbe(handler: { handle(args: unknown): JsonObject }): VerbHandler {
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => ({ ok: true, result: handler.handle(args) }),
  };
}

/** The one verb handler map, shared by the stdio session and the pull agent so the two cannot diverge. */
export function buildHandlers(config: ConfigLoadResult): Map<string, VerbHandler> {
  return new Map<string, VerbHandler>([
    // `host.probe` predates the typed handler outcome and reports unconditioned
    // success; it is lifted into one here rather than changing its file.
    ['host.probe', liftHostProbe(createHostProbeHandler({ agentVersion: AGENT_VERSION, config }))],
    ['worktree.inspect', createWorktreeInspectHandler({ config })],
    ['gate.poll', createGatePollHandler({ config })],
    ['gate.list', createGateListHandler({ config })],
    ['gate.start', createGateStartHandler({ config })],
  ]);
}
