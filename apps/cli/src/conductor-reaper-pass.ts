/**
 * The driver's record-only reaper repairs (`dead-attempt`, `leaked-slot`,
 * `stale-stop`, `stale-attention`). One step per driver pass, due on
 * `policy.conductor.reaper.intervalMinutes`, off unless the reaper is enabled
 * and at least one of the four repairs is on. The pass time is
 * `<stateDir>/reaper-pass.json`, read and written under its lock before the
 * repairs run. Every refusal is `'skipped'` with at most one stderr line; the
 * step never throws. No call is waited for past the pass budget, and a repair
 * pass that is no longer waited for is told so and starts no further write.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { types } from 'node:util';

import type { ConductorReaperRepairKind, ResolvedConductorReaperPolicy } from '@fleet/installation';
import { createCodec, decodeJsonDocument } from '@fleet/shared';
import type { ReaperPolicy, RunConductorPassResult } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { WORKTREE_GC_CALL_TIMEOUT_MS, reaperPolicyForSweep, withTimeout } from './conductor-worktree-gc.js';
import { withFileLock, writeJsonAtomically } from './file-store.js';
import type { CliIo } from './index.js';

export const REAPER_PASS_TIME_FILE = 'reaper-pass.json';
export const REAPER_PASS_MAX_BYTES = 1024;
export const REAPER_PASS_LOCK_WAIT_MS = 2_000;

/** The four record-only repair kinds, in canonical order. */
const RECORD_ONLY_REPAIRS: readonly ConductorReaperRepairKind[] = Object.freeze([
  'dead-attempt',
  'leaked-slot',
  'stale-stop',
  'stale-attention',
]);

const REAPER_PASS_TIME_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    lastRunMs: { kind: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER },
  },
} as const;

const REAPER_PASS_TIME_CODEC = createCodec('cli.reaper-pass', REAPER_PASS_TIME_SCHEMA, { isProxy: types.isProxy });

export interface ReaperPassInput {
  readonly io: CliIo;
  readonly runtime: FleetCliRuntime;
  readonly reaper: ResolvedConductorReaperPolicy;
  readonly stateDir: string | undefined;
  /** Asked only when a repair is configured and the pass allows one. */
  readonly gateBusy: () => boolean;
  readonly mode: 'live' | 'dry-run';
  readonly nowIso: string;
  readonly result: RunConductorPassResult;
}

export interface ReaperPassCounts {
  readonly projects: number;
  readonly repaired: number;
  readonly unknown: number;
}

export type ReaperPassOutcome = 'skipped' | ReaperPassCounts;

type TimeFileRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly lastRunMs: number }
  | { readonly kind: 'unreadable' };

type DueDecision = 'due' | 'not-due' | 'unreadable' | 'write-failed';

function enabledRecordOnlyRepairs(reaper: ResolvedConductorReaperPolicy): ReadonlySet<ConductorReaperRepairKind> {
  const enabled = new Set<ConductorReaperRepairKind>();
  for (const kind of RECORD_ONLY_REPAIRS) {
    if (reaper.repairs[kind] === true) {
      enabled.add(kind);
    }
  }
  return enabled;
}

function repairsPolicy(enabled: ReadonlySet<ConductorReaperRepairKind>): NonNullable<ReaperPolicy['repairs']> {
  const repairs: Partial<Record<ConductorReaperRepairKind, boolean>> = {};
  for (const kind of RECORD_ONLY_REPAIRS) {
    if (enabled.has(kind)) {
      repairs[kind] = true;
    }
  }
  return repairs;
}

/** Read at most one byte past the cap; a missing file is due, every other failure is unreadable. */
async function readTimeFile(filePath: string): Promise<TimeFileRead> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
      return { kind: 'missing' };
    }
    return { kind: 'unreadable' };
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return { kind: 'unreadable' };
    }
    const buffer = Buffer.alloc(REAPER_PASS_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    if (length > REAPER_PASS_MAX_BYTES) {
      return { kind: 'unreadable' };
    }
    const decoded = decodeJsonDocument(buffer.subarray(0, length), REAPER_PASS_TIME_CODEC, {
      maxBytes: REAPER_PASS_MAX_BYTES,
    });
    if (!decoded.ok) {
      return { kind: 'unreadable' };
    }
    return { kind: 'ok', lastRunMs: decoded.value.lastRunMs };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isDue(read: TimeFileRead, nowMs: number, intervalMs: number): boolean {
  if (read.kind === 'missing') {
    return true;
  }
  if (read.kind === 'unreadable') {
    return false;
  }
  return read.lastRunMs > nowMs || nowMs - read.lastRunMs >= intervalMs;
}

async function claimDuePass(
  filePath: string,
  nowMs: number,
  intervalMs: number,
): Promise<DueDecision> {
  return await withFileLock<DueDecision>(
    `${filePath}.lock`,
    async () => {
      const read = await readTimeFile(filePath);
      if (read.kind === 'unreadable') {
        return 'unreadable';
      }
      if (!isDue(read, nowMs, intervalMs)) {
        return 'not-due';
      }
      try {
        await writeJsonAtomically(filePath, { lastRunMs: nowMs });
      } catch {
        return 'write-failed';
      }
      return 'due';
    },
    { timeoutMs: REAPER_PASS_LOCK_WAIT_MS },
  );
}

function logSkipped(io: CliIo, reason: string): void {
  io.stderr(`${JSON.stringify({ reaperRepairs: { outcome: 'skipped', reason } })}\n`);
}

async function runReaperPass(
  input: Omit<ReaperPassInput, 'io' | 'stateDir' | 'gateBusy' | 'mode' | 'result'>,
  enabled: ReadonlySet<ConductorReaperRepairKind>,
): Promise<ReaperPassCounts> {
  const { runtime, reaper, nowIso } = input;
  const counts = { projects: 0, repaired: 0, unknown: 0 };
  const basePolicy = reaperPolicyForSweep(reaper, false);
  const policy: ReaperPolicy = { ...basePolicy, repairs: repairsPolicy(enabled) };
  const budgetSeconds = policy.passBudgetSeconds ?? 120;
  const deadlineAtMs = Date.now() + budgetSeconds * 1_000;
  let profiles: readonly { readonly projectId: string }[] = [];
  try {
    const listed = await withTimeout(
      runtime.coordination.listProjectProfiles.listProjectProfiles({ status: 'active' }),
      Math.min(WORKTREE_GC_CALL_TIMEOUT_MS, budgetSeconds * 1_000),
    );
    if (listed.outcome === 'listed') {
      profiles = listed.profiles;
    } else {
      counts.unknown += 1;
    }
  } catch {
    counts.unknown += 1;
  }
  for (const profile of profiles) {
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1_000));
    const projectPolicy: ReaperPolicy = remainingSeconds < budgetSeconds
      ? { ...policy, passBudgetSeconds: remainingSeconds }
      : policy;
    counts.projects += 1;
    let waiting = true;
    try {
      const result = await withTimeout(
        runtime.conductor.reapZombies.reapZombies({
          projectId: profile.projectId,
          nowIso,
          policy: projectPolicy,
          keepGoing: () => waiting,
        }),
        remainingMs,
      );
      if (result.outcome !== 'completed') {
        counts.unknown += 1;
        continue;
      }
      counts.repaired += result.repairs.filter(
        (repair) => repair.outcome === 'completed' && enabled.has(repair.kind as ConductorReaperRepairKind),
      ).length;
      counts.unknown += result.unknown.length;
    } catch {
      counts.unknown += 1;
    } finally {
      waiting = false;
    }
  }
  return counts;
}

/**
 * Run the configured record-only repairs when due. Nothing is read for a dry
 * run, a non-completed or halted pass, a busy worktree gate, a missing state
 * directory or an off/empty repair policy.
 */
export async function maybeRunReaperRepairs(input: ReaperPassInput): Promise<ReaperPassOutcome> {
  const { io, reaper, stateDir, gateBusy, mode, nowIso, result } = input;
  if (
    mode !== 'live' ||
    result.outcome !== 'completed' ||
    result.halted ||
    stateDir === undefined ||
    stateDir.trim().length === 0 ||
    !reaper.enabled
  ) {
    return 'skipped';
  }
  const enabled = enabledRecordOnlyRepairs(reaper);
  if (enabled.size === 0 || gateBusy()) {
    return 'skipped';
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs) || nowMs < 0 || !Number.isSafeInteger(nowMs)) {
    logSkipped(io, 'invalid-clock');
    return 'skipped';
  }
  const filePath = join(stateDir, REAPER_PASS_TIME_FILE);
  let decision: DueDecision;
  try {
    decision = await claimDuePass(filePath, nowMs, reaper.intervalMinutes * 60_000);
  } catch {
    logSkipped(io, 'lock');
    return 'skipped';
  }
  if (decision === 'not-due') {
    return 'skipped';
  }
  if (decision !== 'due') {
    logSkipped(io, decision);
    return 'skipped';
  }
  try {
    const counts = await runReaperPass({ runtime: input.runtime, reaper, nowIso }, enabled);
    io.stderr(`${JSON.stringify({ reaperRepairs: counts })}\n`);
    return counts;
  } catch {
    logSkipped(io, 'failed');
    return 'skipped';
  }
}
