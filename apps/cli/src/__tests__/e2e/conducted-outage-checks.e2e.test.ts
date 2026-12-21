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
  it('a forge read outage never journals a pass and the run fails closed', async () => {
    await forgeOutageRun('timeout', 'checks');
  }, TEST_TIMEOUT_MS);

  describe('a forge 429 or 5xx outage never journals a pass and the run waits or parks with a named reason', () => {
    it.each(['http-429', 'http-5xx'] as const)('%s', async (kind) => {
      await forgeOutageRun(kind, 'checks');
    }, TEST_TIMEOUT_MS);
  });

  it('a malformed forge answer is read as unknown and never as a pass', async () => {
    await forgeOutageRun('malformed', 'checks');
  }, TEST_TIMEOUT_MS);
});
