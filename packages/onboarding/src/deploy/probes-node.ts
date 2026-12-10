/**
 * The node deploy probes joined: the filesystem half, the git half and the
 * command runner, each from its own factory, assembled into the single
 * `DeployProbes` port a checked deploy consumes. Nothing else is added and
 * nothing is overridden; each half keeps its own deps.
 */

import { createNodeDeployFsProbes, type NodeDeployFsProbesDeps } from './probes-node-fs.js';
import { createNodeDeployGitProbes, type NodeDeployGitProbesDeps } from './probes-node-git.js';
import { createNodeDeployCommandProbe, type NodeDeployCommandDeps } from './probes-node-command.js';
import type { DeployProbes } from './types.js';

export interface NodeDeployProbesDeps {
  readonly command: NodeDeployCommandDeps;
  readonly git?: NodeDeployGitProbesDeps;
  readonly fs?: NodeDeployFsProbesDeps;
}

export function createNodeDeployProbes(deps: NodeDeployProbesDeps): DeployProbes {
  return {
    ...createNodeDeployFsProbes(deps.fs),
    ...createNodeDeployGitProbes(deps.git),
    runCommand: createNodeDeployCommandProbe(deps.command),
  };
}
