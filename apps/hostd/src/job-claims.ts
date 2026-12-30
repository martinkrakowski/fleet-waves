// The agent's record of the start jobs it took, one file per job in a private folder of its own state directory.
//
// Which agents share it: the operator installs one agent service per host with one fixed `--state-dir`, and the API
// names one runner per repository and host. Every process on that state directory finds the same record, so a restarted
// or replaced agent does too. An agent moved to another state directory takes `lane-starts` and `lane-starts.id` along.
//
// The folder and the file beside it carry the same random identity. When the file is there and the folder's identity is
// gone or another one, the folder was emptied, replaced or moved alone: nothing is recorded then, so nothing starts,
// until the operator has looked. The other way round, a folder without the file, is a preparation that was cut off, and
// it is finished with the records it has. A running agent accepts only the folder it began with. A state directory that lost both while no agent ran looks like a new one; what is left then is the API's
// memory of granted jobs, the conductor's own record of each start, and the runner script's check for a busy worktree.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

export const JOB_CLAIMS_DIR = 'lane-starts';
export const JOB_CLAIMS_ID_FILE = 'lane-starts.id';
const INNER_ID_FILE = '.id';
const CLAIM_NAME = /^[0-9a-f]{64}$/;
const IDENTITY = /^[0-9a-f]{32}$/;
const IDENTITY_BYTES = 32;

/**
 * When a record may go: it is older than 30 days and at least 10,000 newer ones exist. The API remembers a granted
 * job, and the conductor may still ask about it, for one day, and the API remembers at most 10,000 jobs; a start waits
 * a minute in the queue and its lease ends within the hour. Both rules must hold, so a clock that jumps ahead cannot
 * empty the folder.
 */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const KEEP_NEWEST = 10_000;
/** Above this many records nothing more is started: a young record never makes room for a new one. */
const MAX_CLAIMS = 50_000;

export interface JobClaims {
  /** Whether the job is recorded; throws when that cannot be told. */
  has(jobId: string): Promise<boolean>;
  /** Records the job durably. False when it was recorded before; throws when it cannot be recorded. */
  claim(jobId: string): Promise<boolean>;
}

export interface JobClaimsOptions {
  readonly stateDir: string;
  readonly now?: () => number;
  /** The bounds above, unless a test gives smaller ones. */
  readonly keepNewest?: number;
  readonly maxClaims?: number;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** The file name of a job's record. */
export function claimName(jobId: string): string {
  return createHash('sha256').update(jobId).digest('hex');
}

/** Whether something has this name, a link itself included. Every error but a missing name is thrown. */
export async function nameExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeNewFile(target: string, text: string): Promise<void> {
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Refuses a directory that is a link, belongs to another user, or has one of the `forbidden` permission bits. */
async function assertOwnDirectory(directory: string, forbidden: number): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & forbidden) !== 0) {
    throw new Error('not a private directory of the agent');
  }
}

/** The identity in a file, or undefined when there is no such file. Anything else in its place is an error. */
async function readIdentity(file: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== IDENTITY_BYTES) throw new Error('no identity');
    const text = await handle.readFile('utf8');
    if (!IDENTITY.test(text)) throw new Error('no identity');
    return text;
  } finally {
    await handle.close();
  }
}

/** Gives `source` a second name; that another process did so first is no error. */
async function linkOnce(source: string, target: string): Promise<void> {
  try {
    await link(source, target);
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
}

export function createJobClaims({ stateDir, now = Date.now, keepNewest = KEEP_NEWEST, maxClaims = MAX_CLAIMS }: JobClaimsOptions): JobClaims {
  const directory = path.join(stateDir, JOB_CLAIMS_DIR);
  const innerId = path.join(directory, INNER_ID_FILE);
  const outerId = path.join(stateDir, JOB_CLAIMS_ID_FILE);
  /** The folder this process has used. From then on no other one is accepted, not even a new one. */
  let known: string | undefined;

  /** The identity is complete under its first name, so a crash or a second process never leaves or sees half of it. */
  const createIdentity = async (): Promise<void> => {
    const temporary = path.join(directory, `.tmp-${randomBytes(12).toString('hex')}`);
    await writeNewFile(temporary, randomBytes(IDENTITY_BYTES / 2).toString('hex'));
    await linkOnce(temporary, innerId);
    await unlink(temporary);
  };

  /** Prepares the folder on its first use, or finishes a preparation that was cut off; later it only checks it. */
  const openFolder = async (): Promise<void> => {
    await assertOwnDirectory(stateDir, 0o022);
    const outer = await readIdentity(outerId);
    if (outer === undefined && known === undefined) {
      await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
        if (errorCode(error) !== 'EEXIST') throw error;
      });
      await assertOwnDirectory(directory, 0o077);
      if ((await readIdentity(innerId)) === undefined) await createIdentity();
      await syncDirectory(directory);
      await linkOnce(innerId, outerId);
      await syncDirectory(stateDir);
    }
    await assertOwnDirectory(directory, 0o077);
    const identity = await readIdentity(innerId);
    if (identity === undefined || identity !== (await readIdentity(outerId)) || (known !== undefined && identity !== known)) {
      throw new Error('not the folder of the earlier records');
    }
    known = identity;
  };

  const claimNames = async (): Promise<readonly string[]> => (await readdir(directory)).filter((name) => CLAIM_NAME.test(name));

  /** Removes the records nobody can ask about any more. One that cannot be removed stays and counts. */
  const prune = async (names: readonly string[]): Promise<void> => {
    if (names.length <= keepNewest) return;
    const aged: { readonly file: string; readonly at: number }[] = [];
    for (const name of names) {
      const file = path.join(directory, name);
      aged.push({ file, at: (await lstat(file)).mtimeMs });
    }
    aged.sort((left, right) => right.at - left.at);
    const oldest = now() - KEEP_MS;
    for (const { file, at } of aged.slice(keepNewest)) {
      if (at < oldest) await unlink(file);
    }
  };

  return {
    has: async (jobId) => {
      await openFolder();
      return nameExists(path.join(directory, claimName(jobId)));
    },
    claim: async (jobId) => {
      await openFolder();
      const before = await claimNames();
      await prune(before).catch(() => undefined);
      if (before.length >= maxClaims && (await claimNames()).length >= maxClaims) throw new Error('too many records');
      try {
        // A record that is cut off or cannot be written in full stays: its name alone says that the job was taken.
        await writeNewFile(path.join(directory, claimName(jobId)), `${JSON.stringify({ jobId, at: new Date(now()).toISOString() })}\n`);
      } catch (error) {
        if (errorCode(error) === 'EEXIST') return false;
        throw error;
      }
      await syncDirectory(directory);
      // The folder that was checked is still the one in its place: a record in a folder moved away protects nothing.
      await openFolder();
      return true;
    },
  };
}
