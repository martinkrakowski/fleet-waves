/**
 * The node deploy probes, joined. One factory builds every side effect a
 * checked deploy performs: the filesystem probes, the read-only git
 * readers and the command runner, each with its own injected deps.
 */

import {
  createNodeDeployCommandProbe,
  type NodeDeployCommandDeps,
} from './probes-node-command.js';
import { createNodeDeployFsProbes, type NodeDeployFsProbesDeps } from './probes-node-fs.js';
import { createNodeDeployGitProbes, type NodeDeployGitProbesDeps } from './probes-node-git.js';
import type { DeployProbes } from './types.js';

export interface NodeDeployProbesDeps {
  readonly command: NodeDeployCommandDeps;
  readonly git?: NodeDeployGitProbesDeps;
  readonly fs?: NodeDeployFsProbesDeps;
}

/** Builds every node deploy probe from one deps object. */
export function createNodeDeployProbes(deps: NodeDeployProbesDeps): DeployProbes {
  return {
    ...createNodeDeployFsProbes(deps.fs),
    ...createNodeDeployGitProbes(deps.git),
    runCommand: createNodeDeployCommandProbe(deps.command),
  };
}
