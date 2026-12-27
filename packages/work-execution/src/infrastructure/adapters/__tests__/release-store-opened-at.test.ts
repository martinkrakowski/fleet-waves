/**
 * The open peek carries the intent's own start time as `openedAtIso`, filled
 * from the intent file's `createdAtIso` only when that is a valid zoned ISO
 * instant, and absent otherwise. Nothing reads it yet.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ReleaseStoreAdapter } from '../ReleaseStoreAdapter.adapter.js';

const SHA = 'a'.repeat(40);
const OP_ID = 'a'.repeat(32);
const T0 = '2026-11-10T10:00:00.000Z';

let root = '';
let store: ReleaseStoreAdapter;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'opened-at-'));
  store = new ReleaseStoreAdapter();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes an intent file directly, as `peekAnyOpenOperation` would find it. */
const writeIntent = async (content: string): Promise<void> => {
  await mkdir(join(root, '.release-ops'), { recursive: true });
  await writeFile(join(root, '.release-ops', `rollback-${SHA}.intent`), content);
};

/** A well-formed intent body with the given `createdAtIso` plus any extra raw members. */
const intentBody = (createdAtIso: unknown, extraMembers = ''): string =>
  `{"version":1,"opId":"${OP_ID}","action":"rollback","sha":"${SHA}",` +
  `"createdAtIso":${typeof createdAtIso === 'string' ? `"${createdAtIso}"` : JSON.stringify(createdAtIso)},` +
  `"repointed":false${extraMembers}}`;

describe('the open peek start time', () => {
  it('fills the open peek with the intent time only when it is valid', async () => {
    await writeIntent(intentBody(T0));
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({
      outcome: 'open',
      opId: OP_ID,
      sha: SHA,
      repointed: false,
      openedAtIso: T0,
    });

    // A valid non-Z offset is kept exactly as the intent recorded it.
    await rm(join(root, '.release-ops'), { recursive: true, force: true });
    await writeIntent(intentBody('2026-11-10T12:00:00.000+02:00'));
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({
      outcome: 'open',
      opId: OP_ID,
      sha: SHA,
      repointed: false,
      openedAtIso: '2026-11-10T12:00:00.000+02:00',
    });

    // An impossible calendar date is a valid shape but not a real instant.
    await rm(join(root, '.release-ops'), { recursive: true, force: true });
    await writeIntent(intentBody('2027-02-30T10:00:00.000Z'));
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({
      outcome: 'open',
      opId: OP_ID,
      sha: SHA,
      repointed: false,
      openedAtIso: undefined,
    });

    for (const bad of ['2026-11-10T10:00:00', 'not-a-time', 123, null]) {
      await rm(join(root, '.release-ops'), { recursive: true, force: true });
      await writeIntent(intentBody(bad));
      expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({
        outcome: 'open',
        opId: OP_ID,
        sha: SHA,
        repointed: false,
        openedAtIso: undefined,
      });
    }

    // A missing member only leaves the time absent, never unreadable.
    await rm(join(root, '.release-ops'), { recursive: true, force: true });
    await writeIntent(`{"version":1,"opId":"${OP_ID}","action":"rollback","sha":"${SHA}","repointed":false}`);
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({
      outcome: 'open',
      opId: OP_ID,
      sha: SHA,
      repointed: false,
      openedAtIso: undefined,
    });
  });

  it('refuses an intent over the small-file bound before it is parsed', async () => {
    await writeIntent(intentBody(T0, `,"filler":"${'x'.repeat(8192)}"`));
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({ outcome: 'unreadable' });
  });

  it('an intent that does not parse, or misses or mistypes a required field, is unreadable', async () => {
    await writeIntent('not json');
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({ outcome: 'unreadable' });
    await writeIntent('null');
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({ outcome: 'unreadable' });
    await writeIntent('{"version":1}');
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({ outcome: 'unreadable' });
    await writeIntent(intentBody(T0).replace(`"${OP_ID}"`, '123'));
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({ outcome: 'unreadable' });
  });

  it('keeps the existing parser tolerance for unknown members and reserved names', async () => {
    const reserved = `,"extra":1,"__proto__":{"polluted":true},"constructor":1,"prototype":2`;
    await writeIntent(intentBody(T0, reserved));
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({
      outcome: 'open',
      opId: OP_ID,
      sha: SHA,
      repointed: false,
      openedAtIso: T0,
    });
  });

  it('an intent that is itself an array is unreadable', async () => {
    await writeIntent('[1,2]');
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({ outcome: 'unreadable' });
  });

  it('refuses an intent with an unsupported version or action', async () => {
    const base = intentBody(T0);
    const bodies = [
      base.replace('"version":1', '"version":2'),
      base.replace('"version":1', '"version":"1"'),
      base.replace('"action":"rollback"', '"action":"prune"'),
      base.replace('"action":"rollback"', '"action":"install"'),
      base.replace('"version":1,', ''),
      base.replace(',"action":"rollback"', ''),
    ];
    for (const body of bodies) {
      await writeIntent(body);
      expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({ outcome: 'unreadable' });
    }
  });

  it('a begun intent peeks with the time it was begun with', async () => {
    const begun = await store.beginOperation({ root, action: 'rollback', sha: SHA, opId: OP_ID, nowIso: T0 });
    expect(begun).toEqual({ outcome: 'started', opId: OP_ID });
    expect(await store.peekAnyOpenOperation({ root, action: 'rollback' })).toEqual({
      outcome: 'open',
      opId: OP_ID,
      sha: SHA,
      repointed: false,
      openedAtIso: T0,
    });
  });
});
