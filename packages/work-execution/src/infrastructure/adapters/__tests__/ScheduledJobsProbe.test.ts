import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { raiseScheduledJobItems, readScheduledJobs } from '../ScheduledJobsProbe.helper.js';

const NOW = Date.parse('2026-12-22T04:00:00.000Z');
const RUN = 'a'.repeat(32);
const UNAVAILABLE = { unavailable: true };

const LIST = {
  version: 1,
  about: 'test',
  hosts: [
    { name: 'host-a', reach: 'local', watch: { user: ['fleet-*'] } },
    { name: 'host-b', reach: 'b.example', watch: { system: ['proxy@*'] } },
  ],
  jobs: [
    { host: 'host-a', unit: 'fleet-one.timer', expected: 'on', skipText: 'skipped', skipLimitMinutes: 60 },
    { host: 'host-b', scope: 'system', unit: 'proxy@x.service', expected: 'on' },
  ],
};

const block = (id: string, active: string, sub: string, more: { load?: string; result?: string; invocation?: string } = {}): string =>
  [`Result=${more.result ?? 'success'}`, `Id=${id}`, `LoadState=${more.load ?? 'loaded'}`, `ActiveState=${active}`, `SubState=${sub}`, 'UnitFileState=enabled', `InvocationID=${more.invocation ?? ''}`].join('\n');

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });

describe('readScheduledJobs', () => {
  let dir: string;
  let calls: string[][];
  let answers: Record<string, CommandRunResult>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'scheduled-jobs-'));
    calls = [];
    answers = {
      'local show': ok(`${block('fleet-one.timer', 'active', 'waiting')}\n\n${block('fleet-one.service', 'inactive', 'dead', { invocation: RUN })}\n`),
      'local list-units': ok('fleet-one.timer loaded active waiting One\n'),
      'local journal': ok('working\ndone\n'),
      'b.example show': ok(`${block('proxy@x.service', 'active', 'running')}\n`),
      'b.example list-units': ok('proxy@x.service loaded active running Proxy\n'),
    };
    await writeFile(join(dir, 'list.json'), JSON.stringify(LIST));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const executor = (host: string): CommandExecutorPort => ({
    run: async (argv) => {
      calls.push([host, ...argv]);
      const kind = argv[0] === 'journalctl' ? 'journal' : argv.includes('show') ? 'show' : argv[0] === 'tail' ? 'tail' : 'list-units';
      return answers[`${host} ${kind}`] ?? { exitCode: 1, signal: null, stdout: '', stderr: '' };
    },
  });
  const read = (minutes = 0, listPath: string | undefined = join(dir, 'list.json'), stateDir: string | undefined = join(dir, 'state')) =>
    readScheduledJobs({ listPath, stateDir, local: executor('local'), remote: executor, nowIso: () => new Date(NOW + minutes * 60_000).toISOString() }, 10_000);

  it('reads both hosts with read-only commands and finds nothing when all is well', async () => {
    expect(await read()).toEqual({ settling: 0, jobs: 2, hostsUnread: 0, hostsNotChecked: [], findingCount: 0, findings: [] });
    expect(new Set(calls.map((argv) => argv[1]))).toEqual(new Set(['systemctl', 'journalctl']));
    expect(calls.filter((argv) => argv[1] === 'systemctl').every((argv) => argv.includes('show') || argv.includes('list-units'))).toBe(true);
    expect(calls.find((argv) => argv[0] === 'b.example')).not.toContain('--user');
    expect(calls.find((argv) => argv[1] === 'journalctl')).toContain(`_SYSTEMD_INVOCATION_ID=${RUN}`);
  });

  it('remembers between readings how long a job only skips', async () => {
    answers['local journal'] = ok('skipped because of the grant\n');
    expect(await read()).toMatchObject({ findingCount: 0 });
    expect(await read(60)).toMatchObject({ findings: ['only-skipping host-a/fleet-one.timer'] });
  });

  it('looks at the last line of a skip log', async () => {
    const log = '/var/log/one.log';
    await writeFile(join(dir, 'list.json'), JSON.stringify({ ...LIST, jobs: [{ ...LIST.jobs[0], skipLog: log }, LIST.jobs[1]] }));
    answers['local tail'] = ok('skipped\n');
    await read();
    expect(calls).toContainEqual(['local', 'tail', '-n', '1', '--', log]);
    expect(await read(60)).toMatchObject({ findings: ['only-skipping host-a/fleet-one.timer'] });
  });

  it('is unavailable without a usable list, state directory or memory', async () => {
    await read();
    expect(await readScheduledJobs({ listPath: undefined, stateDir: dir, local: executor('local'), remote: executor, nowIso: () => new Date(NOW).toISOString() }, 1000)).toEqual(UNAVAILABLE);
    expect(await readScheduledJobs({ listPath: join(dir, 'list.json'), stateDir: undefined, local: executor('local'), remote: executor, nowIso: () => new Date(NOW).toISOString() }, 1000)).toEqual(UNAVAILABLE);
    expect(await read(0, join(dir, 'missing.json'))).toEqual(UNAVAILABLE);
    expect(await read(0, 'list.json')).toEqual(UNAVAILABLE);
    await writeFile(join(dir, 'bad.json'), JSON.stringify({ ...LIST, jobs: [{ ...LIST.jobs[0], typo: 1 }] }));
    expect(await read(0, join(dir, 'bad.json'))).toEqual(UNAVAILABLE);
    await writeFile(join(dir, 'state/sentinel/scheduled-jobs.json'), '{"version":1}');
    expect(await read()).toEqual(UNAVAILABLE);
  });

  it.each([
    ['show', { exitCode: 1, signal: null, stdout: '', stderr: '' }],
    ['show', ok('')],
    ['show', ok('Id=proxy@x.service\nActiveState=active\n')],
    ['list-units', { exitCode: 255, signal: null, stdout: '', stderr: '' }],
  ] as const)('counts a host as unread when %s gives no full answer', async (kind, answer) => {
    answers[`b.example ${kind}`] = answer;
    expect(await read()).toMatchObject({ hostsUnread: 1, findingCount: 0 });
  });

  it('raises each settled finding once, tries a refused one again, and raises it anew after it came back', async () => {
    const good = answers['b.example show']!;
    const bad = ok(`${block('proxy@x.service', '', '', { load: 'not-found' })}\n`);
    const raise = async (minutes: number, answer: boolean): Promise<string[]> => {
      const raised: string[] = [];
      await raiseScheduledJobItems(join(dir, 'state'), new Date(NOW + minutes * 60_000).toISOString(), async (finding) => {
        raised.push(finding);
        return answer;
      });
      return raised;
    };
    const finding = 'listed-on-but-off host-b/proxy@x.service';
    answers['b.example show'] = bad;
    await read();
    expect(await raise(0, true)).toEqual([]);
    await read(15);
    expect(await raise(15, false)).toEqual([finding]);
    expect(await raise(15, true)).toEqual([finding]);
    await read(20);
    expect(await raise(20, true)).toEqual([]);
    answers['b.example show'] = good;
    await read(25);
    answers['b.example show'] = bad;
    await read(30);
    await read(45);
    expect(await raise(45, true)).toEqual([finding]);
    expect(await readFile(join(dir, 'state/sentinel/scheduled-jobs.json'), 'utf8')).toContain('"raised": true');
  });
});
