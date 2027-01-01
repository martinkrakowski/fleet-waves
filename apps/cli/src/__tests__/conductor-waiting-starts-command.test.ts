import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WaitingStartPassAdapter, WaitingStartStoreAdapter } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';

const BASE = 'a'.repeat(40);
const NOW = '2026-12-01T10:00:00.000Z';

let dir: string;
let stateDir: string;
let minted: number;
let workOrderRepository: string;

const runtime = {
  execution: {
    workOrderRepository: {
      findWorkOrderById: async (id: string) => ({
        id,
        projectId: 'proj',
        taskId: `task-${id}`,
        repository: workOrderRepository,
        ownedPaths: ['src/a.ts'],
        baseCommit: BASE,
        prerequisiteWorkOrderIds: [],
        state: 'approved',
      }),
    },
    admitBrief: { execute: async () => ({ outcome: 'ready', verdict: 'ready', reason: 'ready' }) },
  },
  conductor: { newUlid: () => `0${String(++minted).padStart(25, '0')}` },
} as unknown as FleetCliRuntime;

beforeEach(async () => {
  minted = 0;
  workOrderRepository = 'https://github.com/other/project';
  dir = await realpath(await mkdtemp(join(tmpdir(), 'waiting-cmd-')));
  stateDir = join(dir, 'state');
  await writeFile(join(dir, 'notes.md'), 'notes');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function run(argv: readonly string[], options: ConductorCliOptions = { stateDir, now: () => NOW }) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) } as unknown as CliIo;
  const code = await conductorCommand(argv, io, runtime, options);
  return { code, out: out.join(''), err: err.join('') };
}

async function requestFile(over: Record<string, unknown> = {}, name = 'request.json'): Promise<string> {
  const file = join(dir, name);
  const body = { workOrderId: 'wo-1', projectId: 'proj', ownedPaths: ['src/a.ts'], baseCommit: BASE, proseMarkdown: 'SECRET-BRIEF', ...over };
  await writeFile(file, JSON.stringify(body));
  return file;
}

const release = (request: string, notes = join(dir, 'notes.md'), extra: readonly string[] = []) =>
  run(['release-start', '--request', request, '--tier', '2', '--notes', notes, '--repository-path', dir, ...extra]);

const refused = (reason: string) => `${JSON.stringify({ outcome: 'refused', reason })}\n`;

async function expectRefused(result: Awaited<ReturnType<typeof run>>, reason: string): Promise<void> {
  expect(result.out).toBe(refused(reason));
  expect(result.code).toBe(1);
  await expect(readdir(stateDir)).rejects.toMatchObject({ code: 'ENOENT' });
}

describe('conductor release-start and waiting-starts', () => {
  it('prints the last pass report with the waiting starts', async () => {
    const lastPass = async () => JSON.parse((await run(['waiting-starts'])).out).lastPass;
    await mkdir(stateDir, { recursive: true });
    expect(await lastPass()).toBeNull();

    const report = { atIso: NOW, outcome: 'ran', reason: null, entries: [{ workOrderId: 'wo-1', code: 'disabled' }] } as const;
    await new WaitingStartPassAdapter({ stateDir }).saveReport(report);
    expect(await lastPass()).toEqual(report);

    await writeFile(join(stateDir, 'waiting-starts-last-pass.json'), '{"atIso":');
    expect(await lastPass()).toBe('unreadable');
  });

  it('lists and drops waiting starts', async () => {
    const released = await release(await requestFile(), undefined, ['--hold', 'owner-hold']);
    expect(released.code).toBe(0);
    const document = JSON.parse(released.out);
    expect(document).toMatchObject({ outcome: 'released', workOrderId: 'wo-1', tier: 2, holdCode: 'owner-hold' });
    expect(document.runId).toMatch(/^run-/);
    expect(document.attemptId).toMatch(/^attempt-/);
    expect(released.out).not.toContain('SECRET-BRIEF');
    expect(released.out).not.toContain(dir);

    const listed = await run(['waiting-starts']);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.out).records).toMatchObject([{ workOrderId: 'wo-1', status: 'waiting', runId: document.runId }]);

    const dropped = await run(['release-start', '--drop', 'wo-1']);
    expect(dropped.out).toBe(`${JSON.stringify({ outcome: 'dropped', pending: false })}\n`);
    expect(dropped.code).toBe(0);
    expect(JSON.parse((await run(['waiting-starts'])).out).records).toMatchObject([
      { status: 'dropped', lastCode: 'operator-drop', settledAtIso: NOW },
    ]);
    const unknown = await run(['release-start', '--drop', 'wo-9']);
    expect([unknown.code, unknown.out]).toEqual([1, refused('not-found')]);
  });

  it('reports a pending drop when a start was called', async () => {
    const released = JSON.parse((await release(await requestFile())).out);
    await new WaitingStartStoreAdapter({ stateDir }).markStartCalled('wo-1', released.runId, NOW);
    const dropped = await run(['release-start', '--drop', 'wo-1']);
    expect(dropped.out).toBe(`${JSON.stringify({ outcome: 'dropped', pending: true })}\n`);
  });

  it('drops a record whose release time is in the future', async () => {
    const request = await requestFile();
    const future = '2099-01-01T00:00:00.000Z';
    const released = await run(
      ['release-start', '--request', request, '--tier', '1', '--notes', join(dir, 'notes.md'), '--repository-path', dir],
      { stateDir, now: () => future },
    );
    expect(JSON.parse(released.out)).toMatchObject({ outcome: 'released', releasedAtIso: future });
    const dropped = await run(['release-start', '--drop', 'wo-1']);
    expect(dropped.out).toBe(`${JSON.stringify({ outcome: 'dropped', pending: false })}\n`);
    expect(JSON.parse((await run(['waiting-starts'])).out).records).toMatchObject([
      { status: 'dropped', lastCode: 'operator-drop', releasedAtIso: future, settledAtIso: NOW },
    ]);
  });

  it('reports a store refusal with its code', async () => {
    const released = await release(await requestFile());
    expect(released.code).toBe(0);
    const again = await release(await requestFile({ proseMarkdown: 'other' }));
    expect([again.code, again.out]).toEqual([1, refused('conflict')]);
    await writeFile(join(stateDir, 'waiting-starts.json'), 'not json');
    for (const argv of [['waiting-starts'], ['release-start', '--drop', 'wo-1']]) {
      expect((await run(argv)).out).toBe(refused('store-unavailable'));
    }
  });

  it('refuses a linked input file with its own code', async () => {
    const request = await requestFile();
    const brief = join(dir, 'brief.md');
    await writeFile(brief, 'brief');
    const link = async (target: string, name: string) => {
      await symlink(target, join(dir, name));
      return join(dir, name);
    };
    await expectRefused(await release(await link(request, 'r-link')), 'file-is-link');
    await expectRefused(await release(request, await link(join(dir, 'notes.md'), 'n-link')), 'file-is-link');
    const linkedBrief = await requestFile(
      { proseMarkdown: undefined, handWrittenBriefPath: await link(brief, 'b-link') },
      'with-brief.json',
    );
    await expectRefused(await release(linkedBrief), 'file-is-link');
  });

  it('refuses a drop decided for another run and keeps the record', async () => {
    await release(await requestFile());
    const store = new WaitingStartStoreAdapter({ stateDir });
    const before = await store.list();
    if (before.outcome !== 'ok') throw new Error(before.outcome);
    const stale = before.records.map((record) => ({ ...record, runId: `run-${'0'.repeat(26)}` }));
    const spy = vi.spyOn(WaitingStartStoreAdapter.prototype, 'list').mockResolvedValueOnce({ outcome: 'ok', records: stale });
    const dropped = await run(['release-start', '--drop', 'wo-1']);
    spy.mockRestore();
    expect([dropped.code, dropped.out]).toEqual([1, refused('run-mismatch')]);
    expect(await store.list()).toEqual(before);
  });

  it('passes platformGate true for platform repository work orders and false for other repositories', async () => {
    const execute = vi.fn(async () => ({ outcome: 'ready' as const, verdict: 'ready' as const, reason: 'ready' as const }));
    const activeRuntime = {
      ...runtime,
      execution: { ...runtime.execution, admitBrief: { execute } },
    } as unknown as FleetCliRuntime;
    const runRuntime = async (repository: string) => {
      workOrderRepository = repository;
      const out: string[] = [];
      const err: string[] = [];
      const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) } as unknown as CliIo;
      const code = await conductorCommand(
        ['release-start', '--request', await requestFile(), '--tier', '2', '--notes', join(dir, 'notes.md'), '--repository-path', dir],
        io,
        activeRuntime,
        { stateDir, now: () => NOW },
      );
      expect(code).toBe(0);
    };

    await runRuntime('https://github.com/martinkrakowski/fleet-waves');
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ platformGate: true }));
    await runRuntime('https://github.com/other/project');
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ platformGate: false }));
  });

  it('refuses a brief file reached through a linked folder without printing the path', async () => {
    await mkdir(join(dir, 'real', 'sub'), { recursive: true });
    await writeFile(join(dir, 'real', 'sub', 'brief.md'), 'brief');
    await symlink(join(dir, 'real'), join(dir, 'linked'));
    for (const path of [`${dir}/linked/sub/brief.md`, `${dir}/linked/../real/sub/brief.md`]) {
      const request = await requestFile({ proseMarkdown: undefined, handWrittenBriefPath: path });
      await expectRefused(await release(request), 'file-is-link');
    }
  });

  it('refuses a relative brief path without printing it', async () => {
    const request = await requestFile({ proseMarkdown: undefined, handWrittenBriefPath: 'package.json' });
    await expectRefused(await release(request), 'brief-path-not-absolute');
  });

  it.each([['.'], ['..']])('refuses the id %s for --drop and --batch-id', async (id) => {
    const request = await requestFile();
    for (const argv of [
      ['release-start', '--drop', id],
      ['release-start', '--request', request, '--tier', '1', '--notes', join(dir, 'notes.md'), '--repository-path', dir, '--batch-id', id],
    ]) {
      const result = await run(argv);
      expect([result.code, result.out]).toEqual([2, '']);
      expect(result.err).toMatch(/^conductor release-start: usage\n/);
    }
  });

  it('refuses a request file that is not a bounded json object', async () => {
    const bad = join(dir, 'bad.json');
    for (const text of ['not json', '[]', 'null', '"x"', `{"a":"${'x'.repeat(256 * 1024)}"}`]) {
      await writeFile(bad, text);
      await expectRefused(await release(bad), 'invalid-request');
    }
    await expectRefused(await release(dir), 'invalid-request');
    await expectRefused(await release(join(dir, 'absent.json')), 'invalid-request');
  });

  it('refuses a notes file that is absent, over-long or not text', async () => {
    const request = await requestFile();
    const notes = join(dir, 'bad-notes');
    await expectRefused(await release(request, notes), 'invalid-request');
    await writeFile(notes, 'x'.repeat(64 * 1024 + 1));
    await expectRefused(await release(request, notes), 'invalid-request');
    await writeFile(notes, Buffer.from([0xff, 0xfe]));
    await expectRefused(await release(request, notes), 'invalid-request');
  });

  it('reads the hand written brief and refuses an absent or over-long one', async () => {
    const brief = join(dir, 'brief.md');
    const request = await requestFile({ proseMarkdown: undefined, handWrittenBriefPath: brief });
    await expectRefused(await release(request), 'brief-missing');
    await writeFile(brief, 'x'.repeat(64 * 1024 + 1));
    await expectRefused(await release(request), 'invalid-request');
    await writeFile(brief, 'the brief');
    expect((await release(request)).code).toBe(0);
  });

  it.each([
    [['release-start']],
    [['release-start', '--zz']],
    [['release-start', '--drop']],
    [['release-start', '--drop', 'wo-1', '--tier', '1']],
    [['release-start', '--request', 'r', '--tier', '3', '--notes', 'n', '--repository-path', '/x']],
    [['release-start', '--request', 'r', '--tier', '1', '--notes', 'n', '--repository-path', 'relative']],
    [['release-start', '--request', 'r', '--tier', '1', '--notes', 'n', '--repository-path', '/x', '--hold', 'a b']],
    [['release-start', '--request', 'r', '--tier', '1', '--notes', 'n', '--repository-path', '/x', '--batch-id', 'a,b']],
    [['release-start', '--request', 'r', '--request', 'r', '--tier', '1', '--notes', 'n', '--repository-path', '/x']],
    [['waiting-starts', '--zz']],
  ])('exits 2 on bad flags %j', async (argv) => {
    const result = await run(argv);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    const message =
      argv[0] === 'waiting-starts' ? 'conductor waiting-starts takes no arguments' : 'conductor release-start: usage';
    expect(result.err.startsWith(`${message}\n`)).toBe(true);
  });

  it('exits 2 without a state directory', async () => {
    for (const argv of [['waiting-starts'], ['release-start', '--drop', 'wo-1']]) {
      const result = await run(argv, {} as ConductorCliOptions);
      expect([result.code, result.out]).toEqual([2, '']);
      expect(result.err).toContain(`conductor ${argv[0]} needs a durable state directory`);
    }
  });
});
