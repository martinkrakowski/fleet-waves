// The conducted fixtures a test file has started, so each is stopped even when a test fails.

import { afterEach } from 'vitest';

import { startConductedFixture, type ConductedFixture } from './conducted.js';

const liveFixtures = new Set<ConductedFixture>();

/** Stop every fixture a test started; each test file calls this once at its top level. */
export function stopFixturesAfterEach(): void {
  afterEach(async () => {
    // LIFO: a later fixture stacked its PATH entries on top of an earlier one; each stop is
    // isolated so one failure never skips another fixture's cleanup.
    const current = [...liveFixtures].reverse();
    liveFixtures.clear();
    const failures: unknown[] = [];
    for (const instance of current) {
      try {
        await instance.stop();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw failures[0];
    }
  });
}

export async function startFixture(options?: Parameters<typeof startConductedFixture>[0]): Promise<ConductedFixture> {
  const current = await startConductedFixture(options);
  liveFixtures.add(current);
  return current;
}
