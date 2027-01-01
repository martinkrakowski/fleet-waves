// Some tests read a file of another workspace by its path, and no package dependency says so. The test task of
// that workspace names each such file as an input: a change of the file then gives the task a new cache key, and
// an affected-only run selects it. A test that starts to read another such file adds it to the list below.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

interface TurboConfig {
  readonly futureFlags?: Readonly<Record<string, unknown>>;
  readonly tasks: { readonly test?: { readonly inputs?: readonly string[] } };
}

const REPO_ROOT = join(import.meta.dirname, '../../..');
const ROOT_PREFIX = '$TURBO_ROOT$/';

/** Workspace, and the files and folders of other places that its tests read. */
const READ_FROM_ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  'packages/evidence-and-acceptance': [
    'packages/work-execution/src/infrastructure/adapters/BaseTestRun.helper.ts',
    'packages/work-execution/src/infrastructure/adapters/HostTestProof.helper.ts',
    'packages/shared/src/index.ts',
  ],
  'packages/work-execution': [
    'apps/api/server/wiring/file-store.ts',
    'apps/cli/src/file-store.ts',
    'deploy/systemd/fleet-v2-daemon.service.tmpl',
    'deploy/systemd/fleet-v2-daemon.timer.tmpl',
    'bin/kill-worktree-tree',
    'scripts/test-groups.mjs',
    'scripts/lane-diff-check.sh',
    '.github/workflows/gate.yml',
    'turbo.json',
    'packages/evidence-and-acceptance/turbo.json',
    'packages/work-execution/turbo.json',
    'apps/mcp/turbo.json',
    'apps/web/turbo.json',
  ],
  'apps/mcp': ['apps/api/server/wiring/route-scopes.ts'],
  'apps/web': [
    'apps/api/server/wiring/__tests__/fixtures/v1-runs.recorded.json',
    'apps/api/test/fixtures/v1-runs-passes.json',
    'apps/api/server/routes/setup',
    'packages/onboarding/src/init/detect.ts',
    'packages/onboarding/src/current-draft.ts',
    'packages/onboarding/src/doctor/types.ts',
    'packages/onboarding/src/hosts/write.ts',
    'packages/onboarding/src/hosts/write-node.ts',
    'packages/tooling/src/recommend.ts',
    'packages/installation/src/agy-security.ts',
  ],
};

const readConfig = (directory: string): TurboConfig =>
  JSON.parse(readFileSync(join(REPO_ROOT, directory, 'turbo.json'), 'utf8')) as TurboConfig;

/** An input covers its own path, and everything in a folder when it ends in `/**`. */
function covers(input: string, file: string): boolean {
  if (!input.startsWith(ROOT_PREFIX)) return false;
  const path = input.slice(ROOT_PREFIX.length);
  return path.endsWith('/**') ? `${file}/`.startsWith(path.slice(0, -2)) : path === file;
}

function problemsOf(workspace: string, files: readonly string[]): string[] {
  const inputs = readConfig(workspace).tasks.test?.inputs ?? [];
  const problems = inputs.includes('$TURBO_EXTENDS$') ? [] : [`${workspace}: the inputs of the root are dropped`];
  for (const file of files) {
    if (!existsSync(join(REPO_ROOT, file))) problems.push(`${workspace}: ${file} does not exist`);
    if (!inputs.some((input) => covers(input, file))) problems.push(`${workspace}: ${file} is not an input`);
  }
  return problems;
}

describe('the inputs of the test tasks', () => {
  it('every file a test reads from another workspace is an input of its test task', () => {
    const problems = Object.entries(READ_FROM_ELSEWHERE).flatMap(([workspace, files]) => problemsOf(workspace, files));
    expect(problems).toEqual([]);
  });

  it('the affected-only selection follows the declared inputs of a task', () => {
    expect(readConfig('.').futureFlags?.['filterUsingTasks']).toBe(true);
  });
});
