/**
 * PullStartLedgerFileAdapter implements PullStartLedgerPort with one file per job, `<stateDir>/pull-starts/<jobId>.json`,
 * and its outcome beside it. The intent file is created exclusively and flushed with its directory, so two processes
 * can never both record one job and a recorded job stays recorded.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type {
  PullStartIntentResult,
  PullStartJob,
  PullStartLedgerPort,
  PullStartOutcomeRecord,
} from '../../application/ports/out/PullStartLedgerPort.out-port.js';
import { writeJsonAtomically } from './file-store.js';

export interface PullStartLedgerFileAdapterOptions {
  /** Directory holding the `pull-starts/` records; must be non-blank. */
  readonly stateDir: string;
}

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, 'r');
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
    if (!JOB_ID.test(job.jobId)) return 'failed';
    try {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const handle = await fs.open(path.join(this.directory, `${job.jobId}.json`), 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ ...job, at })}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await syncDirectory(this.directory);
      await syncDirectory(this.options.stateDir);
      return 'recorded';
    } catch (error) {
      return (error as { code?: unknown } | null)?.code === 'EEXIST' ? 'exists' : 'failed';
    }
  }

  async recordOutcome(jobId: string, record: PullStartOutcomeRecord): Promise<boolean> {
    if (!JOB_ID.test(jobId)) return false;
    try {
      await writeJsonAtomically(path.join(this.directory, `${jobId}.outcome.json`), record);
      return true;
    } catch {
      return false;
    }
  }
}
