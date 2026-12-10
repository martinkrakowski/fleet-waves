/**
 * RunHealthLogAdapter implements RunHealthLogPort as one JSONL file per run,
 * `<stateDir>/run-health/<runId>.jsonl` (in memory when no state directory is given).
 *
 * Untrusted input (the `samples` batch and the `runId`) is validated BEFORE any filesystem call:
 * the batch is read once through `snapshotPlainData` with bounded limits and each sample through
 * `readRunHealthSample`. Appends are lock-free `fs.appendFile` with `O_NOFOLLOW`, with no re-read
 * on the hot path; a sampler is the single writer of a run's log, so a compaction that overlaps a
 * second writer may drop a sample, which is acceptable for a health trace. Only when the file has
 * grown past `RUN_HEALTH_COMPACT_BYTES` is it compacted: the newest `RUN_HEALTH_COMPACT_LINES`
 * valid lines are read back from a bounded tail window (so a file past the 1 MiB read cap still
 * compacts) and rewritten atomically. Reads are bounded and never follow a symlink; corrupt lines
 * are skipped and counted. Pruning is by file mtime. Never throws; refusals echo no file content.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { types } from 'node:util';

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  RunHealthLogAppendResult,
  RunHealthLogPort,
  RunHealthLogPruneResult,
  RunHealthLogReadResult,
} from '../../application/ports/out/RunHealthLogPort.out-port.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import {
  RUN_HEALTH_COMPACT_BYTES,
  RUN_HEALTH_COMPACT_LINES,
  RUN_HEALTH_PRUNE_AGE_MS,
  readRunHealthSample,
  type RunHealthSample,
} from '../../domain/run-health-sample.js';
import { readBoundedStoreBytes, writeBytesAtomically } from './file-store.js';

/** The tail window read when a file is compacted; independent of the read cap. */
export const RUN_HEALTH_COMPACT_WINDOW_BYTES = 262_144;
/** The largest log `read` will return (1 MiB). */
export const RUN_HEALTH_READ_MAX_BYTES = 1_048_576;
/** The most samples one `append` call accepts. */
export const RUN_HEALTH_APPEND_MAX_SAMPLES = 64;

const DIRECTORY_NAME = 'run-health';
const BATCH_LIMITS = {
  maxDepth: 2,
  maxKeys: 16,
  maxArrayLength: RUN_HEALTH_APPEND_MAX_SAMPLES,
  maxNodes: 1024,
  maxStringLength: 1024,
} as const;
const RUN_ID_SOURCE = LANE_RUN_ID_PATTERN.source.slice(1, -1);
const PRUNABLE_NAME = new RegExp(`^${RUN_ID_SOURCE}\\.jsonl(\\.[0-9]+-([0-9]+-[0-9]+|[0-9a-f]{16})\\.tmp)?$`);

export interface RunHealthLogOptions {
  /** The installation state directory; omitted or blank means an in-memory log for the process. */
  readonly stateDir?: string;
  readonly isProxy?: IsProxy;
  /** The clock stamping in-memory writes (file writes carry the filesystem's mtime). */
  readonly now?: () => number;
}

interface MemoryLog {
  samples: RunHealthSample[];
  bytes: number;
  mtimeMs: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

function serialize(sample: RunHealthSample): string {
  return JSON.stringify({
    runId: sample.runId,
    atIso: sample.atIso,
    state: sample.state,
    step: sample.step,
    minutesInState: sample.minutesInState,
    lastProgressAtIso: sample.lastProgressAtIso,
    gateJobAlive: sample.gateJobAlive,
    sessionAlive: sample.sessionAlive,
    worktreeDirty: sample.worktreeDirty,
    seat: sample.seat,
    costUsd: sample.costUsd,
  });
}

function isValidRunId(value: unknown): value is string {
  return typeof value === 'string' && LANE_RUN_ID_PATTERN.test(value);
}

type Validated =
  | { readonly ok: true; readonly samples: readonly RunHealthSample[] }
  | { readonly ok: false; readonly reason: 'invalid-input' | 'invalid-run-id' };

export class RunHealthLogAdapter implements RunHealthLogPort {
  private readonly dir: string | null;
  private readonly isProxy: IsProxy;
  private readonly now: () => number;
  private readonly memory = new Map<string, MemoryLog>();

  constructor(options: RunHealthLogOptions = {}) {
    const stateDir = options.stateDir;
    this.dir = stateDir === undefined || stateDir.trim().length === 0 ? null : join(stateDir, DIRECTORY_NAME);
    this.isProxy = options.isProxy ?? types.isProxy;
    this.now = options.now ?? Date.now;
  }

  /** True when the log lives on disk; the in-memory mode touches no filesystem. */
  private storageIsReal(): boolean {
    return this.dir !== null;
  }

  async append(samples: readonly RunHealthSample[]): Promise<RunHealthLogAppendResult> {
    try {
      const checked = this.validateBatch(samples);
      if (!checked.ok) {
        return { outcome: 'refused', reason: checked.reason };
      }
      const byRun = new Map<string, RunHealthSample[]>();
      for (const sample of checked.samples) {
        const group = byRun.get(sample.runId);
        if (group === undefined) {
          byRun.set(sample.runId, [sample]);
        } else {
          group.push(sample);
        }
      }
      if (!this.storageIsReal()) {
        for (const [runId, group] of byRun) {
          this.appendToMemory(runId, group);
        }
        return { outcome: 'appended' };
      }
      return await this.appendToFiles(byRun);
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }

  async read(runId: string): Promise<RunHealthLogReadResult> {
    try {
      if (!isValidRunId(runId)) {
        return { outcome: 'unreadable', reason: 'invalid-run-id' };
      }
      if (!this.storageIsReal()) {
        const log = this.memory.get(runId);
        return log === undefined
          ? { outcome: 'missing' }
          : { outcome: 'read', samples: [...log.samples], skippedCorruptLines: 0 };
      }
      const result = await readBoundedStoreBytes(this.fileFor(runId), RUN_HEALTH_READ_MAX_BYTES);
      if (result.status === 'missing') {
        return { outcome: 'missing' };
      }
      if (result.status !== 'ok') {
        return { outcome: 'unreadable', reason: 'read-failed' };
      }
      const parsed = this.parseLines(result.bytes.toString('utf8'), runId);
      return { outcome: 'read', samples: parsed.samples, skippedCorruptLines: parsed.skipped };
    } catch {
      return { outcome: 'unreadable', reason: 'read-failed' };
    }
  }

  async prune(nowMs: number): Promise<RunHealthLogPruneResult> {
    try {
      if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0 || Object.is(nowMs, -0)) {
        return { outcome: 'refused', reason: 'invalid-timestamp' };
      }
      const cutoff = nowMs - RUN_HEALTH_PRUNE_AGE_MS;
      if (!this.storageIsReal()) {
        let removed = 0;
        for (const [runId, log] of [...this.memory]) {
          if (log.mtimeMs < cutoff) {
            this.memory.delete(runId);
            removed += 1;
          }
        }
        return { outcome: 'pruned', removedCount: removed };
      }
      return await this.pruneFiles(this.dir as string, cutoff);
    } catch {
      return { outcome: 'refused', reason: 'prune-failed' };
    }
  }

  private fileFor(runId: string): string {
    return join(this.dir as string, `${runId}.jsonl`);
  }

  /**
   * Reads the batch once through the snapshot, then each sample through the domain reader. A bad
   * runId on an otherwise unreadable sample is `invalid-run-id`; everything else is `invalid-input`.
   */
  private validateBatch(samples: unknown): Validated {
    const snapshot = snapshotPlainData(samples, this.isProxy, BATCH_LIMITS);
    if (!snapshot.ok || !Array.isArray(snapshot.value) || snapshot.value.length === 0) {
      return { ok: false, reason: 'invalid-input' };
    }
    const accepted: RunHealthSample[] = [];
    for (const element of snapshot.value as readonly unknown[]) {
      const read = readRunHealthSample(element, this.isProxy);
      if (read.ok) {
        accepted.push(read.sample);
        continue;
      }
      const candidate = typeof element === 'object' && element !== null ? (element as Record<string, unknown>).runId : undefined;
      return {
        ok: false,
        reason: typeof candidate === 'string' && !LANE_RUN_ID_PATTERN.test(candidate) ? 'invalid-run-id' : 'invalid-input',
      };
    }
    return { ok: true, samples: accepted };
  }

  private appendToMemory(runId: string, group: readonly RunHealthSample[]): void {
    const log = this.memory.get(runId) ?? { samples: [], bytes: 0, mtimeMs: 0 };
    for (const sample of group) {
      log.samples.push(sample);
      log.bytes += Buffer.byteLength(serialize(sample), 'utf8') + 1;
    }
    log.mtimeMs = this.now();
    if (log.bytes > RUN_HEALTH_COMPACT_BYTES) {
      log.samples = log.samples.slice(-RUN_HEALTH_COMPACT_LINES);
      log.bytes = log.samples.reduce((total, sample) => total + Buffer.byteLength(serialize(sample), 'utf8') + 1, 0);
    }
    this.memory.set(runId, log);
  }

  private async appendToFiles(byRun: ReadonlyMap<string, readonly RunHealthSample[]>): Promise<RunHealthLogAppendResult> {
    const dir = this.dir as string;
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const directory = await fs.lstat(dir);
      if (directory.isSymbolicLink() || !directory.isDirectory()) {
        return { outcome: 'refused', reason: 'write-failed' };
      }
      for (const [runId, group] of byRun) {
        const target = this.fileFor(runId);
        const payload = `${group.map(serialize).join('\n')}\n`;
        await fs.appendFile(target, payload, {
          flag: fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW,
          mode: 0o600,
        });
        await this.compactIfLarge(target, runId);
      }
      return { outcome: 'appended' };
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }

  /** Housekeeping after a successful append: a failure here never turns the append into a refusal. */
  private async compactIfLarge(target: string, runId: string): Promise<void> {
    try {
      const stat = await fs.lstat(target);
      if (!stat.isFile() || stat.size <= RUN_HEALTH_COMPACT_BYTES) {
        return;
      }
      const offset = Math.max(0, stat.size - RUN_HEALTH_COMPACT_WINDOW_BYTES);
      const handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      let window: Buffer;
      try {
        const opened = await handle.stat();
        if (!opened.isFile()) {
          return;
        }
        const length = Math.min(RUN_HEALTH_COMPACT_WINDOW_BYTES, Math.max(0, opened.size - offset));
        const buffer = Buffer.alloc(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
          if (bytesRead === 0) {
            break;
          }
          filled += bytesRead;
        }
        window = buffer.subarray(0, filled);
      } finally {
        await handle.close();
      }
      if (offset > 0) {
        // The window starts mid-line unless it happens to start on one; drop through the first newline.
        const firstNewline = window.indexOf(0x0a);
        window = firstNewline === -1 ? Buffer.alloc(0) : window.subarray(firstNewline + 1);
      }
      const kept = this.parseLines(window.toString('utf8'), runId).samples.slice(-RUN_HEALTH_COMPACT_LINES);
      if (kept.length === 0) {
        return;
      }
      await writeBytesAtomically(target, Buffer.from(`${kept.map(serialize).join('\n')}\n`, 'utf8'));
    } catch {
      // Compaction is best effort; the appended samples are already durable.
    }
  }

  private parseLines(text: string, runId: string): { samples: RunHealthSample[]; skipped: number } {
    const samples: RunHealthSample[] = [];
    let skipped = 0;
    for (const raw of text.split('\n')) {
      if (raw.length === 0) {
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        skipped += 1;
        continue;
      }
      const read = readRunHealthSample(value, this.isProxy);
      if (!read.ok || read.sample.runId !== runId) {
        skipped += 1;
        continue;
      }
      samples.push(read.sample);
    }
    return { samples, skipped };
  }

  private async pruneFiles(dir: string, cutoff: number): Promise<RunHealthLogPruneResult> {
    // Never prune through a symlinked directory: readdir/lstat/unlink below would operate on the
    // link target, potentially deleting stale logs outside the state directory.
    try {
      const directory = await fs.lstat(dir);
      if (directory.isSymbolicLink() || !directory.isDirectory()) {
        return { outcome: 'refused', reason: 'prune-failed' };
      }
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return { outcome: 'pruned', removedCount: 0 };
      }
      return { outcome: 'refused', reason: 'prune-failed' };
    }
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return { outcome: 'pruned', removedCount: 0 };
      }
      return { outcome: 'refused', reason: 'prune-failed' };
    }
    let removed = 0;
    for (const name of names) {
      if (!PRUNABLE_NAME.test(name)) {
        continue;
      }
      const path = join(dir, name);
      try {
        const stat = await fs.lstat(path);
        if (!stat.isFile() || stat.mtimeMs >= cutoff) {
          continue;
        }
        await fs.unlink(path);
        removed += 1;
      } catch (error: unknown) {
        if (errorCode(error) === 'ENOENT') {
          continue;
        }
        return { outcome: 'refused', reason: 'prune-failed' };
      }
    }
    return { outcome: 'pruned', removedCount: removed };
  }
}
