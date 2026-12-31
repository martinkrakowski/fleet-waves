/**
 * BriefAdmissionStoreAdapter keeps one admission record per (digest, base) in `<stateDir>/brief-admissions.json`, a
 * JSON array. The file is read through the bounded, no-follow store reader; a missing file is an empty store and
 * anything that cannot be read in full is `unreadable`, never an empty list. Writes happen under a file lock and
 * replace the file atomically. With no state directory the records live in memory for the life of the process.
 */

import { join } from 'node:path';
import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type {
  BriefAdmissionFindResult,
  BriefAdmissionListResult,
  BriefAdmissionSaveResult,
  BriefAdmissionStorePort,
} from '../../application/ports/out/BriefAdmissionStorePort.out-port.js';
import { buildAdmissionRecord } from '../../domain/brief-admission.js';
import type { BriefAdmissionRecord } from '../../domain/brief-admission.js';
import { readBoundedStoreBytes, withFileLock, writeBytesAtomically } from './file-store.js';

export interface BriefAdmissionStoreAdapterOptions {
  readonly stateDir?: string;
}

const STORE_FILE = 'brief-admissions.json';
const MAX_STORE_BYTES = 1024 * 1024;
const MAX_RECORDS = 4096;

const RECORD = createCodec(
  'brief-admission-record',
  {
    kind: 'object',
    exact: true,
    fields: {
      digest: { kind: 'string', maxLength: 64 },
      base: { kind: 'string', maxLength: 64 },
      verdict: { kind: 'string', maxLength: 32 },
      reason: { kind: 'string', maxLength: 32 },
    },
  },
  { isProxy: types.isProxy },
);

type Records = Map<string, BriefAdmissionRecord>;

function keyOf(digest: string, base: string): string {
  return `${digest}:${base}`;
}

function decodeRecord(raw: unknown): BriefAdmissionRecord | null {
  const decoded = RECORD.decode(raw);
  if (!decoded.ok) {
    return null;
  }
  const built = buildAdmissionRecord({ ...decoded.value }, types.isProxy);
  return built.ok ? built.record : null;
}

/** Null for bytes that are not an array of distinct, valid records. */
function parseRecords(bytes: Buffer): Records | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_RECORDS) {
    return null;
  }
  const records: Records = new Map();
  for (const item of parsed) {
    const record = decodeRecord(item);
    if (record === null || records.has(keyOf(record.digest, record.base))) {
      return null;
    }
    records.set(keyOf(record.digest, record.base), record);
  }
  return records;
}

/** The first decision stays, except that a held `ready` gives way to `unknown` and to `done-evidence`. */
function keepsHeld(held: BriefAdmissionRecord, next: BriefAdmissionRecord): boolean {
  if (held.verdict === 'ready' && next.verdict === 'unknown') {
    return false;
  }
  return next.verdict === 'unknown'
    || (held.verdict !== 'unknown' && !(held.verdict === 'ready' && next.verdict === 'done-evidence'));
}

/** The record the key holds after `next`, and whether the map changed. */
function merge(records: Records, next: BriefAdmissionRecord): BriefAdmissionSaveResult & { readonly changed: boolean } {
  const key = keyOf(next.digest, next.base);
  const held = records.get(key);
  if (held !== undefined && keepsHeld(held, next)) {
    return { status: 'stored', record: held, changed: false };
  }
  if (held === undefined && records.size >= MAX_RECORDS) {
    return { status: 'full', changed: false };
  }
  records.set(key, next);
  return { status: 'stored', record: next, changed: true };
}

function withoutFlag(result: BriefAdmissionSaveResult & { readonly changed: boolean }): BriefAdmissionSaveResult {
  return result.status === 'stored' ? { status: 'stored', record: result.record } : { status: 'full' };
}

export class BriefAdmissionStoreAdapter implements BriefAdmissionStorePort {
  private readonly target: string | null;
  private readonly memory: Records = new Map();

  public constructor(options: BriefAdmissionStoreAdapterOptions = {}) {
    const { stateDir } = options;
    this.target = stateDir === undefined || stateDir.trim() === '' ? null : join(stateDir, STORE_FILE);
  }

  public async find(digest: string, base: string): Promise<BriefAdmissionFindResult> {
    const records = await this.read();
    if (records === null) {
      return { status: 'unreadable' };
    }
    const record = records.get(keyOf(digest, base));
    return record === undefined ? { status: 'missing' } : { status: 'found', record };
  }

  public async list(): Promise<BriefAdmissionListResult> {
    const records = await this.read();
    return records === null ? { status: 'unreadable' } : { status: 'listed', records: [...records.values()] };
  }

  public async save(record: BriefAdmissionRecord): Promise<BriefAdmissionSaveResult> {
    try {
      const next = decodeRecord(record);
      if (next === null) {
        return { status: 'unwritable' };
      }
      const target = this.target;
      if (target === null) {
        return withoutFlag(merge(this.memory, next));
      }
      return await withFileLock(`${target}.lock`, () => this.saveLocked(target, next));
    } catch {
      return { status: 'unwritable' };
    }
  }

  private async saveLocked(target: string, next: BriefAdmissionRecord): Promise<BriefAdmissionSaveResult> {
    const records = await this.read();
    if (records === null) {
      return { status: 'unreadable' };
    }
    const merged = merge(records, next);
    if (!merged.changed) {
      return withoutFlag(merged);
    }
    const bytes = Buffer.from(JSON.stringify([...records.values()]), 'utf8');
    if (bytes.length > MAX_STORE_BYTES) {
      return { status: 'full' };
    }
    await writeBytesAtomically(target, bytes);
    return withoutFlag(merged);
  }

  private async read(): Promise<Records | null> {
    if (this.target === null) {
      return this.memory;
    }
    try {
      const read = await readBoundedStoreBytes(this.target, MAX_STORE_BYTES);
      if (read.status === 'missing') {
        return new Map();
      }
      return read.status === 'ok' ? parseRecords(read.bytes) : null;
    } catch {
      return null;
    }
  }
}
