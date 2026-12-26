import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WaitingStartPassReport } from '../../application/ports/out/WaitingStartPassPort.out-port.js';
import { FileLockTimeoutError } from './file-store.js';
import { WaitingStartPassAdapter } from './WaitingStartPassAdapter.adapter.js';

const LOCK = 'waiting-starts.start.lock';
const REPORT_FILE = 'waiting-starts-last-pass.json';
const AT = '2026-12-01T00:00:00.000Z';

let stateDir: string;
let adapter: WaitingStartPassAdapter;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waiting-start-pass-'));
  adapter = new WaitingStartPassAdapter({ stateDir });
});

afterEach(async () => {
  await fs.rm(stateDir, { recursive: true, force: true });
});

const lockPath = (): string => path.join(stateDir, LOCK);
const reportPath = (): string => path.join(stateDir, REPORT_FILE);

/** The pid of a process that has run and exited. */
function exitedPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  expect(child.status).toBe(0);
  return child.pid;
}

/** Leaves the lock file as a holder that died would: a real record, naming an exited process. */
async function leaveDeadLock(): Promise<void> {
  const held = await adapter.withStartLock(() => fs.readFile(lockPath(), 'utf8'));
  if (held.outcome !== 'ran') throw new Error('expected to hold the lock');
  const record = JSON.parse(held.value) as Record<string, unknown>;
  await fs.writeFile(lockPath(), JSON.stringify({ ...record, pid: exitedPid() }));
}

const report = (overrides: Partial<WaitingStartPassReport> = {}): WaitingStartPassReport => ({
  atIso: AT,
  outcome: 'ran',
  reason: null,
  entries: [{ workOrderId: 'wo-1', code: 'started' }],
  ...overrides,
});

const entriesOf = (count: number, size = 0): WaitingStartPassReport['entries'] =>
  Array.from({ length: count }, (_, n) => ({ workOrderId: `wo-${n}`.padEnd(size, 'x'), code: 'held'.padEnd(size, 'x') }));

describe('withStartLock', () => {
  it('runs the work and releases the lock', async () => {
    await expect(adapter.withStartLock(async () => 7)).resolves.toEqual({ outcome: 'ran', value: 7 });
    await expect(fs.stat(lockPath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('answers busy while another holder is alive', async () => {
    const other = new WaitingStartPassAdapter({ stateDir });
    const second = vi.fn(async () => 'second');
    const first = await adapter.withStartLock(() => other.withStartLock(second));
    expect(first).toEqual({ outcome: 'ran', value: { outcome: 'busy', reason: 'start-lock-busy' } });
    expect(second).not.toHaveBeenCalled();
  });

  it('answers unavailable when the lock cannot be taken', async () => {
    const file = path.join(stateDir, 'a-file');
    await fs.writeFile(file, '');
    const fn = vi.fn(async () => 1);
    const result = await new WaitingStartPassAdapter({ stateDir: file }).withStartLock(fn);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'start-lock-unavailable' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('runs after the holder process is gone', async () => {
    await leaveDeadLock();
    const fn = vi.fn(async () => 'taken over');
    await expect(adapter.withStartLock(fn)).resolves.toEqual({ outcome: 'ran', value: 'taken over' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('answers stale guard when an old takeover guard is left', async () => {
    await leaveDeadLock();
    const guard = `${lockPath()}.takeover`;
    await fs.writeFile(guard, `${exitedPid()}-left`);
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(guard, old, old);
    const fn = vi.fn(async () => 1);
    await expect(adapter.withStartLock(fn)).resolves.toEqual({ outcome: 'busy', reason: 'start-lock-stale-guard' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('lets an error from the guarded work through', async () => {
    const error = new FileLockTimeoutError('/another/store.lock');
    await expect(adapter.withStartLock(() => Promise.reject(error))).rejects.toBe(error);
    await expect(adapter.withStartLock(async () => 'free')).resolves.toEqual({ outcome: 'ran', value: 'free' });
  });
});

describe('the last pass report', () => {
  it('answers none when no report was saved', async () => {
    await expect(adapter.readReport()).resolves.toEqual({ outcome: 'none' });
  });

  it('reads back a saved report through another instance', async () => {
    const saved = report({ outcome: 'unreadable', reason: 'store-unreadable' });
    await expect(adapter.saveReport(saved)).resolves.toEqual({ outcome: 'saved' });
    await expect(new WaitingStartPassAdapter({ stateDir }).readReport()).resolves.toEqual({ outcome: 'ok', report: saved });
  });

  it('cuts entries past the count limit and says so', async () => {
    const entries = entriesOf(1001);
    await expect(adapter.saveReport(report({ entries }))).resolves.toEqual({ outcome: 'saved' });
    await expect(adapter.readReport()).resolves.toEqual({
      outcome: 'ok',
      report: report({ reason: 'report-truncated', entries: entries.slice(0, 1000) }),
    });
  });

  it('cuts entries past the size limit and says so', async () => {
    const entries = entriesOf(1000, 128);
    await expect(adapter.saveReport(report({ entries }))).resolves.toEqual({ outcome: 'saved' });
    expect((await fs.stat(reportPath())).size).toBeLessThanOrEqual(256 * 1024);
    const read = await adapter.readReport();
    if (read.outcome !== 'ok') throw new Error('expected a readable report');
    expect(read.report.reason).toBe('report-truncated');
    expect(read.report.entries.length).toBeGreaterThan(800);
    expect(read.report.entries).toEqual(entries.slice(0, read.report.entries.length));
  });

  it('refuses to save a report of a wrong shape and keeps the stored one', async () => {
    await adapter.saveReport(report());
    const bad = [
      null,
      { ...report(), extra: 1 },
      { ...report(), atIso: 'soon' },
      { ...report(), outcome: 'other' },
      { ...report(), reason: 'two words' },
      { ...report(), entries: { length: 0 } },
      { ...report(), entries: [{ workOrderId: 'wo-1' }] },
    ];
    for (const input of bad) {
      await expect(adapter.saveReport(input as never)).resolves.toEqual({ outcome: 'invalid-report' });
    }
    await expect(adapter.readReport()).resolves.toEqual({ outcome: 'ok', report: report() });
  });

  it('answers unavailable when the report cannot be written', async () => {
    await fs.mkdir(reportPath());
    await expect(adapter.saveReport(report())).resolves.toEqual({ outcome: 'unavailable' });
  });

  it('reports a bad report file as unreadable', async () => {
    const good = JSON.stringify(report());
    const entry = '{"workOrderId":"wo-1","code":"held"}';
    const withEntries = (entries: string): string => `{"atIso":"${AT}","outcome":"ran","reason":null,"entries":${entries}}`;
    const missing = { outcome: 'ran', reason: null, entries: [] };
    const bad: Record<string, string> = {
      'not JSON': '{',
      null: 'null',
      array: `[${good}]`,
      'missing field': JSON.stringify(missing),
      'extra field': JSON.stringify({ ...report(), extra: 1 }),
      'reserved key': good.replace('{', '{"__proto__":{},'),
      'reserved entry key': withEntries(`[{"constructor":1,"workOrderId":"wo-1","code":"held"}]`),
      'wrong type': JSON.stringify({ ...report(), atIso: 1 }),
      'bad outcome': JSON.stringify({ ...report(), outcome: 'done' }),
      'bad reason': JSON.stringify({ ...report(), reason: '' }),
      'bad code': withEntries(`[{"workOrderId":"wo-1","code":"${'c'.repeat(129)}"}]`),
      'bad work order id': withEntries(`[{"workOrderId":"a/b","code":"held"}]`),
      'array-like entries': withEntries('{"0":' + entry + ',"length":1}'),
      'null entries': withEntries('null'),
      'too many entries': withEntries(`[${Array.from({ length: 1001 }, () => entry).join(',')}]`),
      'too large': good + ' '.repeat(256 * 1024),
    };
    for (const [name, text] of Object.entries(bad)) {
      await fs.writeFile(reportPath(), text);
      await expect(adapter.readReport(), name).resolves.toEqual({ outcome: 'unreadable' });
    }
  });

  it('reports a report path that is not a regular file as unreadable', async () => {
    await fs.mkdir(reportPath());
    await expect(adapter.readReport()).resolves.toEqual({ outcome: 'unreadable' });
  });
});

it('requires a non-blank state directory', () => {
  expect(() => new WaitingStartPassAdapter({ stateDir: ' ' })).toThrow(TypeError);
});
