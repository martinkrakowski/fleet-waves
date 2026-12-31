/**
 * PullStartLedgerFileAdapter implements PullStartLedgerPort with one file per job, `<stateDir>/pull-starts/<jobId>.json`,
 * and its outcome beside it. The intent file is created exclusively and flushed with its directory, so two processes
 * can never both record one job and a recorded job stays recorded. A `pull-starts` that is a link or no folder is refused,
 * and so is an intent that could not be read back.
 */
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';

import { createCodec, decodeJsonDocument } from '@fleet/shared';

import type {
  PullStartIntentResult,
  PullStartJob,
  PullStartLedgerPort,
  PullStartOutcomeRecord,
} from '../../application/ports/out/PullStartLedgerPort.out-port.js';
import { readBoundedStoreBytes, writeJsonAtomically } from './file-store.js';

export interface PullStartLedgerFileAdapterOptions {
  /** Directory holding the `pull-starts/` records; must be non-blank. */
  readonly stateDir: string;
}

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_INTENT_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 16_384;
const TEXT = { kind: 'string', maxLength: MAX_TEXT_LENGTH } as const;

const INTENT = createCodec(
  'work-execution.pull-start-intent',
  {
    kind: 'object',
    exact: true,
    fields: {
      jobId: TEXT,
      leaseId: TEXT,
      epoch: { kind: 'integer', min: 1 },
      attemptId: TEXT,
      repository: TEXT,
      worktree: TEXT,
      briefRef: TEXT,
      baseCommit: TEXT,
      timeoutSeconds: { kind: 'integer', min: 0 },
      seat: {
        kind: 'object',
        exact: true,
        fields: {
          model: TEXT,
          agent: { optional: TEXT },
          variant: { optional: TEXT },
        },
      },
      at: { kind: 'string', maxLength: 64 },
    },
  },
  { isProxy: types.isProxy },
);

const DIRECTORY_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY;
const NEW_FILE_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;

/** The stored text of an intent, or `null` when `readIntent` would refuse it. */
function intentText(job: PullStartJob, at: string): string | null {
  if (!JOB_ID.test(job.jobId)) return null;
  // The codec refuses these as well; judged on the number itself, before JSON turns NaN and Infinity into null.
  if (!Number.isSafeInteger(job.timeoutSeconds) || job.timeoutSeconds < 0) return null;
  try {
    const text = `${JSON.stringify({ ...job, at })}\n`;
    return decodeJsonDocument(text, INTENT, { maxBytes: MAX_INTENT_BYTES }).ok ? text : null;
  } catch {
    return null;
  }
}

/** True for a real folder: a link is not followed. `allowMissing` answers for a path that does not exist. */
async function isPlainDirectory(directory: string, allowMissing: boolean): Promise<boolean> {
  try {
    return (await fs.lstat(directory)).isDirectory();
  } catch (error) {
    return allowMissing && (error as { code?: unknown } | null)?.code === 'ENOENT';
  }
}

async function syncDirectory(directory: string, flags: number): Promise<void> {
  const handle = await fs.open(directory, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class PullStartLedgerFileAdapter implements PullStartLedgerPort {
  private readonly directory: string;

  constructor(private readonly options: PullStartLedgerFileAdapterOptions) {
    if (typeof options?.stateDir !== 'string' || options.stateDir.trim().length === 0) {
      throw new TypeError('PullStartLedgerFileAdapter requires a non-blank stateDir string');
    }
    this.directory = path.join(options.stateDir, 'pull-starts');
  }

  async recordIntent(job: PullStartJob, at: string): Promise<PullStartIntentResult> {
    const text = intentText(job, at);
    if (text === null || !(await this.prepareDirectory())) return 'failed';
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(path.join(this.directory, `${job.jobId}.json`), NEW_FILE_FLAGS, 0o600);
    } catch (error) {
      return (error as { code?: unknown } | null)?.code === 'EEXIST' ? 'exists' : 'failed';
    }
    try {
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await syncDirectory(this.directory, DIRECTORY_FLAGS | fsConstants.O_NOFOLLOW);
      await syncDirectory(this.options.stateDir, DIRECTORY_FLAGS);
      return 'recorded';
    } catch {
      return 'failed';
    }
  }

  /** Creates the folder when it is missing; `false` when the path is, or became, anything but a real folder. */
  private async prepareDirectory(): Promise<boolean> {
    if (!(await isPlainDirectory(this.directory, true))) return false;
    try {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    return isPlainDirectory(this.directory, false);
  }

  async readIntent(jobId: string): Promise<(PullStartJob & { readonly at: string }) | null> {
    if (!JOB_ID.test(jobId) || !(await isPlainDirectory(this.directory, false))) return null;
    try {
      const read = await readBoundedStoreBytes(
        path.join(this.directory, `${jobId}.json`),
        MAX_INTENT_BYTES,
      );
      if (read.status !== 'ok') return null;
      const decoded = decodeJsonDocument(read.bytes, INTENT, { maxBytes: MAX_INTENT_BYTES });
      return decoded.ok ? decoded.value : null;
    } catch {
      return null;
    }
  }

  async recordOutcome(jobId: string, record: PullStartOutcomeRecord): Promise<boolean> {
    if (!JOB_ID.test(jobId) || !(await isPlainDirectory(this.directory, true))) return false;
    try {
      await writeJsonAtomically(path.join(this.directory, `${jobId}.outcome.json`), record);
      return true;
    } catch {
      return false;
    }
  }
}
