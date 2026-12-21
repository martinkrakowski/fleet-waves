// Scripted one-shot outages through a conducted run, driven for real over ssh
// to localhost like the other conducted scenarios (this is how the neighbouring
// e2e files work; the fixture runs its own disposable sshd): everything below
// is skipped unless FLEET_E2E_SSH=1. A forge outage answers one of the run's own forge
// reads (see `runForgeReadOf`), a review outage answers one review dispatch;
// every later answer is clean. Each scenario asserts the outage was really
// served, that nothing was journalled as a pass or a merge on the strength of
// the failed answer, and the named outcome. Assertions read reason codes and
// counts only.

import { describe, it } from 'vitest';

import { stopFixturesAfterEach } from './live-fixtures.js';
import { forgeOutageRun, TEST_TIMEOUT_MS } from './outage.js';

stopFixturesAfterEach();

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')('conducted outage over ssh (G5a)', () => {
  describe('the same holds for each of the run\'s other pull request reads', () => {
    it.each(['view', 'status', 'threads'] as const)('an outage on the %s read is rejected and re-read', async (read) => {
      await forgeOutageRun('http-5xx', read);
    }, TEST_TIMEOUT_MS);
  });
});
