/**
 * B3: the admission serializer. In-process FIFO exclusion, cross-process exclusion through the
 * state directory's `admission.lock` (two serializers on one directory stand in for two
 * processes), `busy` on a lock timeout, and failure isolation. Real temp directory, no subprocess.
 */

import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ADMISSION_LOCK_FILE, createAdmissionSerializer } from '../admission-lock.js';
import { FileLockTimeoutError } from '../file-store.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('createAdmissionSerializer (B3)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'admission-lock-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function trackExclusion(serializers: readonly ReturnType<typeof createAdmissionSerializer>[], perSerializer: number) {
    let running = 0;
    let maxRunning = 0;
    const order: number[] = [];
    let next = 0;
    const jobs = serializers.flatMap((serialize) =>
      Array.from({ length: perSerializer }, () =>
        serialize(async () => {
          const id = (next += 1);
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          await sleep(10);
          order.push(id);
          running -= 1;
          return id;
        }),
      ),
    );
    const results = await Promise.all(jobs);
    return { maxRunning, order, results };
  }

  it('one process: concurrent callers never overlap and run in arrival order', async () => {
    const serialize = createAdmissionSerializer({ stateDir: dir });
    const { maxRunning, order, results } = await trackExclusion([serialize], 5);
    expect(maxRunning).toBe(1);
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(results.every((result) => result.outcome === 'ran')).toBe(true);
  });

  it('two serializers on one state directory (two processes) never overlap', async () => {
    const { maxRunning, results } = await trackExclusion(
      [createAdmissionSerializer({ stateDir: dir }), createAdmissionSerializer({ stateDir: dir })],
      4,
    );
    expect(maxRunning).toBe(1);
    expect(results).toHaveLength(8);
    expect(results.every((result) => result.outcome === 'ran')).toBe(true);
  });

  it('serializers on different state directories do not exclude each other', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'admission-lock-other-'));
    try {
      // Each work waits for the other to be inside: with a shared lock neither could ever end.
      let inside = 0;
      let bothInside: () => void = () => undefined;
      const both = new Promise<void>((resolve) => { bothInside = resolve; });
      const work = async () => {
        inside += 1;
        if (inside === 2) bothInside();
        await both;
        return inside;
      };
      const results = await Promise.all(
        [dir, other].map((stateDir) => createAdmissionSerializer({ stateDir })(work)),
      );
      expect(results).toEqual([{ outcome: 'ran', value: 2 }, { outcome: 'ran', value: 2 }]);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it('without a state directory it still excludes within the process', async () => {
    const { maxRunning } = await trackExclusion([createAdmissionSerializer()], 4);
    expect(maxRunning).toBe(1);
  });

  it('answers busy, without running the work, when another process holds the lock past the timeout', async () => {
    const holder = createAdmissionSerializer({ stateDir: dir });
    const waiter = createAdmissionSerializer({ stateDir: dir, timeoutMs: 150 });
    let waiterRan = false;
    let release: () => void = () => undefined;
    let held: Promise<unknown> = Promise.resolve();
    await new Promise<void>((entered) => {
      held = holder(() => new Promise<void>((resolve) => { release = resolve; entered(); }));
    });
    const result = await waiter(async () => {
      waiterRan = true;
      return 1;
    });
    expect(result).toEqual({ outcome: 'busy' });
    expect(waiterRan).toBe(false);
    release();
    await held;
  });

  it('an error in the work propagates, releases the lock and does not poison the next caller', async () => {
    const serialize = createAdmissionSerializer({ stateDir: dir });
    await expect(serialize(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await serialize(async () => 7)).toEqual({ outcome: 'ran', value: 7 });
    expect(await readdir(dir)).not.toContain(ADMISSION_LOCK_FILE);
  });

  it('a lock timeout raised by the work itself (another store lock) propagates and is not read as busy', async () => {
    const serialize = createAdmissionSerializer({ stateDir: dir });
    await expect(
      serialize(async () => {
        throw new FileLockTimeoutError(path.join(dir, 'reservations.json.lock'), 123, 10_000);
      }),
    ).rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(await serialize(async () => 1)).toEqual({ outcome: 'ran', value: 1 });
  });

  it('uses a lock file distinct from the reservations lock', () => {
    expect(ADMISSION_LOCK_FILE).toBe('admission.lock');
    expect(ADMISSION_LOCK_FILE).not.toBe('reservations.json.lock');
  });
});
