// The worker's half of the e2e time limits (`vitest.config.e2e-watch.ts`): a vitest setup file that
// keeps one small record of what this worker is doing. The writes are synchronous, so the record is
// right even when the scenario blocks the worker in its first statement.
import { renameSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, expect } from 'vitest';

import { recordDirectory, type ScenarioRecord } from './vitest.config.e2e-watch.ts';

const recordPath = join(recordDirectory(), `${process.pid}.json`);
// Every child process inherits it, so the watch finds the ones that left the process tree.
process.env.FLEET_E2E_RECORD = recordPath;

const file = relative(process.cwd(), expect.getState().testPath ?? 'unknown file');
const dirs: string[] = [];
let current: ScenarioRecord;

function write(change: Partial<ScenarioRecord>): void {
  current = { ...current, ...change };
  writeFileSync(`${recordPath}.new`, JSON.stringify(current));
  renameSync(`${recordPath}.new`, recordPath);
}

const outside = (scenario: string): void => write({ scenario, timeoutMs: null, sinceMs: Date.now() });

current = { pid: process.pid, file, scenario: '', timeoutMs: null, sinceMs: 0, dirs };
outside('(before the first scenario)');

beforeEach(({ task }) => {
  write({ scenario: task.name, timeoutMs: task.timeout, sinceMs: Date.now() });
});

// Hooks run in reverse order after a scenario, so this one comes after the file's own cleanup.
afterEach(({ task }) => {
  outside(`(after "${task.name}")`);
});

// The fixtures reach this through the global object: they live inside a package whose `rootDir`
// keeps them from importing this file.
Object.assign(globalThis, {
  fleetE2eRecord: {
    directory: (dir: string): void => {
      dirs.push(dir);
      write({ dirs });
    },
  },
});
