/**
 * InvariantJournalAdapter implements InvariantJournalPort: an append-only JSON-lines file of invariant
 * results, one line per run holding the nine facts. Without a state directory the journal is in memory and
 * dies with the process. It never rewrites or truncates the file, never takes a lock and stores only what
 * the use case validated: ids, counts, codes and ISO times.
 *
 * Hostile-input rule: results are validated again here (nine entries, known ids and verdicts, bounded
 * evidence) before one byte is written; the read side parses at most the last 64 KiB line and refuses a
 * line that is not exactly nine valid results.
 *
 * Cost bound: one append is one bounded write; one read is one bounded read of the file tail.
 */

import { appendFile, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  INVARIANT_EVIDENCE_MAX_CHARS,
  INVARIANT_EVIDENCE_MAX_ITEMS,
  INVARIANT_IDS,
  type InvariantResult,
} from '../../domain/invariant-checks.js';
import type {
  InvariantJournalAppendResult,
  InvariantJournalPort,
  InvariantJournalReadResult,
  InvariantJournalRecentResult,
} from '../../application/ports/out/InvariantJournalPort.out-port.js';

export const INVARIANT_JOURNAL_FILE = 'invariant-journal.jsonl';
const TAIL_BYTES = 64 * 1024;
/** The tail read for recent history: 64 runs of at most about 16 KiB each. */
const RECENT_TAIL_BYTES = 1024 * 1024;
const RECENT_MAX_RUNS = 64;
const VERDICTS: readonly string[] = ['ok', 'fail', 'unknown'];

function validResults(value: unknown): value is readonly InvariantResult[] {
  if (!Array.isArray(value) || value.length !== INVARIANT_IDS.length) return false;
  for (let i = 0; i < INVARIANT_IDS.length; i += 1) {
    const entry: unknown = Object.getOwnPropertyDescriptor(value, i)?.value;
    if (typeof entry !== 'object' || entry === null) return false;
    const { id, verdict, evidence, observedAt } = entry as Record<string, unknown>;
    if (id !== INVARIANT_IDS[i] || typeof verdict !== 'string' || !VERDICTS.includes(verdict)) return false;
    if (typeof observedAt !== 'string' || observedAt.length > 40) return false;
    if (!Array.isArray(evidence) || evidence.length > INVARIANT_EVIDENCE_MAX_ITEMS) return false;
    if (!evidence.every((line) => typeof line === 'string' && line.length <= INVARIANT_EVIDENCE_MAX_CHARS)) return false;
  }
  return true;
}

export interface InvariantJournalAdapterOptions {
  readonly stateDir?: string;
}

export class InvariantJournalAdapter implements InvariantJournalPort {
  private memory: readonly InvariantResult[] | null = null;
  private memoryRuns: (readonly InvariantResult[])[] = [];
  private readonly file: string | null;

  constructor(options: InvariantJournalAdapterOptions = {}) {
    const dir = options.stateDir;
    this.file = typeof dir === 'string' && dir.length > 0 ? join(dir, INVARIANT_JOURNAL_FILE) : null;
  }

  async append(results: readonly InvariantResult[]): Promise<InvariantJournalAppendResult> {
    try {
      if (!validResults(results)) return { ok: false, reason: 'invalid-results' };
      const line = JSON.stringify(results.map((r) => ({ id: r.id, verdict: r.verdict, evidence: [...r.evidence], observedAt: r.observedAt })));
      if (this.file === null) {
        this.memory = Object.freeze([...results]);
        this.memoryRuns = [...this.memoryRuns, this.memory].slice(-RECENT_MAX_RUNS);
        return { ok: true };
      }
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, `${line}\n`, { encoding: 'utf8', mode: 0o600, flag: 'a' });
      return { ok: true };
    } catch {
      return { ok: false, reason: 'unwritable' };
    }
  }

  async readRecent(max: number): Promise<InvariantJournalRecentResult> {
    try {
      const count = Number.isSafeInteger(max) ? Math.min(Math.max(max, 1), RECENT_MAX_RUNS) : RECENT_MAX_RUNS;
      if (this.file === null) return { ok: true, runs: this.memoryRuns.slice(-count) };
      let handle;
      try {
        handle = await open(this.file, 'r');
      } catch (error) {
        return (error as { code?: string }).code === 'ENOENT' ? { ok: true, runs: [] } : { ok: false, reason: 'unreadable' };
      }
      try {
        const { size } = await handle.stat();
        const length = Math.min(size, RECENT_TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, size - length);
        let lines = buffer.toString('utf8').split('\n');
        // A tail that starts mid-file begins inside a line: that first piece is never parsed.
        if (size > length) lines = lines.slice(1);
        const runs: (readonly InvariantResult[])[] = [];
        for (const line of lines.filter((entry) => entry !== '').slice(-count)) {
          const parsed: unknown = JSON.parse(line);
          if (!validResults(parsed)) return { ok: false, reason: 'malformed' };
          runs.push(parsed);
        }
        return { ok: true, runs };
      } finally {
        await handle.close();
      }
    } catch {
      return { ok: false, reason: 'malformed' };
    }
  }

  async readLast(): Promise<InvariantJournalReadResult> {
    try {
      if (this.file === null) return { ok: true, results: this.memory };
      let handle;
      try {
        handle = await open(this.file, 'r');
      } catch (error) {
        return (error as { code?: string }).code === 'ENOENT' ? { ok: true, results: null } : { ok: false, reason: 'unreadable' };
      }
      try {
        const { size } = await handle.stat();
        const length = Math.min(size, TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, size - length);
        const lines = buffer.toString('utf8').split('\n').filter((line) => line !== '');
        const last = lines.at(-1);
        if (last === undefined) return { ok: true, results: null };
        const parsed: unknown = JSON.parse(last);
        return validResults(parsed) ? { ok: true, results: parsed } : { ok: false, reason: 'malformed' };
      } finally {
        await handle.close();
      }
    } catch {
      return { ok: false, reason: 'malformed' };
    }
  }
}
