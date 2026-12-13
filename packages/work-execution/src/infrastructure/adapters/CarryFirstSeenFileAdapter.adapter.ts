/**
 * CarryFirstSeenFileAdapter implements CarryFirstSeenPort with one small file
 * per pull request: `<stateDir>/carry-first-seen/<repositoryDigest>-<pullRequest>.json`
 * (memory only when no state directory is given). Reads are bounded; a symlink,
 * a non-regular file, an oversize or malformed file is `unavailable` and never
 * overwritten. Writes run under that file's own lock with an atomic rename.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type {
  CarryFirstSeenKey,
  CarryFirstSeenPort,
  CarryFirstSeenResult,
} from '../../application/ports/out/CarryFirstSeenPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { readBoundedStoreBytes, withFileLock, writeBytesAtomically } from './file-store.js';

export const CARRY_FIRST_SEEN_DIR = 'carry-first-seen';
const MAX_BYTES = 4096;
const LOCK_MAX_WAIT_MS = 5_000;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;

interface Stored {
  readonly headOid: string;
  readonly firstSeenIso: string;
}

export interface CarryFirstSeenFileAdapterOptions {
  /** Directory for file-backed persistence; in-memory only when omitted or blank. */
  readonly stateDir?: string;
  readonly readOnly?: boolean;
  /** Test seam for the file removal behind `clear`; defaults to `fs.rm`. */
  readonly remove?: (target: string) => Promise<void>;
}

function nameOf(digest: unknown, pullRequest: unknown): string | null {
  if (typeof digest !== 'string' || !HEX64.test(digest)) return null;
  if (typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest) || pullRequest < 1) return null;
  return `${digest}-${pullRequest}.json`;
}

export class CarryFirstSeenFileAdapter implements CarryFirstSeenPort {
  private readonly memory = new Map<string, Stored>();
  /**
   * Per-process guard against a stale clock after a failed `clear`: `null`
   * means the stored file is stale and must be ignored; a record is the fresh
   * clock to use when the file could not be rewritten. Dropped once a fresh
   * file is written.
   */
  private readonly overrides = new Map<string, Stored | null>();
  private readonly dir: string | null;

  constructor(private readonly options: CarryFirstSeenFileAdapterOptions = {}) {
    const { stateDir } = options;
    this.dir = stateDir === undefined || stateDir.trim().length === 0 ? null : path.join(stateDir, CARRY_FIRST_SEEN_DIR);
  }

  async observe(key: CarryFirstSeenKey, nowIso: string): Promise<CarryFirstSeenResult> {
    try {
      const digest: unknown = key?.repositoryDigest;
      const pr: unknown = key?.pullRequest;
      const head: unknown = key?.headOid;
      const name = nameOf(digest, pr);
      if (name === null || typeof head !== 'string' || !HEX40.test(head) || !isZonedIsoDateTime(nowIso)) {
        return { status: 'unavailable' };
      }
      const dir = this.dir;
      if (dir === null) {
        const held = this.memory.get(name);
        if (held !== undefined && held.headOid === head) return { status: 'ok', firstSeenIso: held.firstSeenIso };
        this.memory.set(name, { headOid: head, firstSeenIso: nowIso });
        return { status: 'ok', firstSeenIso: nowIso };
      }
      if (this.options.readOnly === true || !(await this.ensureDirectory(dir))) return { status: 'unavailable' };
      const target = path.join(dir, name);
      return await withFileLock(`${target}.lock`, async (): Promise<CarryFirstSeenResult> => {
        const override = this.overrides.get(name);
        if (override !== undefined && override !== null && override.headOid === head) {
          return { status: 'ok', firstSeenIso: override.firstSeenIso };
        }
        const loaded = await this.load(target);
        if (loaded === 'unreadable') return { status: 'unavailable' };
        // A failed clear left a file that must not be trusted: start afresh.
        const current = override === undefined ? loaded : null;
        if (current !== null && current.headOid === head) return { status: 'ok', firstSeenIso: current.firstSeenIso };
        const next: Stored = { headOid: head, firstSeenIso: nowIso };
        try {
          await writeBytesAtomically(target, Buffer.from(`${JSON.stringify(next)}\n`, 'utf8'));
          this.overrides.delete(name);
        } catch {
          this.overrides.set(name, next);
        }
        return { status: 'ok', firstSeenIso: nowIso };
      }, { timeoutMs: LOCK_MAX_WAIT_MS });
    } catch {
      return { status: 'unavailable' };
    }
  }

  async clear(key: Pick<CarryFirstSeenKey, 'repositoryDigest' | 'pullRequest'>): Promise<void> {
    const name = nameOf(key?.repositoryDigest, key?.pullRequest);
    if (name === null || this.options.readOnly === true) return;
    try {
      const dir = this.dir;
      if (dir === null) {
        this.memory.delete(name);
        return;
      }
      if (!(await this.isRealDirectory(dir))) return;
      const target = path.join(dir, name);
      const remove = this.options.remove ?? ((file: string) => fs.rm(file, { force: true }));
      await withFileLock(`${target}.lock`, async () => {
        const current = await this.load(target);
        if (current !== 'unreadable' && current !== null) await remove(target);
      }, { timeoutMs: LOCK_MAX_WAIT_MS });
      this.overrides.delete(name);
    } catch {
      // A failed clear must not leave a clock that is trusted later: this
      // process ignores the stale file and starts the next wait afresh.
      this.overrides.set(name, null);
    }
  }

  private async load(target: string): Promise<Stored | null | 'unreadable'> {
    let bounded;
    try {
      bounded = await readBoundedStoreBytes(target, MAX_BYTES);
    } catch {
      return 'unreadable';
    }
    if (bounded.status === 'missing') return null;
    if (bounded.status !== 'ok') return 'unreadable';
    try {
      const raw = JSON.parse(bounded.bytes.toString('utf8')) as Record<string, unknown>;
      const keys = Object.keys(raw);
      if (
        keys.length !== 2 || typeof raw.headOid !== 'string' || !HEX40.test(raw.headOid) ||
        typeof raw.firstSeenIso !== 'string' || !isZonedIsoDateTime(raw.firstSeenIso)
      ) {
        return 'unreadable';
      }
      return { headOid: raw.headOid, firstSeenIso: raw.firstSeenIso };
    } catch {
      return 'unreadable';
    }
  }

  private async isRealDirectory(dir: string): Promise<boolean> {
    try {
      return (await fs.lstat(dir)).isDirectory();
    } catch {
      return false;
    }
  }

  private async ensureDirectory(dir: string): Promise<boolean> {
    if (await this.isRealDirectory(dir)) return true;
    try {
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await fs.mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    return this.isRealDirectory(dir);
  }
}
