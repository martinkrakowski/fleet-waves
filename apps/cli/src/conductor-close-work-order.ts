/**
 * `fleet-v2 conductor close-work-order --work-order-id <id> --pr <n> --merge-sha <sha> [--bind-external] --yes`: closes a hand-merged
 * work order `merged` against a pull request the forge confirms, and records a graceful stop for the work order's
 * parked runs. The forge read, the save and the stop records run inside the driver-lease guard, so a live driver
 * lease refuses the close. It prints one JSON line: `closed` (exit 0), `closed-stop-unrecorded` (exit 1: the work
 * order is closed but a parked run still needs a stop), or a refusal or not-found (exit 1). A usage error exits 2.
 */

import { open } from 'node:fs/promises';
import { join } from 'node:path';

import type { CloseWorkOrderAuditEntry } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, recordUnderDriverLeaseGuard, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const FLAGS = new Set(['--work-order-id', '--pr', '--merge-sha']);

/** The audit journal an external-binding close appends to, inside the state directory. */
export const CLOSE_AUDIT_FILE_NAME = 'work-order-close-audit.jsonl';

type Parsed =
  | {
      readonly ok: true;
      readonly workOrderId: string;
      readonly pullRequestNumber: number;
      readonly mergeCommitSha: string;
      readonly bindExternal: boolean;
    }
  | { readonly ok: false };

/** Each value flag exactly once with a value, plus `--yes` once; no `=` form, no positionals. */
function parseArgs(argv: readonly string[]): Parsed {
  const values = new Map<string, string>();
  let yes = false;
  let bindExternal = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (token === '--yes') {
      if (yes) {
        return { ok: false };
      }
      yes = true;
    } else if (token === '--bind-external') {
      if (bindExternal) {
        return { ok: false };
      }
      bindExternal = true;
    } else if (FLAGS.has(token)) {
      const value = argv[i + 1];
      if (values.has(token) || value === undefined || value.startsWith('--') || value.trim() === '') {
        return { ok: false };
      }
      values.set(token, value);
      i += 1;
    } else {
      return { ok: false };
    }
  }
  const workOrderId = values.get('--work-order-id');
  const pr = values.get('--pr');
  const sha = values.get('--merge-sha');
  if (!yes || workOrderId === undefined || pr === undefined || sha === undefined) {
    return { ok: false };
  }
  if (!/^[1-9][0-9]{0,15}$/.test(pr) || !Number.isSafeInteger(Number(pr)) || !/^[0-9a-fA-F]{40}$/.test(sha)) {
    return { ok: false };
  }
  return { ok: true, workOrderId, pullRequestNumber: Number(pr), mergeCommitSha: sha, bindExternal };
}

/** Appends one audit line and syncs it; `true` only when the line is durably written. */
export function recordCloseAudit(
  stateDir: string,
  nowIso: string,
): (entry: CloseWorkOrderAuditEntry) => Promise<boolean> {
  return async (entry) => {
    try {
      const handle = await open(join(stateDir, CLOSE_AUDIT_FILE_NAME), 'a', 0o600);
      try {
        await handle.write(`${JSON.stringify({ ...entry, atIso: nowIso })}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return true;
    } catch {
      return false;
    }
  };
}

/** True only when the graceful stop is on record: `stop-recorded` or `already-requested`; a refusal or a throw is false. */
export function recordGracefulStop(
  conductor: Pick<FleetCliRuntime['conductor'], 'requestLaneRunStop' | 'newUlid'>,
  nowIso: string,
): (runId: string) => Promise<boolean> {
  return async (runId) => {
    try {
      const audited = await conductor.requestLaneRunStop.requestLaneRunStop({
        runId,
        mode: 'graceful',
        via: 'cli',
        entryId: conductor.newUlid(),
        nowIso,
      });
      return audited.result.outcome === 'stop-recorded' || audited.result.outcome === 'already-requested';
    } catch {
      return false;
    }
  };
}

export async function closeWorkOrderCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    io.stderr(
      `conductor close-work-order: usage: --work-order-id <id> --pr <n> --merge-sha <40 hex> [--bind-external] --yes (it marks the work order merged, releases its owned paths and stops its parked runs; it changes no branch or pull request and cannot be undone)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  const stateDir = options.stateDir;
  if (stateDir === undefined || stateDir.trim() === '') {
    io.stderr(`conductor close-work-order needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const work = { failed: false };
  const closer = runtime.execution.closeWorkOrder.withGuards({
    // An error inside the guarded work is told apart from a live lease, which the guard also reports as refused.
    leaseGuard: (guarded) =>
      recordUnderDriverLeaseGuard(runtime, stateDir, nowIso, async () => {
        try {
          return await guarded();
        } catch (error) {
          work.failed = true;
          throw error;
        }
      }),
    recordRunStop: recordGracefulStop(runtime.conductor, nowIso),
    recordCloseAudit: recordCloseAudit(stateDir, nowIso),
  });
  const result = await closer.closeWorkOrder({
    workOrderId: parsed.workOrderId,
    state: 'merged',
    nowIso,
    pullRequestNumber: parsed.pullRequestNumber,
    mergeCommitSha: parsed.mergeCommitSha,
    ...(parsed.bindExternal ? { bindExternal: true as const } : {}),
  });
  if (work.failed) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', workOrderId: parsed.workOrderId, reason: 'close-failed' })}\n`);
    return 1;
  }
  io.stdout(`${JSON.stringify(result)}\n`);
  return result.outcome === 'closed' && result.auditGap !== true ? 0 : 1;
}
