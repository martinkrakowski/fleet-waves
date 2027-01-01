// What the forge answered on 2027-01-01 for the failed first attempt of a gate run, asked for under the repository's old
// name. Every field the rerun reads is as recorded; the ids are replaced and the check texts left out.
const HEAD = 'be78645141800b3d1362b9f6265e2a0dd98dd694';

export const RENAMED_REPOSITORY_ANSWERS = {
  head: HEAD,
  rollupNodes: [
    { __typename: 'CheckRun', databaseId: 1, name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 2, name: 'changes', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 3, name: 'gitleaks', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 4, name: 'build', status: 'COMPLETED', conclusion: 'SKIPPED', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 5, name: 'sync', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 6, name: 'publish', status: 'COMPLETED', conclusion: 'SKIPPED', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 7, name: 'audit', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 8, name: 'build-test', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 9, name: 'tests (work-execution)', status: 'COMPLETED', conclusion: 'FAILURE', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 10, name: 'tests (cli)', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 11, name: 'shell (1/4)', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 12, name: 'shell (2/4)', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 13, name: 'shell (3/4)', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 14, name: 'shell (4/4)', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 15, name: 'e2e', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 16, name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', title: null, summary: null, checkSuite: { app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', databaseId: 17, name: 'CodeRabbit', status: 'COMPLETED', conclusion: 'SKIPPED', title: null, summary: null, checkSuite: { app: { slug: 'coderabbitai' } } },
    { __typename: 'CheckRun', databaseId: 18, name: 'SonarCloud Code Analysis', status: 'COMPLETED', conclusion: 'SUCCESS', title: null, summary: null, checkSuite: { app: { slug: 'sonarqubecloud' } } },
  ],
  runs: [
    { id: 30, run_attempt: 1, status: 'completed', conclusion: 'failure', head_sha: HEAD, event: 'pull_request', path: '.github/workflows/gate.yml', head_repository: { full_name: 'martinkrakowski/fleet-waves' }, repository: { full_name: 'martinkrakowski/fleet-waves' } },
  ],
  jobs: [
    { conclusion: 'success', head_sha: HEAD, name: 'sync' },
    { conclusion: 'success', head_sha: HEAD, name: 'changes' },
    { conclusion: 'success', head_sha: HEAD, name: 'audit' },
    { conclusion: 'failure', head_sha: HEAD, name: 'tests (work-execution)' },
    { conclusion: 'success', head_sha: HEAD, name: 'build-test' },
    { conclusion: 'success', head_sha: HEAD, name: 'shell (1/4)' },
    { conclusion: 'success', head_sha: HEAD, name: 'tests (cli)' },
    { conclusion: 'success', head_sha: HEAD, name: 'e2e' },
    { conclusion: 'success', head_sha: HEAD, name: 'shell (2/4)' },
    { conclusion: 'success', head_sha: HEAD, name: 'shell (4/4)' },
    { conclusion: 'success', head_sha: HEAD, name: 'shell (3/4)' },
    { conclusion: 'failure', head_sha: HEAD, name: 'gate' },
  ],
} as const;
