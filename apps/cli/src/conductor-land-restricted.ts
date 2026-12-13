/**
 * The production binding of the restricted-path reader of `conductor land
 * adopt`: an operator file named by `FLEET_LAND_RESTRICTED_PATHS_FILE`, one
 * literal path root per line (`#` lines and blank lines ignored). The file is
 * opened once without following links, checked through the open descriptor,
 * read within a fixed cap and read again on every call. Any failure rejects
 * with a fixed code, so the use case refuses; the reader never answers an
 * empty list. List content is never returned in an error, result or log.
 */

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export const RESTRICTED_MAX_BYTES = 262_144;
export const RESTRICTED_MAX_ENTRIES = 1024;
export const RESTRICTED_MAX_ENTRY_CHARS = 512;

export type RestrictedPathsRead =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly reason: string };

const fail = (reason: string): RestrictedPathsRead => ({ ok: false, reason });

/** One entry as a normalised literal root, or null when unusable (same rule as the domain matcher, stricter on spelling). */
function normaliseEntry(entry: string): string | null {
  if (entry.length === 0 || entry.length > RESTRICTED_MAX_ENTRY_CHARS) return null;
  // No whitespace anywhere, no C0/C1 controls, no line or paragraph separator, no backslash, no glob character.
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/.test(entry) || entry.startsWith('/') || /[*?[]/.test(entry)) return null;
  const parts = entry.split('/').filter((part) => part !== '');
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) return null;
  return parts.join('/');
}

function parseList(text: string): RestrictedPathsRead {
  if (text.startsWith('\uFEFF')) return fail('restricted-entry-invalid');
  const lines = text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  if (lines.length > RESTRICTED_MAX_ENTRIES) return fail('restricted-too-many');
  const roots = new Set<string>();
  for (const line of lines) {
    const root = normaliseEntry(line);
    if (root === null) return fail('restricted-entry-invalid');
    roots.add(root);
  }
  return roots.size === 0 ? fail('restricted-empty') : { ok: true, paths: Object.freeze([...roots]) };
}

/** One bounded, link-refusing read of the file; every failure is a fixed code. */
export async function readRestrictedPathsFile(file: string | undefined): Promise<RestrictedPathsRead> {
  if (file === undefined || file === '') return fail('restricted-file-unset');
  if (!isAbsolute(file) || file.includes('\0') || file.endsWith('/')) return fail('restricted-file-invalid');
  try {
    // No link on any path component: the canonical path must equal the written one.
    if (realpathSync(file) !== resolve(file)) return fail('restricted-not-regular');
  } catch (error) {
    // A link loop (or too many links) on the path is a link, not an I/O fault.
    const code = typeof error === 'object' && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
    return fail(code === 'ELOOP' || code === 'EMLINK' ? 'restricted-not-regular' : 'restricted-io-error');
  }
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return fail(code === 'ELOOP' || code === 'EMLINK' ? 'restricted-not-regular' : 'restricted-io-error');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return fail('restricted-not-regular');
    if (stat.size > RESTRICTED_MAX_BYTES) return fail('restricted-too-large');
    if (stat.size < 1) return fail('restricted-unreadable');
    const buffer = Buffer.alloc(RESTRICTED_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > RESTRICTED_MAX_BYTES) return fail('restricted-too-large');
    if (length < 1 || buffer.subarray(0, length).includes(0)) return fail('restricted-unreadable');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
    } catch {
      return fail('restricted-unreadable');
    }
    return parseList(text);
  } catch {
    return fail('restricted-io-error');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface LandRestrictedBindingOptions {
  /** `FLEET_LAND_RESTRICTED_PATHS_FILE`, read once at the CLI boundary. */
  readonly file: string | undefined;
  /** Whether the installation names exactly one repository; the file carries no repository scope. */
  readonly singleRepository: boolean;
}

/** The use-case reader: resolves the list or rejects with an Error whose message is a fixed code. */
export function createLandRestrictedPathsReader(options: LandRestrictedBindingOptions): () => Promise<readonly string[]> {
  return async () => {
    if (!options.singleRepository) throw new Error('restricted-repository-scope');
    const read = await readRestrictedPathsFile(options.file);
    if (!read.ok) throw new Error(read.reason);
    return read.paths;
  };
}
