// Scripted one-shot outages through a conducted run, driven for real over ssh
// to localhost like the other conducted scenarios (this is how the neighbouring
// e2e files work; the fixture runs its own disposable sshd): everything below
// is skipped unless FLEET_E2E_SSH=1. A forge outage answers one of the run's own forge
// reads (see `runForgeReadOf`), a review outage answers one review dispatch;
// every later answer is clean. Each scenario asserts the outage was really
// served, that nothing was journalled as a pass or a merge on the strength of
// the failed answer, and the named outcome. Assertions read reason codes and
// counts only.

import { describe, expect, it } from 'vitest';

import { startFixture, stopFixturesAfterEach } from './live-fixtures.js';
import { bareCodes, drivePasses, lastOf, TEST_TIMEOUT_MS } from './outage.js';

stopFixturesAfterEach();

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')('conducted outage over ssh (G5a)', () => {
  /**
   * The first review dispatch of the run answers the outage. The unread
   * verdict is journalled under its own code and never as `review-passed`;
   * the run asks at most once more on the same seat (so at most three
   * dispatches: the outage and the two reviews), and nothing after the
   * reviews (acceptance, the pull request, the hand-off) appears before both
   * reviews passed.
   */
  describe('a review transport outage of every kind is an unread verdict, retried at most once on the same seat, never review-passed', () => {
    it.each([
      { kind: 'timeout', unreadCode: 'review-no-receipt' },
      { kind: 'malformed', unreadCode: 'review-no-receipt' },
    ] as const)('$kind is an unread verdict that is retried once and then read', async ({ kind, unreadCode }) => {
      const current = await startFixture({ committingLane: true, reviewOutages: [kind] });
      expect((await current.start(1)).code).toBe(0);
      const observed = await drivePasses(current, `${kind} on a review`, () => false);
      const codes = bareCodes(lastOf(observed).codes);
      expect(current.reviewOutagesServed()).toBe(1);
      // The unread verdict is journalled once, before any review passed.
      expect(codes.filter((code) => code === unreadCode)).toHaveLength(1);
      expect(codes.indexOf(unreadCode)).toBeLessThan(codes.indexOf('review-passed'));
      // One retry on the same seat: the outage plus the brief-check and the code review.
      expect(current.reviewDispatchCount()).toBe(3);
      expect(codes.filter((code) => code === 'review-passed')).toHaveLength(2);
      expect(codes.indexOf('accepted')).toBeGreaterThan(codes.lastIndexOf('review-passed'));
      const run = await current.runtime.conductor.laneRunRepository.get(current.runId);
      expect(run).not.toBeNull();
      expect(run!.parked).toMatchObject({ reason: 'owner-merge' });
    }, TEST_TIMEOUT_MS);
  });
});
