/**
 * InvariantJournalAdapter implements InvariantJournalPort: an append-only JSON-lines file of invariant
 * results, one line per run holding one entry for each check of the build that wrote it. Without a state directory the journal is in memory and
 * dies with the process. It never rewrites or truncates the file, never takes a lock and stores only what
 * the use case validated: ids, counts, codes and ISO times.
 *
 * Hostile-input rule: results are validated again here (exactly one result for each check of this build, in
 * order, known verdicts, bounded evidence) before one byte is written. The read side also takes a line written
 * by a build with other checks: 1 to 64 valid entries, no id twice, at least one known check. It answers the
 * known checks only, in `INVARIANT_IDS` order, and never fills in one the line lacks. Any other line is
 * refused.
 *
 * Cost bound: one append is one bounded write; one read is one bounded read of the file tail.
 */

import { appendFile, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  INVARIANT_EVIDENCE_MAX_CHARS,
  INVARIANT_EVIDENCE_MAX_ITEMS,
  INVARIANT_IDS,
  isUnknownInvariantId,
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
const MAX_LINE_ENTRIES = 64;
const VERDICTS: readonly string[] = ['ok', 'fail', 'unknown'];

/** True when the entry passes every field rule but the one for its id. */
function validEntry(entry: unknown): entry is Record<string, unknown> & Omit<InvariantResult, 'id'> {
  if (typeof entry !== 'object' || entry === null) return false;
  const { verdict, evidence, observedAt } = entry as Record<string, unknown>;
  if (typeof verdict !== 'string' || !VERDICTS.includes(verdict)) return false;
  if (typeof observedAt !== 'string' || observedAt.length > 40) return false;
  if (!Array.isArray(evidence) || evidence.length > INVARIANT_EVIDENCE_MAX_ITEMS) return false;
  return evidence.every((line) => typeof line === 'string' && line.length <= INVARIANT_EVIDENCE_MAX_CHARS);
}

/** The strict shape of a run of this build, the only one that is appended. */
function validResults(value: unknown): value is readonly InvariantResult[] {
  if (!Array.isArray(value) || value.length !== INVARIANT_IDS.length) return false;
  for (let i = 0; i < INVARIANT_IDS.length; i += 1) {
    const entry: unknown = Object.getOwnPropertyDescriptor(value, i)?.value;
    if (!validEntry(entry) || entry.id !== INVARIANT_IDS[i]) return false;
  }
  return true;
}

/** The known checks of one stored line, in `INVARIANT_IDS` order, or null when the line is refused. */
function readRun(value: unknown): readonly InvariantResult[] | null {
  if (!Array.isArray(value) || value.length > MAX_LINE_ENTRIES) return null;
  const seen = new Set<string>();
  const known = new Map<string, InvariantResult>();
  for (const entry of value as readonly unknown[]) {
    if (!validEntry(entry)) return null;
    const { id, verdict, evidence, observedAt } = entry;
    if (typeof id !== 'string' || seen.has(id)) return null;
    seen.add(id);
    if ((INVARIANT_IDS as readonly string[]).includes(id)) {
      known.set(id, { id: id as InvariantResult['id'], verdict, evidence, observedAt });
    } else if (!isUnknownInvariantId(id)) {
      return null;
    }
  }
  return known.size === 0 ? null : INVARIANT_IDS.flatMap((id) => known.get(id) ?? []);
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
          const run = readRun(JSON.parse(line));
          if (run === null) return { ok: false, reason: 'malformed' };
          runs.push(run);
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
        const results = readRun(JSON.parse(last));
        return results === null ? { ok: false, reason: 'malformed' } : { ok: true, results };
      } finally {
        await handle.close();
      }
    } catch {
      return { ok: false, reason: 'malformed' };
    }
  }
}
