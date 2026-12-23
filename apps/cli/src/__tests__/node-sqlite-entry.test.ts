/**
 * The built CLI and Node's SQLite module: nothing loads it for a command that needs none, and when
 * it is loaded later its experimental warning stays out of stderr while any other one is printed.
 * A missing build fails here; it never skips.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI_ENTRY = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const OTHER_WARNING = 'Another feature is experimental';
const REPORT = 'sqlite-report:';

/**
 * Runs inside the CLI process once its command is done. `beforeExit` and not `exit`: Node prints a
 * warning one tick after it was emitted.
 */
const PRELOAD = `
const named = () => process.moduleLoadList.some((entry) => /sqlite/i.test(entry));
process.once('beforeExit', () => {
  const before = named();
  const loaded = typeof process.getBuiltinModule('node:sqlite').DatabaseSync === 'function';
  process.stdout.write('\\n${REPORT}' + JSON.stringify({ before, loaded, after: named() }) + '\\n');
  process.emitWarning('${OTHER_WARNING}', 'ExperimentalWarning');
});
`;

interface SqliteReport {
  readonly before: boolean;
  readonly loaded: boolean;
  readonly after: boolean;
}

let dir = '';
let stdout = '';
let stderr = '';

function reportOf(output: string): SqliteReport {
  const line = output.split('\n').find((candidate) => candidate.startsWith(REPORT));
  if (line === undefined) throw new Error(`the preload reported nothing: ${output}`);
  return JSON.parse(line.slice(REPORT.length)) as SqliteReport;
}

beforeAll(async () => {
  if (!existsSync(CLI_ENTRY)) throw new Error(`build output missing: ${CLI_ENTRY}`);
  dir = await mkdtemp(join(tmpdir(), 'node-sqlite-entry-'));
  const preload = join(dir, 'preload.mjs');
  await writeFile(preload, PRELOAD);
  const result = await promisify(execFile)(
    process.execPath,
    ['--import', pathToFileURL(preload).href, CLI_ENTRY, '--help'],
    { env: { PATH: process.env['PATH'] ?? '' }, timeout: 60_000, killSignal: 'SIGKILL' },
  );
  stdout = result.stdout;
  stderr = result.stderr;
}, 70_000);

afterAll(async () => {
  if (dir !== '') await rm(dir, { recursive: true, force: true });
});

describe('the built CLI and the SQLite module', () => {
  it('the built CLI loads SQLite without its experimental warning and still prints another one', () => {
    expect(reportOf(stdout).loaded).toBe(true);
    expect(stderr).toContain(`ExperimentalWarning: ${OTHER_WARNING}`);
    expect(stderr).not.toContain('SQLite');
  });

  it('the built CLI does not load SQLite for a command that needs none', () => {
    // `after` proves that the check sees a load at all.
    expect(reportOf(stdout)).toMatchObject({ before: false, after: true });
  });
});
