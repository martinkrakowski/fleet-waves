/**
 * ArchiveBundleJournalAdapter implements ArchiveBundleJournalPort as an
 * append-only JSON-lines file, `<stateDir>/archive-bundles.jsonl`: one line
 * per project per nightly run. Without a `stateDir` the entries live in
 * memory. `record` never throws; an unwritable file is a `not-recorded`.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import type {
  ArchiveBundleJournalEntry,
  ArchiveBundleJournalPort,
  ArchiveBundleJournalResult,
} from '../../application/ports/out/ArchiveBundleJournalPort.out-port.js';

export interface ArchiveBundleJournalAdapterOptions {
  readonly stateDir?: string;
  readonly fileName?: string;
}

const DEFAULT_FILE_NAME = 'archive-bundles.jsonl';

export class ArchiveBundleJournalAdapter implements ArchiveBundleJournalPort {
  private readonly memory: ArchiveBundleJournalEntry[] = [];

  constructor(private readonly options: ArchiveBundleJournalAdapterOptions = {}) {}

  private file(): string | null {
    const dir = this.options.stateDir;
    return dir === undefined ? null : join(dir, this.options.fileName ?? DEFAULT_FILE_NAME);
  }

  async record(entry: ArchiveBundleJournalEntry): Promise<ArchiveBundleJournalResult> {
    try {
      const file = this.file();
      if (file === null) {
        this.memory.push({ ...entry });
        return { outcome: 'recorded' };
      }
      await fs.appendFile(file, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
      return { outcome: 'recorded' };
    } catch {
      return { outcome: 'not-recorded', reason: 'write-failed' };
    }
  }

  async list(limit: number): Promise<readonly ArchiveBundleJournalEntry[]> {
    try {
      const file = this.file();
      if (file === null) {
        return this.memory.slice(-limit);
      }
      const text = await fs.readFile(file, 'utf8');
      const entries: ArchiveBundleJournalEntry[] = [];
      for (const line of text.split('\n')) {
        if (line === '') {
          continue;
        }
        try {
          entries.push(JSON.parse(line) as ArchiveBundleJournalEntry);
        } catch {
          // a torn line is skipped
        }
      }
      return entries.slice(-limit);
    } catch {
      return [];
    }
  }
}
