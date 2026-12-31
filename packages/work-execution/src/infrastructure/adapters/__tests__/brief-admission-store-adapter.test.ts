import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BriefAdmissionRecord } from '../../../domain/brief-admission.js';
import { BriefAdmissionStoreAdapter } from '../BriefAdmissionStoreAdapter.adapter.js';

const BASE = 'a'.repeat(40);
const digestOf = (n: number): string => n.toString(16).padStart(64, '0');
const ready: BriefAdmissionRecord = { digest: digestOf(1), base: BASE, verdict: 'ready', reason: 'admitted' };
const unsure: BriefAdmissionRecord = { ...ready, verdict: 'unknown', reason: 'check-unknown' };
const stale: BriefAdmissionRecord = { ...ready, verdict: 'stale-facts', reason: 'check-stale' };

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'admission-'));
  file = join(dir, 'brief-admissions.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const open = () => new BriefAdmissionStoreAdapter({ stateDir: dir });

describe('BriefAdmissionStoreAdapter', () => {
  it('a missing file is an empty store and reading creates nothing', async () => {
    expect(await open().list()).toEqual({ status: 'listed', records: [] });
    expect(await open().find(ready.digest, BASE)).toEqual({ status: 'missing' });
    expect(await readdir(dir)).toEqual([]);
  });

  it('a saved record is read back by a second instance', async () => {
    await open().save(ready);
    expect(await open().find(ready.digest, BASE)).toEqual({ status: 'found', record: ready });
  });

  it('a second save of the same key keeps one record and the first verdict', async () => {
    await open().save(ready);
    expect(await open().save(stale)).toEqual({ status: 'stored', record: ready });
    expect(await open().list()).toEqual({ status: 'listed', records: [ready] });
  });

  it('a held ready gives way to unknown and to done-evidence, and done-evidence stays', async () => {
    const done: BriefAdmissionRecord = { ...ready, verdict: 'done-evidence', reason: 'check-done' };
    await open().save(ready);
    expect(await open().save(unsure)).toEqual({ status: 'stored', record: unsure });
    expect(await open().list()).toEqual({ status: 'listed', records: [unsure] });
    expect(await open().save(done)).toEqual({ status: 'stored', record: done });
    for (const later of [ready, stale, unsure]) {
      expect(await open().save(later)).toEqual({ status: 'stored', record: done });
    }
    expect(await open().list()).toEqual({ status: 'listed', records: [done] });
  });

  it('a held unknown is replaced by another verdict', async () => {
    await open().save(unsure);
    expect(await open().save(stale)).toEqual({ status: 'stored', record: stale });
    expect(await open().list()).toEqual({ status: 'listed', records: [stale] });
  });

  it('a record that cannot be read is unwritable and writes nothing', async () => {
    const throwing = Object.defineProperty({ ...ready }, 'digest', {
      enumerable: true,
      get: () => {
        throw new Error('read');
      },
    });
    for (const bad of [null, throwing]) {
      expect(await open().save(bad as BriefAdmissionRecord)).toEqual({ status: 'unwritable' });
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it('two writers at once keep both records', async () => {
    await Promise.all([open().save(ready), open().save({ ...ready, digest: digestOf(2) })]);
    const listed = await open().list();
    expect(listed.status === 'listed' && listed.records.map((record) => record.digest).sort())
      .toEqual([digestOf(1), digestOf(2)]);
  });

  it('a symlink store file returns unknown', async () => {
    const outside = join(dir, 'outside.json');
    await writeFile(outside, JSON.stringify([ready]));
    await symlink(outside, file);
    expect(await open().find(ready.digest, BASE)).toEqual({ status: 'unreadable' });
    expect(await open().save({ ...ready, digest: digestOf(2) })).toEqual({ status: 'unreadable' });
    expect(await readFile(outside, 'utf8')).toBe(JSON.stringify([ready]));
  });

  const record = JSON.stringify(ready);
  it.each<[string, string]>([
    ['text that does not parse', '[{'],
    ['a null root', 'null'],
    ['an array-like root', '{"length": 1}'],
    ['a null record', '[null]'],
    ['a missing field', `[${JSON.stringify({ digest: ready.digest, base: BASE, verdict: 'ready' })}]`],
    ['a wrong type', `[${record.replace('"ready"', '1')}]`],
    ['an unknown key', `[${record.replace('{', '{"extra":1,')}]`],
    ['__proto__', `[${record.replace('{', '{"__proto__":1,')}]`],
    ['constructor', `[${record.replace('{', '{"constructor":1,')}]`],
    ['prototype', `[${record.replace('{', '{"prototype":1,')}]`],
    ['a verdict and reason that do not pair', `[${record.replace('admitted', 'check-stale')}]`],
    ['a short digest', `[${record.replace(ready.digest, 'ab')}]`],
    ['a repeated key', `[${record},${record}]`],
    ['a file over one mebibyte', `[${record}]${' '.repeat(1024 * 1024)}`],
  ])('%s is unreadable, not empty', async (_name, content) => {
    await writeFile(file, content);
    expect(await open().list()).toEqual({ status: 'unreadable' });
    expect(await open().save({ ...ready, digest: digestOf(2) })).toEqual({ status: 'unreadable' });
    expect(await readFile(file, 'utf8')).toBe(content);
  });

  it('a directory at the store path is unreadable', async () => {
    await mkdir(file);
    expect(await open().list()).toEqual({ status: 'unreadable' });
  });

  it('holds 4096 records and refuses one more without changing the file', async () => {
    const full = Array.from({ length: 4096 }, (_, n) => ({ ...stale, digest: digestOf(n) }));
    await writeFile(file, JSON.stringify(full));
    expect(await open().save({ ...stale, digest: digestOf(5000) })).toEqual({ status: 'full' });
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify(full));
    expect(await open().save(full[0] as BriefAdmissionRecord)).toEqual({ status: 'stored', record: full[0] });
    expect((await stat(file)).size).toBeLessThan(1024 * 1024);
  });

  it('without a state directory records live in the instance only', async () => {
    const memory = new BriefAdmissionStoreAdapter();
    await memory.save(ready);
    expect(await memory.find(ready.digest, BASE)).toEqual({ status: 'found', record: ready });
    expect(await new BriefAdmissionStoreAdapter().find(ready.digest, BASE)).toEqual({ status: 'missing' });
  });
});
