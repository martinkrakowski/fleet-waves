/**
 * Publishes the status event log and the snapshot index as one pair. Two
 * files cannot be replaced in one step, so a marker file beside the index
 * names both staged files and their bytes: it is written before the first
 * replacement and removed after the second. While it exists the pair on disk
 * may be mixed. Both paths are in one directory.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as path from 'node:path';

import { readExactPlainRecord } from '../../domain/plain-record-reads.js';
import { readBoundedStoreBytes, writeJsonAtomically } from './file-store.js';
import { fsyncDirectory } from './journal-segments/jsonl-segment.js';

export interface StatusPairPaths {
  readonly eventsPath: string;
  readonly indexPath: string;
}

/** The size and sha256 of the bytes a staged file holds. */
export interface StagedFileIdentity {
  readonly size: number;
  readonly digest: string;
}

/** The caller's staged, synced event log and the text of the new index. */
export interface StatusPairCandidate {
  readonly eventsTemp: string;
  readonly eventsIdentity: StagedFileIdentity;
  readonly indexText: string;
}

export type StatusPublishResult =
  | { readonly ok: true; readonly markerRemoved: boolean }
  | { readonly ok: false; readonly reason: 'write-failed' };

export type StatusSettleResult = 'none' | 'completed' | 'blocked';

interface Publication {
  readonly version: 2;
  readonly generation: number;
  readonly eventsTemp: string;
  readonly indexTemp: string;
  readonly events: StagedFileIdentity;
  readonly index: StagedFileIdentity;
}

const PUBLICATION_SUFFIX = '.publish.json';
const PRIOR_SUFFIX = '.prior';
const MARKER_MAX_BYTES = 64 * 1024;
const MARKER_KEYS = ['version', 'generation', 'eventsTemp', 'indexTemp', 'events', 'index'];
const IDENTITY_KEYS = ['size', 'digest'];
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** What follows `<target name>.` in a staged file's name. */
const STAGED_REMAINDER = /^\d+-[0-9a-f]{16}\.tmp$/;
const CHUNK_BYTES = 64 * 1024;

let generation = 0;

function markerPathOf(paths: StatusPairPaths): string {
  return `${paths.indexPath}${PUBLICATION_SUFFIX}`;
}

function isStagedName(name: string, targetPath: string): boolean {
  const prefix = `${path.basename(targetPath)}.`;
  return name.startsWith(prefix) && STAGED_REMAINDER.test(name.slice(prefix.length));
}

/** Null for a missing entry; the entry itself, never what a link points at. */
async function lstatEntry(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/** A free staged name `<target name>.<pid>-<16 hex>.tmp` beside the target. */
export async function createStagedStatusPath(targetPath: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${targetPath}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
    if ((await lstatEntry(candidate)) === null) {
      return candidate;
    }
  }
  throw new Error('the status store could not name a staged file');
}

async function discard(paths: readonly string[]): Promise<void> {
  for (const candidate of paths) {
    await fs.rm(candidate, { force: true }).catch(() => undefined);
  }
}

/** Keeps the old file under its second name; false when there is no old file. */
async function keepPrior(target: string): Promise<boolean> {
  const prior = `${target}${PRIOR_SUFFIX}`;
  await fs.rm(prior, { force: true });
  const stat = await lstatEntry(target);
  if (stat === null) {
    return false;
  }
  if (!stat.isFile()) {
    throw new Error('a status projection file is not a regular file');
  }
  await fs.link(target, prior);
  return true;
}

/** Puts the old file back, or removes one that did not exist before. */
async function restorePrior(target: string, existed: boolean): Promise<void> {
  if (!existed) {
    await fs.rm(target, { force: true });
    return;
  }
  const prior = `${target}${PRIOR_SUFFIX}`;
  await fs.rename(prior, target);
  // A rename between two names of one file does nothing and leaves both.
  await fs.rm(prior, { force: true });
}

/** Removes what a crashed publication left behind. Best effort; the caller holds the lock. */
async function removeLeftovers(paths: StatusPairPaths): Promise<void> {
  const directory = path.dirname(paths.indexPath);
  const targets = [paths.eventsPath, paths.indexPath];
  const priors = [...targets, markerPathOf(paths)].map((target) => `${path.basename(target)}${PRIOR_SUFFIX}`);
  const names = await fs.readdir(directory).catch(() => []);
  const leftovers = names.filter(
    (name) => priors.includes(name) || targets.some((target) => isStagedName(name, target)),
  );
  await discard(leftovers.map((name) => path.join(directory, name)));
}

/** Whether a regular file holds exactly these bytes; a link is never followed. */
async function holdsBytes(filePath: string, expected: StagedFileIdentity): Promise<boolean> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== expected.size) {
      return false;
    }
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, position);
      if (bytesRead === 0) {
        return digest.digest('hex') === expected.digest;
      }
      digest.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Renames a staged file over its target; one already gone must have left its bytes there. */
async function replaceFile(staged: string, target: string, expected: StagedFileIdentity): Promise<void> {
  try {
    await fs.rename(staged, target);
  } catch (error: unknown) {
    const gone = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (!gone || !(await holdsBytes(target, expected))) {
      throw error;
    }
  }
}

async function stageText(stagedPath: string, text: string): Promise<StagedFileIdentity> {
  const bytes = Buffer.from(text, 'utf8');
  const handle = await fs.open(stagedPath, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') };
}

/** What one publication has to put back when it fails. */
interface Attempt {
  readonly paths: StatusPairPaths;
  readonly staged: readonly string[];
  readonly eventsExisted: boolean;
  readonly indexExisted: boolean;
  readonly markerExisted: boolean;
  eventsReplaced: boolean;
  indexReplaced: boolean;
}

/**
 * Puts the old pair back. When that fails the first error is thrown and the
 * marker stays, so a later settle can finish the pair.
 */
async function rollBack(attempt: Attempt, firstError: unknown): Promise<void> {
  const { paths } = attempt;
  try {
    if (attempt.eventsReplaced) {
      await restorePrior(paths.eventsPath, attempt.eventsExisted);
    }
    if (attempt.indexReplaced) {
      await restorePrior(paths.indexPath, attempt.indexExisted);
    }
    await fsyncDirectory(path.dirname(paths.indexPath));
  } catch {
    // With neither file replaced the old pair is still in place.
    if (attempt.eventsReplaced || attempt.indexReplaced) {
      throw firstError;
    }
  }
  // The staged files go first: a marker that cannot be removed then stays blocked.
  await discard([...attempt.staged, `${paths.eventsPath}${PRIOR_SUFFIX}`, `${paths.indexPath}${PRIOR_SUFFIX}`]);
  await restorePrior(markerPathOf(paths), attempt.markerExisted).catch(() => undefined);
}

/** Keeps the three old files; on failure nothing of the attempt is left. */
async function prepare(paths: StatusPairPaths, staged: readonly string[]): Promise<Attempt> {
  const markerPath = markerPathOf(paths);
  try {
    return {
      paths,
      staged,
      eventsExisted: await keepPrior(paths.eventsPath),
      indexExisted: await keepPrior(paths.indexPath),
      markerExisted: await keepPrior(markerPath),
      eventsReplaced: false,
      indexReplaced: false,
    };
  } catch (error: unknown) {
    await discard([...staged, ...[paths.eventsPath, paths.indexPath, markerPath].map((p) => `${p}${PRIOR_SUFFIX}`)]);
    throw error;
  }
}

/**
 * Replaces the event log and the index with the candidate pair. **The caller
 * holds the lock `<index path>.lock`** and has written and synced
 * `eventsTemp`. `write-failed` means the old pair is in place; an error is
 * thrown only when it could not be put back, and the marker then stays.
 * `markerRemoved: false` means the new pair is in place but the marker stayed.
 */
export async function publishStatusPair(
  paths: StatusPairPaths,
  candidate: StatusPairCandidate,
): Promise<StatusPublishResult> {
  const failed = { ok: false, reason: 'write-failed' } as const;
  const markerPath = markerPathOf(paths);
  let attempt: Attempt;
  let publication: Publication;
  try {
    const indexTemp = await createStagedStatusPath(paths.indexPath);
    const staged = [candidate.eventsTemp, indexTemp];
    const index = await stageText(indexTemp, candidate.indexText).catch(async (error: unknown) => {
      await discard(staged);
      throw error;
    });
    attempt = await prepare(paths, staged);
    generation += 1;
    publication = {
      version: 2,
      generation,
      eventsTemp: path.basename(candidate.eventsTemp),
      indexTemp: path.basename(indexTemp),
      events: candidate.eventsIdentity,
      index,
    };
  } catch {
    await discard([candidate.eventsTemp]);
    return failed;
  }
  try {
    await writeJsonAtomically(markerPath, publication);
    await replaceFile(candidate.eventsTemp, paths.eventsPath, publication.events);
    attempt.eventsReplaced = true;
    await replaceFile(attempt.staged[1] as string, paths.indexPath, publication.index);
    attempt.indexReplaced = true;
    await fsyncDirectory(path.dirname(paths.indexPath));
  } catch (error: unknown) {
    await rollBack(attempt, error);
    return failed;
  }
  const markerRemoved = await fs.rm(markerPath, { force: true }).then(
    () => true,
    () => false,
  );
  await removeLeftovers(paths);
  return { ok: true, markerRemoved };
}

/** Whether anything exists at the marker path. It writes nothing. */
export async function statusPublicationPending(paths: StatusPairPaths): Promise<boolean> {
  return (await lstatEntry(markerPathOf(paths))) !== null;
}

function decodeIdentity(value: unknown): StagedFileIdentity | null {
  const record = readExactPlainRecord(value, IDENTITY_KEYS);
  if (record === null) {
    return null;
  }
  const { size, digest } = record;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    return null;
  }
  return typeof digest === 'string' && SHA256_HEX.test(digest) ? { size, digest } : null;
}

/** The marker may name only staged files of its own two targets. */
function decodePublication(value: unknown, paths: StatusPairPaths): Publication | null {
  const record = readExactPlainRecord(value, MARKER_KEYS);
  if (record === null || record['version'] !== 2 || !Number.isSafeInteger(record['generation'])) {
    return null;
  }
  const { eventsTemp, indexTemp } = record;
  if (typeof eventsTemp !== 'string' || typeof indexTemp !== 'string') {
    return null;
  }
  if (!isStagedName(eventsTemp, paths.eventsPath) || !isStagedName(indexTemp, paths.indexPath)) {
    return null;
  }
  const events = decodeIdentity(record['events']);
  const index = decodeIdentity(record['index']);
  if (events === null || index === null) {
    return null;
  }
  return { version: 2, generation: record['generation'] as number, eventsTemp, indexTemp, events, index };
}

async function readMarker(paths: StatusPairPaths): Promise<Publication | 'none' | 'blocked'> {
  // A marker that cannot be read, for permissions or any other reason, blocks.
  const bounded = await readBoundedStoreBytes(markerPathOf(paths), MARKER_MAX_BYTES).catch(() => null);
  if (bounded === null) {
    return 'blocked';
  }
  if (bounded.status === 'missing') {
    return 'none';
  }
  if (bounded.status !== 'ok') {
    return 'blocked';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bounded.bytes.toString('utf8'));
  } catch {
    return 'blocked';
  }
  return decodePublication(parsed, paths) ?? 'blocked';
}

/** A staged file still there must hold the marker's bytes; one gone, its target must. */
async function isReady(staged: string, target: string, expected: StagedFileIdentity): Promise<boolean> {
  const present = (await lstatEntry(staged)) !== null;
  return holdsBytes(present ? staged : target, expected);
}

/** Both sides are checked before either replacement. */
async function completePublication(paths: StatusPairPaths, publication: Publication): Promise<boolean> {
  const directory = path.dirname(paths.indexPath);
  const eventsTemp = path.join(directory, publication.eventsTemp);
  const indexTemp = path.join(directory, publication.indexTemp);
  const eventsReady = await isReady(eventsTemp, paths.eventsPath, publication.events);
  const indexReady = await isReady(indexTemp, paths.indexPath, publication.index);
  if (!eventsReady || !indexReady) {
    return false;
  }
  try {
    await replaceFile(eventsTemp, paths.eventsPath, publication.events);
    await replaceFile(indexTemp, paths.indexPath, publication.index);
    await fsyncDirectory(directory);
    await fs.rm(markerPathOf(paths), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Finishes an interrupted publication. **The caller holds the lock
 * `<index path>.lock`** and has staged nothing yet. `blocked` removes nothing
 * and leaves the marker.
 */
export async function settleStatusPublication(paths: StatusPairPaths): Promise<StatusSettleResult> {
  const publication = await readMarker(paths);
  if (publication === 'blocked') {
    return 'blocked';
  }
  if (publication !== 'none' && !(await completePublication(paths, publication))) {
    return 'blocked';
  }
  await removeLeftovers(paths);
  return publication === 'none' ? 'none' : 'completed';
}
