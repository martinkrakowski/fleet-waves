/**
 * `policy.conductor.detachedReviews` at the composition boundary: the job port is wired only with the key on
 * and a durable state directory, and a job gets this build's CLI and exactly the named environment. The
 * executor is a fake; no process is started.
 */

import { isAbsolute } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import {
  DETACHED_REVIEW_MAX_PER_SEAT,
  DETACHED_REVIEW_MAX_TOTAL,
  type CommandExecutorPort,
  type ReviewJob,
} from '@fleet/work-execution';

import { detachedReviewWiringOf, REVIEW_JOB_ENV_NAMES } from '../composition/conductor.js';

const STATE_DIR = '/srv/fleet-example/state';
const REQUEST_ID = 'review-01JB0000000000000000000000';
const HEAD = 'a'.repeat(40);

const JOB = {
  requestId: REQUEST_ID,
  attemptId: 'attempt-1',
  candidateHeadSha: HEAD,
  kind: 'code-review',
  deadlineSeconds: 2100,
  request: { requestId: REQUEST_ID, attemptId: 'attempt-1', candidateHeadSha: HEAD, kind: 'code-review' },
} as unknown as ReviewJob;

function installationWith(conductor: object): FleetInstallation {
  return { schemaVersion: 2, policy: { conductor: { enabled: true, ...conductor } } } as unknown as FleetInstallation;
}

type Run = Parameters<CommandExecutorPort['run']>;

function recordingExecutor(): { readonly calls: Run[]; readonly executor: CommandExecutorPort } {
  const calls: Run[] = [];
  const executor = {
    run: async (...args: Run) => {
      calls.push(args);
      return { exitCode: 0, signal: null, stdout: 'RUNNING 1 2101\n', stderr: '' };
    },
  } as unknown as CommandExecutorPort;
  return { calls, executor };
}

describe('detachedReviewWiringOf', () => {
  it('wires nothing unless the key is on and the state directory is durable', () => {
    for (const installation of [undefined, installationWith({}), installationWith({ detachedReviews: false })]) {
      expect(detachedReviewWiringOf(installation, STATE_DIR)).toEqual({});
    }
    expect(detachedReviewWiringOf(installationWith({ detachedReviews: true }), undefined)).toEqual({});
    const wired = detachedReviewWiringOf(installationWith({ detachedReviews: true }), STATE_DIR);
    expect(wired.detachedReviews).toBe(true);
    expect(wired.reviewJobs).toBeDefined();
  });

  it('starts a job with this CLI, the state directory and exactly the named environment', async () => {
    const { calls, executor } = recordingExecutor();
    const named = Object.fromEntries(REVIEW_JOB_ENV_NAMES.map((name) => [name, `value of ${name}`]));
    const env = { ...named, GH_TOKEN: 'x', OPENCODE_SERVER_PASSWORD: 'x', FLEET_CREDIT_FLOOR_USD: '15' };
    const { reviewJobs } = detachedReviewWiringOf(installationWith({ detachedReviews: true }), STATE_DIR, env, executor);

    expect(await reviewJobs!.start(JOB)).toMatchObject({ outcome: 'started' });
    const [argv, options] = calls[0]!;
    expect(options?.env).toEqual(named);
    const cli = argv.indexOf(process.execPath);
    expect(isAbsolute(argv[cli + 1]!)).toBe(true);
    expect(argv[cli + 1]).toMatch(/\/bin\.js$/);
    expect(argv.slice(cli + 2, cli + 8)).toEqual([
      '--state-dir', STATE_DIR, 'conductor', 'review-job', 'run', '--job',
    ]);
    expect(argv).toContain(`${STATE_DIR}/review-jobs`);
    // The job gets a process scope of its own, outside the service that starts it.
    expect(argv).toContain('systemd-run --user --scope --collect --quiet --');
    expect(REVIEW_JOB_ENV_NAMES).toEqual(expect.arrayContaining(['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']));
  });

  it.each([
    ['the defaults of the port', {}, [DETACHED_REVIEW_MAX_TOTAL, DETACHED_REVIEW_MAX_PER_SEAT]],
    ['the configured limits', { detachedReviewMaxTotal: 10, detachedReviewMaxPerSeat: 5 }, [10, 5]],
  ])('reserves under %s', async (_title, limits, expected) => {
    const { calls, executor } = recordingExecutor();
    const { reviewJobs } = detachedReviewWiringOf(
      installationWith({ detachedReviews: true, ...limits }), STATE_DIR, {}, executor,
    );
    await reviewJobs!.reserve({ seatKey: 'seat-1', requestId: REQUEST_ID });
    const [argv] = calls[0]!;
    // After the request id and the digest of the seat key.
    const at = argv.indexOf(REQUEST_ID) + 2;
    expect(argv.slice(at, at + 2)).toEqual(expected.map(String));
  });

  it('leaves a variable out when the conductor does not have it', async () => {
    const { calls, executor } = recordingExecutor();
    const { reviewJobs } = detachedReviewWiringOf(
      installationWith({ detachedReviews: true }), STATE_DIR, { PATH: '/usr/bin' }, executor,
    );
    await reviewJobs!.start(JOB);
    expect(calls[0]![1]?.env).toEqual({ PATH: '/usr/bin' });
  });
});
