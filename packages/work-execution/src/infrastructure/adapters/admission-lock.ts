/**
 * Admission serializer (B3): one admission at a time per state directory, so
 * three or four starts can run in parallel without racing the check, reserve
 * and re-check sequence of `LaneRunAdmissionAdapter`.
 *
 * Without it, two starts that both pass the cap check each write a
 * reservation and each then sees the other's: both release and both answer
 * `no-capacity`, so parallel starts starve one another (or, when the re-check
 * is skipped by a crash between the steps, the cap is exceeded). The only
 * lock today is `reservations.json.lock`, which makes each single write
 * atomic but not the whole sequence.
 *
 * Two layers: an in-process FIFO (concurrent callers of one process queue
 * without polling the file) and a cross-process file lock
 * (`<stateDir>/admission.lock`, taken with the same `withFileLock` the stores
 * use, so a holder's pid shows in the timeout error). The lock is distinct
 * from `reservations.json.lock`; the reserve takes that one inside this one,
 * never the reverse, so the pair cannot deadlock.
 *
 * Fail closed and never throw on contention: when the file lock is not
 * acquired within `timeoutMs` the call answers `busy`, which admission maps
 * to `no-capacity` (a wait, never a park). Any other error from `run`, or
 * from the lock itself, propagates unchanged.
 */

import * as path from 'node:path';

import { FileLockTimeoutError, withFileLock } from './file-store.js';

export type AdmissionSerialized<T> =
  | { readonly outcome: 'ran'; readonly value: T }
  | { readonly outcome: 'busy' };

/** Runs `run` exclusively; `busy` when the cross-process lock could not be taken in time. */
export type AdmissionSerializer = <T>(run: () => Promise<T>) => Promise<AdmissionSerialized<T>>;

export interface AdmissionSerializerOptions {
  /** The conductor state directory. Absent: in-process exclusion only (in-memory stores). */
  readonly stateDir?: string;
  /** Longest wait for the cross-process lock, in ms. Defaults to 10 minutes: a store read under the lock can take minutes. */
  readonly timeoutMs?: number;
}

export const ADMISSION_LOCK_FILE = 'admission.lock';
export const DEFAULT_ADMISSION_LOCK_TIMEOUT_MS = 600_000;

export function createAdmissionSerializer(options: AdmissionSerializerOptions = {}): AdmissionSerializer {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ADMISSION_LOCK_TIMEOUT_MS;
  const lockPath =
    options.stateDir === undefined ? undefined : path.join(options.stateDir, ADMISSION_LOCK_FILE);
  // The tail of the in-process queue. It only ever resolves (never rejects), so a failed
  // holder does not poison the callers behind it.
  let tail: Promise<void> = Promise.resolve();
  return async <T>(run: () => Promise<T>): Promise<AdmissionSerialized<T>> => {
    const previous = tail;
    let release: () => void = () => undefined;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      if (lockPath === undefined) {
        return { outcome: 'ran', value: await run() };
      }
      // Only a timeout while ACQUIRING admission.lock is contention. A FileLockTimeoutError thrown by the work itself
      // (it takes the reservations lock and others) is a store error and must propagate, not read as "busy".
      let entered = false;
      try {
        return await withFileLock(
          lockPath,
          async (): Promise<AdmissionSerialized<T>> => {
            entered = true;
            return { outcome: 'ran', value: await run() };
          },
          { timeoutMs },
        );
      } catch (error) {
        if (!entered && error instanceof FileLockTimeoutError && error.lockPath === lockPath) {
          return { outcome: 'busy' };
        }
        throw error;
      }
    } finally {
      release();
    }
  };
}
