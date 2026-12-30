// This root vitest config is for a run from the repository root: it names every
// vitest workspace as a project and writes coverage/lcov.info over them. No CI
// workflow makes such a run; CI tests each workspace through
// scripts/test-groups.mjs. The projects and coverage block apply only when the
// process cwd is the repository root.
//
// Vitest 4 searches upward from the process working directory for
// `vitest.config.*`, and no workspace ships one, so a workspace `test` script
// would load THIS file: the inline project `root` values would resolve against
// the workspace's cwd (paths that do not exist), and with passWithNoTests the
// run would exit 0 having collected nothing. The projects and coverage block
// therefore apply only when vitest runs from the repository root; from any
// other directory an empty config is exported so each workspace keeps its own
// CLI flags and Vitest's defaults. In both branches `globalSetup` loads
// `vitest.global-tmp.ts`, which creates one run-scoped temp root per vitest
// run and removes it at teardown.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

import { watchesE2eScenarios } from './vitest.config.e2e-watch.ts';
import { nativePackageProjects } from './vitest.config.native-packages.ts';
import { resolveTestTimeoutMs } from './vitest.timeout.ts';
import { resolveTestWorkers } from './vitest.workers.ts';

const runsFromRepositoryRoot = () =>
  realpathSync(process.cwd()) === realpathSync(import.meta.dirname);

const runsFromCli = () => realpathSync(process.cwd()) === realpathSync(resolve(import.meta.dirname, 'apps/cli'));

const maxWorkers = resolveTestWorkers(process.env);

// FLEET_V2_TEST_TIMEOUT_MS (set by the conducted gate command) lifts the test and hook
// timeouts; unset keeps Vitest's 5000 ms default.
const timeoutMs = resolveTestTimeoutMs(process.env);
const timeoutConfig = timeoutMs === undefined ? {} : { testTimeout: timeoutMs, hookTimeout: timeoutMs };

// Next.js compiles JSX itself, so the web workspace's tsconfig preserves it; its tests need it compiled.
const compiledJsx = { oxc: { jsx: { runtime: 'automatic' as const } } };

const globalTmpSetup = resolve(import.meta.dirname, 'vitest.global-tmp.ts');

// The e2e scenarios also get time limits kept outside their workers. After the temp root, which
// holds the records.
const e2eWatch = watchesE2eScenarios(process.env, process.argv)
  ? {
      globalSetup: [globalTmpSetup, resolve(import.meta.dirname, 'vitest.config.e2e-watch.ts')],
      setupFiles: [resolve(import.meta.dirname, 'vitest.config.e2e-record.ts')],
    }
  : {};

// Vitest 4's default exclude no longer lists dist, so a bare `vitest run` in a
// workspace would also run the compiled `dist/**/*.test.js` copies.
const workspaceExclude = ['**/node_modules/**', '**/dist/**', '**/.git/**'];

// The global setups run once, for the whole run; each project gets the rest.
const { globalSetup: e2eGlobalSetup, ...e2eProjectConfig } = { globalSetup: [globalTmpSetup], ...e2eWatch };

export default defineConfig(
  runsFromRepositoryRoot()
    ? {
        test: {
          globalSetup: [globalTmpSetup],
          maxWorkers,
          ...timeoutConfig,
          passWithNoTests: true,
          projects: [
            { root: 'packages/brief-knowledge', test: { name: '@fleet/brief-knowledge', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/contracts', test: { name: '@fleet-waves/contracts', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/evidence-and-acceptance', test: { name: '@fleet/evidence-and-acceptance', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/hostd-protocol', test: { name: '@fleet/hostd-protocol', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/installation', test: { name: '@fleet/installation', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/merge-coordination', test: { name: '@fleet/merge-coordination', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/onboarding', test: { name: '@fleet/onboarding', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/operator-coordination', test: { name: '@fleet/operator-coordination', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/shared', test: { name: '@fleet/shared', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/tooling', test: { name: '@fleet/tooling', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'packages/work-execution', test: { name: '@fleet/work-execution', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'apps/api', test: { name: '@fleet/api', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'apps/cli', test: { name: '@fleet/cli', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'apps/hostd', test: { name: '@fleet/hostd', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { root: 'apps/mcp', test: { name: '@fleet/mcp', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
            { ...compiledJsx, root: 'apps/web', test: { name: '@fleet/web', exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.output/**'] } },
          ],
          coverage: {
            enabled: true,
            provider: 'v8',
            reporter: ['text-summary', 'lcov'],
            reportsDirectory: 'coverage',
            include: ['packages/*/src/**/*.{ts,tsx}', 'apps/*/src/**/*.{ts,tsx}', 'apps/api/server/**/*.ts'],
            exclude: ['**/__tests__/**', '**/*.test.{ts,tsx}', '**/*.d.ts', '**/dist/**', 'apps/api/test/**'],
          },
        },
      }
    : runsFromCli()
      ? {
          test: {
            globalSetup: e2eGlobalSetup,
            maxWorkers,
            projects: nativePackageProjects(process.cwd(), workspaceExclude, { ...timeoutConfig, ...e2eProjectConfig }),
          },
        }
      : {
          ...compiledJsx,
          test: { globalSetup: [globalTmpSetup], maxWorkers, exclude: workspaceExclude, ...timeoutConfig, ...e2eWatch },
        },
);
