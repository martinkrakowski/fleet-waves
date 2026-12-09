import type { JsonObject } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';

export interface HostProbeOptions {
  readonly agentVersion: string;
  readonly config: ConfigLoadResult;
}

export function createHostProbeHandler(options: HostProbeOptions): { handle(args: unknown): JsonObject } {
  return {
    handle: () => ({
      agentVersion: options.agentVersion,
      protocolVersion: 1,
      worktreeRoots: options.config.ok ? [...options.config.config.worktreeRoots] : [],
    }),
  };
}
