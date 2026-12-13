/**
 * The production binding of `LandReceiptHeadPort`: the premerge receipt is a
 * plain host file `receipt-<pr>` in the directory named by
 * `FLEET_LAND_RECEIPT_DIR` (one directory per repository: the name carries no
 * repository scope). The file is opened once without following links, checked
 * through the open descriptor, read within a fixed cap and scanned for the exact
 * `Head: <40 hex>` line the shell premerge uses. Receipt text is never returned.
 * Nothing is written. An optional single `Family: <family>` line names the
 * reviewer's model family; it is accepted only when the family is one the
 * installation's seats yield through `underlyingModelFamily`. Absent, repeated,
 * malformed or unknown, the family stays null and Tier 2 keeps refusing.
 */

import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

import type { LandReceiptHeadPort } from '@fleet/work-execution';

export const LAND_RECEIPT_MAX_BYTES = 65_536;
export const LAND_RECEIPT_MAX_HEAD_LINES = 8;
export const LAND_RECEIPT_KIND = 'premerge-file';
const HEAD_LINE = /^Head: *([0-9a-f]{40}) *$/;
const FAMILY_LINE = /^Family: *([a-z]+) *$/;
const FAMILY_PREFIX = 'Family:';

export type ReceiptFileRead =
  | { readonly ok: true; readonly present: false }
  | { readonly ok: true; readonly present: true; readonly digest: string; readonly heads: readonly string[]; readonly families: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/** Whether the configured directory is absolute and a real (non-link) directory. */
function checkDirectory(dir: string | undefined): string | null {
  if (dir === undefined || dir === '') return 'receipt-dir-unset';
  if (!isAbsolute(dir) || dir.includes('\0') || (dir.length > 1 && (dir.endsWith('/') || dir.endsWith(sep)))) {
    return 'receipt-dir-invalid';
  }
  try {
    const stat = lstatSync(dir);
    // No link anywhere on the path: the canonical path must equal the written one.
    return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(dir) === resolve(dir) ? null : 'receipt-dir-invalid';
  } catch {
    return 'receipt-dir-invalid';
  }
}

/** One bounded, link-refusing read of `receipt-<pr>`; reasons are fixed codes. */
export async function readReceiptFile(dir: string | undefined, pullRequest: number): Promise<ReceiptFileRead> {
  const dirReason = checkDirectory(dir);
  if (dirReason !== null) return { ok: false, reason: dirReason };
  if (!Number.isSafeInteger(pullRequest) || pullRequest < 1) return { ok: false, reason: 'receipt-unreadable' };
  const path = join(dir as string, `receipt-${pullRequest}`);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: true, present: false };
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, reason: 'receipt-not-regular' };
    return { ok: false, reason: 'receipt-io-error' };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: 'receipt-not-regular' };
    if (stat.size > LAND_RECEIPT_MAX_BYTES) return { ok: false, reason: 'receipt-too-large' };
    if (stat.size < 1) return { ok: false, reason: 'receipt-unreadable' };
    const buffer = Buffer.alloc(LAND_RECEIPT_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > LAND_RECEIPT_MAX_BYTES) return { ok: false, reason: 'receipt-too-large' };
    if (length < 1 || buffer.subarray(0, length).includes(0)) return { ok: false, reason: 'receipt-unreadable' };
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
    } catch {
      return { ok: false, reason: 'receipt-unreadable' };
    }
    const heads: string[] = [];
    const families: string[] = [];
    for (const line of text.split('\n')) {
      const match = HEAD_LINE.exec(line);
      if (match !== null) heads.push(match[1] as string);
      if (line.trimStart().startsWith(FAMILY_PREFIX)) {
        // A malformed Family line is recorded as an empty entry so the family is refused.
        families.push(FAMILY_LINE.exec(line)?.[1] ?? '');
        if (families.length > LAND_RECEIPT_MAX_HEAD_LINES) return { ok: false, reason: 'receipt-unreadable' };
      }
      if (heads.length > LAND_RECEIPT_MAX_HEAD_LINES) return { ok: false, reason: 'receipt-unreadable' };
    }
    return { ok: true, present: true, digest: createHash('sha256').update(buffer.subarray(0, length)).digest('hex'), heads, families };
  } catch {
    return { ok: false, reason: 'receipt-io-error' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface LandReceiptBindingOptions {
  /** `FLEET_LAND_RECEIPT_DIR`, read once at the CLI boundary. */
  readonly dir: string | undefined;
  /** Whether the installation names exactly one repository; anything else is unavailable. */
  readonly singleRepository: boolean;
  /** Model families the installation knows (`underlyingModelFamily` of its seats); empty accepts none. */
  readonly knownFamilies?: ReadonlySet<string>;
}

/** Exactly one well-formed `Family:` line naming a known family, else null. */
function familyOf(families: readonly string[], known: ReadonlySet<string> | undefined): string | null {
  const only = families.length === 1 ? (families[0] as string) : '';
  return only !== '' && known !== undefined && known.has(only) ? only : null;
}

export function createLandReceiptHeadPort(options: LandReceiptBindingOptions): LandReceiptHeadPort {
  return {
    read: async ({ key, headOid }) => {
      if (!options.singleRepository) return { outcome: 'unavailable', reason: 'receipt-repository-scope' };
      const file = await readReceiptFile(options.dir, key.pullRequest);
      if (!file.ok) return { outcome: 'unavailable', reason: file.reason };
      if (!file.present) {
        return { outcome: 'found', headLinePresent: false, receiptDigest: null, receiptKind: null, receiptModelFamily: null };
      }
      return {
        outcome: 'found',
        headLinePresent: file.heads.includes(headOid),
        receiptDigest: file.digest,
        receiptKind: LAND_RECEIPT_KIND,
        receiptModelFamily: familyOf(file.families, options.knownFamilies),
      };
    },
  };
}
