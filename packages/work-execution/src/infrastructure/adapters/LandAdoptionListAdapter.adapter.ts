/**
 * LandAdoptionListAdapter implements LandAdoptionListPort over the store the
 * LandAdoptionFileRepositoryAdapter writes (`<stateDir>/land-adoptions/`). It
 * only reads: no lock, no mkdir, no quarantine, no write. A store directory
 * that is a symlink or not a directory, more than the cap of matching files,
 * a matching file that is a link, oversize, unreadable or of an unknown
 * version, or a record that does not match its own file name makes the list
 * `unavailable`: it is never truncated or filtered down to what reads cleanly.
 * Files of other repositories (another digest prefix) and lock files are not
 * this repository's records and are ignored. Memory only, or no directory yet,
 * lists as no records.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type {
  LandAdoptionListPort,
  LandAdoptionListResult,
} from '../../application/ports/out/LandAdoptionListPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { readLandAdoption, type LandAdoptionRecord } from '../../domain/land-adoption.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { readBoundedStoreBytes } from './file-store.js';
import {
  LAND_ADOPTION_DIR,
  LAND_ADOPTION_MAX_BYTES,
  landAdoptionFileName,
  type LandAdoptionIsProxy,
} from './LandAdoptionFileRepositoryAdapter.adapter.js';

export const LAND_ADOPTION_LIST_MAX_RECORDS = 4096;

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const REQUEST_KEYS = ['repositoryDigest', 'deadlineIso'];

export interface LandAdoptionListAdapterOptions {
  /** Directory the file repository writes under; no directory means no records. */
  readonly stateDir?: string;
  /** Required, never defaulted: infrastructure callers pass `types.isProxy`. */
  readonly isProxy: LandAdoptionIsProxy;
  readonly nowIso?: () => string;
}

function unavailable(reason: Extract<LandAdoptionListResult, { outcome: 'unavailable' }>['reason']): LandAdoptionListResult {
  return { outcome: 'unavailable', reason };
}

export class LandAdoptionListAdapter implements LandAdoptionListPort {
  private readonly dir: string | null;
  private readonly now: () => string;

  constructor(private readonly options: LandAdoptionListAdapterOptions) {
    const { stateDir } = options;
    this.dir = stateDir === undefined || stateDir.trim().length === 0 ? null : path.join(stateDir, LAND_ADOPTION_DIR);
    this.now = options.nowIso ?? ((): string => new Date().toISOString());
  }

  async list(request: { readonly repositoryDigest: string; readonly deadlineIso?: string }): Promise<LandAdoptionListResult> {
    try {
      return await this.listUnchecked(request);
    } catch {
      return unavailable('store-unreadable');
    }
  }

  private async listUnchecked(raw: unknown): Promise<LandAdoptionListResult> {
    const snapshot = this.options.isProxy(raw) ? null : snapshotPlainDataRecord(raw);
    if (snapshot === null || Object.keys(snapshot).some((key) => !REQUEST_KEYS.includes(key))) return unavailable('invalid-request');
    const { repositoryDigest, deadlineIso } = snapshot;
    if (typeof repositoryDigest !== 'string' || !HEX_DIGEST.test(repositoryDigest)) return unavailable('invalid-request');
    if (deadlineIso !== undefined && !isZonedIsoDateTime(deadlineIso)) return unavailable('invalid-request');
    const deadlineMs = typeof deadlineIso === 'string' ? Date.parse(deadlineIso) : null;
    const reached = (): boolean => deadlineMs !== null && Date.parse(this.now()) >= deadlineMs;
    if (reached()) return unavailable('deadline-exceeded');
    const dir = this.dir;
    if (dir === null) return { outcome: 'found', records: [] };

    let state;
    try {
      state = await fs.lstat(dir);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { outcome: 'found', records: [] } : unavailable('store-unreadable');
    }
    if (!state.isDirectory()) return unavailable('store-unreadable');

    const prefix = `${repositoryDigest}-`;
    // Stream the directory and stop as soon as the cap is passed: a huge store is never read in full.
    const names: string[] = [];
    const handle = await fs.opendir(dir);
    try {
      for await (const entry of handle) {
        if (!entry.name.startsWith(prefix) || entry.name.endsWith('.lock')) continue;
        names.push(entry.name);
        if (names.length > LAND_ADOPTION_LIST_MAX_RECORDS) return unavailable('too-many-records');
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    names.sort((a, b) => a.localeCompare(b));
    const records: LandAdoptionRecord[] = [];
    for (const name of names) {
      if (reached()) return unavailable('deadline-exceeded');
      const record = await this.readOne(dir, name);
      if (record === null) return unavailable('record-unreadable');
      records.push(record);
    }
    return { outcome: 'found', records };
  }

  private async readOne(dir: string, name: string): Promise<LandAdoptionRecord | null> {
    let bounded;
    try {
      bounded = await readBoundedStoreBytes(path.join(dir, name), LAND_ADOPTION_MAX_BYTES);
    } catch {
      return null;
    }
    if (bounded.status !== 'ok') return null;
    let raw: unknown;
    try {
      raw = JSON.parse(bounded.bytes.toString('utf8'));
    } catch {
      return null;
    }
    const read = readLandAdoption(raw, this.options.isProxy);
    return read.ok && landAdoptionFileName(read.record) === name ? read.record : null;
  }
}
