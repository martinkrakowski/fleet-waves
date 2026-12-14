// TEMPORARY diagnostic scratch (deleted after use): dump the run journal's
// gate-failed entry detail, to attribute the e2e gate failure.
// FINDING (2026-12-14): the gate failure is environmental — the gate command
// `node --eval process.exit(0)` exits 127 with `fleet-gate: 1: exec: node:
// not found` (`reasonCode: gate-failed`, `detail: command-not-found`), i.e.
// the gate's PATH on this host has no `node`. Not a product bug.
import { promises as fs } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { startConductedFixture } from './conducted.js';

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')('scratch gate debug', () => {
  it('dumps the run journal around a gate failure', { timeout: 150_000 }, async () => {
    const current = await startConductedFixture({ committingLane: true });
    let lines = '';
    try {
      const startResult = await current.start(1);
      expect(startResult.code).toBe(0);
      for (let pass = 0; pass < 12; pass += 1) {
        const runResult = await current.runPass();
        if (runResult.code !== 0) {
          break;
        }
      }
      const stateDir = current.stateDir;
      let text = '';
      try {
        text = await fs.readFile(`${stateDir}/run-journal.json`, 'utf8');
      } catch (error) {
        text = `journal unreadable: ${String(error)}`;
      }
      lines = `stateDir=${stateDir}\n===JOURNAL===\n${text.slice(0, 20_000)}\n===STDERR===\n${current.io.errLines.join('\n').slice(0, 10_000)}`;
    } finally {
      try {
        await current.stop();
      } finally {
        await fs.writeFile('/tmp/opencode/gate-debug-dump3.txt', lines, 'utf8');
      }
    }
  });
});
