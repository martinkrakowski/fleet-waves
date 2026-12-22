/**
 * The base-branch CI question `conductor start` asks when `policy.dispatch.holdOnRedBase` is on. It is answered only
 * for the installation's own GitHub repository and only from required contexts written in the installation; every
 * doubt is `unknown`, which holds nothing.
 */
import { types } from 'node:util';

import type { FleetInstallation, PolicySection } from '@fleet/installation';
import {
  classifyBaseCi,
  isPlatformRepository,
  parseForgeRepositoryCoordinates,
  type BaseCiState,
  type ForgeReadPort,
} from '@fleet/work-execution';

/** The most time one start may wait for the forge's answer. */
export const BASE_BRANCH_CI_TIMEOUT_MS = 15_000;

export type BaseBranchCiQuestion = (request: { readonly repository: string; readonly baseBranch: string }) => Promise<BaseCiState>;

/** Whether two references name one GitHub repository; the platform's own answers to two names. */
function sameRepository(asked: string, configured: string): boolean {
  const configuredUrl = `https://github.com/${configured}`;
  if (isPlatformRepository(asked) && isPlatformRepository(configuredUrl)) {
    return true;
  }
  const coordinates = parseForgeRepositoryCoordinates(asked);
  return coordinates !== null && `${coordinates.owner}/${coordinates.repo}`.toLowerCase() === configured.toLowerCase();
}

/** The required contexts written for the repository: its exact key, else the one key that names the same repository. */
function writtenRequiredContexts(policy: PolicySection, repository: string): readonly string[] {
  const repos = policy.merge?.repos ?? {};
  if (Object.hasOwn(repos, repository)) {
    return repos[repository]?.requiredContexts ?? [];
  }
  const keys = Object.keys(repos).filter((key) => sameRepository(`https://github.com/${key}`, repository));
  return keys.length === 1 ? (repos[keys[0] as string]?.requiredContexts ?? []) : [];
}

/** The question for this installation, or `undefined` when the policy is off or there is nothing to ask. */
export function baseBranchCiQuestion(
  installation: Pick<FleetInstallation, 'forge' | 'policy'> | undefined,
  forgeRead: Pick<ForgeReadPort, 'readBaseBranchCiState'>,
): BaseBranchCiQuestion | undefined {
  const forge = installation?.forge;
  // Only a GitHub forge section names an owner (an older one carries no mode).
  if (installation?.policy?.dispatch?.holdOnRedBase !== true || forge === undefined || !('owner' in forge)) {
    return undefined;
  }
  const { owner, repo } = forge;
  const requiredChecks = writtenRequiredContexts(installation.policy, `${owner}/${repo}`);
  if (requiredChecks.length === 0) {
    return undefined;
  }
  return async ({ repository, baseBranch }) => {
    if (!sameRepository(repository, `${owner}/${repo}`)) {
      return 'unknown';
    }
    const answer = await forgeRead.readBaseBranchCiState?.({
      baseBranch,
      requiredChecks,
      repository: { owner, repo },
      timeoutMs: BASE_BRANCH_CI_TIMEOUT_MS,
    });
    return classifyBaseCi(answer, types.isProxy, baseBranch).state;
  };
}
