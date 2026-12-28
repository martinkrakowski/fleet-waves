import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GATE_LIST_MAX_ENTRIES, decodeGateListResult } from '@fleet/hostd-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfigLoadResult } from '../config.js';
import { createGateListHandler, createGatePollHandler } from '../handlers/gate-read.js';

const TMP_ROOT = '/tmp/opencode';
const PAST = Math.floor(Date.now() / 1000) - 100;
const FUTURE = Math.floor(Date.now() / 1000) + 3600;
const MAC = createHash('sha256').update('gate-read-test-mac').digest('hex');

let stateRoot = '';
let handler: ReturnType<typeof createGatePollHandler>;
let listHandler: ReturnType<typeof createGateListHandler>;
const spawned: ChildProcess[] = [];

function ref(n: number): string {
  return `abcdef0123456789abcdef01-c${n}`;
}

function makeJob(n: number, deadline: number): string {
  const dir = path.join(stateRoot, ref(n));
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(path.join(dir, 'meta'), `${deadline - 100} ${deadline} run-1\n`);
  return dir;
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** A zombie still answers kill(pid, 0), so a process counts as untouched only while Node saw neither a signal nor an exit. */
async function expectUntouched(child: ChildProcess): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(child.signalCode).toBeNull();
  expect(child.exitCode).toBeNull();
}

async function deadPid(): Promise<number> {
  const exited = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: 'ignore' });
  await new Promise<void>((resolve) => exited.on('exit', () => resolve()));
  if (exited.pid === undefined) throw new Error('child did not start');
  return exited.pid;
}

/** Waits until the started program shows its own arguments: until then its command line is empty. */
async function argumentsShown(pid: number): Promise<void> {
  if (process.platform !== 'linux') return;
  await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/cmdline`, 'utf8')).not.toBe(''), 10_000);
}

beforeAll(() => {
  mkdirSync(TMP_ROOT, { recursive: true });
  stateRoot = mkdtempSync(path.join(TMP_ROOT, 'gate-read-'));
  const config: ConfigLoadResult = { ok: true, config: { worktreeRoots: [], auditLogPath: '/state/audit.jsonl', gateStateDir: stateRoot } };
  handler = createGatePollHandler({ config });
  listHandler = createGateListHandler({ config });
});

afterAll(() => {
  for (const child of spawned) killGroup(child);
  rmSync(stateRoot, { recursive: true, force: true });
});

describe('gate.poll exit records', () => {
  it('a two-token 126 exit record reads FINISHED with a null mac', async () => {
    const dir = makeJob(1, FUTURE);
    const ended = FUTURE - 10;
    writeFileSync(path.join(dir, 'exit'), `126 ${ended}\n`);
    expect(await handler.handle({ jobRef: ref(1) })).toEqual({
      ok: true,
      result: { state: 'FINISHED', start: FUTURE - 100, deadline: FUTURE, code: 126, ended, mac: null },
    });
  });

  it('a two-token 127 exit record reads FINISHED with a null mac', async () => {
    const dir = makeJob(2, FUTURE);
    const ended = FUTURE - 10;
    writeFileSync(path.join(dir, 'exit'), `127 ${ended}\n`);
    expect(await handler.handle({ jobRef: ref(2) })).toEqual({
      ok: true,
      result: { state: 'FINISHED', start: FUTURE - 100, deadline: FUTURE, code: 127, ended, mac: null },
    });
  });

  it('a three-token 127 exit record with a MAC reads FINISHED with that MAC', async () => {
    const dir = makeJob(3, FUTURE);
    const ended = FUTURE - 10;
    writeFileSync(path.join(dir, 'exit'), `127 ${ended} ${MAC}\n`);
    expect(await handler.handle({ jobRef: ref(3) })).toEqual({
      ok: true,
      result: { state: 'FINISHED', start: FUTURE - 100, deadline: FUTURE, code: 127, ended, mac: MAC },
    });
  });

  it('two-token exit records with a code other than 126 or 127 are refused as internal', async () => {
    let n = 10;
    for (const code of [0, 1, 125, 128, 255]) {
      const dir = makeJob(n, FUTURE);
      writeFileSync(path.join(dir, 'exit'), `${code} 100\n`);
      expect(await handler.handle({ jobRef: ref(n) })).toEqual({ ok: false, code: 'internal' });
      n += 1;
    }
  });

  it('exit records with a malformed token count are refused as internal', async () => {
    let n = 20;
    for (const content of ['\n', '126\n', `126 100 ${MAC} extra\n`]) {
      const dir = makeJob(n, FUTURE);
      writeFileSync(path.join(dir, 'exit'), content);
      expect(await handler.handle({ jobRef: ref(n) })).toEqual({ ok: false, code: 'internal' });
      n += 1;
    }
  });

  it('a three-token record with an out-of-range code or an over-long MAC is refused as internal', async () => {
    let n = 90;
    for (const content of [`256 100 ${MAC}\n`, `126 100 ${'a'.repeat(65)}\n`, `126 100 ${MAC}0\n`]) {
      const dir = makeJob(n, FUTURE);
      writeFileSync(path.join(dir, 'exit'), content);
      expect(await handler.handle({ jobRef: ref(n) })).toEqual({ ok: false, code: 'internal' });
      n += 1;
    }
  });

  it('a non-numeric code or ended in a two-token record is refused as internal', async () => {
    let n = 30;
    for (const content of ['x 100\n', `126 x\n`, '126 -1\n']) {
      const dir = makeJob(n, FUTURE);
      writeFileSync(path.join(dir, 'exit'), content);
      expect(await handler.handle({ jobRef: ref(n) })).toEqual({ ok: false, code: 'internal' });
      n += 1;
    }
  });
});

describe('gate.poll supervisor death and PID reuse', () => {
  it('PID reuse: an unrelated session leader is not treated as the job and is never signalled', async () => {
    const dir = makeJob(40, FUTURE);
    const unrelated = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    spawned.push(unrelated);
    try {
      const pid = unrelated.pid;
      if (pid === undefined) throw new Error('unrelated process did not start');
      await argumentsShown(pid);
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      const before = await handler.handle({ jobRef: ref(40) });
      expect(before).toEqual({
        ok: true,
        result: { state: 'DIED', start: FUTURE - 100, deadline: FUTURE, code: null, ended: null, mac: null },
      });
      await expectUntouched(unrelated);

      const expired = makeJob(41, PAST);
      writeFileSync(path.join(expired, 'pid'), `${pid}\n`);
      expect(await handler.handle({ jobRef: ref(41) })).toEqual({ ok: false, code: 'internal' });
      expect(existsSync(path.join(expired, 'timed-out'))).toBe(false);
      await expectUntouched(unrelated);
    } finally {
      killGroup(unrelated);
    }
  });

  it('supervisor death before exit reads DIED and lists as died', async () => {
    const dir = makeJob(50, FUTURE);
    writeFileSync(path.join(dir, 'pid'), `${await deadPid()}\n`);
    expect(await handler.handle({ jobRef: ref(50) })).toEqual({
      ok: true,
      result: { state: 'DIED', start: FUTURE - 100, deadline: FUTURE, code: null, ended: null, mac: null },
    });
    const listed = await listHandler.handle({ prefixes: [] });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const entries = listed.result['entries'] as Array<Record<string, unknown>>;
    expect(entries.find((entry) => entry['jobRef'] === ref(50))).toEqual({
      jobRef: ref(50),
      state: 'died',
      start: FUTURE - 100,
      deadline: FUTURE,
      runId: 'run-1',
    });
  });

  it('an overdue job with no pid file writes timed-out and reads TIMEOUT', async () => {
    const dir = makeJob(60, PAST);
    expect(await handler.handle({ jobRef: ref(60) })).toEqual({
      ok: true,
      result: { state: 'TIMEOUT', start: PAST - 100, deadline: PAST, code: null, ended: null, mac: null },
    });
    expect(existsSync(path.join(dir, 'timed-out'))).toBe(true);
  });
});

describe('gate.list completeness', () => {
  async function listOf(gateStateDir: string) {
    const config: ConfigLoadResult = { ok: true, config: { worktreeRoots: [], auditLogPath: '/state/audit.jsonl', gateStateDir } };
    const outcome = await createGateListHandler({ config }).handle({ prefixes: [] });
    if (!outcome.ok) throw new Error(outcome.code);
    const decoded = decodeGateListResult(outcome.result);
    if (!decoded.ok) throw new Error('the protocol refused the answer');
    return decoded.value;
  }

  function addJob(root: string, n: number): void {
    mkdirSync(path.join(root, ref(n)), { mode: 0o700 });
    writeFileSync(path.join(root, ref(n), 'meta'), `${PAST} ${FUTURE} run-1\n`);
  }

  it('a complete list is read as complete by the protocol', async () => {
    const root = mkdtempSync(path.join(TMP_ROOT, 'gate-list-'));
    try {
      addJob(root, 1);
      writeFileSync(path.join(root, ref(2)), '');
      mkdirSync(path.join(root, ref(3)));
      mkdirSync(path.join(root, ref(3), 'meta'));
      const list = await listOf(root);
      expect(list.entries.map((entry) => entry.jobRef)).toEqual([ref(1)]);
      expect(list.truncated).toBe(false);
      expect(list.skipped).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a missing job folder gives an empty and complete list', async () => {
    const list = await listOf(path.join(stateRoot, 'absent'));
    expect(list).toEqual({ entries: [], truncated: false, skipped: 0 });
  });

  it('a list that stops at the limit says so', async () => {
    const root = mkdtempSync(path.join(TMP_ROOT, 'gate-list-'));
    try {
      for (let n = 0; n < GATE_LIST_MAX_ENTRIES; n += 1) addJob(root, n);
      const full = await listOf(root);
      expect(full.entries).toHaveLength(GATE_LIST_MAX_ENTRIES);
      expect(full.truncated).toBe(false);
      addJob(root, GATE_LIST_MAX_ENTRIES);
      const over = await listOf(root);
      expect(over.entries).toHaveLength(GATE_LIST_MAX_ENTRIES);
      expect(over.truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    // The size is what is tested; it took 2.8 s on a slow runner.
  }, 20_000);

  describe('total entry bound', () => {
    function limitedList(gateStateDir: string, limits: { maxEntries?: number; maxTotalEntries?: number }) {
      const config: ConfigLoadResult = { ok: true, config: { worktreeRoots: [], auditLogPath: '/state/audit.jsonl', gateStateDir } };
      return createGateListHandler({ config, listLimits: { maxTotalEntries: 3, ...limits } }).handle({ prefixes: [] });
    }

    it('stops the scan at the total entry bound', async () => {
      const root = mkdtempSync(path.join(TMP_ROOT, 'gate-list-total-'));
      try {
        for (let n = 1; n <= 4; n += 1) addJob(root, n);
        const outcome = await limitedList(root, {});
        if (!outcome.ok) throw new Error(outcome.code);
        const decoded = decodeGateListResult(outcome.result);
        if (!decoded.ok) throw new Error('the protocol refused the answer');
        const refs = decoded.value.entries.map((entry) => entry.jobRef);
        expect(refs).toHaveLength(3);
        expect(refs.every((jobRef) => jobRef === ref(1) || jobRef === ref(2) || jobRef === ref(3) || jobRef === ref(4))).toBe(true);
        expect(decoded.value.truncated).toBe(true);
        expect(decoded.value.skipped).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      const other = mkdtempSync(path.join(TMP_ROOT, 'gate-list-total-other-'));
      try {
        addJob(other, 1);
        writeFileSync(path.join(other, 'not-a-job-1'), '');
        writeFileSync(path.join(other, 'not-a-job-2'), '');
        writeFileSync(path.join(other, 'not-a-job-3'), '');
        const outcome = await limitedList(other, {});
        if (!outcome.ok) throw new Error(outcome.code);
        const decoded = decodeGateListResult(outcome.result);
        if (!decoded.ok) throw new Error('the protocol refused the answer');
        expect(decoded.value.entries.length).toBeLessThanOrEqual(1);
        expect(decoded.value.truncated).toBe(true);
        expect(decoded.value.skipped).toBe(0);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it('exactly as many entries of any kind as the bound is still complete', async () => {
      const root = mkdtempSync(path.join(TMP_ROOT, 'gate-list-exact-'));
      try {
        addJob(root, 1);
        addJob(root, 2);
        writeFileSync(path.join(root, 'not-a-job'), '');
        const outcome = await limitedList(root, {});
        if (!outcome.ok) throw new Error(outcome.code);
        const decoded = decodeGateListResult(outcome.result);
        if (!decoded.ok) throw new Error('the protocol refused the answer');
        expect(decoded.value.entries.map((entry) => entry.jobRef)).toEqual([ref(1), ref(2)]);
        expect(decoded.value.truncated).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('lists a folder under the bounds as before', async () => {
      const root = mkdtempSync(path.join(TMP_ROOT, 'gate-list-under-'));
      try {
        addJob(root, 1);
        addJob(root, 2);
        writeFileSync(path.join(root, 'not-a-job'), '');
        const outcome = await limitedList(root, { maxTotalEntries: 8 });
        if (!outcome.ok) throw new Error(outcome.code);
        const decoded = decodeGateListResult(outcome.result);
        if (!decoded.ok) throw new Error('the protocol refused the answer');
        expect(decoded.value.entries.map((entry) => entry.jobRef)).toEqual([ref(1), ref(2)]);
        expect(decoded.value.truncated).toBe(false);
        expect(decoded.value.skipped).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
